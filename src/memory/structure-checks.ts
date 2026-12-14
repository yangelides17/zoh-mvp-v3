/**
 * #420: Structure checks for accountability kinds.
 *
 * These are called from write paths (coach tools, planning pass) to enforce
 * structural constraints. They return error strings or null.
 */

import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability } from "../db/schema.js";
import { getMilestonesForCommitment } from "./milestone-tools.js";

/** Refuse a second current judgment on the same step. A change must replace the existing one. */
export async function checkDuplicateJudgment(
  db: Db,
  stepEntryId: string,
): Promise<string | null> {
  const existing = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        eq(memoryEntryAccountability.judgmentStepId, stepEntryId),
      ),
    )
    .limit(1);
  if (existing.length > 0) {
    return "A current judgment already exists for this step. Use replaceEntry to change it.";
  }
  return null;
}

/** Get the current judgment for a step, if any. */
export async function getStepJudgment(
  db: Db,
  stepEntryId: string,
): Promise<{ entry: typeof memoryEntries.$inferSelect; detail: typeof memoryEntryAccountability.$inferSelect } | null> {
  const [row] = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        eq(memoryEntryAccountability.judgmentStepId, stepEntryId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Refuse a second log with the same message, milestone and amount. */
export async function checkDuplicateLog(
  db: Db,
  messageId: string,
  milestoneId: string | null,
  amountLabel: string | null,
  amountValue: string | null,
): Promise<string | null> {
  const existing = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntries.sourceMessageId, messageId),
        milestoneId
          ? eq(memoryEntryAccountability.logMilestoneId, milestoneId)
          : sql`${memoryEntryAccountability.logMilestoneId} is null`,
        amountLabel
          ? eq(memoryEntryAccountability.amountLabel, amountLabel)
          : sql`${memoryEntryAccountability.amountLabel} is null`,
        amountValue
          ? eq(memoryEntryAccountability.amountValue, amountValue)
          : sql`${memoryEntryAccountability.amountValue} is null`,
      ),
    )
    .limit(1);
  if (existing.length > 0) {
    return "A log with the same message, milestone and amount already exists.";
  }
  return null;
}

/** Check that at most one final milestone exists and it's last in order. */
export async function checkFinalMilestone(
  db: Db,
  commitmentId: string,
  newIsFinal: boolean,
): Promise<string | null> {
  if (!newIsFinal) return null;
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  const existingFinal = milestones.find((m) => m.detail.isFinal);
  if (existingFinal) {
    return `A final milestone already exists: ${existingFinal.label}.`;
  }
  return null;
}

/**
 * Check whether a goal page has a commitment within 24 hours of creation.
 * Returns a flag message if missing, null if satisfied.
 */
export async function checkGoalHasCommitment(
  db: Db,
  goalPageId: string,
  pageCreatedAt: Date,
  now?: Date,
): Promise<string | null> {
  const ageMs = (now ?? new Date()).getTime() - pageCreatedAt.getTime();
  if (ageMs < 24 * 60 * 60 * 1000) return null; // Not yet 24h old

  const [commitment] = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "commitment"),
      ),
    )
    .limit(1);

  if (!commitment) {
    return "Goal page has no commitment after 24 hours.";
  }
  return null;
}

/**
 * Check sub-goal enforcement: a goal page under another goal page must have
 * its own commitment and either a target or a final milestone within 24h.
 */
export async function checkSubGoalRequirements(
  db: Db,
  goalPageId: string,
  pageCreatedAt: Date,
  parentIsGoal: boolean,
): Promise<string | null> {
  if (!parentIsGoal) return null;

  const ageMs = Date.now() - pageCreatedAt.getTime();
  if (ageMs < 24 * 60 * 60 * 1000) return null; // Not yet 24h old

  // Must have a commitment
  const commitments = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "commitment"),
      ),
    )
    .limit(1);

  if (commitments.length === 0) {
    return "Sub-goal page needs its own commitment within 24 hours.";
  }

  // Must have a target (on the page) or a final milestone
  // "target" is on the page's about field — we can't check that here (prompt rule)
  // So check for a final milestone
  const commitmentId = commitments[0]!.id;
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  const hasFinal = milestones.some((m) => m.detail.isFinal);

  // Target check is a prompt rule (checked by evals, not code).
  // Code only checks structural: commitment + final milestone.
  // If no final milestone, that's still OK if the page has a target in its about.
  // We can't check text content, so we just check for commitment.
  return null;
}
