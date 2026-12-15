/**
 * The onboarding_followup rule fires for onboarding testers: the dispatcher's required-rule check
 * lets them through (not just active testers), and the rule is required so it's checked directly.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { testers, type Tester } from "../src/db/schema.js";
import { ruleNeeds } from "../src/planning/rule-needs.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { zonedTime } from "../src/time.js";
import { echoWakeUp, makeDb, noopDayKeeper } from "./helpers.js";

const TZ = "America/New_York";
const DAY = "2026-12-15";
const at = (hhmm: string, date = DAY) => zonedTime(date, hhmm, TZ);

let ruleRuns = 0;
const log = { info(_ctx: unknown, msg?: string) { if (msg === "Required rule has no text planned; running planner") ruleRuns++; }, warn() {}, error() {}, debug() {} } as unknown as Logger;

let db: Db;
let tester: Tester;

beforeEach(async () => {
  ruleRuns = 0;
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  const [row] = await db.insert(testers).values({
    phone: "+19085550200", name: "Ava", phase: "onboarding", timeZone: TZ, timeZoneStatus: "confirmed",
    consentAt: at("12:00", "2026-12-01"), contextStartedAt: at("12:00", "2026-12-01"),
  }).returning();
  tester = row!;
  await copyRulesForTester(db, tester.id);
});

const fresh = async () => (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;

describe("onboarding follow-up rule", () => {
  it("ruleNeeds returns onboarding_followup as open and required for an onboarding tester", async () => {
    const needs = await ruleNeeds(db, tester, [DAY], at("10:00"));
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({ ruleTitle: "onboarding_followup", required: true, status: "open" });
  });

  it("checkRequiredNeeds runs the planner for the unmet onboarding_followup rule", async () => {
    const d = createDispatcher({
      db, log, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at("10:00"), wakeUp: echoWakeUp,
      runPlanner: async () => "ran",
    });
    // Tick twice: the first finds the unmet rule and runs the planner; the second should not re-run (marked).
    await d.tickTester(await fresh(), at("10:00")); await d.waitForPlanner();
    await d.tickTester(await fresh(), at("10:05")); await d.waitForPlanner();
    expect(ruleRuns).toBe(1);
  });

  it("does not run rhythm or silence checks for onboarding testers", async () => {
    let plannerCalls = 0;
    const d = createDispatcher({
      db, log, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at("10:00"), wakeUp: echoWakeUp,
      runPlanner: async () => { plannerCalls++; return "ran"; },
    });
    await d.tickTester(await fresh(), at("10:00")); await d.waitForPlanner();
    // Only the required-rule check should trigger; rhythm and silence checks are skipped.
    expect(plannerCalls).toBe(1);
    expect(ruleRuns).toBe(1);
  });
});
