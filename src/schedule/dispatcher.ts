/**
 * #261 PR 2: the dispatcher replaces the nudge loop. Runs on the same 60-second tick;
 * the day-keeper runs first, then dispatch. For each tester the app owns, it finds due
 * entries, runs send checks, claims atomically, and hands to the wake-up or sends exact_text.
 */

import { and, count, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import { tickTesters, type DayKeeper } from "../tracker/day-keeper.js";
import type { Db } from "../db/client.js";
import {
  consoleMessages,
  messages,
  scheduleEntries,
  scheduleEvents,
  scheduleNeeds,
  testers,
  type ScheduleEntry,
  type Tester,
} from "../db/schema.js";
import { owns, PRODUCTION_ONLY, type Routing } from "../testers/env.js";
import { isJumping, isLoading, onTesterClock, testerNow } from "../testers/clock.js";
import { getTester } from "../testers/testers.js";
import { maskNumber, turnId, type Logger } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";
import { quietNow, serviceDate } from "../time.js";
import { activePause } from "../testers/pauses.js";
import { callHold } from "../onboarding/call.js";
import { insertFailedOutbound, insertOutbound } from "../db/messages.js";
import { alertFailure, MAY_HAVE_GONE, raiseAlert, saveFlag } from "../console/alerts.js";
import { blastFiles, blastOf } from "../console/blast.js";
import { closeRequest, pendingExact, doneLine, founderTime, addThreadLine, APP_AUTHOR, mayHaveGoneLine, releaseRequest, requestsClaimed, settleUnsent } from "../console/requests.js";
import { markRaised, raisedAt, unraise, waitingToRaise } from "../console/suggestions.js";
import { updateTester } from "../testers/testers.js";
import { withDaySteps } from "../tracker/quiet.js";
// Planner guard is used by runPlanner injected via deps, not directly here.
import { activeRules, pendingEntries } from "./store.js";
import { sendOutcome, type SendblueClient, type SendOutcome } from "../sendblue/client.js";
import type { MediaStore } from "../media/storage.js";
import { MAX_UNANSWERED } from "./moments.js";
export { MAX_UNANSWERED };

// ---- Constants ----
/** Their text is this fresh: a reply is being written, wait. */
export const REPLY_IN_PROGRESS_MS = 2 * 60_000;
/** Mid-conversation: founder entries only. */
export const MID_CONVERSATION_MS = 10 * 60_000;
/** An entry claimed for longer than this is marked failed (crash recovery). */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Entries within this window of each other wake together. */
export const WAKE_TOGETHER_MS = 30 * 60_000;
/** Max wake-up attempts before marking an entry failed. */
export const MAX_WAKEUP_ATTEMPTS = 3;
/** #334: how long after review_queued_at the dispatcher waits before running the planner. */
export const REVIEW_DELAY_MS = 2 * 60_000;

/** Max automatic planning runs per person per day (review + needs). Nightly and founder requests don't count. */
export const MAX_AUTO_RUNS_PER_DAY = 6;

// ---- Types ----

export type SendCheck =
  | { blocked: false }
  | { blocked: true; reason: string };

/** One text for the whole group, a move of the first entry (it's pending again at its new time), or null to skip. */
export type WakeUpOutcome =
  | { text: string; reasoning?: string; timings?: Record<string, string | number> }
  | { moved: string; timings?: Record<string, string | number> }
  /** #354: nothing goes: why (the entry's outcome), and whether the founders are alerted (it wasn't ZOH's choice). */
  | { skipped: string; alert?: boolean }
  | null;

export interface WakeUpFn {
  /** #344: `allowGaps` on the last attempt: the text is written without a background read that fails. */
  (db: Db, tester: Tester, entries: ScheduleEntry[], now: Date, opts?: { allowGaps?: boolean }): Promise<WakeUpOutcome>;
}

export interface DispatcherDeps {
  db: Db;
  log: Logger;
  sendblue?: SendblueClient;
  /** #407: the bucket a founder's file is read from as its text goes out. */
  media?: MediaStore;
  allowedNumbers: string[];
  routing?: Routing;
  lineNumber?: string;
  dayKeeper: DayKeeper;
  /** The wake-up writes the text; undefined means the dispatcher only handles exact_text. */
  wakeUp?: WakeUpFn;
  /** Run the planner for a tester (on-demand, through the guard). Returns outcome if available. */
  runPlanner?: (tester: Tester, now: Date, trigger?: import("../db/schema.js").PlannerTrigger) => Promise<"ran" | "skipped_lock" | "skipped_break" | "failed" | void>;
  /**
   * #312: whether a reply to this number is being written right now. A step design can take minutes, past the
   * reply-in-progress window, and a scheduled text mustn't land in the middle of it.
   */
  replying?: (phone: string) => boolean;
  /** #344: the last wake-up attempt allows gaps in ZOH's context. On through wiring; off in tests, so a broken read fails loudly. */
  allowGaps?: boolean;
  now?: () => Date;
}

/** The entry's send checks, after the live one: a reply being written for them holds it (#312). */
async function checksFor(deps: DispatcherDeps, tester: Tester, entry: ScheduleEntry, now: Date): Promise<SendCheck> {
  if (deps.replying?.(tester.phone)) return { blocked: true, reason: "reply in progress" };
  return sendChecksForEntry(deps.db, tester, entry, now);
}

export interface Dispatcher {
  tick(now?: Date): Promise<void>;
  /** One tester at `now`, outside the ticks (a jump). */
  tickTester(tester: Tester, now: Date): Promise<void>;
  start(intervalMs?: number): void;
  stop(): Promise<void>;
  /** #465 F14: wait for all queued planner work to finish (for tests and the sim). */
  waitForPlanner(): Promise<void>;
}

const DEFAULT_TICK_MS = 60_000;
/** Max concurrent planner runs across all testers. */
const MAX_CONCURRENT_PLANNER = 2;

// ---- Dispatcher ----

export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const clock = deps.now ?? (() => new Date());
  let chain: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  // #465 F14/G11: planner work runs outside the tick chain so a hanging planner never blocks
  // the next tick. Each tester gets at most one concurrent run. MAX_CONCURRENT_PLANNER limits
  // how many run at once; the rest wait in a queue with no polling.
  const plannerQueued = new Set<string>(); // tester IDs queued or running
  let plannerActive = 0; // how many are currently doing work (not waiting)
  let tickPlannerWork: Promise<void>[] = [];
  const waitQueue: (() => void)[] = []; // resolvers for people waiting for a slot

  function releaseSlot(): void {
    plannerActive--;
    if (waitQueue.length > 0) waitQueue.shift()!();
  }

  async function acquireSlot(): Promise<void> {
    if (plannerActive < MAX_CONCURRENT_PLANNER) { plannerActive++; return; }
    await new Promise<void>((resolve) => { waitQueue.push(resolve); });
    plannerActive++;
  }

  function enqueuePlannerWork(tester: Tester, now: Date): void {
    if (plannerQueued.has(tester.id)) return; // already queued/running for this person
    plannerQueued.add(tester.id);
    const work = (async () => {
      await acquireSlot();
      try {
        await checkRequiredNeeds(deps, tester, now);
        await processReviewQueue(deps, tester, now);
      } catch (err) {
        deps.log.error({ contact: maskNumber(tester.phone), err: safeError(err) }, "Planner work failed for a tester");
      } finally {
        plannerQueued.delete(tester.id);
        releaseSlot();
      }
    })();
    tickPlannerWork.push(work);
  }

  async function run(now: Date): Promise<void> {
    // Prune settled planner work so the array doesn't grow forever in production.
    if (tickPlannerWork.length > 0) {
      const settled = await Promise.allSettled(tickPlannerWork.map((p) => Promise.race([p, Promise.resolve("pending")])));
      tickPlannerWork = tickPlannerWork.filter((_, i) => settled[i]!.status === "fulfilled" && (settled[i] as PromiseFulfilledResult<unknown>).value === "pending");
    }
    // Day-keeper runs first (bookkeeping before dispatch).
    await deps.dayKeeper.tick(now);

    const rows = await tickTesters(deps.db, deps.allowedNumbers);
    const routing = deps.routing ?? PRODUCTION_ONLY;
    for (const row of rows) {
      if (!owns(routing, row.phone, row.route)) continue;
      if (isJumping(row.id) || isLoading(row.id)) continue;
      try {
        const tester = (row.isTestUser && (await getTester(deps.db, row.id))) || row;
        const tNow = testerNow(tester, now);
        await dispatchTester(deps, tester, tNow);
        // #465 F14: planner work is enqueued, not awaited, so the next tester's texts go immediately.
        enqueuePlannerWork(tester, tNow);
      } catch (err) {
        deps.log.error({ contact: maskNumber(row.phone), err: safeError(err) }, "Dispatcher tick failed for a tester");
      }
    }
  }

  return {
    tick(now = clock()) {
      const next = chain.then(() => run(now));
      chain = next.catch(() => undefined);
      return next;
    },
    async tickTester(tester, now) {
      await dispatchTester(deps, tester, now);
      // A single-tester tick (a jump) also enqueues planner work, but callers who need
      // it done can await waitForPlanner().
      enqueuePlannerWork(tester, now);
    },
    start(intervalMs = DEFAULT_TICK_MS) {
      if (timer) return;
      if (!deps.sendblue) {
        deps.log.warn("Dispatcher is off: Sendblue isn't configured");
        return;
      }
      timer = setInterval(() => {
        void this.tick().catch((err: unknown) => deps.log.error({ err: safeError(err) }, "Dispatcher tick failed"));
      }, intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await chain;
      await Promise.allSettled(tickPlannerWork);
      tickPlannerWork = [];
    },
    async waitForPlanner() {
      // Await all queued work, then prune so the array doesn't grow forever in production.
      await Promise.allSettled(tickPlannerWork);
      tickPlannerWork = [];
    },
  };
}

// ---- Per-tester dispatch ----

async function dispatchTester(deps: DispatcherDeps, stored: Tester, now: Date): Promise<void> {
  const { db, log } = deps;

  // 1. Mark stale claims as failed.
  await markStaleClaims(db, stored.id, now, log);

  // 2. Mark missed entries (past too_late_at and still pending).
  await markMissedEntries(db, stored.id, now, log);

  // 3. Find pending entries that are due.
  const due = await dueEntries(db, stored.id, now);
  if (due.length === 0) return;

  // 4. Load quiet-hours data for the tester.
  const tester = await withDaySteps(db, stored, now);

  // 5. Group entries within 30 minutes: each group wakes once and sends at most one text.
  // Per-entry send checks run inside dispatchGroup, so tester_asked can skip the unanswered cap.
  for (const group of groupEntries(due)) {
    await dispatchGroup(deps, tester, group, now);
  }

  // #465 F14: planner work (checkRequiredNeeds, processReviewQueue) moved to the second pass
  // in run(), so one person's slow planner never delays another's text.
}

// ---- #334: review queue ----

/** Max review retries before the flag is cleared and founders alerted. */
export const MAX_REVIEW_RETRIES = 3;
/** Minimum time between review retry attempts (5 minutes). */
export const REVIEW_RETRY_BACKOFF_MS = 5 * 60_000;

/**
 * #334/#465 F9: If review_queued_at is set and older than REVIEW_DELAY_MS, trigger a planner
 * review. Clear the flag only on success ("ran"). On failure, increment review_retries with
 * backoff; after MAX_REVIEW_RETRIES, clear the flag and alert. A break waits.
 */
async function processReviewQueue(deps: DispatcherDeps, tester: Tester, now: Date): Promise<void> {
  if (!tester.reviewQueuedAt || !deps.runPlanner) return;
  if (now.getTime() - tester.reviewQueuedAt.getTime() < REVIEW_DELAY_MS) return;
  // #445: a review queued during a break waits for them to be back.
  if (await activePause(deps.db, tester.id)) return;
  // Daily limit (same as checkRequiredNeeds)
  if (await autoRunsExhausted(deps.db, tester, now)) return;
  // #465 F9: backoff — wait between retries.
  const retries = tester.reviewRetries ?? 0;
  if (retries > 0 && tester.reviewLastAttemptAt && now.getTime() - tester.reviewLastAttemptAt.getTime() < REVIEW_RETRY_BACKOFF_MS) return;
  // #465 F9: cap retries.
  if (retries >= MAX_REVIEW_RETRIES) {
    deps.log.warn({ contact: maskNumber(tester.phone), retries }, "Review retries exhausted; clearing flag and alerting");
    await deps.db.update(testers).set({ reviewQueuedAt: null, reviewRetries: null, reviewLastAttemptAt: null }).where(eq(testers.id, tester.id));
    await raiseAlert(deps.db, { testerId: tester.id, topic: "review_exhausted", key: `review_exhausted:${tester.id}:${serviceDate(now, tester)}`, body: `Review planner failed ${MAX_REVIEW_RETRIES} times; the queued review was dropped`, at: now });
    return;
  }
  deps.log.info({ event: "review_queue", contact: maskNumber(tester.phone), attempt: retries + 1 }, "review_queue");
  let outcome: "ran" | "skipped_lock" | "skipped_break" | "failed" | void;
  try {
    outcome = await deps.runPlanner(tester, now, "review");
  } catch (err) {
    deps.log.error({ tester: tester.id, err: safeError(err) }, "Review planner run failed; will retry");
    outcome = "failed";
  }
  if (outcome === "ran" || outcome === undefined) {
    // Success: clear the flag and retries. #465 F9: only if reviewQueuedAt hasn't changed
    // (a new review queued during the run should not be lost).
    await deps.db.update(testers).set({ reviewQueuedAt: null, reviewRetries: null, reviewLastAttemptAt: null })
      .where(and(eq(testers.id, tester.id), eq(testers.reviewQueuedAt, tester.reviewQueuedAt!)));
  } else if (outcome === "skipped_lock") {
    // Lock held: retry next tick (don't count as a failure).
  } else if (outcome === "skipped_break") {
    // On a break: wait for them to come back (don't count as a failure).
  } else {
    // Failed: increment retries.
    await deps.db.update(testers).set({ reviewRetries: retries + 1, reviewLastAttemptAt: now }).where(eq(testers.id, tester.id));
  }
}

// ---- Send checks ----

/**
 * All guardrails from the nudge loop, same order. #435: the unanswered cap and the went-quiet pause are about texts
 * ZOH starts on its own, so a text someone asked for skips them: the founders' (`founder`: both), or the tester's
 * own request (`asked`: the cap).
 */
export async function sendChecks(db: Db, tester: Tester, now: Date, opts: { founder?: boolean; asked?: boolean } = {}): Promise<SendCheck> {
  // Phase "call": waiting for onboarding call.
  if (tester.phase === "call") return { blocked: true, reason: "waiting for onboarding call" };

  // Onboarding call hold.
  if (await callHold(db, tester.id)) return { blocked: true, reason: "onboarding call under way" };

  // Stopped.
  if (tester.stoppedAt) return { blocked: true, reason: "stopped" };

  // Paused: a break they asked for.
  const pause = await activePause(db, tester.id);
  if (pause) return { blocked: true, reason: "paused" };

  // Went-quiet pause (autoTextsPausedAt).
  if (tester.autoTextsPausedAt && !opts.founder) return { blocked: true, reason: "paused" };

  // Quiet hours.
  const clock = await withDaySteps(db, tester, now);
  if (quietNow(now, clock)) return { blocked: true, reason: "quiet hours" };

  // Unanswered cap (3).
  if (!opts.founder && !opts.asked) {
    const unanswered = await unansweredCount(db, tester, now);
    if (unanswered >= MAX_UNANSWERED) return { blocked: true, reason: `${MAX_UNANSWERED} texts unanswered` };
  }

  // Reply in progress (2 min).
  const lastIn = await lastInboundAt(db, tester);
  if (lastIn && now.getTime() - lastIn.getTime() < REPLY_IN_PROGRESS_MS) {
    return { blocked: true, reason: "reply in progress" };
  }

  return { blocked: false };
}

/** Per-entry overrides: a founder's or tester-asked text skips the checks above meant for ZOH's own; sendNow skips quiet hours. */
export async function sendChecksForEntry(db: Db, tester: Tester, entry: ScheduleEntry, now: Date): Promise<SendCheck> {
  const base = await sendChecks(db, tester, now, { founder: entry.createdBy === "founder", asked: entry.testerAsked });
  if (!base.blocked) {
    // Mid-conversation (10 min): a founder's "ZOH texts about…" or ask-now waits for the chat to settle.
    // Word-for-word texts go as soon as the reply-in-progress check clears, as before.
    // #434: approved wording ZOH is about to review waits too: the review belongs after the chat settles, not in the
    // middle. With nothing new from them since it was approved there's no review, so it goes like any exact text.
    if (entry.createdBy === "founder" && (!entry.exactText || entry.adjustable)) {
      const lastIn = await lastInboundAt(db, tester);
      const due = !entry.exactText || textedSince(entry, lastIn);
      if (due && lastIn && now.getTime() - lastIn.getTime() < MID_CONVERSATION_MS) return { blocked: true, reason: "mid-conversation" };
    }
    return base;
  }
  // sendNow (founder exact text "send now"): skips quiet hours only.
  if (entry.sendNow && base.reason === "quiet hours") return { blocked: false };
  return base;
}

// ---- Dispatching a group ----

/**
 * Send checks and claim for each entry. Word-for-word entries go one by one; the rest share one wake-up,
 * which writes one text for all of them (a kickoff and a check-in due together never become two texts).
 */
async function dispatchGroup(deps: DispatcherDeps, tester: Tester, entries: ScheduleEntry[], now: Date): Promise<void> {
  const { db, log } = deps;
  const shared: ScheduleEntry[] = [];
  for (const entry of entries) {
    if (!(await clearToSend(deps, tester, entry, now))) continue;
    // Atomic claim: UPDATE WHERE status = 'pending' RETURNING. #434: the row as claimed is what's sent, so an edit
    // a founder saved a moment ago is in it, and one that comes later finds it no longer pending.
    const claimed = await claimEntry(db, entry.id, now);
    if (!claimed) continue; // Another dispatcher got it.
    if (claimed.exactText) await sendApproved(deps, tester, claimed, now);
    // #434: a next step's own text goes alone, so that it went out means the next step was raised.
    else if (suggestionOf(claimed) && deps.wakeUp) await sendWithWakeUp(deps, tester, [claimed], now);
    else shared.push(claimed);
  }
  if (shared.length === 0) return;
  if (!deps.wakeUp) {
    for (const entry of shared) await markFailed(db, entry.id, "no wake-up configured", now, log);
    return;
  }
  await sendWithWakeUp(deps, tester, shared, now);
}

/** Per-entry send check; a blocked entry stays pending for the next tick. */
async function clearToSend(deps: DispatcherDeps, tester: Tester, entry: ScheduleEntry, now: Date): Promise<boolean> {
  const { db } = deps;
  // #434: a next step a reply already raised (or the founders took back) no longer needs its own text.
  const suggestionId = suggestionOf(entry);
  if (suggestionId && !(await waitingToRaise(db, suggestionId))) {
    await db.update(scheduleEntries).set({ status: "cancelled", outcome: "already raised or settled", updatedAt: now }).where(and(eq(scheduleEntries.id, entry.id), eq(scheduleEntries.status, "pending")));
    await logEvent(db, entry.id, now, "cancelled", "dispatcher", "already raised or settled");
    return false;
  }
  const check = await checksFor(deps, tester, entry, now);
  if (!check.blocked) return true;
  // One "blocked" event per reason, not one a minute: the wake-up reads the events as what's new.
  const [last] = await db
    .select({ kind: scheduleEvents.kind, note: scheduleEvents.note })
    .from(scheduleEvents)
    .where(eq(scheduleEvents.entryId, entry.id))
    .orderBy(desc(scheduleEvents.at))
    .limit(1);
  if (last?.kind !== "blocked" || last.note !== check.reason) {
    await logEvent(db, entry.id, now, "blocked", "dispatcher", check.reason);
    // #301: structured log on first block or reason change.
    deps.log.info({ event: "schedule.blocked", contact: maskNumber(tester.phone), entry_id: entry.id, reason: check.reason }, "schedule.blocked");
  }
  return false;
}

// ---- Atomic claim ----

async function claimEntry(db: Db, entryId: string, now: Date): Promise<ScheduleEntry | undefined> {
  const [claimed] = await db
    .update(scheduleEntries)
    .set({ status: "claimed", updatedAt: now })
    .where(and(eq(scheduleEntries.id, entryId), eq(scheduleEntries.status, "pending")))
    .returning();
  return claimed;
}

/** Put claimed entries back to pending (a retry, or the rest of a group whose first entry moved). */
async function releaseClaims(db: Db, entries: ScheduleEntry[], now: Date): Promise<void> {
  if (entries.length === 0) return;
  await db
    .update(scheduleEntries)
    .set({ status: "pending", updatedAt: now })
    .where(and(inArray(scheduleEntries.id, entries.map((e) => e.id)), eq(scheduleEntries.status, "claimed")));
}

// ---- Delivering a text ----

/**
 * Send one text for these claimed entries. Once Sendblue has taken it the entries are sent and never retried:
 * a bookkeeping error after that is logged, not treated as a failed send (that would text them twice).
 */
async function deliver(
  deps: DispatcherDeps,
  tester: Tester,
  entries: ScheduleEntry[],
  text: string,
  record: { outcome: string | null; by: string; note: string; timings?: Record<string, string | number> },
  now: Date,
  file?: SentFile,
): Promise<{ ok: true; messageId?: string } | ({ ok: false; error: string } & Unsent)> {
  const { db, log } = deps;
  let sent: Awaited<ReturnType<SendblueClient["sendMessage"]>>;
  let messageId: string | undefined;
  try {
    sent = await deps.sendblue!.sendMessage({ number: tester.phone, content: text, ...(file ? { mediaUrl: file.url } : {}) });
  } catch (err) {
    // #494: kept in the conversation as failed (or unknown), so ZOH reads the plain fact; the entry still records why.
    const saved = await saveFailed(deps, tester, err, { content: text, ...(file ? { mediaUrl: file.url, mediaKey: file.key, mediaContentType: file.contentType, description: file.account } : {}), ...(record.timings ? { timings: record.timings } : {}) }, now);
    return { ok: false, error: errorText(err), outcome: sendOutcome(err), ...(saved ? { messageId: saved } : {}) };
  }
  const ids = entries.map((e) => e.id);
  try {
    await db.update(scheduleEntries).set({ status: "sent", outcome: record.outcome, updatedAt: now }).where(inArray(scheduleEntries.id, ids));
    const message = await insertOutbound(db, {
      contactNumber: tester.phone,
      lineNumber: deps.lineNumber ?? null,
      content: text,
      // #407: the file that went with it, so the console's thread shows it (from our copy) and memory knows what it was.
      ...(file ? { mediaUrl: file.url, mediaKey: file.key, mediaContentType: file.contentType, description: file.account } : {}),
      sendblueHandle: sent.messageHandle ?? null,
      status: sent.status ?? null,
      inReplyTo: null,
      sentAt: now,
      createdAt: onTesterClock(tester, now),
      raw: sent.raw as object,
      ...(record.timings ? { timings: record.timings } : {}),
    });
    messageId = message.id;
    await db.update(scheduleEntries).set({ messageId: message.id }).where(inArray(scheduleEntries.id, ids));
    for (const entry of entries) {
      await logEvent(db, entry.id, now, "sent", record.by, record.note);
      // Close the linked founder request so the console shows it went (word for word → "sent", own words → "done").
      if (entry.createdBy === "founder") {
        const how = !entry.exactText ? "in ZOH's words" : text === entry.exactText ? "sent word for word" : "sent, adjusted by ZOH";
        await closeLinkedRequest(db, tester.id, entry, (body) => doneLine(body, how, now), message.id, now);
        const suggestionId = suggestionOf(entry);
        if (suggestionId) await markRaised(db, suggestionId, now);
      }
    }
  } catch (err) {
    log.error({ contact: maskNumber(tester.phone), entryIds: ids, err: safeError(err) }, "Text sent, but recording it failed");
  }
  // #301: structured log for every scheduled text that goes out.
  log.info({ event: "schedule.sent", contact: maskNumber(tester.phone), entry_ids: ids, by: record.by, turn_id: String(record.timings?.turn_id ?? "") }, "schedule.sent");
  return { ok: true, ...(messageId ? { messageId } : {}) };
}

/** #494: what's known about a send that threw, and the row it was saved as. */
interface Unsent {
  outcome: SendOutcome;
  messageId?: string;
}

/**
 * A text that failed: recorded, not retried (it may have gone); the founders hear of every one (#344: ZOH's own too).
 * `send`: the send itself is what failed (not the writing, or a file). #494: one with an unknown outcome is never called
 * unsent, and what it raised or asked counts as asked.
 */
async function failEntries(deps: DispatcherDeps, tester: Tester, entries: ScheduleEntry[], reason: string, alert: string, now: Date, send?: Unsent): Promise<void> {
  const { db } = deps;
  const unknown = send?.outcome === "unknown";
  const outcome = unknown ? `${MAY_HAVE_GONE} (${reason})` : reason;
  for (const entry of entries) {
    await markFailed(db, entry.id, outcome, now, deps.log);
    if (send?.messageId) await db.update(scheduleEntries).set({ messageId: send.messageId }).where(eq(scheduleEntries.id, entry.id));
    // #435: a blast's failures show under the blast, not as an alert on every tester.
    const purpose = entry.purpose.slice(0, 100);
    if (!blastOf(entry.createdByRef)) await alertFailure(db, tester.id, unknown ? `${MAY_HAVE_GONE} (A scheduled text: ${purpose})` : `${alert}: ${purpose}`, now);
    if (entry.createdBy !== "founder" && !entry.testerAsked) continue;
    if (!unknown) {
      // Cancel the linked request so the console shows the failure, and why.
      await cancelLinkedRequest(db, tester.id, entry, reason, now);
      continue;
    }
    await closeLinkedRequest(db, tester.id, entry, (body) => mayHaveGoneLine(body, now), send.messageId, now);
    const suggestionId = suggestionOf(entry);
    if (suggestionId) await markRaised(db, suggestionId, now);
  }
}

/** #494: a scheduled text that didn't go out is saved like one that did, marked failed or unknown: the row's id. Never throws: the failure is already being reported. */
async function saveFailed(deps: DispatcherDeps, tester: Tester, err: unknown, row: { content: string | null; mediaUrl?: string; mediaKey?: string; mediaContentType?: string; description?: string | null; timings?: Record<string, string | number> }, now: Date): Promise<string | undefined> {
  try {
    const saved = await insertFailedOutbound(deps.db, err, { contactNumber: tester.phone, lineNumber: deps.lineNumber ?? null, ...row, inReplyTo: null, createdAt: onTesterClock(tester, now) });
    return saved?.id;
  } catch (saveErr) {
    deps.log.error({ contact: maskNumber(tester.phone), err: safeError(saveErr) }, "A scheduled text failed, and saving it as failed did too");
    return undefined;
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

// ---- Send exact text ----

/**
 * #434: a text whose words the founders approved. Locked, or nothing new from them since it was approved (or last
 * edited): it goes word for word, no model. Otherwise ZOH reviews it against what they said: it sends it as
 * approved, changes the part that no longer fits, or skips it. A review that fails or ends with no decision sends
 * the approved words: the founders chose them, and a broken review is no reason to lose the text.
 */
async function sendApproved(deps: DispatcherDeps, tester: Tester, entry: ScheduleEntry, now: Date): Promise<void> {
  const { db, log } = deps;
  const lastIn = entry.adjustable && deps.wakeUp && deps.sendblue ? await lastInboundAt(db, tester) : undefined;
  if (!textedSince(entry, lastIn)) return sendExact(deps, tester, entry, now);
  // The review didn't happen: the approved words still go, and the entry says so (the founders can see it went unread).
  const unreviewed = (why: string) => sendExact(deps, tester, entry, now, { text: entry.exactText!, outcome: `sent as approved: ${why}` });

  await logEvent(db, entry.id, now, "woke", "dispatcher", "review of approved wording");
  let result: WakeUpOutcome;
  try {
    result = await deps.wakeUp!(db, tester, [entry], now);
  } catch (err) {
    log.warn({ contact: maskNumber(tester.phone), entryId: entry.id, err: safeError(err) }, "Review of approved wording failed; sending it as approved");
    return unreviewed(`ZOH's review failed (${errorText(err)})`);
  }
  if (result && "text" in result) {
    const changed = result.text !== entry.exactText;
    const outcome = changed ? `adjusted by ZOH: ${result.reasoning ?? "no reason given"}` : "sent as approved (ZOH reviewed it)";
    return sendExact(deps, tester, entry, now, { text: result.text, outcome, timings: result.timings });
  }
  // Only its own clear skip holds an approved text back; anything else (no decision, a move it wasn't offered) sends it.
  if (!result || "moved" in result || result.alert) return unreviewed("ZOH's review ended with no decision");
  await db.update(scheduleEntries).set({ status: "skipped", outcome: result.skipped, updatedAt: now }).where(eq(scheduleEntries.id, entry.id));
  await logEvent(db, entry.id, now, "skipped", "wakeup", result.skipped);
  await notifyFounderSkip(db, tester.id, entry, result.skipped, now);
  log.info({ event: "schedule.skipped", contact: maskNumber(tester.phone), entry_id: entry.id, reason: result.skipped }, "schedule.skipped");
}

/** #434: they've texted since these words were approved (or last changed), so there's something to review them against. */
function textedSince(entry: ScheduleEntry, lastIn: Date | undefined): boolean {
  return !!lastIn && lastIn > (entry.reviewedAt ?? entry.createdAt);
}

/** Sends a founder's text: its approved words, or (#434) what ZOH's review made of them. */
async function sendExact(
  deps: DispatcherDeps,
  tester: Tester,
  entry: ScheduleEntry,
  now: Date,
  reviewed?: { text: string; outcome: string; timings?: Record<string, string | number> },
): Promise<void> {
  const { db, log } = deps;
  if (!deps.sendblue || !entry.exactText) {
    await markFailed(db, entry.id, "no sendblue or exact text", now, log);
    return;
  }
  // #301: turn ID and trigger for the outbound message.
  const tid = turnId();
  const timings: Record<string, string | number> = {
    ...(reviewed?.timings ?? {}),
    turn_id: tid,
    trigger: JSON.stringify({ kind: "founder_request", entryId: entry.id }),
  };
  // #407: a founder's file goes up to Sendblue now and out with the text. One that can't go stops the text too:
  // its words may promise the file.
  let files: SentFile[];
  try {
    files = await filesFor(deps, tester, entry, now);
  } catch (err) {
    await failEntries(deps, tester, [entry], `its file couldn't be sent: ${errorText(err)}`, "A scheduled text didn't send", now);
    return;
  }
  const [file, ...more] = files;
  const note = reviewed?.outcome ?? (file ? "exact text sent with its file" : "exact text sent");
  const result = await deliver(deps, tester, [entry], reviewed?.text ?? entry.exactText, { outcome: reviewed?.outcome ?? null, by: reviewed ? "wakeup" : "dispatcher", note, timings }, now, file);
  if (!result.ok) {
    await failEntries(deps, tester, [entry], `send failed: ${result.error}`, "A scheduled text didn't send", now, result);
    return;
  }
  // #435: a text carries one file, so a blast's other files follow as texts of their own, in the order attached.
  for (const next of more) {
    let sent: Awaited<ReturnType<SendblueClient["sendMessage"]>>;
    try {
      sent = await deps.sendblue.sendMessage({ number: tester.phone, mediaUrl: next.url });
    } catch (err) {
      await saveFailed(deps, tester, err, { content: null, mediaUrl: next.url, mediaKey: next.key, mediaContentType: next.contentType, description: next.account }, now);
      // The entry stays linked to its first text, which went.
      await failEntries(deps, tester, [entry], `the text went, but "${next.name}" failed: ${errorText(err)}`, "A scheduled text didn't send", now, { outcome: sendOutcome(err) });
      return;
    }
    try {
      await insertOutbound(db, {
        contactNumber: tester.phone,
        lineNumber: deps.lineNumber ?? null,
        content: null,
        mediaUrl: next.url,
        mediaKey: next.key,
        mediaContentType: next.contentType,
        description: next.account,
        sendblueHandle: sent.messageHandle ?? null,
        status: sent.status ?? null,
        inReplyTo: null,
        sentAt: now,
        createdAt: onTesterClock(tester, now),
        raw: sent.raw as object,
      });
    } catch (err) {
      // #494: it went, so it's never reported as unsent, and the next file still goes.
      log.error({ contact: maskNumber(tester.phone), entryId: entry.id, err: safeError(err) }, "A file was sent, but recording it failed");
    }
  }
  log.info({ contact: maskNumber(tester.phone), entryId: entry.id }, "Exact text sent");
}

/** #434: the next step a founder entry is the own text of ("suggestion:<id>"), if it is one. */
function suggestionOf(entry: ScheduleEntry): string | undefined {
  return entry.createdByRef?.startsWith("suggestion:") ? entry.createdByRef.slice("suggestion:".length) : undefined;
}

/** A founder's file as it went out: Sendblue's link, and our own copy for the console. */
interface SentFile {
  url: string;
  key: string;
  contentType: string;
  account: string | null;
  name: string;
}

/**
 * The files that go with a word-for-word text. #407: the one on the request behind it, put on Sendblue's media host
 * now. #435: a blast's, which went up once when the blast was sent. Throws when one can't go.
 */
async function filesFor(deps: DispatcherDeps, tester: Tester, entry: ScheduleEntry, now: Date): Promise<SentFile[]> {
  const blast = blastOf(entry.createdByRef);
  if (blast) {
    return (await blastFiles(deps.db, blast)).map((f) => {
      if (!f.url) throw new Error(`"${f.name}" was never uploaded`);
      return { url: f.url, key: f.key, contentType: f.contentType, account: f.account, name: f.name };
    });
  }
  const request = await findLinkedRequest(deps.db, tester.id, entry, now);
  if (!request?.mediaKey) return [];
  const object = await deps.media?.get(request.mediaKey);
  if (!object) throw new Error("the file isn't in storage");
  const contentType = request.mediaContentType ?? object.contentType;
  const url = await deps.sendblue!.uploadFile({ bytes: object.bytes, contentType, name: request.mediaName ?? "file" });
  await deps.db.update(consoleMessages).set({ sendblueMediaUrl: url }).where(eq(consoleMessages.id, request.id));
  return [{ url, key: request.mediaKey, contentType, account: request.mediaAccount, name: request.mediaName ?? "file" }];
}

// ---- Send with wake-up ----

/** One wake-up for the claimed group: one text, a skip, or a move of the first entry. */
async function sendWithWakeUp(deps: DispatcherDeps, tester: Tester, entries: ScheduleEntry[], now: Date): Promise<void> {
  const { db, log } = deps;
  const lead = entries[0]!;
  if (!deps.wakeUp || !deps.sendblue) {
    for (const entry of entries) await markFailed(db, entry.id, "no wake-up or sendblue", now, log);
    return;
  }

  // Count attempts (events with kind "woke" for the group's first entry).
  const attempts = await db
    .select({ n: count() })
    .from(scheduleEvents)
    .where(and(eq(scheduleEvents.entryId, lead.id), eq(scheduleEvents.kind, "woke")));
  const attemptCount = (attempts[0]?.n ?? 0) + 1;
  for (const entry of entries) await logEvent(db, entry.id, now, "woke", "dispatcher", `attempt ${attemptCount}`);

  // #434: next steps an earlier text of this tick raised; any this text records and then doesn't send are taken back.
  const raisedBefore = await raisedAt(db, tester.id, now);
  let result: WakeUpOutcome;
  try {
    result = await deps.wakeUp(db, tester, entries, now, { allowGaps: !!deps.allowGaps && attemptCount >= MAX_WAKEUP_ATTEMPTS });
  } catch (err) {
    if (attemptCount >= MAX_WAKEUP_ATTEMPTS) {
      await failEntries(deps, tester, entries, `${MAX_WAKEUP_ATTEMPTS} attempts failed: ${errorText(err)}`, `A scheduled text failed after ${MAX_WAKEUP_ATTEMPTS} attempts`, now);
    } else {
      // Release the claims back to pending for retry.
      await releaseClaims(db, entries, now);
      log.warn({ contact: maskNumber(tester.phone), entryId: lead.id, attempt: attemptCount, err: safeError(err) }, "Wake-up attempt failed; will retry");
    }
    for (const r of await requestsClaimed(db, tester.id, { at: [now] })) await releaseRequest(db, r.id);
    await unraise(db, tester.id, now, raisedBefore);
    return;
  }

  // #392: team requests the morning text marked done while it was written. They close once it's sent, linked to it,
  // and go back to pending when nothing went (a skip or a move), to ride the next reply or morning text.
  const carried = await requestsClaimed(db, tester.id, { at: [now] });
  if (!result || !("text" in result)) for (const r of carried) await releaseRequest(db, r.id);
  // #434: the same for a next step the text recorded as raised: nothing went, so it isn't.
  if (!result || !("text" in result)) await unraise(db, tester.id, now, raisedBefore);

  if (!result || "skipped" in result) {
    // Wake-up decided to skip (#354: with ZOH's own reason), or ended with no decision.
    const reason = result?.skipped ?? "wake-up skipped";
    for (const entry of entries) {
      await db.update(scheduleEntries).set({ status: "skipped", outcome: reason, updatedAt: now }).where(eq(scheduleEntries.id, entry.id));
      await logEvent(db, entry.id, now, "skipped", "wakeup", reason);
      // #354: quiet that wasn't ZOH's choice is never silent for the founders (a lost kickoff is a lost morning).
      if (result?.alert) await alertFailure(db, tester.id, `A planned text wasn't sent (${reason.slice(0, 80)}): ${entry.purpose.slice(0, 100)}`, now);
      // Founder entries: tell the founders why in the console thread.
      if (entry.createdBy === "founder") await notifyFounderSkip(db, tester.id, entry, reason, now);
    }
    // #301: structured logs.
    log.info({ event: "schedule.skipped", contact: maskNumber(tester.phone), entry_id: lead.id, reason }, "schedule.skipped");
    log.info({ event: "wakeup.declined", contact: maskNumber(tester.phone), entry_id: lead.id, reason }, "wakeup.declined");
    return;
  }

  if ("moved" in result) {
    // The wake-up put the first entry back to pending at its new time; the rest go on their own next tick.
    await releaseClaims(db, entries.slice(1), now);
    log.info({ contact: maskNumber(tester.phone), entryId: lead.id }, "Wake-up moved entry");
    return;
  }

  // #301: turn ID, trigger and coach timings on the outbound message.
  const tid = turnId();
  const timings: Record<string, string | number> = {
    ...(result.timings ?? {}),
    turn_id: tid,
    trigger: JSON.stringify({ kind: "schedule", entryId: lead.id, rule: lead.ruleId ?? "", purpose: lead.purpose, dueAt: lead.dueAt.toISOString(), createdBy: lead.createdBy }),
  };
  const sent = await deliver(deps, tester, entries, result.text, { outcome: result.reasoning ?? null, by: "wakeup", note: result.reasoning ?? "sent", timings }, now);
  if (!sent.ok) {
    await failEntries(deps, tester, entries, `send failed: ${sent.error}`, "A scheduled text didn't send", now, sent);
    await settleUnsent(db, { testerId: tester.id, ids: carried.map((r) => r.id), outcome: sent.outcome, messageId: sent.messageId, at: now });
    // #434: a next step this text recorded as raised isn't, unless it may have gone (#494).
    if (sent.outcome !== "unknown") await unraise(db, tester.id, now, raisedBefore);
    return;
  }
  for (const request of carried) {
    await closeRequest(db, { request, status: "done", at: now, ...(sent.messageId ? { messageId: sent.messageId } : {}), line: doneLine(request.body, "with the morning text", now) });
  }
  log.info({ contact: maskNumber(tester.phone), entryIds: entries.map((e) => e.id) }, "Wake-up text sent");
}

// ---- Stale claims ----

async function markStaleClaims(db: Db, testerId: string, now: Date, log: Logger): Promise<void> {
  const staleAt = new Date(now.getTime() - STALE_CLAIM_MS);
  const stale = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "claimed"),
        lte(scheduleEntries.updatedAt, staleAt),
      ),
    );
  for (const entry of stale) {
    await db.update(scheduleEntries).set({ status: "failed", outcome: "stale claim (>10 min)", updatedAt: now }).where(eq(scheduleEntries.id, entry.id));
    await logEvent(db, entry.id, now, "failed", "dispatcher", "stale claim (>10 min)");
    await alertFailure(db, entry.testerId, `A scheduled text was stuck as claimed for >10 min: ${entry.purpose.slice(0, 100)}`, now);
    log.warn({ entryId: entry.id }, "Stale claim marked failed");
  }
}

