import { PGlite } from "@electric-sql/pglite";
import sharp from "sharp";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { buildApp, type AppDeps } from "../src/app.js";
import type Anthropic from "@anthropic-ai/sdk";
import { DraftDroppedError, readBlocks } from "../src/claude/replier.js";
import { SHEET_LABEL } from "../src/coach/coach.js";
import { STATE_HEADER } from "../src/coach/prompt.js";
import type {
  ClaudeModel,
  ModelBlock,
  ModelRequest,
  ModelResponse,
  StartTextRequest,
  Replier,
  ReplyInput,
  Turn,
} from "../src/claude/replier.js";
import type { Db } from "../src/db/client.js";
import { migrationsFolder } from "../src/db/paths.js";
import * as schema from "../src/db/schema.js";
import type { MediaDescriber } from "../src/memory/describe.js";
import type { FileReader, ReadResult } from "../src/media/reader.js";
import type { MediaFetcher, MediaStore } from "../src/media/storage.js";
import { SendblueError, type SendblueClient } from "../src/sendblue/client.js";
import type { Transcriber } from "../src/transcription/speaches.js";
import type { VideoWatchError, VideoWatcher, WatchRequest } from "../src/video/gemini.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { createDayKeeper, type DayKeeper } from "../src/tracker/day-keeper.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createJumper } from "../src/testers/jump.js";
import { guessTimeZone } from "../src/testers/area-codes.js";

/** A day-keeper that does nothing, for tests that don't need bookkeeping. */
export const noopDayKeeper: DayKeeper = { tick: async () => 0, tickTester: async () => {} };

/** A text ZOH started, as the dispatcher records one: the outbound message and its sent schedule entry. */
export async function startedText(db: Db, tester: Pick<schema.Tester, "id" | "phone">, at: Date, content = "Quick one!"): Promise<void> {
  const [message] = await db.insert(schema.messages).values({ direction: "outbound", contactNumber: tester.phone, content, createdAt: at, sentAt: at }).returning();
  await db.insert(schema.scheduleEntries).values({
    testerId: tester.id, dueAt: at, tooLateAt: at, purpose: "Check-in", why: "test", createdBy: "planner",
    status: "sent", messageId: message!.id, createdAt: at, updatedAt: at,
  });
}

/** #445: what a tester has once they've agreed to something: a goal page, a commitment and the rhythm it runs on. */
export interface Committed {
  goal: schema.MemoryPage;
  commitment: schema.MemoryEntry;
  rhythm: schema.MemoryEntry;
  /** The text their yes came from. */
  yes: schema.Message;
}

/** #445: the fixture that replaces a locked plan row: their yes, a goal page, a commitment and a rhythm serving it. */
export async function seedCommitment(
  db: Db, tester: Pick<schema.Tester, "id" | "phone">, at: Date,
  o: { goal?: string; commitment?: string; rhythm?: string; yes?: string; goalPage?: schema.MemoryPage } = {},
): Promise<Committed> {
  const { addAccountabilityDetail, addEntry, createPage } = await import("../src/memory/store.js");
  const [yes] = await db.insert(schema.messages).values({ direction: "inbound", contactNumber: tester.phone, content: o.yes ?? "I'm in", createdAt: at, sentAt: at }).returning();
  const page = async (kind: "root" | "area" | "goal", title: string, parentId?: string) => {
    const made = await createPage(db, tester.id, { kind, title, ...(parentId ? { parentId } : {}) }, at);
    if (!made.ok) throw new Error(made.error);
    return made.value;
  };
  const goal = o.goalPage ?? (await page("goal", o.goal ?? "Read more", (await page("area", "Life", (await page("root", "Root")).id)).id));
  const commitment = await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "commitment", text: o.commitment ?? "Read 10 pages a day", sourceMessageId: yes!.id }, at);
  await addAccountabilityDetail(db, commitment.id, tester.id, { quotedYes: yes!.content, quoteMessageId: yes!.id, routeVersion: 0 });
  const rhythm = await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "rhythm", text: o.rhythm ?? "Read 10 pages every day at 7 pm; a photo as proof", sourceMessageId: yes!.id }, at);
  await addAccountabilityDetail(db, rhythm.id, tester.id, { servesCommitments: [commitment.id], quotedYes: yes!.content, quoteMessageId: yes!.id });
  return { goal, commitment, rhythm, yes: yes! };
}

/** #445: a step as the planning pass designs one for a day, with the times the work is expected (what texts around the step anchor to). */
export async function seedStep(
  db: Db, tester: Pick<schema.Tester, "id">, c: Committed, date: string, times: string[] = [], text = "Read 10 pages",
): Promise<schema.MemoryEntry> {
  const { addAccountabilityDetail, addEntry } = await import("../src/memory/store.js");
  const { upsertRhythmNeed } = await import("../src/planning/needs.js");
  const step = await addEntry(db, { pageId: c.goal.id, testerId: tester.id, type: "step", text, when: date, sourceMessageId: c.yes.id }, c.yes.createdAt);
  await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: c.commitment.id, period: "day", rhythmVersionId: c.rhythm.id });
  await upsertRhythmNeed(db, tester.id, step.id, c.rhythm.id, c.commitment.id, date, "day", times);
  return step;
}

