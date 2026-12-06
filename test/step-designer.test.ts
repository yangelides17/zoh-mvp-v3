import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { createStepDesigner, designForCoach, DESIGNER_LIMITS, type StepDesigner } from "../src/coach/designer.js";
import { DESIGNS_PER_DAY, designsFor } from "../src/coach/designs.js";
import { textItemsHtml } from "../src/console/views/threads.js";
import { designOvernight } from "../src/coach/overnight.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { Db } from "../src/db/client.js";
import { buildPortrait } from "../src/schedule/portrait.js";
import { getTester, resetTester } from "../src/testers/testers.js";
import { runForgetHook } from "../src/schedule/hooks.js";
import { consoleMessages, messages, planInputs, plans, stepDays, stepDesigns, testers, type Tester } from "../src/db/schema.js";
import { zonedTime } from "../src/time.js";
import { setFocusGoal } from "../src/testers/goals.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, postWebhook, type TestApp } from "./helpers.js";

/** #312: the step designer, through the real coach and the real pipeline, on scripted models. */

const TZ = "America/New_York";
const SUN = "2026-11-01";
const MON = "2026-11-02";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);

const NEXT = "20 min loop at 7 am, the first 5 at an easy jog on purpose";
const DESIGN = { step: NEXT, kind: "same" as const, why: "The first 5 minutes were the worst; an easy start takes the edge off.", toward: "Closer to the 5K Saturday." };
/** What the designer returns for DESIGN: the why and toward go in ZOH's text. */
const DESIGN_INPUT = { ...DESIGN, in_text: ["why", "toward"] };

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** Sam: Mon/Wed/Fri at 7 pm from Monday, locked Sunday noon. */
async function setup(db: TestApp["db"]): Promise<Tester> {
  const [tester] = await db
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "exercise", phase: "active", timeZone: TZ, timeZoneStatus: "assumed_eastern", consentAt: at(SUN, "10:00"), contextStartedAt: at(SUN, "10:00") })
    .returning();
  await db.insert(plans).values({
    testerId: tester!.id,
    goalSlug: "exercise",
    status: "locked",
    version: 1,
    step: "1 min easy jog, 2 min walk, 3 rounds around the block",
    stepTime: "19:00",
    days: ["mon", "wed", "fri"],
    proof: "screenshot",
    reason: "Builds up to a mile.",
    minutes: 20,
    startDate: MON,
    commitment: "I'm in",
    lockedAt: at(SUN, "12:00"),
  });
  await setFocusGoal(db, tester!.id, "exercise", at(SUN, "12:00"), "remove");
  return tester!;
}

/** Monday's step done and its reflection landed, so the next step is due. */
async function landedMonday(db: TestApp["db"], tester: Tester): Promise<void> {
  await db.insert(stepDays).values({
    testerId: tester.id,
    date: MON,
    status: "done",
    proofSeen: "Strava run",
    reflection: "The first 5 minutes were the worst, then fine",
    howItWentSaid: true,
    landedAt: at(MON, "19:34"),
    landedReason: "The start is the hard part",
    landedBy: "understood",
  });
}

interface Built {
  coach: FakeClaudeModel;
  designerModel: FakeClaudeModel;
  tester: Tester;
}

/** The real coach with a real designer (both on scripted models), answering their texts at `now`. */
async function build(
  now: () => Date,
  opts: { holdMs?: number; designer?: (model: FakeClaudeModel, db: TestApp["db"]) => StepDesigner; who?: (db: TestApp["db"]) => Promise<Tester> } = {},
): Promise<Built> {
  const db = (await makeDb()).db;
  const coach = new FakeClaudeModel();
  const designerModel = new FakeClaudeModel();
  const designer = opts.designer?.(designerModel, db) ?? createStepDesigner({ db, model: designerModel, modelName: "claude-sonnet-5-5", effort: "high" });
  t = await makeApp({ replier: createCoach({ db, model: coach, designer, designTypingMs: opts.holdMs ?? 60_000 }), now });
  const tester = await (opts.who ?? setup)(t.db);
  return { coach, designerModel, tester };
}

async function text(content: string): Promise<void> {
  await postWebhook(t!, inboundEvent({ content, from_number: ME, number: ME }));
  await t!.queue.idle();
}

const row = async (date: string) => (await t!.db.select().from(stepDays).where(eq(stepDays.date, date)))[0];
const designs = async () => t!.db.select().from(stepDesigns);
const sends = () => t!.sendblue.sends.map((s) => s.content);

