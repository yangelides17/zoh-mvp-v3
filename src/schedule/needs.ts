/**
 * #261 → #445: pure function that turns a tester's rules + their step schedule into needs.
 * Windows resolve against rhythm_needs.expected_work_times (not the old plan).
 *
 * Rules carry `windowType` (clock / relative_rhythm / relative_milestone) and
 * `daySemantics` (rhythm_applies / rhythm_doesnt / weekdays).  For backward compat
 * the old `days` values (step_days / rest_days / every_day / weekday[]) still work
 * when `daySemantics` is null.
 */

import { and, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { Rule } from "../db/schema.js";
import { memoryEntries, memoryEntryAccountability, rhythmNeeds } from "../db/schema.js";
import { addDays, dayBounds, weekdayOf, zonedTime, type QuietClock } from "../time.js";

const MINUTE = 60_000;
const CLOCK = /^\d{2}:\d{2}$/;
const WINDOW_KEYWORD = /^(wake|day_end|wake_plus_180|step|step_plus_done|step_minus_\d{1,3}|step_plus_done_plus_\d{1,3})$/;
const STEP_KEYWORD = /^(step|step_plus_done|step_minus_\d{1,3}|step_plus_done_plus_\d{1,3})$/;

/** #366: a window a rule can be saved with: each end a clock time or a known keyword, and two clock times in order. */
export function validWindow(w: { from: string; to: string }): boolean {
  const ok = (t: string) => CLOCK.test(t) || WINDOW_KEYWORD.test(t);
  if (!ok(w.from) || !ok(w.to)) return false;
  return !(CLOCK.test(w.from) && CLOCK.test(w.to)) || w.from < w.to;
}

// ---- Step schedule: what the old plan provided, now from rhythm_needs ----

/** One expected work time on a date, with its duration for step_plus_done calculations. */
export interface StepTime {
  time: string;
  minutes: number;
}

/**
 * Which dates have steps, and when. Keys are "YYYY-MM-DD".
 * A date with a key = rhythm applies (step day); its list is empty when the day's step has no expected time
 * ("read 10 pages a day"). A date with no key = rhythm doesn't apply (rest day).
 *
 * #465 F16 (DEC-35): `weeklyPeriodDates` lists all dates inside a weekly step's period.
 * A day inside a weekly period is its own kind: no rest-day text and no required kickoff.
 */
export interface StepScheduleResult {
  steps: Record<string, StepTime[]>;
  weeklyPeriodDates: Set<string>;
}
export type StepSchedule = Record<string, StepTime[]>;

/** Load step schedule from rhythm_needs for a set of dates. */
export async function loadStepSchedule(db: Db, testerId: string, dates: string[]): Promise<StepSchedule> {
  if (dates.length === 0) return {};
  const sorted = [...dates].sort();
  const earliest = sorted[0]!;
  const latest = sorted[sorted.length - 1]!;

  // Day-period needs: periodDate is the date itself.
  // Week-period needs: periodDate is the week's Monday; the step covers all 7 days.
  // #465 N16: join to memoryEntries so dropped steps don't count as step days.
  // #465 N20: also load the step's plannedDay from its accountability detail.
  const rows = await db.select({
    periodDate: rhythmNeeds.periodDate,
    period: rhythmNeeds.period,
    expectedWorkTimes: rhythmNeeds.expectedWorkTimes,
    plannedDay: memoryEntryAccountability.plannedDay,
  }).from(rhythmNeeds)
    .innerJoin(memoryEntries, eq(rhythmNeeds.stepId, memoryEntries.id))
    .leftJoin(memoryEntryAccountability, eq(rhythmNeeds.stepId, memoryEntryAccountability.entryId))
    .where(and(
    eq(rhythmNeeds.testerId, testerId),
    isNull(rhythmNeeds.declinedReason),
    ne(memoryEntries.status, "dropped"),
    // Day needs whose date is in range, OR week needs whose 7-day span overlaps.
    // #465: the whole OR is wrapped in parens so it doesn't escape the AND.
    sql`((${rhythmNeeds.period} = 'day' AND ${rhythmNeeds.periodDate} IN (${sql.join(dates.map((d) => sql`${d}`), sql`, `)}))
     OR (${rhythmNeeds.period} = 'week' AND ${rhythmNeeds.periodDate} <= ${latest} AND ${rhythmNeeds.periodDate}::date + 6 >= ${earliest}::date))`,
  ));

  const schedule: StepSchedule = {};
  const weeklyPeriodDates = new Set<string>();
  const dailyStepDates = new Set<string>();
  const dateSet = new Set(dates);

  for (const row of rows) {
    const times = row.expectedWorkTimes ?? [];
    if (row.period === "week") {
      // #465 F16 (DEC-35): mark all 7 days of the week as "inside a weekly period".
      for (let i = 0; i < 7; i++) {
        const d = addDays(row.periodDate, i);
        if (dateSet.has(d)) weeklyPeriodDates.add(d);
      }
      // #465 N20: when a weekly step has a plannedDay, only that day is a step day.
      // Without one, it falls back to making every day of the week a step day.
      if (row.plannedDay && dateSet.has(row.plannedDay)) {
        const existing = schedule[row.plannedDay] ?? [];
        for (const t of times) {
          if (!existing.some((e) => e.time === t)) existing.push({ time: t, minutes: 60 });
        }
        schedule[row.plannedDay] = existing;
      } else if (!row.plannedDay) {
        for (let i = 0; i < 7; i++) {
          const d = addDays(row.periodDate, i);
          if (!dateSet.has(d)) continue;
          const existing = schedule[d] ?? [];
          for (const t of times) {
            if (!existing.some((e) => e.time === t)) existing.push({ time: t, minutes: 60 });
          }
          schedule[d] = existing;
        }
      }
    } else {
      // A day step with no expected time still makes its day a step day.
      dailyStepDates.add(row.periodDate);
      const existing = schedule[row.periodDate] ?? [];
      for (const t of times) {
        if (!existing.some((e) => e.time === t)) existing.push({ time: t, minutes: 60 });
      }
      schedule[row.periodDate] = existing;
    }
  }
  // Store period metadata on the schedule object for callers that need it (needsForDays).
  (schedule as StepSchedule & { _weeklyPeriodDates?: Set<string>; _dailyStepDates?: Set<string> })._weeklyPeriodDates = weeklyPeriodDates;
  (schedule as StepSchedule & { _dailyStepDates?: Set<string> })._dailyStepDates = dailyStepDates;
  return schedule;
}

/** Whether a date has at least one step, timed or not. */
function hasStep(steps: StepSchedule, date: string): boolean {
  return steps[date] !== undefined;
}

/** Earliest step time on a date, or undefined. */
function earliestStep(steps: StepSchedule, date: string): StepTime | undefined {
  const list = steps[date];
  if (!list || list.length === 0) return undefined;
  return list.reduce((a, b) => (a.time < b.time ? a : b));
}

// ---- Needs ----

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
  /** #445: the step's expected time this need is anchored to, when its window is relative to a step. */
  aroundStep?: string;
}

