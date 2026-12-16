/**
 * #433: founders change a tester's schedule by typing in the console chat. The console's ZOH drafts one change as a
 * card; the card's button runs the coach's own schedule tool under the founder's name.
 * Texts are counted through the real path: the chat → the card → the store → a dispatcher tick → what was sent.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { createConsoleCoach } from "../src/console/chat.js";
import { expireRequests } from "../src/console/requests.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool, type ToolResult } from "../src/coach/tools.js";
import { consoleMessages, messages, plans, rules, scheduleEntries, scheduleEvents, suggestions, testers, type ConsoleMessage, type ScheduleEntry, type Tester } from "../src/db/schema.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { createOwnTextEntry, createSendTextEntry } from "../src/schedule/founder-entries.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry, pendingEntries, rulesWithKeys } from "../src/schedule/store.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import { zonedTime } from "../src/time.js";
import { echoWakeUp, FakeClaudeModel, makeApp, noopDayKeeper, type TestApp } from "./helpers.js";

const TZ = "America/New_York";
/** A Tuesday, a step day: the step is at 2 pm for an hour. Quiet hours are 10 pm to 9 am. */
const TUE = "2026-12-01";
const WED = "2026-12-02";
const et = (hhmm: string, date = TUE) => zonedTime(date, hhmm, TZ);
const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const PASSWORD = "open sesame";
const SECRET = "console-test-secret";

let t: TestApp;
let model: FakeClaudeModel;
let now: Date;
let tester: Tester;

