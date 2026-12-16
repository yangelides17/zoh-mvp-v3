/**
 * #394: cancelling or replacing what the founders queued holds. Cancel (the card's button or the chat) takes the
 * scheduled text with it, a replacement cancels its original in the same Do it, and an identical item is noticed.
 * Everything is made the way the console makes it: the console coach drafts, a founder clicks Do it.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createConsoleCoach } from "../src/console/chat.js";
import { sideSection } from "../src/console/data.js";
import { requestRef } from "../src/console/requests.js";
import { suggestionRef } from "../src/coach/next-steps.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { consoleMessages, messages, plans, scheduleEntries, suggestions, testers, type ConsoleMessage, type Tester } from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher, type Dispatcher } from "../src/schedule/dispatcher.js";
import { zonedTime } from "../src/time.js";
import { createDayKeeper } from "../src/tracker/day-keeper.js";
import { DEV, echoWakeUp, FakeClaudeModel, LINE, ME, makeApp, type TestApp, seedCommittedDays } from "./helpers.js";

const TZ = "America/New_York";
const SECRET = "console-test-secret";
/** A Tuesday; quiet hours 10 pm to 9 am. */
const TUE = "2026-11-03";
const WED = "2026-11-04";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

let t: TestApp;
let model: FakeClaudeModel;
let now: Date;
let scheduler: Dispatcher;
let tester: Tester;

beforeEach(async () => {
  now = at(TUE, "12:00");
  model = new FakeClaudeModel("Got it.");
  let coach: ReturnType<typeof createConsoleCoach> | undefined;
  t = await makeApp({
    console: { password: "open sesame", sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    now: () => now,
    consoleCoach: { answer: (id, when) => coach!.answer(id, when) },
  });
  coach = createConsoleCoach({ db: t.db, model, voice: "VOICE PAGE TEXT", checker: new FakeClaudeModel("SAFE") });
  scheduler = createDispatcher({ db: t.db, log: silent, sendblue: t.sendblue, wakeUp: echoWakeUp, allowedNumbers: [ME, DEV], lineNumber: LINE, dayKeeper: createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME, DEV] }) });
  [tester] = (await t.db
    .insert(testers)
    .values({ phone: ME, name: "Sam", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-01", "10:00"), contextStartedAt: at("2026-11-01", "10:00") })
    .returning()) as [Tester];
  await t.db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1, step: "10 pages of Dune", stepTime: "19:00",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], proof: "photo", reason: "Ten pages a night builds the habit.", minutes: 20,
    startDate: "2026-11-02", lockedAt: at("2026-11-01", "12:00"),
  });
  // #445: what they've agreed to, with a step each day as the planning pass designs them.
  await seedCommittedDays(t.db, tester, at("2026-11-01", "11:00"), "2026-11-02", 10, "19:00");
  await t.db.insert(messages).values([
    { direction: "inbound", contactNumber: ME, content: "10 down, page 40", createdAt: at("2026-11-02", "19:30"), sentAt: at("2026-11-02", "19:30") },
    { direction: "outbound", contactNumber: ME, content: "Love it Sam", createdAt: at("2026-11-02", "19:31"), sentAt: at("2026-11-02", "19:31") },
  ]);
});
afterEach(async () => {
  await scheduler.stop();
  await t.close();
});

