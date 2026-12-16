/**
 * #392, #355: a founder request is one thing. ZOH marks it done in the text that carries it (a reply or the morning
 * text), the app closes it when that text is sent, and the tester's answer always comes back.
 * Requests are made the way the console makes them (plan_request's Do it), so the records it creates are the real ones.
 */
import { and, asc, eq, gt } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { CAPABILITIES } from "../src/console/chat.js";
import { ANSWER_ALERT, requestRef } from "../src/console/requests.js";
import { consoleMessages, messages, plans, scheduleEntries, testers, type ConsoleMessage, type Tester } from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { addEntry } from "../src/schedule/store.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type FakeStep, type TestApp } from "./helpers.js";

const TZ = "America/New_York";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const THU = "2026-11-05";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const QUESTION = "Ask whether recording on his phone was straightforward or awkward";

let t: TestApp;
let model: FakeClaudeModel;
let now: Date;
let tester: Tester;

beforeEach(async () => {
  now = at(TUE, "12:00");
  model = new FakeClaudeModel("Got it.");
  // One shared test database: the coach reads and writes the app's own.
  t = await makeApp({ now: () => now, replier: createCoach({ db: (await makeDb()).db, model, checker: new FakeClaudeModel("SAFE") }) });
  [tester] = (await t.db
    .insert(testers)
    .values({ phone: ME, name: "Alex", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-01", "10:00"), contextStartedAt: at("2026-11-01", "10:00") })
    .returning()) as [Tester];
  await t.db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages of Dune", stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Ten pages a night builds the habit.", minutes: 20,
    startDate: "2026-11-02", lockedAt: at("2026-11-01", "12:00"),
  });
});
afterEach(async () => {
  await t?.close();
});

/** The founders' Do it on a plan_request card. */
async function approve(input: { when?: "naturally" | "morning" | "own_text"; question?: boolean; alert_on_answer?: boolean } = {}): Promise<ConsoleMessage> {
  const ctx = { db: t.db, tester, founder: "Yanni", now, open: [], budget: { lookups: 0, searches: 0 }, checker: new FakeClaudeModel("SAFE") };
  const prepared = await CAPABILITIES.plan_request!.prepare(ctx, { what: QUESTION, question: true, ...input });
  await prepared.apply();
  const [request] = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "request")));
  return request!;
}

const row = async (id: string) => (await t.db.select().from(consoleMessages).where(eq(consoleMessages.id, id)))[0]!;
const alerts = async () =>
  (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert"))).orderBy(asc(consoleMessages.createdAt))).filter((a) => a.topic === ANSWER_ALERT);
const founderEntries = () => t.db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.createdBy, "founder")));
const outbound = () => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "outbound"))).orderBy(asc(messages.createdAt));
const sends = () => t.sendblue.sends.map((s) => s.content);
/** What the model was shown on its latest call: the notes and the status sheet. */
const shown = (call = -1) => JSON.stringify(model.requests.at(call)!.messages);

const mark = (r: ConsoleMessage, text: string): FakeStep[] => [{ tools: [{ name: "mark_request_done", input: { request: requestRef(r.id) } }] }, text];
const answered = (r: ConsoleMessage, answer: string): FakeStep => ({ tools: [{ name: "record_team_answer", input: { question: requestRef(r.id), outcome: "answered", answer } }] });

/** They text; the real coach (scripted model) replies through the pipeline. */
async function texts(content: string, minutesLater = 1): Promise<void> {
  now = new Date(now.getTime() + minutesLater * 60_000);
  expect((await postWebhook(t, inboundEvent({ content }))).statusCode).toBe(200);
  await t.queue.idle();
  // The webhook stamps texts with the real clock; the scheduler reads "they just texted" from them on this test's clock.
  await t.db.update(messages).set({ sentAt: now }).where(and(eq(messages.contactNumber, ME), gt(messages.sentAt, now)));
}

