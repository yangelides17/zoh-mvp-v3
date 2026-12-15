import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { loadVoiceDoc, splitVoicePage } from "../src/coach/voice.js";
import { runTool } from "../src/coach/tools.js";
import { memoryEntries, messages, plans, stepDays, takeaways, testers, type Tester } from "../src/db/schema.js";
import { entryRef, messageRef } from "../src/memory/store.js";
import { zonedTime } from "../src/time.js";
import { getTester, resetTester, updateTester } from "../src/testers/testers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, postWebhook, seedCommitment, seedStep, startedText, type TestApp } from "./helpers.js";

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
  runTool(t.db, await state(now, lastTesterText), name, input, now, { checker: new FakeClaudeModel("SAFE") });
const notes = async () => (await t.db.select().from(memoryEntries).where(eq(memoryEntries.type, "note"))).filter((e) => e.status === "current").map((e) => e.text);

/** Monday's step, kept: their screenshot at 7:30 pm, logged against the step and judged by ZOH, through its own tools. */
async function keptMonday() {
  const c = await seedCommitment(t.db, await me(), at(SUN, "11:59"), { goal: "Run a mile without stopping", commitment: "Jog 3 times a week", rhythm: "Mon, Wed, Fri at 7 pm; a Strava screenshot as proof" });
  const step = await seedStep(t.db, await me(), c, MON, ["19:00"], "1 min easy jog, 2 min walk, 3 rounds around the block");
  const [proof] = await t.db.insert(messages).values({ direction: "inbound", contactNumber: ME, content: "done! 1.2 miles", createdAt: at(MON, "19:30"), sentAt: at(MON, "19:30"), mediaUrl: "https://cdn.example/strava.png", mediaContentType: "image/png" }).returning();
  const logged = await tool("add_log", { source_message: messageRef(proof!.id), step: entryRef(step.id) }, at(MON, "19:30"));
  expect(logged).toMatchObject({ ok: true });
  const [log] = await t.db.select().from(memoryEntries).where(eq(memoryEntries.type, "log"));
  expect(await tool("judge_step", { step: entryRef(step.id), verdict: "kept", reason: "Strava screenshot of the run", log_ids: [entryRef(log!.id)] }, at(MON, "19:30"))).toMatchObject({ ok: true });
  return { c, step };
}

describe("the reflection follows a kept step (#211, #445)", () => {
  it("opens with the verdict, lands when its note is saved on the goal page, and a later save replaces the note", async () => {
    await setup();
    const { c, step } = await keptMonday();
    const ref = entryRef(step.id);
    expect((await state(at(MON, "19:31"))).reflection).toMatchObject({ open: true, step: { id: step.id, verdict: "kept" } });
    expect(await block(at(MON, "19:31"))).toContain(`Reflection on [${ref}]: none saved yet. The reflection is still open.`);

    await say("inbound", at(MON, "19:32"), "harder than I thought, the hill in round 3. but slowing down on the flat parts worked");
    const saved = await tool("save_reflection", { summary: "Hill in round 3 was hard", went_well: "Slowing down on the flats kept them going" }, at(MON, "19:32"));
    expect(saved).toMatchObject({ ok: true, message: expect.stringContaining("landed") });
    expect(await notes()).toEqual([expect.stringMatching(new RegExp(`^Reflection on ${MON} \\(e:[0-9a-f]+\\) \\("1 min easy jog, 2 min walk, 3 rounds around the block"\\): Hill in round 3 was hard\\. Went well: Slowing down on the flats kept them going$`))]);
    const [note] = await t.db.select().from(memoryEntries).where(eq(memoryEntries.type, "note"));
    expect(note).toMatchObject({ pageId: c.goal.id, when: MON });
    expect((await state(at(MON, "19:33"))).reflection).toMatchObject({ open: false, closedBy: "landed" });
    expect(await block(at(MON, "19:33"))).toContain("The reflection has landed.");

    // The talk goes deeper: the next save is the one that stands.
    await tool("save_reflection", { summary: "Sprinted the hill's start and gassed halfway", gaps: "Pacing on hills" }, at(MON, "19:35"));
    expect(await notes()).toEqual([expect.stringMatching(new RegExp(`^Reflection on ${MON} \\(e:[0-9a-f]+\\) \\("1 min easy jog, 2 min walk, 3 rounds around the block"\\): Sprinted the hill's start and gassed halfway\\. Still shaky: Pacing on hills$`))]);
    // Nothing went to the old step-day rows.
    expect(await t.db.select().from(stepDays)).toEqual([]);
  });

  it("a text ZOH starts after the verdict closes it; with nothing kept today there's none, and a step can be named instead", async () => {
    await setup();
    const { step } = await keptMonday();
    await startedText(t.db, await me(), at(MON, "20:00"), "How did tonight go?");
    expect((await state(at(MON, "20:05"))).reflection).toMatchObject({ open: false, closedBy: "started" });
    // Tuesday: nothing kept today, so no reflection is open; yesterday's can still be saved by naming the step.
    expect((await state(at(TUE, "09:00"))).reflection).toBeUndefined();
    expect(await tool("save_reflection", { summary: "Too tired to say much last night" }, at(TUE, "09:00"))).toMatchObject({ ok: false, error: expect.stringContaining("name the step") });
    await say("inbound", at(TUE, "09:01"), "was wiped after, sorry");
    expect(await tool("save_reflection", { summary: "Wiped after the run", step: entryRef(step.id) }, at(TUE, "09:02"))).toMatchObject({ ok: true });
    expect((await notes())[0]).toContain(`Reflection on ${MON}`);
  });
});

