import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { addEntry, changeEntry, cancelEntry, changeRule, stopRule, addRule, pendingEntries } from "../src/schedule/store.js";
import { testers, rules, ruleDefaults, scheduleEntries, scheduleEvents, scheduleNeeds, memoryV2Pages, memoryV2Entries, messages } from "../src/db/schema.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";

let db: Db;
let testerId: string;
const baseNow = new Date("2026-12-01T10:00:00Z");

async function insertTester(): Promise<string> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  return t!.id;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  testerId = await insertTester();
});

describe("schedule store write-time checks", () => {
  const validInput = () => ({
    testerId,
    dueAt: new Date(baseNow.getTime() + 60 * 60_000), // 1 hour ahead
    purpose: "Morning kickoff",
    why: "It's a step day",
    createdBy: "planner" as const,
    reason: "Nightly run",
    now: baseNow,
  });

  it("rejects past due_at", async () => {
    const result = await addEntry(db, { ...validInput(), dueAt: new Date(baseNow.getTime() - 1000) });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("future");
  });

  it("rejects due_at > 14 days", async () => {
    const result = await addEntry(db, { ...validInput(), dueAt: new Date(baseNow.getTime() + 15 * 24 * 60 * 60_000) });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("14 days");
  });

  it("rejects too_late_at before due_at", async () => {
    const dueAt = new Date(baseNow.getTime() + 60 * 60_000);
    const result = await addEntry(db, { ...validInput(), dueAt, tooLateAt: new Date(dueAt.getTime() - 1000) });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("too_late_at");
  });

  it("rejects bad pointer", async () => {
    const result = await addEntry(db, {
      ...validInput(),
      pointers: [{ kind: "memory_entry", ref: "00000000-0000-0000-0000-000000000000" }],
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("does not resolve");
  });

  it("rejects invalid pointer kind with a store error (not a DB crash)", async () => {
    const result = await addEntry(db, {
      ...validInput(),
      pointers: [{ kind: "bogus_kind" as any, ref: "00000000-0000-0000-0000-000000000000" }],
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("Invalid pointer kind");
  });

  it("normalizes 'entry' to 'memory_entry' and checks the right table", async () => {
    const { ensureV2RequiredPages } = await import("../src/memory/v2-store.js");
    const [t] = await db.select().from(testers).limit(1);
    const { root } = await ensureV2RequiredPages(db, t!, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "hi", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    const { addV2Entry } = await import("../src/memory/v2-store.js");
    const memEntry = await addV2Entry(db, { pageId: root.id, testerId: t!.id, type: "fact", text: "test", sourceMessageId: msg!.id }, baseNow);
    const result = await addEntry(db, {
      ...validInput(),
      pointers: [{ kind: "entry" as any, ref: memEntry.id }],
    });
    // "entry" normalizes to "memory_entry", pointer check resolves, entry created
    expect("entry" in result).toBe(true);
  });

  it("rejects when at 40-entry cap", async () => {
    // Insert 40 pending entries
    for (let i = 0; i < 40; i++) {
      await db.insert(scheduleEntries).values({
        testerId,
        dueAt: new Date(baseNow.getTime() + (i + 1) * 60 * 60_000),
        tooLateAt: new Date(baseNow.getTime() + (i + 1) * 60 * 60_000 + 2 * 60 * 60_000),
        purpose: `Entry ${i}`,
        why: "test",
        createdBy: "planner",
        status: "pending",
        createdAt: baseNow,
        updatedAt: baseNow,
      });
    }
    const result = await addEntry(db, validInput());
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("40");
  });

  it("warns (but doesn't reject) for near entry", async () => {
    // Insert an entry 15 minutes ahead
    const nearTime = new Date(baseNow.getTime() + 60 * 60_000 + 15 * 60_000);
    await db.insert(scheduleEntries).values({
      testerId,
      dueAt: nearTime,
      tooLateAt: new Date(nearTime.getTime() + 2 * 60 * 60_000),
      purpose: "Nearby",
      why: "test",
      createdBy: "planner",
      status: "pending",
      createdAt: baseNow,
      updatedAt: baseNow,
    });
    const result = await addEntry(db, validInput());
    expect("entry" in result).toBe(true);
    expect((result as { warnings: string[] }).warnings.length).toBeGreaterThan(0);
    expect((result as { warnings: string[] }).warnings[0]).toContain("30 minutes");
  });

  it("rejects missing reason", async () => {
    const result = await addEntry(db, { ...validInput(), reason: "  " });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("reason");
  });

  it("logs events for add, change, cancel", async () => {
    const added = await addEntry(db, validInput());
    expect("entry" in added).toBe(true);
    const entryId = (added as { entry: { id: string } }).entry.id;

    await changeEntry(db, { entryId, purpose: "Updated kickoff", reason: "Changed the angle", by: "planner", now: baseNow });
    await cancelEntry(db, entryId, "No longer needed", "planner", baseNow);

    const events = await db.select().from(scheduleEvents).where(
      require("drizzle-orm").eq(scheduleEvents.entryId, entryId),
    );
    expect(events.length).toBe(3); // created, changed, cancelled
    expect(events.map((e: { kind: string }) => e.kind)).toEqual(["created", "changed", "cancelled"]);
  });

  it("accepts a valid entry with a pointer that resolves", async () => {
    // Insert a message to point at
    const [msg] = await db.insert(messages).values({
      direction: "inbound",
      contactNumber: "+19085550100",
      content: "hello",
      createdAt: baseNow,
      updatedAt: baseNow,
    }).returning();

    const result = await addEntry(db, {
      ...validInput(),
      pointers: [{ kind: "message", ref: msg!.id }],
    });
    expect("entry" in result).toBe(true);
  });

  it("a listed entry can be changed and cancelled by its full id", async () => {
    // Create an entry
    const added = await addEntry(db, validInput());
    expect("entry" in added).toBe(true);
    const entryId = (added as { entry: { id: string } }).entry.id;

    // List entries (the planner sees full UUIDs)
    const listed = await pendingEntries(db, testerId);
    expect(listed.length).toBe(1);
    expect(listed[0]!.id).toBe(entryId);

    // Change it using the full id from the listing
    const changed = await changeEntry(db, { entryId: listed[0]!.id, purpose: "Changed purpose", reason: "testing", by: "planner", now: baseNow });
    expect(changed.ok).toBe(true);

    // Cancel it
    const cancelled = await cancelEntry(db, listed[0]!.id, "testing cancel", "planner", baseNow);
    expect(cancelled.ok).toBe(true);

    // Verify the entry is cancelled
    const after = await pendingEntries(db, testerId);
    expect(after.length).toBe(0);
  });

  it("add_wakeup with rule_id and needDate auto-marks the need met", async () => {
    await syncRuleDefaults(db);
    const testerRules = await db.select().from(rules).where(require("drizzle-orm").eq(rules.testerId, testerId));
    const kickoff = testerRules.find((r: { title: string }) => r.title === "Kickoff");
    if (!kickoff) return;

    const added = await addEntry(db, {
      ...validInput(),
      ruleId: kickoff.id,
      needDate: "2026-12-01",
    });
    expect("entry" in added).toBe(true);

    // Check the need was met
    const needRows = await db.select().from(scheduleNeeds).where(
      require("drizzle-orm").and(
        require("drizzle-orm").eq(scheduleNeeds.testerId, testerId),
        require("drizzle-orm").eq(scheduleNeeds.date, "2026-12-01"),
      ),
    );
    expect(needRows.length).toBe(1);
    expect(needRows[0]!.entryId).toBe((added as { entry: { id: string } }).entry.id);
  });
});

describe("schedule store rule changes", () => {
  it("rejects rule change without reason", async () => {
    await syncRuleDefaults(db);
    const [rule] = await db.select().from(rules).limit(1);
    if (!rule) return;
    const result = await changeRule(db, { ruleId: rule.id, title: "New title", reason: "", by: "planner", now: baseNow });
    expect(result.ok).toBe(false);
  });

  it("add_rule through the store with checks and reason", async () => {
    const result = await addRule(db, {
      testerId,
      title: "Sleep reminder",
      guidance: "Remind them to wind down for sleep",
      days: "every_day",
      window: { from: "21:00", to: "22:00" },
      reason: "They asked for a nightly sleep reminder",
      by: "planner",
      now: baseNow,
    });
    expect(result.ok).toBe(true);
    expect("ruleId" in result && result.ruleId).toBeTruthy();
  });

  it("add_rule rejects missing reason", async () => {
    const result = await addRule(db, {
      testerId,
      title: "Bad rule",
      guidance: "Missing reason",
      days: "every_day",
      window: { from: "09:00", to: "10:00" },
      reason: "",
      by: "planner",
      now: baseNow,
    });
    expect(result.ok).toBe(false);
  });
});

describe("schedule store window check", () => {
  // Window 09:00–13:00 ET on 2026-12-01 → 14:00–18:00 UTC
  const windowFrom = new Date("2026-12-01T14:00:00Z").getTime();
  const windowTo = new Date("2026-12-01T18:00:00Z").getTime();

  it("rejects an entry with rule_id whose due_at is outside the rule's window", async () => {
    await syncRuleDefaults(db);
    const testerRules = await db.select().from(rules).where(require("drizzle-orm").eq(rules.testerId, testerId));
    const kickoff = testerRules.find((r: { title: string }) => r.title === "Kickoff");
    if (!kickoff) return;
    // due_at at 20:00 UTC (3:00 pm ET) is outside the 09:00–13:00 window
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date("2026-12-01T20:00:00Z"),
      purpose: "Late kickoff",
      why: "testing",
      createdBy: "planner",
      ruleId: kickoff.id,
      needDate: "2026-12-01",
      ruleWindow: { from: windowFrom, to: windowTo },
      reason: "test",
      timeZone: "America/New_York",
      now: baseNow,
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("outside the rule's window");
  });

  it("accepts an entry within the rule's window", async () => {
    await syncRuleDefaults(db);
    const testerRules = await db.select().from(rules).where(require("drizzle-orm").eq(rules.testerId, testerId));
    const kickoff = testerRules.find((r: { title: string }) => r.title === "Kickoff");
    if (!kickoff) return;
    // due_at at 15:00 UTC (10:00 am ET) is within the window
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date("2026-12-01T15:00:00Z"),
      purpose: "Good kickoff",
      why: "testing",
      createdBy: "planner",
      ruleId: kickoff.id,
      needDate: "2026-12-01",
      ruleWindow: { from: windowFrom, to: windowTo },
      reason: "test",
      timeZone: "America/New_York",
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
  });

  it("window error shows times in the tester's local time", async () => {
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date("2026-12-01T20:00:00Z"),
      purpose: "Late",
      why: "testing",
      createdBy: "planner",
      ruleId: "00000000-0000-0000-0000-000000000001",
      ruleWindow: { from: windowFrom, to: windowTo },
      reason: "test",
      timeZone: "America/New_York",
      now: baseNow,
    });
    expect("ok" in result && !result.ok).toBe(true);
    // Should show local times, not UTC
    const err = (result as { error: string }).error;
    expect(err).toContain("15:00"); // 3:00 pm ET = 15:00 (due_at)
    expect(err).toContain("09:00"); // window from
    expect(err).toContain("13:00"); // window to
  });
});

describe("planner cost calculation", () => {
  it("computes cost correctly with known token counts", async () => {
    const { plannerCost } = await import("../src/schedule/planner.js");
    // 10,000 input (fresh, excludes cache), 50,000 cache read, 20,000 cache write, 5,000 output
    const cost = plannerCost({ input: 10_000, cacheRead: 50_000, cacheWrite: 20_000, output: 5_000 });
    // Expected: 10000×3/1M + 50000×0.3/1M + 20000×3.75/1M + 5000×15/1M
    //         = 0.03 + 0.015 + 0.075 + 0.075 = 0.195
    expect(cost).toBeCloseTo(0.195, 6);
  });

  it("handles zero cache", async () => {
    const { plannerCost } = await import("../src/schedule/planner.js");
    const cost = plannerCost({ input: 1_000_000, output: 1_000_000 });
    // 1M×3/1M + 1M×15/1M = 3 + 15 = 18
    expect(cost).toBeCloseTo(18, 6);
  });
});
