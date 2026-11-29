/**
 * #261: situation brief — the planner's forward-looking read of what's going on.
 * ~150 words, every claim citing its refs, stamped with its time.
 * Built from sources, never from the previous brief.
 * Passed through the same Haiku sensitive check as memory.
 */

import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { plannerBriefs, type PlannerBrief, type PlannerTrigger } from "../db/schema.js";

export interface WriteBriefInput {
  testerId: string;
  brief: string;
  refs: Record<string, string>;
  runId: string;
  costUsd?: string;
  trigger?: PlannerTrigger;
  at: Date;
}

/** Save a new situation brief. */
export async function writeBrief(db: Db, input: WriteBriefInput): Promise<PlannerBrief> {
  const [row] = await db
    .insert(plannerBriefs)
    .values({
      testerId: input.testerId,
      at: input.at,
      brief: input.brief,
      refs: input.refs,
      runId: input.runId,
      costUsd: input.costUsd,
      trigger: input.trigger ?? null,
      createdAt: input.at,
    })
    .returning();
  return row!;
}

/** The newest brief for a tester. */
export async function currentBrief(db: Db, testerId: string): Promise<PlannerBrief | undefined> {
  const [row] = await db
    .select()
    .from(plannerBriefs)
    .where(eq(plannerBriefs.testerId, testerId))
    .orderBy(desc(plannerBriefs.at))
    .limit(1);
  return row;
}

/** All briefs for a tester, newest first (for the console). */
export async function briefHistory(db: Db, testerId: string, limit = 10): Promise<PlannerBrief[]> {
  return db
    .select()
    .from(plannerBriefs)
    .where(eq(plannerBriefs.testerId, testerId))
    .orderBy(desc(plannerBriefs.at))
    .limit(limit);
}

/** Format a brief for display (stamped with its time). */
export function formatBrief(brief: PlannerBrief): string {
  return `[Situation brief as of ${brief.at.toISOString()}]\n${brief.brief}`;
}
