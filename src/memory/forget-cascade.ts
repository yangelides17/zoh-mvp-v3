/**
 * #444: Forget cascade for logs and milestones.
 *
 * When a log is forgotten:
 * - If it was the sole evidence for a step's judgment → reopen the step (delete the judgment)
 * - If it was the log that closed a milestone (closed_by_log_id) → reopen the milestone
 *
 * When a milestone is forgotten:
 * - Treat like drop_milestone: bump route_version, null the milestone link on its logs and steps
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability } from "../db/schema.js";
import { entryRef } from "./store.js";

/**
 * After logs are deleted by the forget tool, check if any step lost its sole evidence
 * or any milestone lost its closing log. Reopen them.
 */
export async function reopenAfterForgottenLogs(
  db: Db, testerId: string, forgottenEntryIds: string[], at: Date,
): Promise<string[]> {
  const reopened: string[] = [];

  for (const entryId of forgottenEntryIds) {
    // 1. Check if this was a log that was a step's sole evidence
    // Find judgments that referenced this log in their verdictLogIds
    const judgments = await db
      .select({ entryId: memoryEntryAccountability.entryId, stepId: memoryEntryAccountability.judgmentStepId, logIds: memoryEntryAccountability.verdictLogIds })
      .from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(
        eq(memoryEntryAccountability.testerId, testerId),
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
      ));

    for (const j of judgments) {
      if (!j.logIds?.includes(entryId)) continue;
      // Check if any of the remaining logs still exist
      const remaining = (j.logIds ?? []).filter((id) => id !== entryId && !forgottenEntryIds.includes(id));
      const existingLogs = remaining.length > 0
        ? await db.select({ id: memoryEntries.id }).from(memoryEntries).where(inArray(memoryEntries.id, remaining)).limit(1)
        : [];
      if (existingLogs.length === 0) {
        // No remaining evidence — reopen the step and delete the judgment
        if (j.stepId) {
          await db.update(memoryEntries).set({ status: "open", updatedAt: at }).where(eq(memoryEntries.id, j.stepId));
          reopened.push(`step ${entryRef(j.stepId)}`);
        }
        await db.delete(memoryEntries).where(eq(memoryEntries.id, j.entryId));
      }
    }

    // 2. Check if this was the log that closed a milestone (closed_by_log_id)
    const milestones = await db
      .select({ entryId: memoryEntryAccountability.entryId })
      .from(memoryEntryAccountability)
      .where(and(
        eq(memoryEntryAccountability.testerId, testerId),
        eq(memoryEntryAccountability.closedByLogId, entryId),
      ));

    for (const ms of milestones) {
      // Reopen the milestone: set status back to open, clear closed fields
      await db.update(memoryEntries).set({ status: "open", updatedAt: at }).where(eq(memoryEntries.id, ms.entryId));
      await db.update(memoryEntryAccountability).set({ closedByLogId: null, closedOn: null }).where(eq(memoryEntryAccountability.entryId, ms.entryId));
      reopened.push(`milestone ${entryRef(ms.entryId)}`);
    }
  }

  return reopened;
}

/**
 * #444 correction 3: Forgetting a milestone is treated like drop_milestone.
 * Bump route_version, null the milestone link on its logs and steps, keep them.
 */
export async function forgetMilestoneCascade(
  db: Db, testerId: string, milestoneEntryId: string, at: Date,
): Promise<void> {
  // Get the milestone's commitment to bump route_version
  const [detail] = await db.select({ commitmentId: memoryEntryAccountability.commitmentId })
    .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, milestoneEntryId)).limit(1);

  if (detail?.commitmentId) {
    // Bump route_version on the commitment
    const [cDetail] = await db.select({ routeVersion: memoryEntryAccountability.routeVersion })
      .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, detail.commitmentId)).limit(1);
    if (cDetail) {
      await db.update(memoryEntryAccountability)
        .set({ routeVersion: (cDetail.routeVersion ?? 0) + 1 })
        .where(eq(memoryEntryAccountability.entryId, detail.commitmentId));
    }
  }

  // Null the milestone link on logs that pointed at this milestone
  await db.update(memoryEntryAccountability)
    .set({ logMilestoneId: null })
    .where(eq(memoryEntryAccountability.logMilestoneId, milestoneEntryId));

  // Null the milestone link on steps that pointed at this milestone
  await db.update(memoryEntryAccountability)
    .set({ milestoneId: null })
    .where(eq(memoryEntryAccountability.milestoneId, milestoneEntryId));
}
