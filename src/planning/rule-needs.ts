/**
 * #445: the texts a person's rules call for (kickoff, check-in, follow-up, rest day, the Sunday recap, any rule they
 * asked for), resolved against the steps' expected work times, and whether each has been planned.
 *
 * The planning pass reads the open ones in its portrait and meets each with add_wakeup (rule_id + need_date); the
 * dispatcher checks the required ones. Met is derived, never stored: a text planned from that rule inside the need's
 * window. Milestone rules (relative_milestone) have their own check (./rules.ts).
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { scheduleEntries, scheduleNeeds, type Tester } from "../db/schema.js";
import { loadStepSchedule, needsForDays, type Need } from "../schedule/needs.js";
import { rulesWithKeys } from "../schedule/store.js";
import { localClock, weekdayOf } from "../time.js";
import { withDaySteps } from "../tracker/quiet.js";

export interface RuleNeed extends Need {
  guidance: string;
  /** open: nothing planned for it yet. met: a text from its rule sits in its window. declined: passed on, with a reason. */
  status: "open" | "met" | "declined";
  /** That day has no step yet, so a rule for days without one may stop applying once a step is designed. */
  untilAStep: boolean;
}

/** A cancelled text doesn't meet a need; one that went, is waiting, was held or that ZOH chose to skip does. */
const PLANNED = ["pending", "claimed", "sent", "skipped", "missed", "failed"] as const;

/** Every need their active rules produce for `dates`, with where each stands. */
export async function ruleNeeds(db: Db, tester: Tester, dates: string[], now: Date): Promise<RuleNeed[]> {
  const rules = (await rulesWithKeys(db, tester.id)).filter((r) => r.active && r.windowType !== "relative_milestone");
  if (rules.length === 0 || dates.length === 0) return [];
  const steps = await loadStepSchedule(db, tester.id, dates);
  const clock = await withDaySteps(db, tester, now);
  const needs = needsForDays(rules, steps, { ...clock, phase: tester.phase }, dates);
  if (needs.length === 0) return [];

  const ruleIds = [...new Set(needs.map((n) => n.ruleId))];
  const entries = await db
    .select({ id: scheduleEntries.id, ruleId: scheduleEntries.ruleId, dueAt: scheduleEntries.dueAt })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, tester.id), inArray(scheduleEntries.ruleId, ruleIds), inArray(scheduleEntries.status, [...PLANNED])));
  const marks = await db.select().from(scheduleNeeds).where(and(eq(scheduleNeeds.testerId, tester.id), inArray(scheduleNeeds.date, dates)));

  return needs.map((n) => {
    const rule = rules.find((r) => r.id === n.ruleId)!;
    const mark = marks.find((m) => m.ruleId === n.ruleId && m.date === n.date);
    const alone = needs.filter((o) => o.ruleId === n.ruleId && o.date === n.date).length === 1;
    const inWindow = entries.some((e) => e.ruleId === n.ruleId && e.dueAt.getTime() >= n.windowFrom && e.dueAt.getTime() <= n.windowTo);
    // A rule with one text that day is also met by what was recorded against it, whenever that was (the recap given
    // in conversation in the afternoon meets the 6 pm recap text).
    const met = inWindow || (alone && entries.some((e) => e.id === mark?.entryId));
    return {
      ...n,
      ruleTitle: rule.key ?? rule.title,
      guidance: rule.guidance,
      status: met ? "met" : mark?.declined ? "declined" : "open",
      untilAStep: rule.daySemantics === "rhythm_doesnt" || (rule.daySemantics === null && rule.days === "rest_days"),
    };
  });
}

/** "wake–17:00, before the 18:00 step": a need's window in their local time, and the step it sits around. */
function windowWords(n: RuleNeed, tz: string): string {
  if (n.windowEmpty) return `no time for it (${n.windowEmpty})`;
  const span = `${localClock(new Date(n.windowFrom), tz)}–${localClock(new Date(n.windowTo), tz)}`;
  return n.aroundStep ? `${span}, around the ${n.aroundStep} step` : span;
}

/** One line per need, as the planning pass reads it. */
export function ruleNeedLine(n: RuleNeed, tz: string): string {
  const day = `${weekdayOf(n.date)[0]!.toUpperCase()}${weekdayOf(n.date).slice(1, 3)} ${n.date}`;
  const must = n.required ? "required" : "optional";
  const ifRest = n.untilAStep ? "; only while that day has no step" : "";
  return `- ${n.ruleTitle} [rule_id ${n.ruleId}, need_date ${n.date}] ${day}, ${must}: due ${windowWords(n, tz)}${ifRest}. ${n.guidance}`;
}

/** The portrait's section: what their rules call for today and tomorrow that isn't planned yet. */
export function ruleNeedsSection(needs: RuleNeed[], tz: string): string[] {
  const open = needs.filter((n) => n.status === "open");
  if (open.length === 0) return [];
  return [
    "\n## Texts their rules call for (not planned yet)",
    "Each is a text they've left on, at the time they set. Meet each with one add_wakeup inside its window, carrying its rule_id and need_date (and step_id when it's around a step). An optional one you judge shouldn't go: decline_rule_need with why.",
    ...open.map((n) => ruleNeedLine(n, tz)),
  ];
}