describe("#312: the next step comes from the step designer", () => {
  it("after the reflection lands: one design, presented and saved for the next step day; their yes agrees it, one text each", async () => {
    let now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      { tools: [{ name: "set_today_step", input: { step: NEXT, kind: "same", day: "next", reason: DESIGN.why } }] },
      `That's the whole game. Wednesday: ${NEXT}. Work for you?`,
    );
    await text("glad I did it though");
    expect(designerModel.requests).toHaveLength(1);
    // The design reached the reply as a tool result, with how to save it.
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain(`Step: ${NEXT}`);
    expect(await row(WED)).toMatchObject({ step: NEXT, agreedAt: null });
    expect(await designs()).toMatchObject([{ purpose: "next_step", targetDate: WED, status: "ok", savedAs: NEXT, result: DESIGN }]);
    expect(sends()).toEqual([`That's the whole game. Wednesday: ${NEXT}. Work for you?`]);

    now = at(MON, "19:45");
    coach.script({ tools: [{ name: "set_today_step", input: { step: NEXT, kind: "same", day: "next", agreed: true } }] }, "Locked in. See you Wednesday!");
    await text("yes works for me");
    expect((await row(WED))!.agreedAt).toEqual(at(MON, "19:45"));
    expect(designerModel.requests).toHaveLength(1);
    expect(sends()).toHaveLength(2);
  });

  it("the designer reads the voice parts that bind a step, its own section, the person context with 28 days of steps, the sheet and their texts", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "next_step" } }] }, "Wednesday?");
    await text("glad I did it though");
    const req = designerModel.requests[0]!;
    const system = req.system[0]!.text;
    // Dec 5 rewrite: what ZOH is for, the priorities, what it helps with and the lines it holds bind every step; how
    // ZOH talks and sounds (and the priorities' chat examples) is the reply's, which writes the text.
    for (const part of ["VOICE PAGE\n", "**What ZOH is for.**", "## What comes first", "## What ZOH helps with", "## Lines it holds"]) expect(system).toContain(part);
    for (const left of ["## How ZOH talks", "## Sounds like ZOH", "## Using what you know", "Hard moments, in pairs"]) expect(system).not.toContain(left);
    expect(system).toContain("You're ZOH's step designer.");
    expect(system).not.toContain("THE NEXT STEP (no reflection open");
    expect(req.system[1]!.text).toMatch(/^MEMORY \(/);
    const asked = JSON.stringify(req.messages);
    expect(asked).toContain("WHY YOU'RE ASKED: Their step's reflection has landed");
    expect(asked).toContain(`The step is for ${WED}`);
    expect(asked).toContain("glad I did it though");
    expect(asked).toContain(`${DESIGNER_LIMITS.webSearches} web searches`);
    // Its own room: memory lookups, video, web, and its way back; never saving or forgetting.
    const names = req.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search_memory", "open_pages", "open_file", "return_design", "web_search", "web_fetch"]));
    expect(names).not.toContain("save_preference");
    expect(names).not.toContain("forget");
    expect(req.effort).toBe("high");
    // #308: the reply presenting it stays at medium; the decision moved to the designer.
    expect(coach.requests.map((r) => r.effort)).toEqual(["medium", "medium"]);
  });

  it("is told what it offered before and what became of it: changed, with their next text", async () => {
    const now = at(TUE, "09:00");
    const { coach, designerModel, tester } = await build(() => now);
    await t!.db.insert(stepDesigns).values({
      testerId: tester.id, at: at(MON, "19:40"), day: MON, targetDate: WED, purpose: "next_step", status: "ok", result: { step: "Hill repeats at 7 pm", kind: "harder", why: "Ready" }, savedAs: "Hill repeats at 7 pm",
    });
    await t!.db.insert(stepDays).values({ testerId: tester.id, date: WED, step: "Flat 20 min loop" });
    await t!.db.insert(messages).values({ direction: "inbound", contactNumber: ME, content: "I really don't like hills, never again please", createdAt: at(MON, "19:45"), sentAt: at(MON, "19:45") });
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "step_change", day: "next", said: "can we do something else" } }] }, "Sure.");
    await text("can we do something else");
    const asked = JSON.stringify(designerModel.requests[0]!.messages);
    expect(asked).toContain("STEPS YOU DESIGNED BEFORE");
    expect(asked).toContain('\\"Hill repeats at 7 pm\\" → changed to \\"Flat 20 min loop\\"');
    expect(asked).toContain("their next text: \\\"I really don't like hills, never again please\\\"");
    expect(asked).toContain('THEIR WORDS: \\"can we do something else\\"');
  });

  it("a different step asked for the next day goes back to the designer with their words, and their yes saves it", async () => {
    let now = at(TUE, "09:00");
    const { coach, designerModel, tester } = await build(() => now);
    await t!.db.insert(stepDays).values({ testerId: tester.id, date: WED, step: "20 min run at 7 pm", agreedAt: at(MON, "19:45") });
    const walk = "20 min brisk walk, same loop, same time";
    designerModel.script({ tools: [{ name: "return_design", input: { step: walk, kind: "easier", why: "Protects the knee and keeps the habit.", in_text: ["why"] } }] });
    const asked = "my knee's sore, can we do something other than running tomorrow";
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "step_change", day: "next", said: asked } }] },
      { tools: [{ name: "set_today_step", input: { step: walk, kind: "easier", day: "next", asked, reason: "Protect the knee" } }] },
      `Let's protect that knee. Tomorrow: ${walk}. Sound ok?`,
    );
    await text(asked);
    expect(await designs()).toMatchObject([{ purpose: "step_change", targetDate: WED, said: asked, savedAs: walk }]);
    expect(await row(WED)).toMatchObject({ step: walk, agreedAt: null });
    now = at(TUE, "09:05");
    coach.script({ tools: [{ name: "set_today_step", input: { step: walk, kind: "easier", day: "next", agreed: true } }] }, "Done.");
    await text("yes");
    expect((await row(WED))!.agreedAt).toEqual(at(TUE, "09:05"));
    expect(sends()).toHaveLength(2);
  });

  it("a change to when or how much is made at once, with no design, on any day", async () => {
    const now = at(WED, "08:00");
    const { coach, designerModel, tester } = await build(() => now);
    await t!.db.insert(stepDays).values({ testerId: tester.id, date: WED, step: "20 min run at 7 pm", agreedAt: at(MON, "19:45") });
    coach.script({ tools: [{ name: "move_today", input: { time: "19:30" } }] }, "7:30 it is.");
    await text("can we do 7:30 instead");
    coach.script(
      { tools: [{ name: "set_today_step", input: { step: "15 min run at 7:30 pm", kind: "easier", minutes: 15, asked: "just 15 min today" } }] },
      "15 minutes it is.",
    );
    await text("just 15 min today");
    expect(designerModel.requests).toHaveLength(0);
    expect(await designs()).toHaveLength(0);
    expect(await row(WED)).toMatchObject({ step: "15 min run at 7:30 pm", movedTime: "19:30" });
  });

  it("the end of the week talk: the next step day's step is designed (week) and saved", async () => {
    const now = at(SUN, "18:30");
    const { coach, designerModel, tester } = await build(() => now);
    await t!.db.update(plans).set({ startDate: "2026-10-26" }).where(eq(plans.testerId, tester.id));
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "week" } }] },
      { tools: [{ name: "set_today_step", input: { step: NEXT, kind: "same", day: "next", reason: DESIGN.why } }] },
      `Monday: ${NEXT}. In?`,
    );
    await text("ok what's next week then");
    expect(await designs()).toMatchObject([{ purpose: "week", targetDate: MON, savedAs: NEXT }]);
    expect(JSON.stringify(designerModel.requests[0]!.messages)).toContain("The Sunday week talk is wrapping up");
    expect(await row(MON)).toMatchObject({ step: NEXT });
  });

  it("the next step day's first step can't be saved without a design; a failed design's fallback can", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    await t!.db.update(stepDays).set({ step: "15 min easy jog" }).where(eq(stepDays.date, MON));
    coach.script({ tools: [{ name: "set_today_step", input: { step: "Something I made up", kind: "same", day: "next" } }] }, "Wednesday?");
    await text("glad I did it though");
    expect(await row(WED)).toBeUndefined();
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("comes from design_step");

    designerModel.script(new Error("overloaded"));
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      { tools: [{ name: "set_today_step", input: { step: "1 min easy jog, 2 min walk, 3 rounds around the block", kind: "same", day: "next" } }] },
      "Same again Wednesday?",
    );
    await text("so what's next");
    const fallback = JSON.stringify(coach.requests[3]!.messages);
    expect(fallback).toContain("No design this time (the designer couldn't finish)");
    expect(fallback).toContain('today\'s step again (\\"15 min easy jog\\")');
    expect(fallback).toContain("1 min easy jog, 2 min walk, 3 rounds around the block, 20 min");
    expect(await row(WED)).toMatchObject({ step: "1 min easy jog, 2 min walk, 3 rounds around the block" });
    expect(await designs()).toMatchObject([{ status: "failed", error: "overloaded" }]);
    const alerts = await t!.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.topic, "step_design")));
    expect(alerts).toHaveLength(1);
  });

  it(`past ${DESIGNS_PER_DAY} designs in a day it doesn't run: the plan's usual step, and the console is told`, async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    for (let i = 0; i < DESIGNS_PER_DAY; i++) {
      await t!.db.insert(stepDesigns).values({ testerId: tester.id, at: at(MON, "10:00"), day: MON, targetDate: WED, purpose: "next_step", status: "ok" });
    }
    coach.script({ tools: [{ name: "design_step", input: { purpose: "next_step" } }] }, "Same again Wednesday?");
    await text("glad I did it though");
    expect(designerModel.requests).toHaveLength(0);
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("the day's designs are used up");
    expect((await designs()).filter((d) => d.status === "capped")).toHaveLength(1);
  });
});

