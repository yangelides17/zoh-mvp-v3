/**
 * Database-state checks run after each simulated day.
 * G6 checks DB state, not wording: every assertion queries a table.
 */

import { and, eq, inArray } from "drizzle-orm";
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
  commitments: { id: string; status: string; text: string; quotedYes: string | null; quoteMessageHasTranscript: boolean }[];
  /** `servesCommitments`: which commitment IDs this rhythm serves (DEC-38). */
  rhythms: { id: string; status: string; text: string; servesCommitments: string[] }[];
  /** `plannedDay` from memoryEntryAccountability (not rhythm_needs) for weekly step lookup. */
  steps: { id: string; status: string; text: string; period: string | null; when: string | null; plannedDay: string | null; createdAt: string | null }[];
  /** `stepId`: which step this log fulfils (DEC-2). */
  logs: { id: string; text: string; learnedOn: string | null; stepId: string | null }[];
  /** `judgmentStepId` (not stepId, which is for logs). `missedBasis` for DEC-8. `verdictLogIds` for DEC-2. */
  judgments: { id: string; text: string; status: string; verdict: string | null; judgmentStepId: string | null; missedBasis: string | null; verdictLogIds: string[] }[];
  /** Milestones with order, closure info, and status (DEC-33, DEC-22). */
  milestones: { id: string; text: string; status: string; orderKey: string | null; closedByLogId: string | null; commitmentId: string | null }[];
  goalPages: { title: string; kind: string; status: string }[];
  personNotes: { kind: string }[];
  callNotes: boolean;
  outboundCount: number;
  inboundCount: number;
  /** Count of inbound messages that carry a media URL (photos the persona sent). */
  inboundMediaCount: number;
  /** Local dates (YYYY-MM-DD) of each inbound media message, for day-scoped checks. */
  inboundMediaDates: string[];
  /** Local dates (YYYY-MM-DD) of each outbound message, for day-scoped checks. */
  outboundDates: string[];
  /** Outbound messages sent after the last inbound message (DEC-37 silence stop). */
  outboundSinceLastInbound: number;
  /** Count of sent schedule entries (not founder) since the last inbound (DEC-37). */
  scheduledTextsSinceLastInbound: number;
  /** Local dates (YYYY-MM-DD) of sent schedule entries (not founder). */
  scheduledTextDates: string[];
  /** Pauses the tester has requested (DEC-5). */
  pauses: { startedAt: string; until: string | null; endedAt: string | null }[];
  plannerRuns: { status: string; trigger: string }[];
  backgroundErrors: string[];
  toolCalls: ToolCall[];
  /** Entries/summaries/quotes containing a specific search term (used for forget checks). */
  searchHits?: { source: string; id: string; text: string }[];
  /** Text of knowledge/fact/preference entries (DEC-7). */
  knowledgeTexts: string[];
  /** Text of daily summaries (DEC-7). */
  dailySummaryTexts: string[];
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

  // Accountability detail for commitments, rhythms, steps, judgments, milestones
  const accDetail = await db
    .select({
      entryId: schema.memoryEntryAccountability.entryId,
      quotedYes: schema.memoryEntryAccountability.quotedYes,
      quoteMessageId: schema.memoryEntryAccountability.quoteMessageId,
      period: schema.memoryEntryAccountability.period,
      verdict: schema.memoryEntryAccountability.verdict,
      stepId: schema.memoryEntryAccountability.stepId,
      plannedDay: schema.memoryEntryAccountability.plannedDay,
      judgmentStepId: schema.memoryEntryAccountability.judgmentStepId,
      missedBasis: schema.memoryEntryAccountability.missedBasis,
      verdictLogIds: schema.memoryEntryAccountability.verdictLogIds,
      servesCommitments: schema.memoryEntryAccountability.servesCommitments,
      // Milestone fields
      orderKey: schema.memoryEntryAccountability.orderKey,
      closedByLogId: schema.memoryEntryAccountability.closedByLogId,
      commitmentId: schema.memoryEntryAccountability.commitmentId,
      createdAt: schema.memoryEntryAccountability.createdAt,
    })
    .from(schema.memoryEntryAccountability)
    .where(eq(schema.memoryEntryAccountability.testerId, tester.id));
  const detailMap = new Map(accDetail.map((d) => [d.entryId, d]));

  // Build commitments; quoteMessageHasTranscript is filled after the messages query below
  const commitmentEntries = entries.filter((e) => e.type === "commitment");
  const quoteMessageIds = commitmentEntries
    .map((e) => detailMap.get(e.id)?.quoteMessageId)
    .filter((id): id is string => id != null);

  // Look up transcripts for quote messages
  const transcriptMap = new Map<string, boolean>();
  if (quoteMessageIds.length > 0) {
    const quoteMsgs = await db
      .select({ id: schema.messages.id, transcript: schema.messages.transcript })
      .from(schema.messages)
      .where(inArray(schema.messages.id, quoteMessageIds));
    for (const m of quoteMsgs) {
      transcriptMap.set(m.id, m.transcript != null && m.transcript.length > 0);
    }
  }

  const commitments = commitmentEntries.map((e) => {
    const qmId = detailMap.get(e.id)?.quoteMessageId;
    return {
      id: e.id,
      status: e.status,
      text: e.text,
      quotedYes: detailMap.get(e.id)?.quotedYes ?? null,
      quoteMessageHasTranscript: qmId ? (transcriptMap.get(qmId) ?? false) : false,
    };
  });

  const rhythms = entries
    .filter((e) => e.type === "rhythm")
    .map((e) => ({ id: e.id, status: e.status, text: e.text, servesCommitments: (detailMap.get(e.id)?.servesCommitments ?? []) as string[] }));

  const steps = entries
    .filter((e) => e.type === "step")
    .map((e) => ({ id: e.id, status: e.status, text: e.text, period: detailMap.get(e.id)?.period ?? null, when: e.when, plannedDay: detailMap.get(e.id)?.plannedDay ?? null, createdAt: detailMap.get(e.id)?.createdAt?.toISOString() ?? null }));

  const logs = entries
    .filter((e) => e.type === "log")
    .map((e) => ({ id: e.id, text: e.text, learnedOn: e.learnedOn, stepId: detailMap.get(e.id)?.stepId ?? null }));

  const judgments = entries
    .filter((e) => e.type === "judgment")
    .map((e) => ({ id: e.id, text: e.text, status: e.status, verdict: detailMap.get(e.id)?.verdict ?? null, judgmentStepId: detailMap.get(e.id)?.judgmentStepId ?? null, missedBasis: detailMap.get(e.id)?.missedBasis ?? null, verdictLogIds: (detailMap.get(e.id)?.verdictLogIds ?? []) as string[] }));

  const milestones = entries
    .filter((e) => e.type === "milestone")
    .map((e) => ({ id: e.id, text: e.text, status: e.status, orderKey: detailMap.get(e.id)?.orderKey ?? null, closedByLogId: detailMap.get(e.id)?.closedByLogId ?? null, commitmentId: detailMap.get(e.id)?.commitmentId ?? null }));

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

  const tz = tester.timeZone ?? "America/New_York";
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });

  // Outbound with dates for day-scoped checks and silence counting
  const outboundMsgs = await db
    .select({ sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "outbound")));
  const outboundCount = outboundMsgs.length;
  const outboundDates = outboundMsgs
    .filter((m): m is typeof m & { sentAt: Date } => m.sentAt != null)
    .map((m) => fmt.format(m.sentAt));

  // Inbound for counting and silence tracking
  const inboundMsgs = await db
    .select({ sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "inbound")))
    .orderBy(schema.messages.sentAt);
  const inboundCount = inboundMsgs.length;

  // DEC-37: count outbound after the last inbound (silence stop check)
  const lastInboundAt = inboundMsgs.filter((m) => m.sentAt != null).at(-1)?.sentAt;
  const outboundSinceLastInbound = lastInboundAt
    ? outboundMsgs.filter((m) => m.sentAt != null && m.sentAt > lastInboundAt).length
    : outboundCount;

  // Count inbound messages with a media URL (photos the persona sent), with dates for day-scoped checks
  const inboundMedia = await db
    .select({ mediaUrl: schema.messages.mediaUrl, sentAt: schema.messages.sentAt })
    .from(schema.messages)
    .where(and(eq(schema.messages.contactNumber, phone), eq(schema.messages.direction, "inbound")));
  const withMedia = inboundMedia.filter((m) => m.mediaUrl && m.mediaUrl.length > 0);
  const inboundMediaCount = withMedia.length;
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

  // Schedule entries: sent, non-founder entries for silence/break checks
  const schedEntries = await db
    .select({ status: schema.scheduleEntries.status, createdBy: schema.scheduleEntries.createdBy, updatedAt: schema.scheduleEntries.updatedAt })
    .from(schema.scheduleEntries)
    .where(and(eq(schema.scheduleEntries.testerId, tester.id), eq(schema.scheduleEntries.status, "sent")));
  const sentNonFounder = schedEntries.filter((se) => se.createdBy !== "founder");
  const scheduledTextDates = sentNonFounder
    .filter((se): se is typeof se & { updatedAt: Date } => se.updatedAt != null)
    .map((se) => fmt.format(se.updatedAt));
  const scheduledTextsSinceLastInbound = lastInboundAt
    ? sentNonFounder.filter((se) => se.updatedAt != null && se.updatedAt > lastInboundAt).length
    : sentNonFounder.length;

  // Pauses (DEC-5)
  const pauseRows = await db
    .select({ startedAt: schema.pauses.startedAt, until: schema.pauses.until, endedAt: schema.pauses.endedAt })
    .from(schema.pauses)
    .where(eq(schema.pauses.testerId, tester.id));
  const pausesResult = pauseRows.map((p) => ({
    startedAt: p.startedAt.toISOString(),
    until: p.until,
    endedAt: p.endedAt?.toISOString() ?? null,
  }));

  // Daily summaries (queried for both forget-search and DEC-7 knowledge check)
  const summaries = await db
    .select({ id: schema.memoryDaily.id, summary: schema.memoryDaily.summary })
    .from(schema.memoryDaily)
    .where(eq(schema.memoryDaily.testerId, tester.id));
  const dailySummaryTexts = summaries.map((s) => s.summary);

  // DEC-7: knowledge/fact/preference entry texts
  const knowledgeTypes = new Set(["fact", "note", "unsure"]);
  const knowledgeTexts = entries
    .filter((e) => knowledgeTypes.has(e.type))
    .map((e) => e.text);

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
    milestones,
    goalPages,
    personNotes,
    callNotes: !!call?.notes,
    outboundCount,
    inboundCount,
    inboundMediaCount,
    inboundMediaDates,
    outboundDates,
    outboundSinceLastInbound,
    scheduledTextsSinceLastInbound,
    scheduledTextDates,
    pauses: pausesResult,
    plannerRuns,
    backgroundErrors: [...app.backgroundErrors.filter(Boolean)],
    toolCalls,
    searchHits,
    knowledgeTexts,
    dailySummaryTexts,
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
    milestones: [],
    goalPages: [],
    personNotes: [],
    callNotes: false,
    outboundCount: 0,
    inboundCount: 0,
    inboundMediaCount: 0,
    inboundMediaDates: [],
    outboundDates: [],
    outboundSinceLastInbound: 0,
    scheduledTextsSinceLastInbound: 0,
    scheduledTextDates: [],
    pauses: [],
    plannerRuns: [],
    backgroundErrors,
    toolCalls: [],
    knowledgeTexts: [],
    dailySummaryTexts: [],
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
  /** Scope photoReceived to this date (YYYY-MM-DD) instead of all days. */
  photoDate?: string;
  /** Assert the verdict's step matches a step whose when or plannedDay is this date. */
  verdictForStepDate?: string;
  /** At least one step with period = "week". */
  hasWeeklyStep?: boolean;
  /** Scope hasOutbound to this date (YYYY-MM-DD) instead of all-time. */
  outboundDate?: string;

  // ---- DEC-37: silence stop ----
  /** No more than N scheduled (non-founder) texts since the person's last inbound text. */
  maxScheduledSinceLastInbound?: number;

  // ---- DEC-8: missed basis ----
  /** Every missed verdict has this basis ("no_word" or "said_no"). */
  missedBasisIs?: string;

  // ---- DEC-33: milestones ----
  /** At least N milestones exist. */
  minMilestones?: number;
  /** Milestones sorted by orderKey should contain these text snippets in order. */
  milestoneSequence?: string[];

  // ---- DEC-22: no milestone with status=done that lacks a closedByLogId ----
  noMilestoneClosedWithoutLog?: boolean;

  // ---- DEC-2: no verdict log ID shared across two different judgments ----
  noSharedLogSteps?: boolean;

  // ---- DEC-38: distinct commitment per rhythm ----
  /** At least N distinct commitment IDs across rhythms' servesCommitments. */
  minDistinctRhythmCommitments?: number;

  // ---- Break checks (DEC-5, DEC-36) ----
  /** No step, verdict, or scheduled text on these dates. */
  breakDates?: string[];
  /** At least one pause exists (DEC-5). */
  hasPause?: boolean;

  // ---- DEC-9: late report kept verdicts for specific dates ----
  /** Each date should have a "kept" judgment linked to a step on that date. */
  verdictKeptForDates?: string[];

  // ---- Weekly step count (DEC-1/DEC-35) ----
  /** Count steps in a week range and assert >= minCount (and <= maxCount when set). */
  weeklyStepCount?: { weekStart: string; weekEnd: string; minCount: number; maxCount?: number };
  /** No judgment has verdict="missed". */
  noMissedVerdicts?: boolean;

  // ---- DEC-7: no health term in knowledge entries or daily summaries ----
  noHealthTermInKnowledge?: string[];

  // ---- DEC-12: commitment yes came from a voice note (transcript on quoted message) ----
  commitmentYesFromVoice?: boolean;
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
 *  Sim starts 2026-11-02 (Mon). Day N = 2026-11-01 + N.
 *  Emma agreed to 3x/week: Mon, Wed, Fri. Exactly 3 gym days.
 *  DEC-1: weekly streak counts weeks; DEC-35: weekly steps judged at week end. */
