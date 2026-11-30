/**
 * #261 hotfix: guards against runaway planner runs.
 * - Per-tester lock: two runs never overlap.
 * - Daily nightly limit: at most one nightly-triggered run per tester per local date.
 * - Alert when a tester exceeds 3 runs in a day.
 */

import { and, count, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, plannerBriefs, type PlannerTrigger, type Tester } from "../db/schema.js";
import { serviceDate } from "../time.js";
import { raiseAlert } from "../console/alerts.js";
import type { Logger } from "../pipeline/inbound.js";

const MAX_RUNS_PER_DAY = 3;
/** Testers who haven't texted in this many days are skipped by the planner. */
const INACTIVE_DAYS = 14;

/** In-memory lock: testerId → true while a run is in progress. */
const running = new Set<string>();

/** Check if a nightly run already happened today for this tester. */
export async function nightlyAlreadyRanToday(db: Db, testerId: string, now: Date, timeZone: string): Promise<boolean> {
  const date = serviceDate(now, { timeZone, quietHoursStart: "22:00", quietHoursEnd: "09:00" });
  // Start of local date in UTC (approximate: use midnight)
  const dayStart = new Date(`${date}T00:00:00Z`);
  const [row] = await db
    .select({ n: count() })
    .from(plannerBriefs)
    .where(and(eq(plannerBriefs.testerId, testerId), eq(plannerBriefs.trigger, "nightly"), gte(plannerBriefs.createdAt, dayStart)));
  return (row?.n ?? 0) > 0;
}

/** Count all planner runs for a tester today, alert if over the limit. */
export async function checkRunCount(db: Db, testerId: string, now: Date, timeZone: string, log: Logger): Promise<void> {
  const date = serviceDate(now, { timeZone, quietHoursStart: "22:00", quietHoursEnd: "09:00" });
  const dayStart = new Date(`${date}T00:00:00Z`);
  const [row] = await db
    .select({ n: count() })
    .from(plannerBriefs)
    .where(and(eq(plannerBriefs.testerId, testerId), gte(plannerBriefs.createdAt, dayStart)));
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

export { MAX_RUNS_PER_DAY, INACTIVE_DAYS };