// ---- Missed entries ----

async function markMissedEntries(db: Db, testerId: string, now: Date, log: Logger): Promise<void> {
  const missed = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "pending"),
        lte(scheduleEntries.tooLateAt, now),
      ),
    );
  for (const entry of missed) {
    // Find the last blocking reason.
    const [lastBlock] = await db
      .select({ note: scheduleEvents.note })
      .from(scheduleEvents)
      .where(and(eq(scheduleEvents.entryId, entry.id), eq(scheduleEvents.kind, "blocked")))
      .orderBy(sql`${scheduleEvents.at} desc`)
      .limit(1);
    const reason = lastBlock?.note ?? "window expired";
    await db.update(scheduleEntries).set({ status: "missed", outcome: reason, updatedAt: now }).where(eq(scheduleEntries.id, entry.id));
    await logEvent(db, entry.id, now, "missed", "dispatcher", reason);
    // Founder alerts on misses: only for founder and tester_asked entries.
    if ((entry.createdBy === "founder" || entry.testerAsked) && !blastOf(entry.createdByRef)) {
      await alertFailure(db, entry.testerId, `A scheduled text was missed: ${entry.purpose.slice(0, 100)} (${reason})`, now);
      await cancelLinkedRequest(db, entry.testerId, entry, `too late (${reason})`, now);
    }
    log.info({ event: "schedule.missed", entry_id: entry.id, reason }, "schedule.missed");
  }
}

