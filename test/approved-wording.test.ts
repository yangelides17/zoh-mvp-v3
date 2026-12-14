/**
 * #434: approved wording. The founders approve the actual words of a text of its own; those words go out untouched,
 * with no model, unless the card is unlocked and the tester has texted since. Only then ZOH reads the approved text,
 * the founders' reasoning and what's new, and sends it as approved, changes the part that no longer fits, or skips it.
 * Everything is filed the way the console files it (a capability's Do it), so the records are the real ones.
 */
import { and, asc, eq, gt } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { suggestionRef } from "../src/coach/next-steps.js";
import { CAPABILITIES } from "../src/console/chat.js";
import { ANSWER_ALERT, requestRef } from "../src/console/requests.js";
import { consoleMessages, messages, plans, scheduleEntries, suggestions, testers, type Tester } from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type FakeStep, type TestApp } from "./helpers.js";

const TZ = "America/New_York";
const TUE = "2026-11-03";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

const PROPOSAL = "Move the ten pages to right after dinner, on the kitchen stool, before the couch gets a say";
const REASONING = "She told us evenings fall apart once she sits down, and the after-dinner window is the one part of her day that never moves";
const APPROVED = "You said evenings fall apart once the couch wins. What if the ten pages happen the moment dinner's done, on the kitchen stool, before you sit down? Same pages, just earlier. Want to try that tonight?";
const ADJUSTED = "You said evenings fall apart once the couch wins. What if the ten pages happen the moment dinner's done, on the kitchen stool, before you sit down? Same pages, just earlier. Want to try that tomorrow, since tonight's out?";
const SIX = `${TUE} 18:00`;

let t: TestApp;
let model: FakeClaudeModel;
let now: Date;
let tester: Tester;

beforeEach(async () => {
  now = at(TUE, "12:00");
  model = new FakeClaudeModel("Got it.");
  t = await makeApp({ now: () => now, replier: createCoach({ db: (await makeDb()).db, model }) });
  [tester] = (await t.db
    .insert(testers)
    .values({ phone: ME, name: "Mara", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-01", "10:00"), contextStartedAt: at("2026-11-01", "10:00") })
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

const ctx = () => ({ db: t.db, tester, founder: "Yanni", now, open: [], budget: { lookups: 0, searches: 0 } });
/** The founders' Do it on a card. */
const doIt = async (action: string, input: Record<string, unknown>) => (await CAPABILITIES[action]!.prepare(ctx(), input)).apply();
const nextStep = (extra: Record<string, unknown> = {}) => doIt("suggest_next_step", { goal: "reading", kind: "deepen", proposal: PROPOSAL, reasoning: REASONING, text: APPROVED, when: "now", ...extra });

const theSuggestion = async () => (await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)))[0]!;
const theRequest = async () => (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "request"))))[0]!;
const founderEntries = () => t.db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.createdBy, "founder"))).orderBy(asc(scheduleEntries.createdAt));
const threadLines = async () => (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "coach"))).orderBy(asc(consoleMessages.createdAt))).map((m) => m.body);
const sends = () => t.sendblue.sends.map((s) => s.content);
const shown = (call: number) => JSON.stringify(model.requests.at(call)!.messages);

const sendIt = (text: string, changed_because?: string): FakeStep => ({ tools: [{ name: "send_this_text", input: { text, ...(changed_because ? { changed_because } : {}) } }] });

/** They text; the real coach (scripted model) replies through the pipeline. */
async function texts(content: string, when: Date): Promise<void> {
  now = when;
  expect((await postWebhook(t, inboundEvent({ content }))).statusCode).toBe(200);
  await t.queue.idle();
  await t.db.update(messages).set({ sentAt: now }).where(and(eq(messages.contactNumber, ME), gt(messages.sentAt, now)));
}

/** One scheduler tick at `when`, with the real wake-up and coach. */
async function tick(when: Date): Promise<void> {
  now = when;
  const d = createDispatcher({
    db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => when,
    wakeUp: createWakeUpFn({ db: t.db, log: silent, replier: createCoach({ db: t.db, model }) }),
  });
  await d.tickTester(tester, when);
}

