import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { addEntry, changeEntry, cancelEntry, changeRule, stopRule, addRule, pendingEntries } from "../src/schedule/store.js";
import { testers, rules, ruleDefaults, scheduleEntries, scheduleEvents, scheduleNeeds, memoryPages, memoryEntries, memoryEntryAccountability, memoryForgotten, messages, rhythmNeeds } from "../src/db/schema.js";
import { eq, sql } from "drizzle-orm";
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

  it.each(["plan", "goal"] as const)("#445: refuses a %s pointer and says where to point instead", async (kind) => {
    const result = await addEntry(db, { ...validInput(), pointers: [{ kind, ref: "reading" }] });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain(`A ${kind} pointer is no longer used: point at the commitment (memory_entry) or the goal page (memory_page)`);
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
    const { ensureRequiredPages } = await import("../src/memory/store.js");
    const [t] = await db.select().from(testers).limit(1);
    const { root } = await ensureRequiredPages(db, t!, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "hi", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    const { addEntry: addMemEntry } = await import("../src/memory/store.js");
    const memEntry = await addMemEntry(db, { pageId: root.id, testerId: t!.id, type: "fact", text: "test", sourceMessageId: msg!.id }, baseNow);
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
      needDate: "2026-12-01",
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

describe("#261 follow-up #9: store rejects pointer to forgotten message", () => {
  it("rejects a message pointer when the message is in memoryForgotten", async () => {
    // Insert a message and forget it
    const [msg] = await db.insert(messages).values({
      contactNumber: "+19085550100", direction: "inbound",
      content: "forget this", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(memoryForgotten).values({ testerId, messageId: msg!.id });
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "testing", createdBy: "planner", reason: "test",
      pointers: [{ kind: "message", ref: msg!.id }],
      now: baseNow,
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("forgotten message");
  });

  it("allows a message pointer to a non-forgotten message", async () => {
    const [msg] = await db.insert(messages).values({
      contactNumber: "+19085550100", direction: "inbound",
      content: "keep this", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "testing", createdBy: "planner", reason: "test",
      pointers: [{ kind: "message", ref: msg!.id }],
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
  });
});

describe("#261 follow-up #11: add_wakeup with rule_id but no need_date", () => {
  it("rejects add_wakeup with rule_id but no need_date", async () => {
    const result = await addEntry(db, {
      testerId,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "testing", createdBy: "planner",
      ruleId: "00000000-0000-0000-0000-000000000001",
      reason: "test",
      now: baseNow,
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("need_date");
  });

  it("change_wakeup sets rule_id and need_date, linking the need", async () => {
    // Create an entry without a rule
    const r = await addEntry(db, {
      testerId,
      dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "testing", createdBy: "planner", reason: "test",
      now: baseNow,
    });
    expect("entry" in r).toBe(true);
    const entryId = (r as { entry: { id: string } }).entry.id;
    // Seed defaults so we have a rule
    const defaults = await syncRuleDefaults(db);
    const { eq } = await import("drizzle-orm");
    const [rule] = await db.select().from(rules).where(eq(rules.testerId, testerId)).limit(1);
    // Link via changeEntry
    const change = await changeEntry(db, {
      entryId,
      ruleId: rule?.id ?? defaults[0]!.id,
      needDate: "2026-12-01",
      reason: "linking to need",
      by: "planner",
      now: baseNow,
    });
    expect(change).toEqual({ ok: true });
    // Check the need was met
    const [need] = await db.select().from(scheduleNeeds);
    expect(need).toBeTruthy();
    expect(need!.entryId).toBe(entryId);
  });
});

describe("#261 follow-up #12: store rejects planner entry in quiet hours", () => {
  it("rejects a planner entry due during quiet hours", async () => {
    // 2 am ET = 07:00 UTC, well inside 10pm-9am quiet hours
    const dueAt = new Date("2026-12-02T07:00:00Z");
    const result = await addEntry(db, {
      testerId,
      dueAt,
      purpose: "Late night", why: "testing", createdBy: "planner", reason: "test",
      quietClock: { timeZone: "America/New_York", quietHoursStart: "22:00", quietHoursEnd: "09:00" },
      now: baseNow,
    });
    expect("ok" in result && !result.ok).toBe(true);
    expect((result as { error: string }).error).toContain("quiet hours");
  });

  it("allows a founder entry due during quiet hours", async () => {
    const dueAt = new Date("2026-12-02T07:00:00Z");
    const result = await addEntry(db, {
      testerId,
      dueAt,
      purpose: "Founder text", why: "testing", createdBy: "founder", reason: "test",
      quietClock: { timeZone: "America/New_York", quietHoursStart: "22:00", quietHoursEnd: "09:00" },
      now: baseNow,
    });
    expect("entry" in result).toBe(true);
  });
});

describe("#465 N4: changeEntry and cancelEntry refuse non-pending texts", () => {
  const validInput = () => ({
    testerId,
    dueAt: new Date(baseNow.getTime() + 60 * 60_000),
    purpose: "Morning kickoff",
    why: "It's a step day",
    createdBy: "planner" as const,
    reason: "Nightly run",
    now: baseNow,
  });

  it.each(["sent", "cancelled", "failed", "missed", "skipped"] as const)(
    "changeEntry refuses a %s entry",
    async (status) => {
      const [entry] = await db.insert(scheduleEntries).values({
        testerId,
        dueAt: new Date(baseNow.getTime() + 60_000),
        tooLateAt: new Date(baseNow.getTime() + 3 * 60 * 60_000),
        purpose: "Test", why: "test", createdBy: "planner",
        status,
        createdAt: baseNow, updatedAt: baseNow,
      }).returning();
      const result = await changeEntry(db, {
        entryId: entry!.id, purpose: "Changed", reason: "test", by: "planner", now: baseNow,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("pending");
    },
  );

  it("changeEntry refuses a claimed entry without allowClaimed", async () => {
    const [entry] = await db.insert(scheduleEntries).values({
      testerId,
      dueAt: new Date(baseNow.getTime() + 60_000),
      tooLateAt: new Date(baseNow.getTime() + 3 * 60 * 60_000),
      purpose: "Test", why: "test", createdBy: "planner",
      status: "claimed",
      createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    const result = await changeEntry(db, {
      entryId: entry!.id, purpose: "Changed", reason: "test", by: "planner", now: baseNow,
    });
    expect(result.ok).toBe(false);
  });

  it("changeEntry succeeds on a claimed entry with allowClaimed (dispatcher move)", async () => {
    const [entry] = await db.insert(scheduleEntries).values({
      testerId,
      dueAt: new Date(baseNow.getTime() + 60_000),
      tooLateAt: new Date(baseNow.getTime() + 3 * 60 * 60_000),
      purpose: "Test", why: "test", createdBy: "planner",
      status: "claimed",
      createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    const result = await changeEntry(db, {
      entryId: entry!.id, status: "pending", dueAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
      reason: "move", by: "wakeup", now: baseNow, allowClaimed: true,
    });
    expect(result).toEqual({ ok: true });
  });

  it("changeEntry succeeds on a pending entry", async () => {
    const added = await addEntry(db, validInput());
    expect("entry" in added).toBe(true);
    const entryId = (added as { entry: { id: string } }).entry.id;
    const result = await changeEntry(db, {
      entryId, purpose: "Changed", reason: "test", by: "planner", now: baseNow,
    });
    expect(result).toEqual({ ok: true });
  });

  it.each(["sent", "claimed", "cancelled", "failed", "missed", "skipped"] as const)(
    "cancelEntry refuses a %s entry",
    async (status) => {
      const [entry] = await db.insert(scheduleEntries).values({
        testerId,
        dueAt: new Date(baseNow.getTime() + 60_000),
        tooLateAt: new Date(baseNow.getTime() + 3 * 60 * 60_000),
        purpose: "Test", why: "test", createdBy: "planner",
        status,
        createdAt: baseNow, updatedAt: baseNow,
      }).returning();
      const result = await cancelEntry(db, entry!.id, "testing", "planner", baseNow);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("pending");
    },
  );

  it("a move gets the same time checks as a new text", async () => {
    const added = await addEntry(db, validInput());
    expect("entry" in added).toBe(true);
    const entryId = (added as { entry: { id: string } }).entry.id;
    // Move to the past: should fail
    const result = await changeEntry(db, {
      entryId, dueAt: new Date(baseNow.getTime() - 60_000), reason: "move", by: "planner", now: baseNow,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("future");
  });
});

describe("#465 N16: dropped steps excluded, done steps included", () => {
  it("a dropped step is excluded from loadStepSchedule", async () => {
    const { loadStepSchedule } = await import("../src/schedule/needs.js");
    const { seedCommitment, seedStep } = await import("./helpers.js");
    const [t] = await db.select().from(testers).limit(1);
    const c = await seedCommitment(db, t!, baseNow);
    const step = await seedStep(db, t!, c, "2026-12-01", ["09:00"]);

    const before = await loadStepSchedule(db, testerId, ["2026-12-01"]);
    expect(before["2026-12-01"]).toBeDefined();

    await db.update(memoryEntries).set({ status: "dropped" }).where(eq(memoryEntries.id, step.id));

    const after = await loadStepSchedule(db, testerId, ["2026-12-01"]);
    expect(after["2026-12-01"]).toBeUndefined();
  });

  it("a done step still counts as a step day", async () => {
    const { loadStepSchedule } = await import("../src/schedule/needs.js");
    const { seedCommitment, seedStep } = await import("./helpers.js");
    const [t] = await db.select().from(testers).limit(1);
    const c = await seedCommitment(db, t!, baseNow);
    const step = await seedStep(db, t!, c, "2026-12-01", ["09:00"]);

    await db.update(memoryEntries).set({ status: "done" }).where(eq(memoryEntries.id, step.id));

    const after = await loadStepSchedule(db, testerId, ["2026-12-01"]);
    expect(after["2026-12-01"]).toBeDefined();
  });

  it("another person's weekly step does not bleed into my schedule", async () => {
    const { loadStepSchedule } = await import("../src/schedule/needs.js");
    const { seedCommitment, seedWeekStep } = await import("./helpers.js");
    // Person A (tester from beforeEach) has no steps
    // Person B has a weekly step covering this week
    const [personB] = await db.insert(testers).values({
      phone: "+19085550200", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: baseNow, contextStartedAt: baseNow,
    }).returning();
    await db.insert(messages).values({ direction: "inbound", contactNumber: "+19085550200", content: "hi", createdAt: baseNow });
    const c = await seedCommitment(db, personB!, baseNow);
    await seedWeekStep(db, personB!, c, "2026-11-25", ["09:00"]); // Mon Nov 25 covers Nov 25–Dec 1

    // Person A should NOT see Person B's step
    const schedule = await loadStepSchedule(db, testerId, ["2026-12-01"]);
    expect(schedule["2026-12-01"]).toBeUndefined();
  });

  it("a dropped weekly step does not make its days step days", async () => {
    const { loadStepSchedule } = await import("../src/schedule/needs.js");
    const { seedCommitment, seedWeekStep } = await import("./helpers.js");
    const [t] = await db.select().from(testers).limit(1);
    const c = await seedCommitment(db, t!, baseNow);
    const step = await seedWeekStep(db, t!, c, "2026-11-25", ["09:00"]);
    await db.update(memoryEntries).set({ status: "dropped" }).where(eq(memoryEntries.id, step.id));

    const schedule = await loadStepSchedule(db, testerId, ["2026-12-01"]);
    expect(schedule["2026-12-01"]).toBeUndefined();
  });
});

describe("#465 F28+G10: one link format", () => {
  it("pointerRef produces 8-char lowercase hex", async () => {
    const { pointerRef, pointerMatches } = await import("../src/schedule/store.js");
    expect(pointerRef("e0924df3-1234-5678-abcd-123456789abc")).toBe("e0924df3");
    expect(pointerRef("e:e0924df3")).toBe("e0924df3");
    expect(pointerRef("p:ABCDEF01")).toBe("abcdef01");
    expect(pointerRef("E0924DF3-XXXX")).toBe("e0924df3");
    expect(pointerMatches("e0924df3", "e0924df3-1234-5678-abcd-123456789abc")).toBe(true);
    expect(pointerMatches("e:e0924df3", "e0924df3-xxxx")).toBe(true);
    expect(pointerMatches("aaaaaaaa", "bbbbbbbb-xxxx")).toBe(false);
  });

  it.each(["e:e0924df3", "hello", "E0924DF3-1234-5678-abcd-123456789abc"])(
    "DB rejects memory_entry ref '%s'", async (badRef) => {
    const { addEntry: add } = await import("../src/schedule/store.js");
    const { schedulePointers } = await import("../src/db/schema.js");
    const r = await add(db, {
      testerId, dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "test", createdBy: "planner", reason: "test", now: baseNow,
    });
    const entryId = "entry" in r ? r.entry.id : "";
    await expect(
      db.insert(schedulePointers).values({ entryId, kind: "memory_entry", ref: badRef }),
    ).rejects.toThrow();
  });

  it("DB accepts a valid 8-char hex ref", async () => {
    const { addEntry: add } = await import("../src/schedule/store.js");
    const { schedulePointers } = await import("../src/db/schema.js");
    const r = await add(db, {
      testerId, dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "test", createdBy: "planner", reason: "test", now: baseNow,
    });
    const entryId = "entry" in r ? r.entry.id : "";
    await expect(
      db.insert(schedulePointers).values({ entryId, kind: "memory_entry", ref: "e0924df3" }),
    ).resolves.toBeDefined();
  });
});

describe("G10: migration 0059 converts old-format refs, leaves plan and goal alone", () => {
  it("old-format refs become 8-char hex; plan and goal refs are unchanged", async () => {
    // This test uses raw SQL to simulate the state before migration 0059.
    // First, drop the constraint so we can insert old-format data.
    await db.execute(sql`ALTER TABLE schedule_pointers DROP CONSTRAINT IF EXISTS schedule_pointers_ref_format`);

    // Insert an entry to point at
    const r = await addEntry(db, {
      testerId, dueAt: new Date(baseNow.getTime() + 60 * 60_000),
      purpose: "Test", why: "test", createdBy: "planner", reason: "test", now: baseNow,
    });
    const entryId = "entry" in r ? r.entry.id : "";

    // Insert old-format refs: e:AB12CD34, full UUID, p:..., m:..., plus plan and goal
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'memory_entry', 'e:ab12cd34')`);
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'memory_entry', 'ab12cd34-5678-90ab-cdef-1234567890ab')`);
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'memory_page', 'p:11223344')`);
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'message', 'm:aabbccdd')`);
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'plan', 'reading')`);
    await db.execute(sql`INSERT INTO schedule_pointers (entry_id, kind, ref) VALUES (${entryId}, 'goal', 'running')`);

    // Run the conversion (same SQL as migration 0059)
    await db.execute(sql`
      UPDATE schedule_pointers
        SET ref = lower(left(regexp_replace(ref, '^[emp]:', ''), 8))
        WHERE kind IN ('memory_entry', 'memory_page', 'message')
          AND ref !~ '^[0-9a-f]{8}$'
    `);

    // Re-add the constraint
    await db.execute(sql`ALTER TABLE schedule_pointers ADD CONSTRAINT schedule_pointers_ref_format CHECK (
      (kind IN ('memory_entry', 'memory_page', 'message') AND ref ~ '^[0-9a-f]{8}$')
      OR kind IN ('plan', 'goal')
    )`);

    // Check results
    const result = await db.execute(sql`SELECT kind, ref FROM schedule_pointers WHERE entry_id = ${entryId} ORDER BY kind, ref`);
    const refs = (result as { rows: { kind: string; ref: string }[] }).rows;

    // plan and goal: unchanged
    expect(refs.find((r) => r.kind === "plan")!.ref).toBe("reading");
    expect(refs.find((r) => r.kind === "goal")!.ref).toBe("running");

    // memory_entry: e:ab12cd34 → ab12cd34, full UUID → ab12cd34
    const memEntries = refs.filter((r) => r.kind === "memory_entry").map((r) => r.ref);
    expect(memEntries).toEqual(["ab12cd34", "ab12cd34"]);

    // memory_page: p:11223344 → 11223344
    expect(refs.find((r) => r.kind === "memory_page")!.ref).toBe("11223344");

    // message: m:aabbccdd → aabbccdd
    expect(refs.find((r) => r.kind === "message")!.ref).toBe("aabbccdd");
  });
});

describe("planner cost calculation", () => {
  it("computes cost correctly with known token counts", async () => {
    const { plannerCost } = await import("../src/schedule/planner-guard.js");
    // 10,000 input (fresh, excludes cache), 50,000 cache read, 20,000 cache write, 5,000 output
    const cost = plannerCost({ input: 10_000, cacheRead: 50_000, cacheWrite: 20_000, output: 5_000 });
    // Expected: 10000×3/1M + 50000×0.3/1M + 20000×3.75/1M + 5000×15/1M
    //         = 0.03 + 0.015 + 0.075 + 0.075 = 0.195
    expect(cost).toBeCloseTo(0.195, 6);
  });

  it("handles zero cache", async () => {
    const { plannerCost } = await import("../src/schedule/planner-guard.js");
    const cost = plannerCost({ input: 1_000_000, output: 1_000_000 });
    // 1M×3/1M + 1M×15/1M = 3 + 15 = 18
    expect(cost).toBeCloseTo(18, 6);
  });
});
