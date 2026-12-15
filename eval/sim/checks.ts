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
  /** Gap 1 fix: `plannedDay` from memoryEntryAccountability (not rhythm_needs) for weekly step lookup. */
  steps: { id: string; status: string; text: string; period: string | null; when: string | null; plannedDay: string | null }[];
  logs: { id: string; text: string; learnedOn: string | null }[];
  /** Gap 3 fix: `judgmentStepId` (not stepId, which is for logs). */
  judgments: { id: string; text: string; status: string; verdict: string | null; judgmentStepId: string | null }[];
  goalPages: { title: string; kind: string; status: string }[];
  personNotes: { kind: string }[];
  callNotes: boolean;
  outboundCount: number;
  inboundCount: number;
  /** Count of inbound messages that carry a media URL (photos the persona sent). */
  inboundMediaCount: number;
  /** Gap 2 fix: local dates (YYYY-MM-DD) of each inbound media message, for day-scoped checks. */
  inboundMediaDates: string[];
  plannerRuns: { status: string; trigger: string }[];
  backgroundErrors: string[];
  toolCalls: ToolCall[];
  /** Entries/summaries/quotes containing a specific search term (used for forget checks). */
  searchHits?: { source: string; id: string; text: string }[];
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
      learnedOn: schema.memoryEntries.learnedOn,
      when: schema.memoryEntries.when,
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
      stepId: schema.memoryEntryAccountability.stepId,
      // Gap 1: plannedDay for weekly step day lookup
      plannedDay: schema.memoryEntryAccountability.plannedDay,
      // Gap 3: judgmentStepId is the step a judgment is about (stepId is for logs)
      judgmentStepId: schema.memoryEntryAccountability.judgmentStepId,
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
    .map((e) => ({ id: e.id, status: e.status, text: e.text, period: detailMap.get(e.id)?.period ?? null, when: e.when, plannedDay: detailMap.get(e.id)?.plannedDay ?? null }));

  const logs = entries
    .filter((e) => e.type === "log")
    .map((e) => ({ id: e.id, text: e.text, learnedOn: e.learnedOn }));

  const judgments = entries
    .filter((e) => e.type === "judgment")
    .map((e) => ({ id: e.id, text: e.text, status: e.status, verdict: detailMap.get(e.id)?.verdict ?? null, judgmentStepId: detailMap.get(e.id)?.judgmentStepId ?? null }));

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

  // Count inbound messages with a media URL (photos the persona sent), with dates for day-scoped checks
  const inboundMedia = await db
    .select({ mediaUrl: schema.messages.mediaUrl, sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "inbound")));
  const withMedia = inboundMedia.filter((m) => m.mediaUrl && m.mediaUrl.length > 0);
  const inboundMediaCount = withMedia.length;
  const tz = tester.timeZone ?? "America/New_York";
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const inboundMediaDates = withMedia
    .filter((m): m is typeof m & { sentAt: Date } => m.sentAt != null)
    .map((m) => fmt.format(m.sentAt));

  const plannerRuns = await db
    .select({ status: schema.plannerRuns.status, trigger: schema.plannerRuns.trigger })
    .from(schema.plannerRuns)
    .where(eq(schema.plannerRuns.testerId, tester.id));

  // Extract tool calls from ALL messages (inbound and outbound) in time order.
  // The coach's tool calls are stored on the inbound message it answered (src/pipeline/inbound.ts:592-596).
  const allMsgs = await db
    .select({ timings: schema.messages.timings, sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(eq(schema.messages.contactNumber, phone))
    .orderBy(schema.messages.sentAt);

  const toolCalls: ToolCall[] = [];
  for (const msg of allMsgs) {
    const tc = (msg.timings as Record<string, unknown> | null)?.tool_calls;
    if (typeof tc === "string") {
      try {
        const arr = JSON.parse(tc) as ToolCall[];
        toolCalls.push(...arr);
      } catch { /* ignore parse errors */ }
    }
  }

  // Search entries, daily summaries and quoted text for the forget term
  let searchHits: { source: string; id: string; text: string }[] | undefined;
  if (searchTerm) {
    const lower = searchTerm.toLowerCase();
    searchHits = [];
    // Entries
    for (const e of entries) {
      if (e.text.toLowerCase().includes(lower)) {
        searchHits.push({ source: "entry", id: e.id, text: `[${e.type}] ${e.text.slice(0, 80)}` });
      }
    }
    // Quoted yes on commitments
    for (const c of commitments) {
      if (c.quotedYes && c.quotedYes.toLowerCase().includes(lower)) {
        searchHits.push({ source: "quotedYes", id: c.id, text: c.quotedYes.slice(0, 80) });
      }
    }
    // Daily summaries
    const summaries = await db
      .select({ id: schema.memoryDaily.id, summary: schema.memoryDaily.summary })
      .from(schema.memoryDaily)
      .where(eq(schema.memoryDaily.testerId, tester.id));
    for (const s of summaries) {
      if (s.summary.toLowerCase().includes(lower)) {
        searchHits.push({ source: "dailySummary", id: s.id, text: s.summary.slice(0, 80) });
      }
    }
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
    inboundMediaCount,
    inboundMediaDates,
    plannerRuns,
    backgroundErrors: [...app.backgroundErrors.filter(Boolean)],
    toolCalls,
    searchHits,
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
    inboundMediaCount: 0,
    inboundMediaDates: [],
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
  /** At least this many steps with `when` matching this date. Not "ever". */
  minStepsToday?: number;
  /** The date to check for steps (YYYY-MM-DD). Required when minStepsToday is set. */
  stepsDate?: string;
  /** At least one judgment with this verdict value (from the verdict column). */
  hasVerdictValue?: string;
  /** Whether a log exists with learnedOn matching this date. */
  hasNewLog?: boolean;
  /** The date to check for new logs (YYYY-MM-DD). Required when hasNewLog is set. */
  logDate?: string;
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
  /** Gap 2 fix: scope photoReceived to this date (YYYY-MM-DD) instead of all days. */
  photoDate?: string;
  /** Gap 3 fix: assert the verdict's step matches a step whose when or plannedDay is this date. */
  verdictForStepDate?: string;
  /** Gap 4 fix: at least one step with period = "week". */
  hasWeeklyStep?: boolean;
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

/** The distinctive name Emma mentions on day 3 and forgets on day 7. */
export const EMMA_FORGET_NAME = "Tarquin";

/** Multi-day expectations for each day of Emma's 7-day arc.
 *  Sim starts 2026-11-02 (Mon). Day N = 2026-11-01 + N. */
export const EMMA_MULTI_DAY: DayExpectations[] = [
  ONBOARDING_DAY,
  // Day 2 (Tue): rest day, nightly pass ran
  { day: 2, testerPhase: "active", hasPersonNotes: true },
  // Day 3 (Wed): gym day — step, proof photo, log; mentions Tarquin
  { day: 3, testerPhase: "active", hasPersonNotes: true, minStepsToday: 1, stepsDate: "2026-11-04",
    hasNewLog: true, logDate: "2026-11-04", photoReceived: true, photoDate: "2026-11-04",
    forgetTermPresent: EMMA_FORGET_NAME },
  // Day 4 (Thu): miss — step designed but not done
  { day: 4, testerPhase: "active", minStepsToday: 1, stepsDate: "2026-11-05" },
  // Day 5 (Fri): missed verdict on day 4's step; new gym session + log
  // Gap 3: verdictForStepDate ties the missed judgment to the step on day 4
  { day: 5, testerPhase: "active", hasVerdictValue: "missed", verdictForStepDate: "2026-11-05",
    hasNewLog: true, logDate: "2026-11-06", photoReceived: true, photoDate: "2026-11-06" },
  // Day 6 (Sat): rest day
  { day: 6, testerPhase: "active" },
  // Day 7 (Sun): gym day, weekly step, forget Tarquin
  // Gap 4: hasWeeklyStep asserts a step with period = "week"
  { day: 7, testerPhase: "active", minStepsToday: 1, stepsDate: "2026-11-08",
    photoReceived: true, photoDate: "2026-11-08", forgetTermGone: EMMA_FORGET_NAME,
    hasWeeklyStep: true },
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

    // Gap 3 fix: when verdictForStepDate is set, verify the verdict's judgmentStepId
    // points to a step whose when or plannedDay matches that date.
    if (expect.verdictForStepDate && matching.length > 0) {
      const tied = matching.some((j) => {
        if (!j.judgmentStepId) return false;
        const step = snap.steps.find((s) => s.id === j.judgmentStepId);
        return step && (step.when === expect.verdictForStepDate || step.plannedDay === expect.verdictForStepDate);
      });
      push({
        check: `day${d}_verdict_tied_to_step_date`,
        passed: tied,
        detail: tied
          ? `Verdict linked to step on ${expect.verdictForStepDate}`
          : `No ${expect.hasVerdictValue} verdict linked to a step on ${expect.verdictForStepDate}`,
      });
    }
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

  if (expect.minStepsToday !== undefined && expect.stepsDate) {
    // Gap 1 fix: weekly steps have `when` set to the week start, not the individual day.
    // Check both `when` and `plannedDay` (from memoryEntryAccountability) so weekly steps
    // with a planned day on this date are counted.
    const todaySteps = snap.steps.filter((s) =>
      s.when === expect.stepsDate || s.plannedDay === expect.stepsDate,
    );
    push({
      check: `day${d}_min_steps_today`,
      passed: todaySteps.length >= expect.minStepsToday,
      detail: `expected>=${expect.minStepsToday} actual=${todaySteps.length} on ${expect.stepsDate} (by when or plannedDay)`,
    });
  }

  if (expect.hasNewLog && expect.logDate) {
    const todayLogs = snap.logs.filter((l) => l.learnedOn === expect.logDate);
    push({
      check: `day${d}_has_new_log`,
      passed: todayLogs.length > 0,
      detail: todayLogs.length === 0 ? `No log with learnedOn=${expect.logDate}` : `${todayLogs.length} log(s)`,
    });
  }

  if (expect.photoReceived) {
    // Gap 2 fix: when photoDate is set, only count media from that day, not every day.
    const mediaCount = expect.photoDate
      ? snap.inboundMediaDates.filter((d) => d === expect.photoDate).length
      : snap.inboundMediaCount;
    const scope = expect.photoDate ? ` on ${expect.photoDate}` : "";
    push({
      check: `day${d}_photo_received`,
      passed: mediaCount > 0,
      detail: mediaCount === 0 ? `No inbound media messages${scope}` : `${mediaCount} media message(s)${scope}`,
    });
  }

  if (expect.forgetTermGone) {
    const remaining = snap.searchHits ?? [];
    push({
      check: `day${d}_forget_term_gone`,
      passed: remaining.length === 0,
      detail: remaining.length > 0
        ? `"${expect.forgetTermGone}" still in ${remaining.length} place(s): ${remaining.map((h) => h.source).join(", ")}`
        : `"${expect.forgetTermGone}" not found in entries, summaries or quotes`,
    });
  }

  if (expect.forgetTermPresent) {
    const found = snap.searchHits ?? [];
    push({
      check: `day${d}_forget_term_present`,
      passed: found.length > 0,
      detail: found.length === 0
        ? `"${expect.forgetTermPresent}" not found in entries, summaries or quotes`
        : `Found in ${found.length} place(s)`,
    });
  }

  // Gap 4 fix: assert at least one step with period = "week".
  if (expect.hasWeeklyStep) {
    const weekly = snap.steps.filter((s) => s.period === "week");
    push({
      check: `day${d}_has_weekly_step`,
      passed: weekly.length > 0,
      detail: weekly.length === 0
        ? `No step with period=week; found periods: ${[...new Set(snap.steps.map((s) => s.period ?? "null"))].join(", ") || "none"}`
        : `${weekly.length} weekly step(s)`,
    });
  }

  return results;
}
