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
import { buildWakeUpContext, formatWakeUpContext } from "../src/schedule/wakeup-context.js";
import { runWakeUp, type WakeUpDeps } from "../src/schedule/wakeup.js";
import type { ClaudeModel, ModelRequest, ModelResponse, Replier, NudgeRequest, HeldNudge } from "../src/claude/replier.js";
import type { Logger } from "../src/pipeline/inbound.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET

const noop = () => {};
const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

function fakeModel(text: string): ClaudeModel {
  return {
    create: async (): Promise<ModelResponse> => ({
      content: [{ type: "text", text }],
      stopReason: "end_turn",
    }),
    check: async () => {},
  };
}

/** A fake model that returns a structured decide tool call. */
function fakeDecideModel(input: { decision: string; reason: string; move_to?: string }): ClaudeModel {
  return {
    create: async (): Promise<ModelResponse> => ({
      content: [{ type: "tool_use", id: "call_1", name: "decide", input }],
      stopReason: "tool_use",
    }),
    check: async () => {},
  };
}

/** A fake replier that returns a fixed text from nudge(), or skips/holds. */
function fakeReplier(opts: { text?: string; skip?: boolean; hold?: string; nudgeRequests?: NudgeRequest[] } = {}): Replier {
  const requests = opts.nudgeRequests ?? [];
  return {
    reply: async () => "reply",
    nudge: async (req) => {
      requests.push(req);
      if (opts.skip) return null;
      if (opts.hold) return { held: true, wrote: opts.hold } as HeldNudge;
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

  it("formats context as readable text", async () => {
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
    const formatted = formatWakeUpContext(ctx, tester, baseNow);
    expect(formatted).toContain("Morning kickoff");
    expect(formatted).toContain("Wrong if");
    expect(formatted).toContain("Last 72 hours");
  });
});

describe("wake-up writes through the coach's replier.nudge", () => {
  it("a scheduled kickoff is written with the voice and status sheet (replier.nudge receives the moment)", async () => {
    const requests: NudgeRequest[] = [];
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

  it("coach skip → wake-up returns null with reason", async () => {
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
    expect(wakeUp.reasoning).toContain("coach skipped");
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
      nudge: async () => { throw new Error("API error"); },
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

  it("decide skip (wrong_if matched) logs a real reason, not 'sent as <purpose>'", async () => {
    // With a decide model that recognizes wrong_if, the entry is skipped.
    const decideModel = fakeDecideModel({ decision: "skip", reason: "they said they're taking the day off" });
    const replier = fakeReplier();
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they said they're taking the day off",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, model: decideModel, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("taking the day off");
    // Must NOT contain the old generic "sent as <purpose>".
    expect(wakeUp.reasoning).not.toContain("sent as");
  });

  it("decide move actually moves the entry through the store", async () => {
    const moveTo = new Date(baseNow.getTime() + 4 * 60 * 60_000); // 4h later
    const decideModel = fakeDecideModel({ decision: "move", reason: "moment passed, afternoon is better", move_to: moveTo.toISOString() });
    const replier = fakeReplier();
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they're at work right now",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, model: decideModel, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("moved");

    // Verify the entry was moved in the store.
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, result.entry.id));
    expect(entry!.dueAt.getTime()).toBe(moveTo.getTime());
  });
  it("unparseable decide result never sends — throws so dispatcher retries", async () => {
    // A model that returns no tool call (the structured decide tool isn't called).
    const brokenModel: ClaudeModel = {
      create: async (): Promise<ModelResponse> => ({
        content: [{ type: "text", text: "I'm not sure what to do here" }],
        stopReason: "end_turn",
      }),
      check: async () => {},
    };
    const requests: NudgeRequest[] = [];
    const replier = fakeReplier({ text: "Should never see this", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they're sick",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await expect(runWakeUp({ db, log, model: brokenModel, replier }, tester, [result.entry], baseNow))
      .rejects.toThrow("unparseable");
    // The replier was never called — no text was sent.
    expect(requests).toHaveLength(0);
  });

  it("entry purpose appears in what the coach receives (the goal field)", async () => {
    const requests: NudgeRequest[] = [];
    const replier = fakeReplier({ text: "Kalimera Alex!", nudgeRequests: requests });
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff: 10 pages of Dune before breakfast",
      why: "Tuesday step day",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await runWakeUp({ db, log, replier }, tester, [result.entry], baseNow);
    expect(requests).toHaveLength(1);
    // The goal field carries the entry's purpose.
    expect(requests[0]!.goal).toContain("10 pages of Dune before breakfast");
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

  it("wrong_if in context triggers a skip decision from the decide model", async () => {
    const decideModel = fakeDecideModel({ decision: "skip", reason: "they said they're taking the day off" });
    const replier = fakeReplier();
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day",
      wrongIf: "they said they're taking the day off",
      createdBy: "planner", reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log, model: decideModel, replier }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("taking the day off");
  });
});
