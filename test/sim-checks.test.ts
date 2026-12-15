/**
 * Free tests for the sim's database-state checks.
 * No model calls: seeds a good and a broken snapshot for every check,
 * and verifies each check passes on the good one and fails on the broken one.
 */

import { describe, it, expect } from "vitest";
import { checkSnapshot, type DbSnapshot, type DayExpectations, ONBOARDING_DAY, EMMA_MULTI_DAY } from "../eval/sim/checks.js";

// ---- Helpers ----

function goodOnboardingSnapshot(): DbSnapshot {
  return {
    testerPhase: "active",
    commitments: [{ id: "c1", status: "open", text: "Gym 3x/week", quotedYes: "yeah gym 3 times a week" }],
    rhythms: [{ id: "r1", status: "open", text: "3 times per week" }],
    steps: [{ id: "s1", status: "open", text: "Beginner strength session", period: "day" }],
    logs: [{ id: "l1", text: "Workout completed" }],
    judgments: [],
    goalPages: [{ title: "Get stronger", kind: "goal", status: "active" }],
    personNotes: [{ kind: "card" }],
    callNotes: true,
    outboundCount: 3,
    inboundCount: 2,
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
    // But open_commitments check expects exactly 1, so it also fails
    expect(results.find((r) => r.check === "day1_open_commitments")?.passed).toBe(false);
  });

  it("no_duplicate_open_commitments passes with 1 open and 1 dropped", () => {
    const snap = goodOnboardingSnapshot();
    snap.commitments = [
      { id: "c1", status: "open", text: "Gym", quotedYes: "yes" },
      { id: "c2", status: "dropped", text: "Old one", quotedYes: "yes" },
    ];
    const results = checkSnapshot(snap, ONBOARDING_DAY);
    // Exactly 1 open, so this passes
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
    // No commitment, so the plannerRunRequiredIfCommitment check should not emit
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
    // Should fail: tester_phase, open_commitments, quoted_yes, open_rhythms, goal_page, person_notes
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
    snap.entriesContaining = [{ id: "e1", type: "fact", text: "my ex used to drag me" }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[2]!);
    expect(results.find((r) => r.check === "day3_forget_term_present")?.passed).toBe(true);
  });

  it("day 3: forget_term_present fails when term is not in entries", () => {
    const snap = goodOnboardingSnapshot();
    snap.entriesContaining = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[2]!);
    expect(results.find((r) => r.check === "day3_forget_term_present")?.passed).toBe(false);
  });

  it("day 5: has_verdict_missed passes with a missed judgment", () => {
    const snap = goodOnboardingSnapshot();
    snap.judgments = [{ id: "j1", text: "Missed gym session", status: "done", verdict: "missed" }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[4]!);
    expect(results.find((r) => r.check === "day5_has_verdict_missed")?.passed).toBe(true);
  });

  it("day 5: has_verdict_missed fails without a missed judgment", () => {
    const snap = goodOnboardingSnapshot();
    snap.judgments = [{ id: "j1", text: "Kept gym session", status: "done", verdict: "kept" }];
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
    snap.entriesContaining = [];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[6]!);
    expect(results.find((r) => r.check === "day7_forget_term_gone")?.passed).toBe(true);
  });

  it("day 7: forget_term_gone fails when term is still present", () => {
    const snap = goodOnboardingSnapshot();
    snap.entriesContaining = [{ id: "e1", type: "fact", text: "mentioned ex" }];
    const results = checkSnapshot(snap, EMMA_MULTI_DAY[6]!);
    expect(results.find((r) => r.check === "day7_forget_term_gone")?.passed).toBe(false);
  });

  it("every multi-day expectation produces at least 2 checks (tester + errors)", () => {
    for (const exp of EMMA_MULTI_DAY) {
      const results = checkSnapshot(goodOnboardingSnapshot(), exp);
      expect(results.length, `Day ${exp.day}`).toBeGreaterThanOrEqual(2);
    }
  });
});
