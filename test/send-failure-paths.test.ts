/**
 * #494, the fix plan for PR #503: everything that reads ZOH's texts, or acts on a send that failed, treats a text that
 * didn't arrive as the plain fact it is. The numbers are the plan's. Made-up text only; every case goes through the
 * real path (webhook, dispatcher, the real coach with a scripted model), and the "real client" ones through the real
 * Sendblue client with scripted network answers.
 */
import { and, asc, eq, gt, lt, or, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { buildStateBlock } from "../src/coach/prompt.js";
import { loadCoachState } from "../src/coach/state.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { blastLines, draftBlast, sendBlast } from "../src/console/blast.js";
import { CAPABILITIES, createConsoleCoach } from "../src/console/chat.js";
import { textsSinceReply } from "../src/console/data.js";
import { createConsoleJobs, weeklySummary } from "../src/console/jobs.js";
import { addThreadLine, requestRef } from "../src/console/requests.js";
import { blastView } from "../src/console/views/blast.js";
import { consoleMessages, messages, onboardingCalls, scheduleEntries, schedulePointers, suggestions, testers, type ConsoleMessage, type Suggestion, type Tester } from "../src/db/schema.js";
import { writeNotes } from "../src/memory/person.js";
import { entryRef } from "../src/memory/store.js";
import { writeDay } from "../src/memory/writer.js";
import { makeCard } from "../src/onboarding/call.js";
import { STATUS_TEXTS, type Logger } from "../src/pipeline/inbound.js";
import { runPlanningPass } from "../src/planning/pass.js";
import { executeDesignerTool } from "../src/planning/tools.js";
import { runAfterCall } from "../src/schedule/after-call.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { onAccountabilityChange } from "../src/schedule/hooks.js";
import { copyRulesForTester, syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry, rulesWithKeys } from "../src/schedule/store.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import { buildStepNeighbourhood } from "../src/schedule/wakeup-context.js";
import { createSendblueClient, SendblueError } from "../src/sendblue/client.js";
import { onlyToTesters } from "../src/testers/delete.js";
import { createJumper } from "../src/testers/jump.js";
import { localClock, zonedTime } from "../src/time.js";
import { createDayKeeper } from "../src/tracker/day-keeper.js";
import { FakeClaudeModel, inboundEvent, LINE, makeApp, makeDb, ME, noopDayKeeper, postWebhook, seedCommittedDays, seedJudgedStep, seedStep, startedText, type Committed, type FakeStep, type TestApp } from "./helpers.js";

const FAILED_LINE = "[This text failed to send. They never received it.]";
const UNKNOWN_LINE = "[It's not known whether this text reached them.]";
const MAY_HAVE_GONE = "This may have gone out. Check their messages before sending it again.";
const WORDS = "Ready for your ten pages?";

const TZ = "America/New_York";
const TUE = "2026-11-03";
const WED = "2026-11-04";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
const later = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

const REFUSED = new SendblueError("Sendblue send failed (HTTP 400, OPTED_OUT)", 400, "OPTED_OUT", "refused");
const UNKNOWN = new SendblueError("Sendblue send failed (HTTP 500)", 500, undefined, "unknown");
const NOT_SENT = new SendblueError("Sendblue send failed (no connection: ECONNREFUSED)", 0, undefined, "not_sent");
/** The two outcomes most readers must tell apart, with the line each shows. */
const BOTH = [
  { how: "refused", error: REFUSED, line: FAILED_LINE, label: "didn't send" },
  { how: "unknown", error: UNKNOWN, line: UNKNOWN_LINE, label: "may not have sent" },
] as const;

let t: TestApp;
let model: FakeClaudeModel;
let now: Date;
let tester: Tester;
let committed: Committed;

type AppOptions = Parameters<typeof makeApp>[0];
const PASSWORD = "open sesame";
const COOKIE_SECRET = "console-test-secret";

async function start(options: AppOptions = {}): Promise<void> {
  await t?.close();
  t = await makeApp({
    now: () => now,
    replier: createCoach({ db: (await makeDb()).db, model, checker: new FakeClaudeModel("SAFE") }),
    console: { password: PASSWORD, sessionSecret: COOKIE_SECRET, names: ["Yanni"] },
    ...options,
  });
  [tester] = (await t.db
    .insert(testers)
    .values({ phone: ME, name: "Mara", goalSlug: "reading", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed", consentAt: at("2026-11-01", "10:00"), contextStartedAt: at("2026-11-01", "10:00") })
    .returning()) as [Tester];
  committed = await seedCommittedDays(t.db, tester, at("2026-11-01", "11:00"), "2026-11-02", 10, "19:00");
}

beforeEach(async () => {
  now = at(TUE, "12:00");
  model = new FakeClaudeModel("Got it.");
  await start();
});
afterEach(async () => {
  await t?.close();
});

const fail = (error: Error) => { t.sendblue.failSend = true; t.sendblue.failError = error; };
const works = () => { t.sendblue.failSend = false; };
const sends = () => t.sendblue.sends.map((s) => s.content);
const outbound = () => t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.direction, "outbound"))).orderBy(asc(messages.createdAt));
const lines = async (kind: ConsoleMessage["kind"]) => (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, kind)))).map((l) => l.body);
const failureAlerts = async () => (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.topic, "failure")))).map((a) => a.body);
const entries = () => t.db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id)).orderBy(asc(scheduleEntries.createdAt));
const shown = (m = model, call = -1) => JSON.stringify(m.requests.at(call)!.messages);
const everything = (m: FakeClaudeModel) => JSON.stringify(m.requests);
/** A bracketed line as it reads inside JSON (no quotes in either, so as is). */
const zohSaid = (line: string, words = WORDS) => `ZOH: ${line} ${words}`;
const me = async () => (await t.db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
const sheet = async (when = now) => buildStateBlock(await loadCoachState(t.db, await me(), { now: when, isFirstText: false }));

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(now, "Yanni"), COOKIE_SECRET))}`;
const page = async (url: string) => (await t.app.inject({ method: "GET", url, headers: { cookie: cookie() } })).body.replaceAll("&#39;", "'").replaceAll("&quot;", '"');
const tab = (name: string) => page(`/console/testers/${tester.id}?tab=${name}`);

/** A text due now with its words already set. */
async function checkin(words = WORDS, more: Partial<Parameters<typeof addEntry>[1]> = {}): Promise<string> {
  const added = await addEntry(t.db, { testerId: tester.id, dueAt: now, tooLateAt: later(now, 120), purpose: "Check-in: pages", why: "test", createdBy: "planner", reason: "test", exactText: words, now: later(now, -1), ...more });
  if (!("entry" in added)) throw new Error(`not added: ${JSON.stringify(added)}`);
  return added.entry.id;
}
/** One scheduler tick, `minutes` on, with the real wake-up and coach. `morning`: a due text is the kickoff. */
async function tick(minutes = 1, o: { morning?: boolean; writer?: FakeClaudeModel; planner?: FakeClaudeModel } = {}): Promise<void> {
  now = later(now, minutes);
  const when = now;
  const { planner, writer = model } = o;
  const dispatcher = createDispatcher({
    db: t.db, log: silent, sendblue: t.sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, media: t.media, now: () => when,
    wakeUp: createWakeUpFn({ db: t.db, log: silent, replier: createCoach({ db: t.db, model: writer, checker: new FakeClaudeModel("SAFE") }), ...(o.morning ? { momentOverride: "kickoff" as const } : {}) }),
    ...(planner ? { runPlanner: async (who: Tester, at: Date, trigger = "review" as const) => (await runPlanningPass({ db: t.db, model: planner, checker: new FakeClaudeModel("SAFE"), log: silent, trigger }, who, at)).outcome } : {}),
  });
  await dispatcher.tickTester(await me(), when);
  await dispatcher.waitForPlanner();
  await stamp();
}
/** Half an hour of ticks, with a coach that would send any text it's woken for: what's due would really go out. */
async function halfAnHourOn(o: { morning?: boolean } = {}): Promise<void> {
  for (let i = 0; i < 6; i++) await tick(5, { ...o, writer: new FakeClaudeModel().script(sendIt("One more try!")) });
}
/** Rows are stored on the real clock: puts the new ones on the test's, ZOH's a second after theirs. */
async function stamp(): Promise<void> {
  for (const [direction, when] of [["inbound", now], ["outbound", later(now, 1 / 60)]] as const) {
    await t.db.update(messages).set({ createdAt: when }).where(and(eq(messages.contactNumber, ME), eq(messages.direction, direction), or(gt(messages.createdAt, later(now, 1)), lt(messages.createdAt, at("2026-11-01", "00:00")))));
  }
  await t.db.update(testers).set({ stoppedAt: now }).where(gt(testers.stoppedAt, later(now, 1)));
}
/** They text; the real coach replies through the pipeline. */
async function texts(content: string, minutes = 1, more: Record<string, unknown> = {}): Promise<void> {
  now = later(now, minutes);
  expect((await postWebhook(t, inboundEvent({ content, date_sent: now.toISOString(), ...more }))).statusCode).toBe(200);
  await t.queue.idle();
  await stamp();
}
/** A scheduled text that fails, through the dispatcher. */
async function failedCheckin(error: Error, words = WORDS): Promise<void> {
  await checkin(words);
  fail(error);
  await tick(0);
  works();
}
/** Runs `during` with a database error on each row the trigger's condition matches, then takes the trigger away (the database is shared). */
async function whileFailing(event: "INSERT" | "UPDATE", condition: string, during: () => Promise<void>): Promise<void> {
  await t.db.execute(sql.raw(`CREATE FUNCTION db_blip() RETURNS trigger AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'database blip'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`));
  await t.db.execute(sql.raw(`CREATE TRIGGER db_blip BEFORE ${event} ON messages FOR EACH ROW EXECUTE FUNCTION db_blip()`));
  try {
    await during();
  } finally {
    await t.db.execute(sql.raw("DROP TRIGGER db_blip ON messages"));
    await t.db.execute(sql.raw("DROP FUNCTION db_blip"));
  }
}

const ctx = () => ({ db: t.db, tester, founder: "Yanni", now, open: [], budget: { lookups: 0, searches: 0 }, checker: new FakeClaudeModel("SAFE") });
/** A founder's request, filed the way the console files it. */
async function request(when: "naturally" | "morning" | "own_text"): Promise<ConsoleMessage> {
  await (await CAPABILITIES.plan_request!.prepare(ctx(), { what: "Ask what makes mornings hard", when })).apply();
  return (await t.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "request"))))[0]!;
}
async function nextStep(when: "now"): Promise<Suggestion> {
  await (await CAPABILITIES.suggest_next_step!.prepare(ctx(), { goal: "reading", kind: "deepen", proposal: "Read right after dinner", reasoning: "Evenings slip", when })).apply();
  return (await t.db.select().from(suggestions).where(eq(suggestions.testerId, tester.id)))[0]!;
}
const requestRow = async (id: string) => (await t.db.select().from(consoleMessages).where(eq(consoleMessages.id, id)))[0]!;
const suggestionRow = async (id: string) => (await t.db.select().from(suggestions).where(eq(suggestions.id, id)))[0]!;
const marksDone = (r: ConsoleMessage): FakeStep => ({ tools: [{ name: "mark_request_done", input: { request: requestRef(r.id) } }] });
const sendIt = (text: string): FakeStep => ({ tools: [{ name: "send_this_text", input: { text } }] });
const kickoff = () => checkin(undefined, { purpose: "Morning kickoff", exactText: undefined });

// ---- The real Sendblue client, on a scripted network ----

type Answer = Response | Error;
const refusedConnection = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }) });
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
function realClient(...answers: Answer[]) {
  const sent: { content?: string }[] = [];
  let n = 0;
  const client = createSendblueClient({
    baseUrl: "https://api.sendblue.test", apiKeyId: "id", apiKeySecret: "secret", fromNumber: LINE, retryWaitsMs: [0, 0],
    fetch: (async (url: string, init: RequestInit) => {
      if (!url.endsWith("/api/send-message")) return answer(200, {});
      sent.push(JSON.parse(String(init.body)) as { content?: string });
      const next = answers.shift() ?? answer(200, { status: "QUEUED", message_handle: `real-${++n}` });
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch,
  });
  return { client, sent };
}

describe("a stop whose confirmation fails (F1, F6)", () => {
  it("T1: ZOH opts them out and the confirmation's outcome is unknown: the restart question is still not asked", async () => {
    fail(UNKNOWN);
    model.script({ tools: [{ name: "opt_out", input: {} }], text: "Take care!" });
    await texts("please leave me alone");
    expect((await outbound())[0]).toMatchObject({ status: "SEND_UNKNOWN", timings: { opt_out_confirmation: 1 } });
    expect(await sheet(later(now, 1))).toContain("Not asked yet if they want to restart.");
  });

  it("T29: an ordinary reply after a stop, with an unknown outcome, counts as asking", async () => {
    await texts("stop");
    fail(UNKNOWN);
    model.script("Hey, want to start again?");
    await texts("hi again", 5);
    expect((await outbound()).at(-1)).toMatchObject({ status: "SEND_UNKNOWN" });
    expect(await sheet(later(now, 1))).toContain("You've asked if they want to restart.");
  });

  it("T17: the Texts tab and the home list say so, for a normal text and a command's reply", async () => {
    for (const { error, label } of BOTH) {
      await start();
      fail(error);
      model.script("How did the pages go?");
      await texts("hello");
      expect(await tab("texts")).toMatch(new RegExp(`How did the pages go\\?</div><div class="meta">[^<]* · ${label}`));
      expect(await page("/console")).toContain(`ZOH (${label}): How did the pages go?`);
      await texts("stop", 5);
      expect(await tab("texts")).toMatch(new RegExp(`You're unsubscribed because[^<]* · ${label}`));
      expect(await tab("texts")).not.toMatch(/send_failed|send_unknown/);
    }
  });
});

