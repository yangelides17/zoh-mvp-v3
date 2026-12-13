/**
 * #434, #407: what the founders agree in the console reaches the tester whole. A next step or plan change waits for
 * the text it was meant to ride (never its own text a minute later), ZOH writes it from the whole proposal and the
 * reasoning, and it counts as raised only once a text that raised it has gone out.
 * Everything is filed the way the console files it (a capability's Do it), so the records are the real ones.
 */
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { suggestionRef } from "../src/coach/next-steps.js";
import { CAPABILITIES, confirmDraft } from "../src/console/chat.js";
import { createDraft } from "../src/console/drafts.js";
import { suggestionCard } from "../src/console/views/shared.js";
import { consoleMessages, messages, plans, scheduleEntries, suggestions, testers, type Suggestion, type Tester } from "../src/db/schema.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { addEntry, MAX_PENDING } from "../src/schedule/store.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, ME, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type FakeStep, type TestApp } from "./helpers.js";

const TZ = "America/New_York";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

/** Longer than the 100 characters a scheduled text's label keeps: the end of it only arrives if the whole thing does. */
const PROPOSAL =
  "Move the ten pages to right after dinner while the dishes soak, open with what she said about evenings falling apart once the couch wins, and offer the kitchen stool as the spot";
const REASONING = "She told us evenings fall apart once she sits down, and the after-dinner window is the one part of her day that never moves";
const GUIDE = "https://example.com/guides/reading-habits/the-two-page-rule-for-nights-when-ten-feels-like-too-much-and-you-are-tired?edition=3";
const REQUEST = `Tell her about the two-page rule for tired nights, say it's what kept the founders reading through their own busy stretch, and share this guide as is: ${GUIDE}`;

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

/** The founders' Do it on a next step card. */
async function nextStep(when?: "naturally" | "morning" | "now"): Promise<Suggestion> {
  await (await CAPABILITIES.suggest_next_step!.prepare(ctx(), { goal: "reading", kind: "deepen", proposal: PROPOSAL, reasoning: REASONING, ...(when ? { when } : {}) })).apply();
  return (await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)))[0]!;
}
/** The founders' Do it on a plan change card. */
async function planChange(when: "naturally" | "morning" | "now"): Promise<Suggestion> {
  await (await CAPABILITIES.propose_plan_change!.prepare(ctx(), { time: "18:15", why: REASONING, when })).apply();
  return (await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)))[0]!;
}
const suggestion = async (id: string) => (await t.db.select().from(suggestions).where(eq(suggestions.id, id)))[0]!;
const founderEntries = () => t.db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.createdBy, "founder"))).orderBy(asc(scheduleEntries.createdAt));
const sends = () => t.sendblue.sends.map((s) => s.content);
/** What the model was shown on a call: the notes and the status sheet. */
const shown = (call = -1) => JSON.stringify(model.requests.at(call)!.messages);

const sendIt = (text: string): FakeStep => ({ tools: [{ name: "send_this_text", input: { text } }] });
const raised = (s: Suggestion): FakeStep => ({ tools: [{ name: "record_next_step", input: { suggestion: suggestionRef(s.id), outcome: "delivered" } }] });

/** They text; the real coach (scripted model) replies through the pipeline. */
async function texts(content: string, minutesLater = 1): Promise<void> {
  now = new Date(now.getTime() + minutesLater * 60_000);
  expect((await postWebhook(t, inboundEvent({ content }))).statusCode).toBe(200);
  await t.queue.idle();
  await t.db.update(messages).set({ sentAt: now }).where(and(eq(messages.contactNumber, ME), gt(messages.sentAt, now)));
}

/** One scheduler tick at `when`, with the real wake-up and coach. `morning`: the due text is the kickoff. */
async function tick(when: Date, morning = false): Promise<void> {
  now = when;
  const d = createDispatcher({
    db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => when,
    wakeUp: createWakeUpFn({ db: t.db, log: silent, replier: createCoach({ db: t.db, model }), ...(morning ? { momentOverride: "kickoff" as const } : {}) }),
  });
  await d.tickTester(tester, when);
}

async function kickoff(date: string): Promise<void> {
  const due = at(date, "09:30");
  const added = await addEntry(t.db, { testerId: tester.id, dueAt: due, tooLateAt: new Date(due.getTime() + 2 * 3_600_000), purpose: "Morning kickoff", why: "It's a step day", createdBy: "planner", reason: "Nightly run", now: new Date(due.getTime() - 6 * 3_600_000) });
  if (!("entry" in added)) throw new Error(`kickoff not added: ${JSON.stringify(added)}`);
}

