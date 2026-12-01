import { readFileSync } from "node:fs";
import type { AppDeps } from "./app.js";
import { createClaudeModel, WEB_TIMEOUT_MS } from "./claude/replier.js";
import { COACH_MAX_TOKENS, createCoach } from "./coach/coach.js";
import { missingSettings, type Config } from "./config.js";
import { CONSOLE_MAX_TOKENS, createConsoleCoach } from "./console/chat.js";
import { CONSOLE_JOB_MAX_TOKENS, createConsoleJobs, type ConsoleJobs } from "./console/jobs.js";
import type { Db } from "./db/client.js";
import { createFfmpegRewrapper } from "./media/rewrap.js";
import { createGeminiWatcher, type VideoWatcher } from "./video/gemini.js";
import { createS3MediaStore, fetchMedia, type MediaStore } from "./media/storage.js";
import { createMediaDescriber } from "./memory/describe.js";
import { createMemoryKeeper, KEEPER_MAX_TOKENS, type MemoryKeeper } from "./memory/keeper.js";
import { runPlanner, PLANNER_MAX_ROUNDS } from "./schedule/planner.js";
import { createNudgeScheduler, type NudgeScheduler } from "./nudges/scheduler.js";
import { createDayKeeper } from "./tracker/day-keeper.js";
import { HOLDING_AFTER_MS, routingOf, type Logger } from "./pipeline/inbound.js";
import { createSendblueClient, type SendblueClient } from "./sendblue/client.js";
import { createSpeachesTranscriber, SPEACHES_WAKE_RETRY_MS } from "./transcription/speaches.js";
import { createGeminiRecordingTranscriber } from "./transcription/recordings.js";
import { createJumper } from "./testers/jump.js";
import { ReplyLines } from "./pipeline/conversation.js";
import type { BuildInfo } from "./testers/env.js";

/**
 * Everything the app needs, built from config the way production runs it.
 * Production (`src/index.ts`) and the judgment harness (`eval/`) both build the
 * app through here, so the eval always runs the real coach.
 *
 * Any pipeline dependency passed in `overrides` replaces the real one, and the
 * real one is then never constructed (the eval passes a fake Sendblue).
 */