describe("what ZOH reads about a scheduled text that didn't arrive (F3)", () => {
  it("T4: the next wake-up's prompt shows it as failed", async () => {
    await failedCheckin(REFUSED);
    now = later(now, 30);
    await checkin(undefined, { purpose: "Evening check-in", exactText: undefined });
    model.script(sendIt("Evening! Pages?"));
    await tick();
    expect(sends().at(-1)).toBe("Evening! Pages?");
    expect(shown(model, 0)).toContain(`${FAILED_LINE}\\n\\"${WORDS}\\"`);
  });

  it("T31: when ZOH's next text follows with no reply between, the failed one's words are in quotation marks, so its end is clear", async () => {
    await failedCheckin(REFUSED);
    now = later(now, 30);
    await checkin("Morning! Coffee first?");
    await tick();
    await texts("yes coffee", 5);
    const zoh = model.requests.at(-1)!.messages.filter((m) => m.role === "assistant").flatMap((m) => (Array.isArray(m.content) ? m.content : [])).map((b) => (b.type === "text" ? b.text : ""));
    expect(zoh).toEqual([`${FAILED_LINE}\n"${WORDS}"`, "Morning! Coffee first?"]);
  });

  it.each(BOTH)("T6: the 3 am pass reads it marked ($how)", async ({ error, line }) => {
    await failedCheckin(error);
    await texts("busy day at work", 5);
    const writer = new FakeClaudeModel("[]");
    await writeDay(t.db, writer, new FakeClaudeModel("SAFE"), await me(), TUE, at(WED, "03:00")).catch(() => undefined);
    expect(everything(writer)).toContain(zohSaid(line));
  });

  it.each(BOTH)("T7: the nightly notes read it marked ($how)", async ({ error, line }) => {
    await failedCheckin(error);
    const writer = new FakeClaudeModel("{}");
    await writeNotes(t.db, writer, new FakeClaudeModel("SAFE"), await me(), at(WED, "03:05")).catch(() => undefined);
    expect(everything(writer)).toContain(zohSaid(line));
  });

  it.each(BOTH)("T8: the planner's read_texts shows it marked ($how)", async ({ error, line }) => {
    await failedCheckin(error);
    const result = await executeDesignerTool({ db: t.db, tester: await me(), now, runId: "test", checker: new FakeClaudeModel("SAFE"), quietClock: await me() }, "read_texts", { from: `${TUE} 00:00`, to: `${TUE} 23:00` });
    expect(result).toContain(zohSaid(line));
  });

  it.each(BOTH)("T9: the coach's memory search and the wake-up's Related line show it marked ($how)", async ({ error, line }) => {
    const words = "Solving the white cross tonight?";
    await failedCheckin(error, words);
    model.script({ tools: [{ name: "search_memory", input: { query: "white cross" } }] }, "Good question.");
    await texts("what did you say about the cube?", 5);
    expect(shown()).toContain(`ZOH's text ${line}`);

    const step = await seedStep(t.db, tester, committed, WED, [], "white cross");
    const id = await checkin();
    await t.db.insert(schedulePointers).values({ entryId: id, kind: "memory_entry", ref: entryRef(step.id).replace(/^e:/, "").slice(0, 8) });
    const [entry] = await t.db.select().from(scheduleEntries).where(eq(scheduleEntries.id, id));
    const related = (await buildStepNeighbourhood(t.db, tester, entry!))!.split("\n").find((l) => l.startsWith("Related:"))!;
    expect(related).toContain(`ZOH's text ${line}: `);
    // Only these texts carry a label: everything else on the line stays bare.
    expect(related).not.toMatch(/their text|entry on/);
  });

  it.each(BOTH)("T10: the onboarding card's material shows a failed after-call text marked ($how)", async ({ error, line }) => {
    await t.db.insert(onboardingCalls).values({ testerId: tester.id, confirmedAt: later(now, -10), planLockedAt: later(now, -10), notes: "Notes", transcript: "Speaker 1: hi" });
    fail(error);
    await runAfterCall({ db: t.db, log: silent, sendblue: t.sendblue, replier: { reply: async () => "", startText: async () => WORDS, check: async () => {} } }, tester, now);
    const card = new FakeClaudeModel("Summary: good.");
    expect(typeof (await makeCard({ db: t.db, model: card }, tester.id, later(now, 5)))).not.toBe("string");
    expect(everything(card)).toContain(zohSaid(line));
  });

  it.each(BOTH)("T11: an alert's why and the weekly summary read it marked ($how)", async ({ error, line }) => {
    await failedCheckin(error);
    const why = new FakeClaudeModel("Their number refused it.");
    await createConsoleJobs({ db: t.db, log: silent, model: why }).tick(now);
    expect(everything(why)).toContain(`${line} ${WORDS}`);
    const summary = new FakeClaudeModel("Did: read.");
    await weeklySummary(t.db, await me(), "2026-11-08", at("2026-11-08", "09:00"), summary);
    expect(everything(summary)).toContain(`${line} ${WORDS}`);
  });

  it.each(BOTH)("T12: the founders' chat and the console's text reader show it marked ($how)", async ({ error, line }) => {
    await failedCheckin(error);
    await addThreadLine(t.db, { testerId: tester.id, kind: "founder", author: "Yanni", body: "How is she doing?", at: now });
    const coach = new FakeClaudeModel("Fine.");
    await createConsoleCoach({ db: t.db, model: coach, voice: "v", checker: new FakeClaudeModel("SAFE") }).answer(tester.id, later(now, 1));
    expect(everything(coach)).toContain(zohSaid(line));
    const read = await t.app.inject({ method: "POST", url: `/console/testers/${tester.id}/memory/tools/read-texts?from=${TUE}&to=${TUE}`, headers: { cookie: cookie() } });
    expect((read.json() as { text: string }).text).toContain(zohSaid(line));
  });
});

