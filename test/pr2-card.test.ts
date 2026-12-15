/**
 * PR2 tests for the summary card gate: N12.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { plans, testers, onboardingCalls, type Tester } from "../src/db/schema.js";
import { makeCard } from "../src/onboarding/call.js";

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

// ── N12: no card without a commitment ───────────────────────────────────

describe("N12 · summary card requires a commitment", () => {
  it("makeCard refuses when confirmed but no commitment exists", async () => {
    const tester = await insertOnboardingTester();
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      planLockedAt: new Date("2026-11-30T20:00:00Z"),
      notes: "Some call notes",
      transcript: "Speaker 1: What's your goal?",
    });

    const model = new FakeClaudeModel();
    const result = await makeCard({ db, model }, tester.id, baseNow);
    // Should be a string error, not an OnboardingCall
    expect(typeof result).toBe("string");
    expect(result).toContain("committed");
  });

  it("makeCard succeeds once a commitment exists", async () => {
    const tester = await insertOnboardingTester();
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      planLockedAt: new Date("2026-11-30T20:00:00Z"),
      notes: "Some call notes",
      transcript: "Speaker 1: What's your goal?",
    });
    // Seed a commitment
    await seedCommitment(db, tester, new Date("2026-12-01T13:00:00Z"));

    const cardText = "Summary:\nA great session.\nWhat we learned:\nAlex wants to read more.\nTheir feedback:\nnone given\nThe plan:\nRead 10 pages daily.\nNot true:";
    const model = new FakeClaudeModel(cardText);
    const result = await makeCard({ db, model }, tester.id, baseNow);
    // Should be an OnboardingCall, not a string
    expect(typeof result).not.toBe("string");
  });
});
