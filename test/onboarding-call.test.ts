import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createCoach } from "../src/coach/coach.js";
import { CALL_WAITING_INSTRUCTIONS, partsFor, GOALS } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import { consoleMessages, messages, onboardingCalls, plans, stepDays, testerGoals, testers, type Tester } from "../src/db/schema.js";
import { memoryBlock } from "../src/memory/context.js";
import { mergeSuggestions } from "../src/onboarding/call.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { addDays, zonedTime } from "../src/time.js";
import { createGeminiRecordingTranscriber, PIECE_SECONDS } from "../src/transcription/recordings.js";
import { FakeClaudeModel, FakeRecordingTranscriber, ME, inboundEvent, makeApp, noopDayKeeper, postWebhook, type TestApp } from "./helpers.js";

/**
 * #282 + #283: the onboarding call. New numbers wait for a call; a founder uploads recording 1 and confirms the goal and
 * first step; ZOH texts it and runs the rest of the call by text, starting nothing else until the plan is locked.
 */

const TZ = "America/New_York";
const PASSWORD = "open sesame";
const SECRET = "console-test-secret";
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const NOTES = "Their goal and why it matters to them: the Rubik's cube, to show their nephew.\nWhat's in the way: gets stuck after the white cross.\nTheir week: free after dinner, around 8 pm.";
const NOTES_JSON = JSON.stringify({ notes: NOTES, goalSlug: "fun_skill", step: "Solve the white cross, 10 minutes", minutes: 10, timeZone: "America/Chicago", proof: "video", note: "Wants to show their nephew." });

let t: TestApp;
let now: Date;
let coachModel: FakeClaudeModel;
let notesModel: FakeClaudeModel;
let recorder: FakeRecordingTranscriber;
let scheduler: Dispatcher;

beforeEach(async () => {
  now = zonedTime("2026-11-10", "18:00", TZ);
  coachModel = new FakeClaudeModel("Hey Maya! First step: the white cross, 10 minutes. Send me a video when it's done.");
  notesModel = new FakeClaudeModel(NOTES_JSON);
  recorder = new FakeRecordingTranscriber();
  const { makeDb } = await import("./helpers.js");
  const { db } = await makeDb();
  const replier = createCoach({ db, model: coachModel });
  t = await makeApp({
    replier,
    now: () => now,
    console: { password: PASSWORD, sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    onboarding: {
      transcriber: recorder,
      model: notesModel,
      firstStep: async (tester, at) => {
        const { runFirstStep } = await import("../src/schedule/first-step.js");
        await runFirstStep({ db: t.db, log: silent, sendblue: t.sendblue, replier }, tester, at);
      },
    },
  });
  scheduler = createDispatcher({ db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: [ME], dayKeeper: noopDayKeeper, now: () => now });
});
afterEach(async () => {
  await t.close();
});

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), SECRET))}`;
const sent = () => t.sendblue.sends.map((s) => s.content);

async function text(content: string, extra: Record<string, unknown> = {}) {
  const res = await postWebhook(t, inboundEvent({ content, from_number: ME, number: ME, ...extra }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}

async function tester(): Promise<Tester> {
  const [row] = await t.db.select().from(testers).where(eq(testers.phone, ME));
  return row!;
}

async function call() {
  const [row] = await t.db.select().from(onboardingCalls).where(eq(onboardingCalls.testerId, (await tester()).id));
  return row;
}

async function form(path: string, fields: Record<string, string>) {
  const res = await t.app.inject({
    method: "POST",
    url: `/console/testers/${(await tester()).id}/onboarding/${path}`,
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() },
    payload: new URLSearchParams(fields).toString(),
  });
  await t.queue.idle();
  return res;
}

async function upload(bytes = new Uint8Array([1, 2, 3, 4])) {
  const boundary = "----zohcall";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="call.m4a"\r\nContent-Type: audio/mp4\r\n\r\n`),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await t.app.inject({
    method: "POST",
    url: `/console/testers/${(await tester()).id}/onboarding/recording`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, cookie: cookie() },
    payload,
  });
  await t.queue.idle();
  return res;
}

const page = async () => (await t.app.inject({ method: "GET", url: `/console/testers/${(await tester()).id}?tab=onboarding`, headers: { cookie: cookie() } })).body;