describe("#312: the wait", () => {
  it("a long design sends no holding text: the typing bubble is shown again while it runs, then the reply", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now, { holdMs: 20 });
    await landedMonday(t!.db, tester);
    const slow = designerModel.pause();
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "next_step" } }] }, "Wednesday: the loop. Work for you?");
    await postWebhook(t!, inboundEvent({ content: "glad I did it though", from_number: ME, number: ME }));
    await slow.reached;
    const before = t!.sendblue.typings.length;
    await new Promise((r) => setTimeout(r, 60));
    slow.release();
    await t!.queue.idle();
    expect(sends()).toEqual(["Wednesday: the loop. Work for you?"]);
    expect(t!.sendblue.typings.slice(before).filter((c) => c.state === "start").length).toBeGreaterThan(0);
  });

  it("a quick design sends only the reply", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now, { holdMs: 5_000 });
    await landedMonday(t!.db, tester);
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "next_step" } }] }, "Wednesday: the loop. Work for you?");
    await text("glad I did it though");
    expect(sends()).toEqual(["Wednesday: the loop. Work for you?"]);
  });

  it("a text mid-design never starts a second design: the redraft waits on the same one", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    const slow = designerModel.pause();
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      // The redraft, answering both texts, asks for the same design.
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      { tools: [{ name: "set_today_step", input: { step: NEXT, kind: "same", day: "next", reason: DESIGN.why } }] },
      "Wednesday: the loop. Work for you?",
    );
    await postWebhook(t!, inboundEvent({ content: "glad I did it though", from_number: ME, number: ME }));
    await slow.reached;
    await postWebhook(t!, inboundEvent({ content: "also my calves are a bit tight", from_number: ME, number: ME }));
    // The design doesn't stop for a new text (the draft does, at its next safe point): give the text time to reach the line.
    await new Promise((r) => setTimeout(r, 50));
    slow.release();
    await t!.queue.idle();
    expect(designerModel.requests).toHaveLength(1);
    expect(await designs()).toHaveLength(1);
    expect(sends()).toEqual(["Wednesday: the loop. Work for you?"]);
  });

  it("once a design has been shown, asking again designs afresh (a 'no, something else' never gets the same one back)", async () => {
    const now = at(MON, "19:40");
    const { coach, designerModel, tester } = await build(() => now);
    await landedMonday(t!.db, tester);
    designerModel.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] }, { tools: [{ name: "return_design", input: { ...DESIGN_INPUT, step: "hills, 15 min" } }] });
    coach.script(
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      "Wednesday: the loop. Work for you?",
      { tools: [{ name: "design_step", input: { purpose: "next_step" } }] },
      "Wednesday: hills, 15 min. Better?",
    );
    await text("glad I did it though");
    await text("nah something different");
    expect(designerModel.requests).toHaveLength(2);
    expect(await designs()).toHaveLength(2);
    expect(sends()).toEqual(["Wednesday: the loop. Work for you?", "Wednesday: hills, 15 min. Better?"]);
  });
});

