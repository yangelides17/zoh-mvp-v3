/**
 * PR2 tests for the planner portrait: N11.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { plans, testers, onboardingCalls, type Tester } from "../src/db/schema.js";
import { buildPlanningPortrait } from "../src/planning/portrait.js";

let db: Db;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertOnboardingTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "onboarding",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
});

// ── N11: the planner's portrait shows what was agreed on the call ───────

describe("N11 · planner portrait includes agreed section", () => {
  it("the portrait contains the call notes during onboarding", async () => {
    const tester = await insertOnboardingTester();
    const callNotes = "Their goal and why it matters:\n- Running for fitness\nAgreed on the call:\n- What: run 3 times a week\n- When: after work around 6 PM\n- How often: 3 times a week\n- How long: 30 minutes\n- Proof: photo";
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: callNotes,
    });

    const portrait = await buildPlanningPortrait(db, tester, baseNow);
    // The agreed section should be in the portrait
    expect(portrait.text).toContain("Agreed on the call");
    expect(portrait.text).toContain("after work around 6 PM");
    expect(portrait.text).toContain("3 times a week");
  });

  it("filed notes are not shown (nightly pass has incorporated them)", async () => {
    const tester = await insertOnboardingTester();
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: "FILED_NOTES_MARKER",
      filedAt: new Date("2026-12-01T03:00:00Z"),
    });

    const portrait = await buildPlanningPortrait(db, tester, baseNow);
    expect(portrait.text).not.toContain("FILED_NOTES_MARKER");
  });
});
