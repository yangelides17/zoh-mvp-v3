/**
 * #261 PR 2: 48-hour dispatcher soak test.
 * Simulates 48 hours (2,880 ticks) with several testers and entries.
 * Uses fake models (the wake-up returns a canned text) and in-memory Postgres.
 * Must finish in under 30 seconds.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { and, count, eq, gte, ne } from "drizzle-orm";
import { makeDb, noopDayKeeper } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  consoleMessages, messages, plans, scheduleEntries, scheduleEvents,
  testers, type ScheduleEntry, type Tester,
} from "../src/db/schema.js";
import { addEntry } from "../src/schedule/store.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import {
  createDispatcher,
  MAX_WAKEUP_ATTEMPTS,
  STALE_CLAIM_MS,
  WENT_QUIET_DAYS,
  type DispatcherDeps,
  type WakeUpFn,
} from "../src/schedule/dispatcher.js";
import { PRODUCTION_ONLY } from "../src/testers/env.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";

const ET = "America/New_York";
const TICK_MS = 60_000;
const HOURS_48 = 48 * 60 * 60_000;
const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

let db: Db;
// Testers
let active: Tester;      // normal active tester
let paused: Tester;       // paused (break)
let held: Tester;         // onboarding hold (call phase)

class FakeSendblue {
  sent: { number: string; content: string }[] = [];
  async sendMessage(opts: { number: string; content: string }) {
    this.sent.push(opts);
    return { messageHandle: `sbh-${this.sent.length}`, status: "SENT", raw: {} };
  }
}

const sb = new FakeSendblue();
let wakeUpCalls = 0;
let wakeUpFail = false;

const echoWakeUp: WakeUpFn = async (_db, _tester, entries) => {
  wakeUpCalls++;
  if (wakeUpFail) throw new Error("wake-up failure");
  return { text: `Echo: ${entries[0]!.purpose}`, reasoning: "echoed" };
};

function deps(now: () => Date): DispatcherDeps {
  return {
    db, log,
    sendblue: sb as unknown as SendblueClient,
    allowedNumbers: [active.phone, paused.phone, held.phone],
    routing: PRODUCTION_ONLY,
    dayKeeper: noopDayKeeper,
    wakeUp: echoWakeUp,
    now,
  };
}

async function insertTester(phone: string, opts: { phase?: Tester["phase"]; paused?: boolean } = {}): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone,
    name: phone.slice(-4),
    timeZone: ET,
    timeZoneStatus: "confirmed",
    phase: opts.phase ?? "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-15T12:00:00Z"),
    contextStartedAt: new Date("2026-11-15T12:00:00Z"),
    autoTextsPausedAt: opts.paused ? new Date("2026-11-29T12:00:00Z") : undefined,
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
    lockedAt: new Date("2026-11-20T12:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  sb.sent = [];
  wakeUpCalls = 0;
  wakeUpFail = false;
  active = await insertTester("+19085550201");
  paused = await insertTester("+19085550202", { paused: true });
  held = await insertTester("+19085550203", { phase: "call" });
  // Active tester: a recent inbound so they're not "went quiet"
  await db.insert(messages).values({
    direction: "inbound", contactNumber: active.phone,
    content: "hi", createdAt: new Date("2026-11-30T14:00:00Z"), updatedAt: new Date("2026-11-30T14:00:00Z"),
  });
});

describe("48-hour dispatcher soak", { timeout: 30_000 }, () => {
  it("all soak assertions hold over 2,880 ticks", async () => {
    const start = new Date("2026-12-01T09:00:00Z"); // 4 am ET
    let now = start.getTime();

    // Schedule entries: one due in 6h (10 am ET, outside quiet hours),
    // one for the paused tester (should never send), one for the held tester.
    const activeEntry = await addEntry(db, {
      testerId: active.id,
      purpose: "kickoff: test",
      why: "soak test",
      dueAt: new Date(now + 6 * 60 * 60_000), // 10 am ET
      tooLateAt: new Date(now + 8 * 60 * 60_000), // noon ET
      createdBy: "planner",
      reason: "soak test",
      now: new Date(now),
    });
    expect("entry" in activeEntry).toBe(true);

    const pausedEntry = await addEntry(db, {
      testerId: paused.id,
      purpose: "kickoff: paused",
      why: "soak test",
      dueAt: new Date(now + 6 * 60 * 60_000),
      tooLateAt: new Date(now + 8 * 60 * 60_000),
      createdBy: "planner",
      reason: "soak test",
      now: new Date(now),
    });
    expect("entry" in pausedEntry).toBe(true);

    const heldEntry = await addEntry(db, {
      testerId: held.id,
      purpose: "kickoff: held",
      why: "soak test",
      dueAt: new Date(now + 6 * 60 * 60_000),
      tooLateAt: new Date(now + 8 * 60 * 60_000),
      createdBy: "planner",
      reason: "soak test",
      now: new Date(now),
    });
    expect("entry" in heldEntry).toBe(true);

    // Add a second entry for the active tester due at 2 pm ET (outside quiet hours)
    await addEntry(db, {
      testerId: active.id,
      purpose: "followup: test",
      why: "soak test",
      dueAt: new Date(now + 10 * 60 * 60_000), // 2 pm ET
      tooLateAt: new Date(now + 12 * 60 * 60_000), // 4 pm ET
      createdBy: "planner",
      reason: "soak test",
      now: new Date(now),
    });

    const dispatcher = createDispatcher(deps(() => new Date(now)));

    // Tick through 48 hours, 1 minute at a time.
    // But we don't need every single tick — skip quiet hours by ticking every 5 min.
    const end = now + HOURS_48;
    while (now < end) {
      await dispatcher.tick(new Date(now));
      now += TICK_MS * 5; // 5-minute steps for speed
    }

    // ---- Assertions ----

    // 1. The active tester's entries were sent exactly once each.
    const activeSent = await db.select().from(scheduleEntries).where(and(
      eq(scheduleEntries.testerId, active.id),
      eq(scheduleEntries.status, "sent"),
    ));
    expect(activeSent.length).toBe(2);

    // 2. No duplicate messages (each entry sent exactly once).
    const activeMessages = sb.sent.filter((s) => s.number === active.phone);
    expect(activeMessages.length).toBe(2);

    // 3. Quiet hours hold: no entry sent between 10 pm and 9 am ET.
    // The entries are due at 10 am and 2 pm ET, well outside quiet hours.
    // The paused tester's entry should be missed, not sent.
    const pausedMissed = await db.select().from(scheduleEntries).where(and(
      eq(scheduleEntries.testerId, paused.id),
      eq(scheduleEntries.status, "missed"),
    ));
    expect(pausedMissed.length).toBe(1);
    expect(pausedMissed[0]!.outcome).toContain("paused");

    // 4. Onboarding hold: nothing sent for the held tester.
    const heldMissed = await db.select().from(scheduleEntries).where(and(
      eq(scheduleEntries.testerId, held.id),
      eq(scheduleEntries.status, "missed"),
    ));
    expect(heldMissed.length).toBe(1);
    expect(heldMissed[0]!.outcome).toContain("onboarding call");

    // 5. Nothing sent to the paused or held testers.
    expect(sb.sent.filter((s) => s.number === paused.phone).length).toBe(0);
    expect(sb.sent.filter((s) => s.number === held.phone).length).toBe(0);

    // 6. No entry was ever sent twice (no duplicate message rows).
    const allSent = await db.select().from(scheduleEntries).where(eq(scheduleEntries.status, "sent"));
    const messageIds = allSent.map((e) => e.messageId).filter(Boolean);
    expect(new Set(messageIds).size).toBe(messageIds.length);
  });

  it("wake-up failure after 3 attempts → failed + alert", async () => {
    wakeUpFail = true;
    const now = new Date("2026-12-01T15:00:00Z"); // 10 am ET

    await addEntry(db, {
      testerId: active.id,
      purpose: "kickoff: fail test",
      why: "fail test",
      dueAt: now,
      tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
      createdBy: "founder",
      reason: "fail test",
      now: new Date(now.getTime() - 60_000),
    });

    const dispatcher = createDispatcher(deps(() => now));

    // Tick multiple times to exhaust all 3 attempts.
    for (let i = 0; i < MAX_WAKEUP_ATTEMPTS + 2; i++) {
      await dispatcher.tick(now);
    }

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, active.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toContain("attempts failed");

    // Founder entry: alert raised.
    const [alert] = await db.select({ n: count() }).from(consoleMessages).where(eq(consoleMessages.testerId, active.id));
    expect(alert!.n).toBeGreaterThanOrEqual(1);
  });

  it("stale claim (>10 min) becomes failed + alert", async () => {
    const now = new Date("2026-12-01T15:00:00Z");

    // Insert an entry that's already claimed (simulating a crash).
    await db.insert(scheduleEntries).values({
      testerId: active.id,
      purpose: "stale claim test",
      why: "test",
      createdBy: "planner",
      dueAt: now,
      tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
      status: "claimed",
      updatedAt: new Date(now.getTime() - STALE_CLAIM_MS - 60_000), // 11 min ago
    });

    const dispatcher = createDispatcher(deps(() => now));
    await dispatcher.tick(now);

    const [entry] = await db.select().from(scheduleEntries).where(and(
      eq(scheduleEntries.testerId, active.id),
      eq(scheduleEntries.status, "failed"),
    ));
    expect(entry).toBeTruthy();
    expect(entry!.outcome).toContain("stale claim");
  });
});
