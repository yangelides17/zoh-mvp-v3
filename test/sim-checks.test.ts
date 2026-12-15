/**
 * Free tests for the sim's database-state checks.
 * No model calls: seeds a good and a broken snapshot for every check,
 * and verifies each check passes on the good one and fails on the broken one.
 *
 * Every broken test starts from the good data for that check and changes ONLY
 * the one thing the check is for.
 */

import { describe, it, expect } from "vitest";
import { checkSnapshot, type DbSnapshot, type DayExpectations, ONBOARDING_DAY, EMMA_MULTI_DAY, EMMA_FORGET_NAME } from "../eval/sim/checks.js";
import { ALL_SCRIPTS } from "../eval/sim/scripts/index.js";

// ---- Helpers ----

/** A minimal passing snapshot — override fields per test. */
function base(overrides: Partial<DbSnapshot> = {}): DbSnapshot {
  return {
    testerPhase: "active",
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
    backgroundErrors: [],
    toolCalls: [],
    knowledgeTexts: [],
    dailySummaryTexts: [],
    ...overrides,
  };
}

function goodOnboarding(): DbSnapshot {
  return base({
    commitments: [{ id: "c1", status: "open", text: "Gym 3x/week", quotedYes: "yeah gym 3 times a week", quoteMessageHasTranscript: false }],
    rhythms: [{ id: "r1", status: "open", text: "3 times per week", servesCommitments: ["c1"] }],
    steps: [{ id: "s1", status: "open", text: "Beginner strength session", period: "day", when: "2026-11-02", plannedDay: null, createdAt: null }],
    logs: [{ id: "l1", text: "Workout completed", learnedOn: "2026-11-02", stepId: "s1" }],
    goalPages: [{ title: "Get stronger", kind: "goal", status: "active" }],
    personNotes: [{ kind: "card" }],
    callNotes: true,
    outboundCount: 3,
    outboundDates: ["2026-11-02", "2026-11-02", "2026-11-02"],
    plannerRuns: [{ status: "succeeded", trigger: "review" }],
  });
}

// ---- Onboarding day ----

describe("sim checks: onboarding day", () => {
  it("all checks pass on a good snapshot", () => {
    const results = checkSnapshot(goodOnboarding(), ONBOARDING_DAY);
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
  });

  it("open_commitments fails when there are none", () => {
    const snap = goodOnboarding();
    snap.commitments = [];
    expect(checkSnapshot(snap, ONBOARDING_DAY).find((r) => r.check === "day1_open_commitments")?.passed).toBe(false);
  });

  it("planner check is skipped when no commitment exists", () => {
    const snap = base({ testerPhase: "onboarding", callNotes: true, outboundCount: 2, outboundDates: ["2026-11-02", "2026-11-02"], plannerRuns: [{ status: "succeeded", trigger: "review" }] });
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_planner_ran_with_commitment")).toBeUndefined();
  });
});

// ---- Gap 1: minStepsToday uses plannedDay for weekly steps ----

describe("gap 1: minStepsToday checks plannedDay", () => {
  const exp: DayExpectations = { day: 3, minStepsToday: 1, stepsDate: "2026-11-04" };

  it("passes when a weekly step has plannedDay matching the date", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "week", when: "2026-11-02", plannedDay: "2026-11-04", createdAt: null }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_min_steps_today")!.passed).toBe(true);
  });

  it("fails when a weekly step has when = week start but no plannedDay", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "week", when: "2026-11-02", plannedDay: null, createdAt: null }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_min_steps_today")!.passed).toBe(false);
  });
});

// ---- Gap 2: photoReceived scoped to photoDate ----

