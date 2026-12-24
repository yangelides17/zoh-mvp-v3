import { and, asc, eq, gt, gte, inArray, isNull, lte, notLike, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { MAY_HAVE_GONE } from "../console/alerts.js";
import { ruleDefaults, rules, scheduleEntries, type ScheduleEntry, type Tester } from "../db/schema.js";

/** #354: how a planned text's outcome opens when ZOH chose to send nothing (its reason follows). */
export const CHOSE_QUIET = "ZOH chose quiet: ";
/** #354: how it opens when ZOH's answer held no decision, after one more try: nothing sent, founders alerted. */
export const NO_CLEAR_DECISION = "no clear decision";

/**
 * #311: the texts planned for the next week, as the status sheet lists them: when, and a short label that never shows
 * the planner's instructions or why (a forgotten detail can't leak through one). Plans can change: the planner rewrites
 * them nightly.
 */
export interface PlannedText {
  dueAt: Date;
  label: string;
}

/** #311: a text they asked for that couldn't go out, so ZOH can be honest about it. */
export interface UnkeptText extends PlannedText {
  status: "missed" | "skipped" | "failed";
}

/** #366: one of their repeating texts as the status sheet states it: what it's called, whether it's on, and when it goes. */
export interface TextSetting {
  name: string;
  on: boolean;
  when: string;
}

const DAY_WORDS: Record<string, string> = { step_days: "step days", rest_days: "rest days", every_day: "every day" };

/** A window's start in plain words, so ZOH can say it to them. */
function fromWords(from: string): string {
  const before = /^step_minus_(\d+)$/.exec(from);
  if (before) return `${before[1]} min before the step`;
  const after = /^step_plus_done_plus_(\d+)$/.exec(from);
  if (after) return `${after[1]} min after the step ends`;
  return from === "wake" ? "the morning" : from;
}

/** #366: their repeating texts for the phase they're in, on and off, and the planner's own additions last. */
export async function textSettings(db: Db, tester: Pick<Tester, "id" | "phase" | "plannerExtras">): Promise<TextSetting[]> {
  const rows = await db.select({ rule: rules, key: ruleDefaults.title }).from(rules).leftJoin(ruleDefaults, eq(ruleDefaults.id, rules.defaultId)).where(and(eq(rules.testerId, tester.id), eq(rules.phase, tester.phase as "active")));
  return [
    ...rows.map(({ rule, key }) => ({
      name: key ?? rule.title,
      on: rule.active,
      when: `${Array.isArray(rule.days) ? rule.days.join("/") : (DAY_WORDS[rule.days] ?? rule.days)}, from ${fromWords(rule.window.from)}`,
    })),
    { name: "extras", on: tester.plannerExtras, when: "texts the planner adds on its own" },
  ];
}

export const PLANNED_DAYS = 7;
const LABEL_CHARS = 40;
const TEAM_LABEL = "a text from the team";
const DAY_MS = 86_400_000;

/** #433: marks a text a founder added to the schedule from the console: no request behind it, and the tester's to change. */
export const CONSOLE_SCHEDULE_REF = "schedule:console";

/** A text from the team that isn't the tester's to move or cancel: a founder's request or approved words, never one added to their schedule (#433). */
export function teamsOwn(entry: Pick<ScheduleEntry, "createdBy" | "createdByRef">): boolean {
  return entry.createdBy === "founder" && entry.createdByRef !== CONSOLE_SCHEDULE_REF;
}

/** The label: the rule's title, the team's, or the purpose's head up to its colon. */
export function plannedLabel(entry: Pick<ScheduleEntry, "createdBy" | "createdByRef" | "purpose">, ruleTitle: string | null): string {
  if (ruleTitle) return ruleTitle.replace(/_/g, " ");
  if (teamsOwn(entry)) return TEAM_LABEL;
  const head = entry.purpose.split(":")[0]!.trim();
  return head.length > LABEL_CHARS ? `${head.slice(0, LABEL_CHARS - 1).trimEnd()}…` : head;
}

/** Pending texts still in their window and due within the next week, soonest first. */
export async function plannedTexts(db: Db, tester: Pick<Tester, "id">, now: Date): Promise<PlannedText[]> {
  const rows = await db
    .select({ entry: scheduleEntries, ruleTitle: rules.title })
    .from(scheduleEntries)
    .leftJoin(rules, eq(rules.id, scheduleEntries.ruleId))
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.status, "pending"),
        gt(scheduleEntries.tooLateAt, now),
        lte(scheduleEntries.dueAt, new Date(now.getTime() + PLANNED_DAYS * DAY_MS)),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
  return rows.map(({ entry, ruleTitle }) => ({ dueAt: entry.dueAt, label: plannedLabel(entry, ruleTitle) }));
}

/** Texts they asked for in the last week that didn't go out (missed, skipped or failed), oldest first; nothing from before "forget everything". */
export async function unkeptTexts(db: Db, tester: Pick<Tester, "id" | "contextStartedAt" | "memorySince">, now: Date): Promise<UnkeptText[]> {
  // memoryStart's rule, inline (importing memory/helpers here would be circular).
  const start = tester.memorySince && tester.memorySince > tester.contextStartedAt ? tester.memorySince : tester.contextStartedAt;
  const since = new Date(Math.max(now.getTime() - PLANNED_DAYS * DAY_MS, start.getTime()));
  const rows = await db
    .select({ entry: scheduleEntries, ruleTitle: rules.title })
    .from(scheduleEntries)
    .leftJoin(rules, eq(rules.id, scheduleEntries.ruleId))
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.testerAsked, true),
        inArray(scheduleEntries.status, ["missed", "skipped", "failed"]),
        // #354: one ZOH chose to skip was its call, not a text that couldn't go out.
        // #494: nor one that may have gone out: the conversation says it isn't known.
        or(isNull(scheduleEntries.outcome), and(notLike(scheduleEntries.outcome, `${CHOSE_QUIET}%`), notLike(scheduleEntries.outcome, `${MAY_HAVE_GONE}%`))),
        gte(scheduleEntries.updatedAt, since),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
  return rows.map(({ entry, ruleTitle }) => ({ dueAt: entry.dueAt, label: plannedLabel(entry, ruleTitle), status: entry.status as UnkeptText["status"] }));
}
