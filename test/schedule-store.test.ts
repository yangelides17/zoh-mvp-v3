import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { addEntry, changeEntry, cancelEntry, changeRule, stopRule } from "../src/schedule/store.js";
import { testers, rules, ruleDefaults, scheduleEntries, scheduleEvents, memoryV2Pages, memoryV2Entries, messages } from "../src/db/schema.js";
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
});

describe("schedule store rule changes", () => {
  it("rejects rule change without reason", async () => {
    await syncRuleDefaults(db);
    const [rule] = await db.select().from(rules).limit(1);
    if (!rule) return; // no rules seeded means no tester yet
    const result = await changeRule(db, { ruleId: rule.id, title: "New title", reason: "", by: "planner", now: baseNow });
    expect(result.ok).toBe(false);
  });
});