export function appDeps(
  config: Config,
  db: Db,
  overrides: Partial<AppDeps["pipeline"]> = {},
  extra: Partial<Omit<AppDeps, "pipeline">> & { ruleSeedFailed?: boolean; ruleSeedError?: string } = {},
): AppDeps {
  const pick = <K extends keyof AppDeps["pipeline"]>(key: K, make: () => AppDeps["pipeline"][K]): AppDeps["pipeline"][K] =>
    key in overrides ? (overrides[key] as AppDeps["pipeline"][K]) : make();

  // One bucket client: the pipeline keeps files in it, the coach opens them again (#163).
  const media = pick("media", () => makeMedia(config));
  // One video watcher: the pipeline watches new videos, the coach re-watches one with a question (#163).
  const watcher = pick("watcher", () => (config.gemini.apiKey ? createGeminiWatcher({ apiKey: config.gemini.apiKey, model: config.gemini.model }) : undefined));
  const sendblue = pick("sendblue", () => makeSendblue(config));
  const deps: AppDeps = {
    pipeline: {
      ...overrides,
      db,
      allowedNumbers: pick("allowedNumbers", () => config.allowedNumbers),
      devNumbers: pick("devNumbers", () => config.devNumbers),
      appEnv: pick("appEnv", () => config.appEnv),
      devCommands: pick("devCommands", () => config.devCommands),
      build: pick("build", buildInfo),
      typingIndicator: pick("typingIndicator", () => config.typingIndicator),
      lines: pick("lines", () => new ReplyLines({ holdMs: config.typingHoldSeconds * 1000, graceMs: Math.round(config.replyGraceSeconds * 1000) })),
      sendblue,
      replier: pick("replier", () => makeCoach(config, db, media, watcher)),
      media,
      watcher,
      transcriber: pick("transcriber", () => makeTranscriber(config)),
      fetchMedia: pick("fetchMedia", () => fetchMedia),
      rewrapper: pick("rewrapper", () => createFfmpegRewrapper()),
      holdingAfterMs: pick("holdingAfterMs", () => HOLDING_AFTER_MS),
      describer: pick("describer", () => makeDescriber(config)),
    },
    webhookSecret: config.sendblue.webhookSecret,
    console: config.console,
    consoleCoach: makeConsoleCoach(config, db, { media, sendblue, watcher }),
    missingSettings: () => missingSettings(config),
    logger: {
      level: config.logLevel,
      redact: {
        paths: ["req.headers.authorization", 'req.headers["sb-signing-secret"]', 'req.headers["sb-api-secret-key"]'],
        censor: "[redacted]",
      },
    },
    ...extra,
  };
  // #261: wire the planner for on-demand console runs. Skip if rule seeding failed.
  if (config.claude.apiKey && !extra.ruleSeedFailed) {
    const plannerModel = createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: PLANNER_MAX_TOKENS, effort: "high", timeoutMs: 180_000 });
    const plannerChecker = createClaudeModel({ apiKey: config.claude.apiKey, model: CHECKER_MODEL, maxTokens: CHECKER_MAX_TOKENS, timeoutMs: 15_000 });
    deps.runPlanner = async (tester, now) => {
      const { acquireLock, releaseLock, recordRunStart, recordRunEnd } = await import("./schedule/planner-guard.js");
      const { raiseAlert } = await import("./console/alerts.js");
      const log = { info: (...a: unknown[]) => console.log(...a), warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as import("./pipeline/inbound.js").Logger;
      if (!acquireLock(tester.id)) { log.info({ tester: tester.id }, "Planner already running, skipping console run"); return; }
      const runId = await recordRunStart(db, tester.id, "console", now);
      try {
        const result = await runPlanner({ db, log, model: plannerModel, checker: plannerChecker, now, trigger: "console" }, tester);
        // #261 follow-up #5: a run that finishes without calling write_brief is a failure
        if (!result.briefWritten) {
          await recordRunEnd(db, runId, "failed", new Date(), result.costUsd, "write_brief not called");
          await raiseAlert(db, { testerId: tester.id, topic: "planner_no_brief", key: `planner_no_brief:${tester.id}:${now.toISOString().slice(0, 10)}`, body: "Planner finished without writing a brief", at: new Date() });
          return;
        }
        await recordRunEnd(db, runId, "succeeded", new Date(), result.costUsd);
      } catch (err) {
        await recordRunEnd(db, runId, "failed", new Date(), undefined, String(err));
        throw err;
      } finally { releaseLock(tester.id); }
    };
  }
  // #282: the onboarding call: Gemini transcribes recording 1, the coach's model writes the call notes, and
  // Confirm has the nudge scheduler write and send the first step (its claim keeps it to one text).
  deps.onboarding ??= {
    ...(config.gemini.apiKey ? { transcriber: createGeminiRecordingTranscriber({ apiKey: config.gemini.apiKey, model: config.gemini.transcribeModel }) } : {}),
    ...(config.claude.apiKey
      ? { model: createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: CALL_NOTES_MAX_TOKENS, effort: "medium", timeoutMs: 180_000 }) }
      : {}),
    firstStep: async (tester, now) => {
      const log = { info: () => {}, warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as Logger;
      await nudgeSchedulerFor(deps, log, config.sendblue.number, config.goalCap).firstStep(tester, now);
    },
  };
  // Test mode (#14): a jump runs one tester's nudge tick, memory pass and summary, as the app's own would.
  deps.jumper ??= (log) => {
    const p = deps.pipeline;
    const dayKeeper = createDayKeeper({ db, log, allowedNumbers: p.allowedNumbers, routing: routingOf(p), now: p.now });
    return createJumper({
      db,
      log,
      sendblue: deps.pipeline.sendblue,
      dayKeeper,
      nudger: nudgeSchedulerFor(deps, log, config.sendblue.number, config.goalCap, dayKeeper),
      keeper: memoryKeeperFor(config, deps, log),
      consoleJobs: consoleJobsFor(config, deps, log),
      now: deps.pipeline.now,
    });
  };
  return deps;
}

