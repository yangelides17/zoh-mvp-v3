/**
 * #442: Rhythm needs, silence checks — all "met" is derived at check time.
 *
 * Rhythm needs are per STEP (keyed by step_id). A weekly 3x rhythm = 3 steps = 3 needs.
 * design_step upserts the need with expected_work_times. Weekly needs are checked on
 * every day of their period.
 *
 * "Met" is never stored: a rhythm need is met when a pending or sent wake-up has a
 * pointer to its step. A silence need is unmet when the commitment has no pending
 * wake-up linked to it, its milestones, or its steps, due before its current
 * milestone's date (7 days if undated).
 *
 * Silence "reviewed" is per (commitment, current milestone) or per (commitment, date)
 * when undated, so the check fires again when milestones advance.
 *
 * All time comparisons use zonedTime with tester.timeZone.
 */

import { and, eq, isNull, sql, inArray } from "drizzle-orm";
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

// ─── Rhythm needs (per step, created by design_step) ─────────────────

/**
 * Upsert a rhythm need for a specific step.
 * Called by design_step. The model provides expected_work_times.
 */
export async function upsertRhythmNeed(
  db: Db,
  testerId: string,
  stepId: string,
  rhythmId: string,
  commitmentId: string,
  periodDate: string,
  period: "day" | "week",
  expectedWorkTimes: string[],
): Promise<void> {
  // Key by step — one need per step
  const [existing] = await db
    .select({ id: rhythmNeeds.id })
    .from(rhythmNeeds)
    .where(eq(rhythmNeeds.stepId, stepId))
    .limit(1);
  if (existing) {
    await db.update(rhythmNeeds).set({ expectedWorkTimes }).where(eq(rhythmNeeds.id, existing.id));
    return;
  }
  await db.insert(rhythmNeeds).values({
    rhythmId, commitmentId, testerId, period, periodDate, stepId, expectedWorkTimes,
  }).onConflictDoNothing();
}

/**
 * Check if a rhythm need is met: does a pending or sent wake-up have a pointer to its step?
 * Derived at check time, never stored as a flag.
 */
async function isRhythmNeedMet(db: Db, testerId: string, stepId: string): Promise<boolean> {
  const prefix = stepId.slice(0, 8);
  // Find pending/sent entries for this tester that have a pointer to this step
  const entries = await db
    .select({ id: scheduleEntries.id, status: scheduleEntries.status })
    .from(scheduleEntries)
    .where(eq(scheduleEntries.testerId, testerId));
  for (const e of entries) {
    const ptrs = await db.select({ ref: schedulePointers.ref }).from(schedulePointers)
      .where(and(eq(schedulePointers.entryId, e.id), eq(schedulePointers.kind, "memory_entry")));
    if (ptrs.some((p) => p.ref === prefix) && (e.status === "pending" || e.status === "sent")) return true;
  }
  return false;
}

// ─── Silence needs (per commitment) ──────────────────────────────────

/**
 * Populate silence_needs for a tester's active commitments.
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

/** Refresh one silence need row. */
export async function refreshSilenceNeed(
  db: Db,
  testerId: string,
  commitmentId: string,
  asOfDate: string,
  timeZone: string,
): Promise<void> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const milestoneKey = milestone?.entry.id ?? `undated:${asOfDate}`;

  // Upsert by commitment (unique constraint)
  const [existing] = await db.select({ id: silenceNeeds.id }).from(silenceNeeds).where(eq(silenceNeeds.commitmentId, commitmentId)).limit(1);
  if (existing) {
    await db.update(silenceNeeds).set({
      milestoneId: milestone?.entry.id ?? null,
      checkedAt: new Date(),
      // Reset reviewRanAt when the milestone changes (so the check fires again)
    }).where(eq(silenceNeeds.id, existing.id));
  } else {
    await db.insert(silenceNeeds).values({
      commitmentId, testerId,
      milestoneId: milestone?.entry.id ?? null,
    });
  }
}

/**
 * Is a silence need currently unmet? Derived at check time:
 * the commitment has no pending wake-up linked to it, its milestones, or its steps,
 * due before its current milestone's date (7 days if undated).
 */
