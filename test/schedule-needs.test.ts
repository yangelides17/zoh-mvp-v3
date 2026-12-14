import { describe, it, expect } from "vitest";
import { needsForDays, type StepSchedule } from "../src/schedule/needs.js";
import type { Rule } from "../src/db/schema.js";
import type { QuietClock } from "../src/time.js";

const TZ = "America/New_York";
const tester: QuietClock & { phase: string } = {
  timeZone: TZ,
  quietHoursStart: "22:00",
  quietHoursEnd: "09:00",
  phase: "active",
};

/** Step schedule: weekdays at 14:00, 30 min. */
const steps: StepSchedule = {
  "2026-12-07": [{ time: "14:00", minutes: 30 }],
  "2026-12-08": [{ time: "14:00", minutes: 30 }],
  "2026-12-09": [{ time: "14:00", minutes: 30 }],
  "2026-12-10": [{ time: "14:00", minutes: 30 }],
  "2026-12-11": [{ time: "14:00", minutes: 30 }],
  // Saturday 2026-12-06 and Sunday 2026-12-13 have no steps
};

function makeRule(overrides: Partial<Rule>): Pick<Rule, "id" | "title" | "days" | "window" | "required" | "phase" | "active" | "windowType" | "daySemantics"> {
  return {
    id: overrides.id ?? "rule-1",
    title: overrides.title ?? "Test Rule",
    days: overrides.days ?? "step_days",
    window: overrides.window ?? { from: "wake", to: "step_minus_60" },
    required: overrides.required ?? true,
    phase: (overrides.phase ?? "active") as "onboarding" | "active",
    active: overrides.active ?? true,
    windowType: overrides.windowType ?? "relative_rhythm",
    daySemantics: "daySemantics" in overrides ? overrides.daySemantics! : "rhythm_applies",
  };
}

