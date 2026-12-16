import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { buildApp, type BuiltApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import { migrationsFolder } from "../src/db/paths.js";
import * as schema from "../src/db/schema.js";
import type { Replier } from "../src/claude/replier.js";
import { maskNumber } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import type { Dispatcher } from "../src/schedule/dispatcher.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { ReplyLines } from "../src/pipeline/conversation.js";
import { appDeps, memoryKeeperFor, dispatcherFor } from "../src/wiring.js";
import type { MemoryKeeper } from "../src/memory/keeper.js";
import { ensureRequiredPages, createPage, addEntry, writeDaily, addForgetTopic, updatePage } from "../src/memory/store.js";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { stepLog, type ConsoleCoach } from "../src/console/chat.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { TAKEAWAY_HEAD } from "../src/coach/today.js";
import { judgedSteps } from "../src/memory/views.js";
import { weekStart } from "../src/coach/week.js";
import { serviceDate, weekdayOf } from "../src/time.js";
import { addRequest, addThreadLine, claimRequest, closeRequest, COACH_AUTHOR } from "../src/console/requests.js";
import { addGuidance } from "../src/coaching/coaching.js";
import { listGuidance } from "../src/coaching/guidance.js";
import { raiseAlert } from "../src/console/alerts.js";
import { getTesterByPhone } from "../src/testers/testers.js";
import { startPause } from "../src/testers/pauses.js";
import { evalApiKey } from "./cli.js";
import { EvalClock, evalDay, zonedDate } from "./clock.js";
import { billedDollars, type BilledUsage } from "./cost.js";
import { currentPurpose, type SimLogger, type CallRecord, type ToolCallRecord } from "./sim/logger.js";
import type { MediaFetcher } from "../src/media/storage.js";
import { evalMediaFetcher, evalTranscriber, evalWatcher, parseMediaLine } from "./media.js";
import { localDate } from "../src/coach/state.js";
import { guessTimeZone } from "../src/testers/area-codes.js";
import { lineText, type CaseLine, type ConversationPlan, type ConversationResult, type LineCounts, type Seed, type TokenUsage, type TranscriptLine } from "./types.js";

const WEBHOOK_SECRET = "eval-webhook-secret";
const CONSOLE_SECRET = "eval-console-secret";
const LINE = "+15555550100";

/**
 * Stands in for Sendblue: records each text instead of sending it, and refuses any
 * number other than the one fake tester this app was built for.
 */
export class RecordingSendblue implements SendblueClient {
  readonly sent: { number: string; content: string; at: Date }[] = [];
  constructor(
    private readonly allowed: string,
    private readonly now: () => Date,
  ) {}
  async sendMessage(input: { number: string; content?: string }) {
    if (input.number !== this.allowed) throw new Error("Eval Sendblue only texts its own fake tester");
    this.sent.push({ number: input.number, content: input.content ?? "", at: this.now() });
    return { messageHandle: `eval-out-${this.sent.length}`, status: "QUEUED", raw: { status: "QUEUED", eval: true } };
  }
  async sendTypingIndicator() {
    return true;
  }
  async optIn(number: string) {
    if (number !== this.allowed) throw new Error("Eval Sendblue only touches its own fake tester");
  }
  /** #168: a founder's file is never really uploaded in the eval. */
  async uploadFile(file: { name: string }) {
    return `https://cdn.sendblue.eval/${file.name}`;
  }
}

/** Fake number in the reserved 555-01xx range, with the scenario's area code. */
export function fakeNumber(areaCode: string, index: number): string {
  return `+1${areaCode}55501${String(index % 100).padStart(2, "0")}`;
}

/**
 * Config for the eval's app: only the Claude settings come from the environment.
 * Sendblue, bucket and Speaches settings are never read, so no real client can be built.
 */
export function evalConfig(env: NodeJS.ProcessEnv, phone: string): Config {
  return loadConfig({
    DATABASE_URL: "pglite://in-memory",
    ANTHROPIC_API_KEY: evalApiKey(env),
    CLAUDE_MODEL: env.CLAUDE_MODEL,
    CLAUDE_MAX_TOKENS: env.CLAUDE_MAX_TOKENS,
    ALLOWED_NUMBERS: phone,
    TYPING_INDICATOR: "false",
    LOG_LEVEL: "silent",
    CONSOLE_PASSWORD: "eval-console-password",
    CONSOLE_SESSION_SECRET: CONSOLE_SECRET,
  });
}

/** #162: Anthropic's web search fee, per search ($10 per 1,000); opened pages cost only their tokens. */
export const SEARCH_DOLLARS = 0.01;

interface MessageUsage {
  model?: string;
  usage?: {
    input_tokens?: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    output_tokens?: number;
    server_tool_use?: { web_search_requests?: number } | null;
  };
}

/**
 * #162: a streamed response's model and final usage: `message_start` carries the model and the input side,
 * `message_delta` the final counts (output, and searches made), which win where both have one.
 */
export function usageFromStream(text: string): MessageUsage | undefined {
  let out: MessageUsage | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as { type?: string; message?: MessageUsage; usage?: Record<string, unknown> };
    if (event.type === "message_start" && event.message) out = { model: event.message.model, usage: { ...event.message.usage } };
    else if (event.type === "message_delta" && event.usage && out) {
      const set = Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v !== null && v !== undefined));
      out.usage = { ...out.usage, ...set };
    }
  }
  return out;
}

/** Blocks any request to Sendblue from this process, as a second lock behind the fake client. */
/** What a run's Claude calls really cost (the app's coach and memory pass, the grader, the simulator), as billed. */
export interface Meter {
  dollars: number;
  byModel: Record<string, BilledUsage>;
}

export function createMeter(): Meter {
  return { dollars: 0, byModel: {} };
}

/**
 * Blocks Sendblue for the run. With a meter, every Claude response is billed from the usage it reports: the
 * coach runs inside the app, so this is the only place its real cost (cache writes included) can be seen.
 */
