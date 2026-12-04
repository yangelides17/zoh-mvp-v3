/**
 * #261 PR 2: the moments a text ZOH starts can serve, and the constants the coach, dispatcher
 * and day-keeper share. Moved from src/nudges/schedule.ts.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, ruleDefaults, type Plan, type Rule, type ScheduleEntry, type StepDay } from "../db/schema.js";
import { addDays, dayBounds, serviceDate, type QuietClock } from "../time.js";
import { isStepDay } from "../tracker/plan.js";

/** Map a rule's key to the StartMoment the coach uses for that moment's rules and state. */
const RULE_KEY_TO_MOMENT: Record<string, StartMoment> = {
  kickoff: "kickoff",
  checkin: "checkin",
  followup: "followup",
  rest_day: "rest_day",
  week_lookback: "lookback",
  onboarding_followup: "stall",
  setup_reminder: "kickoff",
};

/** The StartMoment a rule serves: its default's key (stored as the default's title), else its own title. */
export async function ruleMoment(db: Db, rule: Pick<Rule, "defaultId" | "title">): Promise<StartMoment> {
  if (rule.defaultId) {
    const [def] = await db.select({ title: ruleDefaults.title }).from(ruleDefaults).where(eq(ruleDefaults.id, rule.defaultId)).limit(1);
    if (def) {
      const key = def.title.toLowerCase().replace(/[^a-z_]/g, "");
      if (key in RULE_KEY_TO_MOMENT) return RULE_KEY_TO_MOMENT[key]!;
    }
  }
  const title = rule.title.toLowerCase().replace(/[^a-z_]/g, "");
  return RULE_KEY_TO_MOMENT[title] ?? "team";
}

/** Look up which StartMoment an entry maps to, via its ruleId → rule → default key ("team" without a rule). */
export async function momentFor(db: Db, entry: Pick<ScheduleEntry, "ruleId">): Promise<StartMoment> {
  if (!entry.ruleId) return "team";
  const [rule] = await db.select({ defaultId: rules.defaultId, title: rules.title }).from(rules).where(eq(rules.id, entry.ruleId)).limit(1);
  return rule ? ruleMoment(db, rule) : "team";
}

/** What the coach is asked to write; the NUDGES block in the prompt defines each one. */
export const START_MOMENTS = [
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
export type StartMoment = (typeof START_MOMENTS)[number];

/** The founders' exact texts never go past this many unanswered texts from ZOH (spec #10, rule 1). */
export const MAX_UNANSWERED = 3;

/** After this many misses in a row, one text a day at their usual time (voice page, "When they start to slip"). */

/** The look-back's nudge slot (and moment): one row per Sunday, the 6 pm text or one recorded in conversation. */
export const LOOKBACK_KIND = "lookback";
/** Closed step days since they started before the first look-back. */
export const LOOKBACK_MIN_STEP_DAYS = 3;

/** What a reply carries besides the step (1c: "riding in a reply"). */
export type ReplyCarry = { suggestionId: string } | { checkinGoal: string } | { requestId: string };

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
