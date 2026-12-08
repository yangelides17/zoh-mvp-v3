import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { suggestionRef } from "../src/coach/next-steps.js";
import { buildStateBlock, GOALS } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import {
  consoleMessages,
  maintenanceCheckins,
  messages,
  plans,
  stepDays,
  suggestions,
  testerGoals,
  testers,
  type Suggestion,
  type Tester,
} from "../src/db/schema.js";
import { addDays, zonedTime } from "../src/time.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
import { createDayKeeper } from "../src/tracker/day-keeper.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { loadTesterGoals, setFocusGoal } from "../src/testers/goals.js";
import { getTester } from "../src/testers/testers.js";
import { addFounderSuggestion } from "../src/console/suggestions.js";
import { LINE, ME, makeApp, type TestApp } from "./helpers.js";

/**
 * Next steps and maintenance (spec: GitHub issue "Step log and next step", PR 2). The founders'
 * decisions are written straight to the database here; the console (#10) makes them for real.
 */

const TZ = "America/New_York";
const SUN = "2026-11-01";
/** A Monday. */
const MON = "2026-11-02";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let t: TestApp;
let scheduler: Dispatcher;

beforeEach(async () => {
  t = await makeApp();
  scheduler = createDispatcher({ db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: [ME], lineNumber: LINE, dayKeeper: createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] }) });
});
afterEach(async () => {
  await scheduler.stop();
  await t.close();
});

const DUNE = {
  step: "10 pages of Dune",
  place: "the couch",
  stepTime: "19:00",
  days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const,
  proof: "photo" as const,
  reason: "Ten pages a night builds the habit.",
  minutes: 20,
};

/** Sam, reading 10 pages every night at 7 pm from Monday (locked Sunday noon), reading the focus goal. */
async function setup(): Promise<Tester> {
  const [tester] = await t.db
    .insert(testers)
    .values({
      phone: ME,
      name: "Sam",
      goalSlug: "reading",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      consentAt: at(SUN, "10:00"),
      contextStartedAt: at(SUN, "10:00"),
    })
    .returning();
  await t.db.insert(plans).values({
    testerId: tester!.id,
    goalSlug: "reading",
    status: "locked",
    version: 1,
    ...DUNE,
    days: [...DUNE.days],
    startDate: MON,
    commitment: "I'm in",
    lockedAt: at(SUN, "12:00"),
  });
  await setFocusGoal(t.db, tester!.id, "reading", at(SUN, "12:00"), "remove");
  await say(tester!, "inbound", at(SUN, "11:59"), "I'm in");
  await say(tester!, "outbound", at(SUN, "12:00"), "LET'S GO");
  return tester!;
}

async function say(tester: Tester, direction: "inbound" | "outbound", when: Date, content: string) {
  await t.db.insert(messages).values({ direction, contactNumber: tester.phone, content, createdAt: when, sentAt: when });
}

async function state(tester: Tester, now: Date, lastTesterText = "", lastZohText = "") {
  return loadCoachState(t.db, (await getTester(t.db, tester.id))!, { now, isFirstText: false, lastTesterText, lastZohText });
}
/** #157: a reply to their latest text, after ZOH's last one. */
const replyTool = async (tester: Tester, name: string, input: unknown, now: Date, lastZohText: string, lastTesterText: string) =>
  runTool(t.db, await state(tester, now, lastTesterText, lastZohText), name, input, now);
const block = async (tester: Tester, now: Date) => buildStateBlock(await state(tester, now));
const tool = async (tester: Tester, name: string, input: unknown, now: Date, lastTesterText = "") =>
  runTool(t.db, await state(tester, now, lastTesterText), name, input, now);

const allSuggestions = () => t.db.select().from(suggestions).orderBy(asc(suggestions.createdAt));
const alerts = () => t.db.select().from(consoleMessages).where(eq(consoleMessages.kind, "alert")).orderBy(asc(consoleMessages.createdAt));
const allPlans = () => t.db.select().from(plans).orderBy(asc(plans.version));

/** A next step as the founders would leave it in the console. */
async function suggestion(tester: Tester, values: Partial<Suggestion> & Pick<Suggestion, "kind" | "proposal">): Promise<Suggestion> {
  const [row] = await t.db
    .insert(suggestions)
    .values({ testerId: tester.id, goalSlug: "reading", raisedBy: "coach", reasoning: "21 days straight", createdAt: at(MON, "08:00"), ...values })
    .returning();
  return row!;
}

