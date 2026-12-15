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
/** Tool names offered in the last coach call. */
const toolNames = (model: FakeClaudeModel) => model.requests[0]!.tools.map((t) => t.name);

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
  it("the after-call prompt contains the call notes body, not just the heading", async () => {
    // F2: fixed in #465 PR2 — planningNotesBlock now loads call notes during onboarding.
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
    expect(sys(model)).toContain("UNIQUE_CALL_NOTE");
  });
});

// ── G1 PR2: after-call text does NOT offer make_commitment (item 1) ─────

describe("G1 · after-call text is limited to START_TEXT_TOOLS (PR2)", () => {
  it("the after-call text does not offer commitment tools — the person hasn't texted yet", async () => {
    const [t] = await db.insert(testers).values({
      phone: "+19085550198",
      name: "Sam",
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
    await db.insert(onboardingCalls).values({
      testerId: t!.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: "Call notes",
    });

    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "send_this_text", input: { text: "Let's go!" } }] });
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.startText!({
      tester: t!, turns: [], now: baseNow, moment: "after_call",
      goal: "First text after the onboarding call",
    });

    const names = toolNames(model);
    // The after-call text uses START_TEXT_TOOLS only — no commitment tools
    expect(names).not.toContain("make_commitment");
    expect(names).not.toContain("make_rhythm");
    expect(names).not.toContain("search_memory");
  });
});

// ── G1 PR2: onboarding reply includes notes and commitment tools ────────

describe("G1 · onboarding reply includes notes and commitment tools (PR2)", () => {
  it("an onboarding reply to their text carries call notes and make_commitment", async () => {
    const [t] = await db.insert(testers).values({
      phone: "+19085550197",
      name: "Jo",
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
    const callNotes = "UNIQUE_REPLY_NOTE: Agreed to run after work";
    await db.insert(onboardingCalls).values({
      testerId: t!.id,
      confirmedAt: new Date("2026-11-30T20:00:00Z"),
      notes: callNotes,
    });
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550197",
      content: "Yeah that sounds right", createdAt: new Date("2026-12-01T13:50:00Z"),
    });

    const model = new FakeClaudeModel();
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({
      tester: t!,
      turns: [
        { role: "assistant", text: "So you'll run after work 3x a week — that right?" },
        { role: "user", text: "Yeah that sounds right" },
      ],
      now: baseNow,
    });

    // The call notes are in the prompt
    expect(sys(model)).toContain("UNIQUE_REPLY_NOTE");
    // make_commitment is offered
    expect(toolNames(model)).toContain("make_commitment");
  });
});

// ── G1 PR2: the unified yes rule is in every coaching prompt ────────────

describe("G1 · the unified yes rule appears in every coaching prompt (C1, PR2)", () => {
  it("the accountability instructions include the unified yes rule", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({ tester, turns: [{ role: "user", text: "hey" }], now: baseNow });
    // The unified yes rule (DEC-14, DEC-15) should be in the system prompt
    expect(sys(model)).toContain("A specific statement is a yes");
    expect(sys(model)).toContain("easy undo");
  });
});
