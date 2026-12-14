import * as prompt from "../src/coach/prompt.js";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COACH_HISTORY_CAP, createCoach, DECLINE_NOTE, hasToolNameLine, MAX_ROUNDS, NOT_SENT_NOTE, readsAsSendDecision, TOOL_AS_TEXT_NOTE, withoutToolNames } from "../src/coach/coach.js";
import {
  buildStateBlock,
  OPENING_BRIEF,
  EXAMPLES,
  FIXED_INSTRUCTIONS,
  GOALS,
  fullVoiceInstructions,
  instructionsFor,
  ONBOARDING,
  PLAN_AGREEMENT,
  PROMPT_BUDGET_CHARS,
  WEEK_LOOKBACK,
  TODAYS_STEP,
} from "../src/coach/prompt.js";
import { loadVoiceDoc, RULE_KEYS, splitVoicePage, voiceForCoach, VOICE_DOC_PATH } from "../src/coach/voice.js";
import { readFileSync } from "node:fs";
import { loadCoachState, onboardingComplete } from "../src/coach/state.js";
import { runTool, TOOL_DEFINITIONS } from "../src/coach/tools.js";
import { WATCH_VIDEO_TOOL } from "../src/coach/web.js";
import { MEMORY_TOOL_DEFINITIONS } from "../src/memory/coach-tools.js";
import type { Db } from "../src/db/client.js";
import { flags, messages, planInputs, type Tester } from "../src/db/schema.js";
import { FALLBACK_REPLY, SYSTEM_DOWN_REPLY } from "../src/pipeline/inbound.js";
import { OPT_OUT_CONFIRMATION } from "../src/testers/commands.js";
import { getTesterByPhone, updateTester } from "../src/testers/testers.js";
import { DEV, FakeClaudeModel, ME, WESTERN, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

// #75: exactly the spec's 10 lines, in order; "Something else" stays hidden.
const GOAL_LINES = [
  "• Put AI to work for you",
  "• Read & learn more (books, ideas, any topic)",
  "• Start something on the side",
  "• Focus & get more done",
  "• Speak & connect better",
  "• Get fitter",
  "• Eat better",
  "• Sleep better",
  "• Learn a fun skill (Rubik's cube, card trick, play a song, drawing)",
  "• Not sure? Let's figure it out together",
];

let t: TestApp;
let model: FakeClaudeModel;

async function text(from: string, content: string, extra: Record<string, unknown> = {}) {
  const res = await postWebhook(t, inboundEvent({ content, from_number: from, number: from, ...extra }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}

async function tester(phone = ME): Promise<Tester> {
  const row = await getTesterByPhone(t.db, phone);
  if (!row) throw new Error("no tester row");
  return row;
}

async function inputs(phone = ME) {
  const row = await tester(phone);
  return (await t.db.select().from(planInputs).where(eq(planInputs.testerId, row.id)))[0];
}

const sent = () => t.sendblue.sends.map((s) => s.content);

beforeEach(async () => {
  const { db } = await makeDb();
  model = new FakeClaudeModel();
  t = await makeApp({ replier: createCoach({ db, model }) });
  // #282: these tests are about text onboarding, which new numbers no longer start in.
  await onTextOnboarding(db, ME, WESTERN, DEV);
});
afterEach(async () => {
  await t.close();
});

describe("first text", () => {
  it("creates the tester and asks the coach with first-text state, the intro rules and the goal list", async () => {
    model.script("Yo! I'm ZOH…");
    await text(ME, "Start");

    expect(await tester()).toMatchObject({ phase: "onboarding", name: null, goalSlug: null });
    expect(model.requests).toHaveLength(1);
    const req = model.requests[0]!;
    expect(req.system[0]).toMatchObject({ text: FIXED_INSTRUCTIONS, cache_control: { type: "ephemeral" } });
    // #314 PR 2: text onboarding (dormant) runs on the new core: the brief and the page's core, with CORE_VOICE gone.
    expect(req.system[0]!.text.startsWith(OPENING_BRIEF)).toBe(true);
    for (const heading of ["## What comes first", "## How ZOH talks", "## Lines it holds", "## Using what you know"]) expect(req.system[0]!.text).toContain(heading);
    expect("CORE_VOICE" in prompt).toBe(false);
    expect(req.system[0]!.text).toContain('they can text "stop" anytime');
    // The coaching-style line belongs in the intro, not dropped mid-conversation.
    expect(req.system[0]!.text).toContain('"stop" anytime, and they can change how you coach anytime');
    expect(req.system[0]!.text.match(/change how you coach/g)).toHaveLength(1);
    expect(req.system[0]!.text).toContain("help them get better at one thing, a small step a day");
    const state = model.stateOf();
    // #199: the sheet states the facts (first text, no name, no goal, the exact goal lines); what to ask is ONBOARDING's.
    expect(state).toContain("First text from this tester: yes\n");
    expect(state).toContain("Name: not given yet");
    expect(state).toContain("Goal: not chosen yet");
    expect(ONBOARDING).toContain(`no name yet either: "What's your name, and what are you looking to work on?" (the only text with two questions)`);
    expect(ONBOARDING).toContain("followed by the state's goal list, exactly those lines");
    expect(state).toContain(`Goal list:\n${GOAL_LINES.join("\n")}\n`);
    expect(state).not.toContain("• Something else");
    expect(state).toContain("Time zone: Eastern (assumed");
    // #309: their text, then the app note with the sheet; the API caches up to the end itself.
    expect(req.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Start" }] }, { role: "system", content: [{ type: "text", text: state }] }]);
    expect(req.cacheLast).toBe(true);
    expect(sent()).toEqual(["Yo! I'm ZOH…"]);
  });

  it("asks only for the name when the first text gives a goal without one", async () => {
    model.script({ tools: [{ name: "choose_goal", input: { slug: "nutrition" } }] }, "150g a day, let's go! I'm ZOH… What's your name?");
    await text(ME, "hey wanna hit 150g protein a day");
    // #199: the facts on the sheet; skipping the list and asking the name are ONBOARDING's.
    expect(model.stateOf()).toContain("First text from this tester: yes\n");
    expect(model.stateOf()).toContain("Name: not given yet");
    expect(model.stateOf()).toContain("Goal: Eat better");
    expect(ONBOARDING).toContain("Goal known: skip the list; react to it in a few words inside the greeting");
    expect(ONBOARDING).toContain("Then their name if not given, otherwise the next open question.");
  });

  it("asks only for the goal when the first text gives a name without one", async () => {
    model.script({ tools: [{ name: "save_name", input: { name: "Pat" } }] }, "Pat! I'm ZOH…");
    await text(ME, "hi, I'm Pat");
    // #199: the facts on the sheet; the ask is ONBOARDING's.
    expect(model.stateOf()).toContain("First text from this tester: yes\n");
    expect(model.stateOf()).toContain("Name: Pat");
    expect(model.stateOf()).toContain("Goal: not chosen yet");
    expect(ONBOARDING).toContain("No goal yet: ask what they're looking to work on, followed by the state's goal list");
  });

  it("is no longer the first text once ZOH has replied", async () => {
    await text(ME, "Start");
    await text(ME, "Alex");
    expect(model.stateOf()).toContain("First text from this tester: no");
  });

  it("saves a name and goal given in the first text and keeps the state current within the reply", async () => {
    model.script(
      { tools: [{ name: "save_name", input: { name: "Maya" } }, { name: "choose_goal", input: { slug: "reading" } }] },
      { tools: [{ name: "save_plan_inputs", input: { what: "stoic philosophy", where: "home", when: "mornings before work", how_long: "10 min" } }] },
      "Maya! I'm ZOH…",
    );
    await text(ME, "hi! I'm Maya, I want to read about stoicism every morning at home before work, maybe 10 min");
    expect(await tester()).toMatchObject({ name: "Maya", goalSlug: "reading" });
    // #199: the sheet keeps up within the reply (facts); what to ask from them is ONBOARDING's.
    expect(model.stateOf(0)).toContain("Name: not given yet");
    expect(model.stateOf(0)).toContain("Goal: not chosen yet");
    expect(model.stateOf(1)).toContain("First text from this tester: yes\n");
    expect(model.stateOf(1)).toContain("Name: Maya");
    expect(model.stateOf(1)).toContain("Goal: Read & learn more (books, ideas, any topic) [reading]");
    // All of reading's required questions were answered at once, so this is already the recap turn.
    expect((await tester()).phase).toBe("planning");
    expect(model.stateOf()).toContain("ONBOARDING JUST FINISHED");
  });
});

describe("tools", () => {
  let db: Db;
  const at = new Date("2026-10-27T15:00:00Z");
  async function state(phone = ME) {
    return loadCoachState(db, await tester(phone), { now: at, isFirstText: false });
  }
  const run = async (name: string, input: unknown, phone = ME) => runTool(db, await state(phone), name, input, at);

  beforeEach(async () => {
    db = t.db;
    await text(ME, "Start");
    await text(WESTERN, "Start");
  });

  it("notes a possibly non-Eastern time zone without asking the city during onboarding", async () => {
    await text(WESTERN, "hey");
    const westernState = model.stateOf();
    // #199: the sheet states the guess; #314: not asking during onboarding is set_time_zone's own description.
    expect(westernState).toContain("Time zone: possibly outside Eastern (from their area code), best guess America/Denver; their city not known yet");
    expect(TOOL_DEFINITIONS.find((x) => x.name === "set_time_zone")!.description).toContain("not asked during onboarding (it comes before their plan)");
    expect(FIXED_INSTRUCTIONS).not.toMatch(/ask (their|what) city/);
    expect((await tester(WESTERN)).timeZoneStatus).toBe("needs_city");
  });

  it("save_name saves the name and rejects an empty one", async () => {
    expect(await run("save_name", { name: "  " })).toMatchObject({ ok: false });
    expect(await run("save_name", { name: "Alex" })).toMatchObject({ ok: true });
    expect((await tester()).name).toBe("Alex");
  });

  it("choose_goal saves a listed goal and rejects an unknown slug", async () => {
    expect(await run("choose_goal", { slug: "juggling" })).toMatchObject({ ok: false, error: expect.stringContaining("Unknown goal") });
    expect((await tester()).goalSlug).toBeNull();
    expect(await run("choose_goal", { slug: "exercise", accepted: true })).toMatchObject({ ok: false });
    expect(await run("choose_goal", { slug: "exercise" })).toMatchObject({ ok: true });
    expect((await tester()).goalSlug).toBe("exercise");
    expect(await inputs()).toMatchObject({ goalSlug: "exercise", what: null });
  });

  it("a declined something-else saves an off_list_goal flag and no goal", async () => {
    expect(await run("choose_goal", { slug: "something_else", description: "learn guitar" })).toMatchObject({ ok: false });
    expect(await run("choose_goal", { slug: "something_else", description: "learn guitar", accepted: false })).toMatchObject({ ok: true });
    expect((await tester()).goalSlug).toBeNull();
    expect(await inputs()).toBeUndefined();
    expect(await db.select().from(flags)).toEqual([expect.objectContaining({ kind: "off_list_goal", detail: "learn guitar" })]);
    expect((await state()).declinedGoals).toEqual(["learn guitar"]);
  });

  it("an accepted something-else is stored with its description", async () => {
    expect(await run("choose_goal", { slug: "something_else", description: "daily stretching", accepted: true })).toMatchObject({ ok: true });
    expect((await tester()).goalSlug).toBe("something_else");
    expect((await inputs())?.extraNotes).toEqual({ goal_description: "daily stretching" });
    expect(await db.select().from(flags)).toHaveLength(0);
    expect(buildStateBlock(await state())).toContain("Goal: Something else (daily stretching) [something_else]");
  });

  it("save_plan_inputs saves several answers at once and none of them shows as still open", async () => {
    expect(await run("save_plan_inputs", { what: "lifting" })).toMatchObject({ ok: false, error: "Choose a goal first." });
    await run("choose_goal", { slug: "exercise" });
    expect(await run("save_plan_inputs", {})).toMatchObject({ ok: false });
    expect(await run("save_plan_inputs", { what: "lifting", mood: "great" })).toMatchObject({ ok: false });
    expect(await run("save_plan_inputs", { where: "home, dumbbells", when: "mornings 7:30", how_long: "20 min" })).toMatchObject({
      ok: true,
    });
    expect(await inputs()).toMatchObject({ where: "home, dumbbells", when: "mornings 7:30", howLong: "20 min", what: null });
    const s = await state();
    expect(s.openRequired.map((q) => q.key)).toEqual(["what"]);
    expect(s.openOptional.map((q) => q.key)).toEqual(["tracks_with"]);
    const block = buildStateBlock(s);
    expect(block).toContain("- where: home, dumbbells\n- when: mornings 7:30\n- how long: 20 min");
    expect(block).toContain("Still open, required: what [what] (what they like and have done before;");
    // #199: "ask only if it fits" is ONBOARDING's, not the sheet's.
    expect(block).toContain("Still open, optional: tracks with [tracks_with] (any workout app or wearable they use)");
    expect(ONBOARDING).toContain("Optional ones only when they fit");
    // A later answer overwrites the earlier one.
    await run("save_plan_inputs", { when: "evenings" });
    expect(await inputs()).toMatchObject({ when: "evenings", where: "home, dumbbells" });
  });

  it("save_plan_inputs rejects a question the goal doesn't use", async () => {
    await run("choose_goal", { slug: "ai" });
    expect(await run("save_plan_inputs", { where: "the office" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("where doesn't apply"),
    });
    expect((await inputs())?.where).toBeNull();
  });

  it("set_time_zone only works when the status is needs_city, and only with a real zone", async () => {
    expect(await run("set_time_zone", { city: "Chicago", time_zone: "America/Chicago" })).toMatchObject({ ok: false });
    expect((await tester()).timeZone).toBe("America/New_York");
    expect(await run("set_time_zone", { city: "Denver", time_zone: "Mountain" }, WESTERN)).toMatchObject({ ok: false });
    expect(await run("set_time_zone", { city: "Boulder", time_zone: "America/Denver" }, WESTERN)).toMatchObject({ ok: true });
    expect(await tester(WESTERN)).toMatchObject({ timeZone: "America/Denver", timeZoneStatus: "confirmed" });
    expect(await run("set_time_zone", { city: "LA", time_zone: "America/Los_Angeles" }, WESTERN)).toMatchObject({ ok: false });
  });

  it("set_quiet_hours saves 24-hour times and rejects anything else", async () => {
    expect(await run("set_quiet_hours", { start: "11pm", end: "7am" })).toMatchObject({ ok: false });
    expect(await run("set_quiet_hours", { start: "23:00", end: "23:00" })).toMatchObject({ ok: false });
    expect(await run("set_quiet_hours", { start: "23:00", end: "07:30" })).toMatchObject({ ok: true });
    expect(await tester()).toMatchObject({ quietHoursStart: "23:00", quietHoursEnd: "07:30" });
  });

  it("save_preference creates Coaching entries, no longer writes styleNotes (#410)", async () => {
    model.script({ tools: [{ name: "save_preference", input: { preference: "no emojis" } }] }, "Got it, no emojis.");
    await text(ME, "no emojis pls");
    model.script({ tools: [{ name: "save_preference", input: { preference: "chill out" } }] }, "Dialing it back.");
    await text(ME, "chill out a bit");
    // #410: styleNotes is no longer written — it stays at its initial value
    expect((await tester()).styleNotes).toBe("");
  });

  it("rejects unknown tools", async () => {
    expect(await run("propose_plan", {})).toMatchObject({ ok: false });
  });

  it("sends a rejected call back to Claude as an error so it can fix it", async () => {
    model.script({ tools: [{ name: "choose_goal", input: { slug: "juggling" } }] }, "Which one sounds best?");
    await text(ME, "juggling");
    const results = model.requests.at(-1)!.messages.at(-1)!;
    expect(results.content).toEqual([
      expect.objectContaining({ type: "tool_result", is_error: true, content: expect.stringContaining("Unknown goal") }),
    ]);
    expect(sent().at(-1)).toBe("Which one sounds best?");
  });
});

describe("finishing onboarding", () => {
  it("moves to planning when the last required answer is saved; that reply carries on into the plan with no recap; later texts don't restart onboarding", async () => {
    model.script(
      "intro",
      { tools: [{ name: "save_name", input: { name: "Alex" } }, { name: "choose_goal", input: { slug: "exercise" } }] },
      "Let's go, Alex. Have you lifted before?",
      { tools: [{ name: "save_plan_inputs", input: { what: "dumbbells, used to lift in college" } }] },
      "When are you free?",
      { tools: [{ name: "save_plan_inputs", input: { when: "mornings 7:30", how_long: "20 min" } }] },
      "Where will you work out?",
    );
    await text(ME, "Start");
    await text(ME, "Alex. Exercise, wanna get back to the gym");
    await text(ME, "used to lift in college");
    await text(ME, "mornings 7:30, 20 min tops");
    expect((await tester()).phase).toBe("onboarding");
    expect(model.stateOf()).toContain("Still open, required: where [where]");
    // #199: "not finished" is the phase, a fact; no recap or plan talk until then is ONBOARDING's.
    expect(model.stateOf()).toContain("Phase: onboarding");
    expect(model.stateOf()).not.toContain("ONBOARDING JUST FINISHED");
    expect(ONBOARDING).toContain("No recap or plan talk until the state says onboarding just finished.");

    // Get fitter needs where; tracks_with is optional, so it doesn't hold onboarding open.
    model.script({ tools: [{ name: "save_plan_inputs", input: { where: "home, has dumbbells" } }] }, "Which exercises do you like doing with the dumbbells?");
    await text(ME, "at home, I've got dumbbells");
    expect((await tester()).phase).toBe("planning");
    expect(await inputs()).toMatchObject({ where: "home, has dumbbells", tracksWith: null });
    const handoff = model.stateOf();
    // #199: the sheet states it finished; carrying on with no recap is ONBOARDING's, in the prompt this reply reads.
    expect(handoff).toContain("ONBOARDING JUST FINISHED with this text: every required answer is saved.");
    expect(handoff).toContain("Moments now: Plan agreement");
    expect(ONBOARDING).toContain("carry straight on into PLAN AGREEMENT with no recap");
    expect(ONBOARDING).toContain("without saying you have everything");
    expect(model.requests.at(-1)!.system[0]!.text).toContain(ONBOARDING);
    expect(handoff).not.toMatch(/buffering|on its way/);
    expect(handoff).toContain("Still open, required: none");
    expect(handoff).toContain("Plan: not proposed yet");
    expect(model.requests.at(-1)!.messages.findLast((m) => m.role === "user")!.content).toEqual([
      expect.objectContaining({ content: expect.stringContaining("Onboarding finished: ask the next thing the plan needs, or bridge into the plan") }),
    ]);
    // #443: the reply that finishes onboarding can create a commitment and rhythm.
    expect(model.requests.at(-1)!.tools.map((x) => x.name)).toEqual(expect.arrayContaining(["make_commitment", "make_rhythm"]));

    model.script("Here's your plan…");
    await text(ME, "rows and presses mostly");
    const later = model.stateOf();
    expect(later).toContain("Phase: planning");
    expect(later).not.toContain("ONBOARDING JUST FINISHED");
    expect(later).toContain("Still open, required: none");
    // #200: plan agreement is in the part a planning reply loads, after the core.
    const fixed = model.requests.at(-1)!.system.map((b) => b.text).join("\n\n");
    expect(fixed).toContain(`## Plan agreement\n\n${GOALS.plan}`);
    expect(fixed).not.toContain("PLAN COMING");
    expect(model.requests.at(-1)!.tools.map((x) => x.name)).not.toContain("choose_goal");
    expect((await tester()).phase).toBe("planning");
  });

  it("doesn't finish without a goal, or with optional questions only", async () => {
    model.script({ tools: [{ name: "choose_goal", input: { slug: "nutrition" } }] }, "ok");
    await text(ME, "nutrition");
    model.script({ tools: [{ name: "save_plan_inputs", input: { what: "120g protein" } }] }, "ok");
    await text(ME, "120g protein a day");
    expect((await tester()).phase).toBe("onboarding");
    // tracks_with is optional on every starter: it doesn't finish onboarding.
    model.script({ tools: [{ name: "save_plan_inputs", input: { tracks_with: "MyFitnessPal" } }] }, "ok");
    await text(ME, "I use MyFitnessPal");
    expect((await tester()).phase).toBe("onboarding");
    model.script({ tools: [{ name: "save_plan_inputs", input: { when: "8 pm", how_long: "10 min" } }] }, "recap");
    await text(ME, "8pm, 10 min to log it");
    expect((await tester()).phase).toBe("planning");
  });

  it("requires what, when and how long on every starter, plus where for Get fitter; tracks_with is optional", async () => {
    await text(ME, "Start");
    const row = await tester();
    const required: Record<string, string[]> = {};
    const optional: Record<string, string[]> = {};
    for (const slug of ["ai", "reading", "side_project", "deep_work", "speak_connect", "exercise", "nutrition", "bedtime", "fun_skill", "something_else"]) {
      await updateTester(t.db, row.id, { goalSlug: slug });
      const s = await loadCoachState(t.db, await tester(), { now: new Date(), isFirstText: false });
      required[slug] = s.openRequired.map((q) => q.key);
      optional[slug] = s.openOptional.map((q) => q.key);
    }
    const base = ["what", "when", "how_long"];
    expect(required).toEqual({
      ai: base,
      reading: base,
      side_project: base,
      deep_work: base,
      speak_connect: base,
      exercise: ["what", "where", "when", "how_long"],
      nutrition: base,
      bedtime: base,
      fun_skill: base,
      something_else: base,
    });
    for (const keys of Object.values(optional)) expect(keys).toContain("tracks_with");
  });

  it("every starter can be chosen and finishes onboarding only once what, when and how long are saved; reflection is gone", async () => {
    await text(ME, "Start");
    const at = new Date("2026-10-27T15:00:00Z");
    const state = async () => loadCoachState(t.db, await tester(), { now: at, isFirstText: false });
    const run = async (name: string, input: unknown) => runTool(t.db, await state(), name, input, at);
    const starters = (await state()).goals.map((g) => g.slug).filter((slug) => slug !== "something_else");
    expect(starters).toHaveLength(9);
    for (const slug of starters) {
      expect(await run("choose_goal", { slug })).toMatchObject({ ok: true });
      expect(await run("save_plan_inputs", { what: "something concrete", when: "7:30 am" })).toMatchObject({ ok: true });
      expect(onboardingComplete(await state())).toBe(false);
      expect(await run("save_plan_inputs", { how_long: "15 min" })).toMatchObject({ ok: true });
      if (slug === "exercise") {
        expect(onboardingComplete(await state())).toBe(false);
        expect(await run("save_plan_inputs", { where: "the park" })).toMatchObject({ ok: true });
      }
      expect(onboardingComplete(await state())).toBe(true);
    }
    expect(await run("choose_goal", { slug: "reflection" })).toMatchObject({ ok: false, error: expect.stringContaining("Unknown goal") });
  });
});

describe("memory", () => {
  it("sees the whole conversation since context start, past 12 messages", async () => {
    for (let i = 1; i <= 10; i++) await text(ME, `text ${i}`);
    const msgs = model.requests.at(-1)!.messages;
    // 10 inbound + 9 replies, merged into alternating turns, then the app note (#309).
    expect(msgs).toHaveLength(20);
    expect(msgs.at(-1)!.role).toBe("system");
    expect(msgs[0]).toEqual({ role: "user", content: [{ type: "text", text: "text 1" }] });
    expect(COACH_HISTORY_CAP).toBeGreaterThanOrEqual(200);
  });

  it("sees nothing from before a reset", async () => {
    await text(DEV, "old stuff, I'm Stamati");
    await text(DEV, "more old stuff");
    await text(DEV, "reset");
    expect(model.stateOf()).toContain("First text from this tester: yes");
    expect(model.requests.at(-1)!.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "reset" }] });
    expect(model.requests.at(-1)!.messages).toHaveLength(2);
    await text(DEV, "hey");
    const contents = JSON.stringify(model.requests.at(-1)!.messages);
    expect(contents).not.toContain("old stuff");
  });

  it("keeps showing photos to the coach", async () => {
    await text(ME, "look", { media_url: "https://cdn.example/photo.jpg" });
    const content = model.requests.at(-1)!.messages[0]!.content as { type: string }[];
    expect(content.map((b) => b.type)).toEqual(["image", "text"]);
    expect(content[1]).toEqual({ type: "text", text: "[Sent a photo]\nlook" });
  });
});

describe("opting out and failures", () => {
  it('"stop" never reaches the coach', async () => {
    await text(ME, "stop");
    expect(model.requests).toHaveLength(0);
    expect(sent()).toEqual([OPT_OUT_CONFIRMATION]);
  });

  it('"leave me alone" reaches the coach, and the opt-out tool stops them with the exact confirmation', async () => {
    await text(ME, "Start");
    model.script({ tools: [{ name: "opt_out", input: {} }], text: "Sorry to see you go!" });
    await text(ME, "leave me alone");
    expect((await tester()).stoppedAt).toBeInstanceOf(Date);
    expect(sent().at(-1)).toBe(OPT_OUT_CONFIRMATION);
    expect(model.requests).toHaveLength(2);
  });

  it("Claude failing three times sends the system-down text and records the errors", async () => {
    model.script(new Error("Claude overloaded"), new Error("Claude overloaded"), new Error("Claude overloaded"));
    await text(ME, "Start");
    expect(sent()).toEqual([SYSTEM_DOWN_REPLY]);
    const [inbound] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(inbound).toMatchObject({ status: "REPLIED_WITH_ERRORS", error: expect.stringContaining("claude (attempt 3): Claude overloaded") });
  });

  it("a failed attempt that already saved answers is retried with the tester as saved", async () => {
    model.script({ tools: [{ name: "save_name", input: { name: "Alex" } }] }, new Error("Claude overloaded"), "Hey Alex!");
    await text(ME, "Start, I'm Alex");
    expect(sent()).toEqual(["Hey Alex!"]);
    expect(model.stateOf()).toContain("Name: Alex");
  });

  it(`caps the tool loop at ${MAX_ROUNDS} Claude calls, the last without tools`, async () => {
    const loop = { tools: [{ name: "save_style_note", input: { note: "more hype" } }], text: "Hype it is!" };
    model.script(loop, loop, loop, loop, loop);
    await text(ME, "more hype pls");
    expect(model.requests).toHaveLength(MAX_ROUNDS);
    const lastRequest = model.requests.at(-1)!;
    expect(lastRequest.toolChoice).toBe("none");
    // #162: the newest block also carries the moving cache marker.
    expect(lastRequest.messages.at(-1)!.content).toContainEqual(
      expect.objectContaining({ type: "text", text: "No more tool calls for this reply: write your text to the tester now." }),
    );
    // The tool list stays the same for every round of one reply.
    expect(new Set(model.requests.map((r) => r.tools.map((x) => x.name).join()))).toHaveProperty("size", 1);
    expect(sent()).toEqual(["Hype it is!"]);
  });

  it("tries a round again once when it comes back with neither text nor a tool call", async () => {
    model.script("", "Hey, I'm ZOH!");
    await text(ME, "Start");
    expect(model.requests).toHaveLength(2);
    expect(sent()).toEqual(["Hey, I'm ZOH!"]);
  });

  it("records which tools ran when Claude never writes text, without tester content", async () => {
    const silent = { tools: [{ name: "save_preference", input: { preference: "secret words" } }] };
    model.script(silent, silent, silent, silent, "", silent, silent, silent, silent, "");
    await text(ME, "more hype pls");
    expect(sent()).toEqual([FALLBACK_REPLY]);
    const [inbound] = await t.db.select().from(messages).where(eq(messages.direction, "inbound"));
    expect(inbound!.error).toContain("rounds: save_preference:ok | save_preference:ok | save_preference:ok | save_preference:ok");
    expect(inbound!.error).not.toContain("secret words");
  });
});

describe("skipping a kickoff (#42)", () => {
  const lastNote = () => JSON.stringify(model.requests.at(-1)!.messages.findLast((m) => m.role === "user"));

  it("SKIP skips only when it was offered; otherwise it's held, never sent (#109)", async () => {
    await text(ME, "Start");
    const me = await tester();
    const coach = createCoach({ db: t.db, model, voice: "v" });
    const ask = { tester: me, turns: [], now: new Date("2026-11-02T14:00:00Z"), moment: "kickoff" as const };

    // Without mayskip, SKIP is always a decline (held).
    model.script("SKIP");
    expect(await coach.startText!(ask)).toEqual({ held: true, wrote: "SKIP" });
    model.script("SKIP. Alex already said yes at 8:10.");
    expect(await coach.startText!(ask)).toEqual({ held: true, wrote: "SKIP. Alex already said yes at 8:10." });

    model.script("Hey! Ten pages at 7 tonight.");
    expect(await coach.startText!(ask)).toBe("Hey! Ten pages at 7 tonight.");
    expect(lastNote()).not.toContain("already texted today");
    model.script("SKIP.");
    expect(await coach.startText!(ask)).toEqual({ held: true, wrote: "SKIP." });
    model.script("", "");
    await expect(coach.startText!(ask)).rejects.toThrow(/no text for the start-text/);
  });
});

describe("text written alongside tool calls is never treated as seen (#131)", () => {
  it("the next round is told it wasn't sent, and only the final text goes out", async () => {
    // Nov 6 live: round 1 wrote the proposal and saved it; round 2 took that text as seen ("still waiting on your answer").
    model.script({ text: "Nice to meet you! Tomorrow: 10 pages at 7. Work for you?", tools: [{ name: "save_name", input: { name: "Sam" } }] }, "Nice to meet you, Sam!");
    await text(ME, "I'm Sam");
    expect(sent()).toEqual(["Nice to meet you, Sam!"]);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain(NOT_SENT_NOTE);
  });

  it("no note when the round only calls tools", async () => {
    model.script({ tools: [{ name: "save_name", input: { name: "Sam" } }] }, "Nice to meet you, Sam!");
    await text(ME, "I'm Sam");
    expect(sent()).toEqual(["Nice to meet you, Sam!"]);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).not.toContain(NOT_SENT_NOTE);
  });
});

describe("a tool's name written as text (#108)", () => {
  it("gets one more round to make the call: the tool runs and the text they get is clean", async () => {
    model.script("save_name\n\nNice to meet you!", { tools: [{ name: "save_name", input: { name: "Sam" } }] }, "Nice to meet you, Sam!");
    await text(ME, "I'm Sam");
    expect(sent()).toEqual(["Nice to meet you, Sam!"]);
    expect((await tester()).name).toBe("Sam");
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain(TOOL_AS_TEXT_NOTE);
  });

  it("still there after that one note: the line is removed before sending", async () => {
    model.script("save_name\nHi!", "`save_name()`\n\nHi there!");
    await text(ME, "I'm Sam");
    expect(sent()).toEqual(["Hi there!"]);
  });

  it("#200: one the reply wasn't offered is removed too (search_memory during onboarding)", async () => {
    model.script("search_memory\n\nNice to meet you!");
    await text(ME, "I'm Sam");
    expect(model.requests[0]!.tools.map((x) => x.name)).not.toContain("search_memory");
    expect(sent()).toEqual(["Nice to meet you!"]);
  });

  it("matches only a line that's just a tool's name", () => {
    const names = ["mark_agreed", "save_name"];
    // Delivered live on Nov 1, word for word.
    const leaked = "mark_agreed\n\nGood, Yanni. That’s what I wanted to hear. At 6:30 it's 3 minutes at home.";
    expect(hasToolNameLine(leaked, names)).toBe(true);
    expect(withoutToolNames(leaked, names)).toBe("Good, Yanni. That’s what I wanted to hear. At 6:30 it's 3 minutes at home.");
    expect(hasToolNameLine("You marked it agreed: mark_agreed is done", names)).toBe(false);
    expect(hasToolNameLine("Agreed.", names)).toBe(false);
  });

  it("a text ZOH starts never carries one either", async () => {
    await text(ME, "Start");
    const coach = createCoach({ db: t.db, model, voice: "v" });
    model.script("add_log\nHey! Ten pages at 7 tonight.");
    expect(await coach.startText!({ tester: await tester(), turns: [], now: new Date("2026-11-02T14:00:00Z"), moment: "kickoff" })).toBe("Hey! Ten pages at 7 tonight.");
  });
});

describe("a text ZOH starts that it declines (#109)", () => {
  const lastNote = () => JSON.stringify(model.requests.at(-1)!.messages.findLast((m) => m.role === "user"));
  // Delivered live on Nov 1: the coach's reasons for not texting, sent as texts.
  const LEAKED = [
    "I'm not sending this text. Yanni opted out with “STOP\" on Nov 22. His \"hi\" afterward didn't ask to restart, and I've already asked once whether he wants to. Until he says he wants to restart, I won't text him.",
    "[No text sent. It’s 9:05 PM, which is inside Yanni's quiet hours (9 pm to 8 am), and he hasn't sent a step or texted today. The Sunday look-back can only go out in quiet hours right after a late step, so I'm holding it. The recap can go in the next text he sends, or after 8 am.]",
  ];

  it("every text it starts may answer SKIP, and any decline is held, never sent", async () => {
    await text(ME, "Start");
    const coach = createCoach({ db: t.db, model, voice: "v" });
    const ask = { tester: await tester(), turns: [], now: new Date("2026-11-02T23:00:00Z"), moment: "followup" as const };
    for (const leaked of LEAKED) {
      model.script(leaked);
      expect(await coach.startText!(ask)).toEqual({ held: true, wrote: leaked });
      expect(lastNote()).toContain(DECLINE_NOTE.trim());
    }
    model.script("SKIP");
    expect(await coach.startText!(ask)).toEqual({ held: true, wrote: "SKIP" });
  });

  it("only text about not sending counts: coaching that mentions holding or skipping goes out", () => {
    for (const leaked of LEAKED) expect(readsAsSendDecision(leaked)).toBe(true);
    expect(readsAsSendDecision("Not sending anything else tonight.")).toBe(true);
    for (const fine of [
      "I'm holding you to 7 pm 😤",
      "Skipping it isn't an option: 10 pages at 7.",
      "No text needed back, just the photo when you're done.",
      "I won't let you off that easy. 10 pages at 7?",
      "Hey Sam [quick one]: 10 pages at 7 tonight?",
    ]) {
      expect(readsAsSendDecision(fine)).toBe(false);
    }
  });
});

describe("instructions", () => {
  it("stay within their length budget", () => {
    // #314 PR 2: the brief, and the page's core (every section that isn't a moment's), each within its own.
    expect(OPENING_BRIEF.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.brief);
    const core = instructionsFor([]).core;
    expect(core.length - OPENING_BRIEF.length - "\n\nVOICE PAGE\n".length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.core);
    expect(ONBOARDING.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.onboarding);
    expect(EXAMPLES.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.examples);
    // #196: the voice page's own sections, one budget each.
    const page = splitVoicePage(loadVoiceDoc());
    expect(page.voice.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.voice);
    for (const key of RULE_KEYS) expect(page.rules[key].length, key).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS[key]);
    // #360: the tools' descriptions and their fields' together.
    const words = (v: unknown): number =>
      Array.isArray(v) ? v.reduce((n: number, x) => n + words(x), 0)
      : v && typeof v === "object" ? Object.entries(v).reduce((n, [k, x]) => n + (k === "description" && typeof x === "string" ? x.length : words(x)), 0)
      : 0;
    expect(words([...TOOL_DEFINITIONS, ...MEMORY_TOOL_DEFINITIONS, WATCH_VIDEO_TOOL])).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS.tools);
  });

  it("keep follow-ups, the commitment ask and the quiet-hours offer natural", () => {
    // The coach echoed "say it like you mean it" back word for word.
    expect(PLAN_AGREEMENT).not.toContain("say it like they mean it");
    // #86/#157: no label for a soft yes, nothing to type. #314 PR 3: one clear yes locks it, asked however fits.
    expect(PLAN_AGREEMENT).toContain("a reply that likes the plan without committing to it gets a question back");
    expect(PLAN_AGREEMENT).not.toContain('soft "ok"');
    // #91: "That's everything I need, here's your plan:" felt like a checkout screen; one text bridges in warmly.
    expect(PLAN_AGREEMENT).not.toContain("everything I need");
    expect(PLAN_AGREEMENT).toContain("Show it your way: start from something specific they shared");
    // "Ha, I need a number" after "yea" to an either/or question.
    expect(ONBOARDING).toContain("never correcting them");
    expect(PLAN_AGREEMENT).toContain("Something vague that shapes the plan gets a kind follow-up, never a correction.");
    // #48: default quiet hours move to fit the step on their own.
    expect(PLAN_AGREEMENT).toContain("default hours move on their own, so just mention you'll still reach them then");
  });

  // #314 PR 3: a yes already given isn't asked for again (was #92's "still in?").
  it("ask a kickoff for their yes only when today isn't settled", () => {
    expect(GOALS.kickoff).toContain("Ask for their yes only when today isn't settled; when they already said yes, a reminder and some belief in them is enough.");
  });

  it("give the coach no nudge wording to echo (#70)", () => {
    // "Your 10 minutes of business articles starts in about 10 minutes." and
    // "Yesterday slipped, but one miss is a slip, two starts a habit." echoed these.
    for (const phrase of ["starts in about 10 minutes", "yesterday slipped", "once, not twice", "One miss is a slip. Two starts a habit."]) expect(loadVoiceDoc()).not.toContain(phrase);
  });

  it("have the kickoff ask only whether they're in, never for a time (#73)", () => {
    // "Today at 6:30 pm, 10 minutes of business articles… What time are we locking in?"
    expect(GOALS.kickoff).toContain("Its time is settled.");
    expect(GOALS.kickoff).not.toContain("a question to commit");
    // The voice page's kickoff examples were the source: none asks for a time any more.
    for (const phrase of ["What time are we locking in?", "What time works?"]) expect(loadVoiceDoc()).not.toContain(phrase);
  });

  it("let the coach pick each day's step, and send only a new goal to the team (#76)", () => {
    // #312: how a step is chosen is the step designer's section now.
    expect(splitVoicePage(loadVoiceDoc()).rules.stepDesigner).toContain("keep it the same or easier, because a shaky jump breaks their run of wins");
    // #370: whether to ask before designing is the designer's call; ZOH weaves its question in.
    expect(TODAYS_STEP).not.toContain("ask before designing");
    expect(TODAYS_STEP).toContain("A question from the designer gets the same care: woven in, with a word on why you ask.");
    expect(GOALS.planChange).toContain("A new goal, whether they ask for one or you think they're ready, goes to the team first (suggest_next_step)");
    expect(loadVoiceDoc()).not.toContain("Raises a level-up, a harder step");
    expect(fullVoiceInstructions("v")).toContain(TODAYS_STEP);
    expect(fullVoiceInstructions("v")).toContain(WEEK_LOOKBACK);
    // Onboarding has no day's step to pick.
    expect(FIXED_INSTRUCTIONS).not.toContain(TODAYS_STEP);
  });

  it("choose any step, today's or the next one, from best practices that each carry their reason (#164)", () => {
    // #312: one place says how a step is chosen, the step designer's section; the reply's sections point to it.
    const { stepDesigner, nextStep } = splitVoicePage(loadVoiceDoc()).rules;
    expect(stepDesigner).toContain("small enough to start, interesting enough to want");
    expect(stepDesigner).toContain("learning before results");
    expect(stepDesigner).toContain("help with the hard part");
    expect(stepDesigner).toContain("an if-then for what's likely to get in the way");
    // Guidance, not a checklist: worked examples show the judgment (Dec 5 rewrite).
    expect(stepDesigner).toContain("These show the kind of thinking, not lines to reuse");
    expect(TODAYS_STEP).not.toContain("simple enough to do");
    expect(TODAYS_STEP).toContain("The step designer designs new ones (design_step)");
    expect(nextStep).toContain("design_step designs it from what they said and everything before");
    expect(nextStep).toContain('present it as your own idea ("Today\'s step")');
  });

  it("make the destination a near goal built on what they've shared, renewed each week (#165)", () => {
    // #312 PR B: the step designer builds the plan, destination included; plan agreement asks for one once.
    // #370: the plan guidance is the designer's own part, read only when it designs a plan.
    const { stepDesigner, planDesigner } = splitVoicePage(loadVoiceDoc()).rules;
    expect(planDesigner).toContain("about 3 to 7 steps out (a week fits best)");
    expect(planDesigner).toContain("built only on what they've shared");
    expect(planDesigner).toContain("so each step builds toward something");
    // #314 PR 3: "No destination yet" is the step designer's (since #351), cut from plan agreement.
    expect(PLAN_AGREEMENT).not.toContain("No destination yet");
    expect(PLAN_AGREEMENT).not.toContain("about 3 to 7 steps");
    // After lock, plan agreement isn't loaded: the step designer and the Sunday look-back carry the goal on (#312).
    expect(stepDesigner).toContain("how the step moves them toward their near goal");
    expect(WEEK_LOOKBACK).toContain("kept, adjusted or moved up");
  });

  // #314 PR 2: no counts for character traits: Greek words are rare enough to stay special, a judgment, not a quota.
  it("keep Greek words rare without a count", () => {
    expect(loadVoiceDoc()).toContain("rare enough to stay special");
    expect(loadVoiceDoc()).not.toContain("At most 3 a day");
  });
});

