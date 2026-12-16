/**
 * #434: the card. The founders read the actual words on it, edit them in place, and the main button says what
 * happens. A card waiting for its time stays editable until it goes, and afterwards shows what went and why.
 * Everything goes through the console's routes and the real scheduler, the way a founder's click does.
 */
import { and, asc, eq, gt } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createConsoleCoach } from "../src/console/chat.js";
import { consoleMessages, messages, plans, scheduleEntries, suggestions, testers, type ConsoleMessage, type Tester } from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type TestApp } from "./helpers.js";

const TZ = "America/New_York";
const PASSWORD = "open sesame";
const SECRET = "console-test-secret";
const TUE = "2026-11-03";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

const PROPOSAL = "Move the ten pages to right after dinner, on the kitchen stool";
const REASONING = "Evenings fall apart once she sits down, and after dinner is the one window that never moves";
const APPROVED = "You said evenings fall apart once the couch wins. What if the ten pages happen the moment dinner's done, on the kitchen stool? Want to try that tonight?";
const EDITED = "You said the couch always wins. What if the ten pages happen right after dinner, on the kitchen stool? Want to try it tonight?";
const NEXT_STEP = { goal: "reading", kind: "deepen", proposal: PROPOSAL, reasoning: REASONING, text: APPROVED };

let t: TestApp;
/** The console's model (it drafts the cards). */
let model: FakeClaudeModel;
/** ZOH's model (replies, and its review of approved words). */
let zoh: FakeClaudeModel;
let now: Date;
let tester: Tester;