/** Done step days on the reading plan, `n` days ending yesterday relative to `today`. */
async function doneDays(tester: Tester, today: string, n: number) {
  const [plan] = await allPlans();
  const rows = Array.from({ length: n }, (_, i) => ({ testerId: tester.id, date: addDays(today, -(i + 1)), planId: plan!.id, status: "done" as const }));
  await t.db.insert(stepDays).values(rows);
}

describe("rule 1: no next step reaches a tester before the team approves it", () => {
  it("a waiting suggestion never shows in the state block, and no tool will deliver or make it", async () => {
    const tester = await setup();
    const waiting = await suggestion(tester, { kind: "deepen", proposal: "15 pages a night" });
    const ref = suggestionRef(waiting.id);
    const now = at(MON, "10:00");
    expect(await block(tester, now)).not.toContain("15 pages a night");
    expect(await block(tester, now)).not.toContain(ref);
    expect(await tool(tester, "record_next_step", { suggestion: ref, outcome: "delivered" }, now)).toMatchObject({ ok: false });
    expect(await tool(tester, "change_plan", { step: "15 pages of Dune", suggestion: ref }, now)).toMatchObject({ ok: false });
    // A deepen the coach thinks of can't go through change_plan without them asking for it: it's a day's step (#76).
    expect(await tool(tester, "change_plan", { step: "15 pages of Dune", kind: "deepen" }, now, "sounds good")).toMatchObject({
      ok: false,
      error: expect.stringContaining("set_today_step"),
    });
    expect(await allPlans()).toHaveLength(1);

    // Rejected stays hidden too.
    await t.db.update(suggestions).set({ decision: "rejected" }).where(eq(suggestions.id, waiting.id));
    expect(await block(tester, now)).not.toContain("15 pages a night");
  });

  it("the coach's own new focus is saved for the team with its reasoning, raises an alert and says nothing", async () => {
    const tester = await setup();
    const result = await tool(
      tester,
      "suggest_next_step",
      { kind: "new_focus", asked_by: "coach", proposal: "Morning runs too", reasoning: "21 days straight, says it's easy now", new_goal: "exercise" },
      at(MON, "20:00"),
    );
    expect(result).toMatchObject({ ok: true, message: expect.stringContaining("Say nothing about it") });
    expect(await allSuggestions()).toMatchObject([
      { kind: "new_focus", raisedBy: "coach", decision: "waiting", proposal: "Morning runs too", reasoning: "21 days straight, says it's easy now", outcome: null },
    ]);
    expect((await alerts()).map((a) => a.topic)).toEqual(["next_step"]);
  });

  it("a harder step the coach thinks of no longer goes to the team: it's a day's step (#76)", async () => {
    const tester = await setup();
    for (const kind of ["deepen", "upgrade"]) {
      const result = await tool(tester, "suggest_next_step", { kind, asked_by: "coach", proposal: "15 pages a night", reasoning: "easy now" }, at(MON, "20:00"));
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("set_today_step") });
    }
    expect(await allSuggestions()).toHaveLength(0);
    expect(await alerts()).toHaveLength(0);
  });

  it("unsure: the team gets a coach_unsure alert with what the coach can't tell", async () => {
    const tester = await setup();
    await tool(
      tester,
      "suggest_next_step",
      { kind: "upgrade", asked_by: "tester", proposal: "add running", reasoning: "also want to run", unsure: "change or add? deepen or upgrade?" },
      at(MON, "20:00"),
    );
    expect((await alerts()).map((a) => [a.topic, a.body])).toEqual([
      ["next_step", "They asked (upgrade): add running"],
      ["coach_unsure", "change or add? deepen or upgrade?"],
    ]);
  });
});