describe("the voice page", () => {
  it("is read as the coach sees it: people-only parts left out, \"Learns what works\" active", () => {
    const raw = readFileSync(VOICE_DOC_PATH, "utf8");
    const voice = loadVoiceDoc();
    expect(raw).toContain("## Yanni's coaching voice");
    expect(voice).not.toContain("Yanni's coaching voice");
    expect(voice).not.toContain("people only");
    expect(voice).not.toContain("**Decision:**");
    expect(voice).not.toContain("This is a first draft, to be refined");
    // #199: the purpose opens the page now.
    expect(voice).toContain("**What ZOH is for.**");
    expect(voice).not.toContain("Judgment over rules (#199)");
    // #314: nothing did what "Learns what works" described (#170 holds that work).
    expect(voice).not.toContain("## Learns what works for each person");
    expect(voice).not.toContain("Not active yet: turns on with coach memory");
    expect(voice).not.toContain("Not active yet: turns on with the nudge scheduler");
    expect(voice).toContain("these show the feel, not words to reuse");
  });

  // #314 PR 2: a section names another in quotes ("The next step") so ZOH connects them; a renamed heading must
  // not leave the pointer dangling. A pointer is a quoted name alone in brackets, or after "in", "see", "with"...
  it("points by name only to sections that exist: a heading or a bold lead-in", () => {
    const voice = loadVoiceDoc();
    const names = new Set<string>();
    for (const m of voice.matchAll(/^#{1,3} (.+?)(?: <!--.*)?$/gm)) names.add(m[1]!.trim());
    for (const m of voice.matchAll(/\*\*([^*]+?)\*\*/g)) names.add(m[1]!.replace(/[.,:]$/, "").trim());
    const NAME = /^[A-Z][a-z'’]*(?: [A-Za-z'’:]+)*$/;
    const pointers = [...voice.matchAll(/\("([^"]+)"\)|\b(?:in|see|as in|follow|with|and|names)\s"([^"]+)"/g)]
      .map((m) => (m[1] ?? m[2])!)
      .filter((q) => NAME.test(q));
    expect(pointers).toContain("The next step");
    expect(pointers.filter((q) => !names.has(q))).toEqual([]);
  });

  it("refuses a missing page or an unclosed marker, so the app can't start without its voice", () => {
    expect(() => loadVoiceDoc("/nope/coach-voice.md")).toThrow(/Can't read the coach's voice page/);
    expect(() => voiceForCoach("a <!-- people only --> b")).toThrow(/unclosed/);
    expect(voiceForCoach("a\n<!-- people only -->\nsecret\n<!-- /people only -->\n\n\nb")).toBe("a\n\nb");
  });

  it("splits into the voice and its rule sections, and refuses a page with one missing, unknown or twice (#196)", () => {
    const all = RULE_KEYS.map((k) => `## ${k} heading <!-- rules: ${k} -->\n\n${k} rule.`).join("\n\n");
    const page = `# Voice\n\nIntro.\n\n## Proof\n\nProof voice.\n\n### How it runs <!-- rules: reflection -->\n\nREFLECTION rule.\n- a line\n\n## Breaks\n\nBreak voice.\n\n${all.replace("## reflection heading <!-- rules: reflection -->\n\nreflection rule.\n\n", "")}`;
    const split = splitVoicePage(page);
    expect(split.voice).toBe("# Voice\n\nIntro.\n\n## Proof\n\nProof voice.\n\n## Breaks\n\nBreak voice.");
    expect(split.rules.reflection).toBe("REFLECTION rule.\n- a line");
    expect(split.rules.wakeup).toBe("wakeup rule.");
    expect(() => splitVoicePage(page.replace("<!-- rules: wakeup -->", ""))).toThrow(/missing the rule sections: wakeup/);
    expect(() => splitVoicePage(`${page}\n\n## X <!-- rules: extra -->\n\nx`)).toThrow(/unknown rule section "extra"/);
    expect(() => splitVoicePage(`${page}\n\n## Y <!-- rules: wakeup -->\n\ny`)).toThrow(/"wakeup" twice/);
    expect(() => loadVoiceDoc(VOICE_DOC_PATH)).not.toThrow();
  });

  it("onboarding uses the condensed prompt; after onboarding the coach reads the page's core and its moment's parts", async () => {
    model.script("Yo! I'm ZOH…");
    await text(ME, "Start");
    expect(model.requests.at(-1)!.system[0]!.text).toBe(FIXED_INSTRUCTIONS);

    await updateTester(t.db, (await tester()).id, { phase: "planning" });
    model.script("On its way!");
    await text(ME, "when's my plan coming?");
    // #200: the core, cached on its own, then the parts a planning reply loads (plan agreement), cached too.
    const [core, parts] = model.requests.at(-1)!.system;
    const planning = instructionsFor(["plan", "planChange"]);
    expect(core).toMatchObject({ text: planning.core, cache_control: { type: "ephemeral" } });
    expect(parts).toMatchObject({ text: planning.moments, cache_control: { type: "ephemeral" } });
    expect(core!.text.startsWith(OPENING_BRIEF)).toBe(true);
    expect(core!.text).toContain("## Using what you know");
    expect(parts!.text).toContain(GOALS.plan);
    expect(parts!.text).toContain(GOALS.planChange);
    // Nothing a plan that isn't locked can use: slipping, proof, the reflection, the week.
    expect(`${core!.text}${parts!.text}`).not.toContain("## When they start to slip");
    expect(`${core!.text}${parts!.text}`).not.toContain("## Proof");
    expect(`${core!.text}${parts!.text}`).not.toContain(GOALS.reflection);
    expect(FIXED_INSTRUCTIONS).toContain(PLAN_AGREEMENT);
    expect(FIXED_INSTRUCTIONS).toContain(GOALS.stall);
    expect(core!.text).not.toContain(ONBOARDING);
    expect(core!.text).not.toContain("Yanni's coaching voice");
  });
});