/** One scheduler tick at `when`, with the real wake-up and coach. `morning`: the due text is the kickoff. */
async function tick(when: Date, morning = false): Promise<void> {
  now = when;
  const d = createDispatcher({
    db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => when,
    wakeUp: createWakeUpFn({ db: t.db, log: silent, replier: createCoach({ db: t.db, model, checker: new FakeClaudeModel("SAFE") }), ...(morning ? { momentOverride: "kickoff" as const } : {}) }),
  });
  await d.tickTester(tester, when);
}

async function kickoff(date: string): Promise<void> {
  const due = at(date, "09:30");
  const added = await addEntry(t.db, { testerId: tester.id, dueAt: due, tooLateAt: new Date(due.getTime() + 2 * 3_600_000), purpose: "Morning kickoff", why: "It's a step day", createdBy: "planner", reason: "Nightly run", now: new Date(due.getTime() - 6 * 3_600_000) });
  if (!("entry" in added)) throw new Error(`kickoff not added: ${JSON.stringify(added)}`);
}

const sendIt = (text: string): FakeStep => ({ tools: [{ name: "send_this_text", input: { text } }] });

describe("a founder question asked naturally (#392)", () => {
  it("is one record, shown to ZOH once; the reply that carries it closes it, linked to that text", async () => {
    const r = await approve();
    expect(await founderEntries()).toEqual([]);

    model.script(...mark(r, "Big one, Alex. How did the recording itself go?"));
    await texts("Back from the meeting");

    expect(sends()).toEqual(["Big one, Alex. How did the recording itself go?"]);
    const first = shown(0);
    expect(first).toContain(`question [${requestRef(r.id)}], not done yet`);
    expect(first).not.toContain("the app records it");
    const [reply] = await outbound();
    expect(await row(r.id)).toMatchObject({ requestStatus: "done", messageId: reply!.id });

    // Asked once: later replies no longer list it as still to do.
    await texts("ok");
    expect(shown()).not.toContain("not done yet");
    expect(shown()).toContain(`question [${requestRef(r.id)}] you already asked`);
  });

  it("their answer is saved and raises one alert with their words; later texts raise no second one", async () => {
    const r = await approve();
    model.script(...mark(r, "How did the recording go?"));
    await texts("Back from the meeting");

    model.script(answered(r, "Pretty straightforward on his phone"), "Good to hear.");
    await texts("Pretty straightforward on my phone honestly");
    expect(await row(r.id)).toMatchObject({ requestStatus: "done", answerStatus: "answered", answer: "Pretty straightforward on his phone" });
    expect((await alerts()).map((a) => a.body)).toEqual([expect.stringContaining("Pretty straightforward on his phone")]);

    model.script(answered(r, "Straightforward"), "Yep.");
    await texts("it was fine");
    expect(await alerts()).toHaveLength(1);
    expect(sends()).toHaveLength(3);
  });

  it("alert switched off: the answer is saved, with no alert", async () => {
    const r = await approve({ alert_on_answer: false });
    model.script(...mark(r, "How did the recording go?"));
    await texts("Back from the meeting");
    model.script(answered(r, "Straightforward"), "Good.");
    await texts("Straightforward");
    expect(await row(r.id)).toMatchObject({ answerStatus: "answered", answer: "Straightforward" });
    expect(await alerts()).toEqual([]);
  });

  it("asked without marking it: the answer is still accepted, closes the question and raises the alert", async () => {
    const r = await approve();
    model.script("How did the recording itself go?");
    await texts("Back from the meeting");
    expect((await row(r.id)).requestStatus).toBe("pending");

    model.script(answered(r, "Awkward at first, then fine"), "Awkward at first is normal.");
    await texts("Awkward at first but I kept going");
    expect(await row(r.id)).toMatchObject({ requestStatus: "done", answerStatus: "answered", answer: "Awkward at first, then fine" });
    expect(await alerts()).toHaveLength(1);
    // The sheet after the answer was recorded no longer lists it as still to ask.
    expect(shown().split("STATE (").at(-1)).not.toContain("not done yet");
  });

  it("an own-text request a reply carries first: its scheduled text is closed with it and never goes", async () => {
    const r = await approve({ when: "own_text" });
    const [entry] = await founderEntries();
    expect(entry!.createdByRef).toBe(`request:${r.id}`);

    model.script(...mark(r, "How did the recording go?"));
    await texts("Back from the meeting");
    expect(shown(0)).not.toContain("the app records it");
    expect((await row(r.id)).requestStatus).toBe("done");
    expect((await founderEntries())[0]).toMatchObject({ status: "sent", outcome: "carried in reply" });

    model.script(sendIt("How did the recording go?"));
    await tick(new Date(now.getTime() + 30 * 60_000));
    expect(sends()).toHaveLength(1);
  });

  it("an own-text question asked without marking it, then answered: its scheduled text is closed and never asks again", async () => {
    const r = await approve({ when: "own_text" });
    model.script("How did the recording itself go?");
    await texts("Back from the meeting");
    model.script(answered(r, "Awkward at first"), "Awkward at first is normal.");
    await texts("Awkward at first");
    expect(await row(r.id)).toMatchObject({ requestStatus: "done", answerStatus: "answered" });
    expect((await founderEntries())[0]).toMatchObject({ status: "sent", outcome: "carried in reply" });

    model.script(sendIt("How did the recording go?"));
    await tick(new Date(now.getTime() + 30 * 60_000));
    expect(sends()).toEqual(["How did the recording itself go?", "Awkward at first is normal."]);
    expect(await alerts()).toHaveLength(1);
  });

  it("an own-text request a reply doesn't carry keeps its scheduled text, which goes out and closes it", async () => {
    const r = await approve({ when: "own_text" });
    model.script("Nice work today.");
    await texts("Back from the meeting");
    expect((await row(r.id)).requestStatus).toBe("pending");
    expect((await founderEntries())[0]!.status).toBe("pending");

    model.script(sendIt("One thing I'm curious about: how did the recording go?"));
    await tick(new Date(now.getTime() + 30 * 60_000));
    expect(sends()).toEqual(["Nice work today.", "One thing I'm curious about: how did the recording go?"]);
    expect((await row(r.id)).requestStatus).toBe("done");
  });
});

