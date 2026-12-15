/**
 * Mechanical checks run after each simulated day.
 * Catches bugs, doubled texts, quiet-hours violations, and impossible states.
 */

import { and, eq, gte, lte, sql, count } from "drizzle-orm";
import type { EvalApp } from "../harness.js";
import * as schema from "../../src/db/schema.js";
import { localDate } from "../../src/coach/state.js";

export interface CheckResult {
  check: string;
  passed: boolean;
  detail?: string;
}

export async function runDayChecks(
  app: EvalApp,
  dayStart: Date,
  dayEnd: Date,
  timeZone: string,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const { db, phone } = app;

  const [tester] = await db
    .select()
    .from(schema.testers)
    .where(eq(schema.testers.phone, phone));
  if (!tester) {
    results.push({ check: "tester_exists", passed: false, detail: "No tester found" });
    return results;
  }

  // 1. Background errors
  const errors = app.backgroundErrors.filter(Boolean);
  results.push({
    check: "no_background_errors",
    passed: errors.length === 0,
    detail: errors.length > 0 ? errors.join("; ") : undefined,
  });

  // 2. Doubled texts (same content to same person within 1 minute)
  const outbound = await db
    .select({ content: schema.messages.content, sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.contactNumber, phone),
        eq(schema.messages.direction, "outbound"),
        gte(schema.messages.sentAt, dayStart),
        lte(schema.messages.sentAt, dayEnd),
      ),
    );
  const doubled: string[] = [];
  for (let i = 1; i < outbound.length; i++) {
    const prev = outbound[i - 1]!;
    const curr = outbound[i]!;
    if (
      prev.content &&
      curr.content &&
      prev.content === curr.content &&
      prev.sentAt &&
      curr.sentAt &&
      Math.abs(curr.sentAt.getTime() - prev.sentAt.getTime()) < 60_000
    ) {
      doubled.push(curr.content.slice(0, 80));
    }
  }
  results.push({
    check: "no_doubled_texts",
    passed: doubled.length === 0,
    detail: doubled.length > 0 ? `Doubled: ${doubled.join("; ")}` : undefined,
  });

  // 3. Texts during quiet hours (10pm-9am local, unless it's the after-call text on day 1)
  const quietViolations: string[] = [];
  for (const msg of outbound) {
    if (!msg.sentAt) continue;
    const localHour = Number(
      new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(msg.sentAt),
    );
    // 10pm (22) to 9am (9) is quiet
    if (localHour >= 22 || localHour < 9) {
      // Allow after-call texts (they bypass quiet hours by design)
      const isAfterCall = msg.content?.includes("summary") || msg.content?.includes("agreed");
      if (!isAfterCall) {
        quietViolations.push(
          `${msg.sentAt.toISOString()}: ${(msg.content ?? "").slice(0, 60)}`,
        );
      }
    }
  }
  results.push({
    check: "no_quiet_hours_texts",
    passed: quietViolations.length === 0,
    detail:
      quietViolations.length > 0
        ? `Quiet-hours texts: ${quietViolations.join("; ")}`
        : undefined,
  });

  // 4. Failed planner runs
  const [failedPlanners] = await db
    .select({ n: count() })
    .from(schema.plannerRuns)
    .where(
      and(
        eq(schema.plannerRuns.testerId, tester.id),
        eq(schema.plannerRuns.status, "failed"),
        gte(schema.plannerRuns.startedAt, dayStart),
        lte(schema.plannerRuns.startedAt, dayEnd),
      ),
    );
  results.push({
    check: "no_failed_planner_runs",
    passed: (failedPlanners?.n ?? 0) === 0,
    detail: failedPlanners?.n ? `${failedPlanners.n} failed planner run(s)` : undefined,
  });

  // 5. Active tester without commitment (impossible state)
  if (tester.phase === "active") {
    const [commitment] = await db
      .select({ id: schema.memoryEntries.id })
      .from(schema.memoryEntries)
      .where(
        and(
          eq(schema.memoryEntries.testerId, tester.id),
          eq(schema.memoryEntries.type, "commitment"),
          eq(schema.memoryEntries.status, "open"),
        ),
      )
      .limit(1);
    results.push({
      check: "active_has_commitment",
      passed: !!commitment,
      detail: !commitment ? "Tester is active but has no open commitment" : undefined,
    });
  }

  return results;
}
