/**
 * #261: pure function that turns a tester's rules + their plan into needs for the coming days.
 * Windows are relative to the plan (wake time = quiet hours end, step time from the plan).
 */

import type { Plan, Rule } from "../db/schema.js";
import { dayBounds, weekdayOf, zonedTime, type QuietClock } from "../time.js";
import { isStepDay, stepInstant } from "../tracker/plan.js";

const MINUTE = 60_000;
const CLOCK = /^\d{2}:\d{2}$/;
const WINDOW_KEYWORD = /^(wake|day_end|wake_plus_180|step|step_plus_done|step_minus_\d{1,3}|step_plus_done_plus_\d{1,3})$/;

/** #366: a window a rule can be saved with: each end a clock time or a known keyword, and two clock times in order. */
export function validWindow(w: { from: string; to: string }): boolean {
  const ok = (t: string) => CLOCK.test(t) || WINDOW_KEYWORD.test(t);
  if (!ok(w.from) || !ok(w.to)) return false;
  return !(CLOCK.test(w.from) && CLOCK.test(w.to)) || w.from < w.to;
}

export interface Need {
  ruleId: string;
  ruleTitle: string;
  date: string;
  required: boolean;
  /** Resolved window in epoch ms. */
  windowFrom: number;
  windowTo: number;
  /** #261 follow-up #12: the window was fully inside quiet hours. */
  windowEmpty?: string;
}

/**
 * Produce needs for `dates` from the tester's active rules and plan.
 * Each rule whose `days` matches a date produces one need with a resolved window.
 * #261 follow-up #12: when a rule's window is entirely inside quiet hours, the need
 * is still produced (with `windowEmpty: "quiet hours"`) so the console shows it.
 */
export function needsForDays(
  rules: Pick<Rule, "id" | "title" | "days" | "window" | "required" | "phase" | "active">[],
  plan: Pick<Plan, "stepTime" | "days" | "startDate" | "minutes"> | undefined,
  tester: QuietClock & { phase: string },
  dates: string[],
): Need[] {
  const out: Need[] = [];
  for (const rule of rules) {
    if (!rule.active) continue;
    if (rule.phase === "onboarding" && tester.phase !== "onboarding") continue;
    if (rule.phase === "active" && tester.phase !== "active") continue;
    for (const date of dates) {
      if (!ruleMatchesDay(rule, plan, date, tester)) continue;
      const w = resolveWindow(rule.window as { from: string; to: string }, date, plan, tester);
      if (!w) {
        // #261 follow-up #12: window fully inside quiet hours → visible empty need
        const raw = resolveWindowRaw(rule.window as { from: string; to: string }, date, plan, tester);
        if (raw) {
          out.push({
            ruleId: rule.id,
            ruleTitle: rule.title,
            date,
            required: rule.required,
            windowFrom: raw.from,
            windowTo: raw.to,
            windowEmpty: "window empty: quiet hours",
          });
        }
        continue;
      }
      out.push({
        ruleId: rule.id,
        ruleTitle: rule.title,
        date,
        required: rule.required,
        windowFrom: w.from,
        windowTo: w.to,
      });
    }
  }
  return out;
}

/** Does this rule apply on this date? */
export function ruleMatchesDay(
  rule: Pick<Rule, "days">,
  plan: Pick<Plan, "days" | "startDate"> | undefined,
  date: string,
  tester: QuietClock,
): boolean {
  const days = rule.days as string | string[];
  if (days === "every_day") return true;
  if (days === "step_days") return plan ? isStepDay(plan, date) : false;
  if (days === "rest_days") return plan ? !isStepDay(plan, date) : false;
  if (Array.isArray(days)) {
    return days.includes(weekdayOf(date));
  }
  return false;
}

/** Resolve window keywords to epoch milliseconds (unclamped, for empty-window detection). */
function resolveWindowRaw(
  window: { from: string; to: string },
  date: string,
  plan: Pick<Plan, "stepTime" | "minutes"> | undefined,
  tester: QuietClock,
): { from: number; to: number } | null {
  const day = dayBounds(date, tester);
  const from = resolveTime(window.from, date, day, plan, tester);
  const to = resolveTime(window.to, date, day, plan, tester);
  if (from === null || to === null) return null;
  if (from >= to) return null;
  return { from, to };
}

/** Resolve window keywords to epoch milliseconds, clamped to waking hours. */
function resolveWindow(
  window: { from: string; to: string },
  date: string,
  plan: Pick<Plan, "stepTime" | "minutes"> | undefined,
  tester: QuietClock,
): { from: number; to: number } | null {
  const day = dayBounds(date, tester);
  const from = resolveTime(window.from, date, day, plan, tester);
  const to = resolveTime(window.to, date, day, plan, tester);
  if (from === null || to === null) return null;
  // Clamp to the day's waking window.
  const clampedFrom = Math.max(from, day.start);
  const clampedTo = Math.min(to, day.end);
  if (clampedFrom >= clampedTo) return null;
  return { from: clampedFrom, to: clampedTo };
}

function resolveTime(
  keyword: string,
  date: string,
  day: { start: number; end: number },
  plan: Pick<Plan, "stepTime" | "minutes"> | undefined,
  tester: QuietClock,
): number | null {
  switch (keyword) {
    case "wake":
      return day.start;
    case "day_end":
      return day.end;
    case "wake_plus_180":
      return day.start + 180 * MINUTE;
    case "step":
      return plan ? stepInstant(date, plan.stepTime, tester) : null;
    case "step_plus_done":
      if (!plan) return null;
      return stepInstant(date, plan.stepTime, tester) + (plan.minutes ?? 60) * MINUTE;
    default: {
      // #366: any number of minutes before the step or after it ends, so a text they retime follows a step that moves.
      const before = /^step_minus_(\d+)$/.exec(keyword);
      if (before) return plan ? stepInstant(date, plan.stepTime, tester) - Number(before[1]) * MINUTE : null;
      const after = /^step_plus_done_plus_(\d+)$/.exec(keyword);
      if (after) return plan ? stepInstant(date, plan.stepTime, tester) + ((plan.minutes ?? 60) + Number(after[1])) * MINUTE : null;
      // Try as a local time "HH:MM"
      if (CLOCK.test(keyword)) return zonedTime(date, keyword, tester.timeZone).getTime();
      return null;
    }
  }
}
