/**
 * PR2 tests for call notes loading and structure: F2, S2, S3.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, onboardingCalls, type Tester } from "../src/db/schema.js";
import { createCoach } from "../src/coach/coach.js";
import { extractAgreedField, NOTES_INSTRUCTIONS } from "../src/onboarding/call.js";

let db: Db;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertOnboardingTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550199",
    name: "Kira",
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

/** System prompt text from the last coach call. */
const sys = (model: FakeClaudeModel) => model.requests[0]!.system.map((b) => b.text).join("\n");

// ── F2: the after-call text must include the actual call notes ──────────

describe("F2 · after-call text includes call notes", () => {
  it("the after-call prompt contains the call notes body, not just the heading", async () => {
    const tester = await insertOnboardingTester();
    const callNotes = "UNIQUE_CALL_NOTE_MARKER: They want to run a 5K by March\nAgreed on the call:\n- What: run 3 times a week\n- When: after work\n- How often: 3 times a week\n- How long: 30 minutes\n- Proof: photo";
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: callNotes,
    });

    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "send_this_text", input: { text: "Welcome, Kira!" } }] });
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.startText!({
      tester, turns: [], now: baseNow, moment: "after_call",
      goal: "First text after the onboarding call",
    });

    // The call notes body should be in the system prompt.
    expect(sys(model)).toContain("UNIQUE_CALL_NOTE_MARKER");
  });
});

// ── S2: the notes include timing from the call, not side remarks ────────

describe("S2 · the notes carry the agreed timing", () => {
  it("the after-call prompt contains 'after work' from the agreed section", async () => {
    const tester = await insertOnboardingTester();
    const callNotes = "Their goal and why it matters:\n- Running for fitness\nAgreed on the call:\n- What: run 3 times a week\n- When: after work around 6 PM\n- How often: 3 times a week\n- How long: 30 minutes\n- Proof: photo";
    await db.insert(onboardingCalls).values({
      testerId: tester.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: callNotes,
    });

    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "send_this_text", input: { text: "Welcome!" } }] });
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.startText!({
      tester, turns: [], now: baseNow, moment: "after_call",
      goal: "First text after the onboarding call",
    });

    // The agreed timing should be in the prompt, not just side remarks
    expect(sys(model)).toContain("after work");
  });
});

// ── S3: notes include "Agreed on the call" section ──────────────────────

describe("S3 · notes instructions include Agreed on the call", () => {
  it("NOTES_INSTRUCTIONS asks for the Agreed on the call section", () => {
    expect(NOTES_INSTRUCTIONS).toContain("Agreed on the call");
    expect(NOTES_INSTRUCTIONS).toContain("What:");
    expect(NOTES_INSTRUCTIONS).toContain("How often:");
    expect(NOTES_INSTRUCTIONS).toContain("When:");
    expect(NOTES_INSTRUCTIONS).toContain("Proof:");
  });

  it("extractAgreedField pulls the right value from notes", () => {
    const notes = "Who they are:\n- Alex, 28\nAgreed on the call:\n- What: run 3 times a week\n- When: after work\n- How often: 3 times a week\n- Proof: photo";
    expect(extractAgreedField(notes, "What")).toBe("run 3 times a week");
    expect(extractAgreedField(notes, "When")).toBe("after work");
    expect(extractAgreedField(notes, "How often")).toBe("3 times a week");
    expect(extractAgreedField(notes, "Proof")).toBe("photo");
  });
});