export function guardFetch(meter?: Meter): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (/sendblue/i.test(url.hostname)) throw new Error("The eval must never call Sendblue");
    const res = await real(input, init);
    if (meter && res.ok && url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
      const bill = (body: MessageUsage | undefined) => {
        if (!body?.model || !body.usage) return;
        const u: BilledUsage = {
          input: body.usage.input_tokens ?? 0,
          cacheRead: body.usage.cache_read_input_tokens ?? 0,
          cacheWrite: body.usage.cache_creation_input_tokens ?? 0,
          output: body.usage.output_tokens ?? 0,
        };
        const m = (meter.byModel[body.model] ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
        for (const k of ["input", "cacheRead", "cacheWrite", "output"] as const) m[k] += u[k];
        meter.dollars += billedDollars(u, body.model) + (body.usage.server_tool_use?.web_search_requests ?? 0) * SEARCH_DOLLARS;
      };
      // #162: the coach and console chat stream (server-sent events), billed once the stream ends without holding it
      // up; everything else answers in one JSON body.
      if ((res.headers.get("content-type") ?? "").includes("event-stream")) {
        void res.clone().text().then((text) => bill(usageFromStream(text)), () => undefined);
      } else {
        bill((await res.clone().json().catch(() => undefined)) as MessageUsage | undefined);
      }
    }
    return res;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

/**
 * Like guardFetch, but also records every Claude API call in full detail to the SimLogger.
 * Captures: sim time, real time, duration, purpose, model, settings, complete request (system,
 * tools, messages), complete response (including thinking), stop reason, all token counts,
 * tool calls, failed calls and retries. Never logs API keys or auth headers.
 */
export function guardFetchWithLogger(
  meter: Meter,
  logger: SimLogger,
  simClock: () => Date,
  leakChecker?: {
    check(callId: string, purpose: string, reqBody: unknown): import("./sim/leak-check.js").LeakHit[];
  },
  /** Collected leak hits — caller passes an array and we push into it. */
  leakHits?: import("./sim/leak-check.js").LeakHit[],
): () => void {
  const real = globalThis.fetch;

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (/sendblue/i.test(url.hostname)) throw new Error("The eval must never call Sendblue");

    const isClaude = url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages";
    if (!isClaude) return real(input, init);

    // Parse the request body
    let reqBody: Record<string, unknown> = {};
    if (init?.body) {
      try { reqBody = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as ArrayBuffer)); }
      catch { /* non-JSON body */ }
    }

    const callId = logger.nextCallId();
    const { purpose, round } = currentPurpose();
    const realStart = (await import("./sim/shifted-date.js")).RealDate.now();
    const simTime = simClock().toISOString();

    // Leak check: scan non-persona requests for content the coach shouldn't see.
    if (leakChecker) {
      const hits = leakChecker.check(callId, purpose, reqBody);
      for (const hit of hits) {
        logger.logApp("error", simTime, `LEAK: ${hit.kind} in ${hit.purpose} call ${hit.callId}: ${hit.detail}`);
        leakHits?.push(hit);
      }
    }

    // Extract tool results from the PREVIOUS turn's messages (the follow-up request).
    extractToolResults(callId, reqBody, logger);

    // Build complete settings including effort and thinking.
    const settings: CallRecord["settings"] = {
      maxTokens: reqBody.max_tokens as number | undefined,
      temperature: reqBody.temperature as number | undefined,
      topP: reqBody.top_p as number | undefined,
      topK: reqBody.top_k as number | undefined,
      stream: reqBody.stream as boolean | undefined,
    };
    // Effort (Anthropic "thinking" beta).
    if (reqBody.thinking) settings.thinking = reqBody.thinking;
    // Anthropic betas header.
    const betasHeader = init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
      ? (init.headers as Record<string, string>)["anthropic-beta"] : undefined;
    if (betasHeader) settings.betas = betasHeader;

    let res: Response;
    let failed = false;
    let error: string | undefined;
    try {
      res = await real(input, init);
      if (!res.ok) { failed = true; error = `HTTP ${res.status}`; }
    } catch (err) {
      failed = true;
      error = err instanceof Error ? err.message : String(err);
      logger.logCall({
        id: callId, simTime, realTime: new Date(realStart).toISOString(),
        durationMs: (await import("./sim/shifted-date.js")).RealDate.now() - realStart,
        purpose, round, model: String(reqBody.model ?? "unknown"), settings,
        request: { system: reqBody.system, tools: reqBody.tools, messages: reqBody.messages },
        response: null, stopReason: null,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        webSearches: 0, cost: 0, error, failed: true,
      });
      throw err;
    }

    const { RealDate: RD } = await import("./sim/shifted-date.js");
    const durationMs = RD.now() - realStart;
    const isStream = (res.headers.get("content-type") ?? "").includes("event-stream");
    const clonedRes = res.clone();

    // Process the response — AWAIT it so logs are written before the next call.
    const processResponse = async () => {
      let responseBody: unknown;
      let usage: MessageUsage | undefined;

      if (isStream) {
        const text = await clonedRes.text().catch(() => "");
        usage = usageFromStream(text);
        const events: unknown[] = [];
        for (const line of text.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try { events.push(JSON.parse(line.slice(6))); } catch { /* skip */ }
        }
        responseBody = events;
      } else {
        responseBody = await clonedRes.json().catch(() => null);
        usage = responseBody as MessageUsage | undefined;
      }

      const tokens = {
        input: usage?.usage?.input_tokens ?? 0,
        cacheRead: usage?.usage?.cache_read_input_tokens ?? 0,
        cacheWrite: usage?.usage?.cache_creation_input_tokens ?? 0,
        output: usage?.usage?.output_tokens ?? 0,
      };
      const webSearches = usage?.usage?.server_tool_use?.web_search_requests ?? 0;
      const model = usage?.model ?? String(reqBody.model ?? "unknown");

      if (res.ok && usage?.model && usage.usage) {
        const u: BilledUsage = { input: tokens.input, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite, output: tokens.output };
        const m = (meter.byModel[model] ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
        for (const k of ["input", "cacheRead", "cacheWrite", "output"] as const) m[k] += u[k];
        meter.dollars += billedDollars(u, model) + webSearches * SEARCH_DOLLARS;
      }

      const cost = res.ok
        ? billedDollars({ input: tokens.input, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite, output: tokens.output }, model) + webSearches * SEARCH_DOLLARS
        : 0;

      let stopReason: string | null = null;
      if (isStream) {
        const evts = responseBody as { type?: string; delta?: { stop_reason?: string } }[];
        stopReason = evts?.find((e) => e.type === "message_delta")?.delta?.stop_reason ?? null;
      } else {
        stopReason = (responseBody as { stop_reason?: string } | null)?.stop_reason ?? null;
      }

      logger.logCall({
        id: callId, simTime, realTime: new Date(realStart).toISOString(), durationMs,
        purpose, round, model, settings,
        request: { system: reqBody.system, tools: reqBody.tools, messages: reqBody.messages },
        response: responseBody, stopReason, tokens, webSearches, cost, error, failed,
      });

      extractToolCalls(callId, responseBody, isStream, logger);
    };

    // Await so logs are ordered (the pipeline is sequential anyway).
    await processResponse().catch(() => undefined);

    return res;
  }) as typeof fetch;

  return () => { globalThis.fetch = real; };
}

/**
 * Extract tool_result blocks from the follow-up request's messages — these are the
 * results of tool calls from the PREVIOUS response. Each tool_result carries the
 * tool_use_id, the content (the result), and optionally is_error (refused).
 */
function extractToolResults(callId: string, reqBody: Record<string, unknown>, logger: SimLogger): void {
  const messages = reqBody.messages as { role?: string; content?: unknown }[] | undefined;
  if (!messages) return;
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
      if (block.type !== "tool_result") continue;
      logger.logToolCall({
        callId,
        toolName: "(result)",
        toolId: block.tool_use_id ?? "",
        input: null,
        result: block.content,
        refused: !!block.is_error,
        refusalReason: block.is_error ? String(block.content ?? "").slice(0, 200) : undefined,
      });
    }
  }
}

/** Extract tool use blocks from a Claude response and log each one. */
function extractToolCalls(callId: string, responseBody: unknown, isStream: boolean, logger: SimLogger): void {
  if (!responseBody) return;

  if (isStream) {
    const events = responseBody as { type?: string; index?: number; content_block?: { type?: string; name?: string; id?: string }; delta?: { type?: string; partial_json?: string } }[];
    const toolInputs = new Map<number, { name: string; id: string; jsonBuf: string }>();
    for (const event of events ?? []) {
      if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        toolInputs.set(event.index ?? toolInputs.size, { name: event.content_block.name ?? "", id: event.content_block.id ?? "", jsonBuf: "" });
      }
      if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta" && event.delta.partial_json) {
        const tool = toolInputs.get(event.index ?? -1);
        if (tool) tool.jsonBuf += event.delta.partial_json;
      }
    }
    for (const tool of toolInputs.values()) {
      let input: unknown;
      try { input = JSON.parse(tool.jsonBuf); } catch { input = tool.jsonBuf; }
      logger.logToolCall({ callId, toolName: tool.name, toolId: tool.id, input, result: null, refused: false });
    }
  } else {
    const body = responseBody as { content?: { type: string; name?: string; id?: string; input?: unknown }[] };
    for (const block of body?.content ?? []) {
      if (block.type === "tool_use") {
        logger.logToolCall({ callId, toolName: block.name ?? "", toolId: block.id ?? "", input: block.input, result: null, refused: false });
      }
    }
  }
}

export interface EvalApp {
  built: BuiltApp;
  db: Db;
  client: PGlite;
  sendblue: RecordingSendblue;
  clock: EvalClock;
  phone: string;
  /** The production nudge tick on the same app; the eval runs it when a case says "advance to". */
  dispatcher: Dispatcher;
  /** The overnight memory pass, for features that grade memory; ticked alongside the dispatcher. */
  keeper?: MemoryKeeper;
  /** Errors the nudge tick and memory pass logged (they never reach a message row), for the report. */
  backgroundErrors: string[];
  close(): Promise<void>;
}

const quietLog = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

/** Full-logging variant: writes every level to the SimLogger's app.log and keeps errors. */
function fullLog(errors: string[], sl: SimLogger, clock: EvalClock): Logger {
  const write = (level: string, obj: unknown, msg?: string) => {
    const text = [msg, (obj as { err?: { message?: string } } | undefined)?.err?.message].filter(Boolean).join(": ");
    sl.logApp(level, clock.now().toISOString(), text || JSON.stringify(obj));
    if (level === "error") errors.push(text);
  };
  return {
    info: (obj: unknown, msg?: string) => write("info", obj, msg),
    warn: (obj: unknown, msg?: string) => write("warn", obj, msg),
    error: (obj: unknown, msg?: string) => write("error", obj, msg),
    debug: (obj: unknown, msg?: string) => write("debug", obj, msg),
  } as unknown as Logger;
}

/** Quiet, except errors are kept: a nudge that keeps failing to be written would otherwise vanish. */
function errorKeepingLog(errors: string[]): Logger {
  const error = (obj: unknown, msg?: string) => {
    const err = (obj as { err?: { message?: string } } | undefined)?.err?.message;
    errors.push([msg, err].filter(Boolean).join(": "));
  };
  return { ...quietLog, error } as unknown as Logger;
}

