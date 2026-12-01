/**
 * #261 PR 2: slimmed to types, constants and daysToClose still used by the coach
 * and day-keeper. The nudge loop (dueNudge, NudgeInput, etc.) is replaced by the
 * dispatcher in src/schedule/dispatcher.ts.
 */

import type { Plan, StepDay } from "../db/schema.js";
import { addDays, dayBounds, serviceDate, type QuietClock } from "../time.js";
import { isStepDay } from "../tracker/plan.js";

const MINUTE = 60_000;

/** The founders' exact texts never go past this many unanswered texts from ZOH (spec #10, rule 1). */
export const MAX_UNANSWERED = 3;

/** The look-back's nudge slot (and moment): one row per Sunday, the 6 pm text or one recorded in conversation. */
export const LOOKBACK_KIND = "lookback";
/** Closed step days since they started before the first look-back. */
export const LOOKBACK_MIN_STEP_DAYS = 3;

/** What the coach is asked to write; the NUDGES block in the prompt defines each one. */
export const NUDGE_MOMENTS = [
  "kickoff",
  "kickoff_checkin",
  "rest_day",
  "checkin",
  "followup",
  "stall",
  "after_miss",
  "one_a_day",
  "day_three",
  /** The Sunday recap, as its own text when they weren't talking (#78). */
  "lookback",
  /** A manual nudge: a text the founders asked ZOH to send on its own (spec #10). */
  "team",
  /** #282: ZOH joins the onboarding call with the first step (the voice page's "During the call" defines it). */
  "call_first_step",
] as const;
export type NudgeMoment = (typeof NUDGE_MOMENTS)[number];
export const FIRST_STEP_MOMENT = "call_first_step" satisfies NudgeMoment;

/** What a kickoff carries besides the step, in place of its question (spec #9, rules 2 and 7; spec #10, 4). */
export type NudgeCarry = { suggestionId: string } | { checkinGoal: string } | { requestId: string };

/** After this many misses in a row, one text a day at their usual time (voice page, "When they start to slip"). */
export const ONE_A_DAY_AFTER_MISSES = 2;

/** #110: Monday's morning texts, which give a recap owed from a silent Sunday (not the slip ladder's, nor later ones). */
export const OWED_RECAP_MOMENTS: readonly NudgeMoment[] = ["kickoff", "kickoff_checkin", "after_miss", "rest_day"];

/**
 * Step days that have ended (quiet hours started) with nothing marked done: they become misses.
 * Looks at yesterday and today, so a restart over midnight still closes yesterday.
 */
export function daysToClose(input: {
  now: Date;
  tester: QuietClock;
  plan: Pick<Plan, "days" | "startDate" | "lockedAt">;
  /** Rows for those days, by date. */
  rows: Record<string, Pick<StepDay, "status" | "movedTime"> | undefined>;
}): string[] {
  const { now, tester, plan } = input;
  const today = serviceDate(now, tester);
  const out: string[] = [];
  for (const date of [addDays(today, -1), today]) {
    if (!isStepDay(plan, date, input.rows[date]) || input.rows[date]?.status) continue;
    const end = dayBounds(date, tester).end;
    if (now.getTime() < end) continue;
    // Locked after that day had already ended: it was never theirs to miss.
    if (plan.lockedAt && plan.lockedAt.getTime() >= end) continue;
    out.push(date);
  }
  return out;
}