describe("what counts as ZOH's last text (F4, F5)", () => {
  it("T13: a refused scheduled text leaves a reflection as it was, open or closed; an unknown one closes it as any text ZOH starts does", async () => {
    await seedJudgedStep(t.db, tester, committed, TUE, "kept");
    now = at(TUE, "19:31");
    model.script("Nice one. What made it work?");
    await texts("done!", 0);
    const state = async (hhmm: string) => loadCoachState(t.db, await me(), { now: at(TUE, hhmm), isFirstText: false });
    now = at(TUE, "19:40");
    await failedCheckin(REFUSED, "Ready for tomorrow?");
    expect((await state("19:45")).reflection).toMatchObject({ open: true });
    const before = await state("20:09");
    expect(before.reflection).toMatchObject({ open: false, closedBy: "quiet" });

    now = at(TUE, "20:10");
    await failedCheckin(REFUSED);
    const refused = await state("20:15");
    expect(refused.proof).toEqual(before.proof);
    expect(refused.reflection).toMatchObject({ open: false, closedBy: "quiet" });

    now = at(TUE, "20:20");
    await failedCheckin(UNKNOWN, "Still up?");
    const unknown = await state("20:25");
    expect(unknown.proof.zohTextsSince).toBe(before.proof.zohTextsSince + 1);
    expect(unknown.proof.lastZohAt).toEqual(later(at(TUE, "20:20"), 1 / 60));
    expect(unknown.reflection).toMatchObject({ open: false, closedBy: "started" });
  });

  it("T14: \"hasn't answered the last N texts\": a refused text adds 0, an unknown one adds 1", async () => {
    const count = () => textsSinceReply(t.db, tester);
    await startedText(t.db, tester, later(now, -30));
    expect(await count()).toBe(1);
    await failedCheckin(REFUSED);
    expect(await count()).toBe(1);
    now = later(now, 10);
    await failedCheckin(UNKNOWN);
    expect(await count()).toBe(2);
  });

  it("T15: a text they asked for with an unknown outcome isn't listed as one that couldn't go out; a refused one is", async () => {
    await checkin(undefined, { testerAsked: true, purpose: "Reminder: book club" });
    fail(UNKNOWN);
    await tick(0);
    expect(await sheet()).not.toContain("couldn't go out");
    now = later(now, 10);
    await checkin(undefined, { testerAsked: true, purpose: "Reminder: library" });
    fail(REFUSED);
    await tick(0);
    expect(await sheet()).toMatch(/couldn't go out:\n- [^\n]*Reminder \(failed\)/);
  });
});

describe("what the founders see (F6, answer 2)", () => {
  it.each(BOTH)("T16: a founder's own text ($how): the card, the thread and the alert say what's known", async ({ how, error, label }) => {
    await (await CAPABILITIES.send_text!.prepare(ctx(), { words: "Proud of you, Mara" })).apply();
    fail(error);
    await tick();
    const html = await tab("console");
    expect(html).toContain(`${label[0]!.toUpperCase()}${label.slice(1)}`);
    const thread = (await lines("coach")).join("\n");
    const [alert] = await failureAlerts();
    if (how === "unknown") {
      expect(thread).toContain(MAY_HAVE_GONE);
      expect(thread).not.toContain("Couldn't send");
      expect(alert).toContain(MAY_HAVE_GONE);
      expect(alert).not.toContain("didn't send");
    } else {
      expect(thread).toContain("Couldn't send your text");
      expect(thread).not.toContain(MAY_HAVE_GONE);
      expect(alert).toContain("didn't send");
    }
    expect(html).not.toContain(">Cancelled<");
  });

  it("T16b: a founder's text whose file couldn't be uploaded says \"didn't send\", and ZOH never sees it (answer 6)", async () => {
    await (await CAPABILITIES.send_text!.prepare(ctx(), { words: "Here's the guide" })).apply();
    const [r] = await t.db.select().from(consoleMessages).where(eq(consoleMessages.kind, "request"));
    await t.db.update(consoleMessages).set({ mediaKey: "console/gone.pdf", mediaName: "gone.pdf", mediaContentType: "application/pdf" }).where(eq(consoleMessages.id, r!.id));
    await tick();
    expect(sends()).toEqual([]);
    expect(await outbound()).toEqual([]);
    expect(await tab("console")).toContain("Didn't send");
  });

  it("a request a founder cancelled still says cancelled", async () => {
    await request("naturally");
    const [r] = await t.db.select().from(consoleMessages).where(eq(consoleMessages.kind, "request"));
    await t.app.inject({ method: "POST", url: `/console/testers/${tester.id}/requests/${r!.id}/cancel`, headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" }, payload: "" });
    expect(await tab("console")).toContain("Cancelled");
  });

  it.each(BOTH)("T18: the Schedule tab and Artifacts ($how)", async ({ error, label }) => {
    await failedCheckin(error);
    const [entry] = await entries();
    const [row] = await outbound();
    expect(entry).toMatchObject({ status: "failed", messageId: row!.id });
    const schedule = await tab("schedule");
    expect(schedule).toContain(`<span>${label[0]!.toUpperCase()}${label.slice(1)}</span><span>${WORDS}</span>`);
    expect(schedule).not.toContain("<span>Text sent</span>");

    const { id } = await twoFileBlast(1);
    fail(error);
    await tick();
    works();
    expect(id).toBeTruthy();
    expect(await tab("artifacts")).toContain(`From ZOH, ${label}`);
    expect(await tab("artifacts")).not.toContain("Sent by ZOH");
  });

  it.each(BOTH)("the after-call alert and a reply's alert ($how)", async ({ how, error }) => {
    fail(error);
    await runAfterCall({ db: t.db, log: silent, sendblue: t.sendblue, replier: { reply: async () => "", startText: async () => WORDS, check: async () => {} } }, tester, now);
    await texts("hello", 65);
    const [afterCall, reply] = await failureAlerts();
    if (how === "unknown") {
      expect(afterCall).toContain(MAY_HAVE_GONE);
      expect(afterCall).not.toContain("yourself");
      expect(reply).toContain(MAY_HAVE_GONE);
      expect(reply).not.toContain("didn't send");
    } else {
      expect(afterCall).toContain("text them the summary yourself");
      expect(reply).toContain("A reply didn't send");
    }
    // The after-call text's entry links to its saved row, as a scheduled one's does.
    const [entry] = await entries();
    expect(entry).toMatchObject({ status: "failed", messageId: (await outbound())[0]!.id });
  });
});

/** A blast to Mara with the words on the first file and `files - 1` more after it. */
async function twoFileBlast(files = 2): Promise<{ id: string }> {
  const all = [["team.jpg", "image/jpeg"], ["tour.mp4", "video/mp4"], ["notes.pdf", "application/pdf"]] as const;
  const draft = await draftBlast(t.db, { media: t.media }, {
    author: "Yanni", body: "News from the team", named: "Mara", now,
    files: all.slice(0, files).map(([name, contentType]) => ({ name, contentType, bytes: new Uint8Array([1, 2, 3]) })),
  });
  const result = await sendBlast(t.db, { media: t.media, sendblue: t.sendblue, routing: { appEnv: "production", devNumbers: [] }, allowedNumbers: ["*"] } as Parameters<typeof sendBlast>[1], draft.id, now);
  expect(result).toMatchObject({ ok: true, queued: 1 });
  return { id: draft.id };
}
/** Fails the nth send from now on, once. */
function failNth(nth: number, error: Error) {
  const send = t.sendblue.sendMessage.bind(t.sendblue);
  let n = 0;
  t.sendblue.sendMessage = async (input) => {
    if (++n !== nth) return send(input);
    t.sendblue.calls.push({ kind: "send", ...input, at: performance.now() });
    throw error;
  };
}

describe("a text with several files (F6, F7)", () => {
  it.each(BOTH)("T19: the second file fails ($how): the first is saved as sent, the second as it is, the entry fails, and the blast page says so", async ({ how, error }) => {
    await twoFileBlast();
    failNth(2, error);
    await tick();
    const rows = await outbound();
    expect(rows.map((r) => r.status)).toEqual(["QUEUED", how === "refused" ? "SEND_FAILED" : "SEND_UNKNOWN"]);
    expect(rows[1]).toMatchObject({ mediaUrl: expect.stringContaining("tour.mp4"), error: error.message });
    const [entry] = await entries();
    expect(entry).toMatchObject({ status: "failed", messageId: rows[0]!.id });
    // T18: its first text arrived, so the Schedule tab still shows it as sent.
    expect(await tab("schedule")).toContain("<span>Text sent</span><span>News from the team</span>");
    const html = blastView(await blastLines(t.db), "Yanni").replaceAll("&#39;", "'");
    if (how === "refused") {
      expect(html).toContain("Didn't reach Mara");
      expect(html).not.toContain(MAY_HAVE_GONE);
    } else {
      expect(html).toContain(MAY_HAVE_GONE);
      expect(html).toContain("Mara");
      expect(html).not.toContain("Didn't reach");
    }
  });

  it("T20: a file that went but couldn't be saved isn't reported as unsent, and the next file still goes", async () => {
    await twoFileBlast(3);
    await whileFailing("INSERT", "NEW.media_url LIKE '%tour.mp4'", () => tick());
    expect(t.sendblue.sends).toHaveLength(3);
    expect((await outbound()).map((r) => [r.status, r.mediaUrl?.split("/").at(-1)])).toEqual([["QUEUED", "team.jpg"], ["QUEUED", "notes.pdf"]]);
    expect((await entries())[0]).toMatchObject({ status: "sent" });
    expect((await blastLines(t.db))[0]!.failures).toEqual([]);
  });
});

describe("a send told apart from its save (F7, F8)", () => {
  it("T21: a command's reply that went but couldn't be saved leaves no unknown row", async () => {
    await whileFailing("INSERT", "NEW.direction = 'outbound' AND NEW.status = 'QUEUED'", () => texts("stop"));
    expect(sends()).toHaveLength(1);
    expect(await outbound()).toEqual([]);
    const [inbound] = await t.db.select().from(messages).where(and(eq(messages.contactNumber, ME), eq(messages.content, "stop")));
    expect(inbound).toMatchObject({ status: "REPLIED_WITH_ERRORS", error: expect.stringContaining("record reply") });
  });

  it("T22: a database error before the send: nothing goes, and the reply is saved as failed, not unknown", async () => {
    await whileFailing("UPDATE", "NEW.timings ? 'reply_sending_at' AND NOT OLD.timings ? 'reply_sending_at'", () => texts("hello"));
    expect(sends()).toEqual([]);
    expect((await outbound()).map((r) => r.status)).toEqual(["SEND_FAILED"]);
  });
});

describe("the real client, through the app (F9, answer 1, the first plan's missing tests)", () => {
  it("T24: a refused connection is tried again and one text is saved; three in a row is failed, with one alert", async () => {
    const once = realClient(refusedConnection());
    await start({ sendblue: once.client });
    await texts("hello");
    expect(once.sent).toHaveLength(2);
    expect((await outbound()).map((r) => r.status)).toEqual(["QUEUED"]);
    expect(await failureAlerts()).toEqual([]);

    const never = realClient(refusedConnection(), refusedConnection(), refusedConnection());
    await start({ sendblue: never.client });
    await texts("hello");
    expect(never.sent).toHaveLength(3);
    expect((await outbound()).map((r) => r.status)).toEqual(["SEND_FAILED"]);
    expect(await failureAlerts()).toHaveLength(1);
  });

  it.each([
    { how: "a timeout", next: timeout(), status: "SEND_UNKNOWN" },
    { how: "HTTP 500", next: answer(500, { status: "ERROR" }), status: "SEND_UNKNOWN" },
    { how: "HTTP 200 with a page instead of an answer", next: answer(200, "<html>Bad gateway</html>"), status: "SEND_UNKNOWN" },
    { how: "OPTED_OUT", next: answer(400, { status: "ERROR", error_key: "OPTED_OUT" }), status: "SEND_FAILED" },
    { how: "a connection that timed out while opening", next: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) }), status: "SEND_FAILED" },
  ])("T25: $how is one call, saved as $status", async ({ next, status }) => {
    const { client, sent } = realClient(next);
    await start({ sendblue: client });
    await texts("hello");
    expect(sent).toHaveLength(1);
    expect((await outbound()).map((r) => r.status)).toEqual([status]);
  });

  it("T26: a holding text is tried again after a refused connection; after a timeout it isn't, and the reply still goes", async () => {
    const file = { media_url: "https://cdn.sendblue.test/v/set.mov" };
    const video = async () => ({ bytes: new Uint8Array([0, 0, 0]), contentType: "video/quicktime" });
    const again = realClient(refusedConnection());
    await start({ sendblue: again.client, holdingAfterMs: 0, fetchMedia: video });
    await texts("", 1, file);
    expect(again.sent.map((s) => s.content)).toEqual([STATUS_TEXTS.watching, STATUS_TEXTS.watching, "Got it."]);

    const once = realClient(timeout());
    await start({ sendblue: once.client, holdingAfterMs: 0, fetchMedia: video });
    await texts("", 1, file);
    expect(once.sent.map((s) => s.content)).toEqual([STATUS_TEXTS.watching, "Got it."]);
    expect((await outbound()).map((r) => [r.content, r.status])).toEqual([["Got it.", "QUEUED"]]);
  });

  it("T30: a jump's log line, through the deleted-number check, survives one refused connection", async () => {
    const { client, sent } = realClient(refusedConnection());
    const jumper = createJumper({ db: t.db, log: silent, sendblue: onlyToTesters(t.db, client), dispatcher: { tickTester: async () => {} }, now: () => now });
    await (await jumper.start({ contact: ME, text: "jump 3h", handle: "jump-1" }))!.done;
    expect(sent).toHaveLength(2);
    expect(sent[1]!.content).toBe(sent[0]!.content);
    expect(sent[1]!.content).toContain("⏩");
  });
});

