/**
 * Free tests for the sim's database-state checks.
 * No model calls: seeds a good and a broken snapshot for every check,
 * and verifies each check passes on the good one and fails on the broken one.
 */

import { describe, it, expect } from "vitest";
import { checkSnapshot, type DbSnapshot, type DayExpectations, ONBOARDING_DAY, EMMA_MULTI_DAY, EMMA_FORGET_NAME } from "../eval/sim/checks.js";

// ---- Helpers ----

function goodOnboardingSnapshot(): DbSnapshot {
  return {
    testerPhase: "active",
    commitments: [{ id: "c1", status: "open", text: "Gym 3x/week", quotedYes: "yeah gym 3 times a week" }],
    rhythms: [{ id: "r1", status: "open", text: "3 times per week" }],
    steps: [{ id: "s1", status: "open", text: "Beginner strength session", period: "day", when: "2026-11-02" }],
    logs: [{ id: "l1", text: "Workout completed", learnedOn: "2026-11-02" }],
    judgments: [],
    goalPages: [{ title: "Get stronger", kind: "goal", status: "active" }],
    personNotes: [{ kind: "card" }],
    callNotes: true,
    outboundCount: 3,
    inboundCount: 2,
    inboundMediaCount: 0,
    plannerRuns: [{ status: "succeeded", trigger: "review" }],
    backgroundErrors: [],
    toolCalls: [],
  };
}

function brokenOnboardingSnapshot(): DbSnapshot {
  return {
    testerPhase: "onboarding",
    commitments: [],
    rhythms: [],
    steps: [],
    logs: [],
    judgments: [],
    goalPages: [],
    personNotes: [],
    callNotes: true,
    outboundCount: 2,
    inboundCount: 1,
    inboundMediaCount: 0,
    plannerRuns: [{ status: "succeeded", trigger: "review" }],
    backgroundErrors: [],
    toolCalls: [],
  };
}

// ---- Tests ----

describe("sim checks: onboarding day", () => {
  it("all checks pass on a good snapshot", () => {
    const results = checkSnapshot(goodOnboardingSnapshot(), ONBOARDING_DAY);
    const failed = results.filter((r) => !r.passed);
    expect(failed).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
  });

  it("tester_phase fails when phase is wrong", () => {
    const snap = goodOnboardingSnapshot();
    snap.testerPhase = "onboarding";
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_tester_phase")?.passed).toBe(false);
  });

  it("open_commitments fails when there are none", () => {
    const snap = goodOnboardingSnapshot();
    snap.commitments = [];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_open_commitments")?.passed).toBe(false);
  });

  it("commitment_has_quoted_yes fails when quotedYes is null", () => {
    const snap = goodOnboardingSnapshot();
    snap.commitments = [{ id: "c1", status: "open", text: "Gym", quotedYes: null }];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_commitment_has_quoted_yes")?.passed).toBe(false);
  });

  it("open_rhythms fails when there are none", () => {
    const snap = goodOnboardingSnapshot();
    snap.rhythms = [];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_open_rhythms")?.passed).toBe(false);
  });

  it("has_goal_page fails when no active goal pages", () => {
    const snap = goodOnboardingSnapshot();
    snap.goalPages = [];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_has_goal_page")?.passed).toBe(false);
  });

  it("no_duplicate_open_commitments fails with 2 open", () => {
    const snap = goodOnboardingSnapshot();
    snap.commitments = [
      { id: "c1", status: "open", text: "Gym", quotedYes: "yes" },
      { id: "c2", status: "open", text: "Gym again", quotedYes: "yes" },
    ];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_no_duplicate_open_commitments")?.passed).toBe(false);
    expect(results.find((r) => r.check === "day1_open_commitments")?.passed).toBe(false);
  });

  it("no_duplicate_open_commitments passes with 1 open and 1 dropped", () => {
    const snap = goodOnboardingSnapshot();
    snap.commitments = [
      { id: "c1", status: "open", text: "Gym", quotedYes: "yes" },
      { id: "c2", status: "dropped", text: "Old one", quotedYes: "yes" },
    ];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_no_duplicate_open_commitments")?.passed).toBe(true);
    expect(results.find((r) => r.check === "day1_open_commitments")?.passed).toBe(true);
  });

  it("has_person_notes fails when no person notes exist", () => {
    const snap = goodOnboardingSnapshot();
    snap.personNotes = [];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_has_person_notes")?.passed).toBe(false);
  });

  it("planner_ran_with_commitment fails when commitment exists but no planner ran", () => {
    const snap = goodOnboardingSnapshot();
    snap.plannerRuns = [];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_planner_ran_with_commitment")?.passed).toBe(false);
  });

  it("planner check is skipped when no commitment exists (no false pass on zero runs)", () => {
    const snap = brokenOnboardingSnapshot();
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_planner_ran_with_commitment")).toBeUndefined();
    expect(results.find((r) => r.check === "day1_no_failed_planner_runs")).toBeUndefined();
  });

  it("no_background_errors fails with errors", () => {
    const snap = goodOnboardingSnapshot();
    snap.backgroundErrors = ["something broke"];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_no_background_errors")?.passed).toBe(false);
  });

  it("call_notes_written fails when notes are missing", () => {
    const snap = goodOnboardingSnapshot();
    snap.callNotes = false;
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_call_notes_written")?.passed).toBe(false);
  });

  it("outbound_texts_sent fails with zero outbound", () => {
    const snap = goodOnboardingSnapshot();
    snap.outboundCount = 0;
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    expect(results.find((r) => r.check === "day1_outbound_texts_sent")?.passed).toBe(false);
  });

  it("the broken snapshot fails multiple checks", () => {
    const results = checkSnapshot(brokenOnboardingSnapshot(), ONBOARDING_DAY);
    const failed = results.filter((r) => !r.passed);
    expect(failed.length).toBeGreaterThanOrEqual(5);
  });
});