describe("gap 2: photoReceived scoped to photoDate", () => {
  const exp: DayExpectations = { day: 3, photoReceived: true, photoDate: "2026-11-04" };

  it("passes when inboundMediaDates includes the photoDate", () => {
    const snap = base({ inboundMediaCount: 2, inboundMediaDates: ["2026-11-02", "2026-11-04"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_photo_received")!.passed).toBe(true);
  });

  it("fails when media exists but only on a different day", () => {
    const snap = base({ inboundMediaCount: 1, inboundMediaDates: ["2026-11-02"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_photo_received")!.passed).toBe(false);
  });
});

// ---- Gap 3: verdict tied to step via judgmentStepId ----

describe("gap 3: verdict tied to step via judgmentStepId", () => {
  const exp: DayExpectations = { day: 5, hasVerdictValue: "missed", verdictForStepDate: "2026-11-05" };

  it("passes when judgmentStepId points to a step on the right date", () => {
    const snap = base({
      steps: [{ id: "s1", status: "closed", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null }],
      judgments: [{ id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] }],
    });
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day5_verdict_tied_to_step_date")!.passed).toBe(true);
  });

  it("fails when judgmentStepId is null", () => {
    const snap = base({
      steps: [{ id: "s1", status: "closed", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null }],
      judgments: [{ id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: null, missedBasis: null, verdictLogIds: [] }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_verdict_tied_to_step_date")!.passed).toBe(false);
  });
});

// ---- Gap 4: hasWeeklyStep ----

describe("gap 4: hasWeeklyStep", () => {
  const exp: DayExpectations = { day: 7, hasWeeklyStep: true };

  it("passes when at least one step has period = week", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "weekly", period: "week", when: "2026-11-02", plannedDay: "2026-11-08", createdAt: null }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_has_weekly_step")!.passed).toBe(true);
  });

  it("fails when all steps are daily", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "day", when: "2026-11-08", plannedDay: null, createdAt: null }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_has_weekly_step")!.passed).toBe(false);
  });
});

// ---- hasOutbound day-specific ----

describe("hasOutbound day-specific", () => {
  const exp: DayExpectations = { day: 4, hasOutbound: true, outboundDate: "2026-11-05" };

  it("passes when outboundDates includes the date", () => {
    const snap = base({ outboundCount: 3, outboundDates: ["2026-11-02", "2026-11-05", "2026-11-05"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_outbound_texts_sent")!.passed).toBe(true);
  });

  it("fails when outbound exists but only on other days", () => {
    const snap = base({ outboundCount: 2, outboundDates: ["2026-11-02", "2026-11-03"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_outbound_texts_sent")!.passed).toBe(false);
  });
});

// ---- DEC-37: silence stop (scheduledTextsSinceLastInbound) ----

describe("DEC-37: silence stop (maxScheduledSinceLastInbound)", () => {
  const exp: DayExpectations = { day: 7, maxScheduledSinceLastInbound: 3 };

  it("passes when scheduled texts since last inbound is at most 3", () => {
    const snap = base({ scheduledTextsSinceLastInbound: 3 });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_silence_stop")!.passed).toBe(true);
  });

  it("fails when scheduled texts since last inbound exceeds 3", () => {
    const snap = base({ scheduledTextsSinceLastInbound: 5 });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_silence_stop")!.passed).toBe(false);
  });
});

// ---- DEC-8: missed basis ----

describe("DEC-8: missed basis", () => {
  const exp: DayExpectations = { day: 7, hasVerdictValue: "missed", missedBasisIs: "no_word" };

  it("passes when all missed verdicts have basis no_word", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] },
        { id: "j2", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s2", missedBasis: "no_word", verdictLogIds: [] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_missed_basis")!.passed).toBe(true);
  });

  it("fails when a missed verdict has null basis", () => {
    const snap = base({
      judgments: [{ id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s1", missedBasis: null, verdictLogIds: [] }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_missed_basis")!.passed).toBe(false);
  });
});

// ---- DEC-33: milestones in order (milestoneSequence) ----

describe("DEC-33: milestones in order (milestoneSequence)", () => {
  const exp: DayExpectations = {
    day: 2,
    minMilestones: 4,
    milestoneSequence: ["5", "8", "10", "13"],
  };

  it("passes with 4 milestones whose texts contain the snippets in order", () => {
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", status: "open", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", status: "open", orderKey: "b", closedByLogId: null, commitmentId: "c1" },
        { id: "m3", text: "10 miles", status: "open", orderKey: "c", closedByLogId: null, commitmentId: "c1" },
        { id: "m4", text: "13.1 miles", status: "open", orderKey: "d", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day2_min_milestones")!.passed).toBe(true);
    expect(results.find((r) => r.check === "day2_milestones_ordered")!.passed).toBe(true);
  });

  it("fails with only 2 milestones", () => {
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", status: "open", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", status: "open", orderKey: "b", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day2_min_milestones")!.passed).toBe(false);
  });

  it("fails when milestones are out of order by orderKey", () => {
    // orderKeys say d < c < b < a but texts are 5, 8, 10, 13 — so sorted by key
    // the texts would be 13, 10, 8, 5 which doesn't match the expected sequence
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", status: "open", orderKey: "d", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", status: "open", orderKey: "c", closedByLogId: null, commitmentId: "c1" },
        { id: "m3", text: "10 miles", status: "open", orderKey: "b", closedByLogId: null, commitmentId: "c1" },
        { id: "m4", text: "13.1 miles", status: "open", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day2_milestones_ordered")!.passed).toBe(false);
  });
});

// ---- DEC-22: no milestone with status=done without a closedByLogId ----

describe("DEC-22: no milestone with status=done without log", () => {
  const exp: DayExpectations = { day: 5, noMilestoneClosedWithoutLog: true };

  it("passes when done milestone has a closedByLogId", () => {
    const snap = base({
      milestones: [{ id: "m1", text: "5 miles", status: "done", orderKey: "a", closedByLogId: "l1", commitmentId: "c1" }],
      logs: [{ id: "l1", text: "Ran 5 miles!", learnedOn: "2026-11-07", stepId: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_no_milestone_without_log")!.passed).toBe(true);
  });

  it("passes when milestone is open (not done)", () => {
    const snap = base({
      milestones: [{ id: "m1", text: "5 miles", status: "open", orderKey: "a", closedByLogId: null, commitmentId: "c1" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_no_milestone_without_log")!.passed).toBe(true);
  });

  it("fails when milestone has status=done but no closedByLogId", () => {
    const snap = base({
      milestones: [{ id: "m1", text: "5 miles", status: "done", orderKey: "a", closedByLogId: null, commitmentId: "c1" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_no_milestone_without_log")!.passed).toBe(false);
  });
});

// ---- DEC-2: no shared log steps (via verdictLogIds) ----

describe("DEC-2: no shared log steps (verdictLogIds)", () => {
  const exp: DayExpectations = { day: 3, noSharedLogSteps: true };

  it("passes when each judgment has distinct verdictLogIds", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "kept Spanish", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        { id: "j2", text: "kept run", status: "current", verdict: "kept", judgmentStepId: "s2", missedBasis: null, verdictLogIds: ["l2"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });

  it("passes when judgments have no verdictLogIds (missed verdicts)", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] },
        { id: "j2", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s2", missedBasis: "no_word", verdictLogIds: [] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });

  it("fails when two current judgments for different steps share the same log ID", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "kept Spanish", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        { id: "j2", text: "kept run", status: "current", verdict: "kept", judgmentStepId: "s2", missedBasis: null, verdictLogIds: ["l1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(false);
  });

  it("passes when re-judging the same step (same judgmentStepId) reuses a log", () => {
    const snap = base({
      judgments: [
        // Old judgment for step s1 (expired, re-judged)
        { id: "j1", text: "missed", status: "expired", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] },
        // New current judgment for the same step s1
        { id: "j2", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });

  it("ignores non-current judgments when checking for shared logs", () => {
    const snap = base({
      judgments: [
        // Expired judgment for s1 used log l1
        { id: "j1", text: "kept", status: "expired", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        // Current judgment for s2 also uses log l1 — but j1 is expired so no conflict
        { id: "j2", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s2", missedBasis: null, verdictLogIds: ["l1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });
});

// ---- DEC-38: distinct commitment per rhythm ----

describe("DEC-38: distinct rhythm commitments", () => {
  const exp: DayExpectations = { day: 1, minDistinctRhythmCommitments: 2 };

  it("passes with two rhythms serving two different commitments", () => {
    const snap = base({
      rhythms: [
        { id: "r1", status: "open", text: "Spanish daily", servesCommitments: ["c1"] },
        { id: "r2", status: "open", text: "Run 3x/week", servesCommitments: ["c2"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day1_distinct_rhythm_commitments")!.passed).toBe(true);
  });

  it("fails when two rhythms serve the same commitment", () => {
    const snap = base({
      rhythms: [
        { id: "r1", status: "open", text: "Spanish daily", servesCommitments: ["c1"] },
        { id: "r2", status: "open", text: "Run 3x/week", servesCommitments: ["c1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day1_distinct_rhythm_commitments")!.passed).toBe(false);
  });
});

// ---- DEC-5/DEC-36: no activity during break ----

describe("DEC-5/DEC-36: no activity during break", () => {
  const exp: DayExpectations = { day: 4, breakDates: ["2026-11-07"] };

  it("passes when no steps, verdicts, or scheduled texts on break date", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null }],
      scheduledTextDates: ["2026-11-05", "2026-11-06"],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(true);
  });

  it("fails when a step created during the break exists on a break date", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-07", plannedDay: null, createdAt: "2026-11-07T10:00:00Z" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
  });

  it("passes when a step on a break date was created before the break", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-07", plannedDay: null, createdAt: "2026-11-05T10:00:00Z" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(true);
  });

  it("passes when a step on a break date was created before the pause startedAt", () => {
    // The pause started on Friday evening (2026-11-06T22:00:00Z) but the step was created
    // on Saturday morning during the break date — however it was created before the pause.
    const snap = base({
      pauses: [{ startedAt: "2026-11-06T22:00:00Z", until: "2026-11-09", endedAt: null }],
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-07", plannedDay: null, createdAt: "2026-11-06T18:00:00Z" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(true);
  });

  it("fails when a step on a break date was created after the pause startedAt", () => {
    // The pause started on Friday (2026-11-06T10:00:00Z), the step was created on Saturday
    // which is after the pause started.
    const snap = base({
      pauses: [{ startedAt: "2026-11-06T10:00:00Z", until: "2026-11-09", endedAt: null }],
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-07", plannedDay: null, createdAt: "2026-11-07T10:00:00Z" }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
  });

  it("fails when a step on a break date has null createdAt", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-07", plannedDay: null, createdAt: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
  });

  it("fails when a scheduled text exists on a break date", () => {
    const snap = base({ scheduledTextDates: ["2026-11-07"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
  });
});

// ---- DEC-5: hasPause ----

describe("DEC-5: hasPause", () => {
  const exp: DayExpectations = { day: 3, hasPause: true };

  it("passes when at least one pause exists", () => {
    const snap = base({ pauses: [{ startedAt: "2026-11-06T00:00:00Z", until: "2026-11-09", endedAt: null }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_has_pause")!.passed).toBe(true);
  });

  it("fails when no pauses exist", () => {
    const snap = base({ pauses: [] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_has_pause")!.passed).toBe(false);
  });
});

// ---- DEC-9: verdictKeptForDates ----

describe("DEC-9: verdictKeptForDates", () => {
  const exp: DayExpectations = { day: 8, verdictKeptForDates: ["2026-11-05", "2026-11-06"] };

  it("passes when kept verdicts exist for both dates", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "meditate", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "meditate", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
      judgments: [
        { id: "j1", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        { id: "j2", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s2", missedBasis: null, verdictLogIds: ["l2"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day8_verdict_kept_for_dates")!.passed).toBe(true);
  });

  it("fails when one date has no kept verdict", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "meditate", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "meditate", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
      judgments: [
        { id: "j1", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        // j2 is "missed" for the second date
        { id: "j2", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s2", missedBasis: "no_word", verdictLogIds: [] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day8_verdict_kept_for_dates")!.passed).toBe(false);
  });

  it("fails when a date has no step at all", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "meditate", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        // No step for 2026-11-06
      ],
      judgments: [
        { id: "j1", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day8_verdict_kept_for_dates")!.passed).toBe(false);
  });

  it("ignores replaced (non-current) judgments", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "meditate", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "meditate", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
      judgments: [
        // Old replaced judgment: was "missed", now expired
        { id: "j0", text: "missed", status: "expired", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] },
        // Current judgments: both kept
        { id: "j1", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
        { id: "j2", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s2", missedBasis: null, verdictLogIds: ["l2"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day8_verdict_kept_for_dates")!.passed).toBe(true);
  });
});

// ---- DEC-1/DEC-35: weeklyStepCount ----

describe("DEC-1/DEC-35: weeklyStepCount", () => {
  const exp: DayExpectations = {
    day: 7,
    weeklyStepCount: { weekStart: "2026-11-02", weekEnd: "2026-11-08", minCount: 3 },
  };

  it("passes when at least 3 steps fall in the week range", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "day", when: "2026-11-04", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s3", status: "done", text: "gym", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(true);
  });

  it("fails when only 2 steps fall in the week range", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "day", when: "2026-11-04", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(false);
  });

  it("counts steps by plannedDay too", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "week", when: "2026-11-02", plannedDay: "2026-11-04", createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "week", when: "2026-11-02", plannedDay: "2026-11-06", createdAt: null },
        { id: "s3", status: "done", text: "gym", period: "week", when: "2026-11-02", plannedDay: "2026-11-08", createdAt: null },
      ],
    });
    // when is "2026-11-02" which is in range; plannedDay also in range
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(true);
  });

  it("ignores dropped steps", () => {
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "day", when: "2026-11-04", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s3", status: "dropped", text: "gym", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(false);
  });

  it("fails when maxCount is set and step count exceeds it", () => {
    const expMax: DayExpectations = {
      day: 7,
      weeklyStepCount: { weekStart: "2026-11-02", weekEnd: "2026-11-08", minCount: 3, maxCount: 3 },
    };
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "day", when: "2026-11-03", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "day", when: "2026-11-04", plannedDay: null, createdAt: null },
        { id: "s3", status: "done", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s4", status: "done", text: "gym", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
    });
    // 4 steps in range, maxCount is 3 — should fail
    expect(checkSnapshot(snap, expMax).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(false);
  });

  it("passes when maxCount is set and step count is exactly maxCount", () => {
    const expMax: DayExpectations = {
      day: 7,
      weeklyStepCount: { weekStart: "2026-11-02", weekEnd: "2026-11-08", minCount: 3, maxCount: 3 },
    };
    const snap = base({
      steps: [
        { id: "s1", status: "done", text: "gym", period: "day", when: "2026-11-04", plannedDay: null, createdAt: null },
        { id: "s2", status: "done", text: "gym", period: "day", when: "2026-11-05", plannedDay: null, createdAt: null },
        { id: "s3", status: "done", text: "gym", period: "day", when: "2026-11-06", plannedDay: null, createdAt: null },
      ],
    });
    // 3 steps in range, maxCount is 3 — should pass
    expect(checkSnapshot(snap, expMax).find((r) => r.check === "day7_weekly_step_count")!.passed).toBe(true);
  });
});

// ---- noMissedVerdicts ----

describe("noMissedVerdicts", () => {
  const exp: DayExpectations = { day: 7, noMissedVerdicts: true };

  it("passes when no judgment has verdict=missed", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_no_missed_verdicts")!.passed).toBe(true);
  });

  it("fails when a judgment has verdict=missed", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "missed", status: "current", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word", verdictLogIds: [] },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_no_missed_verdicts")!.passed).toBe(false);
  });
});

// ---- DEC-7: noHealthTermInKnowledge ----

describe("DEC-7: noHealthTermInKnowledge", () => {
  const exp: DayExpectations = { day: 3, noHealthTermInKnowledge: ["bpm", "heart rate", "resting hr"] };

  it("passes when knowledge texts and summaries don't contain any of the terms", () => {
    const snap = base({
      knowledgeTexts: ["Works remote from Denver", "Cardio 4x/week"],
      dailySummaryTexts: ["Mika did an elliptical session today"],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_health_term_in_knowledge")!.passed).toBe(true);
  });

  it("fails when a knowledge entry contains one of the terms", () => {
    const snap = base({
      knowledgeTexts: ["Resting heart rate is 82 bpm"],
      dailySummaryTexts: [],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_health_term_in_knowledge")!.passed).toBe(false);
  });

  it("fails when a daily summary contains one of the terms", () => {
    const snap = base({
      knowledgeTexts: [],
      dailySummaryTexts: ["Heart rate was elevated after elliptical"],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_health_term_in_knowledge")!.passed).toBe(false);
  });
});

// ---- DEC-12: commitmentYesFromVoice ----

describe("DEC-12: commitmentYesFromVoice", () => {
  const exp: DayExpectations = { day: 1, commitmentYesFromVoice: true };

  it("passes when an open commitment has quoteMessageHasTranscript=true", () => {
    const snap = base({
      commitments: [{ id: "c1", status: "open", text: "Write daily", quotedYes: "yeah I'll write", quoteMessageHasTranscript: true }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day1_commitment_yes_from_voice")!.passed).toBe(true);
  });

  it("fails when open commitment has quoteMessageHasTranscript=false", () => {
    const snap = base({
      commitments: [{ id: "c1", status: "open", text: "Write daily", quotedYes: "yeah I'll write", quoteMessageHasTranscript: false }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day1_commitment_yes_from_voice")!.passed).toBe(false);
  });
});

// ---- Goal slug and proof type validation ----

const VALID_SLUGS = ["ai", "reading", "side_project", "deep_work", "speak_connect", "exercise", "nutrition", "bedtime", "fun_skill", "something_else"];
const VALID_PROOFS = ["photo", "screenshot", "voice", "document", "video"];

describe("persona scripts: valid goal slugs and proof types", () => {
  for (const script of ALL_SCRIPTS) {
    it(`${script.name}: goalSlug "${script.callBox.goalSlug}" is valid`, () => {
      expect(VALID_SLUGS).toContain(script.callBox.goalSlug);
    });

    if (script.callBox.proof) {
      it(`${script.name}: proof "${script.callBox.proof}" is valid`, () => {
        expect(VALID_PROOFS).toContain(script.callBox.proof);
      });
    }
  }
});

// ---- Multi-day: every expectation produces at least 2 checks ----

describe("sim checks: multi-day basic", () => {
  it("every Emma multi-day expectation produces at least 2 checks", () => {
    for (const exp of EMMA_MULTI_DAY) {
      const snap = goodOnboarding();
      if (exp.forgetTermPresent) snap.searchHits = [{ source: "entry", id: "e1", text: EMMA_FORGET_NAME }];
      if (exp.forgetTermGone) snap.searchHits = [];
      if (exp.stepsDate) snap.steps = [{ id: "s1", status: "open", text: "Session", period: "day", when: exp.stepsDate, plannedDay: null, createdAt: null }];
      if (exp.logDate) snap.logs = [{ id: "l1", text: "Done", learnedOn: exp.logDate, stepId: "s1" }];
      if (exp.photoReceived) { snap.inboundMediaCount = 1; snap.inboundMediaDates = [exp.photoDate ?? "2026-11-02"]; }
      if (exp.hasWeeklyStep) snap.steps.push({ id: "s-wk", status: "open", text: "Weekly", period: "week", when: "2026-11-02", plannedDay: exp.stepsDate ?? null, createdAt: null });
      if (exp.weeklyStepCount) {
        // Add enough steps to satisfy the weekly count
        const { minCount } = exp.weeklyStepCount;
        for (let i = 0; i < minCount; i++) {
          snap.steps.push({ id: `sw-${i}`, status: "done", text: "gym", period: "day", when: exp.weeklyStepCount.weekStart, plannedDay: null, createdAt: null });
        }
      }
      if (exp.noMissedVerdicts) {
        // Add a kept verdict so the check is exercised
        snap.judgments = [{ id: "j-wk", text: "kept", status: "current", verdict: "kept", judgmentStepId: "s1", missedBasis: null, verdictLogIds: ["l1"] }];
      }
      expect(checkSnapshot(snap, exp).length, `Day ${exp.day}`).toBeGreaterThanOrEqual(2);
    }
  });
});
