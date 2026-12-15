/**
 * #261 follow-up #13: onboarding on the schedule.
 * - Hold blocks dispatcher and planner.
 * - firstStep: sends once, alerts on failure, owns check, skips quiet hours, loads call rules.
 * - Hold ends: texts resume.
 * - Founder lock (#304) ends the hold.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, noopDayKeeper, seedCommitment } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  consoleMessages, messages, onboardingCalls, plans, scheduleEntries, scheduleEvents,
  testers, type Tester,
} from "../src/db/schema.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry } from "../src/schedule/store.js";
import { sendChecks } from "../src/schedule/dispatcher.js";
import { isTesterActiveForPlanner } from "../src/schedule/planner-guard.js";
import { createDispatcher } from "../src/schedule/dispatcher.js";
import { runFirstStep, type FirstStepDeps } from "../src/schedule/first-step.js";
import { founderLock } from "../src/onboarding/call.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import type { Replier } from "../src/claude/replier.js";
import type { Routing } from "../src/testers/env.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
let db: Db;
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

async function insertTester(opts: { phase?: string; confirmed?: boolean; planLocked?: boolean; phone?: string } = {}): Promise<Tester> {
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
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
    lockedAt: opts.planLocked ? new Date("2026-11-30T20:00:00Z") : undefined,
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: phone,
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  if (opts.confirmed || opts.planLocked) {
    await db.insert(onboardingCalls).values({
      testerId: t!.id,
      confirmedAt: opts.confirmed ? new Date("2026-11-30T12:00:00Z") : undefined,
      planLockedAt: opts.planLocked ? new Date("2026-11-30T20:00:00Z") : undefined,
      createdAt: new Date("2026-11-30T10:00:00Z"),
      updatedAt: new Date("2026-11-30T12:00:00Z"),
    });
  }
  return t!;
}

/** A fake replier whose nudge returns a fixed text. */
function fakeReplier(text = "Hey Alex! Welcome — let's get you started with reading 10 pages today."): Replier {
  return {
    reply: async () => "reply",
    startText: async () => text,
    check: async () => {},
  };
}

function firstStepDeps(overrides: Partial<FirstStepDeps> = {}): FirstStepDeps {
  return {
    db,
    log,
    sendblue: new FakeSendblue() as unknown as SendblueClient,
    replier: fakeReplier(),
    ...overrides,
  };
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
});

// ---- Hold blocks dispatch ----

describe("onboarding hold blocks dispatch", () => {
  it("call phase blocks all entries", async () => {
    const tester = await insertTester({ phase: "call" });
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toContain("onboarding call");
  });

  it("callHold (confirmed but not locked) blocks all entries", async () => {
    const tester = await insertTester({ phase: "active", confirmed: true });
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(true);
    if (check.blocked) expect(check.reason).toContain("onboarding call");
  });

  it("hold ending (plan locked) lets texts resume", async () => {
    const tester = await insertTester({ phase: "active", confirmed: true, planLocked: true });
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(false);
  });
});

// ---- Planner skips held testers ----

describe("planner skips held testers", () => {
  it("isTesterActiveForPlanner returns false for call phase", async () => {
    const tester = await insertTester({ phase: "call" });
    expect(await isTesterActiveForPlanner(db, tester, baseNow)).toBe(false);
  });

  it("isTesterActiveForPlanner returns false for hold", async () => {
    const tester = await insertTester({ phase: "active", confirmed: true });
    expect(await isTesterActiveForPlanner(db, tester, baseNow)).toBe(false);
  });

  it("isTesterActiveForPlanner returns true after hold ends", async () => {
    const tester = await insertTester({ phase: "active", confirmed: true, planLocked: true });
    expect(await isTesterActiveForPlanner(db, tester, baseNow)).toBe(true);
  });
});

// ---- firstStep ----

