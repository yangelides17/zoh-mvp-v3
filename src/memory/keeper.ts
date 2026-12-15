import { owns, PRODUCTION_ONLY, type Routing } from "../testers/env.js";
import type { TodayStep } from "../coach/today.js";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import { allowsEveryone } from "../config.js";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { memoryEntries, onboardingCalls, testers, type Message, type Tester } from "../db/schema.js";
import { alertFailure } from "../console/alerts.js";
import { safeError } from "../errors.js";
import { localDate } from "../coach/state.js";
import { addDays, localClock } from "../time.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { isJumping, testerNow } from "../testers/clock.js";
import { getTester, updateTester } from "../testers/testers.js";
import { fileCall, reviewGoals, writeDay } from "./writer.js";
import { callPieces, getCall, toFile } from "../onboarding/call.js";
import { tryLockTester } from "./tester-lock.js";
import { mediaLabel, messageRef, messageTime } from "./helpers.js";

/**
 * The overnight memory pass. At 3 am in each tester's time zone it reads the day that just
 * ended and files it into memory (pages, entries, daily summaries). One run per tester-day.
 */

/** Local time the pass runs for the day before. */
export const MEMORY_RUN_AT = "03:00";
/** On a tester's first run, how far back it reads (texts from before memory existed). */
export const BACKFILL_DAYS = 14;
/** Claude calls per day written; the last one can't use tools. */
export const KEEPER_MAX_ROUNDS = 10;
/** Output budget per call: a daily doc plus a round of tool calls, thinking included. */
export const KEEPER_MAX_TOKENS = 8000;
/** Wait after a failed day before trying that tester again. */
export const RETRY_AFTER_MS = 60 * 60_000;

/** One text as the pass reads it: time, ref, who, and what it held. */
export function transcriptLine(m: Message, tester: Tester): string {
  const who = m.direction === "inbound" ? "Tester" : "ZOH";
  // #163: a document's words can run to pages; its summary (or their start) is enough to file the day.
  const media = m.mediaUrl ? `[${mediaLabel(m)}: ${m.description ?? m.transcript?.slice(0, 1000) ?? "not described"}] ` : "";
  return `[${localClock(messageTime(m), tester.timeZone)}] ${messageRef(m.id)} ${who}: ${media}${m.content ?? ""}`.trimEnd();
}

/** #219, #445: what's on record for that day's steps (each with its verdict and logs), so counted proof is never filed as missing. */
export function stepLine(steps: TodayStep[]): string {
  if (steps.length === 0) return "THEIR STEPS THAT DAY: none on record";
  const labels: Record<string, string> = { kept: "kept", partly_kept: "partly kept", missed: "missed", excused: "excused" };
  const lines = steps.map((st) => {
    const logs = st.logs.length ? `; logged: ${st.logs.map((l) => `"${l.text}"${l.amount ? ` (${l.amount})` : ""}`).join("; ")}` : "";
    return `- "${st.text}": ${st.verdict ? labels[st.verdict] : "not judged yet"}${logs}`;
  });
  return `THEIR STEPS THAT DAY:\n${lines.join("\n")}`;
}

/** The days a tester's memory still needs, oldest first, as of `now`. */
export function daysDue(tester: Tester, now: Date): string[] {
  const today = localDate(now, tester.timeZone);
  const last = localClock(now, tester.timeZone) >= MEMORY_RUN_AT ? addDays(today, -1) : addDays(today, -2);
  const firstAllowed = localDate(tester.memorySince && tester.memorySince > tester.contextStartedAt ? tester.memorySince : tester.contextStartedAt, tester.timeZone);
  let from = tester.memoryThrough ? addDays(tester.memoryThrough, 1) : addDays(last, -(BACKFILL_DAYS - 1));
  if (from < firstAllowed) from = firstAllowed;
  const days: string[] = [];
  for (let d = from; d <= last; d = addDays(d, 1)) days.push(d);
  return days;
}

export interface MemoryKeeperDeps {
  db: Db;
  log: Logger;
  /** Without a model the pass never runs (and never marks a day done). */
  model?: ClaudeModel;
  /** #465 G8: Haiku model for sensitive checks — required. */
  checker: ClaudeModel;
  /** Only these testers get memory (ALLOWED_NUMBERS). */
  allowedNumbers: string[];
  /** Staging and production (#82): only numbers this app owns. Production-only when missing. */
  routing?: Routing;
  /** #311: the person notes, after the day is filed and before the planner; only when the pass didn't fail. */
  personNotes?: (tester: Tester, now: Date) => Promise<void>;
  /** #442: the planning pass (judge + design). Runs once per local day after 3 am. */
  planningPass?: (tester: Tester, now: Date) => Promise<void>;
  now?: () => Date;
  /** Connection pool for advisory locks. Required for the default lock; ignored when tryLock is overridden. */
  pool?: import("./tester-lock.js").LockPool;
  /** Override per-tester lock (default: Postgres advisory lock on pool). Returns unlock callback, or null if held. */
  tryLock?: (testerId: string) => Promise<(() => Promise<void>) | null>;
}