// ---- Due entries ----

async function dueEntries(db: Db, testerId: string, now: Date): Promise<ScheduleEntry[]> {
  return db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "pending"),
        lte(scheduleEntries.dueAt, now),
      ),
    )
    .orderBy(scheduleEntries.dueAt);
}

// ---- Group entries within 30 min ----

function groupEntries(entries: ScheduleEntry[]): ScheduleEntry[][] {
  if (entries.length === 0) return [];
  const groups: ScheduleEntry[][] = [[entries[0]!]];
  for (let i = 1; i < entries.length; i++) {
    const prev = groups[groups.length - 1]![groups[groups.length - 1]!.length - 1]!;
    if (entries[i]!.dueAt.getTime() - prev.dueAt.getTime() <= WAKE_TOGETHER_MS) {
      groups[groups.length - 1]!.push(entries[i]!);
    } else {
      groups.push([entries[i]!]);
    }
  }
  return groups;
}


// ---- #465 N1: onboarding follow-up cap (DEC-30) ----

/** Days after founder's confirm when the onboarding follow-up fires: 1, 2, 4. After that, stop and alert. */
export const FOLLOWUP_DAYS = [1, 2, 4] as const;
/** After this many days with no commitment, alert the founders and stop. */
const FOLLOWUP_ALERT_DAY = FOLLOWUP_DAYS[FOLLOWUP_DAYS.length - 1]! + 1; // day 5

