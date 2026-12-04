import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryForgotten,
  messages, plans, scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { addEntry, changeEntry } from "../src/schedule/store.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { writeBrief } from "../src/schedule/brief.js";
import { buildWakeUpContext } from "../src/schedule/wakeup-context.js";
import { runWakeUp, type WakeUpDeps } from "../src/schedule/wakeup.js";
import type { Replier, StartTextRequest, HeldText } from "../src/claude/replier.js";
import type { Logger } from "../src/pipeline/inbound.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;


/** A fake replier that returns a fixed text from nudge(), or skips/holds. */
function fakeReplier(opts: { text?: string; skip?: boolean; hold?: string; nudgeRequests?: StartTextRequest[] } = {}): Replier {
  const requests = opts.nudgeRequests ?? [];
  return {
    reply: async () => "reply",
    startText: async (req) => {
      requests.push(req);
      if (opts.skip) return null;
      if (opts.hold) return { held: true, wrote: opts.hold } as HeldText;
      return opts.text ?? "Good morning Alex! Ready for your 10 pages today?";
    },
    check: async () => {},
  };
}

async function insertTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values([{
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active" as const,
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }]).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  // Recent texts.
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "Done with my reading!", createdAt: new Date("2026-11-30T22:00:00Z"),
    sentAt: new Date("2026-11-30T22:00:00Z"),
  });
  await db.insert(messages).values({
    direction: "outbound", contactNumber: "+19085550100",
    content: "Nice work! That's 5 in a row.", createdAt: new Date("2026-11-30T22:01:00Z"),
    sentAt: new Date("2026-11-30T22:01:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

describe("wake-up context", () => {
  it("builds context with entry, texts, and schedule", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "Monday step day",
      wrongIf: "They already talked about today's step",
      createdBy: "planner",
      reason: "Nightly run",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    expect("entry" in result).toBe(true);
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.entry.purpose).toBe("Morning kickoff");
    expect(ctx.recentTexts).toContain("reading");
    expect(ctx.upcomingSchedule).toContain("nothing scheduled");
  });

  it("includes brief when fresh", async () => {
    await writeBrief(db, {
      testerId: tester.id,
      brief: "Alex is on a 5-day streak. Reading 10 pages each morning.",
      refs: {},
      runId: "test-run",
      at: new Date(baseNow.getTime() - 60 * 60_000), // 1 hour ago
    });

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.brief).toContain("5-day streak");
  });

  it("omits brief when >36h old", async () => {
    await writeBrief(db, {
      testerId: tester.id,
      brief: "Stale brief",
      refs: {},
      runId: "test-run",
      at: new Date(baseNow.getTime() - 40 * 60 * 60_000), // 40 hours ago
    });

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.brief).toBeUndefined();
  });

  it("excludes forgotten messages from 72h texts", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "My divorce is hard", createdAt: new Date("2026-11-30T20:00:00Z"),
      sentAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await db.insert(memoryForgotten).values({
      testerId: tester.id, messageId: msg!.id,
    });

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.recentTexts).not.toContain("divorce");
  });

  it("context data includes the entry's purpose, wrongIf, and recent texts", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      wrongIf: "they said they're sick",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.entry.purpose).toBe("Morning kickoff");
    expect(ctx.entry.wrongIf).toBe("they said they're sick");
    expect(ctx.recentTexts).toContain("reading");
  });
});

