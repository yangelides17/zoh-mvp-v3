import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createCoach } from "../src/coach/coach.js";
import { CALL_WAITING_INSTRUCTIONS, partsFor, GOALS } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import { consoleMessages, memoryPages, messages, onboardingCalls, plans, stepDays, testerGoals, testers, type Tester } from "../src/db/schema.js";
import { memoryBlock } from "../src/memory/context.js";
import { createPage, ensureRequiredPages, messageRef, pageRef } from "../src/memory/store.js";
import { mergeSuggestions } from "../src/onboarding/call.js";
import { createDispatcher, sendChecks, type Dispatcher } from "../src/schedule/dispatcher.js";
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
const NOTES = "Their goal and why it matters to them: the Rubik's cube, to show their nephew.\nWhat's in the way: gets stuck after the white cross.\nTheir week: free after dinner, around 8 pm.\nAgreed on the call:\n- What: Solve the white cross, 10 minutes\n- How often: every day\n- When: after dinner, around 8 pm\n- How long: 10 minutes\n- Proof: video";
const NOTES_JSON = JSON.stringify({ notes: NOTES, goalSlug: "fun_skill", minutes: 10, timeZone: "America/Chicago", proof: "video", note: "Wants to show their nephew." });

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
  const replier = createCoach({ db, model: coachModel, checker: new FakeClaudeModel("SAFE") });
  t = await makeApp({
    replier,
    now: () => now,
    console: { password: PASSWORD, sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    onboarding: {
      transcriber: recorder,
      model: notesModel,
      firstStep: async (tester, at) => {
        const { runAfterCall } = await import("../src/schedule/after-call.js");
        await runAfterCall({ db: t.db, log: silent, sendblue: t.sendblue, replier }, tester, at);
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
  it("without waiting for the recording: their goal is set, the hold is on, ZOH texts the summary, and nothing is written to the old plan tables", async () => {
    await text("hi, Yanni said to text this number");
    const before = sent().length;
    await form("box", { ...BOX, confirm: "1" });
    const me = await tester();
    // #445: they stay in onboarding until their yes by text (make_commitment) moves them to active.
    expect(me).toMatchObject({ phase: "onboarding", goalSlug: "fun_skill" });
    // #445: planLockedAt is set at confirm so the hold lifts and the dispatcher can fire follow-ups.
    expect(await call()).toMatchObject({ confirmedBy: "Yanni", planLockedAt: expect.any(Date) });
    expect(await t.db.select().from(plans).where(eq(plans.testerId, me.id))).toEqual([]);
    expect(await t.db.select().from(stepDays).where(eq(stepDays.testerId, me.id))).toEqual([]);
    expect(await t.db.select().from(testerGoals).where(eq(testerGoals.testerId, me.id))).toEqual([]);
    // One text: the after-call summary.
    expect(sent().slice(before)).toHaveLength(1);
    expect(sent().at(-1)).toContain("white cross");
    coachModel.script("On it!");
    await text("starting now");
    // The box isn't touched once confirmed.
    expect((await call())!.box.proof).toBe("video");
  });
});

describe("during the call, before the plan is locked", () => {
  it("#445: between the Confirm and their yes, ZOH reads the after-call instructions, never text onboarding's", async () => {
    await confirmed();
    coachModel.script("Glad that's right!");
    await text("yeah that's what we said");
    const system = coachModel.requests.at(-1)!.system.map((b) => b.text).join("\n");
    expect(system).toContain("The founder confirmed the onboarding call.");
    // S1: the afterCall section asks "Does that sound right?" — their reply saves it
    expect(system).toContain("Does that sound right?");
    expect(system).not.toContain('ONBOARDING (phase "onboarding")');
    expect(coachModel.stateOf()).toContain("Goal picked on their call:");
    expect(coachModel.requests.at(-1)!.tools.map((x) => x.name)).toEqual(expect.arrayContaining(["make_commitment", "make_rhythm"]));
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
    // No texts sent: no planner has run to create entries, and the tester is in onboarding phase.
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

  /** Their text, and the goal page ZOH would have made for what they said on the call. */
  async function said(their: string) {
    // Their text lands now, on the real clock: after they first texted, as a yes has to be.
    now = new Date();
    const me = await tester();
    const [message] = await t.db.insert(messages).values({ contactNumber: ME, direction: "inbound", content: their, createdAt: now }).returning();
    const { root } = await ensureRequiredPages(t.db, me, now);
    const [existing] = await t.db.select().from(memoryPages).where(and(eq(memoryPages.testerId, me.id), eq(memoryPages.kind, "goal")));
    const goal = existing ?? (await (async () => {
      const area = await createPage(t.db, me.id, { kind: "area", title: "Hobbies", parentId: root.id }, now);
      if (!area.ok) throw new Error(area.error);
      const page = await createPage(t.db, me.id, { kind: "goal", title: "Solve the Rubik's cube", parentId: area.value.id }, now);
      if (!page.ok) throw new Error(page.error);
      return page.value;
    })());
    return { state: await loadCoachState(t.db, me, { now, isFirstText: false, lastTesterText: their }), message: messageRef(message!.id), goal: pageRef(goal.id) };
  }
  const commit = async (their: string, quoted: string) => {
    const s = await said(their);
    return runTool(t.db, s.state, "make_commitment", { goal_page_id: s.goal, text: "Practice the cube 10 minutes a day", quoted_yes: quoted, source_message: s.message }, now);
  };

  it("their clear yes makes the commitment, moves them to active, and ZOH's own texts can go", async () => {
    // Their texts are stored at the real time, and a yes has to be recent.
    now = new Date();
    await confirmed();
    // #445: the hold lifts at confirm, so planLockedAt is already set and the call hold is off.
    expect((await call())!.planLockedAt).toEqual(expect.any(Date));
    const { callHold } = await import("../src/onboarding/call.js");
    expect(await callHold(t.db, (await tester()).id)).toBe(false);

    // Not their words: no commitment, still in onboarding.
    const notIt = await commit("ok", "I'm in");
    expect(notIt.ok).toBe(false);
    expect((await tester()).phase).toBe("onboarding");

    const made = await commit("I'm in!", "I'm in");
    expect(made.ok ? "" : made.error).toBe("");
    expect((await tester()).phase).toBe("active");
    // The hold is off: the call's rules are no longer loaded, and a text ZOH starts isn't held for the call.
    expect((await loadCoachState(t.db, await tester(), { now, isFirstText: false })).onboardingCall).toBeUndefined();
    now = zonedTime(addDays(new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now), 1), "10:00", TZ);
    expect(await sendChecks(t.db, await tester(), now)).not.toMatchObject({ reason: "onboarding call under way" });
  });

  it("#300: a founder's lock is unnecessary after confirm: the hold lifts at confirm (#445)", async () => {
    now = new Date();
    await text("hi");
    // Not before the first step is confirmed.
    expect((await form("lock", {})).statusCode).toBe(409);
    await confirmed();
    // #445: planLockedAt is set at confirm, so a founder lock attempt says "already locked".
    const refused = await form("lock", {});
    expect(refused.statusCode).toBe(409);
    expect((await call())!.planLockedAt).toEqual(expect.any(Date));
    // Their yes moves them to active; after that there's nothing left for a founder to lock.
    expect((await commit("I'm in!", "I'm in")).ok).toBe(true);
    expect((await form("lock", {})).statusCode).toBe(409);
    expect(await page()).toContain("After the call");
  });

  it("#300: their text keeps every tool ZOH called on it, a refused one with why, so a commitment that didn't happen can be read later", async () => {
    now = new Date();
    await confirmed();
    const { goal, message } = await said("sounds good");
    await t.db.delete(messages).where(and(eq(messages.direction, "inbound"), eq(messages.content, "sounds good")));
    coachModel.script(
      { tools: [{ name: "save_name", input: { name: "Maya" } }, { name: "make_commitment", input: { goal_page_id: goal, text: "Practice the cube 10 minutes a day", quoted_yes: "I'm in", source_message: message } }] },
      "Sounds good. So you're in for 10 minutes a day?",
    );
    await text("sounds good");
    const [mine] = await t.db.select().from(messages).where(and(eq(messages.direction, "inbound"), eq(messages.content, "sounds good")));
    const tools = String(mine!.timings.tools);
    expect(tools).toMatch(/^save_name \(/);
    expect(tools).toContain("\nrefused make_commitment:");
    // #445: planLockedAt is set at confirm, not by commitment. A refused commitment doesn't change it.
    expect((await call())!.planLockedAt).toEqual(expect.any(Date));
  });

  it("the panel shows the box while they're being onboarded, and after confirm (#445) moves to after the call", async () => {
    now = new Date();
    await text("hi");
    await upload();
    expect(await page()).toContain("Confirm and text the first step");
    await form("box", { confirm: "1", ...BOX });
    // #445: planLockedAt is set at confirm, so the page jumps straight to "After the call".
    const afterConfirm = await page();
    expect(afterConfirm).not.toContain("Confirm and text the first step");
    expect(afterConfirm).toContain("After the call");
    expect(afterConfirm).toContain("I get stuck after the white cross");
    const made = await commit("I'm in", "I'm in");
    expect(made.ok ? "" : made.error).toBe("");
    const html = await page();
    expect(html).toContain("After the call");
  });
});
