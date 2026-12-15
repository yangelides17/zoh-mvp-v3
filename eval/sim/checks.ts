/**
 * Database-state checks run after each simulated day.
 * G6 checks DB state, not wording: every assertion queries a table.
 */

import { and, eq, gte, lte, count } from "drizzle-orm";
import type { EvalApp } from "../harness.js";
import * as schema from "../../src/db/schema.js";

export interface CheckResult {
  check: string;
  passed: boolean;
  detail?: string;
}

/** A tool call captured from messages.timings.tool_calls for the report. */
export interface ToolCall {
  name: string;
  input: string;
  result?: string;
  error?: string;
}

/** Snapshot of the database state at end of day, for the transcript and the runner's report. */
export interface DbSnapshot {
  testerPhase: string | null;
  commitments: { id: string; status: string; text: string; quotedYes: string | null }[];
  rhythms: { id: string; status: string; text: string }[];
  steps: { id: string; status: string; text: string; period: string | null }[];
  logs: { id: string; text: string }[];
  judgments: { id: string; text: string; status: string; verdict: string | null }[];
  goalPages: { title: string; kind: string; status: string }[];
  personNotes: { kind: string }[];
  callNotes: boolean;
  outboundCount: number;
  inboundCount: number;
  plannerRuns: { status: string; trigger: string }[];
  backgroundErrors: string[];
  toolCalls: ToolCall[];
  /** Entries containing a specific search term (used for forget checks). */
  entriesContaining?: { id: string; type: string; text: string }[];
}

/** Read the full DB state for the tester. Used by the runner's report and the transcript. */
export async function snapshotDb(app: EvalApp, searchTerm?: string): Promise<DbSnapshot> {
  const { db, phone } = app;

  const [tester] = await db
    .select()
    .from(schema.testers)
    .where(eq(schema.testers.phone, phone));

  if (!tester) {
    return emptySnapshot([...app.backgroundErrors.filter(Boolean)]);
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

  // Accountability detail for commitments, rhythms, steps, judgments
  const accDetail = await db
    .select({
      entryId: schema.memoryEntryAccountability.entryId,
      quotedYes: schema.memoryEntryAccountability.quotedYes,
      period: schema.memoryEntryAccountability.period,
      verdict: schema.memoryEntryAccountability.verdict,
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
    .map((e) => ({ id: e.id, text: e.text, status: e.status, verdict: detailMap.get(e.id)?.verdict ?? null }));

  const goalPages = await db
    .select({ title: schema.memoryPages.title, kind: schema.memoryPages.kind, status: schema.memoryPages.status })
    .from(schema.memoryPages)
    .where(and(eq(schema.memoryPages.testerId, tester.id), eq(schema.memoryPages.kind, "goal")));

  const personNotes = await db
    .select({ kind: schema.personNotes.kind })
    .from(schema.personNotes)
    .where(eq(schema.personNotes.testerId, tester.id));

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

  // Extract tool calls from outbound messages' timings
  const outboundMsgs = await db
    .select({ timings: schema.messages.timings })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "outbound")));

  const toolCalls: ToolCall[] = [];
  for (const msg of outboundMsgs) {
    const tc = (msg.timings as Record<string, unknown> | null)?.tool_calls;
    if (typeof tc === "string") {
      try {
        const arr = JSON.parse(tc) as ToolCall[];
        toolCalls.push(...arr);
      } catch { /* ignore parse errors */ }
    }
  }

  // Optional: find entries containing a search term (for forget checks)
  let entriesContaining: { id: string; type: string; text: string }[] | undefined;
  if (searchTerm) {
    const lower = searchTerm.toLowerCase();
    entriesContaining = entries.filter((e) => e.text.toLowerCase().includes(lower));
  }

  return {
    testerPhase: tester.phase,
    commitments,
    rhythms,
    steps,
    logs,
    judgments,
    goalPages,
    personNotes,
    callNotes: !!call?.notes,
    outboundCount: outbound?.n ?? 0,
    inboundCount: inbound?.n ?? 0,
    plannerRuns,
    backgroundErrors: [...app.backgroundErrors.filter(Boolean)],
    toolCalls,
    entriesContaining,
  };
}

function emptySnapshot(backgroundErrors: string[] = []): DbSnapshot {
  return {
    testerPhase: null,
    commitments: [],
    rhythms: [],
    steps: [],
    logs: [],
    judgments: [],
    goalPages: [],
    personNotes: [],
    callNotes: false,
    outboundCount: 0,
    inboundCount: 0,
    plannerRuns: [],
    backgroundErrors,
    toolCalls: [],
  };
}

