import type { Plan, StepDay } from "../db/schema.js";
import { addDays, weekdayOf } from "../time.js";

/**
 * Plan-aware time calculations. Moved from `src/nudges/schedule.ts` (#260).
 */

/** The check-in goes this long before step time. */

const HOUR = 60 * 60_000;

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
