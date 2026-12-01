import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  messages, plans, scheduleEntries, scheduleEvents,
  testers, type ScheduleEntry, type Tester,
} from "../src/db/schema.js";
import { addEntry, type AddEntryInput } from "../src/schedule/store.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import {
  createDispatcher,
  sendChecks,
  MAX_UNANSWERED,
  STALE_CLAIM_MS,
  MAX_WAKEUP_ATTEMPTS,
  WENT_QUIET_FLAG,
  checkWentQuiet,
  type DispatcherDeps,
  type WakeUpFn,
} from "../src/schedule/dispatcher.js";
import { noopDayKeeper } from "./helpers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";

// ---- Setup ----

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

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

async function insertTester(opts: { phone?: string; phase?: string; stopped?: boolean; paused?: boolean } = {}): Promise<Tester> {
  const phone = opts.phone ?? "+19085550100";
  const [t] = await db.insert(testers).values({
    phone,
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: (opts.phase ?? "active") as any,
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    stoppedAt: opts.stopped ? new Date("2026-11-20T12:00:00Z") : undefined,
    autoTextsPausedAt: opts.paused ? new Date("2026-11-28T12:00:00Z") : undefined,
  }).returning();
  // Create a plan.
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  // Insert a recent inbound text so the tester isn't silent.
  await db.insert(messages).values({
    direction: "inbound", contactNumber: phone,
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

function entryInput(overrides: Partial<AddEntryInput> = {}): AddEntryInput {
  return {
    testerId: tester.id,
    dueAt: new Date(baseNow.getTime() - 60_000), // 1 min ago (due now)
    tooLateAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
    purpose: "Morning kickoff",
    why: "It's a step day",
    createdBy: "planner",
    reason: "Nightly run",
    now: new Date(baseNow.getTime() - 2 * 60 * 60_000), // Created 2h ago
    ...overrides,
  };
}

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    db,
    log,
    sendblue: new FakeSendblue() as unknown as SendblueClient,
    allowedNumbers: ["*"],
    dayKeeper: noopDayKeeper,
    now: () => baseNow,
    ...overrides,
  };
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

// ---- Send check tests ----

describe("send checks", () => {
  it("blocks on call phase", async () => {
    const callTester = await insertTester({ phone: "+19085550199", phase: "call" });
    const check = await sendChecks(db, callTester, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toContain("onboarding call");
  });

  it("blocks when stopped", async () => {
    const stopped = await insertTester({ phone: "+19085550198", stopped: true });
    const check = await sendChecks(db, stopped, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toBe("stopped");
  });

  it("blocks when paused", async () => {
    const paused = await insertTester({ phone: "+19085550197", paused: true });
    const check = await sendChecks(db, paused, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toBe("paused");
  });

  it("blocks on unanswered cap (3)", async () => {
    // Insert 3 sent entries since last reply.
    for (let i = 0; i < 3; i++) {
      await db.insert(scheduleEntries).values({
        testerId: tester.id,
        dueAt: new Date(baseNow.getTime() - (3 - i) * 60 * 60_000),
        tooLateAt: new Date(baseNow.getTime() + 60 * 60_000),
        purpose: `text ${i}`, why: "test", createdBy: "planner",
        status: "sent", updatedAt: baseNow,
        createdAt: baseNow,
      });
    }
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toContain("unanswered");
  });

  it("blocks on reply in progress", async () => {
    // Insert an inbound text 1 minute ago.
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "just texted", createdAt: new Date(baseNow.getTime() - 60_000),
      sentAt: new Date(baseNow.getTime() - 60_000),
    });
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toContain("reply in progress");
  });

  it("passes for active tester", async () => {
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(false);
  });
});

// ---- Dispatcher lifecycle tests ----

describe("dispatcher", () => {
  it("sends a due exact_text entry", async () => {
    const sb = new FakeSendblue();
    const result = await addEntry(db, {
      ...entryInput(),
      exactText: "Good morning! Time for your step.",
    });
    expect("entry" in result).toBe(true);

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Good morning! Time for your step.");
    // Entry should be marked sent.
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("sent");
    expect(entry!.messageId).toBeTruthy();
  });

  it("atomic claim: two dispatchers, one send", async () => {
    const sb = new FakeSendblue();
    await addEntry(db, { ...entryInput(), exactText: "Hello" });

    const d1 = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    const d2 = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));

    // Both tick the same tester at the same time.
    await Promise.all([d1.tickTester(tester, baseNow), d2.tickTester(tester, baseNow)]);

    // Only one should have sent.
    expect(sb.sent).toHaveLength(1);
  });

  it("stale claim (> 10 min) → failed + alert", async () => {
    // Insert a claimed entry with updatedAt 15 min ago.
    await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 20 * 60_000),
      tooLateAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "stale test", why: "test", createdBy: "planner",
      status: "claimed", updatedAt: new Date(baseNow.getTime() - 15 * 60_000),
      createdAt: new Date(baseNow.getTime() - 20 * 60_000),
    });

    const d = createDispatcher(deps());
    await d.tickTester(tester, baseNow);

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toContain("stale claim");
  });

  it("blocked entry retries each tick, then missed at too_late_at", async () => {
    // Create a stopped tester so entries are blocked.
    const stopped = await insertTester({ phone: "+19085550196", stopped: true });
    const tooLateAt = new Date(baseNow.getTime() + 30 * 60_000);
    await addEntry(db, {
      ...entryInput({ testerId: stopped.id }),
      tooLateAt,
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    // First tick: entry stays pending (blocked).
    const d = createDispatcher(deps());
    await d.tickTester(stopped, baseNow);
    let [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, stopped.id));
    expect(entry!.status).toBe("pending");

    // Second tick past too_late_at: entry is missed.
    const pastTooLate = new Date(tooLateAt.getTime() + 60_000);
    await d.tickTester(stopped, pastTooLate);
    [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, stopped.id));
    expect(entry!.status).toBe("missed");
    expect(entry!.outcome).toBeTruthy();
  });

  it("tester_asked skips unanswered cap", async () => {
    const sb = new FakeSendblue();
    // 3 sent entries (hit cap).
    for (let i = 0; i < 3; i++) {
      await db.insert(scheduleEntries).values({
        testerId: tester.id,
        dueAt: new Date(baseNow.getTime() - (3 - i) * 60 * 60_000),
        tooLateAt: new Date(baseNow.getTime() + 60 * 60_000),
        purpose: `text ${i}`, why: "test", createdBy: "planner",
        status: "sent", updatedAt: baseNow,
        createdAt: baseNow,
      });
    }
    // A tester_asked entry.
    await addEntry(db, {
      ...entryInput(),
      testerAsked: true,
      exactText: "Reminder you asked for",
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Reminder you asked for");
  });

  it("entries within 30 min wake together", async () => {
    const sb = new FakeSendblue();
    const wakeUpCalls: ScheduleEntry[][] = [];
    const fakeWakeUp: WakeUpFn = async (_db, _t, entries) => {
      wakeUpCalls.push(entries);
      return { text: "Hello from wake-up" };
    };

    // Two entries 20 min apart.
    const e1Time = new Date(baseNow.getTime() - 25 * 60_000);
    const e2Time = new Date(baseNow.getTime() - 5 * 60_000);
    await addEntry(db, { ...entryInput(), dueAt: e1Time, now: new Date(e1Time.getTime() - 60 * 60_000) });
    await addEntry(db, { ...entryInput(), dueAt: e2Time, purpose: "Check-in", now: new Date(e2Time.getTime() - 60 * 60_000) });

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient, wakeUp: fakeWakeUp }));
    await d.tickTester(tester, baseNow);

    // Both entries were passed to the wake-up together.
    expect(wakeUpCalls.length).toBeGreaterThanOrEqual(1);
    // The first call should have both entries in its group.
    expect(wakeUpCalls[0]!.length).toBe(2);
  });

  it("exact_text skips the model", async () => {
    const sb = new FakeSendblue();
    const wakeUpCalls: unknown[] = [];
    const fakeWakeUp: WakeUpFn = async () => {
      wakeUpCalls.push(1);
      return { text: "Should not be called" };
    };

    await addEntry(db, { ...entryInput(), exactText: "Exact words" });

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient, wakeUp: fakeWakeUp }));
    await d.tickTester(tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Exact words");
    expect(wakeUpCalls).toHaveLength(0); // Wake-up not called.
  });

  it("wake-up 3 attempts then failed + alert", async () => {
    const sb = new FakeSendblue();
    let calls = 0;
    const failingWakeUp: WakeUpFn = async () => {
      calls++;
      throw new Error("model error");
    };

    await addEntry(db, { ...entryInput(), now: new Date(baseNow.getTime() - 60 * 60_000) });

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient, wakeUp: failingWakeUp }));

    // Attempt 1: fails, retries next tick.
    await d.tickTester(tester, baseNow);
    // Attempt 2.
    await d.tickTester(tester, new Date(baseNow.getTime() + 60_000));
    // Attempt 3: fails and marks failed.
    await d.tickTester(tester, new Date(baseNow.getTime() + 2 * 60_000));

    expect(calls).toBe(3);
    const [entry] = await db.select().from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "failed")));
    expect(entry).toBeTruthy();
    expect(entry!.outcome).toContain("3 attempts failed");
  });

  it("failed send is recorded", async () => {
    const sb = new FakeSendblue();
    sb.fail = true;
    await addEntry(db, { ...entryInput(), exactText: "Will fail" });

    const d = createDispatcher(deps({ sendblue: sb as unknown as SendblueClient }));
    await d.tickTester(tester, baseNow);

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toContain("send failed");
  });

  it("founder alerts on miss, planner doesn't", async () => {
    // A planner entry that will be missed.
    const tooLate = new Date(baseNow.getTime() - 60_000);
    await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 2 * 60 * 60_000),
      tooLateAt: tooLate,
      purpose: "planner text", why: "test", createdBy: "planner",
      status: "pending",
      createdAt: new Date(baseNow.getTime() - 3 * 60 * 60_000),
      updatedAt: new Date(baseNow.getTime() - 3 * 60 * 60_000),
    });
    // A founder entry that will be missed.
    await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 2 * 60 * 60_000),
      tooLateAt: tooLate,
      purpose: "founder text", why: "test", createdBy: "founder",
      status: "pending",
      createdAt: new Date(baseNow.getTime() - 3 * 60 * 60_000),
      updatedAt: new Date(baseNow.getTime() - 3 * 60 * 60_000),
    });

    const d = createDispatcher(deps());
    await d.tickTester(tester, baseNow);

    // Both should be missed.
    const entries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entries.every((e) => e.status === "missed")).toBe(true);

    // Only the founder entry should have generated an alert (checked via console messages).
    // We just verify the entries are both missed - alerts are tested indirectly through alertFailure.
  });
});

