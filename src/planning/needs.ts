/**
 * #442: Rhythm needs, silence checks, and need-state management.
 *
 * Rhythm needs come from the MODEL, not code. design_step upserts the rhythm_need
 * for that rhythm+period with expected_work_times. No step = no need (rest days).
 * add_wakeup calls markRhythmNeedMet. The dispatcher also marks met when a pending
 * wake-up for that step exists. A need without expected times is due at end of period.
 *
 * Silence: per commitment. Only wake-ups linked to that commitment count (through
 * pointers: commitment, milestone, or step refs).
 *
 * All time comparisons use tester.timeZone via zonedTime.
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  rhythmNeeds,
  silenceNeeds,
  scheduleEntries,
  schedulePointers,
} from "../db/schema.js";
import { getCurrentMilestone, getMilestonesForCommitment } from "../memory/milestone-tools.js";
import { addDays, zonedTime } from "../time.js";

// ─── Rhythm needs (created by the model via design_step) ─────────────

/**
 * Upsert a rhythm need for a specific rhythm + period date.
 * Called by design_step when the model designs a step for a rhythm.
 * The model provides expected_work_times from the rhythm text.
 */
export async function upsertRhythmNeed(
  db: Db,
  testerId: string,
  rhythmId: string,
  commitmentId: string,
  periodDate: string,
  period: "day" | "week",
  expectedWorkTimes: string[],
): Promise<void> {
  const [existing] = await db
    .select({ id: rhythmNeeds.id })
    .from(rhythmNeeds)
    .where(and(eq(rhythmNeeds.rhythmId, rhythmId), eq(rhythmNeeds.periodDate, periodDate)))
    .limit(1);
  if (existing) {
    await db.update(rhythmNeeds).set({ expectedWorkTimes }).where(eq(rhythmNeeds.id, existing.id));
  } else {
    await db.insert(rhythmNeeds).values({
      rhythmId, commitmentId, testerId, period, periodDate, expectedWorkTimes,
    });
  }
}

/**
 * Mark a rhythm need as met by a wake-up or step entry.
 * Called by add_wakeup and by the dispatcher when a pending entry exists.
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

// ─── Silence needs (per commitment) ──────────────────────────────────

/**
 * Populate silence_needs for a tester's active commitments.
 * Only wake-ups linked to that commitment count.
 */
export async function populateSilenceNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
  timeZone: string,
): Promise<void> {
  const commitments = await db
    .select({ entry: memoryEntries })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));

  for (const c of commitments) {
    await refreshSilenceNeed(db, testerId, c.entry.id, asOfDate, timeZone);
  }
}

/**
 * Refresh one silence need. Only wake-ups linked to this commitment count:
 * pointers with kind "memory_entry" referencing the commitment, one of its
 * milestones, or one of its steps.
 */
export async function refreshSilenceNeed(
  db: Db,
  testerId: string,
  commitmentId: string,
  asOfDate: string,
  timeZone: string,
): Promise<void> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const deadlineDate = milestone?.detail.byDate ?? addDays(asOfDate, 7);
  const deadline = zonedTime(deadlineDate, "23:59", timeZone);

  // Collect all entry IDs linked to this commitment: the commitment itself, its milestones, its steps
  const linkedIds: string[] = [commitmentId];
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  for (const m of milestones) linkedIds.push(m.entry.id);
  const steps = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "step")));
  for (const s of steps) linkedIds.push(s.id);

  // Find a pending wake-up whose pointers reference any of these IDs
  const refPrefixes = linkedIds.map((id) => id.slice(0, 8));
  let nextWakeupId: string | null = null;

  const pendingEntries = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(
      eq(scheduleEntries.testerId, testerId),
      eq(scheduleEntries.status, "pending"),
      sql`${scheduleEntries.dueAt} <= ${deadline}`,
    ));

  for (const entry of pendingEntries) {
    const ptrs = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry.id));
    const linked = ptrs.some((p) => p.kind === "memory_entry" && refPrefixes.some((prefix) => p.ref.startsWith(prefix)));
    if (linked) { nextWakeupId = entry.id; break; }
  }

  // Upsert
  const [existing] = await db.select({ id: silenceNeeds.id }).from(silenceNeeds).where(eq(silenceNeeds.commitmentId, commitmentId)).limit(1);
  if (existing) {
    await db.update(silenceNeeds).set({
      milestoneId: milestone?.entry.id ?? null,
      nextWakeupEntryId: nextWakeupId,
      checkedAt: new Date(),
    }).where(eq(silenceNeeds.id, existing.id));
  } else {
    await db.insert(silenceNeeds).values({
      commitmentId, testerId,
      milestoneId: milestone?.entry.id ?? null,
      nextWakeupEntryId: nextWakeupId,
    });
  }
}

// ─── Unmet queries (dispatcher calls these) ───────────────────────────

/**
 * Unmet rhythm needs whose expected work time has passed.
 * A need without expected times is due at end of period (23:59 local), not midnight.
 * All time comparisons use the tester's time zone.
 */
export async function unmetRhythmNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
  now: Date,
  timeZone: string,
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
        isNull(rhythmNeeds.reviewRanAt),
      ),
    );

  const nowMs = now.getTime();
  return rows.filter((r) => {
    const times = r.expectedWorkTimes ?? [];
    if (times.length === 0) {
      // No expected times → due at end of period (23:59 local)
      const endOfDay = zonedTime(r.periodDate, "23:59", timeZone);
      return nowMs >= endOfDay.getTime();
    }
    // Due when any expected work time has passed (in tester's TZ)
    return times.some((t) => {
      const when = zonedTime(r.periodDate, t, timeZone);
      return nowMs >= when.getTime();
    });
  });
}

/** Unmet silence needs — commitments with no linked wake-up and no declined reason. */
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
        isNull(silenceNeeds.reviewRanAt),
      ),
    );
}

/** Mark a rhythm need as "review ran". Only call when the planner actually ran (not when lock-skipped). */
export async function markRhythmNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(rhythmNeeds).set({ reviewRanAt: now }).where(eq(rhythmNeeds.id, needId));
}

/** Mark a silence need as "review ran". */
export async function markSilenceNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(silenceNeeds).set({ reviewRanAt: now }).where(eq(silenceNeeds.id, needId));
}

/** Re-check if a rhythm need is still unmet (after a planner run). */
export async function isRhythmNeedStillUnmet(db: Db, needId: string): Promise<boolean> {
  const [row] = await db.select({ metBy: rhythmNeeds.metBy }).from(rhythmNeeds).where(eq(rhythmNeeds.id, needId)).limit(1);
  return !row?.metBy || row.metBy.length === 0;
}

/** Re-check if a silence need is still unmet. */
export async function isSilenceNeedStillUnmet(db: Db, needId: string): Promise<boolean> {
  const [row] = await db.select({ wakeup: silenceNeeds.nextWakeupEntryId }).from(silenceNeeds).where(eq(silenceNeeds.id, needId)).limit(1);
  return !row?.wakeup;
}
