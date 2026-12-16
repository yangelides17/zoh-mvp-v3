/**
 * #465 N14: a tester's goals read from the new accountability tables.
 * Streaks are per commitment via computeStreak from views.ts (DEC-38).
 */

import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  type MemoryPage,
} from "../db/schema.js";
import type { HitRate } from "../tracker/streak.js";
import { computeStreak, type StreakResult } from "../memory/views.js";

/** One commitment's streak, as computed by computeStreak (the same one ZOH sees). */
export interface CommitmentStreak {
  commitmentId: string;
  commitmentText: string;
  streak: StreakResult | null;
}

export interface GoalMetrics {
  goalPageId: string;
  /** Per-commitment streaks. Where only one number fits, use the highest. */
  commitmentStreaks: CommitmentStreak[];
  /** The highest current streak across all commitments (for the home list, header, metrics). */
  bestStreak: number;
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
 * A goal page's per-commitment streaks and hit rate.
 * Streak: per open commitment via computeStreak (DEC-38).
 * Hit rate: kept+partly_kept+excused / total judged.
 */
export async function goalMetrics(db: Db, goalPageId: string, through: string, timeZone: string): Promise<GoalMetrics> {
  // Find open commitments on this goal page.
  const commitments = await db
    .select({ id: memoryEntries.id, text: memoryEntries.text })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.pageId, goalPageId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

  const commitmentStreaks: CommitmentStreak[] = [];
  for (const c of commitments) {
    const streak = await computeStreak(db, goalPageId, through, timeZone, c.id);
    commitmentStreaks.push({ commitmentId: c.id, commitmentText: c.text, streak });
  }

  const bestStreak = Math.max(0, ...commitmentStreaks.map((cs) => cs.streak?.length ?? 0));

  // Hit rate from all current judgments on this goal page.
  const judgments = await db
    .select({ verdict: memoryEntryAccountability.verdict })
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
    commitmentStreaks,
    bestStreak,
    hitRate: { done, closed: judgments.length },
  };
}