describe("an unknown text afterwards (the first plan's missing tests)", () => {
  it("T27: a delivery update for another text leaves it alone", async () => {
    await texts("hello");
    now = later(now, 10);
    await failedCheckin(UNKNOWN);
    const [reply] = await outbound();
    await postWebhook(t, inboundEvent({ is_outbound: true, status: "DELIVERED", message_handle: reply!.sendblueHandle }));
    expect((await outbound()).map((r) => r.status)).toEqual(["DELIVERED", "SEND_UNKNOWN"]);
  });

  it("T28: it isn't sent again, doesn't count as unanswered, and the next planned text still goes", async () => {
    await startedText(t.db, tester, later(now, -120));
    await startedText(t.db, tester, later(now, -60));
    await failedCheckin(UNKNOWN);
    await tick();
    expect(sends()).toEqual([WORDS]);
    now = later(now, 30);
    await checkin("Third time lucky?");
    await tick();
    expect(sends()).toEqual([WORDS, "Third time lucky?"]);
  });

  it("T28b: nor is it counted when a founder's request runs out of time and they're told why", async () => {
    await (await CAPABILITIES.plan_request!.prepare(ctx(), { what: "Ask what makes mornings hard", when: "naturally", too_late_after: `${TUE} 14:00` })).apply();
    await startedText(t.db, tester, later(now, -120));
    await startedText(t.db, tester, later(now, -60));
    await failedCheckin(UNKNOWN);
    await createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] }).tickTester(await me(), at(TUE, "14:05"));
    expect((await lines("coach")).join("\n")).toContain("Didn't go out in time (no fitting text came up)");
  });
});