describe("what testers ask for (spec cases 4 to 6)", () => {
  it("#157: a deepen or upgrade they ask for is made only once they've seen it and said yes; then flagged for review and recorded as their own", async () => {
    const tester = await setup();
    const kickoff = "Yo Sam! 10 pages of Dune at 9 tonight. You in?";
    // The reply that first hears it: not saved, whatever ZOH passes as shown (it wasn't in its last text).
    const ask = "I want it harder";
    for (const shown of [undefined, "harder", "15 pages of Dune every night"]) {
      const first = await replyTool(tester, "change_plan", { step: "15 pages of Dune", kind: "deepen", asked: ask, ...(shown ? { shown } : {}) }, at(MON, "20:00"), kickoff, ask);
      expect(first).toMatchObject({ ok: false, error: expect.stringContaining("only once they've seen it") });
    }
    expect(await allPlans()).toHaveLength(1);
    expect(await allSuggestions()).toHaveLength(0);
    // ZOH asked what harder means, then showed the new version; their yes makes it.
    const offer = "Love it. How about 15 pages of Dune every night at 9, same couch? Work for you?";
    const yes = "yes let's do 15";
    const deepen = await replyTool(tester, "change_plan", { step: "15 pages of Dune", kind: "deepen", asked: yes, shown: "15 pages of Dune every night at 9" }, at(MON, "20:10"), offer, yes);
    expect(deepen).toMatchObject({ ok: true });
    const [, v2] = await allPlans();
    expect(v2).toMatchObject({ version: 2, changeKind: "deepen", needsReview: true, step: "15 pages of Dune" });
    expect(await allSuggestions()).toMatchObject([
      { kind: "deepen", raisedBy: "tester", reasoning: yes, decision: "approved", decidedBy: "zoh", outcome: "agreed", planId: v2!.id },
    ]);
    // suggest_next_step points their own deepen back to change_plan.
    expect(
      await tool(tester, "suggest_next_step", { kind: "upgrade", asked_by: "tester", proposal: "lifting", reasoning: "want to lift" }, at(MON, "20:05")),
    ).toMatchObject({ ok: false, error: expect.stringContaining("change_plan") });
  });

  it("something new of the same kind as their goal reaches the team in their words, and a second idea isn't dropped as the first (#366)", async () => {
    const tester = await setup();
    const idea = (proposal: string, reasoning: string) => ({ kind: "new_focus", asked_by: "tester", proposal, reasoning, new_goal: "reading" });
    expect(await tool(tester, "suggest_next_step", idea("Poetry aloud on Sundays", "could I also try reading poetry out loud sometime"), at(MON, "20:00"))).toMatchObject({ ok: true });
    expect(await tool(tester, "suggest_next_step", idea("A book club once a month", "and maybe a book club"), at(MON, "20:05"))).toMatchObject({ ok: true });
    // The same idea again is still one.
    expect(await tool(tester, "suggest_next_step", idea("A book club once a month", "the book club thing"), at(MON, "21:00"))).toMatchObject({ message: expect.stringContaining("Already with the team") });
    expect((await allSuggestions()).map((s) => [s.newGoalSlug, s.proposal, s.reasoning])).toEqual([
      ["reading", "Poetry aloud on Sundays", "could I also try reading poetry out loud sometime"],
      ["reading", "A book club once a month", "and maybe a book club"],
    ]);
    expect((await alerts()).map((a) => a.topic)).toEqual(["new_goal_request", "new_goal_request"]);
    // ZOH's own idea of a new focus is still a different goal.
    expect(await tool(tester, "suggest_next_step", { ...idea("More poetry", "they loved it"), asked_by: "coach" }, at(MON, "21:05"))).toMatchObject({ ok: false });
  });

  it("a new goal on top waits for the team; asked again, nothing new is saved and no promise is made", async () => {
    const tester = await setup();
    const ask = { kind: "new_focus", asked_by: "tester", proposal: "Run 3x a week too", reasoning: "I also want to start running", new_goal: "exercise" };
    const first = await tool(tester, "suggest_next_step", ask, at(MON, "20:00"));
    // #366: what to say about it lives once, on the voice page; the result says what happened.
    expect(first).toMatchObject({ ok: true, message: "Saved for the team, waiting for their OK. Nothing is decided yet." });
    // #314: a tool result states what was saved, with no scripted line to copy.
    expect(first).not.toMatchObject({ message: expect.stringContaining("Let me think on it") });
    expect(await tool(tester, "suggest_next_step", { ...ask, new_goal: "nutrition" }, at(MON, "20:01"))).toMatchObject({ ok: true });
    expect(await tool(tester, "suggest_next_step", ask, at(MON, "21:00"))).toMatchObject({ ok: true, message: expect.stringContaining("promise nothing") });
    expect((await allSuggestions()).map((s) => [s.kind, s.newGoalSlug, s.decision])).toEqual([
      ["new_focus", "exercise", "waiting"],
      ["new_focus", "nutrition", "waiting"],
    ]);
    expect((await alerts()).map((a) => a.topic)).toEqual(["new_goal_request", "new_goal_request"]);
    expect((await getTester(t.db, tester.id))!.goalSlug).toBe("reading");
    // Their current goal or one off the list isn't a new goal.
    expect(await tool(tester, "suggest_next_step", { ...ask, asked_by: "coach", new_goal: "reading" }, at(MON, "21:01"))).toMatchObject({ ok: false });
    expect(await tool(tester, "suggest_next_step", { ...ask, new_goal: "something_else" }, at(MON, "21:01"))).toMatchObject({ ok: false });
  });
});