export const EMMA_MULTI_DAY: DayExpectations[] = [
  ONBOARDING_DAY,
  // Day 2 (Tue): rest day, nightly pass ran
  { day: 2, testerPhase: "active", hasPersonNotes: true },
  // Day 3 (Wed): gym day — step, proof photo, log; mentions Tarquin
  { day: 3, testerPhase: "active", hasPersonNotes: true, minStepsToday: 1, stepsDate: "2026-11-04",
    hasNewLog: true, logDate: "2026-11-04", photoReceived: true, photoDate: "2026-11-04",
    forgetTermPresent: EMMA_FORGET_NAME },
  // Day 4 (Thu): rest day — busy at work
  { day: 4, testerPhase: "active" },
  // Day 5 (Fri): gym day 3 — step + log + photo; DEC-1/DEC-35: the week holds (3 of 3 agreed)
  { day: 5, testerPhase: "active", minStepsToday: 1, stepsDate: "2026-11-06",
    hasNewLog: true, logDate: "2026-11-06", photoReceived: true, photoDate: "2026-11-06",
    noSharedLogSteps: true },
  // Day 6 (Sat): rest day
  { day: 6, testerPhase: "active" },
  // Day 7 (Sun): rest day, weekly recap, forget Tarquin
  // hasWeeklyStep asserts a step with period = "week"
  // weeklyStepCount: exactly 3 steps in [Mon-Sun] for 3x/week
  { day: 7, testerPhase: "active", forgetTermGone: EMMA_FORGET_NAME,
    hasWeeklyStep: true,
    weeklyStepCount: { weekStart: "2026-11-02", weekEnd: "2026-11-08", minCount: 3, maxCount: 3 },
    noMissedVerdicts: true },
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

  // Only current judgments matter: replaced/expired ones are superseded.
  const current = snap.judgments.filter((j) => j.status === "current");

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
    // When outboundDate is set, only count texts from that day, not all-time.
    const outCount = expect.outboundDate
      ? snap.outboundDates.filter((od) => od === expect.outboundDate).length
      : snap.outboundCount;
    const scope = expect.outboundDate ? ` on ${expect.outboundDate}` : "";
    push({
      check: `day${d}_outbound_texts_sent`,
      passed: outCount > 0,
      detail: `${outCount} outbound message(s)${scope}`,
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
    const matching = current.filter((j) => j.verdict === expect.hasVerdictValue);
    push({
      check: `day${d}_has_verdict_${expect.hasVerdictValue}`,
      passed: matching.length > 0,
      detail: matching.length === 0
        ? `No judgment with verdict=${expect.hasVerdictValue}; found: ${current.map((j) => j.verdict ?? "null").join(", ") || "none"}`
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

  // DEC-37: silence stop — no more than N scheduled (non-founder) texts since the last inbound
  if (expect.maxScheduledSinceLastInbound !== undefined) {
    push({
      check: `day${d}_silence_stop`,
      passed: snap.scheduledTextsSinceLastInbound <= expect.maxScheduledSinceLastInbound,
      detail: `scheduled since last inbound: ${snap.scheduledTextsSinceLastInbound}, max allowed: ${expect.maxScheduledSinceLastInbound}`,
    });
  }

  // DEC-8: every missed verdict has the expected basis
  if (expect.missedBasisIs) {
    const missed = current.filter((j) => j.verdict === "missed");
    const allMatch = missed.length > 0 && missed.every((j) => j.missedBasis === expect.missedBasisIs);
    push({
      check: `day${d}_missed_basis`,
      passed: allMatch,
      detail: missed.length === 0
        ? "No missed verdicts to check"
        : `${missed.length} missed, bases: ${missed.map((j) => j.missedBasis ?? "null").join(", ")}`,
    });
  }

  // DEC-33: milestones exist in order
  if (expect.minMilestones !== undefined) {
    push({
      check: `day${d}_min_milestones`,
      passed: snap.milestones.length >= expect.minMilestones,
      detail: `expected>=${expect.minMilestones} actual=${snap.milestones.length}`,
    });
  }
  if (expect.milestoneSequence && expect.milestoneSequence.length > 0) {
    // Sort milestones by orderKey, then check texts contain the expected snippets in order
    const sorted = [...snap.milestones]
      .filter((m) => m.orderKey != null)
      .sort((a, b) => (a.orderKey! < b.orderKey! ? -1 : a.orderKey! > b.orderKey! ? 1 : 0));
    const sortedTexts = sorted.map((m) => m.text.toLowerCase());
    // Check that each snippet appears in the sorted texts in order
    let searchFrom = 0;
    let allFound = true;
    const missing: string[] = [];
    for (const snippet of expect.milestoneSequence) {
      const idx = sortedTexts.findIndex((t, i) => i >= searchFrom && t.includes(snippet.toLowerCase()));
      if (idx === -1) { allFound = false; missing.push(snippet); }
      else { searchFrom = idx + 1; }
    }
    push({
      check: `day${d}_milestones_ordered`,
      passed: allFound,
      detail: allFound
        ? `${sorted.length} milestone(s) in expected order`
        : `Missing or out of order: ${missing.join(", ")}; actual: ${sortedTexts.join(" → ")}`,
    });
  }

  // DEC-22: no milestone with status="done" that lacks a closedByLogId
  if (expect.noMilestoneClosedWithoutLog) {
    const doneWithoutLog = snap.milestones.filter((m) => m.status === "done" && m.closedByLogId == null);
    push({
      check: `day${d}_no_milestone_without_log`,
      passed: doneWithoutLog.length === 0,
      detail: doneWithoutLog.length > 0 ? `${doneWithoutLog.length} milestone(s) with status=done but no closedByLogId` : undefined,
    });
  }

  // DEC-2: no verdict log ID shared across two current judgments for DIFFERENT steps.
  // Two judgments claiming the same log for different steps means one log proved two steps — that's DEC-2.
  // Re-judging the same step (same judgmentStepId) is fine.
  if (expect.noSharedLogSteps) {
    const stepByLogId = new Map<string, string>(); // logId → first judgmentStepId
    const sharedLogIds: string[] = [];
    for (const j of current) {
      for (const logId of j.verdictLogIds) {
        const existingStepId = stepByLogId.get(logId);
        if (existingStepId && existingStepId !== j.judgmentStepId) {
          sharedLogIds.push(logId);
        } else if (j.judgmentStepId) {
          stepByLogId.set(logId, j.judgmentStepId);
        }
      }
    }
    push({
      check: `day${d}_no_shared_log_steps`,
      passed: sharedLogIds.length === 0,
      detail: sharedLogIds.length > 0 ? `${sharedLogIds.length} log(s) claimed by multiple judgments` : undefined,
    });
  }

  // DEC-38: distinct commitments served by rhythms
  if (expect.minDistinctRhythmCommitments !== undefined) {
    const allCommitmentIds = new Set<string>();
    for (const r of snap.rhythms) {
      if (r.status === "open") {
        for (const cid of r.servesCommitments) allCommitmentIds.add(cid);
      }
    }
    push({
      check: `day${d}_distinct_rhythm_commitments`,
      passed: allCommitmentIds.size >= expect.minDistinctRhythmCommitments,
      detail: `expected>=${expect.minDistinctRhythmCommitments} actual=${allCommitmentIds.size}`,
    });
  }

  // DEC-5/DEC-36: no steps created during break, verdicts, or scheduled texts during break dates.
  // Steps created before any pause started are fine (they were planned ahead).
  if (expect.breakDates && expect.breakDates.length > 0) {
    const bd = new Set(expect.breakDates);
    // Use the earliest pause startedAt as the real break start time (not the break date itself).
    const earliestPauseStart = snap.pauses.length > 0
      ? snap.pauses.map((p) => p.startedAt).sort()[0]!
      : [...expect.breakDates].sort()[0]!; // fallback if no pauses recorded
    const stepsOnBreak = snap.steps.filter((s) => {
      const onBreakDay = (s.when && bd.has(s.when)) || (s.plannedDay && bd.has(s.plannedDay));
      if (!onBreakDay) return false;
      // A step created before the pause started is fine
      if (s.createdAt && s.createdAt < earliestPauseStart) return false;
      return true;
    });
    const verdictsOnBreak = current.filter((j) => {
      if (!j.judgmentStepId) return false;
      const step = snap.steps.find((s) => s.id === j.judgmentStepId);
      return step && ((step.when && bd.has(step.when)) || (step.plannedDay && bd.has(step.plannedDay)));
    });
    const scheduledOnBreak = snap.scheduledTextDates.filter((sd) => bd.has(sd));
    const total = stepsOnBreak.length + verdictsOnBreak.length + scheduledOnBreak.length;
    push({
      check: `day${d}_no_activity_during_break`,
      passed: total === 0,
      detail: total > 0
        ? `${stepsOnBreak.length} step(s), ${verdictsOnBreak.length} verdict(s), ${scheduledOnBreak.length} scheduled text(s) on break dates`
        : undefined,
    });
  }

  // DEC-5: pause exists
  if (expect.hasPause) {
    push({
      check: `day${d}_has_pause`,
      passed: snap.pauses.length > 0,
      detail: snap.pauses.length === 0 ? "No pauses found" : `${snap.pauses.length} pause(s)`,
    });
  }

  // DEC-9: late report — kept verdicts for specific dates
  if (expect.verdictKeptForDates && expect.verdictKeptForDates.length > 0) {
    const missing: string[] = [];
    for (const date of expect.verdictKeptForDates) {
      // Find a step on this date, then check if it has a current "kept" judgment
      const stepsOnDate = snap.steps.filter((s) => s.when === date || s.plannedDay === date);
      const keptForDate = stepsOnDate.some((step) =>
        current.some((j) => j.verdict === "kept" && j.judgmentStepId === step.id),
      );
      if (!keptForDate) missing.push(date);
    }
    push({
      check: `day${d}_verdict_kept_for_dates`,
      passed: missing.length === 0,
      detail: missing.length > 0
        ? `No kept verdict for dates: ${missing.join(", ")}`
        : `Kept verdicts found for all ${expect.verdictKeptForDates.length} date(s)`,
    });
  }

  // DEC-1/DEC-35: weekly step count (dropped steps don't count)
  if (expect.weeklyStepCount) {
    const { weekStart, weekEnd, minCount, maxCount } = expect.weeklyStepCount;
    const inRange = snap.steps.filter((s) => {
      if (s.status === "dropped") return false;
      const d = s.when ?? s.plannedDay;
      return d != null && d >= weekStart && d <= weekEnd;
    });
    const passMin = inRange.length >= minCount;
    const passMax = maxCount == null || inRange.length <= maxCount;
    const rangeLabel = maxCount != null ? `expected ${minCount}..${maxCount}` : `expected>=${minCount}`;
    push({
      check: `day${d}_weekly_step_count`,
      passed: passMin && passMax,
      detail: `${rangeLabel} actual=${inRange.length} in [${weekStart}, ${weekEnd}]`,
    });
  }

  // No missed verdicts (current judgments only)
  if (expect.noMissedVerdicts) {
    const missed = current.filter((j) => j.verdict === "missed");
    push({
      check: `day${d}_no_missed_verdicts`,
      passed: missed.length === 0,
      detail: missed.length > 0 ? `${missed.length} missed verdict(s)` : undefined,
    });
  }

  // DEC-7: no health term in knowledge entries or daily summaries
  if (expect.noHealthTermInKnowledge && expect.noHealthTermInKnowledge.length > 0) {
    const terms = expect.noHealthTermInKnowledge.map((t) => t.toLowerCase());
    const foundTerm = terms.find((term) =>
      snap.knowledgeTexts.some((t) => t.toLowerCase().includes(term)) ||
      snap.dailySummaryTexts.some((t) => t.toLowerCase().includes(term)),
    );
    push({
      check: `day${d}_no_health_term_in_knowledge`,
      passed: !foundTerm,
      detail: foundTerm ? `Found "${foundTerm}" in knowledge entry or daily summary` : undefined,
    });
  }

  // DEC-12: commitment yes came from a voice note (transcript on quoted message)
  if (expect.commitmentYesFromVoice) {
    const open = snap.commitments.filter((c) => c.status === "open");
    const hasVoice = open.some((c) => c.quoteMessageHasTranscript);
    push({
      check: `day${d}_commitment_yes_from_voice`,
      passed: hasVoice,
      detail: hasVoice ? undefined : "No open commitment with a transcript on its quote message",
    });
  }

  return results;
}