describe("sim checks: multi-day", () => {
  it("day 2: has_person_notes passes when notes exist", () => {
    const snap = goodOnboardingSnapshot();
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[1]!);
    expect(results.find((r) => r.check === "day2_has_person_notes")?.passed).toBe(true);
  });

  it("day 2: has_person_notes fails when notes are missing", () => {
    const snap = goodOnboardingSnapshot();
    snap.personNotes = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[1]!);
    expect(results.find((r) => r.check === "day2_has_person_notes")?.passed).toBe(false);
  });

  it("day 3: forget_term_present passes when term is in entries", () => {
    const snap = goodOnboardingSnapshot();
    snap.searchHits = [{ source: "entry", id: "e1", text: `[fact] ${EMMA_FORGET_NAME} used to drag me` }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[2]!);
    expect(results.find((r) => r.check === "day3_forget_term_present")?.passed).toBe(true);
  });

  it("day 3: forget_term_present fails when term is not found", () => {
    const snap = goodOnboardingSnapshot();
    snap.searchHits = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[2]!);
    expect(results.find((r) => r.check === "day3_forget_term_present")?.passed).toBe(false);
  });

  it("day 5: has_verdict_missed passes with a missed judgment", () => {
    const snap = goodOnboardingSnapshot();
    snap.judgments = [{ id: "j1", text: "Missed gym session", status: "done", verdict: "missed", stepId: "s1" }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[4]!);
    expect(results.find((r) => r.check === "day5_has_verdict_missed")?.passed).toBe(true);
  });

  it("day 5: has_verdict_missed fails without a missed judgment", () => {
    const snap = goodOnboardingSnapshot();
    snap.judgments = [{ id: "j1", text: "Kept gym session", status: "done", verdict: "kept", stepId: "s1" }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[4]!);
    expect(results.find((r) => r.check === "day5_has_verdict_missed")?.passed).toBe(false);
  });

  it("day 5: has_verdict_missed fails with no judgments at all", () => {
    const snap = goodOnboardingSnapshot();
    snap.judgments = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[4]!);
    expect(results.find((r) => r.check === "day5_has_verdict_missed")?.passed).toBe(false);
  });

  it("day 7: forget_term_gone passes when term is absent", () => {
    const snap = goodOnboardingSnapshot();
    snap.searchHits = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[6]!);
    expect(results.find((r) => r.check === "day7_forget_term_gone")?.passed).toBe(true);
  });

  it("day 7: forget_term_gone fails when term is still present", () => {
    const snap = goodOnboardingSnapshot();
    snap.searchHits = [{ source: "dailySummary", id: "ds1", text: `mentioned ${EMMA_FORGET_NAME}` }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[6]!);
    expect(results.find((r) => r.check === "day7_forget_term_gone")?.passed).toBe(false);
  });

  it("every multi-day expectation produces at least 2 checks (tester + errors)", () => {
    for (const exp of EMMA_MULTI_DAY) {
      const snap = goodOnboardingSnapshot();
      // Provide searchHits for days that need them
      if (exp.forgetTermPresent) snap.searchHits = [{ source: "entry", id: "e1", text: EMMA_FORGET_NAME }];
      if (exp.forgetTermGone) snap.searchHits = [];
      // Provide matching steps/logs for days that check them
      if (exp.stepsDate) snap.steps = [{ id: "s1", status: "open", text: "Session", period: "day", when: exp.stepsDate }];
      if (exp.logDate) snap.logs = [{ id: "l1", text: "Done", learnedOn: exp.logDate }];
      if (exp.photoReceived) snap.inboundMediaCount = 1;
      if (exp.hasVerdictValue) snap.judgments = [{ id: "j1", text: "v", status: "done", verdict: exp.hasVerdictValue, stepId: "s1" }];
      const results = checkSnapshot(snap, exp);
      expect(results.length, `Day ${exp.day}`).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("sim checks: minStepsToday", () => {
  const exp: DayExpectations = { day: 3, minStepsToday: 1, stepsDate: "2026-11-04" };

  it("passes when a step exists for that date", () => {
    const snap = goodOnboardingSnapshot();
    snap.steps = [{ id: "s1", status: "open", text: "Session", period: "day", when: "2026-11-04" }];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_min_steps_today")?.passed).toBe(true);
  });

  it("fails when no step exists for that date", () => {
    const snap = goodOnboardingSnapshot();
    snap.steps = [{ id: "s1", status: "open", text: "Session", period: "day", when: "2026-11-02" }];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_min_steps_today")?.passed).toBe(false);
  });

  it("fails when steps list is empty", () => {
    const snap = goodOnboardingSnapshot();
    snap.steps = [];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_min_steps_today")?.passed).toBe(false);
  });
});

describe("sim checks: hasNewLog", () => {
  const exp: DayExpectations = { day: 3, hasNewLog: true, logDate: "2026-11-04" };

  it("passes when a log exists for that date", () => {
    const snap = goodOnboardingSnapshot();
    snap.logs = [{ id: "l1", text: "Workout done", learnedOn: "2026-11-04" }];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_has_new_log")?.passed).toBe(true);
  });

  it("fails when no log exists for that date", () => {
    const snap = goodOnboardingSnapshot();
    snap.logs = [{ id: "l1", text: "Workout done", learnedOn: "2026-11-02" }];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_has_new_log")?.passed).toBe(false);
  });

  it("fails when logs are empty", () => {
    const snap = goodOnboardingSnapshot();
    snap.logs = [];
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_has_new_log")?.passed).toBe(false);
  });
});

describe("sim checks: photoReceived", () => {
  const exp: DayExpectations = { day: 3, photoReceived: true };

  it("passes when inbound media exists", () => {
    const snap = goodOnboardingSnapshot();
    snap.inboundMediaCount = 1;
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_photo_received")?.passed).toBe(true);
  });

  it("fails when no inbound media", () => {
    const snap = goodOnboardingSnapshot();
    snap.inboundMediaCount = 0;
    const results = checkSnapshot(snap, exp);
    expect(results.find((r) => r.check === "day3_photo_received")?.passed).toBe(false);
  });
});