describe("an approved next step", () => {
  it("shows with its id until raised; their yes makes the version with the kind the team approved", async () => {
    const tester = await setup();
    await doneDays(tester, MON, 1);
    // The team changed it: an upgrade to lifting, not more pages.
    const s = await suggestion(tester, { kind: "deepen", proposal: "15 pages", decision: "changed", decidedKind: "upgrade", decidedProposal: "20 min of lifting" });
    const ref = suggestionRef(s.id);
    // #199: the sheet lists it; raising it as your own idea, then record_next_step delivered, is NEXT STEPS'.
    expect(await block(tester, at(MON, "10:00"))).toContain(`Next step the team approved, not raised yet [${ref}] (upgrade: 20 min of lifting).`);
    expect(GOALS.planChange).toContain("A next step the team approved (the state lists it): raise it at a natural moment, once today's talk has landed or when they talk about how it's going, as your own idea and specific to them.");

    expect(await tool(tester, "record_next_step", { suggestion: ref, outcome: "delivered" }, at(MON, "20:00"))).toMatchObject({ ok: true });
    const raised = await block(tester, at(MON, "20:01"));
    expect(raised).not.toContain("not raised yet");
    expect(raised).toContain(`Next step you raised [${ref}] (upgrade: 20 min of lifting), waiting on their answer: yes → change_plan with suggestion ${ref}`);

    expect(await tool(tester, "change_plan", { step: "20 min of lifting", suggestion: ref, kind: "deepen" }, at(MON, "20:05"))).toMatchObject({
      ok: false,
      error: "It was approved as upgrade.",
    });
    expect(await tool(tester, "change_plan", { step: "20 min of lifting", suggestion: ref }, at(MON, "20:05"))).toMatchObject({ ok: true });
    const [, v2] = await allPlans();
    expect(v2).toMatchObject({ changeKind: "upgrade", step: "20 min of lifting", needsReview: true });
    expect((await allSuggestions())[0]).toMatchObject({ outcome: "agreed", planId: v2!.id, deliveredAt: expect.any(Date), outcomeAt: expect.any(Date) });
    expect(await block(tester, at(MON, "20:06"))).not.toContain(ref);
  });

  it("declined: nothing changes, and the coach can't raise the same kind again for a week", async () => {
    const tester = await setup();
    const s = await suggestion(tester, { kind: "new_focus", proposal: "Morning runs", newGoalSlug: "exercise", decision: "approved" });
    expect(await tool(tester, "record_next_step", { suggestion: suggestionRef(s.id), outcome: "declined" }, at(MON, "20:00"))).toMatchObject({ ok: true });
    expect(await allPlans()).toHaveLength(1);
    expect((await allSuggestions())[0]).toMatchObject({ outcome: "declined" });
    const again = { kind: "new_focus", asked_by: "coach", proposal: "Morning runs", reasoning: "still easy", new_goal: "exercise" };
    expect(await tool(tester, "suggest_next_step", again, at(addDays(MON, 6), "20:00"))).toMatchObject({ ok: false, error: expect.stringContaining(addDays(MON, 7)) });
    expect(await tool(tester, "suggest_next_step", again, at(addDays(MON, 7), "20:00"))).toMatchObject({ ok: true });
  });

  // #366 (Yanni, Dec 8): approving an idea of the same kind as their goal is no goal switch.
  it("an approved idea of the same kind as their goal changes the plan they have, on their yes: same goal, still active", async () => {
    const tester = await setup();
    const s = await suggestion(tester, { kind: "new_focus", proposal: "A poem aloud after the pages", newGoalSlug: "reading", raisedBy: "tester", decision: "approved" });
    const ref = suggestionRef(s.id);
    expect(await tool(tester, "record_next_step", { suggestion: ref, outcome: "delivered" }, at(MON, "10:00"))).toMatchObject({ ok: true });
    const sheet = await block(tester, at(MON, "20:00"));
    expect(sheet).toContain(`yes → change_plan with suggestion ${ref}`);
    expect(sheet).not.toContain("switch_goal with suggestion");
    expect(await tool(tester, "switch_goal", { slug: "reading", reason: "they said yes", suggestion: ref }, at(MON, "20:00"))).toMatchObject({ ok: false });
    expect(await tool(tester, "change_plan", { step: "10 pages of Dune, then a poem aloud", suggestion: ref }, at(MON, "20:00"), "yes let's do it")).toMatchObject({ ok: true });
    expect((await allPlans()).map((p) => [p.version, p.changeKind, p.goalSlug])).toEqual([[1, null, "reading"], [2, "upgrade", "reading"]]);
    expect(await getTester(t.db, tester.id)).toMatchObject({ goalSlug: "reading", phase: "active" });
  });

  // #357: maintenance goals are gone: an approved new focus replaces their goal, with no cap.
  it("an approved new focus replaces their goal: the old one is dropped (streak frozen) and they plan the new one", async () => {
    const tester = await setup();
    const s = await suggestion(tester, { kind: "new_focus", proposal: "Morning runs", newGoalSlug: "exercise", raisedBy: "tester", decision: "approved" });
    const ref = suggestionRef(s.id);
    expect(await tool(tester, "switch_goal", { slug: "nutrition", reason: "they said yes", suggestion: ref }, at(MON, "20:00"))).toMatchObject({ ok: false });
    const switched = await tool(tester, "switch_goal", { slug: "exercise", reason: "they said yes", suggestion: ref }, at(MON, "20:00"));
    expect(switched).toMatchObject({ ok: true });
    expect(JSON.stringify(switched)).not.toContain("maintenance");
    expect(await getTester(t.db, tester.id)).toMatchObject({ goalSlug: "exercise", phase: "planning" });
    expect((await loadTesterGoals(t.db, tester.id)).map((g) => [g.goalSlug, g.role, g.nudges, g.proof, g.checkinsPerWeek])).toEqual([
      ["reading", "dropped", false, false, 0],
      ["exercise", "focus", true, true, 0],
    ]);
    expect((await allSuggestions())[0]).toMatchObject({ outcome: "agreed" });
    // Approved by the team: no goal-switch flag on top.
    expect((await alerts()).map((a) => a.topic)).not.toContain("goal_switch");
  });

  it("has no goal cap: with leftover goals, an approved new focus still shows and can be switched to", async () => {
    const tester = await setup();
    await t.db.insert(testerGoals).values([
      { testerId: tester.id, goalSlug: "bedtime", role: "maintenance", nudges: false, proof: false, checkinsPerWeek: 2 },
      { testerId: tester.id, goalSlug: "nutrition", role: "maintenance", nudges: false, proof: false, checkinsPerWeek: 2 },
    ]);
    const s = await suggestion(tester, { kind: "new_focus", proposal: "Morning runs", newGoalSlug: "exercise", decision: "approved" });
    const ref = suggestionRef(s.id);
    expect(await block(tester, at(MON, "10:00"))).toContain(`[${ref}] (new_focus: Morning runs (Get fitter))`);
    expect(await tool(tester, "switch_goal", { slug: "exercise", reason: "yes", suggestion: ref }, at(MON, "10:00"))).toMatchObject({ ok: true });
  });
});

