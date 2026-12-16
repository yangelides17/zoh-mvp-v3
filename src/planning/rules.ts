/**
 * #442: Pre-milestone default rules and scoped rule management.
 *
 * For route-only commitments, two default rules per commitment anchored to
 * "the current milestone's date":
 * 1. Progress check at offset -3 days (offsetDays = -3)
 * 2. Progress check on the milestone date (offsetDays = 0)
 *
 * The dispatcher resolves the current milestone's by_date at dispatch time
 * and fires the rule only on the offset day.
 *
 * Scoped rules stop when the commitment ends.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, type WindowType } from "../db/schema.js";
import { getCurrentMilestone } from "../memory/milestone-tools.js";
import { addDays } from "../time.js";

/**
 * Create the two default pre-milestone rules for a route-only commitment.
 * Called when a commitment gets milestones (from insertMilestone or the planning pass).
 */
export async function createPreMilestoneRules(
  db: Db,
  testerId: string,
  commitmentId: string,
): Promise<void> {
  // Check if rules already exist for this commitment scope
  const existing = await db
    .select({ id: rules.id })
    .from(rules)
    .where(and(eq(rules.testerId, testerId), eq(rules.scope, commitmentId), eq(rules.active, true)))
    .limit(1);
  if (existing.length > 0) return;

  const ruleBase = {
    testerId,
    days: "every_day" as unknown as string | string[],
    window: { from: "09:00", to: "20:00" } as unknown as { from: string; to: string },
    required: false,
    phase: "active" as const,
    windowType: "relative_milestone" as WindowType,
    daySemantics: null,
    scope: commitmentId,
  };

  // Rule 1: Progress check 3 days before milestone date
  await db.insert(rules).values({
    ...ruleBase,
    title: "Pre-milestone check",
    guidance: "Check in on progress toward the current milestone. Ask how it's going and whether they need anything.",
    offsetDays: -3,
  });

  // Rule 2: Progress check on the milestone date
  await db.insert(rules).values({
    ...ruleBase,
    title: "Milestone day check",
    guidance: "Today is the milestone date. Check whether they reached it, and celebrate or adjust.",
    offsetDays: 0,
  });
}

/**
 * Stop scoped rules when a commitment ends (done, dropped, or forgotten).
 */
export async function stopScopedRules(
  db: Db,
  testerId: string,
  commitmentId: string,
  now: Date,
): Promise<number> {
  const scoped = await db
    .select({ id: rules.id })
    .from(rules)
    .where(and(eq(rules.testerId, testerId), eq(rules.scope, commitmentId), eq(rules.active, true)));

  for (const r of scoped) {
    await db.update(rules).set({ active: false, updatedAt: now }).where(eq(rules.id, r.id));
  }
  return scoped.length;
}

/**
 * Resolve a relative_milestone rule to a local date for dispatch.
 * Returns the date the rule should fire, or null if the milestone has no date
 * (the rule is skipped when the current milestone is undated).
 */
export async function resolveMilestoneRuleDate(
  db: Db,
  commitmentId: string,
  offsetDays: number,
): Promise<string | null> {
  const milestone = await getCurrentMilestone(db, commitmentId);
  if (!milestone?.detail.byDate) return null;
  return addDays(milestone.detail.byDate, offsetDays);
}

/**
 * Check if a relative_milestone rule should fire today.
 * Returns false when the commitment is paused (#443).
 */
export async function milestoneRuleFiresOn(
  db: Db,
  commitmentId: string,
  offsetDays: number,
  today: string,
): Promise<boolean> {
  // #443: paused commitments don't fire rules
  const { memoryEntries } = await import("../db/schema.js");
  const [entry] = await db.select({ status: memoryEntries.status }).from(memoryEntries)
    .where(eq(memoryEntries.id, commitmentId)).limit(1);
  if (entry?.status === "paused") return false;

  const fireDate = await resolveMilestoneRuleDate(db, commitmentId, offsetDays);
  return fireDate === today;
}
