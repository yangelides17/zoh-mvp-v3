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

import { and, eq, isNull, lt, lte, sql } from "drizzle-orm";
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
export async function isRhythmNeedMet(db: Db, testerId: string, stepId: string): Promise<boolean> {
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

/** Compute the silence-review key for a commitment's current state. Exported for the dispatcher's alert key. */
export async function silenceKey(db: Db, commitmentId: string, asOfDate: string): Promise<string> {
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
    // Clear reviewedFor and reset attempts when met, so going silent again gets a fresh attempt
    ...(met ? { reviewedFor: null, reviewAttempts: 0, lastReviewAt: null } : {}),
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
export async function isSilenceUnmet(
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

/** Max review attempts before the need is considered exhausted. */
export const MAX_REVIEW_ATTEMPTS = 3;
/** Minimum time between retry attempts (15 minutes). */
export const REVIEW_RETRY_MS = 15 * 60_000;

/** Unmet rhythm needs whose expected work time has passed. */
export async function unmetRhythmNeeds(
  db: Db, testerId: string, asOfDate: string, now: Date, timeZone: string,
): Promise<{ id: string; rhythmId: string; periodDate: string; stepId: string }[]> {
  const cooldownCutoff = new Date(now.getTime() - REVIEW_RETRY_MS);
  // Don't filter by reviewAttempts here — a new step for the same rhythm+day starts at 0,
  // but the rhythm+day may already be exhausted. We check in the loop.
  // #465 N20: also load the step's plannedDay so weekly steps owe texts on their planned day, not Monday.
  const rows = await db.select({
    id: rhythmNeeds.id, rhythmId: rhythmNeeds.rhythmId,
    periodDate: rhythmNeeds.periodDate, period: rhythmNeeds.period,
    expectedWorkTimes: rhythmNeeds.expectedWorkTimes, stepId: rhythmNeeds.stepId,
    reviewAttempts: rhythmNeeds.reviewAttempts, reviewRanAt: rhythmNeeds.reviewRanAt,
    plannedDay: memoryEntryAccountability.plannedDay,
  }).from(rhythmNeeds)
    .leftJoin(memoryEntryAccountability, eq(rhythmNeeds.stepId, memoryEntryAccountability.entryId))
    .where(and(
    eq(rhythmNeeds.testerId, testerId),
    isNull(rhythmNeeds.declinedReason),
    // #465: outer parens so the OR doesn't escape the AND.
    sql`((${rhythmNeeds.period} = 'day' AND ${rhythmNeeds.periodDate} = ${asOfDate})
      OR (${rhythmNeeds.period} = 'week' AND ${rhythmNeeds.periodDate} <= ${asOfDate} AND ${rhythmNeeds.periodDate}::date + 6 >= ${asOfDate}::date))`,
  ));

  // Build a per-rhythm+date exhaustion/cooldown map so a new step doesn't get fresh attempts.
  const rhythmDayKey = (rhythmId: string, periodDate: string) => `${rhythmId}:${periodDate}`;
  const maxAttempts = new Map<string, number>();
  const latestRanAt = new Map<string, Date | null>();
  for (const r of rows) {
    const k = rhythmDayKey(r.rhythmId, r.periodDate);
    maxAttempts.set(k, Math.max(maxAttempts.get(k) ?? 0, r.reviewAttempts ?? 0));
    const prev = latestRanAt.get(k);
    if (!prev || (r.reviewRanAt && r.reviewRanAt > prev)) latestRanAt.set(k, r.reviewRanAt);
  }

  const nowMs = now.getTime();
  const result: { id: string; rhythmId: string; periodDate: string; stepId: string }[] = [];
  const seen = new Set<string>(); // one result per rhythm+day
  for (const r of rows) {
    if (!r.stepId) continue;
    const k = rhythmDayKey(r.rhythmId, r.periodDate);
    if (seen.has(k)) continue;
    // Exhausted for this rhythm+day?
    if ((maxAttempts.get(k) ?? 0) >= MAX_REVIEW_ATTEMPTS) continue;
    // Cooldown for this rhythm+day?
    const ran = latestRanAt.get(k);
    if (ran && ran > cooldownCutoff) continue;
    // #465 N16: skip dropped steps.
    const [stepRow] = await db.select({ status: memoryEntries.status }).from(memoryEntries).where(eq(memoryEntries.id, r.stepId)).limit(1);
    if (stepRow?.status === "dropped") continue;
    // #465 F11: skip steps whose commitment is paused.
    if (r.stepId) {
      const [stepDetail] = await db.select({ commitmentId: memoryEntryAccountability.commitmentId })
        .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, r.stepId)).limit(1);
      if (stepDetail?.commitmentId) {
        const [cRow] = await db.select({ status: memoryEntries.status })
          .from(memoryEntries).where(eq(memoryEntries.id, stepDetail.commitmentId)).limit(1);
        if (cRow?.status === "paused") continue;
      }
    }
    if (await isRhythmNeedMet(db, testerId, r.stepId)) continue;
    const times = r.expectedWorkTimes ?? [];
    // #465 N20: for weekly steps, the text is due on the planned day, not the period's Monday.
    const dueDate = (r.period === "week" && r.plannedDay) ? r.plannedDay : r.periodDate;
    let due: boolean;
    if (times.length === 0) {
      const endDate = r.period === "week" ? (r.plannedDay ?? addDays(r.periodDate, 6)) : dueDate;
      due = nowMs >= zonedTime(endDate, "23:59", timeZone).getTime();
    } else {
      due = times.some((t) => nowMs >= zonedTime(dueDate, t, timeZone).getTime());
    }
    // #465 N20: a weekly step's text isn't due before its planned day.
    if (r.period === "week" && r.plannedDay && r.plannedDay > asOfDate) due = false;
    if (!due) continue;
    seen.add(k);
    result.push({ id: r.id, rhythmId: r.rhythmId, periodDate: r.periodDate, stepId: r.stepId });
  }
  return result;
}

/**
 * Unmet silence needs — eligible when reviewedFor differs from the current key.
 * Derives "unmet" via isSilenceUnmet (one join query).
 */
export async function unmetSilenceNeeds(
  db: Db, testerId: string, asOfDate: string, now: Date, timeZone: string,
): Promise<{ commitmentId: string; id: string }[]> {
  const cooldownCutoff = new Date(now.getTime() - REVIEW_RETRY_MS);
  const rows = await db.select({
    commitmentId: silenceNeeds.commitmentId, id: silenceNeeds.id,
    reviewedFor: silenceNeeds.reviewedFor,
    reviewAttempts: silenceNeeds.reviewAttempts,
    lastReviewAt: silenceNeeds.lastReviewAt,
    attemptedForKey: silenceNeeds.attemptedForKey,
  }).from(silenceNeeds).where(and(
    eq(silenceNeeds.testerId, testerId),
    isNull(silenceNeeds.declinedReason),
  ));

  const result: { commitmentId: string; id: string }[] = [];
  for (const r of rows) {
    const key = await silenceKey(db, r.commitmentId, asOfDate);
    // Already successfully reviewed for this key
    if (r.reviewedFor === key) continue;
    // #465 F17: reset attempts only when the key actually changed from what was last attempted.
    // Without this, a failing planner runs every 15 minutes forever (96 runs in 24h).
    if (r.attemptedForKey !== key) {
      // Key changed: reset attempts
      await db.update(silenceNeeds).set({ reviewAttempts: 0, lastReviewAt: null, attemptedForKey: key }).where(eq(silenceNeeds.id, r.id));
      r.reviewAttempts = 0;
      r.lastReviewAt = null;
    }
    // Exhausted for this key: skip
    if (r.reviewAttempts >= MAX_REVIEW_ATTEMPTS) continue;
    // Cooldown: skip if attempted recently
    if (r.lastReviewAt && r.lastReviewAt > cooldownCutoff) continue;
    if (await isSilenceUnmet(db, testerId, r.commitmentId, asOfDate, timeZone)) {
      result.push({ commitmentId: r.commitmentId, id: r.id });
    }
  }
  return result;
}

/**
 * Mark a rhythm need as successfully reviewed (planner "ran"). Burns the attempt for ALL rows
 * with the same rhythm+periodDate, so a new step for the same rhythm+day doesn't get fresh attempts.
 */
export async function markRhythmNeedReviewed(db: Db, needId: string, now: Date): Promise<void> {
  // Find the rhythm+periodDate for this need, then mark all rows for that combination
  const [need] = await db.select({ rhythmId: rhythmNeeds.rhythmId, periodDate: rhythmNeeds.periodDate })
    .from(rhythmNeeds).where(eq(rhythmNeeds.id, needId)).limit(1);
  if (!need) return;
  await db.update(rhythmNeeds)
    .set({ reviewRanAt: now, reviewAttempts: MAX_REVIEW_ATTEMPTS })
    .where(and(eq(rhythmNeeds.rhythmId, need.rhythmId), eq(rhythmNeeds.periodDate, need.periodDate)));
}

/**
 * Record a failed planner attempt on a rhythm need. Marks ALL rows for the same rhythm+periodDate.
 * Returns true when exhausted (>= MAX_REVIEW_ATTEMPTS).
 */
export async function markRhythmNeedFailed(db: Db, needId: string, now: Date): Promise<boolean> {
  const [need] = await db.select({ rhythmId: rhythmNeeds.rhythmId, periodDate: rhythmNeeds.periodDate })
    .from(rhythmNeeds).where(eq(rhythmNeeds.id, needId)).limit(1);
  if (!need) return false;
  const rows = await db.update(rhythmNeeds)
    .set({ reviewRanAt: now, reviewAttempts: sql`${rhythmNeeds.reviewAttempts} + 1` })
    .where(and(eq(rhythmNeeds.rhythmId, need.rhythmId), eq(rhythmNeeds.periodDate, need.periodDate)))
    .returning({ reviewAttempts: rhythmNeeds.reviewAttempts });
  return rows.some((r) => (r.reviewAttempts ?? 0) >= MAX_REVIEW_ATTEMPTS);
}

/** Mark a silence need as successfully reviewed for the current milestone key. */
export async function markSilenceNeedReviewed(db: Db, needId: string, commitmentId: string, asOfDate: string): Promise<void> {
  const key = await silenceKey(db, commitmentId, asOfDate);
  await db.update(silenceNeeds).set({ reviewedFor: key, lastReviewAt: new Date(), reviewAttempts: MAX_REVIEW_ATTEMPTS }).where(eq(silenceNeeds.id, needId));
}

/** Record a failed planner attempt on a silence need. Returns true when exhausted. */
export async function markSilenceNeedFailed(db: Db, needId: string, now: Date): Promise<boolean> {
  const [row] = await db.update(silenceNeeds)
    .set({ lastReviewAt: now, reviewAttempts: sql`${silenceNeeds.reviewAttempts} + 1` })
    .where(eq(silenceNeeds.id, needId))
    .returning({ reviewAttempts: silenceNeeds.reviewAttempts });
  return (row?.reviewAttempts ?? 0) >= MAX_REVIEW_ATTEMPTS;
}