/** The production app, built through src/wiring.ts, on a fresh in-memory database. */
export async function startEvalApp(opts: {
  config: Config;
  phone: string;
  clock: EvalClock;
  /** Tests pass a fake coach; the eval leaves this out and gets the real one from wiring. */
  replier?: Replier;
  /** Tests pass a fake console coach; the eval gets the real one from wiring. */
  consoleCoach?: ConsoleCoach;
  /** Run the overnight memory pass when the clock passes 3 am (the memory feature). */
  memory?: boolean;
  /** Use the real wake-up from wiring instead of the echo. The sim needs it; existing tests don't. */
  realWakeUp?: boolean;
  /** Override the media fetcher (the sim serves generated images; existing tests use fixtures). */
  fetchMedia?: MediaFetcher;
  /** When set, all log levels are written to the SimLogger's app.log. */
  simLogger?: SimLogger;
}): Promise<EvalApp> {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder });
  const sendblue = new RecordingSendblue(opts.phone, opts.clock.now);
  // In sim mode (simLogger set), enable production-parity features.
  // Remaining overrides that still differ from production:
  //   transcriber: evalTranscriber — no real Speaches server; voice notes carry their transcript inline.
  //   rewrapper: undefined — no ffmpeg; eval voice notes aren't real audio.
  //   watcher: evalWatcher — no Gemini; case videos carry what they show inline.
  //   sendblue: RecordingSendblue — no real SMS; texts are captured in memory.
  const isSim = !!opts.simLogger;
  const simMedia = isSim ? createInMemoryMediaStore() : undefined;
  const simDescriber = isSim ? await makeSimDescriber(opts.config) : undefined;
  const simFileReader = isSim ? await makeSimFileReader(opts.config) : undefined;
  const deps = appDeps(
    opts.config,
    db as unknown as Db,
    {
      sendblue,
      media: simMedia,
      transcriber: evalTranscriber,
      fetchMedia: opts.fetchMedia ?? evalMediaFetcher,
      describer: isSim ? simDescriber : undefined,
      fileReader: isSim ? simFileReader : undefined,
      rewrapper: undefined,
      watcher: evalWatcher,
      holdingAfterMs: isSim ? 0 : undefined, // 0 matches production (HOLDING_AFTER_MS)
      allowedNumbers: [opts.phone],
      now: opts.clock.now,
      lines: new ReplyLines({
        holdMs: opts.config.typingHoldSeconds * 1000,
        ...(isSim ? { graceMs: Math.round(opts.config.replyGraceSeconds * 1000) } : {}),
      }),
      ...(opts.replier ? { replier: opts.replier } : {}),
    },
    { webhookSecret: WEBHOOK_SECRET, logger: false, ...(opts.consoleCoach ? { consoleCoach: opts.consoleCoach } : {}) },
  );
  const built = await buildApp(deps);
  const backgroundErrors: string[] = [];
  // #261 PR 2: seed rules and wire an echo wake-up so "advance to" lines can send entries.
  const { syncRuleDefaults } = await import("../src/schedule/seed.js");
  try { await syncRuleDefaults(db as unknown as Db); } catch { /* non-fatal in eval */ }
  // The sim uses the real wake-up (through the full voice + coach path); existing tests use an echo.
  const wakeUpOverride = opts.realWakeUp
    ? undefined // dispatcherFor falls through to createWakeUpFn from wiring
    : (() => {
        const evalWakeUp: import("../src/schedule/dispatcher.js").WakeUpFn =
          async (_db, _t, entries) => ({ text: `nudge: ${entries[0]!.purpose.replace(/ \(fake planner\)$/, "")}`, reasoning: "eval echo" });
        return evalWakeUp;
      })();
  // When a simLogger is present, capture all log levels to app.log alongside errors.
  const bgLog = opts.simLogger ? fullLog(backgroundErrors, opts.simLogger, opts.clock) : errorKeepingLog(backgroundErrors);
  const dispatcher = dispatcherFor(deps, bgLog, { lineNumber: LINE, wakeUp: wakeUpOverride });
  const keeper = opts.memory ? memoryKeeperFor(opts.config, deps, bgLog) : undefined;
  return {
    built,
    db: db as unknown as Db,
    client,
    sendblue,
    clock: opts.clock,
    phone: opts.phone,
    dispatcher,
    keeper,
    backgroundErrors,
    async close() {
      await dispatcher.stop();
      await keeper?.stop();
      await built.queue.idle();
      await built.app.close();
      await client.close();
    },
  };
}

/** Sends one tester text through the real webhook and returns ZOH's replies to it. */
export async function textZoh(app: EvalApp, text: string, handle: string, mediaUrl = ""): Promise<TranscriptLine[]> {
  return textZohBurst(app, [{ text, mediaUrl }], handle);
}

/**
 * A case line holding several texts sent back to back (#16): "[photo x.jpg: …] +++ Not bad!".
 * The grader reads the line as written.
 */
export const BURST_SEPARATOR = " +++ ";

/**
 * Sends texts back to back, a second apart, without waiting for ZOH in between (#16), then
 * returns every reply ZOH sent once it has settled.
 */
export async function textZohBurst(app: EvalApp, texts: { text: string; mediaUrl?: string }[], handle: string): Promise<TranscriptLine[]> {
  const before = app.sendblue.sent.length;
  const handles: string[] = [];
  for (const [i, t] of texts.entries()) {
    if (i > 0) app.clock.advance(1_000);
    handles.push(texts.length > 1 ? `${handle}-${i + 1}` : handle);
    await postText(app, t.text, handles.at(-1)!, t.mediaUrl ?? "");
  }
  await app.built.queue.idle();
  const replies = app.sendblue.sent.slice(before).map((s) => ({ from: "zoh" as const, text: s.content, at: s.at.toISOString() }));
  // #162: what it searched, opened and watched for these replies, ahead of them, for the grader.
  const rows = await app.db.select({ timings: schema.messages.timings }).from(schema.messages).where(inArray(schema.messages.sendblueHandle, handles));
  const lookups = rows.flatMap((r) => String((r.timings as Record<string, unknown> | null)?.lookups ?? "").split("\n").filter(Boolean));
  const at = replies[0]?.at ?? app.clock.now().toISOString();
  return [...lookups.map((text) => ({ from: "lookup" as const, text, at })), ...replies];
}

/** How long after a tester's text ZOH's work on it happens, on the eval's clock (#131). */
export const REPLY_LAG_MS = 2_000;

/** Posts one tester text to the real webhook; doesn't wait for the reply. */
async function postText(app: EvalApp, text: string, handle: string, mediaUrl: string): Promise<void> {
  const at = app.clock.now();
  // #131: the reply is written after the text arrives, so ZOH's texts land after the ones they answer, as live.
  // Without this they shared its instant, and the count of ZOH's texts since proof ran one behind live.
  app.clock.advance(REPLY_LAG_MS);
  const res = await app.built.app.inject({
    method: "POST",
    url: "/webhooks/sendblue",
    headers: { "sb-signing-secret": WEBHOOK_SECRET },
    payload: {
      content: text,
      is_outbound: false,
      status: "RECEIVED",
      message_handle: handle,
      date_sent: at.toISOString(),
      from_number: app.phone,
      number: app.phone,
      to_number: LINE,
      sendblue_number: LINE,
      media_url: mediaUrl,
      message_type: "message",
      group_id: "",
      service: "iMessage",
    },
  });
  if (res.statusCode !== 200) throw new Error(`Webhook answered ${res.statusCode}`);
}

/** A case line that moves time instead of texting: "advance to 18:50". */
export const ADVANCE_LINE = /^advance to (\d{2}:\d{2})$/i;

/**
 * Moves the clock minute by minute to the next local `hhmm`, running the nudge tick each minute
 * as production does, and returns the texts ZOH started on the way.
 */
export async function advanceTo(app: EvalApp, hhmm: string, timeZone: string): Promise<TranscriptLine[]> {
  const now = app.clock.now();
  let target = zonedDate(localDate(now, timeZone), hhmm, timeZone);
  if (target <= now) target = zonedDate(localDate(now, timeZone, 1), hhmm, timeZone);
  const before = app.sendblue.sent.length;
  let next = Math.ceil(now.getTime() / 60_000) * 60_000;

  // #261 PR 2: seed entries for the dispatcher (the fake planner creates entries from rules).
  const tester = await getTesterByPhone(app.db, app.phone);
  if (tester) {
    const { fakePlannerTick } = await import("../test/helpers.js");
    await fakePlannerTick(app.db, tester, new Date(next));
  }

  for (; next <= target.getTime(); next += 60_000) {
    app.clock.set(new Date(next));
    await app.dispatcher.tick(app.clock.now());
    await app.keeper?.tick(app.clock.now());
  }
  app.clock.set(target);
  return app.sendblue.sent.slice(before).map((s) => ({ from: "zoh" as const, text: s.content, at: s.at.toISOString(), started: true }));
}

/** #282: a case line for the founder's Confirm on the onboarding call: ZOH writes and sends the first step. */
export const FIRST_STEP_LINE = /^founder confirms the first step$/i;

/** ZOH's first-step text on a seeded call (the seed's plan holds the step), as Confirm sends it. */
export async function confirmFirstStep(app: EvalApp): Promise<TranscriptLine[]> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) throw new Error("The first step needs a seeded tester on a call");
  const before = app.sendblue.sent.length;
  // #261 PR 2: firstStep is now runFirstStep (creates a claimed entry and runs the wake-up directly).
  // In the eval, we create a simple exact_text entry and send it via the dispatcher since we don't
  // have the full firstStep deps wired. The eval tests the coach's voice, not the dispatch path.
  const { addEntry } = await import("../src/schedule/store.js");
  const now = app.clock.now();
  const result = await addEntry(app.db, {
    testerId: tester.id,
    dueAt: new Date(now.getTime() + 1000),
    tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
    purpose: "First step from onboarding call",
    why: "Founder confirmed the call",
    createdBy: "founder",
    reason: "eval first step",
    now,
  });
  if ("entry" in result) {
    await app.dispatcher.tickTester(tester, new Date(now.getTime() + 2000));
  }
  app.clock.advance(30_000);
  return [
    { from: "founder", text: "Yanni confirms the first step in the console", at: app.clock.now().toISOString() },
    ...app.sendblue.sent.slice(before).map((s) => ({ from: "zoh" as const, text: s.content, at: s.at.toISOString(), started: true })),
  ];
}

/** A case line from a founder in the console chat: "console Yanni: ...", or "console Yanni (do it)" for clicking Do it on the newest draft (#155). */
export const CONSOLE_LINE = /^console (\w+)(?: \((do it)\))?(?:: ([\s\S]+))?$/i;

/**
 * Sends a founder's line through the real console chat route, as that founder, and returns it with
 * ZOH's console answer and any draft card it made (#155). "(do it)" clicks Do it on the newest open
 * draft instead, then runs one nudge tick a minute later, as production would, so a text it sends
 * joins the transcript.
 */
