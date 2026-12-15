import { and, asc, eq, isNotNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { plans, stepDays, testerGoals, type Plan, type StepDay, type TesterGoal } from "../db/schema.js";
import { hitRate, streakRuns, type HitRate, type StreakRun } from "../tracker/streak.js";

/**
 * A tester's goals (spec: GitHub issue "Step log and next step"). `testers.goal_slug` is the focus
 * goal; `tester_goals` keeps every goal with its role and settings. Only the focus is live: a
 * "maintenance" row left from before #357 is read as not live.
 */

export async function loadTesterGoals(db: Db, testerId: string): Promise<TesterGoal[]> {
  return db.select().from(testerGoals).where(eq(testerGoals.testerId, testerId)).orderBy(asc(testerGoals.createdAt));
}

/** One goal's locked plan versions and its closed step days through `through`, oldest first. */
export async function loadGoalDays(
  db: Db,
  testerId: string,
  goalSlug: string,
  through: string,
): Promise<{ days: StepDay[]; plans: Plan[] }> {
  const goalPlans = await db
    .select()
    .from(plans)
    .where(and(eq(plans.testerId, testerId), eq(plans.goalSlug, goalSlug), eq(plans.status, "locked")))
    .orderBy(asc(plans.version));
  const rows = await db
    .select({ day: stepDays })
    .from(stepDays)
    .innerJoin(plans, eq(plans.id, stepDays.planId))
    .where(and(eq(stepDays.testerId, testerId), eq(plans.goalSlug, goalSlug), isNotNull(stepDays.status), lte(stepDays.date, through)))
    .orderBy(asc(stepDays.date));
  return { days: rows.map((r) => r.day), plans: goalPlans };
}

export interface GoalMetrics {
  goalSlug: string;
  /** The streak still going, if any. */
  current?: StreakRun;
  /** Earlier streaks, oldest first. */
  past: StreakRun[];
  hitRate: HitRate;
}

/** A focus (or dropped) goal's streaks and hit rate from its step days, through `through`. */
export async function goalMetrics(db: Db, testerId: string, goalSlug: string, through: string): Promise<GoalMetrics> {
  const { days, plans: goalPlans } = await loadGoalDays(db, testerId, goalSlug, through);
  return { goalSlug, ...streakRuns(days, goalPlans), hitRate: hitRate(days, goalPlans) };
}