const cookie = (name = "Yanni") => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, name), SECRET))}`;
const post = (url: string, form: Record<string, string> = {}) =>
  t.app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() }, payload: new URLSearchParams(form).toString() });
const thread = () => t.db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id)).orderBy(asc(consoleMessages.createdAt));
const drafts = async () => (await thread()).filter((r) => r.kind === "draft");
const requests = async () => (await thread()).filter((r) => r.kind === "request");
const pendingRequests = async () => (await requests()).filter((r) => r.requestStatus === "pending");
const nextSteps = () => t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)).orderBy(asc(suggestions.createdAt));
const openNextSteps = async () => (await nextSteps()).filter((s) => s.decision === "approved" && s.outcome === null);
const entries = () => t.db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.createdBy, "founder"))).orderBy(asc(scheduleEntries.createdAt));
const sends = () => t.sendblue.sends.map((s) => s.content);
const waiting = () => sideSection(t.db, tester.id).then((s) => s.waiting);
const sheet = async (when: Date) => buildStateBlock(await loadCoachState(t.db, tester, { now: when, isFirstText: false }), { full: true });

/** A founder asks; the console coach answers with one tool call, which leaves a draft card (or an error it relays). */
async function ask(tool: string, input: Record<string, unknown>): Promise<ConsoleMessage | undefined> {
  const before = (await drafts()).length;
  model.script({ tools: [{ name: tool, input }] }, "Here's the draft.");
  now = new Date(now.getTime() + 60_000);
  expect((await post(`/console/testers/${tester.id}/chat`, { text: "please" })).statusCode).toBeLessThan(400);
  await t.queue.idle();
  const all = await drafts();
  return all.length > before ? all.at(-1) : undefined;
}

/** A founder clicks Do it on a draft card. */
async function doIt(draft: ConsoleMessage) {
  now = new Date(now.getTime() + 60_000);
  return post(`/console/testers/${tester.id}/drafts/${draft.id}/confirm`);
}

/** Drafted and done: what the founders queued, as the console queues it. */
async function queue(tool: string, input: Record<string, unknown>): Promise<void> {
  const draft = await ask(tool, input);
  expect(draft, `no draft for ${tool}`).toBeDefined();
  expect((await doIt(draft!)).statusCode).toBe(303);
}

const cancelRequestButton = (id: string) => post(`/console/testers/${tester.id}/requests/${id}/cancel`);
const cancelNextStepButton = (id: string) => post(`/console/testers/${tester.id}/suggestions/${id}/cancel`);

const AT_THREE = { when: "own_text", at: `${TUE} 15:00` } as const;

describe("a founder text set for a time waits for it (#394)", () => {
  it("in ZOH's words: nothing before its time, one text after", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    await scheduler.tick(at(TUE, "12:10"));
    await scheduler.tick(at(TUE, "14:59"));
    expect(sends()).toEqual([]);
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toHaveLength(1);
    expect((await requests())[0]!.requestStatus).toBe("done");
  });

  it("word for word: nothing before its time, the exact text after", async () => {
    await queue("send_text", { words: "Proud of you, Sam.", at: `${TUE} 15:00` });
    await scheduler.tick(at(TUE, "12:10"));
    await scheduler.tick(at(TUE, "14:59"));
    expect(sends()).toEqual([]);
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toEqual(["Proud of you, Sam."]);
    expect((await requests())[0]!.requestStatus).toBe("sent");
  });
});

describe("cancel takes the scheduled text with it (#394)", () => {
  it("a timed request cancelled by its card's button: off the pending list, kept as cancelled, and nothing goes out", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    const [request] = await requests();
    expect((await cancelRequestButton(request!.id)).statusCode).toBe(303);

    expect((await requests())[0]).toMatchObject({ id: request!.id, requestStatus: "cancelled" });
    expect((await entries()).map((e) => e.status)).toEqual(["cancelled"]);
    expect((await waiting()).requests).toEqual([]);
    expect((await thread()).map((l) => l.body).join("\n")).toMatch(/Yanni cancelled: Ask how the recording went/);
    await scheduler.tick(at(TUE, "15:01"));
    await scheduler.tick(at(TUE, "16:00"));
    expect(sends()).toEqual([]);
  });

  it("a timed request cancelled in the chat: the same", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    const [request] = await requests();
    await queue("cancel", { id: requestRef(request!.id) });

    expect((await requests())[0]!.requestStatus).toBe("cancelled");
    expect((await entries()).map((e) => e.status)).toEqual(["cancelled"]);
    expect((await waiting()).requests).toEqual([]);
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toEqual([]);
  });

  it("a word-for-word text held overnight and cancelled never goes in the morning", async () => {
    now = at(TUE, "23:00");
    await queue("send_text", { words: "Big day tomorrow." });
    await scheduler.tick(at(TUE, "23:10"));
    expect(sends()).toEqual([]);
    const [request] = await requests();
    expect((await cancelRequestButton(request!.id)).statusCode).toBe(303);

    await scheduler.tick(at(WED, "09:30"));
    await scheduler.tick(at(WED, "12:00"));
    expect(sends()).toEqual([]);
    expect((await entries()).map((e) => e.status)).toEqual(["cancelled"]);
  });

  for (const how of ["button", "chat"] as const) {
    it(`an approved plan change ZOH hasn't raised, cancelled by ${how}: gone from the pending list and ZOH's sheet, no text of its own`, async () => {
      await queue("propose_plan_change", { days: ["mon", "wed", "fri"], when: "now" });
      const [step] = await nextSteps();
      expect((await waiting()).suggestions.map((s) => s.id)).toEqual([step!.id]);
      expect(await sheet(now)).toContain("mon, wed, fri");

      if (how === "button") expect((await cancelNextStepButton(step!.id)).statusCode).toBe(303);
      else await queue("cancel", { id: suggestionRef(step!.id) });

      expect((await nextSteps())[0]).toMatchObject({ decision: "withdrawn", decidedBy: "Yanni" });
      expect((await entries()).map((e) => e.status)).toEqual(["cancelled"]);
      expect((await waiting()).suggestions).toEqual([]);
      expect(await sheet(new Date(now.getTime() + 60_000))).not.toContain("mon, wed, fri");
      await scheduler.tick(new Date(now.getTime() + 5 * 60_000));
      await scheduler.tick(at(TUE, "16:00"));
      expect(sends()).toEqual([]);
    });
  }

  it("a next step cancelled the same way: withdrawn, nothing goes out", async () => {
    await queue("suggest_next_step", { goal: "reading", kind: "deepen", proposal: "15 pages a night", when: "now" });
    const [step] = await nextSteps();
    expect((await cancelNextStepButton(step!.id)).statusCode).toBe(303);
    expect((await nextSteps())[0]!.decision).toBe("withdrawn");
    await scheduler.tick(new Date(now.getTime() + 5 * 60_000));
    expect(sends()).toEqual([]);
  });

  it("two requests that look the same: cancelling one leaves the other, and its text, waiting", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    const [first, second] = await requests();
    expect((await cancelRequestButton(first!.id)).statusCode).toBe(303);

    expect((await pendingRequests()).map((r) => r.id)).toEqual([second!.id]);
    const left = (await entries()).filter((e) => e.status === "pending");
    expect(left.map((e) => e.createdByRef)).toEqual([`request:${second!.id}`]);
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toHaveLength(1);
  });

  it("two word-for-word texts with the same words: cancelling one still sends the other, once", async () => {
    await queue("send_text", { words: "Proud of you, Sam.", at: `${TUE} 15:00` });
    await queue("send_text", { words: "Proud of you, Sam.", at: `${TUE} 15:00` });
    const [first] = await requests();
    expect((await cancelRequestButton(first!.id)).statusCode).toBe(303);
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toEqual(["Proud of you, Sam."]);
  });

  it("what already went out can't be cancelled, and stays as it was", async () => {
    await queue("plan_request", { what: "Ask how the recording went", when: "own_text" });
    await scheduler.tick(new Date(now.getTime() + 5 * 60_000));
    expect(sends()).toHaveLength(1);
    const [request] = await requests();
    expect((await cancelRequestButton(request!.id)).statusCode).toBe(409);
    expect((await requests())[0]).toMatchObject({ requestStatus: "done" });
    expect((await entries())[0]!.status).toBe("sent");
  });

  it("a text that's going out right now can't be cancelled: the request stays pending for it", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    await t.db.update(scheduleEntries).set({ status: "claimed" }).where(eq(scheduleEntries.testerId, tester.id));
    const [request] = await requests();
    expect((await cancelRequestButton(request!.id)).statusCode).toBe(409);
    expect((await requests())[0]!.requestStatus).toBe("pending");
  });

  it("a next step ZOH already raised has no cancel: the button's route refuses and nothing changes", async () => {
    await queue("propose_plan_change", { days: ["mon", "wed", "fri"] });
    const [step] = await nextSteps();
    await t.db.update(suggestions).set({ outcome: "delivered", deliveredAt: now }).where(eq(suggestions.id, step!.id));
    expect((await cancelNextStepButton(step!.id)).statusCode).toBe(409);
    expect((await nextSteps())[0]).toMatchObject({ decision: "approved", outcome: "delivered" });
    const page = await t.app.inject({ method: "GET", url: `/console/testers/${tester.id}`, headers: { cookie: cookie() } });
    expect(page.body).not.toContain(`/suggestions/${step!.id}/cancel`);
  });

  it("the card of a next step still waiting shows Cancel", async () => {
    await queue("propose_plan_change", { days: ["mon", "wed", "fri"] });
    const [step] = await nextSteps();
    const page = await t.app.inject({ method: "GET", url: `/console/testers/${tester.id}`, headers: { cookie: cookie() } });
    expect(page.body).toContain(`/suggestions/${step!.id}/cancel`);
  });
});

describe("replacing something still waiting (#394)", () => {
  it("an approved plan change: one Do it cancels the original and files the new one; a second Do it adds nothing", async () => {
    await queue("propose_plan_change", { days: ["mon", "wed", "fri"], when: "now" });
    const [old] = await nextSteps();

    const draft = await ask("propose_plan_change", { days: ["tue", "thu", "sat"], when: "now", replaces: suggestionRef(old!.id) });
    expect(draft!.body).toMatch(/^Replace \[/);
    // Nothing has changed until Do it.
    expect((await openNextSteps()).map((s) => s.id)).toEqual([old!.id]);
    expect((await doIt(draft!)).statusCode).toBe(303);

    const open = await openNextSteps();
    expect(open).toHaveLength(1);
    expect(open[0]!.planChanges).toEqual({ days: ["tue", "thu", "sat"] });
    expect((await nextSteps())[0]).toMatchObject({ id: old!.id, decision: "withdrawn" });
    expect((await entries()).map((e) => e.status)).toEqual(["cancelled", "pending"]);

    expect((await doIt(draft!)).statusCode).toBe(409);
    expect(await openNextSteps()).toHaveLength(1);
    await scheduler.tick(new Date(now.getTime() + 5 * 60_000));
    expect(sends()).toHaveLength(1);
  });

  it("an open request: the original is cancelled with its text and exactly one remains", async () => {
    await queue("plan_request", { what: "Ask how the recording went", ...AT_THREE });
    const [old] = await requests();
    const draft = await ask("plan_request", { what: "Ask what he'd record next", ...AT_THREE, replaces: requestRef(old!.id) });
    expect(draft!.body).toMatch(/^Replace \[/);
    expect((await doIt(draft!)).statusCode).toBe(303);

    expect((await pendingRequests()).map((r) => r.body)).toEqual(["Ask what he'd record next"]);
    expect((await requests())[0]).toMatchObject({ id: old!.id, requestStatus: "cancelled" });
    await scheduler.tick(at(TUE, "15:01"));
    expect(sends()).toHaveLength(1);
  });

  it("the original went out before Do it: nothing is filed and the card says why", async () => {
    await queue("plan_request", { what: "Ask how the recording went", when: "own_text" });
    const [old] = await requests();
    const draft = await ask("plan_request", { what: "Ask what he'd record next", replaces: requestRef(old!.id) });
    await scheduler.tick(new Date(now.getTime() + 5 * 60_000));
    expect(sends()).toHaveLength(1);

    expect((await doIt(draft!)).statusCode).toBe(409);
    expect(await requests()).toHaveLength(1);
    expect((await drafts()).at(-1)).toMatchObject({ draftStatus: "failed" });
    expect((await drafts()).at(-1)!.draftResult).toMatch(/went out|going out/);
  });
});

describe("identical items (#394)", () => {
  it("an identical plan change while one waits is refused when drafted", async () => {
    await queue("propose_plan_change", { days: ["mon", "wed", "fri"] });
    expect(await ask("propose_plan_change", { days: ["mon", "wed", "fri"] })).toBeUndefined();
    expect(await openNextSteps()).toHaveLength(1);
  });

  it("two identical drafts made before either was done: the second Do it is refused", async () => {
    const one = await ask("propose_plan_change", { days: ["mon", "wed", "fri"] });
    const two = await ask("propose_plan_change", { days: ["mon", "wed", "fri"] });
    expect((await doIt(one!)).statusCode).toBe(303);
    expect((await doIt(two!)).statusCode).toBe(409);
    expect(await openNextSteps()).toHaveLength(1);
    expect((await drafts()).at(-1)!.draftResult).toMatch(/already waiting/);
  });

  it("an identical plan change is refused even once ZOH has raised the first", async () => {
    await queue("propose_plan_change", { days: ["mon", "wed", "fri"] });
    await t.db.update(suggestions).set({ outcome: "delivered", deliveredAt: now }).where(eq(suggestions.testerId, tester.id));
    expect(await ask("propose_plan_change", { days: ["mon", "wed", "fri"] })).toBeUndefined();
    expect(await nextSteps()).toHaveLength(1);
  });

  it("an identical next step is refused; a different one is filed", async () => {
    await queue("suggest_next_step", { goal: "reading", kind: "deepen", proposal: "15 pages a night" });
    expect(await ask("suggest_next_step", { goal: "reading", kind: "deepen", proposal: " 15 pages a night " })).toBeUndefined();
    await queue("suggest_next_step", { goal: "reading", kind: "deepen", proposal: "20 pages a night" });
    expect(await openNextSteps()).toHaveLength(2);
  });

  it("an identical free-text request is drafted with a note, and files a second if confirmed", async () => {
    await queue("plan_request", { what: "Ask how the recording went" });
    const [first] = await requests();
    const draft = await ask("plan_request", { what: "Ask how the recording went" });
    expect(draft!.body).toContain(`same as [${requestRef(first!.id)}], still waiting`);
    expect((await doIt(draft!)).statusCode).toBe(303);
    expect(await pendingRequests()).toHaveLength(2);
  });
});