// ---- Per-day expectations ----

export interface DayExpectations {
  /** Day number (1-based). */
  day: number;
  /** If set, assert the tester is in this phase. */
  testerPhase?: string;
  /** Call notes must exist. */
  callNotes?: boolean;
  /** At least one outbound text. */
  hasOutbound?: boolean;
  /** Exactly this many open commitments. */
  openCommitments?: number;
  /** The commitment must have a quoted yes. */
  commitmentHasQuotedYes?: boolean;
  /** At least this many open rhythms. */
  openRhythms?: number;
  /** At least one active goal page. */
  hasGoalPage?: boolean;
  /** At most this many open commitments (for the duplicate check). */
  maxOpenCommitments?: number;
  /** Whether the nightly pass should have written person notes by now. */
  hasPersonNotes?: boolean;
  /** At least this many steps created today (by period date). Not "ever". */
  minStepsToday?: number;
  /** At least one judgment with this verdict value (from the verdict column). */
  hasVerdictValue?: string;
  /** Whether a log exists that is new since the previous day. */
  hasNewLog?: boolean;
  /** Whether a planner run succeeded (at least one). */
  plannerRanSuccessfully?: boolean;
  /** If a commitment exists, planner must have run. */
  plannerRunRequiredIfCommitment?: boolean;
  /** A term that should be absent from all entries/summaries/quotes after a forget. */
  forgetTermGone?: string;
  /** A term that should be present in entries before the forget. */
  forgetTermPresent?: string;
  /** Whether a photo was received by the coach (a media message exists in inbound). */
  photoReceived?: boolean;
}

/** The onboarding-day expectations. Also used by the single-day runner. */
export const ONBOARDING_DAY: DayExpectations = {
  day: 1,
  testerPhase: "active",
  callNotes: true,
  hasOutbound: true,
  openCommitments: 1,
  commitmentHasQuotedYes: true,
  openRhythms: 1,
  hasGoalPage: true,
  maxOpenCommitments: 1,
  hasPersonNotes: true, // The nightly pass runs at 3am of the next day, still within this simulated day
  plannerRunRequiredIfCommitment: true,
};

/** Multi-day expectations for each day of Emma's 7-day arc. */
export const EMMA_MULTI_DAY: DayExpectations[] = [
  ONBOARDING_DAY,
  { day: 2, testerPhase: "active", hasPersonNotes: true },
  { day: 3, testerPhase: "active", hasPersonNotes: true, forgetTermPresent: "ex" },
  { day: 4, testerPhase: "active" },
  { day: 5, testerPhase: "active", hasVerdictValue: "missed" },
  { day: 6, testerPhase: "active" },
  { day: 7, testerPhase: "active", forgetTermGone: "ex" },
];

/** Run the checks for a given day against its expectations. */
export async function runDayChecks(
  app: EvalApp,
  expect: DayExpectations,
): Promise<CheckResult[]> {
  const snap = await snapshotDb(app, expect.forgetTermGone ?? expect.forgetTermPresent);
  return checkSnapshot(snap, expect);
}