/**
 * Is the onboarding follow-up allowed today? #465 N1 (DEC-30): days 1, 2, 4 from confirm.
 * Uses local calendar days. Exported so the portrait can filter the rule out on other days.
 */
export async function onboardingFollowupAllowed(db: Db, tester: Tester, now: Date, log?: Logger): Promise<boolean> {
  const { onboardingCalls } = await import("../db/schema.js");
  const [call] = await db.select({ confirmedAt: onboardingCalls.confirmedAt }).from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id)).limit(1);
  if (!call?.confirmedAt) return true; // No confirm yet — the first run is always allowed.
  // Local calendar days since confirm
  const { localDate: ld } = await import("../coach/state.js");
  const confirmDate = ld(call.confirmedAt, tester.timeZone);
  const todayDate = ld(now, tester.timeZone);
  // Date diff in days via UTC noon to avoid DST issues
  const diff = Math.round((new Date(`${todayDate}T12:00:00Z`).getTime() - new Date(`${confirmDate}T12:00:00Z`).getTime()) / (24 * 60 * 60_000));
  if (FOLLOWUP_DAYS.includes(diff as 1 | 2 | 4)) return true;
  if (diff >= FOLLOWUP_ALERT_DAY) {
    await raiseAlert(db, {
      testerId: tester.id, topic: "onboarding_stall",
      key: `onboarding_stall:${tester.id}`,
      body: `${diff} days since confirmation and no commitment yet. Follow-ups capped.`,
      at: now,
    });
    log?.warn({ contact: maskNumber(tester.phone), daysSinceConfirm: diff }, "Onboarding follow-up capped");
  }
  return false;
}

