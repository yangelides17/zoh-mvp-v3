/**
 * #261 hotfix: guards against runaway planner runs.
 * - Per-tester lock: two runs never overlap.
 * - Daily nightly limit: at most one nightly-triggered run per tester per local date.
 * - Alert when a tester exceeds 3 runs in a day.
 */

import { and, count, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { plannerBriefs, type PlannerTrigger } from "../db/schema.js";
import { serviceDate } from "../time.js";
import { raiseAlert } from "../console/alerts.js";
import type { Logger } from "../pipeline/inbound.js";

const MAX_RUNS_PER_DAY = 3;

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

export { MAX_RUNS_PER_DAY };
