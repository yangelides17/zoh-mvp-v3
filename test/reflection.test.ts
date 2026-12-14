import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { loadVoiceDoc, splitVoicePage } from "../src/coach/voice.js";
import { runTool } from "../src/coach/tools.js";
import { messages, plans, stepDays, takeaways, testers, type Tester } from "../src/db/schema.js";
import { zonedTime } from "../src/time.js";
import { setFocusGoal } from "../src/testers/goals.js";
import { getTester, resetTester, updateTester } from "../src/testers/testers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, postWebhook, type TestApp } from "./helpers.js";

const silent: Logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

/** Proof plus reflection, and reinforcement (#77). */

const TZ = "America/New_York";
const SUN = "2026-11-01";
const MON = "2026-11-02";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const FRI = "2026-11-06";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);

let t: TestApp;

beforeEach(async () => {
  t = await makeApp();
});
afterEach(async () => {
  await t.close();
});

/** Sam: Mon/Wed/Fri at 7 pm from Monday, locked Sunday noon. */
async function setup(): Promise<Tester> {
  const [tester] = await t.db
    .insert(testers)
    .values({
      phone: ME,
      name: "Sam",
      goalSlug: "exercise",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      consentAt: at(SUN, "10:00"),
      contextStartedAt: at(SUN, "10:00"),
    })
    .returning();
  await t.db.insert(plans).values({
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
  await setFocusGoal(t.db, tester!.id, "exercise", at(SUN, "12:00"), "remove");
  return tester!;
}

async function say(direction: "inbound" | "outbound", when: Date, content: string, media = false) {
  await t.db.insert(messages).values({
    direction,
    contactNumber: ME,
    content,
    createdAt: when,
    sentAt: when,
    ...(media ? { mediaUrl: "https://cdn.example/strava.png", mediaContentType: "image/png" } : {}),
  });
}

const me = async () => (await getTester(t.db, (await t.db.select().from(testers))[0]!.id))!;
const state = async (now: Date, lastTesterText = "") => loadCoachState(t.db, await me(), { now, isFirstText: false, lastTesterText });
const block = async (now: Date) => buildStateBlock(await state(now));
const tool = async (name: string, input: unknown, now: Date, lastTesterText = "") =>
  runTool(t.db, await state(now, lastTesterText), name, input, now);
const row = async (date: string) => (await t.db.select().from(stepDays).where(eq(stepDays.date, date)))[0];

/** Monday's step done with a Strava screenshot at 7:30 pm. */
async function doneMonday() {
  await say("inbound", at(MON, "19:30"), "", true);
  expect(await tool("mark_step_done", { how: "full", proof: "clear", seen: "Strava run, 1.2 mi" }, at(MON, "19:30"))).toMatchObject({ ok: true });
}

const NEXT = "2 min jog, 1 min walk, 4 rounds on your block at 6:30 pm";
/** #211: what the next step's own section opens with, to tell whether a reply read it. */
const NEXT_STEP_GUIDANCE = "Once they've chosen to move on, the next step is where";

/**
 * #131, #157: a reflection that's run its course in earlier replies, so a proposal after it isn't early: how it went
 * and what went well (7:32), then one question deeper on something they said, answered (7:34).
 */
async function reflected() {
  await say("outbound", at(MON, "19:31"), "Nice! How did it feel?");
  await say("inbound", at(MON, "19:32"), "harder than I thought, the hill in round 3. but slowing down on the flat parts worked");
  await tool(
    "save_reflection",
    { summary: "Hill in round 3 was hard; slowing on the flats worked", how_it_went: true, went_well: "Slowing down on the flats kept them going", take: "Full step, hill was hard." },
    at(MON, "19:32"),
  );
  await say("outbound", at(MON, "19:33"), "What happened on the hill?");
  await say("inbound", at(MON, "19:34"), "I sprinted the start of it and ran out of gas halfway");
  // #211: ZOH lands it once it understands what happened, which opens the next step.
  const landed = await tool(
    "save_reflection",
    { summary: "Sprinted the hill's start, gassed halfway; slowing on the flats worked", how_it_went: true, take: "Pacing on hills is the gap.", landed: "Pacing is the gap: sprinting the hill's start gassed them" },
    at(MON, "19:34"),
  );
  expect(landed).toMatchObject({ ok: true, message: expect.stringContaining("landed") });
}


describe("takeaways", () => {

  it("shows only the last two weeks, and is gone after a reset", async () => {
    await setup();
    await tool("save_takeaway", { text: "Slow enough to talk", evidence: "applied" }, at(MON, "20:00"));
    expect(await block(at("2026-11-16", "10:00"))).toContain('- 14 days ago (Mon): "Slow enough to talk" (applied)');
    expect(await block(at("2026-11-17", "10:00"))).not.toContain("Takeaways");
    await resetTester(t.db, await me(), at(TUE, "10:00"));
    expect(await t.db.select().from(takeaways)).toHaveLength(0);
  });

  it("needs a locked plan and a known evidence type", async () => {
    await setup();
    expect(await tool("save_takeaway", { text: "x", evidence: "guessed" }, at(MON, "20:00"))).toMatchObject({ ok: false });
    await updateTester(t.db, (await me()).id, { phase: "planning" });
    expect(await tool("save_takeaway", { text: "x", evidence: "explained" }, at(MON, "20:00"))).toMatchObject({ ok: false, error: "No locked plan yet." });
  });
});

describe("reflection", () => {

  it("yesterday's reflection goes on yesterday's row; a reflection alone never closes a day", async () => {
    await setup();
    await tool("save_reflection", { summary: "Too tired, work ran late", how_it_went: true, in_the_way: "work ran late", take: "Missed it after a long day.", day: "yesterday" }, at(TUE, "09:00"));
    expect(await row(MON)).toMatchObject({ reflection: "Too tired, work ran late", status: null, inTheWay: "work ran late" });
  });

});

describe("#211: reflect before the next step", () => {
  /** The real coach on a scripted model, answering their text at `now`. */
  async function coachAt(now: Date): Promise<FakeClaudeModel> {
    await t.close();
    const model = new FakeClaudeModel();
    t = await makeApp({ replier: createCoach({ db: (await makeDb()).db, model }), now: () => now });
    return model;
  }
  async function text(content: string) {
    await postWebhook(t, inboundEvent({ content, from_number: ME, number: ME }));
    await t.queue.idle();
  }

  /** Proof at 7:30, celebrated at 7:31, their first real answer at 7:32 (saved), ZOH's follow-up at 7:33. */
  async function answered() {
    await setup();
    await doneMonday();
    await say("outbound", at(MON, "19:31"), "Nice! How did it feel?");
    await say("inbound", at(MON, "19:32"), "harder than I thought, the hill in round 3 was rough");
    await tool("save_reflection", { summary: "Hill in round 3 was hard", how_it_went: true, take: "Full step." }, at(MON, "19:32"));
    await say("outbound", at(MON, "19:33"), "What happened on the hill?");
  }

  // #314 PR 3: a text ZOH starts can look things up in memory (Yanni, Dec 5: memory only), with a reply's caps;
  // never the web or a video, and never in the first-step text, which goes out as agreed.
  it("a text ZOH starts can search memory, through the reply's handler; the first-step text can't", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db: t.db, model, voice: "v" });
    const tester = await setup();
    model.script({ tools: [{ name: "search_memory", input: { query: "hill" } }] }, "Morning Sam! Easy on the hill today.");
    expect(await coach.startText!({ tester, turns: [], now: at(TUE, "08:00"), moment: "kickoff" })).toBe("Morning Sam! Easy on the hill today.");
    const offered = model.requests[0]!.tools.map((x) => x.name);
    for (const name of ["open_pages", "search_memory", "open_file"]) expect(offered).toContain(name);
    for (const name of ["web_search", "web_fetch", "watch_video", "save_preference", "forget"]) expect(offered).not.toContain(name);
    const result = JSON.stringify(model.requests[1]!.messages.at(-1));
    expect(result).toContain("tool_result");
    expect(result).not.toContain("while writing a text you start");
    expect(result).not.toContain('"is_error":true');

    model.script("Welcome, Sam! Here's your first step.");
    await coach.startText!({ tester, turns: [], now: at(TUE, "09:00"), moment: "after_call" });
    expect(model.requests.at(-1)!.tools.map((x) => x.name)).not.toContain("search_memory");
  });

  it("#308: the 6 pm Sunday recap text thinks at high effort, a kickoff at medium, and each call is reported", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db: t.db, model, voice: "v" });
    const tester = await setup();
    const calls: string[] = [];
    const onCall = (c: { effort: string; stopReason: string | null }) => calls.push(`${c.effort}:${c.stopReason}`);
    await coach.startText!({ tester, turns: [], now: at(MON, "18:00"), moment: "lookback", onCall });
    await coach.startText!({ tester, turns: [], now: at(TUE, "08:00"), moment: "kickoff", onCall });
    expect(model.requests.map((r) => r.effort)).toEqual(["high", "medium"]);
    expect(calls).toEqual(["high:end_turn", "medium:end_turn"]);
  });



});

// #314 PR 3: when the words are the step (an email, a draft, a plan to write), their text is the proof. ZOH judges
// that; code checks only that what it quotes is in their texts from the day, loosely matched.
