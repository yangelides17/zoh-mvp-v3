import { nightlyNotes } from "./memory/person.js";
import { readFileSync } from "node:fs";
import type { AppDeps } from "./app.js";
import { COACH_BETAS, createClaudeModel, WEB_TIMEOUT_MS } from "./claude/replier.js";
import { COACH_MAX_TOKENS, createCoach } from "./coach/coach.js";
import { designOvernight } from "./coach/overnight.js";
import { createStepDesigner, DESIGN_FINAL_MS, DESIGN_RESEARCH_MS, DESIGNER_MAX_TOKENS, type StepDesigner } from "./coach/designer.js";
import { missingSettings, type Config } from "./config.js";
import { CONSOLE_MAX_TOKENS, createConsoleCoach } from "./console/chat.js";
import { CONSOLE_JOB_MAX_TOKENS, createConsoleJobs, type ConsoleJobs } from "./console/jobs.js";
import type { Db } from "./db/client.js";
import type { Tester } from "./db/schema.js";
import { safeError } from "./errors.js";
import { createFfmpegRewrapper } from "./media/rewrap.js";
import { createGeminiWatcher, type VideoWatcher } from "./video/gemini.js";
import { createS3MediaStore, fetchMedia, type MediaStore } from "./media/storage.js";
import { createMediaDescriber } from "./memory/describe.js";
import { createMemoryKeeper, KEEPER_MAX_TOKENS, type MemoryKeeper } from "./memory/keeper.js";
import { runPlanner, PLANNER_MAX_ROUNDS } from "./schedule/planner.js";
import { acquireLock, releaseLock, recordRunStart, recordRunEnd, nightlyAllowed, alertIfExhausted, isTesterActiveForPlanner, isPastMemoryRunAt } from "./schedule/planner-guard.js";
import { raiseAlert } from "./console/alerts.js";
import { createDispatcher, type Dispatcher } from "./schedule/dispatcher.js";
import { createWakeUpFn } from "./schedule/wakeup.js";
import { createDayKeeper } from "./tracker/day-keeper.js";
import { HOLDING_AFTER_MS, routingOf, type Logger } from "./pipeline/inbound.js";
import { createSendblueClient, type SendblueClient } from "./sendblue/client.js";
import { onlyToTesters } from "./testers/delete.js";
import { createSpeachesTranscriber, SPEACHES_WAKE_RETRY_MS } from "./transcription/speaches.js";
import { createGeminiRecordingTranscriber } from "./transcription/recordings.js";
import { createJumper } from "./testers/jump.js";
import { ReplyLines } from "./pipeline/conversation.js";
import type { BuildInfo } from "./testers/env.js";
import { onReplace, onClose, onPlanChange, onAccountabilityChange } from "./schedule/hooks.js";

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
  const client = pick("sendblue", () => makeSendblue(config));
  // #432: every text ZOH sends passes this gate, so a deleted number never gets one that was already on its way.
  const sendblue = client && onlyToTesters(db, client);
  // #334: schedule hooks for memory changes (replace, close) → queue planner review.
  const scheduleHook = { onReplace, onClose, onPlanChange, onAccountabilityChange };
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
      // #344: a reply's (and a scheduled text's) last try is written without a background read that fails.
      allowGaps: pick("allowGaps", () => true),
      lines: pick("lines", () => new ReplyLines({ holdMs: config.typingHoldSeconds * 1000, graceMs: Math.round(config.replyGraceSeconds * 1000) })),
      sendblue,
      // #261: after a forget, the planner rebuilds their brief and entries in the background (through its lock).
      // #334: schedule hooks notify the planner when memory entries are replaced or closed.
      replier: pick("replier", () => makeCoach(config, db, media, watcher, (tester, now) => {
        const replan = async () => { if (deps.runPlanner && (await isTesterActiveForPlanner(db, tester, now))) await deps.runPlanner(tester, now, "replan"); };
        void replan().catch((err: unknown) => console.error("Replan after forget failed:", safeError(err)));
      }, scheduleHook)),
      media,
      watcher,
      transcriber: pick("transcriber", () => makeTranscriber(config)),
      fetchMedia: pick("fetchMedia", () => fetchMedia),
      rewrapper: pick("rewrapper", () => createFfmpegRewrapper()),
      holdingAfterMs: pick("holdingAfterMs", () => HOLDING_AFTER_MS),
      describer: pick("describer", () => makeDescriber(config)),
      fileReader: pick("fileReader", () => makeFileReader(config)),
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
    deps.runPlanner = async (tester, now, trigger = "console") => {
      const log = { info: (...a: unknown[]) => console.log(...a), warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as Logger;
      if (!acquireLock(tester.id)) { log.info({ tester: tester.id }, "Planner already running, skipping console run"); return; }
      const runId = await recordRunStart(db, tester.id, trigger, now);
      try {
        const result = await runPlanner({ db, log, model: plannerModel, checker: plannerChecker, now, trigger, plannerRunId: runId }, tester);
        await finishPlannerRun(db, runId, tester.id, result, now);
      } catch (err) {
        await recordRunEnd(db, runId, "failed", new Date(), undefined, String(err));
        throw err;
      } finally { releaseLock(tester.id); }
    };
  }
  // #282: the onboarding call: Gemini transcribes recording 1, the coach's model writes the call notes, and
  // #261 PR 2: Confirm creates a claimed entry and immediately runs the wake-up for it,
  // skipping the hold, quiet hours, the unanswered cap and reply-in-progress.
  deps.onboarding ??= {
    ...(config.gemini.apiKey ? { transcriber: createGeminiRecordingTranscriber({ apiKey: config.gemini.apiKey, model: config.gemini.transcribeModel }) } : {}),
    ...(config.claude.apiKey
      ? { model: createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: CALL_NOTES_MAX_TOKENS, effort: "medium", timeoutMs: 180_000 }) }
      : {}),
    firstStep: async (tester, now) => {
      const { runFirstStep } = await import("./schedule/first-step.js");
      await runFirstStep({
        db: deps.pipeline.db,
        log: { info: (...a: unknown[]) => console.log(...a), warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as Logger,
        sendblue: deps.pipeline.sendblue as SendblueClient | undefined,
        replier: deps.pipeline.replier,
        routing: routingOf(deps.pipeline),
        lineNumber: config.sendblue.number,
      }, tester, now);
    },
  };
  // Test mode (#14): a jump runs one tester's dispatcher tick, memory pass and summary.
  deps.jumper ??= (log) => {
    const p = deps.pipeline;
    const dayKeeper = createDayKeeper({ db, log, allowedNumbers: p.allowedNumbers, routing: routingOf(p), now: p.now });
    return createJumper({
      db,
      log,
      sendblue: deps.pipeline.sendblue,
      dayKeeper,
      dispatcher: dispatcherFor(deps, log, { lineNumber: config.sendblue.number }, dayKeeper),
      keeper: memoryKeeperFor(config, deps, log),
      consoleJobs: consoleJobsFor(config, deps, log),
      now: deps.pipeline.now,
    });
  };
  return deps;
}

