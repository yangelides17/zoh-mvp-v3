import { and, asc, eq, gt, gte, inArray, isNull, lte, notLike, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, scheduleEntries, type ScheduleEntry, type Tester } from "../db/schema.js";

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

export const PLANNED_DAYS = 7;
const LABEL_CHARS = 40;
const TEAM_LABEL = "a text from the team";
const DAY_MS = 86_400_000;

/** The label: the rule's title, the team's, or the purpose's head up to its colon. */
export function plannedLabel(entry: Pick<ScheduleEntry, "createdBy" | "purpose">, ruleTitle: string | null): string {
  if (ruleTitle) return ruleTitle.replace(/_/g, " ");
  if (entry.createdBy === "founder") return TEAM_LABEL;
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
        or(isNull(scheduleEntries.outcome), notLike(scheduleEntries.outcome, `${CHOSE_QUIET}%`)),
        gte(scheduleEntries.updatedAt, since),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
  return rows.map(({ entry, ruleTitle }) => ({ dueAt: entry.dueAt, label: plannedLabel(entry, ruleTitle), status: entry.status as UnkeptText["status"] }));
}