describe("#312: the designer's time limit", () => {
  it("out of research time, its last call returns the best step it has (cut off), and never runs a second", async () => {
    const { db } = await makeDb();
    const tester = await setup(db);
    let clock = 0;
    const model = new FakeClaudeModel();
    // Each call takes 2 seconds of a 1-second research time.
    const create = model.create.bind(model);
    model.create = async (req) => {
      clock += 2000;
      return create(req);
    };
    const designer = createStepDesigner({ db, model, modelName: "claude-opus-5-5", effort: "medium", clock: () => clock, researchMs: 1000, finalMs: 1000 });
    model.script({ tools: [{ name: "search_memory", input: { query: "hills" } }] }, { tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    const out = await designer.design({ tester, purpose: "overnight", targetDate: WED, turns: [], sheet: "STATE", now: at(TUE, "03:00") });
    expect(out).toMatchObject({ ok: true, status: "cut_off", result: DESIGN });
    const last = model.requests.at(-1)!;
    expect(last.tools.map((tool) => tool.name)).toEqual(["return_design"]);
    expect(JSON.stringify(last.messages)).toContain("Time's up: return_design now");

    model.script({ tools: [{ name: "search_memory", input: { query: "more" } }] }, "Here's my idea in words.");
    const late = await designer.design({ tester, purpose: "overnight", targetDate: WED, turns: [], sheet: "STATE", now: at(TUE, "03:05") });
    expect(late).toMatchObject({ ok: false, status: "failed", error: "no design returned in time" });
    expect(model.requests).toHaveLength(4);
  });
});

describe("#312: overnight, today's kickoff step is designed", () => {
  const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
  /** Sam, who texted Monday night, and a designer on a scripted model. */
  async function night(): Promise<{ db: Db; tester: Tester; model: FakeClaudeModel; designer: StepDesigner }> {
    const { db } = await makeDb();
    const tester = await setup(db);
    await db.insert(messages).values({ direction: "inbound", contactNumber: ME, content: "done!", createdAt: at(MON, "19:30"), sentAt: at(MON, "19:30") });
    const model = new FakeClaudeModel();
    return { db, tester, model, designer: createStepDesigner({ db, model, modelName: "claude-sonnet-5-5", effort: "high" }) };
  }
  const dayRow = async (db: Db, date: string) => (await db.select().from(stepDays).where(eq(stepDays.date, date)))[0];

  it("a step day with no step: designed after 3 am and saved for the kickoff (not agreed), once", async () => {
    const { db, tester, model, designer } = await night();
    model.script({ tools: [{ name: "return_design", input: DESIGN_INPUT }] });
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "03:30"));
    expect(await dayRow(db, WED)).toMatchObject({ step: NEXT, agreedAt: null, nextReason: DESIGN.why });
    expect(await db.select().from(stepDesigns)).toMatchObject([{ purpose: "overnight", targetDate: WED, status: "ok", savedAs: NEXT }]);
    expect(JSON.stringify(model.requests[0]!.messages)).toContain("WHY YOU'RE ASKED: Overnight");
    // The keeper ticks again within the hour: no second design.
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "04:30"));
    expect(model.requests).toHaveLength(1);
  });

  it("not before 3 am, not on day 1, not on a rest day, and never over a step already set", async () => {
    const { db, tester, model, designer } = await night();
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "02:30"));
    await designOvernight({ db, designer, log: silent }, tester, at(MON, "03:30"));
    await designOvernight({ db, designer, log: silent }, tester, at(TUE, "03:30"));
    await db.insert(stepDays).values({ testerId: tester.id, date: WED, step: "20 min run at 7 pm", agreedAt: at(MON, "19:45") });
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "03:30"));
    expect(model.requests).toHaveLength(0);
    expect(await db.select().from(stepDesigns)).toHaveLength(0);
  });

  it("a failed design leaves the plan's usual step, and isn't tried again that night", async () => {
    const { db, tester, model, designer } = await night();
    model.script(new Error("overloaded"));
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "03:30"));
    expect(await dayRow(db, WED)).toBeUndefined();
    expect(await db.select().from(stepDesigns)).toMatchObject([{ status: "failed" }]);
    await designOvernight({ db, designer, log: silent }, tester, at(WED, "04:30"));
    expect(model.requests).toHaveLength(1);
  });

  it("the planner's portrait shows the coming step day's step, or that it isn't designed yet", async () => {
    const { db, tester } = await night();
    // The portrait reads what existed at `now`: the plan was locked Sunday.
    await db.update(plans).set({ createdAt: at(SUN, "12:00") });
    const goal = await buildPortrait(db, (await getTester(db, tester.id))!, at(TUE, "10:00"));
    expect(goal).toContain(`${WED}'s step: not designed yet (the plan's usual step)`);
    await db.insert(stepDays).values({ testerId: tester.id, date: WED, step: NEXT });
    expect(await buildPortrait(db, tester, at(TUE, "10:00"))).toContain(`${WED}'s step: "${NEXT}"`);
  });
});