/** #445: a week-period step covering the 7 days from `weekStart` (a Monday).
 *  #465 N20: accepts an optional plannedDay (required for new weekly steps). */
export async function seedWeekStep(
  db: Db, tester: Pick<schema.Tester, "id">, c: Committed, weekStart: string, times: string[] = [], text = "3 runs this week",
  plannedDay?: string,
): Promise<schema.MemoryEntry> {
  const { addAccountabilityDetail, addEntry } = await import("../src/memory/store.js");
  const { upsertRhythmNeed } = await import("../src/planning/needs.js");
  const step = await addEntry(db, { pageId: c.goal.id, testerId: tester.id, type: "step", text, when: weekStart, sourceMessageId: c.yes.id }, c.yes.createdAt);
  await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: c.commitment.id, period: "week", rhythmVersionId: c.rhythm.id, plannedDay });
  await upsertRhythmNeed(db, tester.id, step.id, c.rhythm.id, c.commitment.id, weekStart, "week", times);
  return step;
}

/** #445: what a tester with a running plan has now: their commitment, and a step a day from `first` for `days` days, expected at `time`. */
export async function seedCommittedDays(db: Db, tester: Pick<schema.Tester, "id" | "phone">, yesAt: Date, first: string, days: number, time: string, text?: string): Promise<Committed> {
  const { addDays } = await import("../src/time.js");
  const c = await seedCommitment(db, tester, yesAt);
  for (let i = 0; i < days; i++) await seedStep(db, tester, c, addDays(first, i), [time], text);
  return c;
}

/** #445: a step with its verdict: kept and partly kept rest on a log of theirs (as a verdict must); missed needs none. */
export async function seedJudgedStep(db: Db, tester: Pick<schema.Tester, "id">, c: Committed, date: string, verdict: "kept" | "partly_kept" | "missed", o: { text?: string; log?: string; amount?: [string, string] } = {}): Promise<schema.MemoryEntry> {
  if (verdict === "missed") return seedMissedStep(db, tester, c, date);
  const { addAccountabilityDetail, addEntry, writeJudgment } = await import("../src/memory/store.js");
  const { zonedTime } = await import("../src/time.js");
  const at = zonedTime(date, "19:30", "America/New_York");
  const step = await seedStep(db, tester, c, date, [], o.text ?? `Read 10 pages (${date})`);
  const log = await addEntry(db, { pageId: c.goal.id, testerId: tester.id, type: "log", text: o.log ?? "Did it, photo sent", when: date, sourceMessageId: c.yes.id }, at);
  await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id, ...(o.amount ? { amountValue: o.amount[0], amountLabel: o.amount[1] } : {}) });
  await writeJudgment(db, { stepEntryId: step.id, goalPageId: c.goal.id, testerId: tester.id, verdict, verdictReason: "Their photo shows it", verdictLogIds: [log.id], judgedBy: "coach" }, at);
  return step;
}

/** #445: a step the planning pass judged missed at 3 am the next day (the verdict that needs no log). */
export async function seedMissedStep(db: Db, tester: Pick<schema.Tester, "id">, c: Committed, date: string, reason = "No reply that day"): Promise<schema.MemoryEntry> {
  const { writeJudgment } = await import("../src/memory/store.js");
  const { addDays, zonedTime } = await import("../src/time.js");
  const step = await seedStep(db, tester, c, date, [], `Read 10 pages (${date})`);
  await writeJudgment(db, { stepEntryId: step.id, goalPageId: c.goal.id, testerId: tester.id, verdict: "missed", verdictReason: reason, missedBasis: "no_word", judgedBy: "planning_pass" }, zonedTime(addDays(date, 1), "03:10", "America/New_York"));
  return step;
}

/** #261: echo wake-up for tests: returns the entry's purpose as the text. */
export const echoWakeUp: import("../src/schedule/dispatcher.js").WakeUpFn = async (_db, _t, entries) => ({
  text: `Yo, ${entries[0]!.purpose}`,
  reasoning: "echo wake-up",
});

/**
 * Map rule titles to old nudge moment names. Includes both display titles ("Rest day")
 * and DB keys ("rest_day") since syncRuleDefaults stores the key as the title on first insert.
 */
const TITLE_TO_MOMENT: Record<string, string> = {
  Kickoff: "kickoff",
  kickoff: "kickoff",
  "Check-in": "checkin",
  checkin: "checkin",
  "Follow-up": "followup",
  followup: "followup",
  "Rest day": "rest_day",
  rest_day: "rest_day",
  "Week look-back": "lookback",
  week_lookback: "lookback",
  "Onboarding follow-up": "onboarding_followup",
  onboarding_followup: "onboarding_followup",
};