/**
 * #261 follow-up #5: finish a planner run — mark succeeded or failed (no brief).
 * One place for the no-brief check, used by both the console and nightly paths.
 */
async function finishPlannerRun(db: Db, runId: string, testerId: string, result: import("./schedule/planner.js").PlannerResult, now: Date): Promise<void> {
  if (!result.briefWritten) {
    await recordRunEnd(db, runId, "failed", now, result.costUsd, "write_brief not called");
    await raiseAlert(db, { testerId, topic: "planner_no_brief", key: `planner_no_brief:${testerId}:${now.toISOString().slice(0, 10)}`, body: "Planner finished without writing a brief", at: now });
    return;
  }
  await recordRunEnd(db, runId, "succeeded", now, result.costUsd);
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

/** #261 PR 2: the dispatcher replaces the nudge scheduler. */
export function dispatcherFor(deps: AppDeps, log: Logger, config: { lineNumber?: string; wakeUpModel?: import("./claude/replier.js").ClaudeModel; wakeUpChecker?: import("./claude/replier.js").ClaudeModel; wakeUp?: import("./schedule/dispatcher.js").WakeUpFn }, dayKeeper?: import("./tracker/day-keeper.js").DayKeeper): Dispatcher {
  const p = deps.pipeline;
  const dk = dayKeeper ?? createDayKeeper({ db: p.db, log, allowedNumbers: p.allowedNumbers, routing: routingOf(p), now: p.now });
  const wakeUp = config.wakeUp ?? (p.replier?.startText
    ? createWakeUpFn({ db: p.db, log, replier: p.replier })
    : undefined);
  return createDispatcher({
    db: p.db,
    log,
    sendblue: p.sendblue,
    media: p.media,
    allowedNumbers: p.allowedNumbers,
    lineNumber: config.lineNumber,
    routing: routingOf(p),
    dayKeeper: dk,
    wakeUp,
    runPlanner: deps.runPlanner,
    allowGaps: p.allowGaps,
    // #312: a scheduled text waits while a reply (a step design can take minutes) is being written for them.
    ...(p.lines ? { replying: (phone: string) => p.lines!.isReplying(phone) } : {}),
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
export function memoryKeeperFor(config: Config, deps: AppDeps, log: Logger, opts?: { ruleSeedFailed?: boolean; pool?: import("./memory/tester-lock.js").LockPool }): MemoryKeeper {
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
  const designer = makeDesigner(config, p.db, p.media, p.watcher);
  return createMemoryKeeper({
    db: p.db,
    pool: opts?.pool,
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
    // #311: the person notes, on the planner's model (the same Sonnet), checked line by line by the checker.
    personNotes: plannerModel && checkerModel
      ? (tester, now) => nightlyNotes({ db: p.db, model: plannerModel, checker: checkerModel, log }, tester, now)
      : undefined,
    // #312: kickoffs without a step get one designed overnight, so the morning text needs no wait.
    ...(designer ? { stepDesign: (tester: Tester, now: Date) => designOvernight({ db: p.db, designer, log }, tester, now) } : {}),
    afterMemoryPass: plannerModel && checkerModel && !opts?.ruleSeedFailed
      ? async (tester, now) => {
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
            const result = await runPlanner({ db: p.db, log, model: plannerModel, checker: checkerModel, now, trigger: "nightly", plannerRunId: runId }, tester);
            await finishPlannerRun(p.db, runId, tester.id, result, now);
          } catch (err) {
            await recordRunEnd(p.db, runId, "failed", new Date(), undefined, String(err));
            log.error({ tester: tester.id, err: String(err) }, "Nightly planner run failed");
          } finally { releaseLock(tester.id); }
        }
      : undefined,
    // #442: the new planning pass, wired alongside the old planner. Layer 5 removes the old callbacks.
    planningPass: plannerModel
      ? async (tester, now) => {
          const { runPlanningPass } = await import("./planning/pass.js");
          await runPlanningPass({ db: p.db, log, model: plannerModel, checker: checkerModel, trigger: "nightly" }, tester, now);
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

/** #411: full photo reader for file chunks. Low effort like the describer — this is transcription,
 *  not reasoning. Higher max_tokens (8 000) leaves room for dense images. */
function makeFileReader(config: Config) {
  if (!config.claude.apiKey) return undefined;
  let reader: import("./media/reader.js").FileReader | undefined;
  return {
    async readPhoto(...args: Parameters<import("./media/reader.js").FileReader["readPhoto"]>) {
      if (!reader) {
        const { createFileReader } = await import("./media/reader.js");
        reader = createFileReader(createClaudeModel({ apiKey: config.claude.apiKey!, model: config.claude.model, maxTokens: 8000, effort: "low", timeoutMs: 90_000 }));
      }
      return reader.readPhoto(...args);
    },
    async readDocumentPage(...args: Parameters<import("./media/reader.js").FileReader["readDocumentPage"]>) {
      if (!reader) {
        const { createFileReader } = await import("./media/reader.js");
        reader = createFileReader(createClaudeModel({ apiKey: config.claude.apiKey!, model: config.claude.model, maxTokens: 8000, effort: "low", timeoutMs: 90_000 }));
      }
      return reader.readDocumentPage(...args);
    },
  } satisfies import("./media/reader.js").FileReader;
}

function makeSendblue(config: Config) {
  const sb = config.sendblue;
  return sb.apiKeyId && sb.apiKeySecret && sb.number
    ? createSendblueClient({ baseUrl: sb.baseUrl, apiKeyId: sb.apiKeyId, apiKeySecret: sb.apiKeySecret, fromNumber: sb.number })
    : undefined;
}

/**
 * #309: the app's notes (the status sheet, one-off notes) go in as system messages appended to each reply's
 * conversation, which only ever grows. False puts back #200's placement (the sheet at the end of their latest message,
 * rebuilt every round), with nothing else changed.
 */
export const APP_NOTES = true;

/**
 * #312: the step designer, on its own model and effort (`STEP_DESIGNER_MODEL`, `STEP_DESIGNER_EFFORT`). Each call
 * stops at the research deadline or its final minute, so the client's own timeout only backs that up.
 */
export function makeDesigner(config: Config, db: Db, media?: MediaStore, watcher?: VideoWatcher): StepDesigner | undefined {
  if (!config.claude.apiKey) return undefined;
  const model = createClaudeModel({
    apiKey: config.claude.apiKey,
    model: config.claude.designerModel,
    maxTokens: DESIGNER_MAX_TOKENS,
    effort: config.claude.designerEffort,
    timeoutMs: DESIGN_RESEARCH_MS + DESIGN_FINAL_MS,
  });
  return createStepDesigner({ db, model, modelName: config.claude.designerModel, effort: config.claude.designerEffort, media, watcher });
}

function makeCoach(config: Config, db: Db, media: MediaStore | undefined, watcher: VideoWatcher | undefined, replan?: (tester: Tester, now: Date) => void, scheduleHook?: import("./memory/store.js").ScheduleHook) {
  const designer = makeDesigner(config, db, media, watcher);
  return config.claude.apiKey
    ? createCoach({
        db,
        media,
        watcher,
        replan,
        scheduleHook,
        ...(designer ? { designer } : {}),
        appNotes: APP_NOTES,
        model: createClaudeModel({
          apiKey: config.claude.apiKey,
          model: config.claude.model,
          maxTokens: Math.max(config.claude.maxTokens, COACH_MAX_TOKENS),
          // #308: the default; the coach picks each call's own (`effortFor`: high only where it decides).
          effort: "medium",
          // #162: a reply that searches and opens pages takes 20 to 60 s.
          timeoutMs: WEB_TIMEOUT_MS,
          betas: COACH_BETAS,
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
        model: createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: CONSOLE_MAX_TOKENS, effort: "medium", timeoutMs: WEB_TIMEOUT_MS }),
      })
    : undefined;
}

export function makeMedia(config: Config) {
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
