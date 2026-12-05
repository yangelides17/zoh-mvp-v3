import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COACH_MAX_TOKENS, createCoach } from "../src/coach/coach.js";
import { effortFor } from "../src/coach/effort.js";
import type { CoachState } from "../src/coach/state.js";
import { CONSOLE_MAX_TOKENS } from "../src/console/chat.js";
import { messages } from "../src/db/schema.js";
import { getTesterByPhone, updateTester } from "../src/testers/testers.js";
import { DEV, FakeClaudeModel, ME, WESTERN, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";
import { at, day, plan, state, tester, week } from "./sheet-fixtures.js";

/**
 * #308: high effort only where ZOH makes a decision (the plan, the next step, the week talk); medium everywhere
 * else. Plain states, as in moment-loading (Tuesday Nov 10, 10 am, a step day, unless a case says otherwise).
 */

const SUNDAY = { today: "2026-11-15", now: at("2026-11-15T22:00:00Z"), plan: plan({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }) };
const DONE_WITH_PROOF = { todayRow: day({ status: "done" }), proof: { today: 1, zohTextsSince: 1 } as unknown as CoachState["proof"] };
const LANDED = { ...DONE_WITH_PROOF, reflection: { open: false, closedBy: "landed" as const, answered: true } };
const NEXT_AGREED = { nextRow: day({ date: "2026-11-11", step: "Run 25 minutes", agreedAt: at("2026-11-10T16:00:00Z") }) };

const CASES: { name: string; state: CoachState; effort: "medium" | "high" }[] = [
  { name: "onboarding", state: state({ tester: tester({ phase: "onboarding" }) }), effort: "medium" },
  { name: "planning: agreeing the plan", state: state({ tester: tester({ phase: "planning" }) }), effort: "high" },
  { name: "ZOH on an onboarding call", state: state({ onboardingCall: { notesReady: true } }), effort: "high" },
  { name: "ordinary step-day chat before the step", state: state(), effort: "medium" },
  { name: "an open reflection", state: state({ ...DONE_WITH_PROOF, reflection: { open: true, answered: true } }), effort: "medium" },
  { name: "the next step being decided (reflection landed)", state: state(LANDED), effort: "high" },
  { name: "a reflection that closed on its own still leaves the next step to decide", state: state({ ...DONE_WITH_PROOF, reflection: { open: false, closedBy: "quiet", answered: false } }), effort: "high" },
  { name: "the next step already agreed", state: state({ ...LANDED, ...NEXT_AGREED }), effort: "medium" },
  { name: "Sunday before the recap", state: state({ ...SUNDAY, week: week() }), effort: "medium" },
  { name: "Sunday week talk after the recap", state: state({ ...SUNDAY, week: week({ recapped: true }) }), effort: "high" },
  { name: "Sunday week talk once the next step is agreed", state: state({ ...SUNDAY, week: week({ recapped: true }), ...NEXT_AGREED }), effort: "medium" },
  { name: "the 6 pm Sunday recap text", state: state({ ...SUNDAY, week: week(), nudgeMoment: "lookback" }), effort: "high" },
  { name: "a morning kickoff", state: state({ nudgeMoment: "kickoff" }), effort: "medium" },
];

describe("effort by moment (#308)", () => {
  for (const c of CASES) {
    it(`${c.name} → ${c.effort}`, () => {
      expect(effortFor(c.state)).toBe(c.effort);
    });
  }
});

describe("with the step designer (#312)", () => {
  it("the plan is the designer's decision, so a planning reply drops to medium; an onboarding call (no designer) stays high", () => {
    expect(effortFor(state({ tester: tester({ phase: "planning" }) }), true)).toBe("medium");
    expect(effortFor(state({ onboardingCall: { notesReady: true } }), true)).toBe("high");
    expect(effortFor(state(LANDED), true)).toBe("medium");
  });
});

describe("through the real coach (#308)", () => {
  let t: TestApp;
  let model: FakeClaudeModel;
  beforeEach(async () => {
    const { db } = await makeDb();
    model = new FakeClaudeModel();
    t = await makeApp({ replier: createCoach({ db, model }) });
    await onTextOnboarding(db, ME, WESTERN, DEV);
  });
  afterEach(async () => {
    await t.close();
  });
  async function text(content: string) {
    await postWebhook(t, inboundEvent({ content, from_number: ME, number: ME }));
    await t.queue.idle();
  }
  const lastInbound = async () => (await t.db.select().from(messages).where(eq(messages.direction, "inbound"))).at(-1)!;

  it("an onboarding reply runs at medium, a planning reply at high, and each text's record says so", async () => {
    model.script("Yo! I'm ZOH… What's your name?");
    await text("Start");
    expect(model.requests.map((r) => r.effort)).toEqual(["medium"]);
    expect((await lastInbound()).timings).toMatchObject({ claude_effort: "medium", claude_stop: "end_turn" });

    await updateTester(t.db, (await getTesterByPhone(t.db, ME))!.id, { phase: "planning" });
    model.script({ tools: [{ name: "save_preference", input: { note: "mornings" } }] }, "Here's the plan…");
    await text("mornings work best");
    expect(model.requests.slice(1).map((r) => r.effort)).toEqual(["high", "high"]);
    expect((await lastInbound()).timings).toMatchObject({ claude_effort: "high,high", claude_stop: "tool_use,end_turn" });
  });

  it("every coach and console call has room for 16,000 tokens", () => {
    expect(COACH_MAX_TOKENS).toBe(16_000);
    expect(CONSOLE_MAX_TOKENS).toBe(16_000);
  });
});
