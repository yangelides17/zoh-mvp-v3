import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COACH_MAX_TOKENS, createCoach } from "../src/coach/coach.js";
import { effortFor } from "../src/coach/effort.js";
import type { CoachState } from "../src/coach/state.js";
import { CONSOLE_MAX_TOKENS } from "../src/console/chat.js";
import { messages } from "../src/db/schema.js";
import { DEV, FakeClaudeModel, ME, WESTERN, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";
import { at, plan, state, tester, week } from "./sheet-fixtures.js";

/**
 * #308: high effort only where ZOH makes a decision; medium everywhere else. #445: steps are the planning pass's,
 * so what's left at high is an onboarding call and the Sunday recap text.
 */

const SUNDAY = { today: "2026-11-15", now: at("2026-11-15T22:00:00Z"), plan: plan({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }) };

const CASES: { name: string; state: CoachState; effort: "medium" | "high" }[] = [
  { name: "onboarding", state: state({ tester: tester({ phase: "onboarding" }) }), effort: "medium" },
  { name: "ZOH on an onboarding call", state: state({ onboardingCall: { notesReady: true } }), effort: "high" },
  { name: "ordinary chat", state: state(), effort: "medium" },
  { name: "Sunday week talk", state: state({ ...SUNDAY, week: week({ recapped: true }) }), effort: "medium" },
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

  it("an onboarding reply runs at medium, each round, and the text's record says so", async () => {
    model.script({ tools: [{ name: "save_preference", input: { note: "mornings" } }] }, "Yo! I'm ZOH… What's your name?");
    await text("Start");
    expect(model.requests.map((r) => r.effort)).toEqual(["medium", "medium"]);
    expect((await lastInbound()).timings).toMatchObject({ claude_effort: "medium,medium", claude_stop: "tool_use,end_turn" });
  });

  it("every coach and console call has room for 16,000 tokens", () => {
    expect(COACH_MAX_TOKENS).toBe(16_000);
    expect(CONSOLE_MAX_TOKENS).toBe(16_000);
  });
});