/** Extract the old nudge moment name from a sent text or entry purpose. */
export function entryMoment(text: string): string {
  const lower = text.toLowerCase();
  for (const [title, moment] of Object.entries(TITLE_TO_MOMENT)) {
    if (lower.includes(title.toLowerCase())) return moment;
  }
  if (lower.includes("founder")) return "team";
  if (lower.includes("first step") || lower.includes("after-call") || lower.includes("after call")) return "after_call";
  return "unknown";
}

/**
 * #261: deterministic fake planner for tests. For each required need whose window
 * has opened, creates one entry at the window start. Used by jump tests and the eval's
 * "advance to" lines where the real planner isn't wired.
 */
export async function fakePlannerTick(db: Db, tester: schema.Tester, now: Date): Promise<void> {
  const { activeRules, pendingEntries, addEntry } = await import("../src/schedule/store.js");
  const { needsForDays, loadStepSchedule } = await import("../src/schedule/needs.js");
  const { serviceDate, weekdayOf } = await import("../src/time.js");
  const { withDaySteps } = await import("../src/tracker/quiet.js");
  const { copyRulesForTester } = await import("../src/schedule/seed.js");

  const clock = await withDaySteps(db, tester, now);
  const date = serviceDate(now, clock);
  let testerRules = await activeRules(db, tester.id);
  if (testerRules.length === 0) {
    // Rules not yet copied for this tester (created after syncRuleDefaults).
    await copyRulesForTester(db, tester.id);
    testerRules = await activeRules(db, tester.id);
  }
  const stepSchedule = await loadStepSchedule(db, tester.id, [date]);
  const needs = needsForDays(testerRules, stepSchedule, tester, [date]);
  // Check ALL entries (pending, claimed, sent) — not just pending — to avoid duplicates.
  const { scheduleEntries: seTable } = await import("../src/db/schema.js");
  const { eq: eqOp, and: andOp, inArray: inOp } = await import("drizzle-orm");
  const existing = await db.select().from(seTable).where(andOp(eqOp(seTable.testerId, tester.id), inOp(seTable.status, ["pending", "claimed", "sent"])));

  for (const need of needs) {
    if (!need.required) continue;
    if (need.windowEmpty) continue;
    // Already met by any non-missed entry for this rule in today's window.
    if (existing.some((e) => e.ruleId === need.ruleId && e.dueAt.getTime() >= need.windowFrom && e.dueAt.getTime() <= need.windowTo)) continue;
    // Create an entry at the window start.
    const dueAt = new Date(need.windowFrom);
    if (dueAt.getTime() <= now.getTime()) {
      // Window already open: due right now. Use an earlier "now" so addEntry accepts it (dueAt > now).
      const createdAt = new Date(now.getTime() - 2000);
      await addEntry(db, {
        testerId: tester.id,
        dueAt: new Date(now.getTime() - 1000), // 1s before now → already due
        tooLateAt: new Date(need.windowTo),
        purpose: `${need.ruleTitle} (fake planner)`,
        why: `Required need: ${need.ruleTitle}`,
        createdBy: "planner",
        ruleId: need.ruleId,
        needDate: need.date,
        reason: "fake planner",
        now: createdAt,
      });
    } else {
      await addEntry(db, {
        testerId: tester.id,
        dueAt,
        tooLateAt: new Date(need.windowTo),
        purpose: `${need.ruleTitle} (fake planner)`,
        why: `Required need: ${need.ruleTitle}`,
        createdBy: "planner",
        ruleId: need.ruleId,
        needDate: need.date,
        reason: "fake planner",
        now,
      });
    }
  }
}

export const SECRET = "test-webhook-secret";
export const ME = "+19085550100";
export const LINE = "+19177412162";
export const STRANGER = "+15555550123";
/** Stamati's number: a dev account in tests (ME is not, so "reset" from ME is ordinary). */
export const DEV = "+19085550101";
/** An allowed number outside Eastern Time (Denver). */
export const WESTERN = "+13035550123";

let shared: Promise<{ db: Db; client: PGlite }> | undefined;

/** One migrated in-memory Postgres per test file (starting PGlite takes seconds), emptied per test. */
export async function makeDb(): Promise<{ db: Db; client: PGlite }> {
  shared ??= (async () => {
    const client = new PGlite();
    const db = drizzle({ client, schema });
    await migrate(db, { migrationsFolder });
    return { db: db as unknown as Db, client };
  })();
  const handle = await shared;
  // Goals are seed data from the migration, so they stay.
  await handle.client.exec("TRUNCATE messages, testers, onboarding_calls, plan_inputs, flags, plans, step_days, nudges, schedule_entries, schedule_events, schedule_links, schedule_needs, schedule_pointers, planner_briefs, planner_runs, memory_changes, rule_defaults, rules, checkpoints, memory_entry_accountability, blocked_numbers, blasts CASCADE");
  return handle;
}