type RulePick = Pick<Rule, "id" | "title" | "days" | "window" | "required" | "phase" | "active" | "windowType" | "daySemantics">;

/**
 * Produce needs for `dates` from the tester's active rules and step schedule.
 *
 * Rules with step-relative windows expand per step on multi-step days:
 * - If `from` is step-relative → one need per step (checkin, followup).
 * - If only `to` is step-relative → one need using the earliest step (kickoff).
 * - No step keywords → one need (clock times or wake/day_end).
 *
 * A step with no expected_work_times → step keywords fall back to day_end: the kickoff's window runs to the end of
 * the day; a check-in or follow-up, with no time to sit around, has no window and isn't called for.
 */
export function needsForDays(
  rules: RulePick[],
  steps: StepSchedule,
  tester: QuietClock & { phase: string },
  dates: string[],
): Need[] {
  const out: Need[] = [];
  // #465 F16 (DEC-35): days inside a weekly period get no rest-day text and no required kickoff,
  // BUT only when the day has no daily step. A day with a daily step keeps normal rules.
  const weeklyPeriod = (steps as StepSchedule & { _weeklyPeriodDates?: Set<string> })._weeklyPeriodDates ?? new Set<string>();
  const dailyDates = (steps as StepSchedule & { _dailyStepDates?: Set<string> })._dailyStepDates ?? new Set<string>();
  const weeklyOnly = (d: string) => weeklyPeriod.has(d) && !dailyDates.has(d);
  for (const rule of rules) {
    if (!rule.active) continue;
    if (rule.phase === "onboarding" && tester.phase !== "onboarding") continue;
    if (rule.phase === "active" && tester.phase !== "active") continue;
    for (const date of dates) {
      // #465 F16 (DEC-35): inside a weekly period, suppress rest-day texts entirely,
      // and make the kickoff optional. A day inside the period but without a step is not
      // a rest day — it's a between-step day that gets no special text.
      if (weeklyOnly(date)) {
        const isRestRule = (rule.daySemantics === "rhythm_doesnt") ||
          (rule.daySemantics == null && rule.days === "rest_days");
        if (isRestRule) continue; // no rest-day text inside a weekly period
      }
      if (!ruleMatchesDay(rule, steps, date)) continue;
      const effectiveRequired = weeklyPeriod.has(date) ? false : rule.required;
      const win = rule.window as { from: string; to: string };
      const fromIsStep = STEP_KEYWORD.test(win.from);
      const toIsStep = STEP_KEYWORD.test(win.to);

      if (fromIsStep) {
        const daySteps = steps[date] ?? [];
        if (daySteps.length === 0) {
          pushNeed(out, rule, date, undefined, tester, effectiveRequired);
        } else {
          for (const st of daySteps) pushNeed(out, rule, date, st, tester, effectiveRequired);
        }
      } else if (toIsStep) {
        pushNeed(out, rule, date, earliestStep(steps, date), tester, effectiveRequired);
      } else {
        pushNeed(out, rule, date, undefined, tester, effectiveRequired);
      }
    }
  }
  return out;
}

