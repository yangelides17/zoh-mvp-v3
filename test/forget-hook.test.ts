import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { FakeClaudeModel, makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryForgotten, memoryPages, memoryEntries, messages, plans, rules,
  scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry } from "../src/schedule/store.js";
import { addRule } from "../src/schedule/store.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { ensureRequiredPages } from "../src/memory/store.js";
import { pageRef } from "../src/memory/store.js";
import {
  forgetCancelEntries,
  forgetCancelAll,
  forgetStopRules,
  runForgetHook,
} from "../src/schedule/hooks.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z");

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
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  await syncRuleDefaults(db);
  tester = await insertTester();
});

describe("forget cancels pointed entries", () => {
  it("cancels entries whose pointers reference a forgotten message", async () => {
    // Insert a message and an entry pointing to it.
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "My divorce is hard", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    const result = await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Check in about divorce",
      why: "They mentioned it",
      createdBy: "planner",
      reason: "nightly run",
      pointers: [{ kind: "message", ref: msg!.id }],
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });
    expect("entry" in result).toBe(true);

    const cancelled = await forgetCancelEntries(db, tester.id, [msg!.id], [], [], baseNow);
    expect(cancelled).toBe(1);

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("cancelled");
    expect(entry!.outcome).toBe("source forgotten");
  });

  it("does not cancel entries with unrelated pointers", async () => {
    const [msg1] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Related", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    const [msg2] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Unrelated", createdAt: new Date("2026-11-30T21:00:00Z"),
    }).returning();

    // Entry pointing to msg2 (not forgotten).
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "About unrelated topic",
      why: "test",
      createdBy: "planner",
      reason: "test",
      pointers: [{ kind: "message", ref: msg2!.id }],
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    // Forget msg1 only.
    const cancelled = await forgetCancelEntries(db, tester.id, [msg1!.id], [], [], baseNow);
    expect(cancelled).toBe(0);

    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("pending");
  });
});

describe("forget everything cancels all", () => {
  it("cancels all pending entries", async () => {
    for (let i = 0; i < 3; i++) {
      await addEntry(db, {
        testerId: tester.id,
        dueAt: new Date(baseNow.getTime() + (i + 1) * 60 * 60_000),
        purpose: `Entry ${i}`,
        why: "test",
        createdBy: "planner",
        reason: "test",
        now: new Date(baseNow.getTime() - 60 * 60_000),
      });
    }

    const cancelled = await forgetCancelAll(db, tester.id, baseNow);
    expect(cancelled).toBe(3);

    const entries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entries.every((e) => e.status === "cancelled")).toBe(true);
  });
});

describe("forget stops rules from forgotten texts", () => {
  it("stops rules whose source_message_id is forgotten", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Remind me every night at 8", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    // Create a tester rule with that source.
    const ruleResult = await addRule(db, {
      testerId: tester.id,
      title: "Nightly reminder",
      guidance: "Remind them at 8 pm",
      days: "every_day",
      window: { from: "20:00", to: "21:00" },
      sourceMessageId: msg!.id,
      reason: "tester asked",
      by: "coach",
      now: baseNow,
    });
    expect("ok" in ruleResult && ruleResult.ok).toBe(true);

    const stopped = await forgetStopRules(db, tester.id, [msg!.id], baseNow);
    expect(stopped).toBe(1);

    if ("ruleId" in ruleResult) {
      const [rule] = await db.select().from(rules).where(eq(rules.id, ruleResult.ruleId));
      expect(rule!.active).toBe(false);
    }
  });
});