export interface MemoryKeeper {
  /** One pass over every allowed tester, each on their own clock; ticks never overlap. Returns the days written per tester. */
  tick(now?: Date): Promise<Map<string, string[]>>;
  /** One tester at `now` on their clock, outside the ticks (a jump, #14). Returns the days written. */
  tickTester(tester: Tester, now: Date): Promise<string[]>;
  start(intervalMs?: number): void;
  stop(): Promise<void>;
}

export function createMemoryKeeper(deps: MemoryKeeperDeps): MemoryKeeper {
  const clock = deps.now ?? (() => new Date());
  let chain: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  /** After a failed day, that tester waits this long before the next try, so an outage can't burn calls every minute. */
  const retryAfter = new Map<string, number>();

  async function run(now: Date): Promise<Map<string, string[]>> {
    const written = new Map<string, string[]>();
    if (!deps.model || deps.allowedNumbers.length === 0) return written;
    const rows = await deps.db.select().from(testers).where(and(isNull(testers.scenario), allowsEveryone(deps.allowedNumbers) ? undefined : inArray(testers.phone, deps.allowedNumbers)));
    for (const row of rows) {
      if (!owns(deps.routing ?? PRODUCTION_ONLY, row.phone, row.route)) continue;
      // Mid-jump, the jump runs this tester's pass itself (#14).
      if (isJumping(row.id)) continue;
      const tester = (row.isTestUser && (await getTester(deps.db, row.id))) || row;
      const days = await forTester(tester, testerNow(tester, now));
      if (days.length) written.set(tester.id, days);
    }
    return written;
  }

  /** #423: file the call in one pass, replacing the per-piece loop + card check. */
  async function fileCallOnce(tester: Tester, now: Date): Promise<void> {
    const call = await getCall(deps.db, tester.id);
    if (!toFile(call)) return;
    const card = call.card!;
    const pieces = callPieces(call);
    // #423 fix: create the call's file row + chunks BEFORE fileCall so the writer can
    // point to the recording via f: ref (callContext builds fileIndex from getTesterFiles).
    try {
      const { createFile, createChunk, findFileByCall } = await import("./files.js");
      const existing = await findFileByCall(deps.db, call.id);
      if (!existing) {
        const file = await createFile(deps.db, { testerId: tester.id, callId: call.id, kind: "audio", summary: "Onboarding call recording" }, now);
        for (const p of pieces) {
          if (p.text) await createChunk(deps.db, { fileId: file.id, testerId: tester.id, heading: p.label, text: p.text }, now);
        }
      }
    } catch (err) {
      deps.log.error({ contact: maskNumber(tester.phone), err: safeError(err) }, "Call recording file ingest failed");
    }
    // #423: one pass for all pieces + the card, using the compare step
    await fileCall(deps.db, deps.model!, deps.checker!, tester, { id: call.id, card }, pieces, now, deps.log);
    await deps.db.update(onboardingCalls).set({ piecesFiled: pieces.length, filedAt: now, updatedAt: now }).where(eq(onboardingCalls.id, call.id));
    // From here ZOH no longer reads the call notes, so a pass that kept nothing from the call is the founders' to see.
    const [kept] = await deps.db.select({ n: count() }).from(memoryEntries).where(eq(memoryEntries.sourceCallId, call.id));
    deps.log.info({ contact: maskNumber(tester.phone), pieces: pieces.length, entries: kept?.n ?? 0 }, "Onboarding call filed into memory");
    if (!kept?.n) await alertFailure(deps.db, tester.id, "Memory kept nothing from their onboarding call: check the Memory tab and add what matters by hand", now);
  }

  async function forTester(tester: Tester, now: Date): Promise<string[]> {
    const written: string[] = [];
    if (!deps.model || !deps.checker) return written;
    if ((retryAfter.get(tester.id) ?? 0) > now.getTime()) return written;
    // Per-tester advisory lock: skip if a CLI (rebuild, backfill) holds the lock.
    const tryLock = deps.tryLock ?? (deps.pool ? ((id: string) => tryLockTester(deps.pool!, id)) : undefined);
    if (!tryLock) return await forTesterLocked(tester, now); // no pool → no locking (tests without injectable lock)
    const unlock = await tryLock(tester.id);
    if (!unlock) {
      deps.log.info({ contact: maskNumber(tester.phone), event: "memory.lock_skipped" }, "Skipping tester: advisory lock held by another process");
      return written;
    }
    try { return await forTesterLocked(tester, now); } finally { await unlock(); }
  }

  async function forTesterLocked(tester: Tester, now: Date): Promise<string[]> {
    const written: string[] = [];
    if (!deps.model || !deps.checker) return written;
    const ctx = { contact: maskNumber(tester.phone) };
    // #465 F27: load unfiled atoms from the previous night's run to include in tonight's pass
    const { loadUnfiledAtoms, clearUnfiledAtoms, storeUnfiledAtoms } = await import("./writer.js");
    const prevUnfiled = await loadUnfiledAtoms(deps.db, tester.id);
    if (prevUnfiled.length > 0) {
      deps.log.info({ ...ctx, unfiled: prevUnfiled.length }, "Loaded unfiled atoms from previous night; passing to writer");
    }
    let failed = false;
    for (const date of daysDue(tester, now)) {
      try {
        const complete = await writeDay(deps.db, deps.model, deps.checker, tester, date, now, deps.log, prevUnfiled);
        if (complete && prevUnfiled.length > 0) {
          // All atoms filed (including previous unfiled): clear them
          await clearUnfiledAtoms(deps.db, tester.id);
        }
        if (!complete) {
          await storeUnfiledAtoms(deps.db, tester.id, date, now);
          deps.log.warn({ contact: maskNumber(tester.phone), date }, "Memory pass had unfiled atoms; stored for next night");
        }
        await updateTester(deps.db, tester.id, { memoryThrough: date });
        tester.memoryThrough = date;
        written.push(date);
      } catch (err) {
        deps.log.error({ ...ctx, date, err: safeError(err) }, "Memory pass failed; will retry in an hour");
        retryAfter.set(tester.id, now.getTime() + RETRY_AFTER_MS);
        failed = true;
        break;
      }
    }
    // #284: an approved onboarding call is filed after the day's texts, one transcript piece at a time (resuming where
    // a failure stopped), then checked against its card. Before the planner, so it sees the filed memory.
    if (!failed) {
      try {
        await fileCallOnce(tester, now);
      } catch (err) {
        deps.log.error({ ...ctx, err: safeError(err) }, "Filing the onboarding call failed; will retry in an hour");
        retryAfter.set(tester.id, now.getTime() + RETRY_AFTER_MS);
        failed = true;
      }
    }
    // #444: on a night a day was filed, goals that ended get their closing review and new goal pages a placement
    // check, once each. After the day's texts, so tonight's filing is on the pages; before the notes and the planner.
    if (!failed && written.length) {
      try {
        await reviewGoals(deps.db, deps.model, deps.checker, tester, now);
      } catch (err) {
        deps.log.error({ ...ctx, err: safeError(err) }, "Goal review failed; it runs again tomorrow night");
      }
    }
    // #311: the person card and Current priorities, from what was just filed; the planner then reads them.
    if (!failed && deps.personNotes) {
      try {
        await deps.personNotes(tester, now);
      } catch (err) {
        deps.log.error({ ...ctx, err: safeError(err) }, "Person notes step failed");
      }
    }
    // #301: structured log for the memory pass.
    if (written.length || failed) {
      deps.log.info({ event: "memory.pass", contact: maskNumber(tester.phone), days_written: written.length, failed }, "memory.pass");
    }
    // #442: the planning pass (judge + design). Runs once per local day after 3 am.
    // The daily gate (nightlyAllowed) is in the callback — the keeper just calls it.
    if (deps.planningPass) {
      try {
        await deps.planningPass(tester, now);
      } catch (err) {
        deps.log.error({ ...ctx, err: safeError(err) }, "Planning pass failed");
      }
    }
    return written;
  }

  return {
    tick(now = clock()) {
      const next = chain.then(() => run(now));
      chain = next.catch(() => undefined);
      return next;
    },
    tickTester(tester, now) {
      return forTester(tester, now);
    },
    start(intervalMs = 60_000) {
      if (timer) return;
      if (!deps.model) {
        deps.log.warn("Coach memory is off: Claude isn't configured");
        return;
      }
      timer = setInterval(() => {
        void this.tick().catch((err: unknown) => deps.log.error({ err: safeError(err) }, "Memory tick failed"));
      }, intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await chain;
    },
  };
}