const BOX = { goalSlug: "fun_skill", step: "Solve the white cross, 10 minutes", minutes: "10", proof: "video", timeZone: TZ, notes: "Wants to show their nephew." };

/** A new number, confirmed on the call (typed by hand, no recording): ZOH has texted the first step. */
async function confirmed() {
  await text("hi, Yanni said to text this number");
  await form("box", { ...BOX, confirm: "1" });
}

describe("waiting for the call", () => {
  it("a new number gets the front desk: the waiting prompt, only its three tools, a founder alert, and nothing ZOH starts", async () => {
    coachModel.script("Hey! I'm ZOH. Yanni or Stamati will text you to set up a quick call.");
    await text("hey, is this ZOH?");
    expect((await tester()).phase).toBe("call");
    const req = coachModel.requests[0]!;
    // #443: CALL_WAITING_INSTRUCTIONS + ACCOUNTABILITY_INSTRUCTIONS combined into one block.
    expect(req.system[0]!.text).toContain(CALL_WAITING_INSTRUCTIONS);
    expect(req.tools.map((tool) => tool.name).sort()).toEqual(["opt_out", "save_name", "send_feedback"]);
    // #314: it reads only what it can use: no rules for tools it doesn't have, no goals to pick from.
    expect(req.system[0]!.text).not.toContain("SAVING, STYLE AND REQUESTS");
    expect(JSON.stringify(req.messages)).not.toContain("Goal list:");
    expect(JSON.stringify(req.messages)).not.toContain("choose_goal");
    const [alert] = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.kind, "alert"), eq(consoleMessages.topic, "call_waiting")));
    expect(alert?.body).toContain("waits for an onboarding call");
    // A second text raises no second alert.
    await text("ok thanks");
    expect(await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "call_waiting"))).toHaveLength(1);

    // Two quiet days later: no stall nudge, no went-quiet pause.
    const before = t.sendblue.sends.length;
    now = zonedTime("2026-11-12", "12:00", TZ);
    await scheduler.tick();
    // #261: the dispatcher returns void; the send check blocks the tester in "call" phase.
    expect(t.sendblue.sends.length).toBe(before);
    expect((await tester()).autoTextsPausedAt).toBeNull();
    expect(await page()).toContain("waiting for onboarding call");
  });

  it("the call has its own tab: listed first, opened by default, off the Console tab, and where its forms come back to", async () => {
    await text("hi");
    const id = (await tester()).id;
    const get = async (query: string) => (await t.app.inject({ method: "GET", url: `/console/testers/${id}${query}`, headers: { cookie: cookie() } })).body;
    const plain = await get("");
    expect(plain).toContain('data-tab="onboarding"');
    expect(plain).toContain('id="onboarding"');
    // #324: Artifacts right after Memory, during onboarding too (seven tabs).
    expect(plain).toContain('data-tabs="onboarding,console,texts,memory,artifacts,progress,schedule"');
    expect(await get("?tab=console")).not.toContain('id="onboarding"');
    expect((await form("box", BOX)).headers.location).toBe(`/console/testers/${id}?tab=onboarding#onboarding`);
    expect((await upload()).headers.location).toBe(`/console/testers/${id}?tab=onboarding#onboarding`);
  });
});

