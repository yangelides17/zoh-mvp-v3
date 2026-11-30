/**
 * #261/#268: guards against runaway planner runs.
 * - Per-tester lock: two runs never overlap.
 * - Daily nightly limit: at most one nightly-triggered run per tester per local day.
 *   "Today" starts at the tester's local MEMORY_RUN_AT (3:00 am), not midnight.
 * - Alert when a tester exceeds 3 runs in a day.
 */

import { and, count, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, plannerBriefs, type PlannerTrigger, type Tester } from "../db/schema.js";
import { localClock, serviceDate, zonedTime } from "../time.js";
import { MEMORY_RUN_AT } from "../memory/keeper.js";
import { raiseAlert } from "../console/alerts.js";
import type { Logger } from "../pipeline/inbound.js";
import { localDate } from "../coach/state.js";

const MAX_RUNS_PER_DAY = 3;
/** Testers who haven't texted in this many days are skipped by the planner. */
const INACTIVE_DAYS = 14;

/** In-memory lock: testerId → true while a run is in progress. */
const running = new Set<string>();

/**
 * The UTC instant of "today's 3 am" in the tester's zone.
 * If it's before 3 am local, "today's 3 am" is the previous calendar day's 3 am.
 * This is the boundary: a nightly run counts for the local day whose 3 am it came after.
 */
export function todayNightlyBoundary(now: Date, timeZone: string): Date {
  const local = localClock(now, timeZone);
  const date = localDate(now, timeZone);
  // If before 3am local, the boundary is yesterday's 3am
  if (local < MEMORY_RUN_AT) {
    const yesterday = localDate(new Date(now.getTime() - 24 * 60 * 60_000), timeZone);
    return zonedTime(yesterday, MEMORY_RUN_AT, timeZone);
  }
  return zonedTime(date, MEMORY_RUN_AT, timeZone);
}

/**
 * Check if a nightly run already happened since today's 3 am local for this tester.
 * Only "nightly" triggers count — console, rebuild, and replan runs never block it.
 */
export async function nightlyAlreadyRanToday(db: Db, testerId: string, now: Date, timeZone: string): Promise<boolean> {
  const boundary = todayNightlyBoundary(now, timeZone);
  const [row] = await db
    .select({ n: count() })
    .from(plannerBriefs)
    .where(and(eq(plannerBriefs.testerId, testerId), eq(plannerBriefs.trigger, "nightly"), gte(plannerBriefs.createdAt, boundary)));
  return (row?.n ?? 0) > 0;
}

/** Count all planner runs for a tester since today's 3 am, alert if over the limit. */
export async function checkRunCount(db: Db, testerId: string, now: Date, timeZone: string, log: Logger): Promise<void> {
  const boundary = todayNightlyBoundary(now, timeZone);
  const date = serviceDate(now, { timeZone, quietHoursStart: "22:00", quietHoursEnd: "09:00" });
  const [row] = await db
    .select({ n: count() })
    .from(plannerBriefs)
    .where(and(eq(plannerBriefs.testerId, testerId), gte(plannerBriefs.createdAt, boundary)));
  const n = row?.n ?? 0;
  if (n > MAX_RUNS_PER_DAY) {
    log.warn({ testerId, runsToday: n }, `Planner ran ${n} times today (limit ${MAX_RUNS_PER_DAY})`);
    await raiseAlert(db, { testerId, topic: "planner_runaway", key: `planner_runaway:${testerId}:${date}`, body: `Planner ran ${n} times today (limit ${MAX_RUNS_PER_DAY})`, at: now });
  }
}

/** Acquire the per-tester lock. Returns false if already running. */
export function acquireLock(testerId: string): boolean {
  if (running.has(testerId)) return false;
  running.add(testerId);
  return true;
}

/** Release the per-tester lock. */
export function releaseLock(testerId: string): void {
  running.delete(testerId);
}

/**
 * A tester is "active" for the planner if they're not stopped and have texted
 * within the last 14 days. Stopped testers and long-silent testers are skipped.
 */
export async function isTesterActiveForPlanner(db: Db, tester: Tester, now: Date): Promise<boolean> {
  if (tester.stoppedAt) return false;
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60_000);
  const [row] = await db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, cutoff)))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row !== undefined;
}

/** Is it past the tester's local 3 am right now? */
export function isPastMemoryRunAt(now: Date, timeZone: string): boolean {
  return localClock(now, timeZone) >= MEMORY_RUN_AT;
}

export { MAX_RUNS_PER_DAY, INACTIVE_DAYS };