beforeEach(async () => {
  now = at(TUE, "12:00");
  model = new FakeClaudeModel("Got it.");
  zoh = new FakeClaudeModel("Got it.");
  let coach: ReturnType<typeof createConsoleCoach> | undefined;
  t = await makeApp({
    console: { password: PASSWORD, sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    now: () => now,
    consoleCoach: { answer: (id, when) => coach!.answer(id, when) },
    replier: createCoach({ db: (await makeDb()).db, model: zoh, checker: new FakeClaudeModel("SAFE") }),
  });
  coach = createConsoleCoach({ db: t.db, model, voice: "VOICE PAGE TEXT", checker: new FakeClaudeModel("SAFE") });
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



const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), SECRET))}`;
const post = (path: string, form: Record<string, string> = {}) =>
  t.app.inject({ method: "POST", url: `/console/testers/${tester.id}${path}`, headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() }, payload: new URLSearchParams(form).toString() });
const page = async () => (await t.app.inject({ method: "GET", url: `/console/testers/${tester.id}`, headers: { cookie: cookie() } })).body;
const lines = (kind: ConsoleMessage["kind"]) => t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, kind))).orderBy(asc(consoleMessages.createdAt));
const sends = () => t.sendblue.sends.map((s) => s.content);
const theSuggestion = async () => (await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)))[0]!;
const founderEntry = async () => (await t.db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.createdBy, "founder"))))[0]!;

/** The console drafts a card from what the founders said in the chat. */
async function draft(action: string, input: Record<string, unknown>): Promise<ConsoleMessage> {
  model.script({ tools: [{ name: action, input }] }, "Drafted.");
  now = new Date(now.getTime() + 60_000);
  expect((await post("/chat", { text: "let's do that" })).statusCode).toBe(303);
  await t.queue.idle();
  const d = (await lines("draft")).at(-1);
  expect(d, "the console drafted a card").toBeDefined();
  return d!;
}
/** The card's main button, with whatever is typed on the card at that moment. */
const press = (d: ConsoleMessage, form: Record<string, string> = {}) => post(`/drafts/${d.id}/confirm`, form);

async function tick(when: Date): Promise<void> {
  now = when;
  const d = createDispatcher({
    db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => when,
    wakeUp: createWakeUpFn({ db: t.db, log: silent, replier: createCoach({ db: t.db, model: zoh, checker: new FakeClaudeModel("SAFE") }) }),
  });
  await d.tickTester(tester, when);
}
async function texts(content: string, when: Date): Promise<void> {
  now = when;
  expect((await postWebhook(t, inboundEvent({ content }))).statusCode).toBe(200);
  await t.queue.idle();
  await t.db.update(messages).set({ sentAt: now }).where(and(eq(messages.contactNumber, ME), gt(messages.sentAt, now)));
}

describe("the draft card (#434)", () => {
  it("shows who it's to, the words as the body, the Why folded, and a main button that says what happens", async () => {
    await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    const html = await page();
    expect(html).toContain("Text to Mara");
    expect(html).toMatch(/<textarea[^>]*name="text"[^>]*>You said evenings fall apart once the couch wins\./);
    expect(html).toContain("Send at 6:00 PM");
    expect(html).toMatch(/<summary[^>]*>Why<\/summary>/);
    expect(html).toContain("after dinner is the one window that never moves");
    expect(html).toMatch(/<label[^>]*for="card-[^"]+"[^>]*>Edit<\/label>/);
    // What the old card had: the Do it button, the "nothing happens" pill, the draft code and the Change fold.
    expect(html).not.toContain(">Do it<");
    expect(html).not.toContain("nothing happens until you confirm");
    expect(html).not.toMatch(/draft \[[0-9a-f]{8}\]/);
    expect(html).not.toContain(">Change</summary>");
  });

  it("names the button for what happens: Send now for a text now, Approve for the morning text", async () => {
    await draft("suggest_next_step", { ...NEXT_STEP, when: "now" });
    expect(await page()).toContain(">Send now<");
    const { text: _words, ...brief } = NEXT_STEP;
    await draft("suggest_next_step", { ...brief, proposal: "Try the stool for the first two pages only", when: "morning" });
    const html = await page();
    expect(html).toContain(">Approve<");
    // ZOH writes it: the body is the brief it writes from.
    expect(html).toMatch(/<textarea[^>]*name="text"[^>]*>Try the stool for the first two pages only/);
  });

  it("words edited on the card, then the main button: the edit is what arrives", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, when: "now" });
    expect((await press(d, { text: EDITED, why: REASONING })).statusCode).toBe(303);
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual([EDITED]);
    expect(zoh.requests).toHaveLength(0);
  });

  it("switches between approved wording and ZOH writes it, and keeps the words for switching back", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, when: "now" });
    expect((await post(`/drafts/${d.id}/edit`, { zoh_writes: "true" })).statusCode).toBe(303);
    let html = await page();
    expect(html).toMatch(new RegExp(`<textarea[^>]*name="text"[^>]*>${PROPOSAL}`));
    expect((await lines("draft")).at(-1)!.draftInput).toMatchObject({ zoh_writes: true, text: APPROVED });

    expect((await post(`/drafts/${d.id}/edit`, { zoh_writes: "false" })).statusCode).toBe(303);
    html = await page();
    expect(html).toMatch(/<textarea[^>]*name="text"[^>]*>You said evenings fall apart/);
  });

  it("approved wording can't be switched on for the morning text", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, when: "morning", zoh_writes: true });
    const res = await post(`/drafts/${d.id}/edit`, { zoh_writes: "false" });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain("its own text");
    expect((await lines("draft")).at(-1)!.draftInput).toMatchObject({ zoh_writes: true });
  });

  it("the lock shows and flips on the card: off for words the console drafted, on for a dictated text", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    expect(await page()).toMatch(/name="exactly" value="true"/);
    expect((await post(`/drafts/${d.id}/edit`, { exactly: "true" })).statusCode).toBe(303);
    expect(await page()).toMatch(/name="exactly" value="false"/);
    await press(d);
    expect(await founderEntry()).toMatchObject({ adjustable: false, exactText: APPROVED });

    // A dictated text is locked already: the switch its card offers is to unlock it.
    const dictated = await draft("send_text", { words: "Issue 00 is out.", at: `${TUE} 19:00` });
    expect(await page()).toMatch(new RegExp(`data-id="${dictated.id}"[^]*?name="exactly" value="false"[^]*?Issue 00 is out\\.`));
    expect((await post(`/drafts/${dictated.id}/edit`, { exactly: "false" })).statusCode).toBe(303);
    await press(dictated);
    const entries = await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.exactText, "Issue 00 is out."));
    expect(entries).toMatchObject([{ adjustable: true }]);
  });
});

describe("a card waiting for its time (#434)", () => {
  it("a queued next step edited before it goes: the edit is what arrives, and it reads as raised with no Cancel", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    await press(d);
    const s = await theSuggestion();
    let html = await page();
    expect(html).toContain("Queued");
    expect(html).toContain(`/suggestions/${s.id}/cancel`);

    expect((await post(`/suggestions/${s.id}/edit`, { text: EDITED })).statusCode).toBe(303);
    await tick(at(TUE, "18:01"));
    expect(sends()).toEqual([EDITED]);

    html = await page();
    expect(html).toContain("Raised");
    expect(html).not.toContain(`/suggestions/${s.id}/cancel`);
    // Once it's out there's nothing left to edit.
    expect((await post(`/suggestions/${s.id}/edit`, { text: "Too late" })).statusCode).toBe(409);
  });

  it("a queued text edited before it goes: the edit is what arrives; after it's out, the edit is refused", async () => {
    const d = await draft("plan_request", { what: "Tell her two pages count on tired nights", why: REASONING, when: "own_text", at: `${TUE} 18:00`, text: "Two pages still count on the tired nights." });
    await press(d);
    const [r] = await lines("request");
    expect((await post(`/requests/${r!.id}/edit`, { text: "On the tired nights, two pages still count." })).statusCode).toBe(303);
    await tick(at(TUE, "18:01"));
    expect(sends()).toEqual(["On the tired nights, two pages still count."]);
    const res = await post(`/requests/${r!.id}/edit`, { text: "Too late" });
    expect(res.statusCode).toBe(409);
    expect(sends()).toHaveLength(1);
  });

  it("an edit counts as approval of what they've said so far: only a text after the edit sends it for review", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    await press(d);
    zoh.script("Enjoy.");
    await texts("Dinner out tonight with my sister", at(TUE, "15:00"));
    const calls = zoh.requests.length;
    now = at(TUE, "16:00");
    await post(`/suggestions/${(await theSuggestion()).id}/edit`, { text: EDITED.replace("tonight", "tomorrow") });
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(EDITED.replace("tonight", "tomorrow"));
    expect(zoh.requests).toHaveLength(calls);
  });

  it("unlocking a queued card after they've texted still gets ZOH's review: the card's words posted with the switch aren't a new approval", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00`, exactly: true });
    await press(d);
    zoh.script("Enjoy.");
    await texts("Dinner out tonight with my sister", at(TUE, "15:00"));
    const calls = zoh.requests.length;
    now = at(TUE, "16:00");
    // The lock is a button inside the card's form, so the browser sends the words along with it.
    expect((await post(`/suggestions/${(await theSuggestion()).id}/edit`, { text: APPROVED, exactly: "false" })).statusCode).toBe(303);
    zoh.script({ tools: [{ name: "send_this_text", input: { text: APPROVED } }] });
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(APPROVED);
    expect(zoh.requests).toHaveLength(calls + 1);
  });

  it("Send now a few minutes after they texted: nothing new since approval, so it goes at once, unlocked or not", async () => {
    zoh.script("Nice.");
    await texts("Just got home", at(TUE, "11:57"));
    const before = sends().length;
    const calls = zoh.requests.length;
    const d = await draft("suggest_next_step", { ...NEXT_STEP, when: "now" });
    await press(d);
    expect(await founderEntry()).toMatchObject({ adjustable: true });
    await tick(at(TUE, "12:01"));
    expect(sends().slice(before)).toEqual([APPROVED]);
    expect(zoh.requests).toHaveLength(calls);
  });

  it("the lock flips on a queued card too", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    await press(d);
    expect(await founderEntry()).toMatchObject({ adjustable: true });
    expect((await post(`/suggestions/${(await theSuggestion()).id}/edit`, { exactly: "true" })).statusCode).toBe(303);
    expect(await founderEntry()).toMatchObject({ adjustable: false, exactText: APPROVED });
  });
});