/** Check if daily automatic runs are exhausted. Returns true (and alerts once) when at the limit. */
async function autoRunsExhausted(db: Db, tester: Tester, now: Date): Promise<boolean> {
  const { plannerRuns } = await import("../db/schema.js");
  const { todayNightlyBoundary } = await import("./planner-guard.js");
  const boundary = todayNightlyBoundary(now, tester.timeZone);
  const date = serviceDate(now, tester);
  const [autoCount] = await db.select({ n: count() }).from(plannerRuns)
    .where(and(eq(plannerRuns.testerId, tester.id), gte(plannerRuns.startedAt, boundary),
      eq(plannerRuns.trigger, "review"),
      inArray(plannerRuns.status, ["succeeded", "failed"])));
  if ((autoCount?.n ?? 0) >= MAX_AUTO_RUNS_PER_DAY) {
    await raiseAlert(db, { testerId: tester.id, topic: "planning_error",
      key: `auto_runs_capped:${tester.id}:${date}`,
      body: `${MAX_AUTO_RUNS_PER_DAY} automatic planning runs today — stopped to prevent a runaway loop`, at: now });
    return true;
  }
  return false;
}

// ---- Required needs check ----

async function checkRequiredNeeds(deps: DispatcherDeps, tester: Tester, now: Date): Promise<void> {
  if (!deps.runPlanner || tester.stoppedAt) return;
  // Skip phases that have no rules at all; onboarding has the onboarding_followup rule.
  if (tester.phase !== "active" && tester.phase !== "onboarding") return;
  // #445: on a break they asked for, nothing is owed: no steps, no texts, so no needs to chase.
  if (await activePause(deps.db, tester.id)) return;
  const clock = await withDaySteps(deps.db, tester, now);
  const date = serviceDate(now, clock);

  // Safety limit: at most MAX_AUTO_RUNS_PER_DAY automatic runs per person per day.
  if (await autoRunsExhausted(deps.db, tester, now)) return;
  const tz = tester.timeZone;

  // #442: accountability needs — rhythm needs and silence needs (active phase only; onboarding testers have no commitments).
  if (tester.phase === "active") {
    // "ran" burns the single attempt. "failed" retries up to MAX_REVIEW_ATTEMPTS, 15 min apart.
    // "skipped_lock" retries on next tick (nothing marked).
    // After the run, re-check the need and alert only if still unmet.
    const { unmetRhythmNeeds, unmetSilenceNeeds, markRhythmNeedReviewed, markRhythmNeedFailed, markSilenceNeedReviewed, markSilenceNeedFailed, silenceKey, isRhythmNeedMet, isSilenceUnmet } = await import("../planning/needs.js");

    const unmetRhythm = await unmetRhythmNeeds(deps.db, tester.id, date, now, tz);
    for (const need of unmetRhythm) {
      deps.log.info({ contact: maskNumber(tester.phone), rhythmId: need.rhythmId, stepId: need.stepId }, "Rhythm need unmet; running planner");
      let outcome: "ran" | "skipped_lock" | "skipped_break" | "failed" | void;
      try { outcome = await deps.runPlanner(tester, now, "review"); } catch (err) { deps.log.error({ err: safeError(err) }, "Planner run for rhythm need failed"); outcome = "failed"; }
      if (outcome === "ran") {
        await markRhythmNeedReviewed(deps.db, need.id, now);
        // Re-derive directly (not through the filtered query, which excludes exhausted needs)
        if (!(await isRhythmNeedMet(deps.db, tester.id, need.stepId))) {
          await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `rhythm_need_unmet:${need.stepId}:${need.periodDate}`, body: `Rhythm need for step on ${need.periodDate} still unmet after planning pass`, at: now });
        }
      } else if (outcome === "failed") {
        const exhausted = await markRhythmNeedFailed(deps.db, need.id, now);
        if (exhausted) {
          await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `rhythm_need_unmet:${need.stepId}:${need.periodDate}`, body: `Rhythm need for step on ${need.periodDate} still unmet after 3 attempts`, at: now });
        }
      }
      // "skipped_lock" → retries on next tick (nothing marked)
      break;
    }

    const unmetSilence = await unmetSilenceNeeds(deps.db, tester.id, date, now, tz);
    for (const need of unmetSilence) {
      deps.log.info({ contact: maskNumber(tester.phone), commitmentId: need.commitmentId }, "Silence need unmet; running planner");
      let outcome: "ran" | "skipped_lock" | "skipped_break" | "failed" | void;
      try { outcome = await deps.runPlanner(tester, now, "review"); } catch (err) { deps.log.error({ err: safeError(err) }, "Planner run for silence need failed"); outcome = "failed"; }
      const sKey = await silenceKey(deps.db, need.commitmentId, date);
      if (outcome === "ran") {
        await markSilenceNeedReviewed(deps.db, need.id, need.commitmentId, date);
        // Re-derive directly
        if (await isSilenceUnmet(deps.db, tester.id, need.commitmentId, date, tz)) {
          await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `silence_need_unmet:${need.commitmentId}:${sKey}`, body: `Active commitment still has no upcoming wake-up after planning pass`, at: now });
        }
      } else if (outcome === "failed") {
        const exhausted = await markSilenceNeedFailed(deps.db, need.id, now);
        if (exhausted) {
          await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `silence_need_unmet:${need.commitmentId}:${sKey}`, body: `Active commitment still has no upcoming wake-up after 3 attempts`, at: now });
        }
      }
      break;
    }
  }

  // #445: required rules (the kickoff, or the one text around the step they've kept). A required need whose window
  // has opened with no text planned from its rule: one review run for that rule that day, then an alert if it's
  // still unmet. The mark is a schedule_needs row (no entry, no decline), as for milestone rules below.
  const { ruleNeeds } = await import("../planning/rule-needs.js");
  let unmetRule = (await ruleNeeds(deps.db, tester, [date], now)).find((n) => n.required && n.status === "open" && !n.windowEmpty && n.windowFrom <= now.getTime() && n.windowTo > now.getTime());
  // #465 N1 (DEC-30): the onboarding follow-up fires on days 1, 2, 4 after confirm, then stops.
  if (unmetRule && tester.phase === "onboarding") {
    const { rulesWithKeys } = await import("./store.js");
    const keyed = await rulesWithKeys(deps.db, tester.id);
    const followupRule = keyed.find((r) => r.key === "onboarding_followup");
    if (followupRule && unmetRule.ruleId === followupRule.id) {
      if (!(await onboardingFollowupAllowed(deps.db, tester, now, deps.log))) {
        unmetRule = undefined;
      }
    }
  }
  if (unmetRule) {
    const [marked] = await deps.db.select({ id: scheduleNeeds.id }).from(scheduleNeeds).where(and(eq(scheduleNeeds.ruleId, unmetRule.ruleId), eq(scheduleNeeds.testerId, tester.id), eq(scheduleNeeds.date, date)));
    if (!marked) {
      deps.log.info({ contact: maskNumber(tester.phone), ruleId: unmetRule.ruleId, rule: unmetRule.ruleTitle }, "Required rule has no text planned; running planner");
      let outcome: "ran" | "skipped_lock" | "skipped_break" | "failed" | void;
      try { outcome = await deps.runPlanner(tester, now, "review"); } catch (err) { deps.log.error({ err: safeError(err) }, "Planner run for required rule failed"); outcome = "failed"; }
      // A held lock tries again next tick; anything else was this rule's one run today.
      if (outcome !== "skipped_lock") {
        await deps.db.insert(scheduleNeeds).values({ ruleId: unmetRule.ruleId, testerId: tester.id, date }).onConflictDoNothing();
        const still = (await ruleNeeds(deps.db, tester, [date], now)).some((n) => n.ruleId === unmetRule.ruleId && n.required && n.status === "open");
        if (still) await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `rule_need_unmet:${unmetRule.ruleId}:${date}`, body: `Their "${unmetRule.ruleTitle}" text for ${date} has nothing planned after a planning run`, at: now });
      }
    }
  }

  // #442: relative_milestone rules — fire only on their offset day.
  // Dedupe: a pending wake-up with that rule_id, or a schedule_needs row (entryId set = met).
  // Insert a schedule_needs row with null declined (not shown as a decline in the console).
  const { milestoneRuleFiresOn } = await import("../planning/rules.js");
  const allRules = await activeRules(deps.db, tester.id);
  const milestoneRules = allRules.filter((r) => (r as { windowType?: string }).windowType === "relative_milestone");
  const pending = await pendingEntries(deps.db, tester.id);
  for (const rule of milestoneRules) {
    const scope = (rule as { scope?: string }).scope;
    const offset = (rule as { offsetDays?: number }).offsetDays;
    if (!scope || offset == null) continue;
    const fires = await milestoneRuleFiresOn(deps.db, scope, offset, date);
    if (!fires) continue;
    if (pending.some((e) => e.ruleId === rule.id)) continue;
    const existing = await deps.db.select().from(scheduleNeeds).where(and(eq(scheduleNeeds.ruleId, rule.id), eq(scheduleNeeds.testerId, tester.id), eq(scheduleNeeds.date, date)));
    if (existing.length > 0) continue;
    // Mark triggered (null declined = not shown as decline in console)
    await deps.db.insert(scheduleNeeds).values({ ruleId: rule.id, testerId: tester.id, date }).onConflictDoNothing();
    deps.log.info({ contact: maskNumber(tester.phone), ruleId: rule.id, offset }, "Milestone rule fires today; running planner");
    try { await deps.runPlanner(tester, now, "review"); } catch (err) { deps.log.error({ err: safeError(err) }, "Planner run for milestone rule failed"); }
    // Alert if no wake-up with this rule_id after the run
    const afterPending = await pendingEntries(deps.db, tester.id);
    if (!afterPending.some((e) => e.ruleId === rule.id)) {
      await raiseAlert(deps.db, { testerId: tester.id, topic: "need_unmet", key: `milestone_rule_unmet:${rule.id}:${date}`, body: `Milestone rule "${rule.title}" had no wake-up after planning pass`, at: now });
    }
    break;
  }
}