/** The release (package.json) and commit (Railway) this app runs, for "env" and the console (#82). */
export function buildInfo(): BuildInfo {
  let release: string | undefined;
  try {
    // src/ and dist/ both sit one level under the folder with package.json.
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    release = typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    release = undefined;
  }
  return { release, commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) || undefined };
}

/** The nudge tick over the same database, Sendblue client, coach, allowed numbers and clock as the app. */
export function nudgeSchedulerFor(deps: AppDeps, log: Logger, lineNumber?: string, goalCap?: number, dayKeeper?: import("./tracker/day-keeper.js").DayKeeper): NudgeScheduler {
  const p = deps.pipeline;
  const dk = dayKeeper ?? createDayKeeper({ db: p.db, log, allowedNumbers: p.allowedNumbers, routing: routingOf(p), now: p.now });
  return createNudgeScheduler({
    db: p.db,
    log,
    sendblue: p.sendblue,
    replier: p.replier,
    allowedNumbers: p.allowedNumbers,
    lineNumber,
    routing: routingOf(p),
    goalCap,
    dayKeeper: dk,
    now: p.now,
  });
}

/** #282: detailed call notes from a 45-minute transcript, with thinking. */
const CALL_NOTES_MAX_TOKENS = 12_000;

/** #250: Haiku model for the sensitive check. */
const CHECKER_MODEL = "claude-haiku-4-5-20251001";
const CHECKER_MAX_TOKENS = 256;

/** #261: planner model budget (Sonnet 5.5 with extended thinking). */
const PLANNER_MAX_TOKENS = 16_000;

/** The overnight memory pass over the same database, allowed numbers and clock as the app, on the coach's model. */
export function memoryKeeperFor(config: Config, deps: AppDeps, log: Logger, opts?: { ruleSeedFailed?: boolean }): MemoryKeeper {
  const p = deps.pipeline;
  const checkerModel = config.claude.apiKey
    ? createClaudeModel({
        apiKey: config.claude.apiKey,
        model: CHECKER_MODEL,
        maxTokens: CHECKER_MAX_TOKENS,
        timeoutMs: 15_000,
      })
    : undefined;
  // #261: the planner runs after the memory pass for each tester.
  const plannerModel = config.claude.apiKey
    ? createClaudeModel({
        apiKey: config.claude.apiKey,
        model: config.claude.model,
        maxTokens: PLANNER_MAX_TOKENS,
        effort: "high",
        timeoutMs: 180_000,
      })
    : undefined;
  return createMemoryKeeper({
    db: p.db,
    log,
    model: config.claude.apiKey
      ? createClaudeModel({
          apiKey: config.claude.apiKey,
          model: config.claude.model,
          maxTokens: KEEPER_MAX_TOKENS,
          effort: "medium",
          timeoutMs: 120_000,
        })
      : undefined,
    checker: checkerModel,
    allowedNumbers: p.allowedNumbers,
    routing: routingOf(p),
    afterMemoryPass: plannerModel && checkerModel && !opts?.ruleSeedFailed
      ? async (tester, now) => {
          const { acquireLock, releaseLock, nightlyAllowed, alertIfExhausted, isTesterActiveForPlanner, isPastMemoryRunAt, recordRunStart, recordRunEnd } = await import("./schedule/planner-guard.js");
          if (!isPastMemoryRunAt(now, tester.timeZone)) return;
          if (!(await isTesterActiveForPlanner(p.db, tester, now))) return;
          const check = await nightlyAllowed(p.db, tester.id, now, tester.timeZone);
          if (!check.allowed) {
            await alertIfExhausted(p.db, tester.id, now, tester.timeZone, log);
            return;
          }
          if (!acquireLock(tester.id)) return;
          const runId = await recordRunStart(p.db, tester.id, "nightly", now);
          try {
            const result = await runPlanner({ db: p.db, log, model: plannerModel, checker: checkerModel, now, trigger: "nightly" }, tester);
            // #261 follow-up #5: a run that finishes without calling write_brief is a failure
            if (!result.briefWritten) {
              await recordRunEnd(p.db, runId, "failed", new Date(), result.costUsd, "write_brief not called");
              const { raiseAlert } = await import("./console/alerts.js");
              await raiseAlert(p.db, { testerId: tester.id, topic: "planner_no_brief", key: `planner_no_brief:${tester.id}:${now.toISOString().slice(0, 10)}`, body: "Planner finished without writing a brief", at: new Date() });
              return;
            }
            await recordRunEnd(p.db, runId, "succeeded", new Date(), result.costUsd);
          } catch (err) {
            await recordRunEnd(p.db, runId, "failed", new Date(), undefined, String(err));
            log.error({ tester: tester.id, err: String(err) }, "Nightly planner run failed");
          } finally { releaseLock(tester.id); }
        }
      : undefined,
    now: p.now,
  });
}

