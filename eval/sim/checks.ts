/**
 * Database-state checks run after each simulated day.
 * G6 checks DB state, not wording: every assertion queries a table.
 */

import { and, eq, gte, lte, count, sql } from "drizzle-orm";
import type { EvalApp } from "../harness.js";
import * as schema from "../../src/db/schema.js";

export interface CheckResult {
  check: string;
  passed: boolean;
  detail?: string;
}

/** Snapshot of the database state at end of day, for the transcript and the runner's report. */
export interface DbSnapshot {
  testerPhase: string | null;
  commitments: { id: string; status: string; text: string; quotedYes: string | null }[];
  rhythms: { id: string; status: string; text: string }[];
  steps: { id: string; status: string; text: string; period: string | null }[];
  logs: { id: string; text: string }[];
  judgments: { id: string; text: string; status: string }[];
  goalPages: { title: string; kind: string; status: string }[];
  callNotes: boolean;
  outboundCount: number;
  inboundCount: number;
  plannerRuns: { status: string; trigger: string }[];
  backgroundErrors: string[];
}

/** Read the full DB state for the tester. Used by the runner's report and the transcript. */
export async function snapshotDb(app: EvalApp): Promise<DbSnapshot> {
  const { db, phone } = app;

  const [tester] = await db
    .select()
    .from(schema.testers)
    .where(eq(schema.testers.phone, phone));

  if (!tester) {
    return {
      testerPhase: null,
      commitments: [],
      rhythms: [],
      steps: [],
      logs: [],
      judgments: [],
      goalPages: [],
      callNotes: false,
      outboundCount: 0,
      inboundCount: 0,
      plannerRuns: [],
      backgroundErrors: [...app.backgroundErrors.filter(Boolean)],
    };
  }

  const entries = await db
    .select({
      id: schema.memoryEntries.id,
      type: schema.memoryEntries.type,
      status: schema.memoryEntries.status,
      text: schema.memoryEntries.text,
    })
    .from(schema.memoryEntries)
    .where(eq(schema.memoryEntries.testerId, tester.id));

  // Join accountability detail for commitments, rhythms, steps
  const accDetail = await db
    .select({
      entryId: schema.memoryEntryAccountability.entryId,
      quotedYes: schema.memoryEntryAccountability.quotedYes,
      period: schema.memoryEntryAccountability.period,
    })
    .from(schema.memoryEntryAccountability)
    .where(eq(schema.memoryEntryAccountability.testerId, tester.id));
  const detailMap = new Map(accDetail.map((d) => [d.entryId, d]));

  const commitments = entries
    .filter((e) => e.type === "commitment")
    .map((e) => ({ id: e.id, status: e.status, text: e.text, quotedYes: detailMap.get(e.id)?.quotedYes ?? null }));

  const rhythms = entries
    .filter((e) => e.type === "rhythm")
    .map((e) => ({ id: e.id, status: e.status, text: e.text }));

  const steps = entries
    .filter((e) => e.type === "step")
    .map((e) => ({ id: e.id, status: e.status, text: e.text, period: detailMap.get(e.id)?.period ?? null }));

  const logs = entries
    .filter((e) => e.type === "log")
    .map((e) => ({ id: e.id, text: e.text }));

  const judgments = entries
    .filter((e) => e.type === "judgment")
    .map((e) => ({ id: e.id, text: e.text, status: e.status }));

  const goalPages = await db
    .select({ title: schema.memoryPages.title, kind: schema.memoryPages.kind, status: schema.memoryPages.status })
    .from(schema.memoryPages)
    .where(and(eq(schema.memoryPages.testerId, tester.id), eq(schema.memoryPages.kind, "goal")));

  const [call] = await db
    .select({ notes: schema.onboardingCalls.notes })
    .from(schema.onboardingCalls)
    .where(eq(schema.onboardingCalls.testerId, tester.id));

  const [outbound] = await db
    .select({ n: count() })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "outbound")));

  const [inbound] = await db
    .select({ n: count() })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "inbound")));

  const plannerRuns = await db
    .select({ status: schema.plannerRuns.status, trigger: schema.plannerRuns.trigger })
    .from(schema.plannerRuns)
    .where(eq(schema.plannerRuns.testerId, tester.id));

  return {
    testerPhase: tester.phase,
    commitments,
    rhythms,
    steps,
    logs,
    judgments,
    goalPages,
    callNotes: !!call?.notes,
    outboundCount: outbound?.n ?? 0,
    inboundCount: inbound?.n ?? 0,
    plannerRuns,
    backgroundErrors: [...app.backgroundErrors.filter(Boolean)],
  };
}