/** Resolve and push one need (or a windowEmpty need). */
function pushNeed(
  out: Need[],
  rule: RulePick,
  date: string,
  step: StepTime | undefined,
  tester: QuietClock,
  requiredOverride?: boolean,
): void {
  const required = requiredOverride ?? rule.required;
  const w = resolveWindow(rule.window as { from: string; to: string }, date, step, tester);
  if (!w) {
    const raw = resolveWindowRaw(rule.window as { from: string; to: string }, date, step, tester);
    if (raw) {
      out.push({
        ruleId: rule.id,
        ruleTitle: rule.title,
        date,
        required,
        windowFrom: raw.from,
        windowTo: raw.to,
        windowEmpty: "window empty: quiet hours",
        ...(step ? { aroundStep: step.time } : {}),
      });
    }
    return;
  }
  out.push({
    ruleId: rule.id,
    ruleTitle: rule.title,
    date,
    required,
    windowFrom: w.from,
    windowTo: w.to,
    ...(step ? { aroundStep: step.time } : {}),
  });
}

/**
 * Does this rule apply on this date?
 *
 * When `daySemantics` is set, it determines the check:
 * - rhythm_applies: at least one step on that date.
 * - rhythm_doesnt: no step on that date.
 * - weekdays: `days` is a weekday array.
 *
 * When null, falls back to the old `days` field (step_days / rest_days / every_day / weekday[]).
 */
export function ruleMatchesDay(
  rule: Pick<Rule, "days" | "daySemantics">,
  steps: StepSchedule,
  date: string,
): boolean {
  const semantics = rule.daySemantics;
  if (semantics === "rhythm_applies") return hasStep(steps, date);
  if (semantics === "rhythm_doesnt") return !hasStep(steps, date);
  if (semantics === "weekdays") {
    const days = rule.days as string[];
    return Array.isArray(days) && days.includes(weekdayOf(date));
  }
  // Null daySemantics: fall back to old-style `days`.
  const days = rule.days as string | string[];
  if (days === "every_day") return true;
  if (days === "step_days") return hasStep(steps, date);
  if (days === "rest_days") return !hasStep(steps, date);
  if (Array.isArray(days)) return days.includes(weekdayOf(date));
  return false;
}

// ---- Window resolution ----

/** The step time instant on a local day; a time after midnight belongs to that night. */
function stepInstant(date: string, time: string, t: QuietClock): number {
  const day = dayBounds(date, t);
  const same = zonedTime(date, time, t.timeZone).getTime();
  if (same >= day.start) return same;
  const next = zonedTime(addDays(date, 1), time, t.timeZone).getTime();
  return next < day.end ? next : same;
}

/** Resolve window keywords to epoch milliseconds (unclamped, for empty-window detection). */
function resolveWindowRaw(
  window: { from: string; to: string },
  date: string,
  step: StepTime | undefined,
  tester: QuietClock,
): { from: number; to: number } | null {
  const day = dayBounds(date, tester);
  const from = resolveTime(window.from, date, day, step, tester);
  const to = resolveTime(window.to, date, day, step, tester);
  if (from === null || to === null) return null;
  if (from >= to) return null;
  return { from, to };
}

/** Resolve window keywords to epoch milliseconds, clamped to waking hours. */
function resolveWindow(
  window: { from: string; to: string },
  date: string,
  step: StepTime | undefined,
  tester: QuietClock,
): { from: number; to: number } | null {
  const day = dayBounds(date, tester);
  const from = resolveTime(window.from, date, day, step, tester);
  const to = resolveTime(window.to, date, day, step, tester);
  if (from === null || to === null) return null;
  // Clamp to the day's waking window.
  const clampedFrom = Math.max(from, day.start);
  const clampedTo = Math.min(to, day.end);
  if (clampedFrom >= clampedTo) return null;
  return { from: clampedFrom, to: clampedTo };
}

/**
 * Resolve a single keyword or clock time to epoch ms.
 *
 * Clock keywords (wake, day_end, wake_plus_180) resolve from the tester's quiet hours.
 * Step keywords (step, step_minus_N, step_plus_done, step_plus_done_plus_N) resolve from
 * the step time. When no step time is available (a step with no expected time), step keywords fall back to day_end.
 */
function resolveTime(
  keyword: string,
  date: string,
  day: { start: number; end: number },
  step: StepTime | undefined,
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
      if (!step) return day.end;
      return stepInstant(date, step.time, tester);
    case "step_plus_done":
      if (!step) return day.end;
      return stepInstant(date, step.time, tester) + step.minutes * MINUTE;
    default: {
      // #366: any number of minutes before the step or after it ends.
      const before = /^step_minus_(\d+)$/.exec(keyword);
      if (before) {
        if (!step) return day.end;
        return stepInstant(date, step.time, tester) - Number(before[1]) * MINUTE;
      }
      const after = /^step_plus_done_plus_(\d+)$/.exec(keyword);
      if (after) {
        if (!step) return day.end;
        return stepInstant(date, step.time, tester) + (step.minutes + Number(after[1])) * MINUTE;
      }
      // Try as a local time "HH:MM"
      if (CLOCK.test(keyword)) return zonedTime(date, keyword, tester.timeZone).getTime();
      return null;
    }
  }
}