describe("approved wording goes out exactly as approved (#434)", () => {
  it("sent now: the words on the card are the text, no model writes it, and the next step reads as raised", async () => {
    await nextStep();
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual([APPROVED]);
    expect(model.requests).toHaveLength(0);
    expect(await theSuggestion()).toMatchObject({ outcome: "delivered" });
  });

  it("set for later with nothing new from them: exact words, no model", async () => {
    await nextStep({ at: SIX });
    await tick(at(TUE, "17:00"));
    expect(sends()).toEqual([]);
    await tick(at(TUE, "18:01"));
    expect(sends()).toEqual([APPROVED]);
    expect(model.requests).toHaveLength(0);
  });

  it("only a text of its own can carry approved wording", async () => {
    await expect(nextStep({ when: "morning" })).rejects.toThrow(/its own text/);
    await expect(nextStep({ when: "naturally" })).rejects.toThrow(/its own text/);
    await expect(doIt("plan_request", { what: "Ask how the stool is working out", text: "How's the stool working out?", when: "naturally" })).rejects.toThrow(/its own text/);
    await expect(doIt("plan_request", { what: "Ask how the stool is working out", text: "How's the stool working out?", when: "morning" })).rejects.toThrow(/its own text/);
    expect(await founderEntries()).toEqual([]);
  });

  it("approved words go with their reasoning", async () => {
    await expect(nextStep({ reasoning: undefined })).rejects.toThrow(/reasoning/);
    expect(await founderEntries()).toEqual([]);
  });

  it("a reply before it goes never raises the next step in its own words", async () => {
    await nextStep({ at: SIX });
    model.script("Nice. Enjoy the afternoon.");
    await texts("Good day so far", at(TUE, "14:00"));
    expect(shown(0)).not.toContain("not raised yet");
  });
});