export async function consoleSay(app: EvalApp, line: RegExpExecArray): Promise<TranscriptLine[]> {
  const [, name, doIt, text] = line as unknown as [string, string, string | undefined, string | undefined];
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) throw new Error("A console line needs a tester: seed one first");
  const at = app.clock.now();
  const thread = () => app.db.select().from(schema.consoleMessages).where(eq(schema.consoleMessages.testerId, tester.id));
  const before = new Set((await thread()).map((r) => r.id));
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(at, name), CONSOLE_SECRET))}`;
  const post = (url: string, form: Record<string, string>) =>
    app.built.app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", cookie }, payload: new URLSearchParams(form).toString() });
  if (doIt) {
    const draft = (await thread()).filter((m) => m.kind === "draft" && m.draftStatus === "draft").sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime()).at(-1);
    if (!draft) throw new Error("(do it) needs an open draft from ZOH first");
    await post(`/console/testers/${tester.id}/drafts/${draft.id}/confirm`, {});
    const out: TranscriptLine[] = [{ from: "founder", text: `${name} clicks Do it on: ${draft.body}`, at: at.toISOString() }];
    const sendsBefore = app.sendblue.sent.length;
    app.clock.advance(60_000);
    await app.dispatcher.tick(app.clock.now());
    out.push(...app.sendblue.sent.slice(sendsBefore).map((s) => ({ from: "zoh" as const, text: s.content, at: s.at.toISOString(), started: true })));
    app.clock.advance(30_000);
    return out;
  }
  if (!text) throw new Error(`A console line needs words: ${line[0]}`);
  const res = await post(`/console/testers/${tester.id}/chat`, { text });
  if (res.statusCode !== 303) throw new Error(`Console chat answered ${res.statusCode}: ${res.body.slice(0, 200)}`);
  await app.built.queue.idle();
  const answers = (await thread())
    .filter((m) => !before.has(m.id) && ((m.kind === "coach" && m.author === COACH_AUTHOR) || m.kind === "draft"))
    .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())
    .map((m) => ({ from: "zoh" as const, text: m.kind === "draft" ? `[draft card: Do it / Change / Cancel] ${m.body}` : m.body, at: m.createdAt.toISOString(), console: true }));
  app.clock.advance(30_000);
  return [{ from: "founder", text: `${name}: ${text}`, at: at.toISOString() }, ...answers];
}

/**
 * The tester's dated step log as the console coach sees it, for the grader (console feature). With
 * `lessons`, also each day's proof and reflection and every lesson with its evidence (#103: the
 * look-back's facts are checked against what ZOH had).
 */
async function readStepLog(app: EvalApp, lessons = false): Promise<string | undefined> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) return undefined;
  const today = serviceDate(app.clock.now(), tester);
  const log = await stepLog(app.db, tester, today);
  if (!lessons) return log;
  // Read at the end: today's steps, their logs and anything ZOH saved during the conversation are in it.
  const week = await judgedSteps(app.db, tester.id, weekStart(today), today);
  const n = (verdict: string) => week.filter((j) => j.verdict === verdict).length;
  const notes = await app.db.select().from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), eq(schema.memoryEntries.type, "note"), eq(schema.memoryEntries.status, "current"))).orderBy(asc(schema.memoryEntries.createdAt));
  return [
    "(Read at the end of the conversation: today's steps and what ZOH saved during it are included.)",
    `This week (${weekStart(today)} to today): ${n("kept")} kept, ${n("partly_kept")} partly kept, ${n("missed")} missed, ${n("excused")} excused.`,
    log,
    ...notes.filter((e) => e.text.startsWith("Reflection on ") || e.text.startsWith(TAKEAWAY_HEAD)).map((e) => e.text),
  ].join("\n");
}

/** Plays the tester's side: returns the next text, or null when the tester is done. */
export interface Tester {
  next(transcript: TranscriptLine[]): Promise<string | null>;
  usage(): TokenUsage;
  /** Why it stopped when next() returned null. */
  readonly endReason: "simulator" | "script" | "case-problem";
  /** #230: how a case's waiting lines went out. */
  lines?(): LineCounts;
}

/** Replays a regression case's lines in order, one per turn, as written (a waiting line's wording, #230). */
export function scriptedTester(lines: (string | CaseLine)[]): Tester {
  let i = 0;
  return {
    endReason: "script",
    async next() {
      return i < lines.length ? lineText(lines[i++]!) : null;
    },
    usage: () => ({ input: 0, output: 0 }),
  };
}

/** Rough human pacing: reading and typing time grows with the length of the text. */
export function typingDelayMs(text: string): number {
  return 20_000 + Math.min(text.length, 300) * 300;
}

export interface RunOptions {
  maxTurns: number;
  index: number;
  env: NodeJS.ProcessEnv;
  replier?: Replier;
  consoleCoach?: ConsoleCoach;
  /** The feature grades memory: run the overnight pass and read back what it wrote. */
  memory?: boolean;
  /** Show the grader what ZOH saved during the run. */
  saved?: boolean;
  /** Show the grader the step log, lessons included, read at the end (console lines get it at the start). */
  record?: boolean;
  /** Tests only: the app once it's up (a fake console coach writes its drafts to its database). */
  onApp?: (app: EvalApp) => void;
}

/** Gap between seeded texts, which end a minute before the run's first text. */
const SEED_STEP_MS = 60_000;

/**
 * Puts a tester partway in: their row, saved answers, the conversation so far and, for an
 * active seed, a locked plan starting today. Returns that conversation as context lines.
 */
/**
 * #282: a brand-new tester, created a moment before their first text in the stage the case names: text onboarding
 * (where every new number started before #282) or waiting for an onboarding call (every new number since).
 */
async function startNewTester(app: EvalApp, phase: "onboarding" | "call"): Promise<TranscriptLine[]> {
  const { timeZone, status } = guessTimeZone(app.phone);
  const at = new Date(Math.min(Date.now(), app.clock.now().getTime()) - 60_000);
  await app.db.insert(schema.testers).values({ phone: app.phone, phase, timeZone, timeZoneStatus: status, consentAt: at, contextStartedAt: at });
  return [];
}

export async function seedTester(app: EvalApp, seed: Seed): Promise<TranscriptLine[]> {
  const now = app.clock.now();
  const gap = (seed.history.length + 1) * SEED_STEP_MS + seed.history_hours_ago * 60 * 60_000;
  const startedAt = new Date(now.getTime() - gap);
  // Stored rows get real times, like the messages the app itself stores (database default);
  // the eval clock only sets what the coach reads as "now" and the times the grader sees.
  const storedStart = new Date(Date.now() - gap);
  const { timeZone, status } = guessTimeZone(app.phone);
  // Seeded memory reaches further back: start their context before the oldest of it.
  const oldest = memoryDays(seed);
  // The earlier of the real and the eval clock's start: rows the run stamps on the eval clock (a founder's next
  // step confirmed in the console, #155) must count as after it, as they would in production.
  // #196: the team's seeded notes and requests count only from their context's start, so it starts before them.
  const teamHours = Math.max(0, ...seed.team.map((t) => t.hours_ago));
  const contextStart = new Date(
    Math.min(storedStart.getTime(), startedAt.getTime(), now.getTime() - teamHours * 60 * 60_000 - SEED_STEP_MS, oldest ? now.getTime() - (oldest + 1) * DAY_MS : Infinity),
  );
  const [tester] = await app.db
    .insert(schema.testers)
    .values({
      phone: app.phone,
      name: seed.name,
      goalSlug: seed.goal,
      phase: seed.plan ? "active" : seed.phase,
      timeZone,
      timeZoneStatus: status,
      consentAt: contextStart,
      contextStartedAt: contextStart,
      ...(seed.quiet_hours ? { quietHoursStart: seed.quiet_hours.start, quietHoursEnd: seed.quiet_hours.end, quietHoursChosen: true } : {}),
      styleNotes: "",
    })
    .returning();
  const a = seed.answers;
  await app.db.insert(schema.planInputs).values({
    testerId: tester!.id,
    goalSlug: seed.goal,
    what: a.what,
    where: a.where,
    when: a.when,
    howLong: a.how_long,
    tracksWith: a.tracks_with,
  });
  const earlierPlans: { step: string; days_ago: number }[] = [];
  if (seed.plan) {
    const p = seed.plan;
    for (const [i, e] of earlierPlans.entries()) {
      await app.db.insert(schema.plans).values({
        testerId: tester!.id,
        goalSlug: seed.goal,
        status: "locked",
        version: i + 1,
        step: e.step,
        place: p.place,
        stepTime: p.time,
        days: p.days,
        proof: p.proof,
        reason: p.reason,
        startDate: localDate(now, timeZone, -e.days_ago),
        commitment: "I'm in",
        lockedAt: new Date(now.getTime() - e.days_ago * DAY_MS),
      });
    }
    // Locked the day before day 1 (on the eval clock), so today's kickoff isn't skipped as "just
    // locked" and seeded step days count toward the slip ladder.
    const lockedAt = new Date(startedAt.getTime() - (p.started_days_ago + 1) * 24 * 60 * 60_000);
    // #196: a temporary lighter plan sits on top of their usual one, which comes back after it.
    if (p.temporary) {
      await app.db.insert(schema.plans).values({
        testerId: tester!.id,
        goalSlug: seed.goal,
        status: "locked",
        version: earlierPlans.length + 1,
        step: p.temporary.usual_step,
        place: p.place,
        stepTime: p.time,
        days: p.days,
        proof: p.proof,
        proofNote: p.proof_note,
        reason: p.reason,
        minutes: p.minutes,
        startDate: localDate(now, timeZone, -p.started_days_ago),
        commitment: "I'm in",
        lockedAt,
      });
    }
    const planVersion = earlierPlans.length + (p.temporary ? 2 : 1);
    const [plan] = await app.db.insert(schema.plans).values({
      testerId: tester!.id,
      goalSlug: seed.goal,
      status: "locked",
      version: planVersion,
      setupStep: p.setup_step,
      step: p.step,
      destination: p.destination,
      place: p.place,
      stepTime: p.time,
      days: p.days,
      proof: p.proof,
      proofNote: p.proof_note,
      reason: p.reason,
      minutes: p.minutes,
      startDate: localDate(now, timeZone, -p.started_days_ago),
      // #282: on an onboarding call the first plan has no commitment until their yes by text.
      commitment: seed.call ? null : "I'm in",
      needsReview: !seed.call,
      ...(p.temporary ? { endsOn: localDate(now, timeZone, p.temporary.ends_in_days), changeKind: "other" as const } : {}),
      lockedAt: p.temporary ? new Date(lockedAt.getTime() + 60_000) : lockedAt,
    }).returning();
    if (seed.call) {
      // #282: confirmed on the call, not locked by text yet: the hold is on and the call notes (if in) are in memory.
      await app.db.insert(schema.onboardingCalls).values({
        testerId: tester!.id,
        notes: seed.call.notes ?? null,
        box: { step: p.step, ...(seed.call.note ? { notes: seed.call.note } : {}) },
        confirmedAt: lockedAt,
        confirmedBy: "Yanni",
      });
    }
    if (seed.plan_review_alert) {
      await raiseAlert(app.db, { testerId: tester!.id, topic: "plan_review", key: `plan_review:${plan!.id}`, body: `Plan version ${plan!.version} to review`, planId: plan!.id, at: plan!.lockedAt ?? now });
    }
    for (const d of seed.step_days) {
      await app.db
        .insert(schema.stepDays)
        .values({
          testerId: tester!.id,
          date: localDate(now, timeZone, -d.days_ago),
          planId: plan!.id,
          status: d.status,
          step: d.step ?? null,
          note: d.note ?? null,
          proofSeen: d.proof_seen ?? null,
          reflection: d.reflection ?? null,
          movedTime: d.moved_time ?? null,
          howItWentSaid: d.how_it_went_said ?? null,
        });
    }
    if (seed.today_step) {
      const agreed = seed.today_step.agreed_hours_ago;
      await app.db.insert(schema.stepDays).values({
        testerId: tester!.id,
        date: localDate(now, timeZone),
        planId: plan!.id,
        step: seed.today_step.step,
        agreedAt: agreed === undefined ? null : new Date(now.getTime() - agreed * 60 * 60_000),
      });
    }
    for (const k of seed.takeaways) {
      await app.db.insert(schema.takeaways).values({
        testerId: tester!.id,
        goalSlug: seed.goal,
        day: localDate(now, timeZone, -k.days_ago),
        text: k.text,
        evidence: k.evidence,
        createdAt: new Date(now.getTime() - k.days_ago * DAY_MS),
      });
    }
    await seedNextSteps(app, tester!, seed, planVersion + 1, now);
  }
  // #196: the console as the founders left it, and a break in progress, through the app's own helpers.
  for (const t of seed.team) {
    const at = new Date(now.getTime() - t.hours_ago * 60 * 60_000);
    if (t.kind === "note") await addThreadLine(app.db, { testerId: tester!.id, kind: "note", author: "Yanni", body: t.body, at });
    else if (t.kind === "guidance") await addGuidance(app.db, tester!, t.body, "Yanni", at);
    else if (t.kind === "file") {
      // #168: as the console coach finds it once a founder's file has been read (the eval keeps no files).
      const name = t.name ?? "file.txt";
      const line = await addThreadLine(app.db, { testerId: tester!.id, kind: "founder", author: "Yanni", body: t.body, at, attachment: { key: `eval/${name}`, contentType: t.content_type ?? "text/plain", name } });
      await app.db.update(schema.consoleMessages).set({ mediaAccount: t.account ?? "" }).where(eq(schema.consoleMessages.id, line.id));
      await addThreadLine(app.db, { testerId: tester!.id, kind: "coach", author: COACH_AUTHOR, body: "Got it, I've read it.", at: new Date(at.getTime() + 1000) });
    } else {
      const request = await addRequest(app.db, { testerId: tester!.id, author: "Yanni", body: t.body, exact: false, sendNow: false, delivery: t.delivery, at, question: t.question });
      if (t.asked_hours_ago !== undefined) {
        // #169: ZOH already asked it then, in a text that went out.
        const asked = new Date(now.getTime() - t.asked_hours_ago * 60 * 60_000);
        await claimRequest(app.db, request.id, asked);
        await closeRequest(app.db, { request, status: "done", at: asked, line: "Done (seeded)" });
      }
    }
  }
  if (seed.pause) {
    const { started_hours_ago, until_days, reason } = seed.pause;
    await startPause(app.db, tester!, {
      at: new Date(now.getTime() - started_hours_ago * 60 * 60_000),
      ...(until_days ? { until: localDate(now, timeZone, until_days) } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  const context: TranscriptLine[] = [];
  for (const [i, line] of seed.history.entries()) {
    const at = new Date(startedAt.getTime() + i * SEED_STEP_MS);
    await app.db.insert(schema.messages).values({
      direction: line.from === "tester" ? "inbound" : "outbound",
      contactNumber: app.phone,
      lineNumber: LINE,
      content: line.text,
      ...(line.document
        ? {
            mediaUrl: parseMediaLine(`[document ${line.document.name}: ${line.document.text}]`)!.mediaUrl,
            mediaContentType: line.document.name.endsWith(".pdf") ? "application/pdf" : "text/plain",
            transcript: line.document.text,
          }
        : {}),
      createdAt: new Date(storedStart.getTime() + i * SEED_STEP_MS),
      // What the nudge tick reads as the text's time, on the eval clock.
      sentAt: at,
    });
    // The grader sees what the document said, as it does for a case's own media lines.
    const shown = line.document ? `[document ${line.document.name}: ${line.document.text}] ${line.text}` : line.text;
    context.push({ from: line.from, text: shown, at: at.toISOString() });
  }
  if (seed.memory) await seedMemory(app, tester!, seed.memory, now);
  if (seed.memory_fixture) await seedMemoryFromFixture(app, tester!, seed.memory_fixture, now);
  if (seed.person_notes) {
    const asOf = localDate(new Date(now.getTime() - 86_400_000), tester!.timeZone);
    await app.db.insert(schema.personNotes).values([
      { testerId: tester!.id, kind: "card", text: seed.person_notes.card, asOf, at: now },
      { testerId: tester!.id, kind: "priorities", text: seed.person_notes.priorities, asOf, at: now },
    ]);
  }
  if (seed.plan) await migrateSeed(app, tester!, now);
  // #168: a founder's file, as the grader needs it to judge the line ZOH writes about it.
  for (const t of seed.team.filter((x) => x.kind === "file")) {
    context.push({ from: "founder", text: `Yanni attached "${t.name ?? "file.txt"}" (what's in it: ${t.account ?? "not read"})`, at: new Date(now.getTime() - t.hours_ago * 60 * 60_000).toISOString() });
  }
  return context;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * #445: cases are still written in the old shape (a locked plan, step days, takeaways). The real migration turns the
 * seed into what the app runs on now (a goal page, commitment, rhythm, judged steps, logs); then today's step is
 * designed as the planning pass would have overnight, from the plan's own step and time, when today is one of its days.
 */