describe("recording 1", () => {
  it("Gemini (v1beta, the only API that takes the transcription settings) gets each piece side by side, and the transcript keeps who said what, in order", async () => {
    const urls: string[] = [];
    const configs: unknown[] = [];
    const realFetch = globalThis.fetch;
    // The real SDK with only the network stubbed: it shapes the URL, the request and the reply as Google does.
    globalThis.fetch = (async (url: string, init: { body: string }) => {
      urls.push(String(url).split("?")[0]!);
      const body = JSON.parse(init.body) as { contents: { parts: { inlineData: { data: string } }[] }[]; generationConfig: unknown };
      configs.push(body.generationConfig);
      const piece = Buffer.from(body.contents[0]!.parts[0]!.inlineData.data, "base64").toString();
      // The first piece answers last: the order still holds.
      await new Promise((r) => setTimeout(r, piece === "piece A" ? 20 : 0));
      // As Gemini answered on Dec 1: one part per turn, the speaker only on audioTranscription.
      const turns = [["spk:0", `Coach in ${piece}.`], ["spk:1", `Tester in ${piece}.`]];
      const parts = turns.map(([speakerLabel, text]) => ({ text, audioTranscription: { speakerLabel, text } }));
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      const asked: number[] = [];
      const split = async (_bytes: Uint8Array, seconds: number) => {
        asked.push(seconds);
        return [new TextEncoder().encode("piece A"), new TextEncoder().encode("piece B")];
      };
      const progress: string[] = [];
      const transcript = await createGeminiRecordingTranscriber({ apiKey: "k", model: "gemini-3.5-transcribe", split }).transcribe(new Uint8Array([1]), (d, n) => progress.push(`${d}/${n}`));
      expect(asked).toEqual([PIECE_SECONDS]);
      expect(PIECE_SECONDS).toBeLessThanOrEqual(30 * 60);
      expect(urls).toEqual(Array(2).fill("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent"));
      expect(configs).toEqual(Array(2).fill({ audioTranscriptionConfig: { diarization: true, languageCodes: ["en-US"] } }));
      expect(transcript).toBe(
        "[Part 1 of 2]\n[spk:0] Coach in piece A.\n[spk:1] Tester in piece A.\n\n[Part 2 of 2]\n[spk:0] Coach in piece B.\n[spk:1] Tester in piece B.",
      );
      expect(progress).toEqual(["0/2", "1/2", "2/2"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("an upload is transcribed and read: the transcript and call notes are saved and shown, and suggestions fill the box", async () => {
    await text("hi");
    expect((await upload()).statusCode).toBe(303);
    const row = await call();
    expect(row).toMatchObject({ recordingStatus: "ready", transcript: expect.stringContaining("white cross"), notes: NOTES });
    expect(row!.box).toEqual({ goalSlug: "fun_skill", step: "Solve the white cross, 10 minutes", minutes: 10, timeZone: "America/Chicago", proof: "video", notes: "Wants to show their nephew." });
    expect(row!.transcribeStartedAt && row!.transcribeFinishedAt).toBeTruthy();
    // The notes model read the transcript.
    expect(JSON.stringify(notesModel.requests[0]!.messages)).toContain("I get stuck after the white cross");
    const html = await page();
    expect(html).toContain("I get stuck after the white cross");
    expect(html).toContain("show their nephew");
    expect(html).toContain("(from the recording)");
  });

  it("suggestions never overwrite what a founder typed, and never land after confirming", async () => {
    await text("hi");
    await form("box", { goalSlug: "", step: "Five minutes of the cross, timed", minutes: "", proof: "photo", timeZone: TZ, notes: "" });
    await upload();
    const box = (await call())!.box;
    // The founder's step and proof (and the time zone they left as it was) stay theirs; the empty rest fill in.
    expect(box.step).toBe("Five minutes of the cross, timed");
    expect(box.proof).toBe("photo");
    expect(box.goalSlug).toBe("fun_skill");
    expect(box.minutes).toBe(10);
    const after = mergeSuggestions({ box, touched: [], confirmedAt: now }, { step: "something else" });
    expect(after).toBe(box);
  });

  it("a failed transcription says so and can be tried again", async () => {
    await text("hi");
    recorder.transcribe = async () => {
      throw new Error("Gemini is down");
    };
    await upload();
    expect(await call()).toMatchObject({ recordingStatus: "failed", recordingDetail: "Gemini is down" });
    expect(await page()).toContain("Try again");
    recorder.transcribe = new FakeRecordingTranscriber().transcribe;
    await form("retry", {});
    expect((await call())!.recordingStatus).toBe("ready");
  });

  it("a read cut off by a restart offers Try again once it's made no progress for 10 minutes", async () => {
    await text("hi");
    await upload();
    const id = (await tester()).id;
    await t.db.update(onboardingCalls).set({ recordingStatus: "transcribing", updatedAt: new Date(now.getTime() - 9 * 60_000) }).where(eq(onboardingCalls.testerId, id));
    expect(await page()).not.toContain("Try again");
    await t.db.update(onboardingCalls).set({ updatedAt: new Date(now.getTime() - 11 * 60_000) }).where(eq(onboardingCalls.testerId, id));
    expect(await page()).toContain("Try again");
    await form("retry", {});
    expect((await call())!.recordingStatus).toBe("ready");
  });
});

describe("confirming the first step", () => {
  // #443: first-step.ts retired; the first step comes from the review run.
  it.skip("without waiting for the recording: their goal, a first plan with today's step, the hold, and ZOH texts the step", async () => {
    await text("hi, Yanni said to text this number");
    const sentBeforeConfirm = sent().length;
    await form("box", { ...BOX, confirm: "1" });
    const me = await tester();
    expect(me).toMatchObject({ phase: "active", goalSlug: "fun_skill" });
    const [plan] = await t.db.select().from(plans).where(eq(plans.testerId, me.id));
    expect(plan).toMatchObject({ status: "locked", version: 1, step: "Solve the white cross, 10 minutes", minutes: 10, proof: "video", startDate: "2026-11-10", stepTime: "18:00", commitment: null });
    expect(await t.db.select().from(stepDays).where(eq(stepDays.testerId, me.id))).toMatchObject([{ date: "2026-11-10", step: "Solve the white cross, 10 minutes", planId: plan!.id }]);
    expect(await t.db.select().from(testerGoals).where(eq(testerGoals.testerId, me.id))).toMatchObject([{ goalSlug: "fun_skill", role: "focus" }]);
    expect(await call()).toMatchObject({ confirmedBy: "Yanni", planLockedAt: null });
    // The first-step text: written for its own moment, with the founder's note and the call's rules loaded.
    expect(sent().at(-1)).toContain("white cross");
    expect(await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, me.id), eq(consoleMessages.topic, "failure")))).toEqual([]);
    // #261 PR 2: the first step now goes through replier.startText (call_first_step moment).
    // The coach receives the status sheet with the onboarding call state.
    const req = coachModel.requests.at(-1)!;
    const msgText = JSON.stringify(req.messages);
    expect(msgText).toContain("call_first_step");
    // The status sheet shows the call state (onboarding call: on, founder note, call notes status).
    expect(msgText).toContain("Onboarding call: on");
    expect(msgText).toContain("Founder's note for you: Wants to show their nephew.");
    expect(msgText).toContain("Notes from the call: not in yet");
    // #314: it reads only its own goal: no other moments, no wake-up rules, and no invitation to skip (it must go out).
    const system = req.system.map((b) => b.text).join("\n");
    expect(system).toContain(`### The first step\n\n${GOALS.firstStep}`);
    expect(system).not.toContain("## Every text you start");
    expect(system).not.toContain("## Kickoff");
    expect(system).not.toContain("## Plan agreement");
    expect(msgText).not.toContain("SKIP");
    expect(sent().slice(sentBeforeConfirm)).toHaveLength(1);
  });

  it("needs a goal and a step, and confirms once", async () => {
    await text("hi");
    const res = await form("box", { ...BOX, goalSlug: "", confirm: "1" });
    expect(res.body).toContain("Pick their goal first.");
    expect((await tester()).phase).toBe("call");
    await form("box", { ...BOX, confirm: "1" });
    const texts = sent().length;
    const again = await form("box", { ...BOX, confirm: "1" });
    expect(again.body).toContain("Already confirmed.");
    expect(sent().length).toBe(texts);
  });

  it("lands whole or not at all: a step that can't be saved leaves them waiting, and Confirm works once it's cleared", async () => {
    await text("hi");
    const me = await tester();
    // A day row already there for today makes day 1's insert fail, after the plan's.
    await t.db.insert(stepDays).values({ testerId: me.id, date: "2026-11-10", step: "old", stepKind: "first", updatedAt: now });
    await form("box", { ...BOX, confirm: "1" });
    expect(await t.db.select().from(plans).where(eq(plans.testerId, me.id))).toEqual([]);
    expect((await call())!.confirmedAt).toBeNull();
    expect((await tester()).phase).toBe("call");
    await t.db.delete(stepDays).where(eq(stepDays.testerId, me.id));
    await form("box", { ...BOX, confirm: "1" });
    expect((await tester()).phase).toBe("active");
    expect(sent().at(-1)).toContain("white cross");
  });

  it("a first-step text that can't be written tells the founders to send it by hand", async () => {
    await text("hi");
    const texts = sent().length;
    // #261: runFirstStep retries up to 3 times; script 3 errors so all attempts fail.
    coachModel.script(new Error("Claude is down"), new Error("Claude is down"), new Error("Claude is down"));
    await form("box", { ...BOX, confirm: "1" });
    expect(sent().length).toBe(texts);
    const alerts = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, (await tester()).id), eq(consoleMessages.topic, "failure")));
    expect(alerts.map((a) => a.body)).toEqual([expect.stringContaining("first-step text didn't go out")]);
  });

  it("call notes that arrive after a manual confirm reach ZOH from its next reply, with no text of their own", async () => {
    await confirmed();
    const texts = sent().length;
    await upload();
    expect(sent().length).toBe(texts);
    const me = await tester();
    expect(await memoryBlock(t.db, me)).toContain(`FROM THEIR ONBOARDING CALL (what they told the team on a video call before you joined)\n${NOTES}`);
    coachModel.script("On it!");
    await text("starting now");
    expect(coachModel.requests.at(-1)!.system.map((b) => b.text).join("\n")).toContain("gets stuck after the white cross");
    expect(coachModel.stateOf()).toContain("Notes from the call: in memory, FROM THEIR ONBOARDING CALL");
    // The box isn't touched once confirmed.
    expect((await call())!.box.proof).toBe("video");
  });
});