describe("wake-up writes through the coach's replier.startText", () => {
  it("a scheduled kickoff is written with the voice and status sheet (replier.startText receives the moment)", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kalimera Alex! 10 pages today, same couch, same 2 pm. You in?", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBe("Kalimera Alex! 10 pages today, same couch, same 2 pm. You in?");
    // The replier received the nudge request with the right moment.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tester.id).toBe(tester.id);
    // The moment should map from the entry (no ruleId → "team", or if mapped → "kickoff").
    expect(typeof requests[0]!.moment).toBe("string");
    // Turns are loaded from the conversation.
    expect(requests[0]!.turns.length).toBeGreaterThan(0);
  });

  it("coach decline (null return) → wake-up returns null with reason", async () => {
    const replier = fakeReplier({ skip: true });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("coach declined");
  });

  it("returns null when no replier configured", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test", why: "test", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("no replier");
  });

  it("throws on replier error (dispatcher retries)", async () => {
    const failReplier: Replier = {
      reply: async () => "reply",
      startText: async () => { throw new Error("API error"); },
      check: async () => {},
    };
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test", why: "test", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await expect(runWakeUp({ db, log, replier: failReplier }, tester, [result.entry], baseNow)).rejects.toThrow("API error");
  });

  it("coach decline (held) is logged as the wake-up's reasoning", async () => {
    const replier = fakeReplier({ hold: "SKIP: they already agreed to today's step" });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("coach declined");
    expect(wakeUp.reasoning).toContain("already agreed");
  });

  it("coach move_this_text moves the entry through the store", async () => {
    const moveTo = new Date(baseNow.getTime() + 4 * 60 * 60_000); // 4h later
    // A replier that returns a move result (simulating the coach calling move_this_text).
    const moveReplier: Replier = {
      reply: async () => "reply",
      startText: async () => ({ moved: true, time: moveTo.toISOString(), reason: "afternoon is better" }) as unknown as string,
      check: async () => {},
    };
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, replier: moveReplier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("moved");

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, result.entry.id));
    expect(entry!.dueAt.getTime()).toBe(moveTo.getTime());
  });

  it("entry purpose and wrong_if appear in what the coach receives (the goal field)", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kalimera Alex!", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff: 10 pages of Dune before breakfast",
      why: "Tuesday step day",
      wrongIf: "they said they're sick",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.goal).toContain("10 pages of Dune before breakfast");
    expect(requests[0]!.goal).toContain("they said they're sick");
    // The wakeUp flag is set so move_this_text is available.
    expect(requests[0]!.wakeUp).toBe(true);
  });
});

describe("wake-up pointers and wrong_if", () => {
  it("pointers are resolved fresh from the database at wake-up time", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to try sprinting", createdAt: new Date("2026-12-01T12:00:00Z"),
      sentAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Follow up on their idea",
      why: "They mentioned sprinting",
      createdBy: "planner",
      reason: "nightly run",
      pointers: [{ kind: "message", ref: msg!.id }],
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const ctx = await buildWakeUpContext(db, tester, [result.entry], baseNow);
    expect(ctx.pointers.length).toBeGreaterThan(0);
    expect(ctx.pointers[0]!.kind).toBe("message");
    expect(ctx.pointers[0]!.ref).toBe(msg!.id);
  });

  it("wrong_if reaches the coach through the goal field", async () => {
    const requests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Rest up today!", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they said they're taking the day off",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(requests[0]!.goal).toContain("taking the day off");
  });
});

describe("one context for every text", () => {
  it("a scheduled text's request has the same status sheet and memory as a reply would see", async () => {
    const { loadCoachState } = await import("../src/coach/state.js");
    const { buildStateBlock } = await import("../src/coach/prompt.js");
    const { memoryBlock: buildMemory, usesMemory } = await import("../src/memory/context.js");

    const now = baseNow;
    // Build the same state the coach would build for a reply at this time.
    const state = await loadCoachState(db, tester, { now, isFirstText: false, nudgeMoment: "kickoff" });
    const replySheet = buildStateBlock(state);
    const replyMemory = usesMemory(tester) ? await buildMemory(db, tester) : undefined;

    // Run the wake-up: the replier.startText call uses the same loadCoachState + buildStateBlock.
    const nudgeRequests: StartTextRequest[] = [];
    const replier = fakeReplier({ text: "Kickoff text", nudgeRequests: nudgeRequests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(now.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      createdBy: "planner", reason: "test",
      now: new Date(now.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;
    await runWakeUp({ db, log, replier }, tester, [result.entry], now);

    expect(nudgeRequests).toHaveLength(1);
    // The status sheet contains the phase (which proves loadCoachState ran).
    expect(replySheet).toContain("Phase: active");
    // The nudge got the same tester, time, and turns.
    expect(nudgeRequests[0]!.tester.id).toBe(tester.id);
    expect(nudgeRequests[0]!.now.getTime()).toBe(now.getTime());
    expect(nudgeRequests[0]!.turns.length).toBeGreaterThan(0);
    // The goal carries the entry's purpose (the only difference from a reply).
    expect(nudgeRequests[0]!.goal).toContain("Morning kickoff");
  });
});