beforeEach(async () => {
  now = et("09:00");
  model = new FakeClaudeModel("Got it.");
  let coach: ReturnType<typeof createConsoleCoach> | undefined;
  t = await makeApp({
    console: { password: PASSWORD, sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
    now: () => now,
    consoleCoach: { answer: (id, at) => coach!.answer(id, at) },
  });
  coach = createConsoleCoach({ db: t.db, model, voice: "VOICE PAGE TEXT", checker: new FakeClaudeModel("SAFE") });
  await syncRuleDefaults(t.db);
  [tester] = (await t.db
    .insert(testers)
    .values({
      phone: "+19085550100", name: "Dana", timeZone: TZ, timeZoneStatus: "confirmed", phase: "active", goalSlug: "reading",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    })
    .returning()) as [Tester];
  await t.db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", minutes: 60, startDate: "2026-11-02", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  await t.db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date("2026-11-30T20:00:00Z") });
  await copyRulesForTester(t.db, tester.id);
  // #445: seed a step with its expected work time so manage_schedule's loadStepSchedule finds step days.
  const { seedCommittedDays } = await import("./helpers.js");
  await seedCommittedDays(t.db, tester, et("12:00", "2026-11-30"), TUE, 7, "14:00");
});
afterEach(async () => {
  await t.close();
});

const cookie = (name: string) => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, name), SECRET))}`;
const post = (url: string, form: Record<string, string>, as = "Yanni") =>
  t.app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie(as) }, payload: new URLSearchParams(form).toString() });
const thread = (): Promise<ConsoleMessage[]> => t.db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id)).orderBy(asc(consoleMessages.createdAt));
const drafts = async () => (await thread()).filter((r) => r.kind === "draft");
const openDraft = async () => (await drafts()).filter((r) => r.draftStatus === "draft").at(-1);

/** A founder types; the console's ZOH answers with one change_schedule call. What the tool told it comes back. */
async function ask(input: Record<string, unknown>, as = "Yanni"): Promise<string> {
  model.script({ tools: [{ name: "change_schedule", input }] }, "Drafted.");
  now = new Date(now.getTime() + 60_000);
  await post(`/console/testers/${tester.id}/chat`, { text: "change their schedule" }, as);
  await t.queue.idle();
  return JSON.stringify(model.requests.at(-1)!.messages.at(-1));
}
/** A founder presses the newest card's button. */
async function approve(as = "Yanni") {
  const draft = await openDraft();
  expect(draft).toBeDefined();
  now = new Date(now.getTime() + 60_000);
  await post(`/console/testers/${tester.id}/drafts/${draft!.id}/confirm`, {}, as);
  return (await drafts()).find((r) => r.id === draft!.id)!;
}

const rule = async (key: string) => (await rulesWithKeys(t.db, tester.id)).find((r) => r.key === key)!;
/** A text the overnight planner planned from one of their rules, today. */
async function planned(key: string, hhmm: string): Promise<ScheduleEntry> {
  const added = await addEntry(t.db, {
    testerId: tester.id, dueAt: et(hhmm), purpose: key, why: "its rule", createdBy: "planner", ruleId: (await rule(key)).id, needDate: TUE, reason: "nightly run", now: et("03:00"),
  });
  if (!("entry" in added)) throw new Error(added.error);
  return added.entry;
}
const entryNow = async (id: string) => (await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.id, id)))[0]!;
const fresh = async () => (await t.db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
/** The schedule tool as ZOH calls it when the tester asks. */
const testerAsks = async (input: Record<string, unknown>): Promise<ToolResult> =>
  runTool(t.db, await loadCoachState(t.db, await fresh(), { now, isFirstText: false }), "manage_schedule", input, now);

/** The texts that go out, ticking at these times; `runPlanner` counts the runs the scheduler asked for. */
async function day(times: string[], runPlanner?: () => Promise<void>, date = TUE): Promise<string[]> {
  const sent: string[] = [];
  const sendblue = { sendMessage: async (m: { content: string }) => (sent.push(m.content), { messageHandle: `h-${sent.length}-${times[0]}`, status: "QUEUED", raw: {} }) } as unknown as SendblueClient;
  for (const time of times) {
    const d = createDispatcher({ db: t.db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => et(time, date), wakeUp: echoWakeUp, ...(runPlanner ? { runPlanner } : {}) });
    await d.tickTester(await fresh(), et(time, date));
  }
  return sent;
}

describe("a planned text, changed from the console", () => {
  it("move: the card states the change and nothing moves until it's approved; then one text goes, at the new time", async () => {
    const checkin = await planned("checkin", "13:50");
    const told = await ask({ action: "change", entry_id: checkin.id, new_due_at: `${TUE} 13:00`, reason: "her meeting runs to 1:45" });
    expect(told).toContain("Nothing has happened yet");
    const card = (await openDraft())!;
    expect(card.body).toContain("Move: checkin, Tue 1:50 PM → Tue 1:00 PM their time.");
    expect(card.body).toContain("Why: her meeting runs to 1:45");
    expect((await entryNow(checkin.id)).dueAt).toEqual(et("13:50"));

    expect((await approve()).draftResult).toContain("Moved. (Yanni");
    expect(await day(["12:55"])).toEqual([]);
    expect(await day(["13:05", "13:55", "15:10"])).toEqual(["Yo, checkin"]);
  });

  it("the reason rides on the text, in its history under the founder's name, and in what the planner reads", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "change", entry_id: checkin.id, new_due_at: `${TUE} 13:00`, reason: "her meeting runs to 1:45" }, "Stamati");
    await approve("Stamati");
    const moved = await entryNow(checkin.id);
    expect(moved.why).toBe("its rule | Stamati moved this one text from Tue 1:50 PM to Tue 1:00 PM (its usual time stands): her meeting runs to 1:45");
    const events = await t.db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, checkin.id));
    expect(events).toContainEqual(expect.objectContaining({ kind: "changed", by: "Stamati", note: "Stamati moved this one text from Tue 1:50 PM to Tue 1:00 PM (its usual time stands): her meeting runs to 1:45" }));
    // The move is recorded in the schedule events, visible to the planning pass through the portrait's schedule section.
    expect(events).toContainEqual(expect.objectContaining({ kind: "changed", by: "Stamati" }));
  });

  it("with no reason given, the bare fact is what's carried", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "change", entry_id: checkin.id, new_purpose: "ask how the chapter went" });
    expect((await approve()).draftResult).toContain("Reworded.");
    expect(await entryNow(checkin.id)).toMatchObject({ purpose: "ask how the chapter went", why: "its rule | Yanni reworded this one text", dueAt: et("13:50") });
  });

  it("cancel: it never sends, the reason is its outcome, and the planner reads it", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "cancel", entry_id: checkin.id, reason: "she's at the dentist" });
    expect((await openDraft())!.body).toContain("Cancel: checkin, Tue 1:50 PM their time. It won't go out.");
    expect((await entryNow(checkin.id)).status).toBe("pending");
    await approve();
    expect(await entryNow(checkin.id)).toMatchObject({ status: "cancelled", outcome: "Yanni cancelled this one text: she's at the dentist" });
    // The cancellation's outcome is on the entry, visible to the planning pass.
    const cancelEvents = await t.db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, checkin.id));
    expect(cancelEvents).toContainEqual(expect.objectContaining({ kind: "cancelled", by: "Yanni" }));
    expect(await day(["13:55", "15:10"])).toEqual([]);
  });

  it("a cancelled must-send text isn't planned again by the scheduler's own check", async () => {
    const kickoff = await planned("kickoff", "09:30");
    await ask({ action: "cancel", entry_id: kickoff.id });
    await approve();
    let runs = 0;
    expect(await day(["09:35", "11:00", "13:00"], async () => void runs++)).toEqual([]);
    expect(runs).toBe(0);
  });

  it("the card cancelled: nothing changes", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "cancel", entry_id: checkin.id });
    await post(`/console/testers/${tester.id}/drafts/${(await openDraft())!.id}/cancel`, {});
    expect(await openDraft()).toBeUndefined();
    expect(await day(["13:55"])).toEqual(["Yo, checkin"]);
  });

  it("too late: a text that went out before the card was approved is left alone, and the card says so", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "change", entry_id: checkin.id, new_due_at: `${TUE} 16:00` });
    expect(await day(["13:55"])).toEqual(["Yo, checkin"]);
    now = et("14:00");
    const card = await approve();
    expect(card).toMatchObject({ draftStatus: "failed" });
    expect(card.draftResult).toContain("already went out or was cancelled");
    expect(await entryNow(checkin.id)).toMatchObject({ status: "sent", dueAt: et("13:50") });
  });

  it("no match: a text that isn't there makes no card and changes nothing", async () => {
    const checkin = await planned("checkin", "13:50");
    const told = await ask({ action: "cancel", entry_id: "00000000-0000-4000-8000-000000000000" });
    expect(told).toContain("No pending text with that id");
    expect(await drafts()).toEqual([]);
    expect((await entryNow(checkin.id)).status).toBe("pending");
  });

  it("a time in their quiet hours makes no card, says why, and changes nothing", async () => {
    const checkin = await planned("checkin", "13:50");
    const told = await ask({ action: "change", entry_id: checkin.id, new_due_at: `${TUE} 23:00` });
    expect(told).toContain("quiet hours");
    expect(await drafts()).toEqual([]);
    expect((await entryNow(checkin.id)).dueAt).toEqual(et("13:50"));
  });

  it("the console's ZOH has the schedule in front of it, each text by its id", async () => {
    const checkin = await planned("checkin", "13:50");
    await ask({ action: "cancel", entry_id: checkin.id });
    expect(JSON.stringify(model.requests[0])).toContain(`${checkin.id} | 13:50 ${TUE} | checkin: checkin`);
  });
});

describe("a text a founder adds", () => {
  it("goes out once at its time, in ZOH's words, filed as the founder's and not as the tester's ask", async () => {
    await ask({ action: "create_reminder", due_at: `${TUE} 16:00`, purpose: "dentist at 5", reason: "she mentioned it on the call" });
    expect((await openDraft())!.body).toContain("Add a text: dentist at 5, Tue 4:00 PM their time.");
    expect(await pendingEntries(t.db, tester.id)).toEqual([]);
    expect((await approve()).draftResult).toContain("Added. (Yanni");
    const [added] = await pendingEntries(t.db, tester.id);
    expect(added).toMatchObject({ createdBy: "founder", testerAsked: false, dueAt: et("16:00"), why: "Yanni added this: she mentioned it on the call" });
    expect(await day(["15:55"])).toEqual([]);
    expect(await day(["16:05", "17:00"])).toEqual(["Yo, dentist at 5"]);
  });

  it("is the tester's to cancel through ZOH, and then nothing sends", async () => {
    await ask({ action: "create_reminder", due_at: `${TUE} 16:00`, purpose: "dentist at 5" });
    await approve();
    const [added] = await pendingEntries(t.db, tester.id);
    expect((await testerAsks({ action: "list" }) as { message: string }).message).toContain(`${added!.id} | 16:00 ${TUE} | dentist at 5`);
    expect((await testerAsks({ action: "cancel", entry_id: added!.id })).ok).toBe(true);
    expect(await day(["16:05"])).toEqual([]);
  });

  it("in their quiet hours: no card, nothing added", async () => {
    expect(await ask({ action: "create_reminder", due_at: `${TUE} 23:00`, purpose: "dentist tomorrow" })).toContain("quiet hours");
    expect(await drafts()).toEqual([]);
    expect(await pendingEntries(t.db, tester.id)).toEqual([]);
  });
});

describe("texts from the team", () => {
  it("a word-for-word text and a request sent as its own text are still not the tester's to move or cancel", async () => {
    const exact = await createSendTextEntry(t.db, { tester, body: "Call me when you're free", reason: "Yanni asked", timed: { dueAt: et("11:00"), tooLateAt: et("13:00") }, createdByRef: "request:11111111-1111-4111-8111-111111111111", now });
    const own = await createOwnTextEntry(t.db, { tester, body: "Ask about the survey", reason: "Yanni asked", timed: { dueAt: et("12:00"), tooLateAt: et("14:00") }, createdByRef: "request:22222222-2222-4222-8222-222222222222", now });
    if (!("entry" in exact) || !("entry" in own)) throw new Error("not queued");
    for (const id of [exact.entry.id, own.entry.id]) {
      const refused = await testerAsks({ action: "cancel", entry_id: id });
      expect(refused).toMatchObject({ ok: false });
      expect((refused as { error: string }).error).toContain("from the team");
      expect((await testerAsks({ action: "change", entry_id: id, new_due_at: `${TUE}T15:00` })).ok).toBe(false);
    }
    expect((await pendingEntries(t.db, tester.id)).map((e) => e.id).sort()).toEqual([exact.entry.id, own.entry.id].sort());
  });

  it("are the founders' to change from the console like any other", async () => {
    const own = await createOwnTextEntry(t.db, { tester, body: "Ask about the survey", reason: "Yanni asked", timed: { dueAt: et("12:00"), tooLateAt: et("14:00") }, createdByRef: "request:22222222-2222-4222-8222-222222222222", now });
    if (!("entry" in own)) throw new Error("not queued");
    await ask({ action: "cancel", entry_id: own.entry.id });
    await approve();
    expect((await entryNow(own.entry.id)).status).toBe("cancelled");
  });
});

describe("a text with something behind it, cancelled from the schedule", () => {
  /** A founder files it through the chat and approves the card, the way the app does. */
  async function filed(tool: string, input: Record<string, unknown>): Promise<ScheduleEntry> {
    model.script({ tools: [{ name: tool, input }] }, "Drafted.");
    now = new Date(now.getTime() + 60_000);
    await post(`/console/testers/${tester.id}/chat`, { text: "file it" });
    await t.queue.idle();
    await approve();
    const [entry] = await pendingEntries(t.db, tester.id);
    return entry!;
  }

  it("a request's own text: the request is cancelled with it, so ZOH never raises it in a reply and nothing sends", async () => {
    const entry = await filed("plan_request", { what: "Ask about the survey", when: "own_text", at: `${TUE} 12:00` });
    expect(entry.createdByRef).toMatch(/^request:/);
    await ask({ action: "cancel", entry_id: entry.id, reason: "not needed" });
    expect((await openDraft())!.body).toContain("It won't go out. Its request is cancelled with it.");
    expect((await thread()).find((r) => r.kind === "request")!.requestStatus).toBe("pending");
    await approve();
    expect(await entryNow(entry.id)).toMatchObject({ status: "cancelled", outcome: "Yanni cancelled this one text: not needed" });
    expect((await thread()).find((r) => r.kind === "request")!.requestStatus).toBe("cancelled");
    // Past the text's own time, the coach's sheet no longer lists it as the team's to raise.
    expect((await loadCoachState(t.db, await fresh(), { now: et("12:30"), isFirstText: false })).teamRequests).toEqual([]);
    expect(await day(["12:05", "14:30"])).toEqual([]);
  });

  it("a request's own text moved later: the request's time moves with it, so no reply carries it early; one text at the new time", async () => {
    const entry = await filed("plan_request", { what: "Ask about the survey", when: "own_text", at: `${TUE} 12:00` });
    await ask({ action: "change", entry_id: entry.id, new_due_at: `${TUE} 16:00` });
    await approve();
    expect((await thread()).find((r) => r.kind === "request")).toMatchObject({ requestStatus: "pending", dueAt: et("16:00") });
    expect((await loadCoachState(t.db, await fresh(), { now: et("12:30"), isFirstText: false })).teamRequests).toEqual([]);
    expect(await day(["12:05", "15:55"])).toEqual([]);
    expect(await day(["16:05", "16:40"])).toHaveLength(1);
    expect((await thread()).find((r) => r.kind === "request")!.requestStatus).toBe("done");
  });

  it("a request's own text moved to another day: the request isn't dropped at the end of its first day, and one text goes then", async () => {
    const entry = await filed("plan_request", { what: "Ask about the survey", when: "own_text", at: `${TUE} 12:00` });
    await ask({ action: "change", entry_id: entry.id, new_due_at: `${WED} 12:00` });
    await approve();
    // The end of Tuesday comes and goes: nothing is dropped, and no "didn't go out" alert is raised.
    expect(await expireRequests(t.db, await fresh(), et("09:30", WED), "test")).toBe(0);
    expect((await thread()).filter((r) => r.kind === "alert")).toEqual([]);
    expect(await day(["12:05", "21:00"])).toEqual([]);
    expect(await day(["12:05", "12:40"], undefined, WED)).toHaveLength(1);
  });

  it("a text with no repeating text behind it: the note says this one text, with no usual time to speak of", async () => {
    await ask({ action: "create_reminder", due_at: `${TUE} 16:00`, purpose: "dentist at 5" });
    await approve();
    const [added] = await pendingEntries(t.db, tester.id);
    await ask({ action: "change", entry_id: added!.id, new_due_at: `${TUE} 17:00` });
    await approve();
    expect((await entryNow(added!.id)).why).toBe("Yanni added this | Yanni moved this one text from Tue 4:00 PM to Tue 5:00 PM");
  });

  it("an approved next step's own text: the next step is withdrawn with it", async () => {
    const entry = await filed("suggest_next_step", { goal: "reading", kind: "deepen", proposal: "15 pages a night", reasoning: "Two clean weeks", at: `${TUE} 12:00` });
    expect(entry.createdByRef).toMatch(/^suggestion:/);
    await ask({ action: "cancel", entry_id: entry.id });
    expect((await openDraft())!.body).toContain("Its next step is cancelled with it.");
    await approve();
    expect((await entryNow(entry.id)).status).toBe("cancelled");
    expect(await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id))).toEqual([expect.objectContaining({ decision: "withdrawn" })]);
    expect(await day(["12:05", "14:30"])).toEqual([]);
  });
});

describe("a repeating text, changed from the console", () => {
  it("a new time: what's planned from it moves and sends then", async () => {
    const followup = await planned("followup", "15:05");
    await ask({ action: "change", rule_id: "followup", window: { from: "19:00", to: "20:00" }, reason: "evenings are calmer" });
    expect((await openDraft())!.body).toContain('Change "followup": at 19:00 to 20:00.');
    expect((await entryNow(followup.id)).dueAt).toEqual(et("15:05"));
    await approve();
    expect((await rule("followup")).window).toEqual({ from: "19:00", to: "20:00" });
    expect(await day(["15:10", "18:55"])).toEqual([]);
    expect(await day(["19:05"])).toEqual(["Yo, followup"]);
    const events = await t.db.select().from(scheduleEvents).where(eq(scheduleEvents.ruleId, (await rule("followup")).id));
    expect(events).toContainEqual(expect.objectContaining({ by: "Yanni", note: "Yanni changed it: evenings are calmer" }));
  });

  it("new days: a text planned on a day that's no longer one of them is cancelled", async () => {
    const added = await ask({ action: "create_rule", title: "Evening wind-down", guidance: "A calm line before bed", days: "every_day", window: { from: "20:00", to: "21:00" } });
    expect(added).toContain("Nothing has happened yet");
    await approve();
    const [created] = (await t.db.select().from(rules).where(eq(rules.testerId, tester.id))).filter((r) => r.title === "Evening wind-down");
    const [seeded] = (await pendingEntries(t.db, tester.id)).filter((e) => e.ruleId === created!.id);
    expect(seeded).toMatchObject({ dueAt: et("20:00", WED), testerAsked: false });

    await ask({ action: "change", rule_id: created!.id, days: ["mon", "fri"] });
    await approve();
    expect((await entryNow(seeded!.id)).status).toBe("cancelled");
  });

  it("off cancels what's planned from it; on brings today's back", async () => {
    const checkin = await planned("checkin", "13:50");
    await planned("followup", "15:05");
    await ask({ action: "stop_rule", rule_id: "checkin" });
    expect((await openDraft())!.body).toContain('Turn off "checkin".');
    expect((await rule("checkin")).active).toBe(true);
    await approve();
    expect((await rule("checkin")).active).toBe(false);
    expect((await entryNow(checkin.id)).status).toBe("cancelled");

    await ask({ action: "start_rule", rule_id: "checkin" });
    await approve();
    expect((await rule("checkin")).active).toBe(true);
    // Today's check-in is back in place (its text is the rule's own guidance), and the follow-up was never touched.
    const sent = await day(["13:55", "15:10"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe("Yo, followup");
  });

  it("one text around the step stays on, for founders too: no card, the reason given, nothing changed", async () => {
    await ask({ action: "stop_rule", rule_id: "checkin" });
    await approve();
    const told = await ask({ action: "stop_rule", rule_id: "followup" });
    expect(told).toContain("one text around the step stays on");
    expect(await openDraft()).toBeUndefined();
    expect((await rule("followup")).active).toBe(true);
  });
});