describe("#312: the design log is theirs to clear", () => {
  async function logged(): Promise<{ db: Db; tester: Tester }> {
    const { db } = await makeDb();
    const tester = await setup(db);
    await db.insert(stepDesigns).values({ testerId: tester.id, at: at(MON, "19:40"), day: MON, targetDate: WED, purpose: "next_step", status: "ok", said: "my knee hurts", result: DESIGN });
    return { db, tester };
  }

  it("a reset clears it", async () => {
    const { db, tester } = await logged();
    await resetTester(db, tester, at(TUE, "09:00"));
    expect(await db.select().from(stepDesigns)).toHaveLength(0);
  });

  it("any forget clears it, since a design may hold what they asked to forget", async () => {
    const { db, tester } = await logged();
    await runForgetHook(db, tester.id, { forgottenMessageIds: [crypto.randomUUID()], now: at(TUE, "09:00") });
    expect(await db.select().from(stepDesigns)).toHaveLength(0);
  });
});

describe("#312: the console shows each design under the text it answered", () => {
  it("purpose, status, time, cost and the step; a failed one, its error", async () => {
    const { db } = await makeDb();
    const tester = await setup(db);
    const [text] = await db.insert(messages).values({ direction: "inbound", contactNumber: ME, content: "what's next?", createdAt: at(MON, "19:40"), sentAt: at(MON, "19:40") }).returning();
    await db.insert(stepDesigns).values([
      { testerId: tester.id, at: at(MON, "19:40"), day: MON, targetDate: WED, purpose: "next_step", status: "failed", error: "overloaded", messageId: text!.id },
      { testerId: tester.id, at: at(MON, "19:41"), day: MON, targetDate: WED, purpose: "next_step", status: "ok", result: DESIGN, durationMs: 42_000, costUsd: "0.034", messageId: text!.id },
    ]);
    const html = textItemsHtml([text!], at(MON, "20:00"), undefined, await designsFor(db, [text!.id]));
    expect(html).toContain(`🧭 step design for ${WED} (next_step, failed): overloaded`);
    expect(html).toContain(`🧭 step design for ${WED} (next_step, ok · 42s · ~3¢): ${NEXT}`);
  });
});