describe("a founder's request or a next step carried by a text that didn't clearly arrive (answer 4)", () => {
  const dayKeeper = () => createDayKeeper({ db: t.db, log: silent, allowedNumbers: [ME] });

  it("4a: a scheduled text that fails hands the request back", async () => {
    const r = await request("morning");
    await kickoff();
    model.script(marksDone(r), sendIt("Morning! What makes mornings hard?"));
    fail(REFUSED);
    await tick(0, { morning: true });
    expect(sends()).toHaveLength(1);
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "pending" });
    // Nothing says "the app stopped while sending it" a quarter of an hour later: it didn't.
    await dayKeeper().tickTester(await me(), later(now, 20));
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "pending" });
    expect((await lines("coach")).join("\n")).not.toContain("the app stopped");
  });

  it("4b: a scheduled text with an unknown outcome closes the request with the agreed words", async () => {
    const r = await request("morning");
    await kickoff();
    model.script(marksDone(r), sendIt("Morning! What makes mornings hard?"));
    fail(UNKNOWN);
    await tick(0, { morning: true });
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "done", messageId: (await outbound())[0]!.id });
    expect((await lines("coach")).join("\n")).toContain(MAY_HAVE_GONE);
    expect(await tab("console")).toContain("May not have sent");
  });

  it("4c: a reply with an unknown outcome closes the request and cancels its own text, so they aren't asked twice", async () => {
    const r = await request("own_text");
    // A founder entry with no request behind it rides in the reply too.
    await checkin(undefined, { createdBy: "founder", purpose: "Take back: the early walk", exactText: undefined });
    model.script(marksDone(r), "Hey! What makes mornings hard?");
    fail(UNKNOWN);
    await texts("morning");
    works();
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "done", messageId: (await outbound())[0]!.id });
    expect((await lines("coach")).join("\n")).toContain(MAY_HAVE_GONE);
    expect((await entries()).map((e) => e.status)).toEqual(["cancelled", "cancelled"]);
    await halfAnHourOn();
    expect(sends()).toHaveLength(1);
  });

  it("4d: a next step's own text that fails leaves it not raised", async () => {
    const s = await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    fail(REFUSED);
    await tick();
    expect(await suggestionRow(s.id)).toMatchObject({ outcome: null, deliveredAt: null });
  });

  it("4e: a next step's own approved text with an unknown outcome counts as raised, so it isn't raised twice", async () => {
    const s = await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    fail(UNKNOWN);
    await tick();
    expect(await suggestionRow(s.id)).toMatchObject({ outcome: "delivered" });
  });

  it("a connection that never opened hands the request back and leaves its own text to try, once", async () => {
    const r = await request("own_text");
    model.script(marksDone(r), "Hey! What makes mornings hard?");
    fail(NOT_SENT);
    await texts("morning");
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "pending" });
    expect((await entries())[0]).toMatchObject({ status: "pending" });
    await halfAnHourOn();
    expect(sends()).toEqual(["Hey! What makes mornings hard?", "One more try!"]);
  });
});

