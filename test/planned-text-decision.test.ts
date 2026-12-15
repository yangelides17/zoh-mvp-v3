/**
 * #354: a planned text goes out only when ZOH decides to send it, and only the text it hands over.
 * Every case runs the real path: dispatcher tick → wake-up → the coach (a scripted model) → send.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { FakeClaudeModel, makeDb, noopDayKeeper, type FakeStep } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { consoleMessages, messages, plans, scheduleEntries, scheduleEvents, testers, type ScheduleEntry, type Tester } from "../src/db/schema.js";
import { addEntry, type AddEntryInput } from "../src/schedule/store.js";
import { createCoach, NO_DECISION_NOTE } from "../src/coach/coach.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { NO_CLEAR_DECISION } from "../src/schedule/planned.js";
import { createWakeUpFn } from "../src/schedule/wakeup.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";

let db: Db;
let tester: Tester;
let model: FakeClaudeModel;
let sent: string[];
const now = new Date("2026-12-01T14:00:00Z"); // Tue 9 am ET

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

const send = (text: string, alongside?: string): FakeStep => ({ tools: [{ name: "send_this_text", input: { text } }], ...(alongside ? { text: alongside } : {}) });
const skip = (reason: string): FakeStep => ({ tools: [{ name: "skip_this_text", input: { reason } }] });
const move = (new_time: string): FakeStep => ({ tools: [{ name: "move_this_text", input: { new_time, reason: "they're in a meeting" } }] });

function entryInput(overrides: Partial<AddEntryInput> = {}): AddEntryInput {
  return {
    testerId: tester.id,
    dueAt: new Date(now.getTime() - 60_000),
    tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
    purpose: "Morning kickoff",
    why: "It's a step day",
    createdBy: "planner",
    reason: "Nightly run",
    now: new Date(now.getTime() - 2 * 60 * 60_000),
    ...overrides,
  };
}

async function add(overrides: Partial<AddEntryInput> = {}): Promise<ScheduleEntry> {
  const added = await addEntry(db, entryInput(overrides));
  if (!("entry" in added)) throw new Error(`entry not added: ${JSON.stringify(added)}`);
  return added.entry;
}

/** One dispatcher tick with the real wake-up and coach. */
async function tick(at = now): Promise<void> {
  const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
  const sendblue = {
    sendMessage: async (m: { content: string }) => {
      sent.push(m.content);
      return { messageHandle: `handle-${sent.length}`, status: "QUEUED", raw: {} };
    },
  } as unknown as SendblueClient;
  const d = createDispatcher({ db, log, sendblue, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => at, wakeUp: createWakeUpFn({ db, log, replier: coach }) });
  await d.tickTester(tester, at);
}

const entryNow = async (id: string) => (await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, id)))[0]!;
const woke = async (id: string) => (await db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, id))).filter((e) => e.kind === "woke").length;
const alerts = async () => (await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id))).filter((m) => m.kind === "alert").map((m) => m.body ?? "");
/** The words the model was given for a call: the notes and the status sheet, not the fixed instructions. */
const given = (call = 0) => JSON.stringify(model.requests[call]!.messages);