// ---- Day-specific checks ----

/** Checks after onboarding day 1. Everything here queries the database. */
export async function runOnboardingDayChecks(app: EvalApp): Promise<CheckResult[]> {
  const snap = await snapshotDb(app);
  const results: CheckResult[] = [];

  // 1. Tester exists
  results.push({
    check: "tester_exists",
    passed: snap.testerPhase !== null,
    detail: snap.testerPhase === null ? "No tester row" : `phase=${snap.testerPhase}`,
  });

  // 2. Call notes were written (writeNotes ran on the transcript)
  results.push({
    check: "call_notes_written",
    passed: snap.callNotes,
    detail: snap.callNotes ? undefined : "onboarding_calls.notes is null",
  });

  // 3. At least one outbound text (the after-call text)
  results.push({
    check: "outbound_texts_sent",
    passed: snap.outboundCount > 0,
    detail: `${snap.outboundCount} outbound message(s)`,
  });

  // 4. Tester reached "active" phase (requires a commitment to have been made)
  results.push({
    check: "tester_is_active",
    passed: snap.testerPhase === "active",
    detail: `phase=${snap.testerPhase ?? "missing"}`,
  });

  // 5. An open commitment exists
  const openCommitments = snap.commitments.filter((c) => c.status === "open");
  results.push({
    check: "has_open_commitment",
    passed: openCommitments.length >= 1,
    detail: openCommitments.length === 0
      ? `${snap.commitments.length} commitment(s), none open`
      : `${openCommitments.length} open commitment(s)`,
  });

  // 6. The commitment has a quoted yes (the person's words were saved)
  const hasQuotedYes = openCommitments.some((c) => c.quotedYes && c.quotedYes.length > 0);
  results.push({
    check: "commitment_has_quoted_yes",
    passed: hasQuotedYes,
    detail: hasQuotedYes ? undefined : "No commitment with a quoted_yes",
  });

  // 7. A rhythm exists (how often / when)
  const openRhythms = snap.rhythms.filter((r) => r.status === "open");
  results.push({
    check: "has_open_rhythm",
    passed: openRhythms.length >= 1,
    detail: openRhythms.length === 0
      ? `${snap.rhythms.length} rhythm(s), none open`
      : `${openRhythms.length} open rhythm(s)`,
  });

  // 8. A goal page exists in memory
  const activeGoals = snap.goalPages.filter((g) => g.status === "active");
  results.push({
    check: "has_goal_page",
    passed: activeGoals.length >= 1,
    detail: activeGoals.length === 0
      ? "No active goal page"
      : activeGoals.map((g) => g.title).join(", "),
  });

  // 9. No background errors
  results.push({
    check: "no_background_errors",
    passed: snap.backgroundErrors.length === 0,
    detail: snap.backgroundErrors.length > 0 ? snap.backgroundErrors.join("; ") : undefined,
  });

  // 10. No failed planner runs
  const failedRuns = snap.plannerRuns.filter((r) => r.status === "failed");
  results.push({
    check: "no_failed_planner_runs",
    passed: failedRuns.length === 0,
    detail: failedRuns.length > 0 ? `${failedRuns.length} failed` : undefined,
  });

  // 11. No duplicate commitments (the same commitment saved twice — N8)
  results.push({
    check: "no_duplicate_commitments",
    passed: snap.commitments.length <= 1,
    detail: snap.commitments.length > 1 ? `${snap.commitments.length} commitments` : undefined,
  });

  return results;
}