describe("#357: a leftover maintenance goal", () => {
  it("is ignored: the sheet gives the focus streak only, with no check-in lines, and the next-steps part doesn't load for it", async () => {
    const tester = await setup();
    await doneDays(tester, MON, 1);
    await t.db.insert(testerGoals).values({ testerId: tester.id, goalSlug: "bedtime", role: "maintenance", nudges: false, proof: false, checkinsPerWeek: 2, roleSince: at("2026-10-29", "12:00") });
    await t.db.insert(maintenanceCheckins).values({ testerId: tester.id, goalSlug: "bedtime", date: "2026-11-02", messageId: null });
    const sheet = await block(tester, at("2026-11-03", "10:00"));
    expect(sheet).toContain("Streak: 1 step day");
    expect(sheet).not.toMatch(/maintenance|check-in on|Their goals|record_checkin/i);
    expect(sheet).not.toMatch(/Moments now: .*Next steps/);
  });
});

describe("kickoffs carry an approved next step", () => {
  // #261 PR 2: carrying is deleted. Suggestions are their own entries now.
  // Mapped replacement: the console creates a schedule entry when the suggestion is queued.
  // The wake-up writes each entry; entries within 30 min wake together.
  // Deleted: "raises it in the kickoff in place of a check-in, and marks it delivered once sent"
  // Deleted: "with the real coach, the kickoff is written with the step in its state, and goes out"

  it("the state for that kickoff tells the coach to raise it as its own idea", async () => {
    const tester = await setup();
    const s = await suggestion(tester, { kind: "deepen", proposal: "15 pages a night", decision: "approved" });
    const carried = await loadCoachState(t.db, tester, { now: at(MON, "09:00"), isFirstText: false, nudgeMoment: "kickoff", carry: { suggestionId: s.id } });
    // #199: the sheet says this text carries it; #314 PR 3: "as your own idea" is the wake-up's and the plan change's.
    expect(buildStateBlock(carried)).toContain(`- the next step the team approved [${suggestionRef(s.id)}] (deepen: 15 pages a night) (the app records it)`);
    expect(GOALS.wakeup).toContain("anything it carries (the state says what) goes in as its one ask, as your own idea");
  });
});