describe("what the card shows afterwards (#434)", () => {
  it("adjusted by ZOH: what went, and why", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    await press(d);
    zoh.script("Have a good dinner.");
    await texts("My sister's taking me out to dinner tonight", at(TUE, "16:00"));
    const went = APPROVED.replace("tonight?", "tomorrow, since tonight's out?");
    zoh.script({ tools: [{ name: "send_this_text", input: { text: went, changed_because: "She's out to dinner tonight" } }] });
    await tick(at(TUE, "18:01"));
    expect(sends().at(-1)).toBe(went);
    const html = await page();
    expect(html).toContain("tomorrow, since tonight&#39;s out?");
    expect(html).toContain("adjusted by ZOH: She&#39;s out to dinner tonight");
    expect(html).toContain("Raised");
  });

  it("skipped by ZOH: the card says skipped and why, and the next step is still open", async () => {
    const d = await draft("suggest_next_step", { ...NEXT_STEP, at: `${TUE} 18:00` });
    await press(d);
    zoh.script("Thinking of you.");
    await texts("In the ER with my dad, everything's on hold", at(TUE, "16:00"));
    zoh.script({ tools: [{ name: "skip_this_text", input: { reason: "Her dad is in the ER" } }] });
    await tick(at(TUE, "18:01"));
    const html = await page();
    expect(html).toContain("Skipped");
    expect(html).toContain("Her dad is in the ER");
    expect((await theSuggestion()).outcome).toBeNull();
  });
});