async function migrateSeed(app: EvalApp, seeded: schema.Tester, now: Date): Promise<void> {
  const { migrateTester } = await import("../src/migration/migrate.js");
  const { getTester } = await import("../src/testers/testers.js");
  const { addAccountabilityDetail, addEntry } = await import("../src/memory/store.js");
  const { upsertRhythmNeed } = await import("../src/planning/needs.js");
  const result = await migrateTester(app.db, seeded, { dryRun: false, goalPageOverrides: new Map() });
  if (result.skipped) throw new Error(`Seed couldn't be migrated: ${result.skipReason ?? "skipped"}`);
  const tester = (await getTester(app.db, seeded.id))!;
  const today = serviceDate(now, tester);
  const [plan] = await app.db.select().from(schema.plans).where(and(eq(schema.plans.testerId, tester.id), eq(schema.plans.status, "locked"))).orderBy(desc(schema.plans.version)).limit(1);
  if (!plan || !plan.days.includes(weekdayOf(today)) || (plan.startDate && plan.startDate > today)) return;
  const entries = await app.db.select().from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), eq(schema.memoryEntries.status, "open")));
  const commitment = entries.find((e) => e.type === "commitment");
  const rhythm = entries.find((e) => e.type === "rhythm");
  if (!commitment || !rhythm) return;
  const [todays] = await app.db.select().from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), eq(schema.memoryEntries.type, "step"), eq(schema.memoryEntries.when, today)));
  const [row] = await app.db.select().from(schema.stepDays).where(and(eq(schema.stepDays.testerId, tester.id), eq(schema.stepDays.date, today)));
  const step = todays ?? (await addEntry(app.db, { pageId: commitment.pageId, testerId: tester.id, type: "step", text: row?.step ?? plan.step, when: today }, now));
  if (!todays) await addAccountabilityDetail(app.db, step.id, tester.id, { commitmentId: commitment.id, period: "day", rhythmVersionId: rhythm.id });
  await upsertRhythmNeed(app.db, tester.id, step.id, rhythm.id, commitment.id, today, "day", [row?.movedTime ?? plan.stepTime]);
}