describe("alerts for the founders", () => {
  it("milestones come from the focus streak, once per run", async () => {
    const tester = await setup();
    await doneDays(tester, addDays(MON, 6), 6);
    await t.db.insert(messages).values({ direction: "inbound", contactNumber: ME, mediaUrl: "https://cdn.example/p.jpg", mediaContentType: "image/jpeg", createdAt: at(addDays(MON, 6), "19:30"), sentAt: at(addDays(MON, 6), "19:30") });
    const done = { how: "full", proof: "clear", seen: "the book open" };
    expect(await tool(tester, "mark_step_done", done, at(addDays(MON, 6), "19:31"))).toMatchObject({ ok: true });
    expect(await tool(tester, "mark_step_done", done, at(addDays(MON, 6), "19:32"))).toMatchObject({ ok: true });
    expect((await alerts()).filter((a) => a.topic === "milestone").map((a) => a.body)).toEqual(["7 step days in a row on Read & learn more (books, ideas, any topic)"]);
  });

  it("a second miss in a row and two quiet days each raise one alert", async () => {
    const tester = await setup();
    await scheduler.tick(at(MON, "22:05"));
    await scheduler.tick(at(addDays(MON, 1), "22:05"));
    await scheduler.tick(at(addDays(MON, 1), "22:10"));
    expect((await alerts()).map((a) => [a.topic, a.body])).toEqual([
      ["second_miss", "Second missed step day in a row (2026-11-03)"],
      ["quiet", "No text from them since 2026-11-01"],
    ]);
    await say(tester, "inbound", at(addDays(MON, 2), "12:00"), "sorry, rough couple of days");
    await scheduler.tick(at(addDays(MON, 3), "12:00"));
    expect(await alerts()).toHaveLength(2);
  });
});