describe("#312: what goes in ZOH's text (Yanni, Dec 5)", () => {
  it("the designer decides: what it marks goes in the text, the rest only if they ask", async () => {
    const { db } = await makeDb();
    const tester = await setup(db);
    const model = new FakeClaudeModel();
    const designer = createStepDesigner({ db, model, modelName: "claude-sonnet-5-5", effort: "high" });
    model.script({
      tools: [{ name: "return_design", input: { ...DESIGN, resource: "Justin's Am lesson, checked", fallback: "just Am, 5 min", in_text: ["resource"] } }],
    });
    const out = await designer.design({ tester, purpose: "next_step", targetDate: WED, turns: [], sheet: "STATE", now: at(MON, "19:40") });
    expect(out.ok).toBe(true);
    const handed = designForCoach((out as Extract<typeof out, { ok: true }>).result, "next", WED);
    const [inText, ifAsked] = handed.split("ONLY IF THEY ASK");
    expect(inText).toContain("PUT IN YOUR TEXT");
    expect(inText).toContain(`Step: ${NEXT}`);
    expect(inText).toContain("Resource: Justin's Am lesson, checked");
    expect(ifAsked).toContain("Smaller version for a rough day: just Am, 5 min");
    expect(ifAsked).toContain(`Why it fits them: ${DESIGN.why}`);
    expect(ifAsked).toContain("Toward their destination");
  });

  it("an early design with no choice recorded hands everything on for the text", () => {
    expect(designForCoach(DESIGN, "next", WED)).not.toContain("ONLY IF THEY ASK");
  });
});

