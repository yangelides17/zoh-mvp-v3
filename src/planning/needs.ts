/**
 * #442: Rhythm needs, silence checks — all "met" is derived at check time.
 *
 * Rhythm needs are per STEP (keyed by step_id). "Met" = a pending/sent wake-up
 * has a pointer to its step. One SQL join query, no loop.
 *
 * Silence: eligible when reviewedFor differs from the current milestone key.
 * Cleared (reviewedFor = null) when the check finds the need met, so a
 * commitment that goes silent again after its wake-up is sent gets a fresh attempt.
 *
 * All time comparisons use zonedTime with tester.timeZone.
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

// ─── Rhythm needs (per step, created by design_step) ─────────────────

/** Upsert a rhythm need for a specific step. Called by design_step. */
export async function upsertRhythmNeed(
  db: Db, testerId: string, stepId: string, rhythmId: string,
  commitmentId: string, periodDate: string, period: "day" | "week",
  expectedWorkTimes: string[],
): Promise<void> {
  const [existing] = await db.select({ id: rhythmNeeds.id }).from(rhythmNeeds)
    .where(eq(rhythmNeeds.stepId, stepId)).limit(1);
  if (existing) {
    await db.update(rhythmNeeds).set({ expectedWorkTimes }).where(eq(rhythmNeeds.id, existing.id));
    return;
  }
  await db.insert(rhythmNeeds).values({
    rhythmId, commitmentId, testerId, period, periodDate, stepId, expectedWorkTimes,
  }).onConflictDoNothing();
}

/**
 * Is a rhythm need met? One query: join schedule_entries to schedule_pointers,
 * filter by tester, status in (pending, sent), pointer ref = step prefix. LIMIT 1.
 */
async function isRhythmNeedMet(db: Db, testerId: string, stepId: string): Promise<boolean> {
  const prefix = stepId.slice(0, 8);
  const [row] = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .innerJoin(schedulePointers, eq(scheduleEntries.id, schedulePointers.entryId))
    .where(and(
      eq(scheduleEntries.testerId, testerId),
      sql`${scheduleEntries.status} IN ('pending', 'sent')`,
      eq(schedulePointers.kind, "memory_entry"),
      eq(schedulePointers.ref, prefix),
    ))
    .limit(1);
  return !!row;
}

// ─── Silence needs (per commitment) ──────────────────────────────────

/** Compute the silence-review key for a commitment's current state. */
async function silenceKey(db: Db, commitmentId: string, asOfDate: string): Promise<string> {
  const ms = await getCurrentMilestone(db, commitmentId);
  if (ms) return ms.entry.id;
  // Undated: key by the week start so it refreshes weekly
  const dayNum = new Date(asOfDate).getUTCDay();
  const mondayOffset = dayNum === 0 ? -6 : 1 - dayNum;
  const weekStart = addDays(asOfDate, mondayOffset);
  return `undated:${weekStart}`;
}

/** Populate silence_needs for a tester's active commitments. */
export async function populateSilenceNeeds(
  db: Db, testerId: string, asOfDate: string, timeZone: string,
): Promise<void> {
  const commitments = await db.select({ entry: memoryEntries }).from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
  for (const c of commitments) {
    await refreshSilenceNeed(db, testerId, c.entry.id, asOfDate, timeZone);
  }
}

/** Refresh one silence need row. Clears reviewedFor when the need is met. */
export async function refreshSilenceNeed(
  db: Db, testerId: string, commitmentId: string, asOfDate: string, timeZone: string,
): Promise<void> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const met = !(await isSilenceUnmet(db, testerId, commitmentId, asOfDate, timeZone));

  const [existing] = await db.select({ id: silenceNeeds.id }).from(silenceNeeds)
    .where(eq(silenceNeeds.commitmentId, commitmentId)).limit(1);
  const patch = {
    milestoneId: milestone?.entry.id ?? null,
    checkedAt: new Date(),
    // Clear reviewedFor when met, so going silent again gets a fresh attempt
    ...(met ? { reviewedFor: null } : {}),
  };
  if (existing) {
    await db.update(silenceNeeds).set(patch).where(eq(silenceNeeds.id, existing.id));
  } else {
    await db.insert(silenceNeeds).values({ commitmentId, testerId, milestoneId: milestone?.entry.id ?? null });
  }
}

/**
 * Is a silence need unmet? One query: join schedule_entries to schedule_pointers,
 * filter by tester, status pending, due before deadline, pointer ref in (commitment
 * + milestone + step prefixes). LIMIT 1.
 */