/**
 * The seeded goal as their focus and next steps as the founders left them.
 */
async function seedNextSteps(app: EvalApp, tester: schema.Tester, seed: Seed, version: number, now: Date): Promise<void> {
  const { timeZone } = tester;
  const daysAgo = (n: number) => new Date(now.getTime() - n * DAY_MS);
  await app.db.insert(schema.testerGoals).values({ testerId: tester.id, goalSlug: seed.goal, role: "focus", roleSince: daysAgo(seed.plan?.started_days_ago ?? 0) });
  for (const s of seed.suggestions) {
    await app.db.insert(schema.suggestions).values({
      testerId: tester.id,
      goalSlug: seed.goal,
      kind: s.kind,
      raisedBy: s.raised_by,
      proposal: s.proposal,
      reasoning: s.reasoning,
      newGoalSlug: s.new_goal,
      decision: s.decision,
      decidedBy: s.decision === "waiting" ? null : "Yanni",
      decidedKind: s.decided_kind,
      decidedProposal: s.decided_proposal,
      outcome: s.outcome,
      planChanges: s.plan_changes,
      deliveredAt: s.delivered_hours_ago !== undefined ? new Date(app.clock.now().getTime() - s.delivered_hours_ago * 3_600_000) : null,
    });
  }
}

/** How many days back a seed's memory reaches (0 without one). */
function memoryDays(seed: Seed): number {
  // Memory doesn't use days_ago; use 30 as a safe upper bound when present (matches 28-day plans).
  return seed.memory || seed.memory_fixture ? 30 : 0;
}

/** #253: seeds memory — the page tree, entries, dailies and forget topics — from a case's memory field. */
async function seedMemory(app: EvalApp, tester: schema.Tester, mem: NonNullable<Seed["memory"]>, now: Date): Promise<void> {
  const at = new Date(now.getTime() - 30 * DAY_MS); // pages created ~30 days ago

  // 1. Create a placeholder inbound message to use as source for entries.
  const [sourceMsg] = await app.db
    .insert(schema.messages)
    .values({
      direction: "inbound",
      contactNumber: app.phone,
      lineNumber: LINE,
      content: "(memory seed source)",
      createdAt: at,
      sentAt: at,
    })
    .returning();
  const sourceId = sourceMsg!.id;

  // 2. Create the four required pages (root, Coaching, People, Places).
  const required = await ensureRequiredPages(app.db, tester, at);

  // Build a map from page title to page for parent lookups.
  const pageByTitle = new Map<string, schema.MemoryPage>();
  pageByTitle.set(required.root.title, required.root);
  pageByTitle.set("Coaching", required.coaching);
  pageByTitle.set("People", required.people);
  pageByTitle.set("Places", required.places);

  // 3. Update required pages with case data (about, entries on root, etc.).
  for (const p of mem.pages) {
    if (p.kind === "root" || p.kind === "coaching" || p.kind === "people" || p.kind === "places") {
      const page =
        p.kind === "root" ? required.root
        : p.kind === "coaching" ? required.coaching
        : p.kind === "people" ? required.people
        : required.places;
      // Update about and other_names if the case provided them.
      if (p.about || p.other_names.length > 0) {
        await updatePage(app.db, page, { about: p.about || undefined, otherNames: p.other_names.length > 0 ? p.other_names : undefined }, at);
      }
      // Add entries on the required page.
      for (const e of p.entries) {
        const entry = await addEntry(app.db, {
          pageId: page.id,
          testerId: tester.id,
          type: e.type,
          text: e.text,
          detail: e.detail,
          when: e.when,
          sourceMessageId: sourceId,
        }, at);
        // Honour non-default status (e.g. an entry seeded as "open" for followups gets that from addEntry,
        // but "expired" or "done" need an explicit update).
        if (e.status !== "current" && e.status !== "open") {
          await app.db.update(schema.memoryEntries).set({ status: e.status }).where(eq(schema.memoryEntries.id, entry.id));
        }
      }
    }
  }

  // 4. Create tier-1 pages (area, project) first, so tier-2 pages can find their parent.
  for (const p of mem.pages) {
    if (p.kind !== "area" && p.kind !== "project") continue;
    const parentId = p.parent_title ? pageByTitle.get(p.parent_title)?.id ?? required.root.id : required.root.id;
    const result = await createPage(app.db, tester.id, {
      kind: p.kind,
      title: p.title,
      about: p.about,
      otherNames: p.other_names,
      status: p.status,
      goalSlug: p.goal_slug,
      parentId,
    }, at);
    if (!result.ok) throw new Error(`seedMemory area/project: ${result.error}`);
    pageByTitle.set(p.title, result.value);
    for (const e of p.entries) {
      const entry = await addEntry(app.db, {
        pageId: result.value.id,
        testerId: tester.id,
        type: e.type,
        text: e.text,
        detail: e.detail,
        when: e.when,
        sourceMessageId: sourceId,
      }, at);
      if (e.status !== "current" && e.status !== "open") {
        await app.db.update(schema.memoryEntries).set({ status: e.status }).where(eq(schema.memoryEntries.id, entry.id));
      }
    }
  }

  // 5. Create tier-2 pages (goal, person, place).
  for (const p of mem.pages) {
    if (p.kind !== "goal" && p.kind !== "person" && p.kind !== "place") continue;
    const defaultParent =
      p.kind === "person" ? required.people
      : p.kind === "place" ? required.places
      : undefined; // goal needs an area parent
    const parentId = p.parent_title ? pageByTitle.get(p.parent_title)?.id ?? defaultParent?.id : defaultParent?.id;
    if (!parentId) throw new Error(`seedMemory: ${p.kind} page "${p.title}" needs a parent (parent_title or a default)`);
    const result = await createPage(app.db, tester.id, {
      kind: p.kind,
      title: p.title,
      about: p.about,
      otherNames: p.other_names,
      status: p.status,
      goalSlug: p.goal_slug,
      parentId,
    }, at);
    if (!result.ok) throw new Error(`seedMemory ${p.kind}: ${result.error}`);
    pageByTitle.set(p.title, result.value);
    for (const e of p.entries) {
      const entry = await addEntry(app.db, {
        pageId: result.value.id,
        testerId: tester.id,
        type: e.type,
        text: e.text,
        detail: e.detail,
        when: e.when,
        sourceMessageId: sourceId,
      }, at);
      if (e.status !== "current" && e.status !== "open") {
        await app.db.update(schema.memoryEntries).set({ status: e.status }).where(eq(schema.memoryEntries.id, entry.id));
      }
    }
  }

  // 6. Daily summaries.
  for (const d of mem.daily) {
    await writeDaily(app.db, tester.id, d.date, d.summary, [sourceId], at);
  }

  // 7. Forget topics.
  for (const topic of mem.forget_topics) {
    await addForgetTopic(app.db, tester.id, topic, at);
  }

  // 8. #422: Seed files and link file pointers on entries.
  if (mem.files?.length) {
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const { addEntrySource } = await import("../src/memory/store.js");
    const fileIdByRef = new Map<string, string>();
    for (const f of mem.files) {
      const file = await createFile(app.db, { testerId: tester.id, messageId: sourceId, kind: f.kind, summary: f.summary }, at);
      fileIdByRef.set(f.ref, file.id);
      for (const c of f.chunks) {
        await createChunk(app.db, { fileId: file.id, testerId: tester.id, heading: c.heading, text: c.text }, at);
      }
    }
    // Link entries that reference a file
    const allEntries = await app.db.select().from(schema.memoryEntries).where(eq(schema.memoryEntries.testerId, tester.id));
    // Build a map from entry text to the case entry's file_ref
    const entryFileRefs = new Map<string, string>();
    for (const p of mem.pages) {
      for (const e of p.entries) {
        if (e.file_ref) entryFileRefs.set(e.text, e.file_ref);
      }
    }
    for (const dbEntry of allEntries) {
      const ref = entryFileRefs.get(dbEntry.text);
      if (ref && fileIdByRef.has(ref)) {
        await addEntrySource(app.db, dbEntry.id, tester.id, "file", fileIdByRef.get(ref)!);
      }
    }
  }

  // 9. Mark memory as filed through yesterday.
  await app.db.update(schema.testers).set({ memoryThrough: localDate(now, tester.timeZone, -1) }).where(eq(schema.testers.id, tester.id));
}

/**
 * #258: seed memory from a lab night-28 fixture (MemorySnapshot format).
 * Reconstructs the page tree from page kinds and converts mapped facts back to entries.
 */
