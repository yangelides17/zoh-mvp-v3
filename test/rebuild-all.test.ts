import { describe, it, expect, beforeEach } from "vitest";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import { memoryChanges, memoryForgetTopics, memoryPages, messages, scheduleEntries, schedulePointers, testers } from "../src/db/schema.js";
import { deleteMemoryKeepForget, ensureRequiredPages, addEntry as addMemoryEntry } from "../src/memory/store.js";
import { isTesterActiveForPlanner, INACTIVE_DAYS } from "../src/schedule/planner-guard.js";
import { addEntry, pendingEntries, entryPointers } from "../src/schedule/store.js";
import { eq } from "drizzle-orm";

let db: Db;
let testerId: string;
const TZ = "America/New_York";
const now = new Date("2026-12-01T10:00:00Z");
let phoneSeq = 0;

async function insertTester(opts: { stopped?: boolean; lastText?: Date } = {}): Promise<string> {
  phoneSeq++;
  const phone = `+1908555${String(phoneSeq).padStart(4, "0")}`;
  const [t] = await db.insert(testers).values({
    phone,
    timeZone: TZ,
    timeZoneStatus: "confirmed",
    consentAt: new Date("2026-10-01T12:00:00Z"),
    contextStartedAt: new Date("2026-10-01T12:00:00Z"),
    stoppedAt: opts.stopped ? new Date("2026-11-20T12:00:00Z") : undefined,
  }).returning();
  if (opts.lastText) {
    await db.insert(messages).values({
      direction: "inbound", contactNumber: phone, content: "hi", createdAt: opts.lastText, updatedAt: opts.lastText,
    });
  }
  return t!.id;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  testerId = await insertTester({ lastText: new Date("2026-11-29T10:00:00Z") });
});

describe("deleteMemoryKeepForget", () => {
  it("deletes pages/entries/daily/changes but keeps forget topics", async () => {
    const { root } = await ensureRequiredPages(db, (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!, now);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100", content: "test", createdAt: now, updatedAt: now,
    }).returning();
    // Create entry with changelog so a memory_changes row exists
    await addMemoryEntry(db, { pageId: root.id, testerId, type: "fact", text: "a fact", sourceMessageId: msg!.id }, now, { timeZone: TZ });
    await db.insert(memoryForgetTopics).values({ testerId, topic: "divorce", at: now });

    // Verify memory_changes exist before rebuild
    const changesBefore = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changesBefore.length).toBeGreaterThan(0);

    await deleteMemoryKeepForget(db, testerId);

    // Pages and entries gone
    const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, testerId));
    expect(pages.length).toBe(0);

    // #307: memory_changes gone — rebuilt memory's timeline starts fresh
    const changesAfter = await db.select().from(memoryChanges).where(eq(memoryChanges.testerId, testerId));
    expect(changesAfter.length).toBe(0);

    // Forget topics preserved
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, testerId));
    expect(topics.length).toBe(1);
    expect(topics[0]!.topic).toBe("divorce");
  });
});

describe("isTesterActiveForPlanner", () => {
  it("returns true for an active tester who texted recently", async () => {
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;
    expect(await isTesterActiveForPlanner(db, tester, now)).toBe(true);
  });

  it("returns false for a stopped tester", async () => {
    const id = await insertTester({ stopped: true, lastText: new Date("2026-11-29T10:00:00Z") });
    const tester = (await db.select().from(testers).where(eq(testers.id, id)))[0]!;
    expect(await isTesterActiveForPlanner(db, tester, now)).toBe(false);
  });

  it("returns false for a tester who hasn't texted in 14+ days", async () => {
    const id = await insertTester({ lastText: new Date("2026-11-10T10:00:00Z") }); // 21 days ago
    const tester = (await db.select().from(testers).where(eq(testers.id, id)))[0]!;
    expect(await isTesterActiveForPlanner(db, tester, now)).toBe(false);
  });

  it("returns false for a tester with no texts at all", async () => {
    const [t] = await db.insert(testers).values({
      phone: "+19085550199",
      timeZone: TZ,
      timeZoneStatus: "confirmed",
      consentAt: now,
      contextStartedAt: now,
    }).returning();
    expect(await isTesterActiveForPlanner(db, t!, now)).toBe(false);
  });
});

describe("post-rebuild: cancel broken pointers", () => {
  it("a schedule entry pointing at a deleted page can be cancelled", async () => {
    const tester = (await db.select().from(testers).where(eq(testers.id, testerId)))[0]!;
    const { root } = await ensureRequiredPages(db, tester, now);

    // Create a schedule entry pointing at the root page
    const added = await addEntry(db, {
      testerId,
      dueAt: new Date(now.getTime() + 60 * 60_000),
      purpose: "Test",
      why: "testing",
      createdBy: "planner",
      pointers: [{ kind: "memory_page", ref: root.id }],
      reason: "test",
      now,
    });
    expect("entry" in added).toBe(true);
    const entryId = (added as { entry: { id: string } }).entry.id;

    // Delete memory (simulating a rebuild)
    await deleteMemoryKeepForget(db, testerId);

    // The page no longer exists
    const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, testerId));
    expect(pages.length).toBe(0);

    // The entry's pointer now points at nothing — it should be cancellable
    const ptrs = await entryPointers(db, entryId);
    expect(ptrs.length).toBe(1);
    expect(ptrs[0]!.kind).toBe("memory_page");

    // Cancel it (the rebuild CLI does this check)
    const { cancelEntry: cancel } = await import("../src/schedule/store.js");
    const result = await cancel(db, entryId, "rebuild: broken pointer", "planner", now);
    expect(result.ok).toBe(true);

    // Verify cancelled
    const after = await pendingEntries(db, testerId);
    expect(after.length).toBe(0);
  });
});