describe("#155: a founder's plan change, raised by ZOH and made on the tester's yes", () => {
  /** Founders proposed mornings at 7:30 at the gym (confirmed in the console chat). */
  async function proposal(tester: Tester): Promise<Suggestion> {
    return addFounderSuggestion(t.db, {
      testerId: tester.id,
      goalSlug: "reading",
      kind: "adjust",
      proposal: "Step at 7:30 am at the gym",
      planChanges: { stepTime: "07:30", place: "the gym" },
      by: "Yanni",
      at: at(MON, "08:00"),
    });
  }
  /** ZOH raised it at 8 pm; they answered at 8:03. */
  async function raised(tester: Tester, s: Suggestion, answer: string) {
    expect(await tool(tester, "record_next_step", { suggestion: suggestionRef(s.id), outcome: "delivered" }, at(MON, "20:00"))).toMatchObject({ ok: true });
    await say(tester, "inbound", at(MON, "20:03"), answer);
  }
  const answers = async () => (await alerts()).filter((a) => a.topic === "next_step_answer").map((a) => a.body);

  it("shows as a plan change to raise; their yes makes it, with no plan review, and the founders hear their answer", async () => {
    const tester = await setup();
    const s = await proposal(tester);
    const ref = suggestionRef(s.id);
    expect(await block(tester, at(MON, "10:00"))).toContain(`[${ref}] (plan change: Step at 7:30 am at the gym)`);
    await raised(tester, s, "sure, mornings work");
    expect(await tool(tester, "change_plan", { suggestion: ref }, at(MON, "20:04"), "sure, mornings work")).toMatchObject({ ok: true });
    const [, v2] = await allPlans();
    expect(v2).toMatchObject({ stepTime: "07:30", place: "the gym", step: DUNE.step, changeKind: "other", needsReview: false });
    expect((await alerts()).some((a) => a.topic === "plan_review")).toBe(false);
    expect((await allSuggestions())[0]).toMatchObject({ outcome: "agreed", planId: v2!.id, outcomeNote: null });
    expect(await answers()).toEqual(["Sam agreed: Step at 7:30 am at the gym"]);
  });

  it("their tweak is what's saved, and the card and alert say what they changed", async () => {
    const tester = await setup();
    const s = await proposal(tester);
    await raised(tester, s, "8 would be better");
    expect(await tool(tester, "change_plan", { suggestion: suggestionRef(s.id), time: "08:00" }, at(MON, "20:04"), "8 would be better")).toMatchObject({ ok: true });
    const [, v2] = await allPlans();
    expect(v2).toMatchObject({ stepTime: "08:00", place: "the gym", needsReview: false });
    expect((await allSuggestions())[0]!.outcomeNote).toBe("time 08:00, not 07:30");
    expect(await answers()).toEqual(["Sam agreed, changed: time 08:00, not 07:30"]);
  });

  it("is never made in the text that raises it: only on their answer after it", async () => {
    const tester = await setup();
    const s = await proposal(tester);
    const ref = suggestionRef(s.id);
    // Not raised yet.
    expect(await tool(tester, "change_plan", { suggestion: ref }, at(MON, "10:00"))).toMatchObject({ ok: false, error: expect.stringContaining("raise it first") });
    // Raised, but nothing from them since.
    expect(await tool(tester, "record_next_step", { suggestion: ref, outcome: "delivered" }, at(MON, "20:00"))).toMatchObject({ ok: true });
    expect(await tool(tester, "change_plan", { suggestion: ref }, at(MON, "20:00"))).toMatchObject({ ok: false, error: expect.stringContaining("their answer") });
    // Raised in this very reply to an unrelated text: still not their answer to it.
    expect(await tool(tester, "change_plan", { suggestion: ref }, at(MON, "20:00"), "how's it going?")).toMatchObject({ ok: false, error: expect.stringContaining("their answer") });
    expect(await allPlans()).toHaveLength(1);
  });

  it("while it waits on their answer, a plain plan change is refused", async () => {
    const tester = await setup();
    const s = await proposal(tester);
    await raised(tester, s, "hmm let me think");
    const res = await tool(tester, "change_plan", { time: "07:30" }, at(MON, "20:04"));
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining(suggestionRef(s.id)) });
    expect(await allPlans()).toHaveLength(1);
  });

  it("declined: the plan stays, the founders hear it, and it isn't raised again", async () => {
    const tester = await setup();
    const s = await proposal(tester);
    await raised(tester, s, "nah, evenings are better for me");
    expect(await tool(tester, "record_next_step", { suggestion: suggestionRef(s.id), outcome: "declined" }, at(MON, "20:04"))).toMatchObject({ ok: true });
    expect(await allPlans()).toHaveLength(1);
    expect(await answers()).toEqual(["Sam said no: Step at 7:30 am at the gym"]);
    expect(await block(tester, at(MON, "20:05"))).not.toContain(suggestionRef(s.id));
  });

  // #261 PR 2: carrying is deleted. Suggestions are their own entries now.
  // Mapped replacement: the console creates a schedule entry when the suggestion is queued.
  // The wake-up writes each entry; entries within 30 min wake together.
  // Deleted: "a kickoff can raise it, like any approved next step"
});