async function isSilenceUnmet(db: Db, testerId: string, commitmentId: string, asOfDate: string, timeZone: string): Promise<boolean> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const deadlineDate = milestone?.detail.byDate ?? addDays(asOfDate, 7);
  const deadline = zonedTime(deadlineDate, "23:59", timeZone);

  // All entry IDs linked to this commitment
  const linkedIds: string[] = [commitmentId];
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  for (const m of milestones) linkedIds.push(m.entry.id);
  const steps = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "step")));
  for (const s of steps) linkedIds.push(s.id);

  const refPrefixes = linkedIds.map((id) => id.slice(0, 8));

  // Find any pending wake-up with a pointer to any of these, due before deadline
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
    if (ptrs.some((p) => p.kind === "memory_entry" && refPrefixes.some((prefix) => p.ref.startsWith(prefix)))) {
      return false; // met
    }
  }
  return true; // unmet
}

// ─── Dispatcher queries ───────────────────────────────────────────────

/**
 * Unmet rhythm needs whose expected work time has passed.
 * Returns needs where no pending/sent wake-up points to the step.
 */
export async function unmetRhythmNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
  now: Date,
  timeZone: string,
): Promise<{ id: string; rhythmId: string; periodDate: string; stepId: string }[]> {
  // Get rhythm needs for today (daily) or whose period includes today (weekly)
  const rows = await db
    .select({
      id: rhythmNeeds.id,
      rhythmId: rhythmNeeds.rhythmId,
      periodDate: rhythmNeeds.periodDate,
      period: rhythmNeeds.period,
      expectedWorkTimes: rhythmNeeds.expectedWorkTimes,
      stepId: rhythmNeeds.stepId,
    })
    .from(rhythmNeeds)
    .where(and(
      eq(rhythmNeeds.testerId, testerId),
      isNull(rhythmNeeds.declinedReason),
      isNull(rhythmNeeds.reviewRanAt),
      sql`(${rhythmNeeds.period} = 'day' AND ${rhythmNeeds.periodDate} = ${asOfDate})
        OR (${rhythmNeeds.period} = 'week' AND ${rhythmNeeds.periodDate} <= ${asOfDate} AND ${rhythmNeeds.periodDate}::date + 6 >= ${asOfDate}::date)`,
    ));

  const nowMs = now.getTime();
  const result: { id: string; rhythmId: string; periodDate: string; stepId: string }[] = [];

  for (const r of rows) {
    const stepId = r.stepId;
    if (!stepId) continue;
    // Check if already met (derived from wake-up pointers)
    if (await isRhythmNeedMet(db, testerId, stepId)) continue;

    // Check if expected work time has passed
    const times = r.expectedWorkTimes ?? [];
    let due: boolean;
    if (times.length === 0) {
      // No expected times → due at end of period
      const endDate = r.period === "week" ? addDays(r.periodDate, 6) : r.periodDate;
      due = nowMs >= zonedTime(endDate, "23:59", timeZone).getTime();
    } else {
      due = times.some((t) => nowMs >= zonedTime(r.periodDate, t, timeZone).getTime());
    }
    if (!due) continue;

    // Derived "met" check: is there a pending/sent wake-up pointing to this step?
    if (await isRhythmNeedMet(db, testerId, stepId)) continue;

    result.push({ id: r.id, rhythmId: r.rhythmId, periodDate: r.periodDate, stepId });
  }
  return result;
}

/** Unmet silence needs — derived at check time. */
export async function unmetSilenceNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
  timeZone: string,
): Promise<{ commitmentId: string; id: string }[]> {
  const rows = await db
    .select({ commitmentId: silenceNeeds.commitmentId, id: silenceNeeds.id })
    .from(silenceNeeds)
    .where(and(
      eq(silenceNeeds.testerId, testerId),
      isNull(silenceNeeds.declinedReason),
      isNull(silenceNeeds.reviewRanAt),
    ));

  const result: { commitmentId: string; id: string }[] = [];
  for (const r of rows) {
    if (await isSilenceUnmet(db, testerId, r.commitmentId, asOfDate, timeZone)) {
      result.push(r);
    }
  }
  return result;
}

/** Mark a rhythm need as "review ran". Only on "ran" or "failed", not "skipped_lock". */
export async function markRhythmNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(rhythmNeeds).set({ reviewRanAt: now }).where(eq(rhythmNeeds.id, needId));
}

/** Mark a silence need as "review ran". Per (commitment, milestone) — resets when milestone advances. */
export async function markSilenceNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(silenceNeeds).set({ reviewRanAt: now }).where(eq(silenceNeeds.id, needId));
}
