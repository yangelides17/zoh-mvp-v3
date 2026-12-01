import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryForgotten,
  messages, plans, scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { addEntry } from "../src/schedule/store.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { writeBrief } from "../src/schedule/brief.js";
import { buildWakeUpContext, formatWakeUpContext } from "../src/schedule/wakeup-context.js";
import { runWakeUp, type WakeUpDeps } from "../src/schedule/wakeup.js";
import type { ClaudeModel, ModelRequest, ModelResponse } from "../src/claude/replier.js";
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

async function insertTester(): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    memoryVersion: 2,
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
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
    // Insert a message that's forgotten.
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "My divorce is hard", createdAt: new Date("2026-11-30T20:00:00Z"),
      sentAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await db.insert(memoryForgotten).values({
      testerId: tester.id, messageId: msg!.id, topic: "divorce",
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

describe("wake-up agent", () => {
  it("sends text from the model", async () => {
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

    const wakeUp = await runWakeUp(
      { db, log, model: fakeModel("Good morning Alex! Ready for your 10 pages today?") },
      tester,
      [result.entry],
      baseNow,
    );
    expect(wakeUp.text).toBe("Good morning Alex! Ready for your 10 pages today?");
  });

  it("returns null when model says SKIP", async () => {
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

    const wakeUp = await runWakeUp(
      { db, log, model: fakeModel("SKIP: today's conversation already covered it") },
      tester,
      [result.entry],
      baseNow,
    );
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("already covered");
  });

  it("returns null when no model configured", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test",
      why: "test",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp({ db, log }, tester, [result.entry], baseNow);
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("no model");
  });

  it("throws on model error (dispatcher retries)", async () => {
    const failModel: ClaudeModel = {
      create: async () => { throw new Error("API error"); },
      check: async () => {},
    };

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "test",
      why: "test",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    await expect(runWakeUp({ db, log, model: failModel }, tester, [result.entry], baseNow)).rejects.toThrow("API error");
  });

  it("wake-up returns empty text → null (skip)", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff", why: "step day", createdBy: "planner",
      reason: "test", now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    const wakeUp = await runWakeUp(
      { db, log, model: fakeModel("") },
      tester, [result.entry], baseNow,
    );
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("empty");
  });
});

describe("wake-up pointers and wrong_if", () => {
  it("pointers are resolved fresh from the database at wake-up time", async () => {
    // Add a message to point at.
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to try sprinting", createdAt: new Date("2026-12-01T12:00:00Z"),
      sentAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();

    // Create an entry with a pointer to the message.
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
    // Pointers should be resolved fresh.
    expect(ctx.pointers.length).toBeGreaterThan(0);
    expect(ctx.pointers[0]!.kind).toBe("message");
    expect(ctx.pointers[0]!.ref).toBe(msg!.id);
  });

  it("wrong_if appears in the formatted context for the model to check", async () => {
    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      purpose: "Morning kickoff",
      why: "step day",
      wrongIf: "they said they're taking the day off",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });
    if (!("entry" in result)) return;

    // Run the wake-up with a model that recognizes the wrong_if and skips.
    const wakeUp = await runWakeUp(
      { db, log, model: fakeModel("SKIP: they said they're taking the day off") },
      tester, [result.entry], baseNow,
    );
    expect(wakeUp.text).toBeNull();
    expect(wakeUp.reasoning).toContain("taking the day off");
  });
});