/**
 * #282: new numbers wait for an onboarding call; text onboarding stays in the code. Tests of text onboarding start
 * their numbers there, as every new number did before, a moment before their first text.
 */
export async function onTextOnboarding(db: Db, ...phones: string[]): Promise<void> {
  const at = new Date(Date.now() - 1000);
  for (const phone of phones) {
    const { timeZone, status } = guessTimeZone(phone);
    await db.insert(schema.testers).values({ phone, phase: "onboarding", timeZone, timeZoneStatus: status, consentAt: at, contextStartedAt: at }).onConflictDoNothing();
  }
}

/** #282: a fake Gemini transcriber for call recordings: one line per piece it was given. */
export class FakeRecordingTranscriber {
  calls = 0;
  constructor(private readonly transcript = "Speaker 1: What do you want to work on?\nSpeaker 2: The Rubik's cube. I get stuck after the white cross.") {}
  async transcribe(_audio: Uint8Array, onPiece?: (done: number, total: number) => void): Promise<string> {
    this.calls++;
    onPiece?.(1, 1);
    return this.transcript;
  }
}

export class FakeSendblue implements SendblueClient {
  calls: { kind: "typing" | "send" | "opt_in"; number: string; content?: string; mediaUrl?: string; state?: string; at: number }[] = [];
  failSend = false;
  /** #494: what a failed send throws; default is Sendblue refusing (an opted-out number), which never arrived. */
  failError: Error = new SendblueError("Sendblue send failed (HTTP 400, OPTED_OUT)", 400, "OPTED_OUT", "refused");
  failOptIn = false;
  async optIn(number: string) {
    this.calls.push({ kind: "opt_in", number, at: performance.now() });
    if (this.failOptIn) throw new Error("Sendblue opt-in failed (HTTP 500)");
  }
  private n = 0;
  /** #168: files put on Sendblue's media host. */
  uploads: { name: string; contentType: string; bytes: number }[] = [];
  failUpload = false;
  async uploadFile(file: { bytes: Uint8Array; contentType: string; name: string }) {
    if (this.failUpload) throw new Error("Sendblue upload failed (HTTP 500)");
    this.uploads.push({ name: file.name, contentType: file.contentType, bytes: file.bytes.length });
    return `https://cdn.sendblue.test/${this.uploads.length}/${file.name}`;
  }
  async sendMessage(input: { number: string; content?: string; mediaUrl?: string }) {
    this.calls.push({ kind: "send", number: input.number, content: input.content, ...(input.mediaUrl ? { mediaUrl: input.mediaUrl } : {}), at: performance.now() });
    if (this.failSend) throw this.failError;
    this.n += 1;
    return { messageHandle: `out-${this.n}`, status: "QUEUED", raw: { status: "QUEUED" } };
  }
  async sendTypingIndicator(number: string, state: "start" | "stop" = "start") {
    this.calls.push({ kind: "typing", number, state, at: performance.now() });
    return true;
  }
  get sends() {
    return this.calls.filter((c) => c.kind === "send");
  }
  get typings() {
    return this.calls.filter((c) => c.kind === "typing");
  }
}

interface Gate {
  reached: () => void;
  released: Promise<void>;
}

/** A paused reply or Claude call (#16): `reached` once it's waiting, `release` to let it go on. */
export interface Pause {
  reached: Promise<void>;
  release: () => void;
}

function addGate(gates: Gate[]): Pause {
  let reached!: () => void;
  let release!: () => void;
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  gates.push({ reached, released });
  return { reached: atGate, release };
}

/** Stands in for the whole coach: records the turns it was asked about. */
export class FakeReplier implements Replier {
  received: Turn[][] = [];
  inputs: ReplyInput[] = [];
  fail = false;
  /** Thrown one per call, in order, before any reply succeeds. */
  failures: Error[] = [];
  private gates: Gate[] = [];
  /** #16: the next reply stops mid-draft until released, as if Claude were still writing. */
  pause(): Pause {
    return addGate(this.gates);
  }
  /** What a dropped draft says it had done (the real coach lists its finished actions). */
  draftActions: string[] = [];
  /** The reply text; tests can vary it. */
  replyText = "Hey! Thanks for the message.";
  async reply(input: ReplyInput) {
    this.received.push(input.turns);
    this.inputs.push(input);
    const gate = this.gates.shift();
    if (gate) {
      gate.reached();
      await gate.released;
    }
    if (this.fail) throw new Error("Claude unavailable");
    const next = this.failures.shift();
    if (next) throw next;
    // Like the coach's last safe point: interrupted before the send, it hands back what it did.
    if (input.interrupted?.()) throw new DraftDroppedError({ actions: this.draftActions, text: this.replyText });
    input.onSections?.(this.sections);
    return this.replyText;
  }
  /** #200: the parts of the instructions it reports loading, as the coach does. */
  sections = ["core", "proof"];
  /** Every nudge asked for, in order. */
  nudges: StartTextRequest[] = [];
  /** Thrown one per nudge call, in order, before any nudge succeeds. */
  nudgeFailures: Error[] = [];
  /** Skip every nudge it's allowed to skip (#42), as the coach does when the morning already covered it. */
  skipWhenAllowed = false;
  /** #109: moments the coach declines (held, nothing sent), as when it answers SKIP or writes about not sending. */
  holdNudges: string[] = [];
  async nudge(input: StartTextRequest) {
    this.nudges.push(input);
    const next = this.nudgeFailures.shift();
    if (next) throw next;
    if (this.skipWhenAllowed) return null;
    if (this.holdNudges.includes(input.moment)) return { held: true as const, wrote: "[No text sent.]" };
    return `Yo, ${input.moment} text`;
  }
  async check() {}
}