describe("a request in ZOH's words, as its own text (#407)", () => {
  it("reaches ZOH whole, so a long link at the end of it arrives intact", async () => {
    await (await CAPABILITIES.plan_request!.prepare(ctx(), { what: REQUEST, when: "own_text" })).apply();
    model.script(sendIt(`On the nights ten pages feels like too much, two still counts. This is the idea: ${GUIDE}`));
    await tick(new Date(now.getTime() + 60_000));
    expect(shown(0)).toContain(GUIDE);
    expect(shown(0)).toContain("kept the founders reading through their own busy stretch");
    expect(sends()).toEqual([`On the nights ten pages feels like too much, two still counts. This is the idea: ${GUIDE}`]);
  });
});

describe("a next step meant for ZOH's next fitting text (#434)", () => {
  it("is never its own text a minute later: it waits, and a reply raises it from the whole proposal and the reasoning", async () => {
    const s = await nextStep();
    expect(await founderEntries()).toEqual([]);
    model.script(sendIt("Quick idea for tonight."));
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual([]);

    model.script(raised(s), "You said evenings fall apart once the couch wins. What if the ten pages happen right after dinner, on the kitchen stool?");
    await texts("Skipped last night, the couch got me again");
    expect(shown(0)).toContain("offer the kitchen stool as the spot");
    expect(shown(0)).toContain("the one part of her day that never moves");
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });
    expect(sends()).toHaveLength(1);
  });

  it("rides the morning text, which gets the whole of it and records raising it", async () => {
    const s = await nextStep("morning");
    expect(await founderEntries()).toEqual([]);
    await kickoff(WED);
    model.script(raised(s), sendIt("Morning Mara. Pages tonight, and one idea: right after dinner, on the kitchen stool, before the couch gets a say. Want to try it?"));
    await tick(at(WED, "09:31"), true);
    expect(shown(0)).toContain("offer the kitchen stool as the spot");
    expect(shown(0)).toContain("the one part of her day that never moves");
    expect(sends()).toHaveLength(1);
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });
  });

  it("a morning text that doesn't raise it leaves it not raised", async () => {
    const s = await nextStep("morning");
    await kickoff(WED);
    model.script(sendIt("Morning Mara. Ten pages tonight at 7."));
    await tick(at(WED, "09:31"), true);
    expect(sends()).toHaveLength(1);
    expect((await suggestion(s.id)).outcome).toBeNull();
  });

  it("a morning text that recorded it but never went out leaves it not raised", async () => {
    const s = await nextStep("morning");
    await kickoff(WED);
    model.script(raised(s), { tools: [{ name: "skip_this_text", input: { reason: "They said they're offline until noon" } }] });
    await tick(at(WED, "09:31"), true);
    expect(sends()).toEqual([]);
    expect(await suggestion(s.id)).toMatchObject({ outcome: null, deliveredAt: null });
  });

  it("a morning text that recorded it but Sendblue refused leaves it not raised", async () => {
    const s = await nextStep("morning");
    await kickoff(WED);
    model.script(raised(s), sendIt("Morning Mara. One idea: pages right after dinner, on the kitchen stool?"));
    t.sendblue.failSend = true;
    await tick(at(WED, "09:31"), true);
    expect(await suggestion(s.id)).toMatchObject({ outcome: null, deliveredAt: null });
  });
});