/** The console's alert whys and weekly summaries, on the coach's model at low effort. */
export function consoleJobsFor(config: Config, deps: AppDeps, log: Logger): ConsoleJobs {
  const p = deps.pipeline;
  return createConsoleJobs({
    db: p.db,
    log,
    model: config.claude.apiKey
      ? createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: CONSOLE_JOB_MAX_TOKENS, effort: "low" })
      : undefined,
    routing: routingOf(p),
    now: p.now,
  });
}

function makeDescriber(config: Config) {
  return config.claude.apiKey
    ? createMediaDescriber(createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: 1000, effort: "low" }))
    : undefined;
}

function makeSendblue(config: Config) {
  const sb = config.sendblue;
  return sb.apiKeyId && sb.apiKeySecret && sb.number
    ? createSendblueClient({ baseUrl: sb.baseUrl, apiKeyId: sb.apiKeyId, apiKeySecret: sb.apiKeySecret, fromNumber: sb.number })
    : undefined;
}

/**
 * #200: the status sheet rides at the end of their latest message rather than last in the system prompt. On, so
 * staging and the retest after #201 try it; false puts it back on its own, with nothing else changed.
 */
export const SHEET_IN_MESSAGE = true;

function makeCoach(config: Config, db: Db, media: MediaStore | undefined, watcher: VideoWatcher | undefined) {
  return config.claude.apiKey
    ? createCoach({
        db,
        media,
        watcher,
        goalCap: config.goalCap,
        sheetInMessage: SHEET_IN_MESSAGE,
        model: createClaudeModel({
          apiKey: config.claude.apiKey,
          model: config.claude.model,
          maxTokens: Math.max(config.claude.maxTokens, COACH_MAX_TOKENS),
          effort: "medium",
          // #162: a reply that searches and opens pages takes 20 to 60 s.
          timeoutMs: WEB_TIMEOUT_MS,
        }),
      })
    : undefined;
}

/** The console chat's coach: the texting coach's model and effort. */
function makeConsoleCoach(config: Config, db: Db, files: { media?: MediaStore; sendblue?: SendblueClient; watcher?: VideoWatcher }) {
  return config.claude.apiKey
    ? createConsoleCoach({
        db,
        ...files,
        goalCap: config.goalCap,
        model: createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: CONSOLE_MAX_TOKENS, effort: "medium", timeoutMs: WEB_TIMEOUT_MS }),
      })
    : undefined;
}

function makeMedia(config: Config) {
  const b = config.bucket;
  return b.endpoint && b.name && b.accessKeyId && b.secretAccessKey
    ? createS3MediaStore({
        endpoint: b.endpoint,
        bucket: b.name,
        region: b.region,
        accessKeyId: b.accessKeyId,
        secretAccessKey: b.secretAccessKey,
        forcePathStyle: b.forcePathStyle,
      })
    : undefined;
}

function makeTranscriber(config: Config) {
  return config.speaches.url
    ? createSpeachesTranscriber({ url: config.speaches.url, apiKey: config.speaches.apiKey, model: config.speaches.model, wakeRetryMs: SPEACHES_WAKE_RETRY_MS })
    : undefined;
}
