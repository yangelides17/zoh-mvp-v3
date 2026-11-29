import type { Plan, StepDay } from "../db/schema.js";
import { addDays, dayBounds, weekdayOf, zonedTime, type QuietClock } from "../time.js";

/**
 * Plan-aware time calculations. Moved from `src/nudges/schedule.ts` (#260).
 */

/** The check-in goes this long before step time. */
export { CHECKIN_LEAD_MS } from "../time.js";
/** The kickoff can go out this long after quiet hours end (e.g. after a restart). */
export { KICKOFF_WINDOW_MS } from "../time.js";

const HOUR = 60 * 60_000;

/** #137: "on it" said this close to the step (or later) skips its check-in; said earlier, it's only a yes. */
export const ON_IT_WINDOW_MS = HOUR;

/**
 * Whether the plan has a step on this local date. Day 1 always does once it has a time set for it
 * ("do it tonight" on a day that isn't one of their usual days).
 */
export function isStepDay(
  plan: Pick<Plan, "days" | "startDate">,
  date: string,
  row?: Pick<StepDay, "movedTime"> | undefined,
): boolean {
  if (plan.startDate === null || plan.startDate > date) return false;
  return plan.days.includes(weekdayOf(date)) || (date === plan.startDate && Boolean(row?.movedTime));
}

/** The first step day after `date`, within a week (#77: a step agreed ahead skips any rest day between). */
export function nextStepDay(plan: Pick<Plan, "days" | "startDate">, date: string): string | undefined {
  for (let i = 1; i <= 7; i++) {
    const next = addDays(date, i);
    if (isStepDay(plan, next)) return next;
  }
  return undefined;
}

/** The step's instant on a local day; a time after midnight (a late bedtime) belongs to that night. */
export function stepInstant(date: string, time: string, t: QuietClock): number {
  const day = dayBounds(date, t);
  const same = zonedTime(date, time, t.timeZone).getTime();
  if (same >= day.start) return same;
  const next = zonedTime(addDays(date, 1), time, t.timeZone).getTime();
  return next < day.end ? next : same;
}

/** #137: whether "on it" said at `onItAt` skips the check-in for a step at `stepAt`: only within the hour before it, or later. */
export function onItCounts(onItAt: Date | null | undefined, stepAt: number): boolean {
  return onItAt != null && onItAt.getTime() >= stepAt - ON_IT_WINDOW_MS;
}