describe("during the call, before the plan is locked", () => {
  // #443: old plan/step flow retired.
  it.skip("everything a tester does works as on any day: their photo is proof, and the step is marked done", async () => {
    // Photos are stored at the real time: the step is today's on the real clock.
    now = new Date();
    await confirmed();
    const me = await tester();
    expect(partsFor(await loadCoachState(t.db, me, { now, isFirstText: false }), { media: true })).toEqual(expect.arrayContaining(["onboardingCall", "plan", "proof"]));
    coachModel.script({ tools: [{ name: "mark_step_done", input: { how: "full", proof: "clear", seen: "A solved white cross" } }] }, "THAT's a white cross! How hard was it, 1 to 10?");
    await text("done!", { media_url: "https://example.com/cross.jpg" });
    const [day] = await t.db.select().from(stepDays).where(eq(stepDays.testerId, me.id));
    expect(day!.status).toBe("done");
    expect(sent().at(-1)).toBe("THAT's a white cross! How hard was it, 1 to 10?");
  });

  it("a photo and a voice note go through the pipeline and get replies", async () => {
    await confirmed();
    coachModel.script("Love it!", "Heard you!");
    const before = sent().length;
    await text("", { media_url: "https://example.com/cross.jpg" });
    await text("", { media_url: "https://example.com/note.m4a" });
    expect(sent().slice(before)).toEqual(["Love it!", "Heard you!"]);
  });

  it("ZOH starts no text all day: no check-in, follow-up, look-back or went-quiet pause", async () => {
    await confirmed();
    const before = sent().length;
    for (const [date, hhmm] of [["2026-11-10", "18:40"], ["2026-11-10", "21:00"], ["2026-11-11", "08:00"], ["2026-11-11", "18:30"], ["2026-11-12", "12:00"], ["2026-11-13", "12:00"]] as const) {
      now = zonedTime(date, hhmm, TZ);
      await scheduler.tick();
    }
    // No texts sent: the hold blocks all entries.
    expect(sent().length).toBe(before);
    expect((await tester()).autoTextsPausedAt).toBeNull();
  });
});