/** Tokens every fake Claude call reports. */
export const FAKE_USAGE = { input: 1000, cacheRead: 4000, cacheWrite: 0, output: 50 } as const;

/** #162: one server tool use a scripted response makes: a search with its results, or a page opened (or failing to). */
export type FakeWebUse = { search: string; results: string[] } | { fetch: string; error?: string; text?: string };

/**
 * #162: a scripted response that searches or opens pages first (Anthropic runs them inside the call): `preamble` is
 * text before them, `cited` the answer in cited pieces (else `text`), `pause` ends it with `pause_turn` instead.
 */
export interface FakeWebStep {
  web: FakeWebUse[];
  preamble?: string;
  text?: string;
  cited?: string[];
  tools?: { name: string; input: unknown }[];
  pause?: boolean;
  /** Also starts a search that never runs, because the turn stopped for ZOH's own tools (seen live, Nov 16). */
  unrun?: boolean;
}

/** One scripted Claude response: plain text, or tool calls (with optional text alongside), or (#162) web use. */
export type FakeStep = string | { tools: { name: string; input: unknown }[]; text?: string } | FakeWebStep | Error;

/**
 * Stands in for Claude under the real coach (src/coach): returns scripted responses in order,
 * then a default text, and records every request (system prompt, messages, tools).
 */
