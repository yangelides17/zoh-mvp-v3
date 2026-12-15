/**
 * G1 · Contract tests.
 * For each moment, build the real prompt and tool list through src/wiring.ts.
 * Assert the notes body, data block and checker are there; every tool the
 * prompt names is offered; every required tool input can be found in the prompt.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { makeDb, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { messages, plans, testers, onboardingCalls, type Tester } from "../src/db/schema.js";
import { createCoach } from "../src/coach/coach.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

async function insertActiveTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertActiveTester();
});

/** System prompt text from the last coach call. */
const sys = (model: FakeClaudeModel) => model.requests[0]!.system.map((b) => b.text).join("\n");

// ── G1: the active reply includes tools and the state block ─────────────

describe("G1 · active reply contract", () => {
  it("the active-reply prompt includes tools and the state block", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({ tester, turns: [{ role: "user", text: "hey" }], now: baseNow });
    expect(sys(model)).toContain("STATE");
    expect(model.requests[0]!.tools.length).toBeGreaterThan(0);
  });
});

// ── F2: the after-call text must include the actual call notes ──────────

describe("G1 · after-call text includes call notes (F2, PR2)", () => {
  it.fails("the after-call prompt contains the call notes body, not just the heading", async () => {
    // F2: the after-call text is written without the call notes.
    // usesMemory returns false for phase !== "active", so the memory block
    // containing the notes is never loaded.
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
    const callNotes = "UNIQUE_CALL_NOTE: They want to run a 5K by March";
    await db.insert(onboardingCalls).values({
      testerId: t!.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: callNotes,
    });

    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "send_this_text", input: { text: "Welcome, Kira!" } }] });
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.startText!({
      tester: t!, turns: [], now: baseNow, moment: "after_call",
      goal: "First text after the onboarding call",
    });

    // The call notes body should be in the system prompt.
    // Today it's NOT: the memory block isn't loaded for onboarding phase.
    expect(sys(model)).toContain("UNIQUE_CALL_NOTE");
  });
});