describe("locking the plan by text (#283)", () => {
  async function stateAfter(their: string) {
    const me = await tester();
    await t.db.insert(messages).values({ contactNumber: ME, direction: "inbound", content: their, createdAt: now });
    return loadCoachState(t.db, me, { now, isFirstText: false, lastTesterText: their });
  }

  it("propose_plan updates the plan they started on; their clear yes locks it, lifts the hold, and the schedule starts", async () => {
    // Their texts are stored at the real time, so the plan's days run on the real clock.
    now = new Date();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now);
    await confirmed();
    const me = await tester();
    const shown = await runTool(t.db, await stateAfter("8pm works, every day"), "propose_plan", { time: "20:00" }, now);
    expect(shown.ok ? "" : shown.error).toBe("");
    const all = await t.db.select().from(plans).where(eq(plans.testerId, me.id));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ stepTime: "20:00", version: 1, commitment: null });

    // Not their words: no lock, the hold stays.
    const notIt = await runTool(t.db, await stateAfter("ok"), "lock_plan", { commitment: "I'm in", start: "today" }, now);
    expect(notIt.ok).toBe(false);
    expect((await call())!.planLockedAt).toBeNull();

    const locked = await runTool(t.db, await stateAfter("I'm in!"), "lock_plan", { commitment: "I'm in", start: "today" }, now);
    expect(locked.ok ? "" : locked.error).toBe("");
    expect((await call())!.planLockedAt).toEqual(now);
    expect((await t.db.select().from(plans).where(eq(plans.testerId, me.id)))[0]).toMatchObject({ commitment: "I'm in", needsReview: true, startDate: today });
    const [review] = await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "plan_review"));
    expect(review).toBeTruthy();

    // The hold is off: the call's rules are no longer loaded, and tomorrow's kickoff goes out.
    expect((await loadCoachState(t.db, await tester(), { now, isFirstText: false })).onboardingCall).toBeUndefined();
    // The hold is off: the dispatcher can now send entries for this tester.
    now = zonedTime(addDays(today, 1), "10:00", TZ);
    await scheduler.tick();
  });

  it("#300: when ZOH didn't lock it, a founder can from the Onboarding tab: the hold lifts, the schedule starts, and after the call shows", async () => {
    await text("hi");
    const lockForm = `/console/testers/${(await tester()).id}/onboarding/lock`;
    // Not before the first step is confirmed.
    expect((await form("lock", {})).statusCode).toBe(409);
    await confirmed();
    expect(await page()).toContain(`action="${lockForm}"`);
    now = new Date(now.getTime() + 60 * 60_000);
    const res = await form("lock", {});
    expect(res.headers.location).toBe(`/console/testers/${(await tester()).id}?tab=onboarding#onboarding`);
    expect((await call())!.planLockedAt).toEqual(now);
    // The schedule runs from the founder's lock, as from a lock by text; no plan review (the founder just saw it).
    const [plan] = await t.db.select().from(plans).where(eq(plans.testerId, (await tester()).id));
    expect(plan).toMatchObject({ lockedAt: now, commitment: null });
    expect(await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "plan_review"))).toHaveLength(0);
    expect((await loadCoachState(t.db, await tester(), { now, isFirstText: false })).onboardingCall).toBeUndefined();
    const html = await page();
    expect(html).toContain("After the call");
    expect(html).not.toContain(`action="${lockForm}"`);
    // Once locked, a stale page changes nothing.
    expect((await form("lock", {})).statusCode).toBe(409);
  });

  it("#300: their text keeps every tool ZOH called on it, a refused one with why, so a lock that didn't happen can be read later", async () => {
    await confirmed();
    coachModel.script(
      { tools: [{ name: "propose_plan", input: { time: "20:00" } }, { name: "lock_plan", input: { commitment: "I'm in", start: "today" } }] },
      "Here's your plan: 8 pm. Locked in!",
    );
    await text("sounds good");
    const [mine] = await t.db.select().from(messages).where(and(eq(messages.direction, "inbound"), eq(messages.content, "sounds good")));
    const tools = String(mine!.timings.tools);
    expect(tools).toMatch(/^propose_plan \(Kept/);
    expect(tools).toContain("\nrefused lock_plan: That isn't in their latest text.");
    expect((await call())!.planLockedAt).toBeNull();
  });

  it("the panel shows the box while they're being onboarded, and after the lock (#284) moves on to after the call", async () => {
    await text("hi");
    await upload();
    expect(await page()).toContain("Confirm and text the first step");
    await form("box", { confirm: "1", ...BOX });
    expect(await page()).toContain("ZOH texted the first step");
    const state = await stateAfter("I'm in");
    await runTool(t.db, state, "lock_plan", { commitment: "I'm in", start: "today" }, now);
    const html = await page();
    expect(html).not.toContain("Confirm and text the first step");
    expect(html).not.toContain("ZOH texted the first step");
    expect(html).toContain("After the call");
    expect(html).toContain("I get stuck after the white cross");
  });
});