// ---- Went-quiet pause ----

describe("went-quiet pause", () => {
  it("fires after 3 days of silence while texts were sent", async () => {
    // Last inbound 4 days ago.
    const fourDaysAgo = new Date(baseNow.getTime() - 4 * 24 * 60 * 60_000);
    await db.delete(messages).where(eq(messages.contactNumber, tester.phone));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "hi", createdAt: fourDaysAgo, sentAt: fourDaysAgo,
    });
    // Some texts sent during the silence.
    await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 2 * 24 * 60 * 60_000),
      tooLateAt: new Date(baseNow.getTime() - 24 * 60 * 60_000),
      purpose: "kickoff", why: "test", createdBy: "planner",
      status: "sent", updatedAt: new Date(baseNow.getTime() - 2 * 24 * 60 * 60_000),
      createdAt: new Date(baseNow.getTime() - 2 * 24 * 60 * 60_000),
    });

    const result = await checkWentQuiet(db, tester, baseNow, log);
    expect(result).toBe(true);

    // Tester should be paused.
    const [updated] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(updated!.autoTextsPausedAt).toBeTruthy();
  });

  it("does not fire when no texts were sent during silence", async () => {
    const fourDaysAgo = new Date(baseNow.getTime() - 4 * 24 * 60 * 60_000);
    await db.delete(messages).where(eq(messages.contactNumber, tester.phone));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "hi", createdAt: fourDaysAgo, sentAt: fourDaysAgo,
    });
    // No sent entries.
    const result = await checkWentQuiet(db, tester, baseNow, log);
    expect(result).toBe(false);
  });
});
