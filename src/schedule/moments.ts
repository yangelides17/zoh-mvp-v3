/**
 * #261 PR 2: the moments a text ZOH starts can serve, and the constants the coach, dispatcher
 * and day-keeper share. Moved from src/nudges/schedule.ts.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, ruleDefaults, scheduleEvents, type Plan, type Rule, type ScheduleEntry, type StepDay } from "../db/schema.js";
import { addDays, dayBounds, serviceDate, weekdayOf, type QuietClock } from "../time.js";

/** Map a rule's key to the StartMoment the coach uses for that moment's rules and state. */
const RULE_KEY_TO_MOMENT: Record<string, StartMoment> = {
  kickoff: "kickoff",
  checkin: "checkin",
  followup: "followup",
  rest_day: "rest_day",
  week_lookback: "lookback",
  onboarding_followup: "stall",
};

/**
 * The StartMoment a rule serves: its default's key (stored as the default's title), else its own title; a custom rule
 * is the tester's own reminder when ZOH made it at their ask, a founder's text when the team did, otherwise a
 * planned text (#314: never "team" by default, which told ZOH a tester's reminder came from the founders).
 */
export async function ruleMoment(db: Db, rule: Pick<Rule, "id" | "defaultId" | "title">): Promise<StartMoment> {
  if (rule.defaultId) {
    const [def] = await db.select({ title: ruleDefaults.title }).from(ruleDefaults).where(eq(ruleDefaults.id, rule.defaultId)).limit(1);
    if (def) {
      const key = def.title.toLowerCase().replace(/[^a-z_]/g, "");
      if (key in RULE_KEY_TO_MOMENT) return RULE_KEY_TO_MOMENT[key]!;
    }
  }
  const title = rule.title.toLowerCase().replace(/[^a-z_]/g, "");
  if (title in RULE_KEY_TO_MOMENT) return RULE_KEY_TO_MOMENT[title]!;
  const [made] = await db.select({ by: scheduleEvents.by }).from(scheduleEvents)
    .where(and(eq(scheduleEvents.ruleId, rule.id), eq(scheduleEvents.kind, "created"))).limit(1);
  return byWhom(made?.by);
}

/** Look up which StartMoment an entry maps to: its rule's, else who made the entry. */
export async function momentFor(db: Db, entry: Pick<ScheduleEntry, "ruleId" | "createdBy">): Promise<StartMoment> {
  if (entry.ruleId) {
    const [rule] = await db.select({ id: rules.id, defaultId: rules.defaultId, title: rules.title }).from(rules).where(eq(rules.id, entry.ruleId)).limit(1);
    if (rule) return ruleMoment(db, rule);
  }
  return byWhom(entry.createdBy);
}

/** ZOH makes texts and rules only when they ask (manage_schedule); the founders make their own; the rest is planned. */
function byWhom(by: string | undefined): StartMoment {
  return by === "founder" ? "team" : by === "coach" ? "reminder" : "planned";
}

/** What the coach is asked to write; each has its own goal on the voice page (#314 PR 3, START_PART in prompt.ts). */
export const START_MOMENTS = [
  "kickoff",
  "rest_day",
  "checkin",
  "followup",
  "stall",
  /** The Sunday recap, as its own text when they weren't talking (#78). */
  "lookback",
  /** A manual nudge: a text the founders asked ZOH to send on its own (spec #10). */
  "team",
  /** #314: a reminder the tester asked for (one-off, or a rule ZOH made at their ask). */
  "reminder",
  /** #314: a text the planner added on its own, or from a custom rule it made. */
  "planned",
  /** #445: after the onboarding call: ZOH texts the summary and asks for their yes to start. */
  "after_call",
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
export type ReplyCarry = { suggestionId: string } | { requestId: string };

/**
 * Step days that have ended (quiet hours started) with nothing marked done: they become misses.
 * Looks at yesterday and today, so a restart over midnight still closes yesterday.
 *
 * #445: inlined isStepDay (was in tracker/plan.ts, deleted with the old system).
 * Dead code after the day-keeper removal; kept only until step 4 deletes the day-keeper.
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
    if (!isOldStepDay(plan, date, input.rows[date]) || input.rows[date]?.status) continue;
    const end = dayBounds(date, tester).end;
    if (now.getTime() < end) continue;
    // Locked after that day had already ended: it was never theirs to miss.
    if (plan.lockedAt && plan.lockedAt.getTime() >= end) continue;
    out.push(date);
  }
  return out;
}

/** Inlined from tracker/plan.ts; dead code once the day-keeper is removed. */
function isOldStepDay(
  plan: Pick<Plan, "days" | "startDate">,
  date: string,
  row?: Pick<StepDay, "movedTime"> | undefined,
): boolean {
  if (plan.startDate === null || plan.startDate > date) return false;
  return plan.days.includes(weekdayOf(date)) || (date === plan.startDate && Boolean(row?.movedTime));
}