describe("a future text they've texted since (#434)", () => {
  it("unlocked: ZOH gets the approved text, the reasoning, the proposal and what's new; what went and why is recorded", async () => {
    await nextStep({ at: SIX });
    model.script("Have a good dinner with your sister.");
    await texts("Heads up, my sister's taking me out to dinner tonight", at(TUE, "16:00"));
    const calls = model.requests.length;

    model.script(sendIt(ADJUSTED, "She's out to dinner tonight, so tonight no longer works"));
    await tick(at(TUE, "18:01"));
    expect(shown(calls)).toContain(APPROVED);
    expect(shown(calls)).toContain("the one part of her day that never moves");
    expect(shown(calls)).toContain("on the kitchen stool, before the couch gets a say");
    expect(shown(calls)).toContain("my sister's taking me out to dinner tonight");
    // It can only send or skip: no moving it to another time, no saving a step.
    expect((model.requests[calls]!.tools ?? []).map((tool) => tool.name).sort()).toEqual(["send_this_text", "skip_this_text"]);

    expect(sends().at(-1)).toBe(ADJUSTED);
    const [entry] = await founderEntries();
    expect(entry).toMatchObject({ status: "sent" });
    expect(entry!.outcome).toContain("adjusted");
    expect(entry!.outcome).toContain("She's out to dinner tonight");
    expect(await theSuggestion()).toMatchObject({ outcome: "delivered" });
  });

  it("unlocked, and it still holds: sent as approved, recorded as such", async () => {
    await nextStep({ at: SIX });
    model.script("Good.");
    await texts("Dinner's at 6 as usual", at(TUE, "16:00"));
    model.script(sendIt(APPROVED));
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(APPROVED);
    expect((await founderEntries())[0]!.outcome ?? "").not.toContain("adjusted");
  });

  it("locked: exact words, and ZOH is never asked", async () => {
    await nextStep({ at: SIX, exactly: true });
    model.script("Have a good dinner with your sister.");
    await texts("Heads up, my sister's taking me out to dinner tonight", at(TUE, "16:00"));
    const calls = model.requests.length;
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(APPROVED);
    expect(model.requests).toHaveLength(calls);
  });

  it("the founders' own dictated text is locked unless they unlock it", async () => {
    await doIt("send_text", { words: "Issue 00 is out, three pages on what's new.", at: SIX });
    model.script("Ha, noted.");
    await texts("Busy one today", at(TUE, "16:00"));
    const calls = model.requests.length;
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe("Issue 00 is out, three pages on what's new.");
    expect(model.requests).toHaveLength(calls);
  });

  it("the review fails or ends with no decision: the approved words go out as they are", async () => {
    await nextStep({ at: SIX });
    model.script("Have a good dinner.");
    await texts("Out to dinner tonight", at(TUE, "16:00"));
    model.script(new Error("Claude is down"));
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(APPROVED);
    expect(await theSuggestion()).toMatchObject({ outcome: "delivered" });
    // The founders can see it went without the review it was due.
    expect((await founderEntries())[0]!.outcome).toMatch(/sent as approved: ZOH's review failed/);
  });

  it("ZOH skips it: nothing goes, the founders see why, and the next step stays open for ZOH to raise later", async () => {
    await nextStep({ at: SIX });
    model.script("Feel better soon.");
    await texts("I'm in the ER with my dad, everything is on hold this week", at(TUE, "16:00"));
    const before = sends().length;
    model.script({ tools: [{ name: "skip_this_text", input: { reason: "Her dad is in the ER; a new routine isn't for today" } }] });
    await tick(at(TUE, "18:01"));
    expect(sends()).toHaveLength(before);
    expect((await founderEntries())[0]).toMatchObject({ status: "skipped" });
    expect((await threadLines()).some((l) => l.includes("Skipped") && l.includes("ER"))).toBe(true);
    expect((await theSuggestion()).outcome).toBeNull();

    const calls = model.requests.length;
    model.script("Thinking of you both.");
    await texts("He's home now", at(TUE, "20:00"));
    expect(shown(calls)).toContain("not raised yet");
  });
});

describe("every type works both ways (#434)", () => {
  const types = [
    { name: "a text", action: "plan_request", input: { what: "Tell her the two-page rule counts on tired nights", why: REASONING } },
    { name: "a question", action: "plan_request", input: { what: "Ask whether the stool is working out", question: true, why: REASONING } },
    { name: "a next step", action: "suggest_next_step", input: { goal: "reading", kind: "deepen", proposal: PROPOSAL, reasoning: REASONING } },
    { name: "a plan change", action: "propose_plan_change", input: { time: "18:15", why: REASONING } },
  ];
  const own = (action: string) => (action === "plan_request" ? { when: "own_text" } : { when: "now" });

  it.each(types)("$name with approved wording: those words, no model", async ({ action, input }) => {
    await doIt(action, { ...input, ...own(action), text: APPROVED });
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual([APPROVED]);
    expect(model.requests).toHaveLength(0);
  });

  it.each(types)("$name that ZOH writes: ZOH gets the whole brief and its words go", async ({ action, input }) => {
    // The card's switch: the approved words stay on the draft, and ZOH writes it instead.
    await doIt(action, { ...input, ...own(action), text: APPROVED, zoh_writes: true });
    model.script(sendIt("Something in ZOH's own words."));
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual(["Something in ZOH's own words."]);
    expect(shown(0)).toContain("the one part of her day that never moves");
    expect(shown(0)).not.toContain(APPROVED);
  });

  it("a question with approved wording is listened for: their answer comes back as an alert", async () => {
    await doIt("plan_request", { what: "Ask whether the stool is working out", question: true, when: "own_text", why: REASONING, text: "Is the kitchen stool working out, or is it awkward?" });
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual(["Is the kitchen stool working out, or is it awkward?"]);
    const r = await theRequest();
    expect(r).toMatchObject({ requestStatus: "done", question: true });

    model.script({ tools: [{ name: "record_team_answer", input: { question: requestRef(r.id), outcome: "answered", answer: "Awkward, the stool is too high" } }] }, "Fair. Counter instead?");
    await texts("Honestly awkward, it's too high", new Date(now.getTime() + 30 * 60_000));
    expect(await theRequest()).toMatchObject({ answerStatus: "answered" });
    const alerts = (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")))).filter((a) => a.topic === ANSWER_ALERT);
    expect(alerts).toHaveLength(1);
  });

  it("a plan change with approved wording: raised when it's out, and their yes changes the plan", async () => {
    await doIt("propose_plan_change", { time: "18:15", why: REASONING, when: "now", text: "Want to move the pages to 6:15, right after dinner?" });
    await tick(new Date(now.getTime() + 60_000));
    const s = await theSuggestion();
    expect(s).toMatchObject({ outcome: "delivered" });
    model.script({ tools: [{ name: "change_plan", input: { suggestion: suggestionRef(s.id) } }] }, "Done: 6:15 from tonight.");
    await texts("yes let's do that", new Date(now.getTime() + 30 * 60_000));
    expect(await theSuggestion()).toMatchObject({ outcome: "agreed" });
  });
});
