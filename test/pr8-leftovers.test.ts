/**
 * #465 PR8 · Leftovers: F18, F19, N30, X8, X9, X10.
 *
 * Tests written first (failing), then each fix applied.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach } from "vitest";
import { eq, and, inArray } from "drizzle-orm";
import { makeDb, seedCommitment, seedStep, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability, memoryPages,
  messages, plans, scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { addEntry, closeEntry, createPage, getEntries, deleteMemoryKeepAccountability } from "../src/memory/store.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { renderPageForCoach } from "../src/memory/writer.js";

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
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertTester();
});

// ── F18: close_goal in one transaction, cancel pending schedule entries ──

describe("F18 · close_goal transaction and schedule cancellation", () => {
  it("closing a goal drops its commitment, step, and cancels pending entries atomically", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, committed, "2026-12-02");

    // Create a pending schedule entry that points at the goal page
    const dueAt = new Date("2026-12-02T14:00:00Z");
    const tooLateAt = new Date("2026-12-02T16:00:00Z");
    const [schedEntry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt, tooLateAt, purpose: "Check-in", why: "test",
      createdBy: "planner", status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: schedEntry!.id, kind: "memory_page", ref: committed.goal.id.slice(0, 8),
    });

    // The person says "I'm done with reading"
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'm done with reading", createdAt: new Date("2026-12-01T14:00:00Z"),
    });

    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "close_goal", {
      page: `p:${committed.goal.id.slice(0, 8)}`,
      status: "done",
      quoted_words: "I'm done with reading",
    }, { at: new Date("2026-12-01T14:01:00Z"), budget, checker });

    expect(result.ok).toBe(true);

    // Goal page is done
    const [goalPage] = await db.select().from(memoryPages).where(eq(memoryPages.id, committed.goal.id));
    expect(goalPage!.status).toBe("done");

    // Commitment is closed
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("done");

    // Step is dropped
    const [se] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(se!.status).toBe("dropped");

    // Pending schedule entry is cancelled
    const [pe] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, schedEntry!.id));
    expect(pe!.status).toBe("cancelled");
  });
});

// ── F19: paused entries show on pages the coach opens ──

describe("F19 · paused entries visible on coach open_pages", () => {
  it("a paused commitment appears in open_pages output with [paused] marker", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Pause the commitment
    await db.update(memoryEntries)
      .set({ status: "paused", updatedAt: baseNow })
      .where(eq(memoryEntries.id, committed.commitment.id));

    const output = await renderPageForCoach(db, tester, committed.goal);
    expect(output).toContain(committed.commitment.text);
    expect(output).toContain("[paused]");
  });
});

// ── N30: close_item refuses milestones, points to close_milestone ──

describe("N30 · close_item refuses milestones", () => {
  it("close_item on a milestone returns error mentioning close_milestone", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const milestone = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "milestone",
      text: "Finish book 1", sourceMessageId: committed.yes.id, when: "2027-01-01",
    }, baseNow);
    const { addAccountabilityDetail } = await import("../src/memory/store.js");
    await addAccountabilityDetail(db, milestone.id, tester.id, { commitmentId: committed.commitment.id, routeVersion: 0 });

    const ref = `e:${milestone.id.slice(0, 8)}`;
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "close_item", { ref, status: "done" }, {
      at: baseNow, budget, checker,
    });

    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/close_milestone/i);
  });
});

// ── X8: dr: refs are banned from the writer's prompt ──

describe("X8 · no dr: refs in writer prompts", () => {
  it("writer.ts contains no 'dr: ref' text", () => {
    const writerSource = readFileSync("src/memory/writer.ts", "utf8");
    expect(writerSource.match(/\bdr: ref\b/)).toBeNull();
  });

  it("writer.ts contains no 'dr:' ref handling", () => {
    const writerSource = readFileSync("src/memory/writer.ts", "utf8");
    // No designRunRef function or dr: source validation
    expect(writerSource).not.toContain("designRunRef");
    expect(writerSource).not.toContain("designRunIds");
  });
});

// ── X9: deleteMemoryKeepAccountability deletes children before parents ──

describe("X9 · rebuild page delete sorts children first", () => {
  it("the page-delete sort uses tier (not a constant 0)", () => {
    // The bug: sort((a, b) => { return 0; }) — always returns 0, so the sort is a no-op.
    // The fix: sort by tier descending (higher tier = children first).
    // This test reads the source to verify the sort is not a constant 0.
    const source = readFileSync("src/memory/store.ts", "utf8");
    // The pagesToCheck sort must use tier, not return 0
    const leafFirst = source.indexOf("Delete leaf-first");
    expect(leafFirst).toBeGreaterThan(0);
    const sortIdx = source.indexOf(".sort(", leafFirst);
    expect(sortIdx).toBeGreaterThan(leafFirst);
    const nearby = source.slice(sortIdx, sortIdx + 80);
    expect(nearby).toContain("tier");
    expect(nearby).not.toContain("return 0");
  });
});

// ── X10: getAllLinks is deleted ──

describe("X10 · getAllLinks is dead code", () => {
  it("getAllLinks is not exported from store.ts", async () => {
    const store = await import("../src/memory/store.js");
    expect("getAllLinks" in store).toBe(false);
  });
});