beforeEach(async () => {
  ({ db } = await makeDb());
  model = new FakeClaudeModel("I'm skipping this one. Alex already sent his pitch at 3:40, so a text now would add nothing.");
  sent = [];
  [tester] = await db.insert(testers).values({
    phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed", phase: "active",
    goalSlug: "reading", consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning() as [Tester];
  await db.insert(plans).values({
    testerId: tester.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"], proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date("2026-11-30T20:00:00Z") });
});

describe("ZOH's decision is what happens (#354)", () => {
  it("decides quiet: no text, the entry is skipped with ZOH's reason, and nothing is tried again", async () => {
    const entry = await add({ purpose: "Check-in before the 2 PM step", wrongIf: "He already sent his pages" });
    model.script(skip("He sent the pages at 10 and we talked it through"));
    await tick();
    await tick(new Date(now.getTime() + 5 * 60_000));

    expect(sent).toEqual([]);
    const after = await entryNow(entry.id);
    expect(after.status).toBe("skipped");
    expect(after.outcome).toContain("He sent the pages at 10 and we talked it through");
    expect(await woke(entry.id)).toBe(1);
    expect(model.requests).toHaveLength(1);
    expect(await alerts()).toEqual([]);
  });

  it("a skip explanation written as a text, in any wording, never reaches them", async () => {
    const entry = await add();
    // The two texts delivered on staging, Dec 7.
    model.script(
      "I’m skipping this one. Alex already sent his pitch at 3:40, and I confirmed the 6 PM check-in was cancelled, so a text now would add nothing.",
      "I'm skipping this check-in. The slide is already in and counted, and you asked for kickoff texts only.",
    );
    await tick();

    expect(sent).toEqual([]);
    expect(model.requests).toHaveLength(2);
    expect(given(1)).toContain(NO_DECISION_NOTE);
    const after = await entryNow(entry.id);
    expect(after.status).toBe("skipped");
    expect(after.outcome).toContain(NO_CLEAR_DECISION);
  });

  it("reasoning written before the send stays behind: only the handed-over text arrives", async () => {
    await add({ purpose: "Remind Alex to open his FocusDock draft", testerAsked: true, createdBy: "coach" });
    model.script(send("Hey Alex, it's 2. Time to open your FocusDock draft 📂", "Their reminder: open the FocusDock draft. Today's step is already done, so I'll keep it exactly what they asked for."));
    await tick();
    expect(sent).toEqual(["Hey Alex, it's 2. Time to open your FocusDock draft 📂"]);
  });

  it("an empty answer twice is quiet, not a failure: one extra call, skipped, founders alerted", async () => {
    const entry = await add({ purpose: "Ask how the slide went" });
    model.script("", "");
    await tick();
    await tick(new Date(now.getTime() + 5 * 60_000));

    expect(sent).toEqual([]);
    expect(model.requests).toHaveLength(2);
    const after = await entryNow(entry.id);
    expect(after.status).toBe("skipped");
    expect(after.outcome).toContain(NO_CLEAR_DECISION);
    expect(await woke(entry.id)).toBe(1);
    expect((await alerts()).join("\n")).toContain("Ask how the slide went");
  });

  it("no clear decision alerts the founders for a reminder they asked for too", async () => {
    await add({ purpose: "Remind Alex to open his FocusDock draft", testerAsked: true, createdBy: "coach" });
    model.script("Their reminder is due.", "Hey Alex, it's 2. Time to open your draft.");
    await tick();
    expect(sent).toEqual([]);
    expect((await alerts()).join("\n")).toContain("Remind Alex to open his FocusDock draft");
  });

  it("a text written plainly first, then handed over after the note, goes out once", async () => {
    await add();
    model.script("Morning Alex! 10 pages at 2?", send("Morning Alex! 10 pages at 2?"));
    await tick();
    expect(sent).toEqual(["Morning Alex! 10 pages at 2?"]);
    expect(await alerts()).toEqual([]);
  });

  it("a send beside a save that was refused isn't sent as written; ZOH decides again", async () => {
    await add();
    model.script(
      { tools: [{ name: "set_today_step", input: {} }, { name: "send_this_text", input: { text: "Today's step is now the 5-minute version." } }] },
      send("Morning Alex! 10 pages at 2, same as planned."),
    );
    await tick();
    expect(sent).toEqual(["Morning Alex! 10 pages at 2, same as planned."]);
  });

  it("a decision on its last turn still acts, after turns spent on something else", async () => {
    await add();
    const save = { tools: [{ name: "set_today_step", input: {} }] };
    model.script(save, save, send("Morning Alex! 10 pages at 2?"));
    await tick();
    expect(sent).toEqual(["Morning Alex! 10 pages at 2?"]);
    // Every call was offered the decision, the last one included.
    for (const r of model.requests) expect(r.tools.map((x) => x.name)).toEqual(expect.arrayContaining(["send_this_text", "skip_this_text", "move_this_text"]));
    expect(model.requests.every((r) => r.toolChoice !== "none")).toBe(true);
  });

  it("two decisions in one answer count as none", async () => {
    const entry = await add();
    model.script(
      { tools: [{ name: "send_this_text", input: { text: "Morning!" } }, { name: "skip_this_text", input: { reason: "covered" } }] },
      { tools: [{ name: "send_this_text", input: { text: "Morning!" } }, { name: "skip_this_text", input: { reason: "covered" } }] },
      { tools: [{ name: "send_this_text", input: { text: "Morning!" } }, { name: "skip_this_text", input: { reason: "covered" } }] },
      { tools: [{ name: "send_this_text", input: { text: "Morning!" } }, { name: "skip_this_text", input: { reason: "covered" } }] },
    );
    await tick();
    expect(sent).toEqual([]);
    expect((await entryNow(entry.id)).outcome).toContain(NO_CLEAR_DECISION);
  });

  it("a handed-over text with nothing in it isn't a send", async () => {
    await add();
    model.script(send("  "), send("Morning Alex! 10 pages at 2?"));
    await tick();
    expect(sent).toEqual(["Morning Alex! 10 pages at 2?"]);
  });
});

describe("what ZOH is told when a planned text is due (#354)", () => {
  it("an \"only if\" reminder with nothing new is never told to send as planned", async () => {
    await add({ purpose: "Check in about the pitch, only if no valid proof has been sent by 6 PM. Skip if sent.", why: "tester asked", testerAsked: true, createdBy: "coach" });
    model.script(skip("The pitch came in at 3:40"));
    await tick();
    expect(given()).toContain("only if no valid proof has been sent by 6 PM");
    expect(given()).not.toContain("send as planned");
  });

  it("two texts due together: ZOH sees the second one's condition and that they asked for it; a skip covers both", async () => {
    const checkin = await add({ purpose: "Check-in before the 2 PM step", wrongIf: "He moved the step" });
    const reminder = await add({ purpose: "Check in about the pitch at 6", wrongIf: "He already sent valid proof", testerAsked: true, createdBy: "coach", dueAt: new Date(now.getTime() - 30_000) });
    model.script(skip("The pages are in and talked through"));
    await tick();

    expect(given()).toContain("He already sent valid proof");
    expect(given()).toContain("they asked for this one");
    expect(sent).toEqual([]);
    expect((await entryNow(checkin.id)).status).toBe("skipped");
    expect((await entryNow(reminder.id)).status).toBe("skipped");
  });
});

describe("a reminder they asked for, afterwards (#354)", () => {
  const sheetAfter = async () => {
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    await coach.reply({ tester, turns: [{ role: "user", text: "hey" }], now: new Date(now.getTime() + 60 * 60_000) });
    return JSON.stringify(model.requests.at(-1)!.messages);
  };

  it("one ZOH chose to skip isn't later listed as a text that couldn't go out", async () => {
    await add({ purpose: "Check in about the pitch at 6", testerAsked: true, createdBy: "coach" });
    model.script(skip("The pitch came in at 3:40"));
    await tick();
    expect(await sheetAfter()).not.toContain("couldn't go out");
  });

  it("one with no clear decision still is", async () => {
    await add({ purpose: "Check in about the pitch at 6", testerAsked: true, createdBy: "coach" });
    model.script("", "");
    await tick();
    expect(await sheetAfter()).toContain("couldn't go out");
  });
});

describe("moving a planned text (#354)", () => {
  it("the new time is read in their time zone", async () => {
    const entry = await add();
    model.script(move("2026-12-01 15:00"));
    await tick();
    expect(sent).toEqual([]);
    const after = await entryNow(entry.id);
    expect(after.status).toBe("pending");
    expect(after.dueAt.toISOString()).toBe("2026-12-01T20:00:00.000Z"); // 3 pm Eastern
  });

  it("a time already past is refused back to ZOH, and its next decision is what happens", async () => {
    const entry = await add();
    model.script(move("2026-12-01 08:00"), send("Morning Alex! 10 pages at 2?"));
    await tick();
    expect(sent).toEqual(["Morning Alex! 10 pages at 2?"]);
    expect((await entryNow(entry.id)).status).toBe("sent");
    expect(given(1)).toContain("later than now");
  });

  it("a time that isn't one is refused too, never a silent drop", async () => {
    const entry = await add();
    model.script(move("after lunch"), move("sometime later"));
    await tick();
    expect(sent).toEqual([]);
    expect((await entryNow(entry.id)).outcome).toContain(NO_CLEAR_DECISION);
    expect(await alerts()).toHaveLength(1);
  });
});

describe("the first-step text (#354)", () => {
  it("still goes out as written: it's never a decision", async () => {
    const coach = createCoach({ db, model, checker: new FakeClaudeModel("SAFE") });
    model.script("Alex, welcome! Your step: 10 pages at 2.");
    expect(await coach.startText!({ tester, turns: [], now, moment: "after_call" })).toBe("Alex, welcome! Your step: 10 pages at 2.");
  });
});