describe("firstStep", () => {
  it("sends once: creates entry, sends, status sent, one outbound", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ confirmed: true });

    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient }), tester, baseNow);

    // One outbound message
    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toContain("Alex");

    // Entry is sent
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("sent");
    expect(entry!.createdBy).toBe("founder");

    // Message recorded
    const [msg] = await db.select().from(messages)
      .where(eq(messages.contactNumber, tester.phone))
      .orderBy(messages.createdAt);
    // We inserted one inbound; the outbound is a second
    const all = await db.select().from(messages).where(eq(messages.contactNumber, tester.phone));
    expect(all.length).toBe(2);
  });

  it("skips quiet hours: call confirmed at 10:30 pm still sends", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ confirmed: true });

    // 10:30 pm ET = 3:30 am UTC next day
    const lateNow = new Date("2026-12-02T03:30:00Z");
    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient }), tester, lateNow);

    // Should still send: firstStep bypasses quiet hours
    expect(sb.sent).toHaveLength(1);
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("sent");
  });

  it("wrong app → failed + alert", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ confirmed: true });

    const routing: Routing = { appEnv: "staging", devNumbers: ["+19085550100"] };
    // Tester has no route set → defaults to production, but app is staging → doesn't own
    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient, routing }), tester, baseNow);

    // Nothing sent
    expect(sb.sent).toHaveLength(0);

    // Entry is failed
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toContain("wrong app");

    // Alert raised
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id));
    expect(alerts.some((a) => a.body?.includes("first-step text didn't go out"))).toBe(true);
  });

  it("they said stop → nothing sent, failed + alert", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ confirmed: true });
    await db.update(testers).set({ stoppedAt: new Date(baseNow.getTime() - 60_000) }).where(eq(testers.id, tester.id));
    const [stopped] = await db.select().from(testers).where(eq(testers.id, tester.id));

    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient }), stopped!, baseNow);

    expect(sb.sent).toHaveLength(0);
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toBe("stopped");
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id));
    expect(alerts.some((a) => a.body?.includes("first-step text didn't go out"))).toBe(true);
  });

  it("recording fails after Sendblue took the text → sent once, no second attempt, no false alert", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ confirmed: true });
    // Sendblue hands back a handle we already hold, so recording the outbound message fails after the send.
    await db.insert(messages).values({ direction: "outbound", contactNumber: tester.phone, content: "earlier", sendblueHandle: "handle-1", createdAt: new Date("2026-11-30T21:00:00Z") });

    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient }), tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("sent");
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id));
    expect(alerts.some((a) => a.body?.includes("first-step text didn't go out"))).toBe(false);
  });

  it("wake-up fails → alert after 3 attempts", async () => {
    const sb = new FakeSendblue();
    const failReplier: Replier = {
      reply: async () => "reply",
      startText: async () => { throw new Error("model down"); },
      check: async () => {},
    };

    const tester = await insertTester({ confirmed: true });
    await runFirstStep(firstStepDeps({ db, sendblue: sb as unknown as SendblueClient, replier: failReplier }), tester, baseNow);

    // Nothing sent
    expect(sb.sent).toHaveLength(0);

    // Entry is failed
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(entry!.outcome).toContain("3 attempts failed");

    // 3 woke events
    const events = await db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, entry!.id));
    expect(events.filter((e) => e.kind === "woke")).toHaveLength(3);

    // Alert raised
    const alerts = await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, tester.id));
    expect(alerts.some((a) => a.body?.includes("first-step text didn't go out"))).toBe(true);
  });

  it("after-call writes through the replier with the after_call moment", async () => {
    const sb = new FakeSendblue();
    const requests: import("../src/claude/replier.js").StartTextRequest[] = [];
    const replier: Replier = {
      reply: async () => "reply",
      startText: async (req) => { requests.push(req); return "Hey Alex! Here's what we agreed on the call."; },
      check: async () => {},
    };
    const tester = await insertTester({ confirmed: true });
    const { runAfterCall } = await import("../src/schedule/after-call.js");
    await runAfterCall({ db, log: noopLog, sendblue: sb as unknown as SendblueClient, replier }, tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.moment).toBe("after_call");
    expect(requests[0]!.wakeUp).toBeUndefined();
  });

  it("hold blocks dispatcher even with pending entries", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ phase: "active", confirmed: true });

    // Create a planner entry.
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "nightly",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });

    const d = createDispatcher({
      db, log,
      sendblue: sb as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
    });
    await d.tickTester(tester, baseNow);

    // Nothing sent: hold is on.
    expect(sb.sent).toHaveLength(0);

    // Entry stays pending.
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("pending");
  });

  it("texts resume after hold ends", async () => {
    const sb = new FakeSendblue();
    const tester = await insertTester({ phase: "active", confirmed: true, planLocked: true });

    // Create a planner entry.
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      exactText: "Good morning!",
      reason: "nightly",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });

    const d = createDispatcher({
      db, log,
      sendblue: sb as unknown as SendblueClient,
      allowedNumbers: ["*"],
      dayKeeper: noopDayKeeper,
    });
    await d.tickTester(tester, baseNow);

    // Should send: hold is off (plan locked).
    expect(sb.sent).toHaveLength(1);
    expect(sb.sent[0]!.content).toBe("Good morning!");
  });

  it("founder lock from #304 ends the hold, once they've committed by text (#445)", async () => {
    const tester = await insertTester({ phase: "active", confirmed: true });

    // No commitment yet: a founder's click doesn't stand in for their yes.
    expect(await founderLock(db, tester, baseNow)).toContain("haven't agreed to anything by text yet");
    expect((await sendChecks(db, tester, baseNow)).blocked).toBe(true);

    // With their commitment on record, a founder can lift a hold that's still on.
    await seedCommitment(db, tester, new Date(baseNow.getTime() - 60 * 60_000));
    const err = await founderLock(db, tester, baseNow);
    expect(err).toBeUndefined();

    // Hold is now off
    const check = await sendChecks(db, tester, baseNow);
    expect(check.blocked).toBe(false);
  });
});
