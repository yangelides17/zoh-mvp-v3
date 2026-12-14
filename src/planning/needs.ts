/**
 * #442: Rhythm needs, silence checks, and need-state management.
 *
 * - rhythm_needs: one row per rhythm per day a rhythm applies. The planning pass
 *   populates them; the dispatcher checks for unmet ones whose expected work time
 *   has passed. met_by is set when a wake-up or step for that rhythm/period exists.
 * - silence_needs: one row per active commitment. next_wakeup_entry_id refreshed
 *   whenever wake-ups change (not only during the pass).
 */

import { and, eq, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  rhythmNeeds,
  silenceNeeds,
  scheduleEntries,
} from "../db/schema.js";
import { getCurrentMilestone } from "../memory/milestone-tools.js";
import { addDays } from "../time.js";

// ─── Populate ─────────────────────────────────────────────────────────

/**
 * Populate rhythm_needs rows for a tester's active rhythms.
 * Called by the planning pass after designing steps.
 */
export async function populateRhythmNeeds(
  db: Db,
  testerId: string,
  dates: string[],
): Promise<void> {
  const rhythms = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open")));

  for (const r of rhythms) {
    for (const commitmentRef of r.detail.servesCommitments ?? []) {
      for (const date of dates) {
        const [existing] = await db
          .select({ id: rhythmNeeds.id })
          .from(rhythmNeeds)
          .where(and(eq(rhythmNeeds.rhythmId, r.entry.id), eq(rhythmNeeds.periodDate, date)))
          .limit(1);
        if (!existing) {
          await db.insert(rhythmNeeds).values({
            rhythmId: r.entry.id,
            commitmentId: commitmentRef,
            testerId,
            period: "day",
            periodDate: date,
          });
        }
      }
    }
  }
}

/**
 * Populate silence_needs for a tester's active commitments.
 * Also called by refreshSilenceNeeds when wake-ups change.
 */
export async function populateSilenceNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
): Promise<void> {
  const commitments = await db
    .select({ entry: memoryEntries })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

  for (const c of commitments) {
    await refreshSilenceNeed(db, testerId, c.entry.id, asOfDate);
  }
}

/** Refresh one silence need row — call when a wake-up is added/changed/cancelled. */
export async function refreshSilenceNeed(
  db: Db,
  testerId: string,
  commitmentId: string,
  asOfDate: string,
): Promise<void> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const deadlineDate = milestone?.detail.byDate ?? addDays(asOfDate, 7);
  const deadline = new Date(`${deadlineDate}T23:59:59`);

  const [nextWakeup] = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending"), lte(scheduleEntries.dueAt, deadline)))
    .limit(1);

  const [existing] = await db.select({ id: silenceNeeds.id }).from(silenceNeeds).where(eq(silenceNeeds.commitmentId, commitmentId)).limit(1);

  if (existing) {
    await db.update(silenceNeeds).set({
      milestoneId: milestone?.entry.id ?? null,
      nextWakeupEntryId: nextWakeup?.id ?? null,
      checkedAt: new Date(),
    }).where(eq(silenceNeeds.id, existing.id));
  } else {
    await db.insert(silenceNeeds).values({
      commitmentId,
      testerId,
      milestoneId: milestone?.entry.id ?? null,
      nextWakeupEntryId: nextWakeup?.id ?? null,
    });
  }
}

// ─── met_by management ────────────────────────────────────────────────

/**
 * Mark a rhythm need as met by a wake-up or step entry.
 * Called by the planning pass when it adds a wake-up, and by the dispatcher
 * when it finds a pending entry for that rhythm/period.
 */
export async function markRhythmNeedMet(
  db: Db,
  rhythmId: string,
  periodDate: string,
  entryId: string,
): Promise<void> {
  await db
    .update(rhythmNeeds)
    .set({ metBy: sql`array_append(coalesce(${rhythmNeeds.metBy}, '{}'), ${entryId})` })
    .where(and(eq(rhythmNeeds.rhythmId, rhythmId), eq(rhythmNeeds.periodDate, periodDate)));
}

// ─── Unmet queries (dispatcher calls these) ───────────────────────────

/**
 * Unmet rhythm needs whose expected work time has passed but whose period
 * hasn't ended. Uses IS NULL (not = NULL).
 */
export async function unmetRhythmNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
  nowEpoch: number,
): Promise<{ rhythmId: string; periodDate: string; id: string }[]> {
  const rows = await db
    .select({
      id: rhythmNeeds.id,
      rhythmId: rhythmNeeds.rhythmId,
      periodDate: rhythmNeeds.periodDate,
      expectedWorkTimes: rhythmNeeds.expectedWorkTimes,
    })
    .from(rhythmNeeds)
    .where(
      and(
        eq(rhythmNeeds.testerId, testerId),
        eq(rhythmNeeds.periodDate, asOfDate),
        isNull(rhythmNeeds.metBy),
        isNull(rhythmNeeds.declinedReason),
        isNull(rhythmNeeds.reviewRanAt), // one attempt per need
      ),
    );

  // Filter to needs whose latest expected work time has passed
  return rows.filter((r) => {
    const times = r.expectedWorkTimes ?? [];
    if (times.length === 0) return true; // No expected times → always counts as due
    // Check if any expected time has passed
    const dateMs = new Date(`${r.periodDate}T00:00:00`).getTime();
    return times.some((t) => {
      const [h, m] = t.split(":").map(Number);
      return dateMs + (h! * 60 + m!) * 60_000 <= nowEpoch;
    });
  });
}

/** Unmet silence needs — commitments with no upcoming wake-up and no declined reason. */
export async function unmetSilenceNeeds(
  db: Db,
  testerId: string,
): Promise<{ commitmentId: string; id: string }[]> {
  return db
    .select({ commitmentId: silenceNeeds.commitmentId, id: silenceNeeds.id })
    .from(silenceNeeds)
    .where(
      and(
        eq(silenceNeeds.testerId, testerId),
        isNull(silenceNeeds.nextWakeupEntryId),
        isNull(silenceNeeds.declinedReason),
        isNull(silenceNeeds.reviewRanAt), // one attempt per need
      ),
    );
}

/** Mark a rhythm need as "review ran" so the dispatcher doesn't trigger again. */
export async function markRhythmNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(rhythmNeeds).set({ reviewRanAt: now }).where(eq(rhythmNeeds.id, needId));
}

/** Mark a silence need as "review ran". */
export async function markSilenceNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(silenceNeeds).set({ reviewRanAt: now }).where(eq(silenceNeeds.id, needId));
}
