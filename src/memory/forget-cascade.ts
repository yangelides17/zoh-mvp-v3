/**
 * #444: what forgetting a log or a milestone does to the things that leaned on it.
 *
 * - A log that was a judgment's only evidence: the step reopens for the next planning pass.
 * - A log that closed a milestone: the milestone reopens.
 * - A milestone: treated like drop_milestone. Its commitment's route_version is bumped; its logs
 *   and steps are kept, with the milestone link cleared (the foreign keys do that on delete).
 *
 * The forgotten entries are gone by the time anything can be reopened, and the database clears
 * their links as they go, so what depends on them is collected first and applied after.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability } from "../db/schema.js";
import { entryRef } from "./store.js";

export interface ForgetCascade {
  /** Commitments that lose a milestone. */
  commitmentIds: string[];
  /** Milestones closed by a log that is about to be forgotten. */
  milestoneIds: string[];
}

/** Before the delete: which commitments lose a milestone, and which milestones lose their closing log. */
export async function collectForgetCascade(db: Db, testerId: string, entryIds: string[]): Promise<ForgetCascade> {
  if (entryIds.length === 0) return { commitmentIds: [], milestoneIds: [] };
  const milestones = await db
    .select({ commitmentId: memoryEntryAccountability.commitmentId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.testerId, testerId), eq(memoryEntries.type, "milestone"), inArray(memoryEntries.id, entryIds)));
  const closed = await db
    .select({ entryId: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .where(and(eq(memoryEntryAccountability.testerId, testerId), inArray(memoryEntryAccountability.closedByLogId, entryIds)));
  return {
    commitmentIds: [...new Set(milestones.map((m) => m.commitmentId).filter((id): id is string => !!id))],
    milestoneIds: closed.map((m) => m.entryId).filter((id) => !entryIds.includes(id)),
  };
}

/** After the delete: bump routes, reopen milestones, and reopen steps whose judgment has no evidence left. */
export async function applyForgetCascade(db: Db, testerId: string, entryIds: string[], cascade: ForgetCascade, at: Date): Promise<string[]> {
  const reopened: string[] = [];

  if (cascade.commitmentIds.length) {
    await db.update(memoryEntryAccountability)
      .set({ routeVersion: sql`coalesce(${memoryEntryAccountability.routeVersion}, 0) + 1` })
      .where(inArray(memoryEntryAccountability.entryId, cascade.commitmentIds));
  }

  for (const milestoneId of cascade.milestoneIds) {
    const [milestone] = await db.update(memoryEntries).set({ status: "open", updatedAt: at })
      .where(eq(memoryEntries.id, milestoneId)).returning({ id: memoryEntries.id });
    if (!milestone) continue; // forgotten along with its log (a whole page)
    await db.update(memoryEntryAccountability).set({ closedByLogId: null, closedOn: null }).where(eq(memoryEntryAccountability.entryId, milestoneId));
    reopened.push(`milestone ${entryRef(milestoneId)}`);
  }

  if (entryIds.length === 0) return reopened;
  const judgments = await db
    .select({ entryId: memoryEntryAccountability.entryId, stepId: memoryEntryAccountability.judgmentStepId, logIds: memoryEntryAccountability.verdictLogIds })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.testerId, testerId), eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current")));
  for (const j of judgments) {
    const logIds = j.logIds ?? [];
    if (!logIds.some((id) => entryIds.includes(id))) continue;
    const left = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(inArray(memoryEntries.id, logIds)).limit(1);
    if (left.length) continue;
    await db.delete(memoryEntries).where(eq(memoryEntries.id, j.entryId));
    if (!j.stepId) continue;
    await db.update(memoryEntries).set({ status: "open", updatedAt: at }).where(eq(memoryEntries.id, j.stepId));
    reopened.push(`step ${entryRef(j.stepId)}`);
  }
  return reopened;
}
