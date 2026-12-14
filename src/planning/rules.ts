/**
 * #442: Pre-milestone default rules and scoped rule management.
 *
 * For route-only commitments, two default rules per commitment anchored to
 * "the current milestone's date":
 * 1. Progress check at offset -3 days
 * 2. Progress check on the milestone date
 *
 * As milestones close, "the current milestone" advances automatically.
 * Scoped rules stop when the commitment ends.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, type Rule, type WindowType } from "../db/schema.js";

/**
 * Create the two default pre-milestone rules for a route-only commitment.
 * Called when a commitment is created with milestones but no rhythm.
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

  // Rule 1: Progress check 3 days before milestone date
  await db.insert(rules).values({
    testerId,
    title: "Pre-milestone check",
    guidance: "Check in on progress toward the current milestone. Ask how it's going and whether they need anything.",
    days: "every_day" as unknown as string | string[],
    window: { from: "09:00", to: "20:00" } as unknown as { from: string; to: string },
    required: false,
    phase: "active",
    windowType: "relative_milestone" as WindowType,
    daySemantics: null,
    scope: commitmentId,
  });

  // Rule 2: Progress check on the milestone date
  await db.insert(rules).values({
    testerId,
    title: "Milestone day check",
    guidance: "Today is the milestone date. Check whether they reached it, and celebrate or adjust.",
    days: "every_day" as unknown as string | string[],
    window: { from: "09:00", to: "20:00" } as unknown as { from: string; to: string },
    required: false,
    phase: "active",
    windowType: "relative_milestone" as WindowType,
    daySemantics: null,
    scope: commitmentId,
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