describe("needsForDays", () => {
  it("produces a required kickoff on every step day", () => {
    const kickoff = makeRule({ id: "kickoff", title: "Kickoff", required: true });
    // Monday through Friday are step days
    const dates = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]; // Mon-Fri
    const needs = needsForDays([kickoff], steps, tester, dates);
    expect(needs.length).toBe(5);
    needs.forEach((n) => expect(n.required).toBe(true));
    needs.forEach((n) => expect(n.ruleTitle).toBe("Kickoff"));
  });

  it("kickoff window starts at quiet hours end (wake time)", () => {
    const kickoff = makeRule({ window: { from: "wake", to: "step_minus_60" } });
    const needs = needsForDays([kickoff], steps, tester, ["2026-12-08"]); // Tuesday
    expect(needs.length).toBe(1);
    // Quiet hours end at 09:00 ET
    const wakeEpoch = needs[0]!.windowFrom;
    const wakeDate = new Date(wakeEpoch);
    // In Eastern time, 09:00 on 2026-12-08 is 14:00 UTC (EST = UTC-5)
    expect(wakeDate.getUTCHours()).toBe(14); // 09:00 ET = 14:00 UTC
  });

  it("kickoff window ends at step_minus_60 (1 hour before step)", () => {
    const kickoff = makeRule({ window: { from: "wake", to: "step_minus_60" } });
    const needs = needsForDays([kickoff], steps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    // Step at 14:00 ET = 19:00 UTC, minus 60 min = 18:00 UTC
    const endDate = new Date(needs[0]!.windowTo);
    expect(endDate.getUTCHours()).toBe(18);
  });

  it("optional rule produces optional need", () => {
    const checkin = makeRule({ id: "checkin", title: "Check-in", required: false, window: { from: "step_minus_10", to: "step" } });
    const needs = needsForDays([checkin], steps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    expect(needs[0]!.required).toBe(false);
  });

  it("rhythm_doesnt matches non-step days", () => {
    const restDay = makeRule({ days: "rest_days", daySemantics: "rhythm_doesnt", windowType: "clock", window: { from: "wake", to: "wake_plus_180" } });
    // Saturday is not a step day
    const needs = needsForDays([restDay], steps, tester, ["2026-12-06"]);
    expect(needs.length).toBe(1);
    // But Monday is a step day
    const needsMon = needsForDays([restDay], steps, tester, ["2026-12-08"]);
    expect(needsMon.length).toBe(0);
  });

  it("weekday list matches the right days (via daySemantics: weekdays)", () => {
    const lookback = makeRule({ days: ["sun"], daySemantics: "weekdays", windowType: "clock", window: { from: "18:00", to: "day_end" } });
    // 2026-12-06 is a Sunday, 2026-12-07 is a Monday
    const needsSun = needsForDays([lookback], steps, tester, ["2026-12-06"]);
    expect(needsSun.length).toBe(1);
    const needsMon = needsForDays([lookback], steps, tester, ["2026-12-07"]);
    expect(needsMon.length).toBe(0);
  });

  it("inactive rule produces no needs", () => {
    const inactive = makeRule({ active: false });
    const needs = needsForDays([inactive], steps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("onboarding rule skipped for active testers", () => {
    const onboarding = makeRule({ phase: "onboarding" });
    const needs = needsForDays([onboarding], steps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("produces no needs on dates with no steps for rhythm_applies rules", () => {
    const kickoff = makeRule({});
    const needs = needsForDays([kickoff], {}, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("#261 follow-up #12: a rule whose window is fully inside quiet hours produces a windowEmpty need", () => {
    // A rule with window 02:00–04:00 — fully inside quiet hours (22:00–09:00)
    const nightRule = makeRule({ id: "night-1", title: "Night rule", days: "every_day" as string, daySemantics: null, windowType: "clock", window: { from: "02:00", to: "04:00" } });
    const needs = needsForDays([nightRule], steps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    expect(needs[0]!.windowEmpty).toBe("window empty: quiet hours");
  });

  it("per-step expansion: checkin produces one need per step on a multi-step day", () => {
    const multiSteps: StepSchedule = {
      "2026-12-08": [{ time: "09:30", minutes: 30 }, { time: "14:00", minutes: 30 }],
    };
    const checkin = makeRule({ id: "checkin", title: "Check-in", required: false, window: { from: "step_minus_10", to: "step" } });
    const needs = needsForDays([checkin], multiSteps, tester, ["2026-12-08"]);
    expect(needs.length).toBe(2);
  });

  it("kickoff anchors to the earliest step on a multi-step day (one need)", () => {
    const multiSteps: StepSchedule = {
      "2026-12-08": [{ time: "14:00", minutes: 30 }, { time: "11:00", minutes: 30 }],
    };
    const kickoff = makeRule({ id: "kickoff", title: "Kickoff", window: { from: "wake", to: "step_minus_60" } });
    const needs = needsForDays([kickoff], multiSteps, tester, ["2026-12-08"]);
    // One need using earliest step (11:00): wake (09:00) to step_minus_60 (10:00).
    expect(needs.length).toBe(1);
    const endDate = new Date(needs[0]!.windowTo);
    // 10:00 ET = 15:00 UTC
    expect(endDate.getUTCHours()).toBe(15);
  });

  it("step keywords fall back to day_end when no expected_work_times (window collapses to empty)", () => {
    // A step_minus_10 → step window with no step time: both fall back to day_end.
    // from = day_end, to = day_end → from >= to → null window. No need generated.
    // Correct: no step time means nothing to check in on.
    const noTimes: StepSchedule = {};
    const checkin = makeRule({ id: "checkin", title: "Check-in", days: "every_day", daySemantics: null, window: { from: "step_minus_10", to: "step" } });
    const needs = needsForDays([checkin], noTimes, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("old-style days field still works with null daySemantics", () => {
    const everyDay = makeRule({ days: "every_day", daySemantics: null, windowType: "clock", window: { from: "wake", to: "wake_plus_180" } });
    const needs = needsForDays([everyDay], {}, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
  });
});
