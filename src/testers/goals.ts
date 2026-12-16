/**
 * #465 N14: a tester's goals read from the new accountability tables (memoryPages, memoryEntries,
 * memoryEntryAccountability) instead of the old plan tables (plans, stepDays, testerGoals).
 *
 * The focus goal is the first active goal page. Streaks use computeStreak from views.ts
 * (the same one ZOH uses), so the founders and ZOH see the same number.
 */

import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  type MemoryPage,
} from "../db/schema.js";
import type { HitRate, StreakRun } from "../tracker/streak.js";
import { computeStreak } from "../memory/views.js";

export interface GoalMetrics {
  goalPageId: string;
  /** The current streak from computeStreak (the same one ZOH sees). */
  current?: StreakRun;
  /** Earlier streaks, oldest first (not yet available from computeStreak; always empty). */
  past: StreakRun[];
  hitRate: HitRate;
}

/** Load goal pages for a tester, oldest first. */
export async function loadGoalPages(db: Db, testerId: string): Promise<MemoryPage[]> {
  return db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal")))
    .orderBy(asc(memoryPages.createdAt));
}

/**
 * A goal page's streak and hit rate.
 * Streak: delegates to computeStreak from views.ts so the console and ZOH agree.
 * Hit rate: kept+partly_kept+excused / total judged, from all judgments on the page.
 */
export async function goalMetrics(db: Db, goalPageId: string, through: string, timeZone: string): Promise<GoalMetrics> {
  // Streak: use the same function ZOH uses.
  const streak = await computeStreak(db, goalPageId, through, timeZone);
  const current: StreakRun | undefined = streak
    ? { length: streak.length, from: "", to: through }
    : undefined;

  // Hit rate from all current judgments on this goal page.
  const judgments = await db
    .select({
      verdict: memoryEntryAccountability.verdict,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        isNotNull(memoryEntryAccountability.verdict),
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) <= ${through}`,
      ),
    );
  const done = judgments.filter((j) => j.verdict !== "missed").length;

  return {
    goalPageId,
    current,
    past: [],
    hitRate: { done, closed: judgments.length },
  };
}