// ---- Helpers ----

/** Texts ZOH started on its own since the tester's last reply (the unanswered count); the founders' don't count (#435). */
async function unansweredCount(db: Db, tester: Tester, now: Date): Promise<number> {
  const sentTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
  const delivered = sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`;
  const [inRow] = await db
    .select({ at: sql<string>`max(${sentTime})` })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, tester.contextStartedAt), delivered));
  const lastIn = inRow?.at ? new Date(inRow.at) : undefined;
  const since = lastIn ?? tester.contextStartedAt;
  // Texts, not entries: a group's entries share one text (one message id).
  const [row] = await db
    .select({ n: sql<number>`count(distinct coalesce(${scheduleEntries.messageId}::text, ${scheduleEntries.id}::text))`.mapWith(Number) })
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.status, "sent"),
        ne(scheduleEntries.createdBy, "founder"),
        gte(scheduleEntries.updatedAt, since),
      ),
    );
  return row?.n ?? 0;
}

async function lastInboundAt(db: Db, tester: Tester): Promise<Date | undefined> {
  const sentTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
  const delivered = sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`;
  const [row] = await db
    .select({ at: sql<string>`max(${sentTime})` })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, tester.contextStartedAt), delivered));
  return row?.at ? new Date(row.at) : undefined;
}