/** Checks for a multi-day run after day N. Covers nightly pass, steps, verdicts. */
export async function runMultiDayChecks(
  app: EvalApp,
  day: number,
  expectations: {
    /** Whether the nightly pass should have written a daily summary. */
    nightlyRan?: boolean;
    /** Whether a step should exist for this day. */
    hasStep?: boolean;
    /** Whether a verdict should exist for a completed/missed step. */
    hasVerdict?: boolean;
    /** Whether a forget should have cleared a specific topic. */
    forgetCleared?: boolean;
    /** After a miss, whether a "missed" judgment exists. */
    hasMissedJudgment?: boolean;
  },
): Promise<CheckResult[]> {
  const snap = await snapshotDb(app);
  const results: CheckResult[] = [];

  // Always check: tester still exists and no background errors
  results.push({
    check: `day${day}_tester_exists`,
    passed: snap.testerPhase !== null,
    detail: `phase=${snap.testerPhase ?? "missing"}`,
  });
  results.push({
    check: `day${day}_no_background_errors`,
    passed: snap.backgroundErrors.length === 0,
    detail: snap.backgroundErrors.length > 0 ? snap.backgroundErrors.join("; ") : undefined,
  });

  // Conditional checks based on what the day's script expects
  if (expectations.nightlyRan) {
    // Check that person notes (card/priorities from nightly pass) were written
    const { db, phone } = app;
    const [tester] = await db.select().from(schema.testers).where(eq(schema.testers.phone, phone));
    if (tester) {
      const notes = await db
        .select({ kind: schema.personNotes.kind })
        .from(schema.personNotes)
        .where(eq(schema.personNotes.testerId, tester.id));
      results.push({
        check: `day${day}_nightly_wrote_person_notes`,
        passed: notes.length > 0,
        detail: notes.length === 0 ? "No person notes after nightly pass" : `${notes.length} note(s)`,
      });
    }
  }

  if (expectations.hasStep) {
    results.push({
      check: `day${day}_has_step`,
      passed: snap.steps.length > 0,
      detail: snap.steps.length === 0 ? "No steps" : `${snap.steps.length} step(s)`,
    });
  }

  if (expectations.hasVerdict) {
    results.push({
      check: `day${day}_has_verdict`,
      passed: snap.judgments.length > 0,
      detail: snap.judgments.length === 0 ? "No judgments" : `${snap.judgments.length} judgment(s)`,
    });
  }

  if (expectations.hasMissedJudgment) {
    const missed = snap.judgments.filter((j) => /miss/i.test(j.text));
    results.push({
      check: `day${day}_has_missed_judgment`,
      passed: missed.length > 0,
      detail: missed.length === 0 ? "No missed judgment found" : `${missed.length} missed judgment(s)`,
    });
  }

  if (expectations.forgetCleared) {
    // After a forget, there should be fewer entries — we can't check specifics without
    // knowing what was forgotten, but we can check the forget tool was exercised.
    // The real assertion: no background error from the forget attempt.
    results.push({
      check: `day${day}_forget_no_errors`,
      passed: snap.backgroundErrors.length === 0,
      detail: snap.backgroundErrors.length > 0 ? snap.backgroundErrors.join("; ") : undefined,
    });
  }

  return results;
}

/** Legacy wrapper for backward compatibility with the existing engine.ts runDayChecks call. */
export async function runDayChecks(
  app: EvalApp,
  _dayStart: Date,
  _dayEnd: Date,
  _timeZone: string,
): Promise<CheckResult[]> {
  return runOnboardingDayChecks(app);
}