describe("a request that goes back to pending never loops (the condition on answer 4)", () => {
  it("T32: refused in the morning text: ticks send nothing more, their text gets one reply, and the founders hear once", async () => {
    const r = await request("morning");
    await kickoff();
    model.script(marksDone(r), sendIt("Morning! What makes mornings hard?"));
    fail(REFUSED);
    await tick(0, { morning: true });
    await halfAnHourOn({ morning: true });
    expect(sends()).toHaveLength(1);
    await texts("are you there?", 5);
    await halfAnHourOn({ morning: true });
    expect(sends()).toEqual(["Morning! What makes mornings hard?", "Got it."]);
    expect(await failureAlerts()).toHaveLength(1);
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "pending" });
  });

  it("T33: refused in a reply while its own text waits: that text is cancelled, not refused too; the next reply that gets through closes it", async () => {
    const r = await request("own_text");
    model.script(marksDone(r), "Hey! What makes mornings hard?");
    fail(REFUSED);
    await texts("morning");
    await halfAnHourOn();
    expect(sends()).toHaveLength(1);
    expect(await failureAlerts()).toHaveLength(1);
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "pending" });
    expect((await entries())[0]).toMatchObject({ status: "cancelled" });

    works();
    model.script(marksDone(r), "There you are. What makes mornings hard?");
    await texts("back now", 5);
    expect(await requestRow(r.id)).toMatchObject({ requestStatus: "done" });
    expect(sends()).toHaveLength(2);
  });

  it("T34: a next step's own text that's refused goes once, the founders hear once, and it's still not raised", async () => {
    const s = await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    fail(REFUSED);
    await tick();
    await halfAnHourOn();
    works();
    await texts("evenings are hard");
    await halfAnHourOn();
    expect(sends()).toEqual(["How about reading right after dinner?", "Got it."]);
    expect(await failureAlerts()).toHaveLength(1);
    expect(await suggestionRow(s.id)).toMatchObject({ outcome: null });
  });
});