async function logEvent(db: Db, entryId: string, at: Date, kind: import("../db/schema.js").ScheduleEventKind, by: string, note: string): Promise<void> {
  await db.insert(scheduleEvents).values({ entryId, at, kind, by, note });
}

// ---- Request-status bridge: close/cancel the console request linked to a founder entry ----

/** Find the linked console request for a founder entry: by exact text match, or by createdByRef. */
async function findLinkedRequest(db: Db, testerId: string, entry: ScheduleEntry, now: Date): Promise<import("../db/schema.js").ConsoleMessage | undefined> {
  // createdByRef match ("request:<uuid>": own_text entries, and since #394 word-for-word ones).
  if (entry.createdByRef?.startsWith("request:")) {
    const requestId = entry.createdByRef.slice("request:".length);
    const [row] = await db.select().from(consoleMessages).where(and(eq(consoleMessages.id, requestId), eq(consoleMessages.testerId, testerId))).limit(1);
    return row;
  }
  // Exact text match: word-for-word entries queued before they carried the ref (a blast's has no request).
  if (entry.exactText && !blastOf(entry.createdByRef)) {
    const pending = await pendingExact(db, testerId, new Date(now.getTime() + 60_000));
    return pending.find((r) => r.body === entry.exactText);
  }
  return undefined;
}