describe("takeaways and the week's recap are notes on the goal page (#445)", () => {
  it("a takeaway is saved with its evidence; an unknown evidence type and a tester with nothing agreed are refused", async () => {
    await setup();
    expect(await tool("save_takeaway", { text: "x", evidence: "explained" }, at(MON, "20:00"))).toMatchObject({ ok: false, error: "They haven't committed to anything yet." });
    const { c } = await keptMonday();
    expect(await tool("save_takeaway", { text: "x", evidence: "guessed" }, at(MON, "20:00"))).toMatchObject({ ok: false });
    expect(await tool("save_takeaway", { text: "Slow enough to talk is the right pace", evidence: "applied" }, at(MON, "20:00"))).toMatchObject({ ok: true });
    const [note] = await t.db.select().from(memoryEntries).where(eq(memoryEntries.type, "note"));
    expect(note).toMatchObject({ pageId: c.goal.id, text: "Takeaway (applied): Slow enough to talk is the right pace", when: MON });
    expect(await t.db.select().from(takeaways)).toEqual([]);
  });

  it("Sunday's recap, given in conversation, is recorded and kept as a note; said again, the note is replaced", async () => {
    await setup();
    await keptMonday();
    const SUNDAY = "2026-11-08";
    await say("inbound", at(SUNDAY, "12:00"), "how was my week?");
    expect(await tool("record_week_recap", { summary: "One run kept, the hill was the hard part" }, at(SUNDAY, "12:01"))).toMatchObject({ ok: true, message: expect.stringContaining("no recap text goes out later today") });
    expect(await notes()).toContain(`Week recap, week ending ${SUNDAY}: One run kept, the hill was the hard part`);
    // Not on a weekday.
    expect(await tool("record_week_recap", { summary: "x" }, at(MON, "12:00"))).toMatchObject({ ok: false, error: "The week's recap is on Sundays." });
  });
});

describe("#211: reflect before the next step", () => {
  /** The real coach on a scripted model, answering their text at `now`. */
  async function coachAt(now: Date): Promise<FakeClaudeModel> {
    await t.close();
    const model = new FakeClaudeModel();
    t = await makeApp({ replier: createCoach({ db: (await makeDb()).db, model, checker: new FakeClaudeModel("SAFE") }), now: () => now });
    return model;
  }
  async function text(content: string) {
    await postWebhook(t, inboundEvent({ content, from_number: ME, number: ME }));
    await t.queue.idle();
  }

  // #314 PR 3: a text ZOH starts can look things up in memory (Yanni, Dec 5: memory only), with a reply's caps;
  // never the web or a video, and never in the first-step text, which goes out as agreed.
  it("a text ZOH starts can search memory, through the reply's handler; the first-step text can't", async () => {
    const model = new FakeClaudeModel();
    const coach = createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE"), voice: "v" });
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
    const coach = createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE"), voice: "v" });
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