describe("requests and the morning text (#392, #355)", () => {
  for (const when of ["naturally", "morning"] as const) {
    it(`a "${when}" request approved mid-day never goes as its own text; the next morning text carries and closes it`, async () => {
      const r = await approve({ when });
      for (const hhmm of ["12:01", "12:30", "18:00"]) await tick(at(TUE, hhmm));
      expect(sends()).toEqual([]);
      expect(model.requests).toHaveLength(0);

      await kickoff(WED);
      model.script({ tools: [{ name: "mark_request_done", input: { request: requestRef(r.id) } }, { name: "send_this_text", input: { text: "Morning Alex! Pages at 7. Also: how did the recording go?" } }] });
      await tick(at(WED, "09:31"), true);

      expect(sends()).toEqual(["Morning Alex! Pages at 7. Also: how did the recording go?"]);
      expect(shown(0)).toContain(`question [${requestRef(r.id)}], not done yet`);
      expect(model.requests).toHaveLength(1);
      const [text] = await outbound();
      expect(await row(r.id)).toMatchObject({ requestStatus: "done", messageId: text!.id });
      const lines = await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "coach")));
      expect(lines.map((l) => l.body).join("\n")).toMatch(/Done \(with the morning text, .+\): Ask whether recording/);
    });
  }

  it("a morning ZOH stays quiet: the request waits, and the next morning text carries it", async () => {
    const r = await approve({ when: "morning" });
    await kickoff(WED);
    model.script({ tools: [{ name: "mark_request_done", input: { request: requestRef(r.id) } }, { name: "skip_this_text", input: { reason: "He asked for a quiet morning" } }] });
    await tick(at(WED, "09:31"), true);
    expect(sends()).toEqual([]);
    expect((await row(r.id)).requestStatus).toBe("pending");

    await kickoff(THU);
    model.script({ tools: [{ name: "mark_request_done", input: { request: requestRef(r.id) } }, { name: "send_this_text", input: { text: "Morning! How did the recording go?" } }] });
    await tick(at(THU, "09:31"), true);
    expect(sends()).toEqual(["Morning! How did the recording go?"]);
    expect((await row(r.id)).requestStatus).toBe("done");
  });
});