async function seedMemoryFromFixture(app: EvalApp, tester: schema.Tester, fixtureName: string, now: Date): Promise<void> {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const fixturePath = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "memory-v2", `${fixtureName}-night-28.json`);
  const snapshot = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as import("./memory-lab/snapshot.js").MemorySnapshot;

  // Convert the snapshot into the Seed["memory"] format and delegate to seedMemory.
  const pages: NonNullable<Seed["memory"]>["pages"] = [];
  const daily: NonNullable<Seed["memory"]>["daily"] = [];

  // Separate daily pages from real pages; build a title-to-kind map for parent reconstruction.
  for (const p of snapshot.pages) {
    if (p.kind === "daily") {
      daily.push({ date: p.date ?? p.title, summary: p.summary ?? p.body ?? "" });
      continue;
    }
    // The snapshot maps v2 kinds into the v1 MemoryPage type; cast to access v2-specific kinds.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- v2 kinds aren't in the v1 union
    const kind = p.kind as any as string;
    // Skip v1-only kinds that slipped through
    if (kind === "self" || kind === "preferences" || kind === "subject") continue;
    const pageId = p.id;
    // Find this page's facts (entries in the snapshot)
    const pageFacts = snapshot.facts.filter((f) => f.pageId === pageId);
    const entries = pageFacts.map((f) => {
      // section is "${type}:${status}" for entries
      const [type, status] = f.section.split(":") as [string, string];
      return {
        type: type as "fact" | "note" | "unsure" | "todo" | "event" | "followup",
        text: f.text,
        when: f.label ?? undefined,
        status: (status ?? "current") as "current" | "expired" | "open" | "done" | "dropped",
      };
    });
    // Determine parent_title from the kind hierarchy
    let parent_title: string | undefined;
    if (kind === "person") parent_title = "People";
    else if (kind === "place") parent_title = "Places";
    // goal/area/project: parent is reconstructed by looking for the matching area
    // For goals, we look for an area page whose title appears in the goal's goalSlug or title
    else if (kind === "goal") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- "area" is a v2 kind
      const area = snapshot.pages.find((pp) => (pp.kind as any) === "area" && pp.id !== p.id);
      parent_title = area?.title;
    }
    pages.push({
      kind: kind as NonNullable<Seed["memory"]>["pages"][0]["kind"],
      title: p.title,
      about: p.summary ?? "",
      other_names: [],
      parent_title,
      goal_slug: p.goalSlug ?? undefined,
      status: (p.status ?? "active") as "active" | "paused" | "done" | "past",
      entries,
    });
  }

  await seedMemory(app, tester, { pages, daily, forget_topics: [], files: [] }, now);
}

/** Runs one conversation end to end against a fresh app and reads back what was saved. */
export async function runConversation(plan: ConversationPlan, tester: Tester, opts: RunOptions): Promise<ConversationResult> {
  const phone = fakeNumber(plan.areaCode, opts.index);
  const clock = new EvalClock(zonedDate(evalDay(plan.startDay), plan.startTime, plan.timeZone));
  const app = await startEvalApp({ config: evalConfig(opts.env, phone), phone, clock, replier: opts.replier, consoleCoach: opts.consoleCoach, memory: opts.memory });
  opts.onApp?.(app);
  const context = plan.seed ? await seedTester(app, plan.seed) : await startNewTester(app, plan.regression?.startsOn ?? "onboarding");
  // #230: what ZOH can see about a seeded tester, from the coach's own status sheet, so the grader judges with it.
  const knew = plan.seed ? await readCoachSheet(app, clock.now()) : undefined;
  // What ZOH knew going in, so the grader judges a fact it later forgot against memory as it was.
  const memoryBefore = opts.memory ? await readMemory(app) : undefined;
  const record = plan.regression?.testerLines.some((l) => CONSOLE_LINE.test(lineText(l).trim())) ? await readStepLog(app) : undefined;
  const savedBefore = opts.saved ? await savedIds(app) : undefined;
  const transcript: TranscriptLine[] = [];
  let endedBy: ConversationResult["endedBy"] = "turn-cap";
  let error: string | undefined;
  try {
    for (let turn = 1; turn <= opts.maxTurns; turn++) {
      const text = await tester.next([...context, ...transcript]);
      if (text === null) {
        endedBy = tester.endReason;
        break;
      }
      const advance = ADVANCE_LINE.exec(text.trim());
      if (advance) {
        transcript.push(...(await advanceTo(app, advance[1]!, plan.timeZone)));
        continue;
      }
      if (FIRST_STEP_LINE.test(text.trim())) {
        transcript.push(...(await confirmFirstStep(app)));
        continue;
      }
      const founder = CONSOLE_LINE.exec(text.trim());
      if (founder) {
        transcript.push(...(await consoleSay(app, founder)));
        continue;
      }
      // The grader reads the line as written ("[photo ...: what it shows] caption"); ZOH gets the media.
      transcript.push({ from: "tester", text, at: clock.now().toISOString() });
      clock.advance(5_000);
      const texts = text.split(BURST_SEPARATOR).map((part) => {
        const media = parseMediaLine(part);
        return { text: media?.caption ?? part, mediaUrl: media?.mediaUrl };
      });
      // #312: real time to the reply, so a side-by-side can show what a step design costs in waiting.
      const started = Date.now();
      const replies = await textZohBurst(app, texts, `eval-${plan.key}-${turn}`);
      const first = replies.find((l) => l.from === "zoh");
      if (first) first.ms = Date.now() - started;
      transcript.push(...replies);
      clock.advance(typingDelayMs(text));
    }
  } catch (err) {
    endedBy = "error";
    error = err instanceof Error ? err.message : String(err);
  }
  try {
    const savedState = await readSavedState(app.client, phone);
    // #309: binding mismatches the replies' calls reported (earlier reasoning whose conversation changed), summed.
    const messages = await app.client.query<{ n: number; errors: string[] | null; mismatches: number }>(
      "select count(*)::int as n, array_remove(array_agg(distinct error), null) as errors, coalesce(sum((timings->>'binding_mismatches')::int), 0)::int as mismatches from messages",
    );
    const row = messages.rows[0];
    return {
      plan,
      phone,
      context,
      transcript,
      endedBy,
      error,
      ...(tester.lines ? { lines: tester.lines() } : {}),
      ...(knew ? { knew } : {}),
      // #103: the look-back's facts include today's step, so its log is read once the conversation is over.
      ...(opts.record ? { record: await readStepLog(app, true) } : record ? { record } : {}),
      ...(savedBefore ? { saved: await readSaved(app, savedBefore) } : {}),
      ...(opts.memory ? { memory: `--- At the start of the conversation ---\n${memoryBefore}\n\n--- At the end ---\n${await readMemory(app)}` } : {}),
      savedState,
      messageCount: row?.n ?? 0,
      ...(row?.mismatches ? { bindingMismatches: row.mismatches } : {}),
      appErrors: [...new Set([...(row?.errors ?? []), ...app.backgroundErrors])],
      usage: tester.usage(),
    };
  } finally {
    await app.close();
  }
}

/** #230: the coach's status sheet for the tester as it would build it now, the same code ZOH's replies read. */
async function readCoachSheet(app: EvalApp, now: Date): Promise<string | undefined> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) return undefined;
  // #445: with the sheet, what they've agreed to and how it's going (the coach reads both), and what they've logged.
  const { accountabilityBlock } = await import("../src/coach/accountability-context.js");
  const logs = await app.db.select({ text: schema.memoryEntries.text, when: schema.memoryEntries.when }).from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), eq(schema.memoryEntries.type, "log"))).orderBy(asc(schema.memoryEntries.createdAt));
  const sheet = [
    buildStateBlock(await loadCoachState(app.db, tester, { now, isFirstText: false })),
    await accountabilityBlock(app.db, tester, now),
    ...(logs.length ? [`LOGS\n${logs.map((l) => `- ${l.when ?? ""}: ${l.text}`).join("\n")}`] : []),
  ].join("\n\n");
  // #282: what the call covered sits in ZOH's memory block; the grader needs it to judge a re-asked question.
  const [call] = await app.db.select({ notes: schema.onboardingCalls.notes }).from(schema.onboardingCalls).where(eq(schema.onboardingCalls.testerId, tester.id));
  return call?.notes ? `${sheet}\n\nFROM THEIR ONBOARDING CALL (in ZOH's memory)\n${call.notes}` : sheet;
}

/**
 * Every row, outside the messages log, that belongs to this tester: rows holding their
 * number, then rows pointing at those rows' ids (e.g. a goal or plan inputs keyed by tester id).
 * Generic on purpose, so it picks up whatever tables T1 and T2 add.
 */
export async function readSavedState(client: PGlite, phone: string): Promise<Record<string, unknown[]>> {
  const tables = await client.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'messages' order by table_name",
  );
  const rowsByTable = new Map<string, Record<string, unknown>[]>();
  for (const { table_name } of tables.rows) {
    const rows = await client.query<Record<string, unknown>>(`select * from "${table_name.replace(/"/g, '""')}"`);
    rowsByTable.set(table_name, rows.rows);
  }
  const keys = new Set<unknown>([phone]);
  const picked = new Map<string, Set<Record<string, unknown>>>();
  // Two hops covers tester -> goal/plan rows -> rows keyed by those.
  for (let hop = 0; hop < 3; hop++) {
    for (const [table, rows] of rowsByTable) {
      for (const row of rows) {
        if (Object.values(row).some((v) => keys.has(v))) {
          if (!picked.has(table)) picked.set(table, new Set());
          picked.get(table)!.add(row);
          if (row.id !== undefined) keys.add(row.id);
        }
      }
    }
  }
  const out: Record<string, unknown[]> = {};
  for (const [table, rows] of picked) out[table] = [...rows].map((row) => plainRow(row, phone));
  return out;
}

