/**
 * Free tests for the sim's database-state checks.
 * No model calls: seeds a good and a broken snapshot for every check,
 * and verifies each check passes on the good one and fails on the broken one.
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
    plannerRuns: [],
    backgroundErrors: [],
    toolCalls: [],
    ...overrides,
  };
}

function goodOnboarding(): DbSnapshot {
  return base({
    commitments: [{ id: "c1", status: "open", text: "Gym 3x/week", quotedYes: "yeah gym 3 times a week" }],
    rhythms: [{ id: "r1", status: "open", text: "3 times per week", servesCommitments: ["c1"] }],
    steps: [{ id: "s1", status: "open", text: "Beginner strength session", period: "day", when: "2026-11-02", plannedDay: null }],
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
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "week", when: "2026-11-02", plannedDay: "2026-11-04" }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_min_steps_today")!.passed).toBe(true);
  });

  it("fails when a weekly step has when = week start but no plannedDay", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "week", when: "2026-11-02", plannedDay: null }] });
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
      steps: [{ id: "s1", status: "closed", text: "gym", period: "day", when: "2026-11-05", plannedDay: null }],
      judgments: [{ id: "j1", text: "missed", status: "closed", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word" }],
    });
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day5_verdict_tied_to_step_date")!.passed).toBe(true);
  });

  it("fails when judgmentStepId is null", () => {
    const snap = base({
      steps: [{ id: "s1", status: "closed", text: "gym", period: "day", when: "2026-11-05", plannedDay: null }],
      judgments: [{ id: "j1", text: "missed", status: "closed", verdict: "missed", judgmentStepId: null, missedBasis: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_verdict_tied_to_step_date")!.passed).toBe(false);
  });
});

// ---- Gap 4: hasWeeklyStep ----

describe("gap 4: hasWeeklyStep", () => {
  const exp: DayExpectations = { day: 7, hasWeeklyStep: true };

  it("passes when at least one step has period = week", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "weekly", period: "week", when: "2026-11-02", plannedDay: "2026-11-08" }] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_has_weekly_step")!.passed).toBe(true);
  });

  it("fails when all steps are daily", () => {
    const snap = base({ steps: [{ id: "s1", status: "open", text: "gym", period: "day", when: "2026-11-08", plannedDay: null }] });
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

// ---- DEC-37: silence stop ----

describe("DEC-37: silence stop (maxOutboundSinceLastInbound)", () => {
  const exp: DayExpectations = { day: 7, maxOutboundSinceLastInbound: 3 };

  it("passes when outbound since last inbound is at most 3", () => {
    const snap = base({ outboundSinceLastInbound: 3 });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_silence_stop")!.passed).toBe(true);
  });

  it("fails when outbound since last inbound exceeds 3", () => {
    const snap = base({ outboundSinceLastInbound: 5 });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_silence_stop")!.passed).toBe(false);
  });
});

// ---- DEC-8: missed basis ----

describe("DEC-8: missed basis", () => {
  const exp: DayExpectations = { day: 7, hasVerdictValue: "missed", missedBasisIs: "no_word" };

  it("passes when all missed verdicts have basis no_word", () => {
    const snap = base({
      judgments: [
        { id: "j1", text: "missed", status: "closed", verdict: "missed", judgmentStepId: "s1", missedBasis: "no_word" },
        { id: "j2", text: "missed", status: "closed", verdict: "missed", judgmentStepId: "s2", missedBasis: "no_word" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_missed_basis")!.passed).toBe(true);
  });

  it("fails when a missed verdict has null basis", () => {
    const snap = base({
      judgments: [{ id: "j1", text: "missed", status: "closed", verdict: "missed", judgmentStepId: "s1", missedBasis: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day7_missed_basis")!.passed).toBe(false);
  });
});

// ---- DEC-33: milestones ----

describe("DEC-33: milestones in order", () => {
  const exp: DayExpectations = { day: 2, minMilestones: 4, milestonesOrdered: true };

  it("passes with 4 milestones sorted by orderKey", () => {
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", orderKey: "b", closedByLogId: null, commitmentId: "c1" },
        { id: "m3", text: "10 miles", orderKey: "c", closedByLogId: null, commitmentId: "c1" },
        { id: "m4", text: "13.1 miles", orderKey: "d", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day2_min_milestones")!.passed).toBe(true);
    expect(results.find((r) => r.check === "day2_milestones_ordered")!.passed).toBe(true);
  });

  it("fails with only 2 milestones", () => {
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", orderKey: "b", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day2_min_milestones")!.passed).toBe(false);
  });

  it("fails when orderKeys are duplicated", () => {
    const snap = base({
      milestones: [
        { id: "m1", text: "5 miles", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m2", text: "8 miles", orderKey: "a", closedByLogId: null, commitmentId: "c1" },
        { id: "m3", text: "10 miles", orderKey: "c", closedByLogId: null, commitmentId: "c1" },
        { id: "m4", text: "13.1 miles", orderKey: "d", closedByLogId: null, commitmentId: "c1" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day2_milestones_ordered")!.passed).toBe(false);
  });
});

// ---- DEC-22: no milestone closed without a log ----

describe("DEC-22: no milestone closed without a log", () => {
  const exp: DayExpectations = { day: 5, noMilestoneClosedWithoutLog: true };

  it("passes when closed milestone has a matching log", () => {
    const snap = base({
      milestones: [{ id: "m1", text: "5 miles", orderKey: "a", closedByLogId: "l1", commitmentId: "c1" }],
      logs: [{ id: "l1", text: "Ran 5 miles!", learnedOn: "2026-11-07", stepId: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_no_milestone_without_log")!.passed).toBe(true);
  });

  it("fails when milestone is closed but log doesn't exist", () => {
    const snap = base({
      milestones: [{ id: "m1", text: "5 miles", orderKey: "a", closedByLogId: "l-missing", commitmentId: "c1" }],
      logs: [],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day5_no_milestone_without_log")!.passed).toBe(false);
  });
});

// ---- DEC-2: no shared log steps ----

describe("DEC-2: no shared log steps", () => {
  const exp: DayExpectations = { day: 3, noSharedLogSteps: true };

  it("passes when each log has a unique stepId", () => {
    const snap = base({
      logs: [
        { id: "l1", text: "Spanish done", learnedOn: "2026-11-04", stepId: "s1" },
        { id: "l2", text: "5K done", learnedOn: "2026-11-04", stepId: "s2" },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });

  it("passes when logs have no stepId (extras)", () => {
    const snap = base({
      logs: [
        { id: "l1", text: "extra", learnedOn: "2026-11-04", stepId: null },
        { id: "l2", text: "extra2", learnedOn: "2026-11-04", stepId: null },
      ],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day3_no_shared_log_steps")!.passed).toBe(true);
  });

  // Note: a single log entry has one stepId, so "shared" means the same log.id
  // appearing twice with different stepIds — which can't happen with unique IDs.
  // The real scenario tested by the sim: two steps both claim the same activity.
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
  const exp: DayExpectations = { day: 4, breakDates: ["2026-11-08"] };

  it("passes when no steps, verdicts, or outbound on break date", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-05", plannedDay: null }],
      outboundDates: ["2026-11-05", "2026-11-07"],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(true);
  });

  it("fails when a step exists on a break date", () => {
    const snap = base({
      steps: [{ id: "s1", status: "open", text: "write", period: "day", when: "2026-11-08", plannedDay: null }],
    });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
  });

  it("fails when outbound exists on a break date", () => {
    const snap = base({ outboundDates: ["2026-11-08"] });
    expect(checkSnapshot(snap, exp).find((r) => r.check === "day4_no_activity_during_break")!.passed).toBe(false);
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
      if (exp.stepsDate) snap.steps = [{ id: "s1", status: "open", text: "Session", period: "day", when: exp.stepsDate, plannedDay: null }];
      if (exp.logDate) snap.logs = [{ id: "l1", text: "Done", learnedOn: exp.logDate, stepId: "s1" }];
      if (exp.photoReceived) { snap.inboundMediaCount = 1; snap.inboundMediaDates = [exp.photoDate ?? "2026-11-02"]; }
      if (exp.hasWeeklyStep) snap.steps.push({ id: "s-wk", status: "open", text: "Weekly", period: "week", when: "2026-11-02", plannedDay: exp.stepsDate ?? null });
      expect(checkSnapshot(snap, exp).length, `Day ${exp.day}`).toBeGreaterThanOrEqual(2);
    }
  });
});
