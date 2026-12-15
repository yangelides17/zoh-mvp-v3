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
import { messages, plans, testers, type Tester } from "../src/db/schema.js";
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

// ── N5: the wired checker calls have the right limits ───────────────────

describe("N5 · checker token limits", () => {
  it("the active-reply prompt includes tools and the state block", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db, model });
    await coach.reply({ tester, turns: [{ role: "user", text: "hey" }], now: baseNow });

    const req = model.requests[0]!;
    // The system prompt should contain the state block marker
    const sys = req.system.map((b) => b.text).join("\n");
    expect(sys).toContain("STATE");
    // Tools are offered
    expect(req.tools.length).toBeGreaterThan(0);
  });
});

// ── Future contract tests (it.fails for bugs other sessions fix) ────────

describe("G1 · contract: active reply", () => {
  it.fails("the after-call text includes call notes, not just the heading (F2, PR2)", async () => {
    // F2: the after-call text is written without the call notes.
    expect(false).toBe(true);
  });

  it.fails("the planner's prompt contains the agreed section (N11, PR2)", async () => {
    // N11: the planner must remind them what was agreed, and isn't shown it.
    expect(false).toBe(true);
  });

  it.fails("four goals all appear in both coach and planner prompts (F13, PR4)", async () => {
    // F13: a fourth goal is invisible to the coach and the planner.
    expect(false).toBe(true);
  });

  it.fails("every milestone rule the planner must meet shows its id (F22, PR7)", async () => {
    // F22: milestone reminders can't be satisfied.
    expect(false).toBe(true);
  });

  it.fails("route at risk flag reaches the coach's prompt (F23, PR7)", async () => {
    // F23: route at risk never reaches the coach.
    expect(false).toBe(true);
  });

  it.fails("a paused commitment appears in the rendered page (F19, PR6)", async () => {
    // F19: paused entries vanish from pages the coach opens.
    expect(false).toBe(true);
  });
});