/** A planner that does what its portrait asks: plans today's kickoff a quarter of an hour on, whenever it's listed as not planned yet. */
class KickoffPlanner extends FakeClaudeModel {
  /** How many passes were told the kickoff is still to plan. */
  asked = 0;
  override async create(req: Parameters<FakeClaudeModel["create"]>[0]) {
    const open = new RegExp(`- kickoff \\[rule_id [0-9a-f-]+, need_date ${TUE}\\]`).test(JSON.stringify(req.system));
    if (open && req.messages.length === 1) {
      this.asked++;
      this.script({ tools: [{ name: "add_wakeup", input: { due_at: `${TUE}T${localClock(later(now, 15), TZ)}`, purpose: "Morning kickoff", why: "their rule", rule_id: "kickoff", need_date: TUE, reason: "their rule calls for it" } }] });
    }
    return super.create(req);
  }
}

describe("a scheduled text that may have arrived isn't planned or given again (the second review)", () => {
  it.each(BOTH)("T35: a kickoff ($how), then a planning run while its window is open", async ({ how, error }) => {
    await syncRuleDefaults(t.db);
    await copyRulesForTester(t.db, tester.id);
    const planner = new KickoffPlanner("Planned.");
    now = at(TUE, "09:05");
    await tick(0, { planner });
    expect(planner.asked).toBe(1);

    fail(error);
    model.script(sendIt("Morning! Ten pages tonight."));
    await tick(16, { planner });
    works();
    expect((await outbound()).map((m) => m.status)).toEqual([how === "refused" ? "SEND_FAILED" : "SEND_UNKNOWN"]);

    // Their plan changes, so a planning run starts a few minutes later.
    await onAccountabilityChange(t.db, tester.id, now);
    model.script(sendIt("Morning again!"));
    for (let i = 0; i < 10; i++) await tick(4, { planner });
    // The run did happen, and was shown the kickoff only if they surely don't have it.
    expect((await me()).reviewQueuedAt).toBeNull();
    expect(planner.asked).toBe(how === "refused" ? 2 : 1);
    expect(sends()).toEqual(how === "refused" ? ["Morning! Ten pages tonight.", "Morning again!"] : ["Morning! Ten pages tonight."]);
  });

  it.each(BOTH)("T36: the Sunday recap ($how): given if it may have arrived, still to give if it didn't", async ({ how, error }) => {
    const SUN = "2026-11-08";
    for (const date of ["2026-11-05", "2026-11-06", "2026-11-07"]) await seedJudgedStep(t.db, tester, committed, date, "kept");
    await syncRuleDefaults(t.db);
    await copyRulesForTester(t.db, tester.id);
    const ruleId = (await rulesWithKeys(t.db, tester.id)).find((r) => r.key === "week_lookback")!.id;
    now = at(SUN, "18:00");
    await checkin(undefined, { purpose: "Week recap", exactText: undefined, ruleId, needDate: SUN });
    model.script(sendIt("Your week: three for three."));
    fail(error);
    await tick(0);
    works();
    expect(sends()).toEqual(["Your week: three for three."]);
    expect(await sheet(later(now, 1))).toContain(how === "refused" ? "Recap: not given yet" : "Recap: given today");

    // Not in a reply...
    model.script({ tools: [{ name: "record_week_recap", input: { summary: "Three steps kept" } }] }, "Good to hear.");
    await texts("hey, home now", 5);
    expect(shown()).toContain(how === "refused" ? "your text now gives the recap" : "already given today");
    // ...and not as a text of its own.
    now = later(now, 30);
    await checkin(undefined, { purpose: "Week recap", exactText: undefined, ruleId, needDate: SUN });
    model.script(sendIt("Your week again!"));
    await tick();
    expect(sends()).toEqual(["Your week: three for three.", "Good to hear."]);
  });

  it.each(BOTH)("T37: a step's own text ($how): the step is only short of a text if they surely didn't get it", async ({ how, error }) => {
    const step = await seedStep(t.db, tester, committed, TUE, ["12:30"], "Read at lunch");
    now = at(TUE, "12:20");
    await checkin(undefined, { pointers: [{ kind: "memory_entry", ref: entryRef(step.id).replace(/^e:/, "").slice(0, 8) }] });
    fail(error);
    const planner = new FakeClaudeModel("Nothing to plan.");
    await tick(0, { planner });
    works();
    await tick(15, { planner });
    const unmet = (await t.db.select().from(consoleMessages).where(eq(consoleMessages.topic, "need_unmet"))).filter((a) => a.body.startsWith("Rhythm need"));
    expect(unmet).toHaveLength(how === "refused" ? 1 : 0);
    if (how === "unknown") expect(planner.requests).toEqual([]);
  });

  it("T38: it's the text that decides, not how the entry ended: words that went with a file that didn't still close a reflection", async () => {
    await seedJudgedStep(t.db, tester, committed, TUE, "kept");
    now = at(TUE, "19:35");
    await twoFileBlast();
    failNth(2, REFUSED);
    await tick();
    expect((await entries())[0]).toMatchObject({ status: "failed" });
    expect((await loadCoachState(t.db, await me(), { now: later(now, 1), isFirstText: false })).reflection).toMatchObject({ open: false, closedBy: "started" });
  });
});

