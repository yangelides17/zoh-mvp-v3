import { describe, it, expect } from "vitest";
import { needsForDays } from "../src/schedule/needs.js";
import type { Rule, Plan } from "../src/db/schema.js";
import type { QuietClock } from "../src/time.js";

const TZ = "America/New_York";
const tester: QuietClock & { phase: string } = {
  timeZone: TZ,
  quietHoursStart: "22:00",
  quietHoursEnd: "09:00",
  phase: "active",
};

const plan: Pick<Plan, "stepTime" | "days" | "startDate" | "minutes" | "setupStep"> = {
  stepTime: "14:00",
  days: ["mon", "tue", "wed", "thu", "fri"],
  startDate: "2026-11-01",
  minutes: 30,
  setupStep: null,
};

function makeRule(overrides: Partial<Rule>): Pick<Rule, "id" | "title" | "days" | "window" | "required" | "phase" | "active"> {
  return {
    id: overrides.id ?? "rule-1",
    title: overrides.title ?? "Test Rule",
    days: overrides.days ?? "step_days",
    window: overrides.window ?? { from: "wake", to: "step_minus_60" },
    required: overrides.required ?? true,
    phase: (overrides.phase ?? "active") as "onboarding" | "active",
    active: overrides.active ?? true,
  };
}

describe("needsForDays", () => {
  it("produces a required kickoff on every step day", () => {
    const kickoff = makeRule({ id: "kickoff", title: "Kickoff", days: "step_days", required: true });
    // Monday through Friday are step days
    const dates = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]; // Mon-Fri
    const needs = needsForDays([kickoff], plan, tester, dates);
    expect(needs.length).toBe(5);
    needs.forEach((n) => expect(n.required).toBe(true));
    needs.forEach((n) => expect(n.ruleTitle).toBe("Kickoff"));
  });

  it("kickoff window starts at quiet hours end (wake time)", () => {
    const kickoff = makeRule({ days: "step_days", window: { from: "wake", to: "step_minus_60" } });
    const needs = needsForDays([kickoff], plan, tester, ["2026-12-08"]); // Tuesday
    expect(needs.length).toBe(1);
    // Quiet hours end at 09:00 ET
    const wakeEpoch = needs[0]!.windowFrom;
    const wakeDate = new Date(wakeEpoch);
    // In Eastern time, 09:00 on 2026-12-08 is 14:00 UTC (EST = UTC-5)
    expect(wakeDate.getUTCHours()).toBe(14); // 09:00 ET = 14:00 UTC
  });

  it("kickoff window ends at step_minus_60 (1 hour before step)", () => {
    const kickoff = makeRule({ days: "step_days", window: { from: "wake", to: "step_minus_60" } });
    const needs = needsForDays([kickoff], plan, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    // Step at 14:00 ET = 19:00 UTC, minus 60 min = 18:00 UTC
    const endDate = new Date(needs[0]!.windowTo);
    expect(endDate.getUTCHours()).toBe(18);
  });

  it("optional rule produces optional need", () => {
    const checkin = makeRule({ id: "checkin", title: "Check-in", required: false, window: { from: "step_minus_10", to: "step" } });
    const needs = needsForDays([checkin], plan, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    expect(needs[0]!.required).toBe(false);
  });

  it("rest_day rule matches non-step days", () => {
    const restDay = makeRule({ days: "rest_days", window: { from: "wake", to: "wake_plus_180" } });
    // Saturday is not a step day
    const needs = needsForDays([restDay], plan, tester, ["2026-12-06"]);
    expect(needs.length).toBe(1);
    // But Monday is a step day
    const needsMon = needsForDays([restDay], plan, tester, ["2026-12-08"]);
    expect(needsMon.length).toBe(0);
  });

  it("weekday list matches the right days", () => {
    const lookback = makeRule({ days: ["sun"], window: { from: "18:00", to: "day_end" } });
    // 2026-12-06 is a Sunday, 2026-12-07 is a Monday
    const needsSun = needsForDays([lookback], plan, tester, ["2026-12-06"]);
    expect(needsSun.length).toBe(1);
    const needsMon = needsForDays([lookback], plan, tester, ["2026-12-07"]);
    expect(needsMon.length).toBe(0);
  });

  it("inactive rule produces no needs", () => {
    const inactive = makeRule({ active: false });
    const needs = needsForDays([inactive], plan, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("onboarding rule skipped for active testers", () => {
    const onboarding = makeRule({ phase: "onboarding" });
    const needs = needsForDays([onboarding], plan, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("produces no needs without a plan for step_days", () => {
    const kickoff = makeRule({ days: "step_days" });
    const needs = needsForDays([kickoff], undefined, tester, ["2026-12-08"]);
    expect(needs.length).toBe(0);
  });

  it("#261 follow-up #1: setup_reminder default rule fires the evening before a step day when plan has setupStep", () => {
    const setupRule = makeRule({ id: "setup-1", title: "Setup reminder", days: "eve_of_step_days" as string, window: { from: "18:00", to: "day_end" } });
    const planWithSetup = { ...plan, setupStep: "Lay out gym clothes" };
    // Sunday Dec 7 is the eve of Monday Dec 8 (a step day)
    const needs = needsForDays([setupRule], planWithSetup, tester, ["2026-12-07"]);
    expect(needs.length).toBe(1);
    expect(needs[0]!.ruleTitle).toBe("Setup reminder");
    expect(needs[0]!.date).toBe("2026-12-07");
  });

  it("#261 follow-up #1: setup_reminder does not fire when plan has no setupStep", () => {
    const setupRule = makeRule({ id: "setup-1", days: "eve_of_step_days" as string });
    // plan.setupStep is null
    const needs = needsForDays([setupRule], plan, tester, ["2026-12-07"]);
    expect(needs.length).toBe(0);
  });

  it("#261 follow-up #12: a rule whose window is fully inside quiet hours produces a windowEmpty need", () => {
    // A rule with window 02:00–04:00 — fully inside quiet hours (22:00–09:00)
    const nightRule = makeRule({ id: "night-1", title: "Night rule", days: "every_day" as string, window: { from: "02:00", to: "04:00" } });
    const needs = needsForDays([nightRule], plan, tester, ["2026-12-08"]);
    expect(needs.length).toBe(1);
    expect(needs[0]!.windowEmpty).toBe("window empty: quiet hours");
  });
});