describe("#312 PR B: plans come from the step designer", () => {
  /** Alex, onboarding done for exercise: every answer the plan needs is in, nothing drafted yet. */
  async function planning(db: TestApp["db"]): Promise<Tester> {
    const [tester] = await db
      .insert(testers)
      .values({ phone: ME, name: "Alex", goalSlug: "exercise", phase: "planning", timeZone: TZ, timeZoneStatus: "assumed_eastern", consentAt: at(SUN, "10:00"), contextStartedAt: at(SUN, "10:00") })
      .returning();
    await db.insert(planInputs).values({ testerId: tester!.id, goalSlug: "exercise", what: "dumbbells", where: "home", when: "7:30 am", howLong: "20 min", tracksWith: "Apple Watch" });
    return tester!;
  }

  const DAY1 = "Tonight, 20 min: 3 rounds of rows, presses and goblet squats with the dumbbells at home";
  const PLAN_DESIGN = {
    step: DAY1,
    why: "Their own setup and time, three mornings to start so it fits around work.",
    plan: { time: "07:30", days: ["mon", "wed", "fri"], minutes: 20, place: "home", proof: "screenshot", proof_note: "watch workout summary", destination: "3 full workouts by Friday" },
    in_text: ["why"],
  };
  const PROPOSED = { step: DAY1, time: "07:30", days: ["mon", "wed", "fri"], minutes: 20, place: "home", proof: "screenshot", proof_note: "watch workout summary", destination: "3 full workouts by Friday", reason: PLAN_DESIGN.why };
  const drafts = async () => t!.db.select().from(plans);

  it("everything in hand: the designer drafts the plan, ZOH shows it, then asks for the commitment, and a clear yes locks it", async () => {
    const now = at(MON, "18:00");
    const { coach, designerModel, tester } = await build(() => now, { who: planning });
    designerModel.script({ tools: [{ name: "return_design", input: PLAN_DESIGN }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan" } }] }, { tools: [{ name: "propose_plan", input: PROPOSED }] }, "Here's the plan: • … What do you think?");
    await text("7:30 works, before work");
    // The reply can ask for it during planning.
    expect(coach.requests[0]!.tools.map((x) => x.name)).toContain("design_step");
    expect(await designs()).toMatchObject([{ purpose: "plan", targetDate: MON, status: "ok" }]);
    expect(JSON.stringify(designerModel.requests[0]!.messages)).toContain("everything their first plan needs is in hand");
    const handed = JSON.stringify(coach.requests[1]!.messages);
    expect(handed).toContain("PLAN AGREEMENT");
    expect(handed).toContain("propose_plan");
    expect(handed).toContain("07:30");
    expect(await drafts()).toMatchObject([{ status: "draft", step: DAY1, stepTime: "07:30", days: ["mon", "wed", "fri"] }]);

    coach.script("Love it. Are you committing to this, starting tonight?");
    await text("looks good");
    coach.script({ tools: [{ name: "lock_plan", input: { commitment: "I'm in", start: "today" } }] }, "Let's go! Day 1 is tonight.");
    await text("I'm in");
    expect((await getTester(t!.db, tester.id))!.phase).toBe("active");
    expect(await drafts()).toMatchObject([{ status: "locked", commitment: "I'm in" }]);
    // One text per reply, and only the one design.
    expect(sends()).toHaveLength(3);
    expect(designerModel.requests).toHaveLength(1);
  });

  it("a first plan can't be saved without a design; a failed design's fallback can, and a revision needs none", async () => {
    const now = at(MON, "18:00");
    const { coach, designerModel } = await build(() => now, { who: planning });
    coach.script({ tools: [{ name: "propose_plan", input: PROPOSED }] }, "Here's the plan…");
    await text("7:30 works");
    expect(await drafts()).toHaveLength(0);
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("comes from design_step (plan)");

    designerModel.script(new Error("overloaded"));
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan" } }] }, { tools: [{ name: "propose_plan", input: PROPOSED }] }, "Here's the plan…");
    await text("so what's the plan");
    expect(JSON.stringify(coach.requests[3]!.messages)).toContain("No design this time (the designer couldn't finish)");
    expect(await drafts()).toHaveLength(1);

    coach.script({ tools: [{ name: "propose_plan", input: { time: "07:00" } }] }, "7 it is. Updated plan…");
    await text("can we do 7 instead");
    expect(await drafts()).toMatchObject([{ stepTime: "07:00" }]);
    expect(designerModel.requests).toHaveLength(1);
  });

  it("after lock, a change to what they do goes to the designer with their words, and their yes saves it", async () => {
    const now = at(TUE, "10:00");
    const { coach, designerModel } = await build(() => now);
    const said = "my knee's hurt, I can't run anymore";
    const BIKE = "20 min on the stationary bike at 7 pm, easy pace";
    designerModel.script({ tools: [{ name: "return_design", input: { step: BIKE, why: "Keeps the 7 pm habit and the cardio, off the knee.", plan: { proof: "photo", proof_note: "the bike's screen" }, in_text: ["why"] } }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan_change", said } }] }, `Let's protect that knee. From Wednesday: ${BIKE}. Work for you?`);
    await text(said);
    expect(await designs()).toMatchObject([{ purpose: "plan_change", said, targetDate: TUE, status: "ok" }]);
    const asked = JSON.stringify(designerModel.requests[0]!.messages);
    expect(asked).toContain("a change to their locked plan");
    expect(asked).toContain(`THEIR WORDS: \\"${said}\\"`);
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("change_plan");

    coach.script({ tools: [{ name: "change_plan", input: { step: BIKE, proof: "photo", proof_note: "the bike's screen" } }] }, "Done, the bike it is.");
    await text("yes that works");
    const versions = await t!.db.select().from(plans);
    expect(versions.map((p) => p.version).sort()).toEqual([1, 2]);
    expect(versions.find((p) => p.version === 2)).toMatchObject({ step: BIKE, proof: "photo" });
    expect(sends()).toHaveLength(2);
  });

  it("each plan purpose only where it fits: no plan after lock, and a plan change needs their words", async () => {
    const now = at(MON, "18:00");
    const { coach, designerModel } = await build(() => now);
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan" } }] }, "ok");
    await text("can we redo the plan");
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("Their plan is locked");

    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan_change" } }] }, "ok");
    await text("I want to change the plan");
    expect(JSON.stringify(coach.requests[3]!.messages)).toContain("said: their words");
    expect(designerModel.requests).toHaveLength(0);
  });

  it("review: the reply that finishes onboarding is pointed at design_step (plan), not straight at propose_plan", async () => {
    const now = at(MON, "18:00");
    const { coach } = await build(() => now, {
      who: async (db) => {
        const tester = await planning(db);
        await db.update(testers).set({ phase: "onboarding" }).where(eq(testers.id, tester.id));
        await db.update(planInputs).set({ where: null }).where(eq(planInputs.testerId, tester.id));
        return tester;
      },
    });
    coach.script({ tools: [{ name: "save_plan_inputs", input: { where: "home" } }] }, "Got it.");
    await text("at home");
    const note = JSON.stringify(coach.requests[1]!.messages.findLast((m) => m.role === "user"));
    expect(note).toContain("Onboarding finished");
    expect(note).toContain("design_step (plan)");
    expect(note).not.toContain("with propose_plan");
  });

  it("review: a first plan's design without its time, days and proof goes back to the designer", async () => {
    const now = at(MON, "18:00");
    const { coach, designerModel } = await build(() => now, { who: planning });
    designerModel.script({ tools: [{ name: "return_design", input: { ...PLAN_DESIGN, plan: { destination: "3 full workouts by Friday" } } }] }, { tools: [{ name: "return_design", input: PLAN_DESIGN }] });
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan" } }] }, { tools: [{ name: "propose_plan", input: PROPOSED }] }, "Here's the plan…");
    await text("7:30 works, before work");
    expect(JSON.stringify(designerModel.requests[1]!.messages)).toContain("plan: a first plan needs");
    expect(await designs()).toMatchObject([{ purpose: "plan", status: "ok", result: { plan: { time: "07:30", days: ["mon", "wed", "fri"] } } }]);
  });

  it("a plan before every required answer is in waits for them", async () => {
    const now = at(MON, "18:00");
    const { coach, designerModel, tester } = await build(() => now, { who: planning });
    await t!.db.update(planInputs).set({ when: null }).where(eq(planInputs.testerId, tester.id));
    coach.script({ tools: [{ name: "design_step", input: { purpose: "plan" } }] }, "What time works?");
    await text("let's make the plan");
    expect(JSON.stringify(coach.requests[1]!.messages)).toContain("Ask these first: when");
    expect(designerModel.requests).toHaveLength(0);
  });
});
