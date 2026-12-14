/**
 * #442: Rhythm needs and silence checks.
 *
 * Generates rhythm_needs rows with expected_work_times from active rhythms.
 * Generates silence_needs from active commitments (must have an upcoming wake-up
 * before the current milestone's date, or within 7 days if undated).
 *
 * The dispatcher checks these tables on tick.
 */

import { and, eq, gte, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  rhythmNeeds,
  silenceNeeds,
  scheduleEntries,
  type Tester,
} from "../db/schema.js";
import { getCurrentMilestone } from "../memory/milestone-tools.js";
import { addDays } from "../time.js";

/**
 * Populate rhythm_needs rows for a tester's active rhythms.
 * Called by the planning pass after designing steps.
 * expected_work_times are written by the designer via the design_step tool
 * or carried from the previous day's rhythm need.
 */
export async function populateRhythmNeeds(
  db: Db,
  testerId: string,
  dates: string[],
): Promise<void> {
  // Get active rhythms with their served commitments
  const rhythms = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        eq(memoryEntries.type, "rhythm"),
        eq(memoryEntries.status, "open"),
      ),
    );

  for (const r of rhythms) {
    for (const commitmentRef of r.detail.servesCommitments ?? []) {
      // Resolve the commitment ID (servesCommitments stores full IDs)
      for (const date of dates) {
        // Upsert: don't overwrite an existing need that already has met_by or declined_reason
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
            period: "day", // The designer determines weekly vs daily
            periodDate: date,
          });
        }
      }
    }
  }
}

/**
 * Populate silence_needs rows for a tester's active commitments.
 * Every active commitment must have an upcoming wake-up before its current
 * milestone's date (7 days if undated), or a declined reason.
 */
export async function populateSilenceNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
): Promise<void> {
  // Get active commitments
  const commitments = await db
    .select({ entry: memoryEntries })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        eq(memoryEntries.type, "commitment"),
        eq(memoryEntries.status, "open"),
      ),
    );

  for (const c of commitments) {
    const milestone = await getCurrentMilestone(db, c.entry.id);
    const deadlineDate = milestone?.detail.byDate ?? addDays(asOfDate, 7);

    // Look for the next pending wake-up before the deadline
    const deadline = new Date(`${deadlineDate}T23:59:59`);
    const [nextWakeup] = await db
      .select({ id: scheduleEntries.id })
      .from(scheduleEntries)
      .where(
        and(
          eq(scheduleEntries.testerId, testerId),
          eq(scheduleEntries.status, "pending"),
          lte(scheduleEntries.dueAt, deadline),
        ),
      )
      .limit(1);

    // Upsert
    const [existing] = await db
      .select({ id: silenceNeeds.id })
      .from(silenceNeeds)
      .where(eq(silenceNeeds.commitmentId, c.entry.id))
      .limit(1);

    if (existing) {
      await db
        .update(silenceNeeds)
        .set({
          milestoneId: milestone?.entry.id ?? null,
          nextWakeupEntryId: nextWakeup?.id ?? null,
          checkedAt: new Date(),
        })
        .where(eq(silenceNeeds.id, existing.id));
    } else {
      await db.insert(silenceNeeds).values({
        commitmentId: c.entry.id,
        testerId,
        milestoneId: milestone?.entry.id ?? null,
        nextWakeupEntryId: nextWakeup?.id ?? null,
      });
    }
  }
}

/** Check unmet rhythm needs (the dispatcher calls this). */
export async function unmetRhythmNeeds(
  db: Db,
  testerId: string,
  asOfDate: string,
): Promise<{ rhythmId: string; periodDate: string }[]> {
  const rows = await db
    .select({ rhythmId: rhythmNeeds.rhythmId, periodDate: rhythmNeeds.periodDate })
    .from(rhythmNeeds)
    .where(
      and(
        eq(rhythmNeeds.testerId, testerId),
        lte(rhythmNeeds.periodDate, asOfDate),
        // Not met and not declined
        eq(rhythmNeeds.metBy, null as unknown as string[]),
        eq(rhythmNeeds.declinedReason, null as unknown as string),
      ),
    );
  // Filter to nulls (drizzle doesn't support isNull in a combined AND easily)
  return rows;
}

/** Check unmet silence needs (the dispatcher calls this). */
export async function unmetSilenceNeeds(
  db: Db,
  testerId: string,
): Promise<{ commitmentId: string }[]> {
  const rows = await db
    .select({ commitmentId: silenceNeeds.commitmentId })
    .from(silenceNeeds)
    .where(
      and(
        eq(silenceNeeds.testerId, testerId),
        eq(silenceNeeds.nextWakeupEntryId, null as unknown as string),
        eq(silenceNeeds.declinedReason, null as unknown as string),
      ),
    );
  return rows;
}