describe("a next step sent as its own text now (#434)", () => {
  it("is written from the whole proposal and the reasoning, and reads as raised once it's out", async () => {
    const s = await nextStep("now");
    const [entry] = await founderEntries();
    expect(entry!.createdByRef).toBe(`suggestion:${s.id}`);
    expect(suggestionCard(s, tester.id, new Map())).toContain(`/suggestions/${s.id}/cancel`);

    model.script(sendIt("You said evenings fall apart once the couch wins. What if the pages happen right after dinner, on the kitchen stool?"));
    await tick(new Date(now.getTime() + 60_000));
    expect(shown(0)).toContain("offer the kitchen stool as the spot");
    expect(shown(0)).toContain("the one part of her day that never moves");
    expect(sends()).toHaveLength(1);

    const after = await suggestion(s.id);
    expect(after).toMatchObject({ outcome: "delivered" });
    expect(after.deliveredAt).not.toBeNull();
    // The card no longer offers Cancel: they've been asked.
    expect(suggestionCard(after, tester.id, new Map())).not.toContain(`/suggestions/${s.id}/cancel`);

    // Their next text: ZOH is told it raised this and is waiting on the answer, not that it's still to raise.
    const calls = model.requests.length;
    model.script("Good. Tonight then.");
    await texts("ok I can try that", 30);
    expect(shown(calls)).toContain("Next step you raised");
    expect(shown(calls)).not.toContain("not raised yet");
  });

  it("goes out on its own, never folded into another text due then", async () => {
    const s = await nextStep("now");
    const due = new Date(now.getTime() + 1000);
    const added = await addEntry(t.db, { testerId: tester.id, dueAt: due, tooLateAt: new Date(due.getTime() + 2 * 3_600_000), purpose: "Midday check-in", why: "They asked for one", createdBy: "planner", reason: "Nightly run", now });
    if (!("entry" in added)) throw new Error("check-in not added");
    model.script(sendIt("How's the day going?"), sendIt("What if the pages happen right after dinner, on the kitchen stool?"));
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toHaveLength(2);
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });
  });

  it("stays raised when another text due in the same minute is skipped", async () => {
    const s = await nextStep("now");
    const due = new Date(now.getTime() + 1000);
    const added = await addEntry(t.db, { testerId: tester.id, dueAt: due, tooLateAt: new Date(due.getTime() + 2 * 3_600_000), purpose: "Midday check-in", why: "They asked for one", createdBy: "planner", reason: "Nightly run", now });
    if (!("entry" in added)) throw new Error("check-in not added");
    model.script(sendIt("What if the pages happen right after dinner, on the kitchen stool?"), { tools: [{ name: "skip_this_text", input: { reason: "The next step text just went" } }] });
    await tick(new Date(now.getTime() + 60_000));
    expect(sends()).toEqual(["What if the pages happen right after dinner, on the kitchen stool?"]);
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });
  });

  it("a plan change raised this way: their yes is accepted and changes the plan", async () => {
    const s = await planChange("now");
    model.script(sendIt("Since evenings fall apart once you sit down: want to move the pages to 6:15, right after dinner?"));
    await tick(new Date(now.getTime() + 60_000));
    expect(shown(0)).toContain("the one part of her day that never moves");
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });

    model.script({ tools: [{ name: "change_plan", input: { suggestion: suggestionRef(s.id) } }] }, "Done: 6:15 from tonight.");
    await texts("yes let's do that", 30);
    expect(await suggestion(s.id)).toMatchObject({ outcome: "agreed" });
    const [plan] = await t.db.select().from(plans).where(eq(plans.testerId, tester.id)).orderBy(desc(plans.version));
    expect(plan).toMatchObject({ status: "locked", stepTime: "18:15" });
  });

  it("raised in a reply first: the text still queued for it never goes", async () => {
    const s = await nextStep("now");
    model.script(raised(s), "Funny timing: what if the pages happen right after dinner, on the kitchen stool?");
    await texts("the couch got me again last night", 0);
    expect(await suggestion(s.id)).toMatchObject({ outcome: "delivered" });

    model.script(sendIt("What if the pages happen right after dinner?"));
    await tick(new Date(now.getTime() + 30 * 60_000));
    expect(sends()).toHaveLength(1);
    expect((await founderEntries())[0]).toMatchObject({ status: "cancelled" });
  });

  it("a reply that doesn't raise it leaves its text queued and the next step not raised", async () => {
    const s = await nextStep("now");
    model.script("Rest up tonight.");
    await texts("long day, heading to bed early", 0);
    expect((await suggestion(s.id)).outcome).toBeNull();
    expect((await founderEntries())[0]).toMatchObject({ status: "pending" });
  });
});

describe("a card never says queued with nothing behind it (#404)", () => {
  it.each([
    { action: "suggest_next_step", input: { goal: "reading", kind: "deepen", proposal: PROPOSAL, reasoning: REASONING, when: "now" } },
    { action: "plan_request", input: { what: REQUEST, when: "own_text" } },
    { action: "send_text", input: { words: "Hey Mara" } },
  ])("$action whose text can't be scheduled: Do it says why and nothing is filed", async ({ action, input }) => {
    // The runaway stop: they already have as many texts waiting as one person can.
    for (let i = 0; i < MAX_PENDING; i++) {
      const due = new Date(now.getTime() + (i + 1) * 3_600_000);
      await t.db.insert(scheduleEntries).values({ testerId: tester.id, dueAt: due, tooLateAt: new Date(due.getTime() + 3_600_000), purpose: `Filler ${i}`, why: "test", createdBy: "planner" });
    }
    const prepared = await CAPABILITIES[action]!.prepare(ctx(), input);
    const draft = await createDraft(t.db, { testerId: tester.id, author: "Yanni", action, input, summary: prepared.summary, at: now });
    const done = await confirmDraft(t.db, { testerId: tester.id, draftId: draft.id, founder: "Yanni", now });
    expect(done).toMatchObject({ ok: false });
    expect(done.ok ? "" : done.error).toContain("couldn't be scheduled");
    const [after] = await t.db.select().from(consoleMessages).where(eq(consoleMessages.id, draft.id));
    expect(after).toMatchObject({ draftStatus: "failed" });
    expect(await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "request")))).toEqual([]);
    expect(await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id))).toEqual([]);
  });
});