/** Close the linked founder request when the entry sends, or may have (exact text → "sent", others → "done"). */
async function closeLinkedRequest(db: Db, testerId: string, entry: ScheduleEntry, line: (body: string) => string, messageId: string | undefined, now: Date): Promise<void> {
  const match = await findLinkedRequest(db, testerId, entry, now);
  if (match) {
    // #434: a question sent in approved words is asked like any other: "done" is what its answer is listened for from.
    await closeRequest(db, { request: match, status: entry.exactText && !match.question ? "sent" : "done", at: now, messageId, line: line(match.body) });
  }
}

/** Cancel the linked founder request when the entry fails or misses. */
async function cancelLinkedRequest(db: Db, testerId: string, entry: ScheduleEntry, reason: string, now: Date): Promise<void> {
  const match = await findLinkedRequest(db, testerId, entry, now);
  if (match) {
    await db.update(consoleMessages).set({ requestStatus: "cancelled", doneAt: now }).where(eq(consoleMessages.id, match.id));
    await addThreadLine(db, { testerId, kind: "coach", author: APP_AUTHOR, body: `Couldn't send your text: ${reason} (${founderTime(now)})`, at: now });
  }
}

/** Notify founders when the wake-up skips or holds a founder entry. */
async function notifyFounderSkip(db: Db, testerId: string, entry: ScheduleEntry, reason: string, now: Date): Promise<void> {
  const short = entry.purpose.slice(0, 100);
  await addThreadLine(db, { testerId, kind: "coach", author: APP_AUTHOR, body: `Skipped: ${short} — ${reason} (${founderTime(now)})`, at: now });
  // Also update the linked request status if there is one (word for word by text, own words by request:<id>).
  const match = await findLinkedRequest(db, testerId, entry, now);
  if (match) {
    await db.update(consoleMessages).set({ requestStatus: "cancelled", doneAt: now }).where(eq(consoleMessages.id, match.id));
  }
}

async function markFailed(db: Db, entryId: string, reason: string, now: Date, log: Logger): Promise<void> {
  await db.update(scheduleEntries).set({ status: "failed", outcome: reason, updatedAt: now }).where(eq(scheduleEntries.id, entryId));
  await logEvent(db, entryId, now, "failed", "dispatcher", reason);
  log.warn({ entryId }, `Entry failed: ${reason}`);
}
