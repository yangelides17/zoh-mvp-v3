import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, noopDayKeeper } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  consoleMessages, messages, plans, scheduleEntries,
  testers, type Tester,
} from "../src/db/schema.js";
import { addRequest, requestRef } from "../src/console/requests.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import {
  createSendTextEntry,
  createOwnTextEntry,
  createAskNowEntry,
} from "../src/schedule/founder-entries.js";
import { createDispatcher, type DispatcherDeps, type WakeUpFn } from "../src/schedule/dispatcher.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

class FakeSendblue {
  sent: { number: string; content: string }[] = [];
  fail = false;
  async sendMessage(msg: { number: string; content: string }) {
    if (this.fail) throw new Error("send failed");
    this.sent.push(msg);
    return { messageHandle: `handle-${this.sent.length}`, status: "QUEUED", raw: {} };
  }
}

async function insertTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

describe("founder entries", () => {
  it("send_text creates an exact_text entry", async () => {
    const result = await createSendTextEntry(db, {
      tester,
      body: "Hey Alex, just checking in!",
      reason: "Founder wants to check in",
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
    if (!("entry" in result)) return;
    expect(result.entry.exactText).toBe("Hey Alex, just checking in!");
    expect(result.entry.createdBy).toBe("founder");
    expect(result.entry.status).toBe("pending");
  });

  it("send_text entry is dispatched verbatim (no model)", async () => {
    const sb = new FakeSendblue();
    const wakeUpCalls: unknown[] = [];
    const fakeWakeUp: WakeUpFn = async () => {
      wakeUpCalls.push(1);
      return { text: "Should not be called" };
    };

    await createSendTextEntry(db, {
      tester,
      body: "Hey Alex, just checking in!",
      reason: "test",
      now: baseNow,
    });

    // Let the entry become due (1 second in the future).
    const afterDue = new Date(baseNow.getTime() + 2000);
    const d = createDispatcher({
      db, log,
      sendblue: sb as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
      wakeUp: fakeWakeUp,
    });
    await d.tickTester(tester, afterDue);

    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Hey Alex, just checking in!");
    expect(wakeUpCalls).toHaveLength(0); // Wake-up was not called.
  });

  it("own_text creates an entry without exactText (wake-up writes it)", async () => {
    const result = await createOwnTextEntry(db, {
      tester,
      body: "Ask about their reading progress",
      reason: "Founder check-in",
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
    if (!("entry" in result)) return;
    expect(result.entry.exactText).toBeNull();
    expect(result.entry.purpose).toContain("Ask about their reading progress");
    expect(result.entry.createdBy).toBe("founder");
  });

  it("own_text entry goes through the wake-up", async () => {
    const sb = new FakeSendblue();
    let wakeUpCalled = false;
    const fakeWakeUp: WakeUpFn = async () => {
      wakeUpCalled = true;
      return { text: "Hey Alex! How's your reading going today?" };
    };

    await createOwnTextEntry(db, {
      tester,
      body: "Ask about reading progress",
      reason: "test",
      now: baseNow,
    });

    const afterDue = new Date(baseNow.getTime() + 2000);
    const d = createDispatcher({
      db, log,
      sendblue: sb as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
      wakeUp: fakeWakeUp,
    });
    await d.tickTester(tester, afterDue);

    expect(wakeUpCalled).toBe(true);
    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toContain("reading");
  });

  it("ask-now creates a due-now entry", async () => {
    const result = await createAskNowEntry(db, {
      tester,
      suggestionId: "suggestion-123",
      proposal: "Try a new reading spot this week",
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
    if (!("entry" in result)) return;
    expect(result.entry.purpose).toContain("Ask now");
    expect(result.entry.createdBy).toBe("founder");
  });

  it("blocked founder entry → retry → missed → alert", async () => {
    // Create a stopped tester.
    const stopped = await db.insert(testers).values({
      phone: "+19085550199",
      name: "Stopped",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      phase: "active",
      goalSlug: "reading",
      consentAt: new Date("2026-11-01T12:00:00Z"),
      contextStartedAt: new Date("2026-11-01T12:00:00Z"),
      stoppedAt: new Date("2026-11-20T12:00:00Z"),
    }).returning();
    await db.insert(plans).values({
      testerId: stopped[0]!.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Read", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
      proof: "photo", reason: "agreed",
    });

    const result = await createSendTextEntry(db, {
      tester: stopped[0]!,
      body: "Hey there!",
      reason: "test",
      now: baseNow,
    });
    if (!("entry" in result)) return;
    const entryId = result.entry.id;

    const d = createDispatcher({
      db, log,
      sendblue: new FakeSendblue() as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
    });

    // First tick: blocked by stopped.
    const tick1 = new Date(baseNow.getTime() + 2000);
    await d.tickTester(stopped[0]!, tick1);
    let [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, entryId));
    expect(entry!.status).toBe("pending");

    // Tick past too_late_at (end of next day's waking window, ~37h): missed.
    const pastTooLate = new Date(baseNow.getTime() + 48 * 60 * 60_000);
    await d.tickTester(stopped[0]!, pastTooLate);
    [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, entryId));
    expect(entry!.status).toBe("missed");
  });
});

describe("own_text request status follows the entry", () => {
  it("own_text entry sent → request shows done", async () => {
    // Create a request with delivery "own_text".
    const request = await addRequest(db, {
      testerId: tester.id, author: "Yanni",
      body: "Ask about reading progress", exact: false, sendNow: false,
      delivery: "own_text", at: baseNow,
    });

    // Create the entry with createdByRef linking to the request.
    await createOwnTextEntry(db, {
      tester,
      body: "Ask about reading progress",
      reason: `Founder request [${requestRef(request.id)}]`,
      now: baseNow,
      createdByRef: `request:${request.id}`,
    });

    // Dispatch with a fake wake-up.
    const sb = new FakeSendblue();
    const fakeWakeUp: WakeUpFn = async () => ({ text: "Hey Alex, how's the reading?" });
    const d = createDispatcher({
      db, log,
      sendblue: sb as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
      wakeUp: fakeWakeUp,
    });
    await d.tickTester(tester, new Date(baseNow.getTime() + 2000));

    expect(sb.sent).toHaveLength(1);
    // The request is closed.
    const [row] = await db.select().from(consoleMessages).where(eq(consoleMessages.id, request.id));
    expect(row!.requestStatus).toBe("done");
  });

  it("own_text entry missed → request shows cancelled", async () => {
    // Create a stopped tester for the miss scenario.
    const [stopped] = await db.insert(testers).values({
      phone: "+19085550198",
      name: "Missed",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      phase: "active",
      goalSlug: "reading",
      consentAt: new Date("2026-11-01T12:00:00Z"),
      contextStartedAt: new Date("2026-11-01T12:00:00Z"),
      stoppedAt: new Date("2026-11-20T12:00:00Z"),
    }).returning();
    await db.insert(plans).values({
      testerId: stopped!.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Read", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
      proof: "photo", reason: "agreed",
    });

    const request = await addRequest(db, {
      testerId: stopped!.id, author: "Yanni",
      body: "Ask about their day", exact: false, sendNow: false,
      delivery: "own_text", at: baseNow,
    });

    await createOwnTextEntry(db, {
      tester: stopped!,
      body: "Ask about their day",
      reason: `Founder request [${requestRef(request.id)}]`,
      now: baseNow,
      createdByRef: `request:${request.id}`,
    });

    const d = createDispatcher({
      db, log,
      sendblue: new FakeSendblue() as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
      wakeUp: async () => ({ text: "Hey!" }),
    });

    // Tick past too_late_at: entry missed.
    await d.tickTester(stopped!, new Date(baseNow.getTime() + 48 * 60 * 60_000));

    const [row] = await db.select().from(consoleMessages).where(eq(consoleMessages.id, request.id));
    expect(row!.requestStatus).toBe("cancelled");
  });

  it("own_text entry the wake-up skips → request shows cancelled, not pending forever", async () => {
    const request = await addRequest(db, {
      testerId: tester.id, author: "Yanni",
      body: "Ask about reading progress", exact: false, sendNow: false,
      delivery: "own_text", at: baseNow,
    });
    await createOwnTextEntry(db, {
      tester, body: "Ask about reading progress", reason: `Founder request [${requestRef(request.id)}]`,
      now: baseNow, createdByRef: `request:${request.id}`,
    });
    const sb = new FakeSendblue();
    const d = createDispatcher({
      db, log, sendblue: sb as unknown as SendblueClient, allowedNumbers: ["*"], dayKeeper: noopDayKeeper,
      wakeUp: async () => null,
    });
    await d.tickTester(tester, new Date(baseNow.getTime() + 2000));

    expect(sb.sent).toHaveLength(0);
    const [row] = await db.select().from(consoleMessages).where(eq(consoleMessages.id, request.id));
    expect(row!.requestStatus).toBe("cancelled");
  });
});

describe("mid-conversation (10 min): founder texts in ZOH's words wait for the chat to settle", () => {
  async function texted(minutesAgo: number) {
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone, content: "just texted",
      createdAt: new Date(baseNow.getTime() - minutesAgo * 60_000), sentAt: new Date(baseNow.getTime() - minutesAgo * 60_000),
    });
  }
  function dispatcher(sb: FakeSendblue) {
    return createDispatcher({
      db, log, sendblue: sb as unknown as SendblueClient, allowedNumbers: ["*"], dayKeeper: noopDayKeeper,
      wakeUp: async () => ({ text: "In ZOH's words" }),
    });
  }

  it("an own_text entry waits while they texted 5 min ago, then goes once 10 min have passed", async () => {
    await texted(5);
    await createOwnTextEntry(db, { tester, body: "Ask about the book", reason: "Founder request", now: baseNow });
    const sb = new FakeSendblue();
    const d = dispatcher(sb);

    await d.tickTester(tester, new Date(baseNow.getTime() + 2000));
    expect(sb.sent).toHaveLength(0);
    const [held] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(held!.status).toBe("pending");

    await d.tickTester(tester, new Date(baseNow.getTime() + 6 * 60_000));
    expect(sb.sent.map((s) => s.content)).toEqual(["In ZOH's words"]);
  });

  it("a word-for-word founder text isn't held by it (only the 2-min reply check applies)", async () => {
    await texted(5);
    await createSendTextEntry(db, { tester, body: "Exact words", reason: "Founder send_text", now: baseNow });
    const sb = new FakeSendblue();
    await dispatcher(sb).tickTester(tester, new Date(baseNow.getTime() + 2000));
    expect(sb.sent.map((s) => s.content)).toEqual(["Exact words"]);
  });
});