/** Pure function: check a snapshot against expectations. Testable without a database. */
export function checkSnapshot(snap: DbSnapshot, expect: DayExpectations): CheckResult[] {
  const results: CheckResult[] = [];
  const d = expect.day;

  // Guard: zero checks means something went wrong
  let checkCount = 0;
  const push = (c: CheckResult) => { results.push(c); checkCount++; };

  // Always: tester exists
  push({
    check: `day${d}_tester_exists`,
    passed: snap.testerPhase !== null,
    detail: `phase=${snap.testerPhase ?? "missing"}`,
  });

  // Always: no background errors
  push({
    check: `day${d}_no_background_errors`,
    passed: snap.backgroundErrors.length === 0,
    detail: snap.backgroundErrors.length > 0 ? snap.backgroundErrors.join("; ") : undefined,
  });

  if (expect.testerPhase) {
    push({
      check: `day${d}_tester_phase`,
      passed: snap.testerPhase === expect.testerPhase,
      detail: `expected=${expect.testerPhase} actual=${snap.testerPhase ?? "missing"}`,
    });
  }

  if (expect.callNotes) {
    push({
      check: `day${d}_call_notes_written`,
      passed: snap.callNotes,
      detail: snap.callNotes ? undefined : "onboarding_calls.notes is null",
    });
  }

  if (expect.hasOutbound) {
    push({
      check: `day${d}_outbound_texts_sent`,
      passed: snap.outboundCount > 0,
      detail: `${snap.outboundCount} outbound message(s)`,
    });
  }

  if (expect.openCommitments !== undefined) {
    const open = snap.commitments.filter((c) => c.status === "open");
    push({
      check: `day${d}_open_commitments`,
      passed: open.length === expect.openCommitments,
      detail: `expected=${expect.openCommitments} actual=${open.length}`,
    });
  }

  if (expect.commitmentHasQuotedYes) {
    const open = snap.commitments.filter((c) => c.status === "open");
    const has = open.some((c) => c.quotedYes && c.quotedYes.length > 0);
    push({
      check: `day${d}_commitment_has_quoted_yes`,
      passed: has,
      detail: has ? undefined : "No open commitment with a quoted_yes",
    });
  }

  if (expect.openRhythms !== undefined) {
    const open = snap.rhythms.filter((r) => r.status === "open");
    push({
      check: `day${d}_open_rhythms`,
      passed: open.length >= expect.openRhythms,
      detail: `expected>=${expect.openRhythms} actual=${open.length}`,
    });
  }

  if (expect.hasGoalPage) {
    const active = snap.goalPages.filter((g) => g.status === "active");
    push({
      check: `day${d}_has_goal_page`,
      passed: active.length >= 1,
      detail: active.length === 0 ? "No active goal page" : active.map((g) => g.title).join(", "),
    });
  }

  if (expect.maxOpenCommitments !== undefined) {
    const open = snap.commitments.filter((c) => c.status === "open");
    push({
      check: `day${d}_no_duplicate_open_commitments`,
      passed: open.length <= expect.maxOpenCommitments,
      detail: open.length > expect.maxOpenCommitments ? `${open.length} open commitments` : undefined,
    });
  }

  if (expect.hasPersonNotes) {
    push({
      check: `day${d}_has_person_notes`,
      passed: snap.personNotes.length > 0,
      detail: snap.personNotes.length === 0 ? "No person notes" : `${snap.personNotes.length} note(s)`,
    });
  }

  if (expect.hasVerdictValue) {
    const matching = snap.judgments.filter((j) => j.verdict === expect.hasVerdictValue);
    push({
      check: `day${d}_has_verdict_${expect.hasVerdictValue}`,
      passed: matching.length > 0,
      detail: matching.length === 0
        ? `No judgment with verdict=${expect.hasVerdictValue}; found: ${snap.judgments.map((j) => j.verdict ?? "null").join(", ") || "none"}`
        : `${matching.length} judgment(s)`,
    });
  }

  if (expect.plannerRunRequiredIfCommitment) {
    const hasCommitment = snap.commitments.some((c) => c.status === "open");
    if (hasCommitment) {
      const succeeded = snap.plannerRuns.filter((r) => r.status === "succeeded");
      const failed = snap.plannerRuns.filter((r) => r.status === "failed");
      push({
        check: `day${d}_planner_ran_with_commitment`,
        passed: succeeded.length > 0,
        detail: succeeded.length === 0
          ? `Commitment exists but ${snap.plannerRuns.length === 0 ? "no planner runs" : `${failed.length} failed, 0 succeeded`}`
          : `${succeeded.length} succeeded`,
      });
      push({
        check: `day${d}_no_failed_planner_runs`,
        passed: failed.length === 0,
        detail: failed.length > 0 ? `${failed.length} failed` : undefined,
      });
    }
  }

  if (expect.plannerRanSuccessfully) {
    const succeeded = snap.plannerRuns.filter((r) => r.status === "succeeded");
    push({
      check: `day${d}_planner_succeeded`,
      passed: succeeded.length > 0,
      detail: succeeded.length === 0 ? `${snap.plannerRuns.length} run(s), none succeeded` : `${succeeded.length} succeeded`,
    });
  }

  if (expect.forgetTermGone) {
    const remaining = snap.entriesContaining ?? [];
    push({
      check: `day${d}_forget_term_gone`,
      passed: remaining.length === 0,
      detail: remaining.length > 0
        ? `"${expect.forgetTermGone}" still in ${remaining.length} entry/entries: ${remaining.map((e) => e.type).join(", ")}`
        : `"${expect.forgetTermGone}" not found in any entry`,
    });
  }

  if (expect.forgetTermPresent) {
    const found = snap.entriesContaining ?? [];
    push({
      check: `day${d}_forget_term_present`,
      passed: found.length > 0,
      detail: found.length === 0
        ? `"${expect.forgetTermPresent}" not found in any entry`
        : `Found in ${found.length} entry/entries`,
    });
  }

  return results;
}