describe("a next step's card (the second review)", () => {
  it.each(BOTH)("T39: says what's known in the chat, under Waiting on the tester and on the Progress tab ($how)", async ({ how, error, label }) => {
    await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    fail(error);
    await tick();
    const cards = (html: string) => html.split(/(?=<div [^>]*class="event)/).filter((c) => c.includes("<b>Next step</b>"));
    const shownCards = [...cards(await tab("console")), ...cards(await tab("progress"))];
    expect(shownCards).toHaveLength(3);
    for (const card of shownCards) {
      expect(card).toContain(`<span class="chip warn">${label}</span>`);
      expect(card).toContain(how === "refused" ? "Approved" : "Raised");
      expect(card).not.toMatch(/delivered/);
    }
  });

  it("T39c: once it's queued again, the text that didn't send is history", async () => {
    const s = await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    fail(REFUSED);
    await tick();
    now = later(now, 10);
    await checkin(undefined, { createdBy: "founder", createdByRef: `suggestion:${s.id}`, dueAt: later(now, 60) });
    expect(await tab("progress")).not.toContain("didn't send");
  });

  it("T39b: one that went says delivered, as before", async () => {
    await nextStep("now");
    model.script(sendIt("How about reading right after dinner?"));
    await tick();
    const html = await tab("console");
    expect(html).toContain("delivered Nov 3");
    expect(html).not.toMatch(/didn't send|may not have sent/);
  });
});