export class FakeClaudeModel implements ClaudeModel {
  requests: ModelRequest[] = [];
  private steps: FakeStep[] = [];
  private ids = 0;
  constructor(public defaultText = "Hey! Thanks for the message.") {}
  /** Queue responses for the next Claude calls. */
  script(...steps: FakeStep[]): this {
    this.steps.push(...steps);
    return this;
  }
  private gates: Gate[] = [];
  /** #16: the next call waits until released; an abort (the draft was interrupted) cuts it off. */
  pause(): Pause {
    return addGate(this.gates);
  }
  async create(req: ModelRequest): Promise<ModelResponse> {
    const { signal, onActivity: _, ...copy } = req;
    this.requests.push(structuredClone(copy));
    const gate = this.gates.shift();
    if (gate) {
      gate.reached();
      await new Promise<void>((resolve, reject) => {
        void gate.released.then(resolve);
        const abort = () => reject(new Error("Request was aborted."));
        if (signal?.aborted) abort();
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    const step = this.steps.shift() ?? this.defaultText;
    if (step instanceof Error) throw step;
    const usage = { ...FAKE_USAGE };
    if (typeof step === "string") return { content: [{ type: "text", text: step }], stopReason: "end_turn", usage };
    if ("web" in step) return this.webResponse(req, step);
    if (req.toolChoice === "none") return { content: [{ type: "text", text: step.text ?? this.defaultText }], stopReason: "end_turn", usage };
    const content: ModelBlock[] = [];
    if (step.text) content.push({ type: "text", text: step.text });
    for (const t of step.tools) content.push({ type: "tool_use", id: `toolu_${++this.ids}`, name: t.name, input: t.input });
    return { content, stopReason: "tool_use", usage };
  }
  /** #162: the blocks Anthropic returns for searches and opened pages, read the way the real model reads them. */
  private webResponse(req: ModelRequest, step: FakeWebStep): ModelResponse {
    const raw: Record<string, unknown>[] = [];
    // #309: as the API does, a continuation first finishes the search the paused call left pending (no results here).
    const pausedOn = req.messages.at(-1)?.role === "assistant" ? (req.messages.at(-1)!.content as { type: string; id?: string }[]).at(-1) : undefined;
    if (pausedOn?.type === "server_tool_use") raw.push({ type: "web_search_tool_result", tool_use_id: pausedOn.id, content: [] });
    if (step.preamble) raw.push({ type: "text", text: step.preamble });
    let searches = 0;
    let fetches = 0;
    for (const use of step.web) {
      const id = `srvtoolu_${++this.ids}`;
      if ("search" in use) {
        searches++;
        req.onActivity?.("search");
        raw.push({ type: "server_tool_use", id, name: "web_search", input: { query: use.search } });
        raw.push({
          type: "web_search_tool_result",
          tool_use_id: id,
          content: use.results.map((url) => ({ type: "web_search_result", url, title: `About ${url}`, encrypted_content: "x", page_age: null })),
        });
      } else {
        fetches++;
        req.onActivity?.("reading");
        raw.push({ type: "server_tool_use", id, name: "web_fetch", input: { url: use.fetch } });
        raw.push({
          type: "web_fetch_tool_result",
          tool_use_id: id,
          content: use.error
            ? { type: "web_fetch_tool_result_error", error_code: use.error }
            : { type: "web_fetch_result", url: use.fetch, retrieved_at: null, content: { type: "document", source: { type: "text", media_type: "text/plain", data: use.text ?? "A page." } } },
        });
      }
    }
    const usage = { ...FAKE_USAGE, searches, fetches };
    if (step.pause) {
      raw.push({ type: "server_tool_use", id: `srvtoolu_${++this.ids}`, name: "web_search", input: { query: "more" } });
      return { ...readBlocks(raw as { type: string }[]), raw: raw as unknown as Anthropic.ContentBlockParam[], stopReason: "pause_turn", usage };
    }
    for (const piece of step.cited ?? (step.text ? [step.text] : [])) raw.push({ type: "text", text: piece });
    if (step.unrun) raw.push({ type: "server_tool_use", id: `srvtoolu_${++this.ids}`, name: "web_search", input: { query: "never ran" } });
    const calls = req.toolChoice === "none" ? [] : (step.tools ?? []);
    for (const t of calls) raw.push({ type: "tool_use", id: `toolu_${++this.ids}`, name: t.name, input: t.input });
    return {
      ...readBlocks(raw as { type: string }[]),
      raw: raw as unknown as Anthropic.ContentBlockParam[],
      stopReason: calls.length ? "tool_use" : "end_turn",
      usage,
    };
  }
  async check() {}
  /**
   * The newest status sheet a request carries (#309: the latest app note holding one; with the switch off, the end of
   * the latest message, after `SHEET_LABEL`).
   */
  stateOf(i = -1): string {
    const req = this.requests.at(i);
    for (const m of [...(req?.messages ?? [])].reverse()) {
      const texts = typeof m.content === "string" ? [m.content] : m.content.flatMap((b) => (b.type === "text" ? [b.text] : []));
      for (const t of [...texts].reverse()) {
        if (t.startsWith(STATE_HEADER)) return t;
        if (t.startsWith(SHEET_LABEL)) return t.slice(SHEET_LABEL.length + 1);
      }
    }
    return "";
  }
  /** #309: the app notes (system messages) of a request, each as its words joined. */
  notesOf(i = -1): string[] {
    return (this.requests.at(i)?.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")));
  }
  /** The memory block of a request, when the tester's plan is locked (#200: found by its header, as the blocks before it vary). */
  memoryOf(i = -1): string | undefined {
    return this.requests.at(i)?.system.find((b) => b.text.startsWith("MEMORY ("))?.text;
  }
}

export class FakeMedia implements MediaStore {
  objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  async put(key: string, bytes: Uint8Array, contentType: string) {
    this.objects.set(key, { bytes, contentType });
  }
  async get(key: string) {
    return this.objects.get(key);
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async check() {}
  async presign(key: string) {
    return `https://fake-bucket.test/${key}?presigned=1`;
  }
  async list(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
}

export class FakeTranscriber implements Transcriber {
  calls = 0;
  /** #217: what it was given (the original recording, never the converted copy). */
  got: { audio: Uint8Array; filename: string; contentType: string }[] = [];
  async transcribe(audio: Uint8Array, filename: string, contentType: string) {
    this.calls += 1;
    this.got.push({ audio, filename, contentType });
    return "I went for a run this morning";
  }
  async check() {}
}

/** #163: stands in for Gemini; records what it was asked, and can fail the way Gemini does. */
export class FakeWatcher implements VideoWatcher {
  requests: WatchRequest[] = [];
  fail?: VideoWatchError;
  clipped = false;
  account = "Three squats; the last goes to parallel, knees tracking over toes (0:40).";
  async watch(req: WatchRequest) {
    this.requests.push(req);
    if (this.fail) throw this.fail;
    return { account: this.account, summary: "Three squats in a garage", clipped: this.clipped };
  }
  async check() {}
}

/** #481: stands in for the photo reader: records whether it was handed the original, and reads in strips only then (when dense). */
export class FakeFileReader implements FileReader {
  calls: { hadOriginal: boolean }[] = [];
  /** A dense photo: 20 lines, which a real reader would read again in strips from the original. */
  dense = false;
  error?: string;
  private gates: Gate[] = [];
  /** The next read stops until released, as if the reading were slow. */
  pause(): Pause {
    return addGate(this.gates);
  }
  async readPhoto(_image: unknown, _caption?: string, originalBytes?: Uint8Array): Promise<ReadResult> {
    this.calls.push({ hadOriginal: !!originalBytes });
    const gate = this.gates.shift();
    if (gate) {
      gate.reached();
      await gate.released;
    }
    if (this.error) return { transcription: "", description: "", cutOff: false, error: this.error };
    if (!this.dense) return { transcription: "Morning run 5k", description: "A running app screen", cutOff: false, calls: 1 };
    const lines = Array.from({ length: 20 }, (_, i) => `Schedule line ${i + 1}`).join("\n");
    if (!originalBytes) return { transcription: lines.split("\n").slice(0, 3).join("\n"), description: "A printed schedule", cutOff: false, calls: 1 };
    return { transcription: lines, wholeImageTranscription: "Schedule line 1", description: "A printed schedule", cutOff: false, tiled: true, calls: 4 };
  }
  async readDocumentPage(text: string, page: number) {
    return { heading: `Page ${page}`, text };
  }
}

/** #495: how one photo call can come back: its text, an error, an answer cut off partway, or one with no text block. */
export type PhotoAnswer = string | Error | { cut: string } | { noText: true };

/** #495: a dense made-up page, by strip. The whole-image reading is less sharp: it can't read "peppermint" and takes "timber" for "thimble". */
export const PAGE_STRIPS = [
  "Autumn plan\nMonday: lantern practice\nTuesday: rowing\nWednesday: pottery\nThursday: chess\nFriday: baking",
  "Week two\nMonday: marigold planting\nTuesday: sailing\nWednesday: weaving\nThursday: archery\nFriday: singing",
  "Week three\nMonday: peppermint tea\nTuesday: juggling\nWednesday: origami\nThursday: timber carving\nFriday: stargazing",
] as const;
export const PAGE_WHOLE = PAGE_STRIPS.join("\n").replace("peppermint", "[unreadable]").replace("timber", "thimble");

/** #524: which part of a photo a call shows (its strip, told from the pixels: see `tallPhoto`), and its caption. */
export async function photoPart(req: ModelRequest): Promise<{ photo: string; part: number | "whole"; retry: boolean }> {
  const blocks = req.messages[0]!.content as Anthropic.ContentBlockParam[];
  const caption = blocks.flatMap((b) => (b.type === "text" ? [b.text] : []))[0]?.replace("Their caption: ", "") ?? "";
  // An answer with no text block is asked for once more, at low effort: the same part, not the next one.
  const retry = req.effort === "low";
  if (req.system[0]!.text.startsWith("Read this photo in full")) return { photo: caption, part: "whole", retry };
  const image = blocks.find((b) => b.type === "image")!.source as Anthropic.Base64ImageSource;
  const top = await sharp(Buffer.from(image.data, "base64")).extract({ left: 0, top: 8, width: 8, height: 8 }).raw().toBuffer();
  return { photo: caption, part: Math.round((top[0]! - 20) / 15), retry };
}

/** #524: a photo answer as the Claude client gives it back. */
export function photoResponse(answer: PhotoAnswer): ModelResponse {
  if (answer instanceof Error) throw answer;
  const usage = { ...FAKE_USAGE };
  if (typeof answer === "string") return { content: [{ type: "text", text: answer }], stopReason: "end_turn", usage };
  if ("cut" in answer) return { content: [{ type: "text", text: answer.cut }], stopReason: "max_tokens", usage };
  return { content: [], stopReason: "max_tokens", usage };
}

/** #495: Claude under the real photo reader (`createFileReader`): one answer for the whole image, then one per strip. */
export class FakePhotoModel implements ClaudeModel {
  wholeReads = 0;
  stripReads = 0;
  constructor(
    private strips: readonly PhotoAnswer[] = PAGE_STRIPS,
    private whole: PhotoAnswer = `TRANSCRIPTION:\n${PAGE_WHOLE}\n\nDESCRIPTION:\nA printed page`,
  ) {}
  async create(req: ModelRequest): Promise<ModelResponse> {
    const isWhole = req.system[0]!.text.startsWith("Read this photo in full");
    if (req.effort !== "low") isWhole ? this.wholeReads++ : this.stripReads++;
    const { part } = await photoPart(req);
    return photoResponse(part === "whole" ? this.whole : this.strips[part % this.strips.length]!);
  }
  async check() {}
}

/** #524: a real photo read in exactly this many strips (15 at most), each starting in its own shade of grey, so a call can be told from its pixels. */
export async function tallPhoto(strips: number): Promise<Uint8Array> {
  const height = 750 * (strips - 1) + 500;
  const pixels = Buffer.alloc(100 * height);
  for (let i = 0; i < strips; i++) pixels.fill(20 + 15 * i, 100 * 750 * i);
  return new Uint8Array(await sharp(pixels, { raw: { width: 100, height, channels: 1 } }).png().toBuffer());
}

/** #495: every link is a real photo tall enough to be read in exactly three strips. */
export const fetchTallPhoto: MediaFetcher = async () => ({ bytes: await tallPhoto(3), contentType: "image/png" });

/** #481: stands in for the one-line describer. */
export class FakeDescriber implements MediaDescriber {
  fail = false;
  async describe() {
    if (this.fail) throw new Error("describer down");
    return "A photo of a page of notes";
  }
  async describeDocument() {
    if (this.fail) throw new Error("describer down");
    return "An essay draft about a lighthouse";
  }
}

let photoBytes: Promise<Uint8Array> | undefined;
/** A real (tiny) PNG, so image conversion runs for real in tests. */
export function testPhoto(): Promise<Uint8Array> {
  photoBytes ??= sharp({ create: { width: 64, height: 48, channels: 3, background: "#e33" } })
    .png()
    .toBuffer()
    .then((b) => new Uint8Array(b));
  return photoBytes;
}

export const fakeFetchMedia: MediaFetcher = async (url) => {
  if (url.endsWith(".caf")) return { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/x-caf" };
  // iPhone photos often arrive mislabeled; ".jpg" here is really a PNG.
  if (url.endsWith(".jpg")) return { bytes: await testPhoto(), contentType: "image/jpeg" };
  if (url.endsWith("/unlabeled")) return { bytes: await testPhoto(), contentType: "application/octet-stream" };
  return { bytes: new Uint8Array([7]), contentType: "application/octet-stream" };
};

export interface TestApp extends Awaited<ReturnType<typeof buildApp>> {
  db: Db;
  sendblue: FakeSendblue;
  replier: FakeReplier;
  media: FakeMedia;
  transcriber: FakeTranscriber;
  close(): Promise<void>;
}

export async function makeApp(
  overrides: Partial<AppDeps["pipeline"]> & {
    webhookSecret?: string | null;
    console?: AppDeps["console"];
    consoleCoach?: AppDeps["consoleCoach"];
    /** Test mode (#14): wire "jump" to a nudge scheduler on the same fakes and clock. */
    jumps?: boolean;
    /** Fastify logger options, e.g. a stream to read log lines (#16). */
    logger?: AppDeps["logger"];
    /** #282: the onboarding call's recording reader and first-step text. */
    onboarding?: AppDeps["onboarding"];
    /** #489: the read-only x-ray endpoint. */
    xray?: AppDeps["xray"];
  } = {},
): Promise<TestApp> {
  const { db } = await makeDb();
  const sendblue = new FakeSendblue();
  const replier = new FakeReplier();
  const media = new FakeMedia();
  const transcriber = new FakeTranscriber();
  const { webhookSecret, console: consoleConfig, consoleCoach, jumps, logger, onboarding, xray, ...pipelineOverrides } = overrides;
  const built = await buildApp({
    pipeline: {
      db,
      allowedNumbers: [ME, DEV, WESTERN],
      devNumbers: [DEV],
      typingIndicator: true,
      sendblue,
      replier,
      media,
      transcriber,
      fetchMedia: fakeFetchMedia,
      retryDelaysMs: [0, 0],
      ...pipelineOverrides,
    },
    webhookSecret: webhookSecret === null ? undefined : (webhookSecret ?? SECRET),
    console: consoleConfig,
    consoleCoach,
    checker: new FakeClaudeModel("SAFE"),
    ...(onboarding ? { onboarding } : {}),
    ...(xray ? { xray } : {}),
    missingSettings: () => [],
    ...(logger ? { logger } : {}),
    ...(jumps
      ? {
          jumper: (log: Logger) => {
            const dayKeeper = createDayKeeper({ db, log, allowedNumbers: [], now: pipelineOverrides.now });
            return createJumper({
              db,
              log,
              sendblue,
              dayKeeper,
              dispatcher: createDispatcher({ db, log, sendblue, wakeUp: echoWakeUp, allowedNumbers: [], lineNumber: LINE, dayKeeper, now: pipelineOverrides.now }),
              now: pipelineOverrides.now,
            });
          },
        }
      : {}),
  });
  return {
    ...built,
    db,
    sendblue,
    replier,
    media,
    transcriber,
    async close() {
      await built.queue.idle();
      await built.app.close();
    },
  };
}

let handleCounter = 0;
export function inboundEvent(overrides: Record<string, unknown> = {}) {
  handleCounter += 1;
  return {
    accountEmail: "test",
    content: "Hello!",
    is_outbound: false,
    status: "RECEIVED",
    error_code: null,
    error_message: null,
    message_handle: `in-${handleCounter}-${Date.now()}`,
    date_sent: new Date().toISOString(),
    date_updated: new Date().toISOString(),
    from_number: ME,
    number: ME,
    to_number: LINE,
    sendblue_number: LINE,
    was_downgraded: false,
    plan: "dedicated",
    media_url: "",
    message_type: "message",
    group_id: "",
    participants: [ME, LINE],
    service: "iMessage",
    ...overrides,
  };
}

/** Pass secret: null to send no secret header. */
export async function postWebhook(t: TestApp, body: unknown, secret: string | null = SECRET) {
  return t.app.inject({
    method: "POST",
    url: "/webhooks/sendblue",
    headers: secret === null ? {} : { "sb-signing-secret": secret },
    payload: body as object,
  });
}