async function isSilenceUnmet(
  db: Db, testerId: string, commitmentId: string, asOfDate: string, timeZone: string,
): Promise<boolean> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  const deadlineDate = milestone?.detail.byDate ?? addDays(asOfDate, 7);
  const deadline = zonedTime(deadlineDate, "23:59", timeZone);

  // Collect all ref prefixes linked to this commitment
  const linkedIds: string[] = [commitmentId];
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  for (const m of milestones) linkedIds.push(m.entry.id);
  const steps = await db.select({ id: memoryEntries.id }).from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "step")));
  for (const s of steps) linkedIds.push(s.id);
  const prefixes = linkedIds.map((id) => id.slice(0, 8));

  // One query: join entries→pointers, filter by tester + pending + due before deadline + ref in prefixes
  const [row] = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .innerJoin(schedulePointers, eq(scheduleEntries.id, schedulePointers.entryId))
    .where(and(
      eq(scheduleEntries.testerId, testerId),
      eq(scheduleEntries.status, "pending"),
      sql`${scheduleEntries.dueAt} <= ${deadline}`,
      eq(schedulePointers.kind, "memory_entry"),
      sql`${schedulePointers.ref} IN (${sql.join(prefixes.map((p) => sql`${p}`), sql`, `)})`,
    ))
    .limit(1);
  return !row;
}

// ─── Dispatcher queries ───────────────────────────────────────────────

/** Unmet rhythm needs whose expected work time has passed. */
export async function unmetRhythmNeeds(
  db: Db, testerId: string, asOfDate: string, now: Date, timeZone: string,
): Promise<{ id: string; rhythmId: string; periodDate: string; stepId: string }[]> {
  const rows = await db.select({
    id: rhythmNeeds.id, rhythmId: rhythmNeeds.rhythmId,
    periodDate: rhythmNeeds.periodDate, period: rhythmNeeds.period,
    expectedWorkTimes: rhythmNeeds.expectedWorkTimes, stepId: rhythmNeeds.stepId,
  }).from(rhythmNeeds).where(and(
    eq(rhythmNeeds.testerId, testerId),
    isNull(rhythmNeeds.declinedReason),
    isNull(rhythmNeeds.reviewRanAt),
    sql`(${rhythmNeeds.period} = 'day' AND ${rhythmNeeds.periodDate} = ${asOfDate})
      OR (${rhythmNeeds.period} = 'week' AND ${rhythmNeeds.periodDate} <= ${asOfDate} AND ${rhythmNeeds.periodDate}::date + 6 >= ${asOfDate}::date)`,
  ));

  const nowMs = now.getTime();
  const result: { id: string; rhythmId: string; periodDate: string; stepId: string }[] = [];
  for (const r of rows) {
    if (!r.stepId) continue;
    if (await isRhythmNeedMet(db, testerId, r.stepId)) continue;
    const times = r.expectedWorkTimes ?? [];
    let due: boolean;
    if (times.length === 0) {
      const endDate = r.period === "week" ? addDays(r.periodDate, 6) : r.periodDate;
      due = nowMs >= zonedTime(endDate, "23:59", timeZone).getTime();
    } else {
      due = times.some((t) => nowMs >= zonedTime(r.periodDate, t, timeZone).getTime());
    }
    if (!due) continue;
    result.push({ id: r.id, rhythmId: r.rhythmId, periodDate: r.periodDate, stepId: r.stepId });
  }
  return result;
}

/**
 * Unmet silence needs — eligible when reviewedFor differs from the current key.
 * Derives "unmet" via isSilenceUnmet (one join query).
 */
export async function unmetSilenceNeeds(
  db: Db, testerId: string, asOfDate: string, timeZone: string,
): Promise<{ commitmentId: string; id: string }[]> {
  const rows = await db.select({
    commitmentId: silenceNeeds.commitmentId, id: silenceNeeds.id,
    reviewedFor: silenceNeeds.reviewedFor,
  }).from(silenceNeeds).where(and(
    eq(silenceNeeds.testerId, testerId),
    isNull(silenceNeeds.declinedReason),
  ));

  const result: { commitmentId: string; id: string }[] = [];
  for (const r of rows) {
    // Eligible when reviewedFor differs from the current key
    const key = await silenceKey(db, r.commitmentId, asOfDate);
    if (r.reviewedFor === key) continue;
    if (await isSilenceUnmet(db, testerId, r.commitmentId, asOfDate, timeZone)) {
      result.push({ commitmentId: r.commitmentId, id: r.id });
    }
  }
  return result;
}

/** Mark a rhythm need as "review ran". */
export async function markRhythmNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  await db.update(rhythmNeeds).set({ reviewRanAt: now }).where(eq(rhythmNeeds.id, needId));
}

/** Mark a silence need as reviewed for the current milestone key. */
export async function markSilenceNeedReviewed(db: Db, needId: string, commitmentId: string, asOfDate: string): Promise<void> {
  const key = await silenceKey(db, commitmentId, asOfDate);
  await db.update(silenceNeeds).set({ reviewedFor: key }).where(eq(silenceNeeds.id, needId));
}