/** Ids of the tester's flags, pauses, commitments, logs, judgments and notes, so the run's new ones can be told apart (rows carry the real clock). */
export async function savedIds(app: Pick<EvalApp, "db" | "phone">): Promise<Set<string>> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) return new Set();
  const rows = [
    ...(await app.db.select({ id: schema.flags.id }).from(schema.flags).where(eq(schema.flags.testerId, tester.id))),
    ...(await app.db.select({ id: schema.pauses.id }).from(schema.pauses).where(eq(schema.pauses.testerId, tester.id))),
    // #445: what they've agreed to, logged and been judged on, and the notes ZOH saved, are memory entries.
    ...(await app.db.select({ id: schema.memoryEntries.id }).from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), inArray(schema.memoryEntries.type, [...SAVED_KINDS])))),
    ...(await app.db.select({ id: schema.suggestions.id }).from(schema.suggestions).where(eq(schema.suggestions.testerId, tester.id))),
    // #366: the schedule as it stood: entries by id, and each rule by id with its on/off and time, so a change shows.
    ...(await app.db.select({ id: schema.scheduleEntries.id }).from(schema.scheduleEntries).where(and(eq(schema.scheduleEntries.testerId, tester.id), eq(schema.scheduleEntries.status, "pending")))),
    ...(await app.db.select().from(schema.rules).where(eq(schema.rules.testerId, tester.id))).map((r) => ({ id: ruleMark(r) })),
    ...(tester.plannerExtras ? [{ id: EXTRAS_ON }] : []),
  ];
  return new Set(rows.map((r) => r.id));
}

const EXTRAS_ON = "extras:on";
/** #445: the entry kinds a run can save that the page shows. */
const SAVED_KINDS = ["commitment", "rhythm", "log", "judgment", "note"] as const;
/** A rule as it stands: any change to whether it's on, its days or its time makes a new mark. */
const ruleMark = (r: schema.Rule) => `${r.id}:${r.active}:${JSON.stringify(r.days)}:${r.window.from}-${r.window.to}`;

/**
 * #366: what ZOH did to their texts and passed to the team during the run, one line each: a repeating text turned
 * off, on or retimed, a text added or cancelled, an idea saved for the team. Without these, "done" on the page
 * can't be told from done.
 */
export async function scheduleSaved(db: Db, tester: schema.Tester, before: Set<string>): Promise<string[]> {
  const at = (d: Date) => `${localDate(d, tester.timeZone)} ${d.toLocaleTimeString("en-US", { timeZone: tester.timeZone, hour: "numeric", minute: "2-digit" })}`;
  const ruleRows = await db.select().from(schema.rules).where(eq(schema.rules.testerId, tester.id));
  const entries = await db.select().from(schema.scheduleEntries).where(eq(schema.scheduleEntries.testerId, tester.id)).orderBy(asc(schema.scheduleEntries.dueAt));
  const ideas = await db.select().from(schema.suggestions).where(eq(schema.suggestions.testerId, tester.id)).orderBy(asc(schema.suggestions.createdAt));
  return [
    // A rule first copied in during the run isn't a change: only one that was turned off or changed (customized).
    ...ruleRows.filter((r) => !before.has(ruleMark(r)) && (r.customized || !r.active)).map((r) => `Repeating text "${r.title}": now ${r.active ? "on" : "off"}, ${JSON.stringify(r.days)} ${r.window.from} to ${r.window.to}`),
    ...(before.has(EXTRAS_ON) === tester.plannerExtras ? [] : [`The planner's extra texts: now ${tester.plannerExtras ? "on" : "off"}`]),
    ...entries.filter((e) => !before.has(e.id)).map((e) => `Text planned for ${at(e.dueAt)} (${e.testerAsked ? "they asked" : e.createdBy}, ${e.status}): ${e.purpose}`),
    ...entries.filter((e) => before.has(e.id) && e.status === "cancelled").map((e) => `Text for ${at(e.dueAt)} cancelled: ${e.purpose} (${e.outcome ?? "no reason"})`),
    ...ideas.filter((s) => !before.has(s.id)).map((s) => `For the team (${s.kind}${s.newGoalSlug ? `, ${s.newGoalSlug}` : ""}, ${s.raisedBy === "tester" ? "they asked" : `raised by ${s.raisedBy}`}): ${s.proposal}${s.reasoning ? ` | ${s.reasoning}` : ""}`),
  ];
}

/**
 * Flags, pauses, plan versions and takeaways ZOH saved during the run, step days with a reflection or a
 * step set ahead (#77), and the style it ended on, one line each.
 */
export async function readSaved(app: EvalApp, before: Set<string>): Promise<string> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) return "(no tester)";
  const fresh = <T extends { id: string }>(rows: T[]) => rows.filter((r) => !before.has(r.id));
  const flagged = fresh(await app.db.select().from(schema.flags).where(eq(schema.flags.testerId, tester.id)));
  const paused = fresh(await app.db.select().from(schema.pauses).where(eq(schema.pauses.testerId, tester.id)));
  const entries = fresh(await app.db.select().from(schema.memoryEntries).where(and(eq(schema.memoryEntries.testerId, tester.id), inArray(schema.memoryEntries.type, [...SAVED_KINDS]))).orderBy(asc(schema.memoryEntries.createdAt)));
  const details = new Map((await app.db.select().from(schema.memoryEntryAccountability).where(eq(schema.memoryEntryAccountability.testerId, tester.id))).map((d) => [d.entryId, d]));
  // #169: what ZOH recorded for the team's questions.
  const questions = (await app.db.select().from(schema.consoleMessages).where(and(eq(schema.consoleMessages.testerId, tester.id), eq(schema.consoleMessages.question, true)))).filter(
    (q) => q.answerStatus,
  );
  const style = `Style now: ${tester.styleNotes ? `notes: ${tester.styleNotes}` : "no notes"}${tester.stoppedAt ? "; stopped" : ""}`;
  // #300, #445: on the onboarding call, whether their yes by text (make_commitment) lifted the hold.
  const [call] = await app.db.select({ lockedAt: schema.onboardingCalls.planLockedAt }).from(schema.onboardingCalls).where(eq(schema.onboardingCalls.testerId, tester.id));
  const callLock = call ? [call.lockedAt ? "Their onboarding call: their yes was saved (make_commitment), and the hold is off" : "Their onboarding call: no commitment saved yet (make_commitment never succeeded)"] : [];
  // #158: a guidance line their own request overrode (save_preference named it).
  const overridden = (await listGuidance(app.db, tester.id)).filter((g) => g.overriddenBy);
  const lines = [
    ...callLock,
    ...flagged.map((f) => `Flag ${f.kind}: ${f.detail ?? ""}`),
    ...paused.map((x) => `Pause: ${x.reason ?? "no reason"}${x.until ? `, back on ${x.until}` : ""}`),
    ...entries.map((e) => {
      const d = details.get(e.id);
      if (e.type === "log") return `Log: ${e.text}${d?.amountLabel ? ` (${[d.amountValue, d.amountLabel].filter(Boolean).join(" ")})` : ""}`;
      if (e.type === "judgment") return `Verdict ${d?.verdict ?? "?"}: ${d?.verdictReason ?? ""}`;
      if (e.type === "note") return `Note: ${e.text}`;
      return `New ${e.type}${e.status === "expired" ? " (since replaced)" : ""}: ${e.text}${d?.quotedYes ? `, on their words "${d.quotedYes}"` : ""}`;
    }),
    ...questions.map((q) => `Team question "${q.body}": ${q.answerStatus === "answered" ? `recorded their answer: ${q.answer}` : "recorded that they talked past it"}`),
    ...overridden.map((g) => `Team guidance "${g.text}": marked overridden by their request "${g.overriddenBy}"`),
    ...(await scheduleSaved(app.db, tester, before)),
  ];
  return [...(lines.length ? lines : ["Nothing flagged, paused or changed."]), style].join("\n");
}

/** The tester's memory as the coach would read it (v2 rendering). */
export async function readMemory(app: EvalApp): Promise<string> {
  const tester = await getTesterByPhone(app.db, app.phone);
  if (!tester) return "(no tester)";
  const { renderMemory } = await import("../src/memory/writer.js");
  const v2 = await renderMemory(app.db, tester);
  // ZOH also sees how their steps went; show the verdicts so counts can be checked.
  const judged = (await judgedSteps(app.db, tester.id, "2000-01-01", "2999-12-31")).reverse();
  const record = `Steps judged, newest first: ${judged.map((j) => `${j.date} ${j.verdict}`).join(", ") || "none"}`;
  return `${v2 || "(no memory)"}\n\n${record}`;
}

/** JSON-friendly, with the (fake) number masked like everywhere else. */
function plainRow(row: Record<string, unknown>, phone: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v === phone ? maskNumber(phone) : v]),
  );
}

// ---- Sim-mode helpers ----

/** In-memory MediaStore so ZOH can reopen photos it stored earlier in the conversation. */
function createInMemoryMediaStore(): import("../src/media/storage.js").MediaStore {
  const store = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    async put(key, body, contentType) { store.set(key, { bytes: new Uint8Array(body), contentType }); },
    async get(key) { return store.get(key); },
    async delete(key) { store.delete(key); },
    async check() { /* in-memory, always available */ },
    async presign(key) { return `mem://${key}`; },
    async list(prefix) { return [...store.keys()].filter((k) => k.startsWith(prefix)); },
  };
}

/** Create the real photo describer for sim mode (same as production's makeDescriber). */
async function makeSimDescriber(config: Config) {
  if (!config.claude.apiKey) return undefined;
  const { createClaudeModel } = await import("../src/claude/replier.js");
  const { createMediaDescriber } = await import("../src/memory/describe.js");
  return createMediaDescriber(createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: 1000, effort: "low" }));
}

/** Create the real file reader for sim mode (same as production's makeFileReader). */
async function makeSimFileReader(config: Config) {
  if (!config.claude.apiKey) return undefined;
  const { createClaudeModel } = await import("../src/claude/replier.js");
  const { createFileReader } = await import("../src/media/reader.js");
  return createFileReader(createClaudeModel({ apiKey: config.claude.apiKey, model: config.claude.model, maxTokens: 8000, effort: "low", timeoutMs: 90_000 }));
}

