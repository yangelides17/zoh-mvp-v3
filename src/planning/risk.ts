/**
 * #442: Mechanical route facts, stall signal, and pattern detection.
 *
 * Code computes facts; the model decides whether the route is at risk.
 * Pattern detection (>3 excused in 7 days) queues for founder review.
 */

import { and, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  type Tester,
} from "../db/schema.js";
import { computePatterns, checkStallSignal, type PatternCounts, type StallSignal } from "../memory/views.js";
import { getActiveGoalPages } from "../memory/views.js";
import { getCommitmentsForGoal, getCurrentMilestone } from "../memory/milestone-tools.js";
import { alertFailure } from "../console/alerts.js";
import { addDays, serviceDate } from "../time.js";

/** Mechanical route facts for one commitment (shown to the model, not a decision). */
export interface RouteFacts {
  commitmentId: string;
  milestoneText: string | null;
  amountDone: number | null;
  amountTarget: number | null;
  amountLabel: string | null;
  measureDirection: string | null;
  daysLeft: number | null;
  recentPace7d: number | null;
}

/** Compute mechanical route facts for all active commitments of a tester. */
export async function computeRouteFacts(
  db: Db,
  testerId: string,
  asOfDate: string,
): Promise<RouteFacts[]> {
  const goalPages = await getActiveGoalPages(db, testerId, asOfDate);
  const facts: RouteFacts[] = [];

  for (const gp of goalPages) {
    const commitments = await getCommitmentsForGoal(db, gp.id);
    for (const c of commitments) {
      if (c.entry.status !== "open") continue;
      const ms = await getCurrentMilestone(db, c.entry.id);
      if (!ms) {
        facts.push({ commitmentId: c.entry.id, milestoneText: null, amountDone: null, amountTarget: null, amountLabel: null, measureDirection: null, daysLeft: null, recentPace7d: null });
        continue;
      }

      let amountDone: number | null = null;
      let amountTarget: number | null = null;
      let amountLabel: string | null = null;
      let recentPace7d: number | null = null;

      if (ms.detail.measureType && ms.detail.measureAmount) {
        amountTarget = parseFloat(ms.detail.measureAmount);
        amountLabel = ms.detail.measureLabel;
        const isThreshold = ms.detail.measureType === "threshold";
        const lowerIsBetter = ms.detail.measureDirection === "lower";

        // Fetch logs toward this milestone
        const logs = await db
          .select({ val: memoryEntryAccountability.amountValue, when: memoryEntries.when })
          .from(memoryEntries)
          .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
          .where(
            and(
              eq(memoryEntries.type, "log"),
              eq(memoryEntryAccountability.logMilestoneId, ms.entry.id),
              eq(memoryEntryAccountability.amountLabel, ms.detail.measureLabel!),
            ),
          );

        if (isThreshold) {
          // F25: threshold — use the best value (best = closest to target direction)
          // null when nothing is logged yet (not 0, which would look finished for lower-is-better)
          const values = logs.map((l) => parseFloat(l.val ?? "0"));
          if (values.length > 0) {
            amountDone = lowerIsBetter ? Math.min(...values) : Math.max(...values);
          } else {
            amountDone = null;
          }
        } else {
          // total — sum all logs
          amountDone = logs.reduce((s, l) => s + parseFloat(l.val ?? "0"), 0);
        }

        // 7-day pace
        const weekAgo = addDays(asOfDate, -7);
        const recentLogs = logs.filter((l) => (l.when ?? "") >= weekAgo);
        if (isThreshold) {
          // F25: threshold — best recent value
          const recentValues = recentLogs.map((l) => parseFloat(l.val ?? "0"));
          recentPace7d = recentValues.length > 0
            ? (lowerIsBetter ? Math.min(...recentValues) : Math.max(...recentValues))
            : null;
        } else {
          recentPace7d = recentLogs.reduce((s, l) => s + parseFloat(l.val ?? "0"), 0);
        }
      }

      let daysLeft: number | null = null;
      if (ms.detail.byDate) {
        const today = new Date(asOfDate);
        const target = new Date(ms.detail.byDate);
        daysLeft = Math.ceil((target.getTime() - today.getTime()) / 86_400_000);
      }

      facts.push({
        commitmentId: c.entry.id,
        milestoneText: ms.entry.text,
        amountDone, amountTarget, amountLabel, measureDirection: ms.detail.measureDirection ?? null, daysLeft, recentPace7d,
      });
    }
  }
  return facts;
}

/** Check for unusual patterns and queue founder review if needed. */
export async function checkPatterns(
  db: Db,
  tester: Tester,
  asOfDate: string,
  now: Date,
): Promise<void> {
  const goalPages = await getActiveGoalPages(db, tester.id, asOfDate);
  for (const gp of goalPages) {
    const patterns = await computePatterns(db, gp.id, asOfDate);
    // >3 excused in 7 days → founder review queue
    if (patterns.excused7d > 3) {
      await alertFailure(
        db,
        tester.id,
        `Unusual pattern on "${gp.title}": ${patterns.excused7d} excused in the last 7 days. Check if the rhythm needs adjusting.`,
        now,
      );
    }
  }
}