describe("runForgetHook", () => {
  it("cancels entries, stops rules, and returns counts", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "My divorce", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    // Entry pointing to the message.
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "About divorce",
      why: "test",
      createdBy: "planner",
      reason: "test",
      pointers: [{ kind: "message", ref: msg!.id }],
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    // Rule from that message.
    await addRule(db, {
      testerId: tester.id,
      title: "Check in about situation",
      guidance: "Be sensitive",
      days: "every_day",
      window: { from: "09:00", to: "12:00" },
      sourceMessageId: msg!.id,
      reason: "tester shared",
      by: "coach",
      now: baseNow,
    });

    const result = await runForgetHook(db, tester.id, {
      forgottenMessageIds: [msg!.id],
      now: baseNow,
    });

    expect(result.entriesCancelled).toBe(1);
    expect(result.rulesStopped).toBe(1);
  });

  it("everything: true cancels all and stops rules", async () => {
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Whatever",
      why: "test",
      createdBy: "planner",
      reason: "test",
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    const result = await runForgetHook(db, tester.id, {
      everything: true,
      forgottenMessageIds: [],
      now: baseNow,
    });

    expect(result.entriesCancelled).toBe(1);
  });
});

describe("forget tool → schedule entry cancelled (integration)", () => {
  it("forgetting a page cancels a pending entry pointing at it", async () => {
    // 1. Create a memory page with an entry (needs a source message).
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "My dog Max is a golden retriever", createdAt: new Date("2026-11-30T12:00:00Z"),
    }).returning();
    const { root } = await ensureRequiredPages(db, tester, baseNow);
    const [page] = await db.insert(memoryPages).values({
      testerId: tester.id, parentId: root.id, tier: 1, kind: "person",
      title: "Max", about: "Golden retriever",
    }).returning();
    await db.insert(memoryEntries).values({
      pageId: page!.id, testerId: tester.id, type: "fact", status: "current",
      text: "Max is a golden retriever", sourceMessageId: msg!.id,
    });

    // 2. Create a schedule entry with a pointer to that page.
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Check in about Max",
      why: "tester mentioned the dog",
      createdBy: "planner",
      reason: "test",
      pointers: [{ kind: "memory_page", ref: page!.id }],
      now: new Date(baseNow.getTime() - 60 * 60_000),
    });

    // 3. Run the forget tool to forget the page.
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", {
      pages: [pageRef(page!.id)],
      note: "my dog",
    }, { at: baseNow, budget, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);

    // 4. The schedule entry is cancelled with "source forgotten".
    const [entry] = await db.select().from(scheduleEntries)
      .where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "cancelled")));
    expect(entry).toBeDefined();
    expect(entry!.outcome).toBe("source forgotten");
  });
});

describe("forget rebuilds the plan and stops rules from their texts (review of #305)", () => {
  it("forgetting a page asks for a replan", async () => {
    const { root } = await ensureRequiredPages(db, tester, baseNow);
    const [page] = await db.insert(memoryPages).values({
      testerId: tester.id, parentId: root.id, tier: 1, kind: "person", title: "Max", about: "Golden retriever",
    }).returning();
    const replans: string[] = [];
    const result = await runMemoryTool(db, tester, "forget", { pages: [pageRef(page!.id)], note: "my dog" },
      { at: baseNow, budget: { lookups: 0, searches: 0 }, replan: (t) => replans.push(t.id), checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    expect(replans).toEqual([tester.id]);
  });

  it("forget everything stops the rules their texts made, keeps the defaults, and asks for a replan", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: "Remind me every night at 8", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await addRule(db, {
      testerId: tester.id, title: "Nightly reminder", guidance: "Remind them at 8 pm", days: "every_day",
      window: { from: "20:00", to: "21:00" }, sourceMessageId: msg!.id, reason: "tester asked", by: "coach", now: baseNow,
    });
    const activeBefore = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));

    const replans: string[] = [];
    const result = await runMemoryTool(db, tester, "forget", { everything: true },
      { at: baseNow, budget: { lookups: 0, searches: 0 }, replan: (t) => replans.push(t.id), checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);

    const active = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));
    expect(active.some((r) => r.title === "Nightly reminder")).toBe(false);
    expect(active).toHaveLength(activeBefore.length - 1);
    expect(replans).toEqual([tester.id]);
  });
});
