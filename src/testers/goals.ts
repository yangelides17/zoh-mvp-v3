/**
 * #465 N14: a tester's goals read from the new accountability tables (memoryPages, memoryEntries,
 * memoryEntryAccountability) instead of the old plan tables (plans, stepDays, testerGoals).
 *
 * The focus goal is the first active goal page. Streaks and hit rates come from judgments.
 */

import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  type MemoryPage,
  type Verdict,
} from "../db/schema.js";
import type { HitRate, StreakRun } from "../tracker/streak.js";

export interface GoalMetrics {
  goalPageId: string;
  /** The streak still going, if any. */
  current?: StreakRun;
  /** Earlier streaks, oldest first. */
  past: StreakRun[];
  hitRate: HitRate;
}

/** Load goal pages for a tester (active first, then others), oldest first within each group. */
export async function loadGoalPages(db: Db, testerId: string): Promise<MemoryPage[]> {
  return db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal")))
    .orderBy(asc(memoryPages.createdAt));
}

/**
 * A goal page's streaks and hit rate from its judgments, through `through`.
 * Streaks: walk forward through verdicts; a miss ends a run. Respects rhythm restart and anchor cutoffs.
 * Hit rate: kept+partly_kept+excused / total judged.
 */
export async function goalMetrics(db: Db, goalPageId: string, through: string, timeZone: string): Promise<GoalMetrics> {
  // All current judgments on this goal page, with their step's date and rhythm info.
  const judgments = await db
    .select({
      verdict: memoryEntryAccountability.verdict,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
      rhythmVersionId: sql<string | null>`(select rhythm_version_id from memory_entry_accountability sa where sa.entry_id = ${memoryEntryAccountability.judgmentStepId})`,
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

  // Only rhythm-carrying steps count for streaks (route-only steps don't).
  const withRhythm = judgments.filter((j) => j.rhythmVersionId != null);

  // Apply rhythm restart / anchor cutoffs.
  let effectiveCutoffDate: string | null = null;
  if (withRhythm.length > 0) {
    const { localDate } = await import("../coach/state.js");
    const rvIds = [...new Set(withRhythm.map((j) => j.rhythmVersionId!))];
    for (const rvId of rvIds) {
      const [rv] = await db.select({
        streakChoice: memoryEntryAccountability.streakChoice,
        streakAnchorDate: memoryEntryAccountability.streakAnchorDate,
        createdAt: memoryEntries.createdAt,
      })
        .from(memoryEntryAccountability)
        .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(eq(memoryEntryAccountability.entryId, rvId)).limit(1);
      if (rv?.streakChoice === "restart" && rv.createdAt) {
        const d = localDate(rv.createdAt, timeZone);
        if (!effectiveCutoffDate || d > effectiveCutoffDate) effectiveCutoffDate = d;
      }
      if (rv?.streakAnchorDate) {
        if (!effectiveCutoffDate || rv.streakAnchorDate > effectiveCutoffDate) effectiveCutoffDate = rv.streakAnchorDate;
      }
    }
  }

  let filtered = withRhythm;
  if (effectiveCutoffDate) filtered = withRhythm.filter((j) => (j.stepWhen ?? "") >= effectiveCutoffDate);
  const sorted = [...filtered].sort((a, b) => (a.stepWhen ?? "").localeCompare(b.stepWhen ?? ""));

  // Build streaks: walk forward, a miss ends a run.
  const past: StreakRun[] = [];
  let run: StreakRun | undefined;
  for (const j of sorted) {
    const v = j.verdict as Verdict;
    if (v === "missed") {
      if (run) past.push({ ...run, endedBy: "miss" });
      run = undefined;
    } else if (v === "kept" || v === "partly_kept" || v === "excused") {
      run = run
        ? { ...run, length: run.length + 1, to: j.stepWhen! }
        : { length: 1, from: j.stepWhen!, to: j.stepWhen! };
    }
  }

  // Hit rate from ALL judgments (not just rhythm-carrying).
  const allSorted = [...judgments].filter((j) => j.stepWhen && j.stepWhen <= through);
  const done = allSorted.filter((j) => j.verdict !== "missed").length;

  return {
    goalPageId,
    current: run,
    past,
    hitRate: { done, closed: allSorted.length },
  };
}
