/**
 * #465 PR8 · Leftovers: F18, F19, N30, X8, X9, X10.
 *
 * Tests written first (failing), then each fix applied.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment, seedStep, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryPages,
  messages, plans, scheduleEntries, schedulePointers,
  testers, type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage, deleteMemoryKeepAccountability } from "../src/memory/store.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { renderPageForCoach } from "../src/memory/writer.js";
import type { ScheduleHook } from "../src/memory/store.js";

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

  // ── F18.1: cancel rhythm texts too ──

  it("closing a goal cancels pending schedule entries pointing at rhythms on the goal page", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Create a pending schedule entry that points at the rhythm (memory_entry pointer)
    const dueAt = new Date("2026-12-02T14:00:00Z");
    const tooLateAt = new Date("2026-12-02T16:00:00Z");
    const [rhythmSchedEntry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt, tooLateAt, purpose: "Rhythm reminder", why: "test",
      createdBy: "planner", status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: rhythmSchedEntry!.id, kind: "memory_entry", ref: committed.rhythm.id.slice(0, 8),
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

    // The rhythm's pending schedule entry must be cancelled
    const [pe] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, rhythmSchedEntry!.id));
    expect(pe!.status).toBe("cancelled");
  });

  // ── F18.2: onAccountabilityChange called after transaction ──

  it("calls scheduleHook.onAccountabilityChange after the transaction", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'm done with reading", createdAt: new Date("2026-12-01T14:00:00Z"),
    });

    const onAccountabilityChange = vi.fn(async () => {});
    const scheduleHook: ScheduleHook = { onAccountabilityChange };

    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const at = new Date("2026-12-01T14:01:00Z");
    const result = await runMemoryTool(db, tester, "close_goal", {
      page: `p:${committed.goal.id.slice(0, 8)}`,
      status: "done",
      quoted_words: "I'm done with reading",
    }, { at, budget, checker, scheduleHook });

    expect(result.ok).toBe(true);
    expect(onAccountabilityChange).toHaveBeenCalledOnce();
    expect(onAccountabilityChange).toHaveBeenCalledWith(db, tester.id, at);
  });

  // ── F18.3: dropCommitmentDependents drops paused entries ──

  it("closing a commitment drops its paused rhythms too", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Pause the rhythm
    await db.update(memoryEntries)
      .set({ status: "paused", updatedAt: baseNow })
      .where(eq(memoryEntries.id, committed.rhythm.id));

    // Close the commitment via close_goal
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

    // The paused rhythm must be dropped
    const [rhythm] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.rhythm.id));
    expect(rhythm!.status).toBe("dropped");
  });

  // ── F18.4: throw on closeEntry failure, filter by tester ID ──

  it("close_goal cancels schedule entries only for this tester, not others with the same ref prefix", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Create a second tester (no goalSlug to avoid FK issues)
    const [tester2] = await db.insert(testers).values({
      phone: "+19085550200",
      name: "Bob",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      phase: "active",
      consentAt: new Date("2026-11-01T12:00:00Z"),
      contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning();

    const goalRef = committed.goal.id.slice(0, 8);

    // Create pending entries for both testers with the same ref
    const dueAt = new Date("2026-12-02T14:00:00Z");
    const tooLateAt = new Date("2026-12-02T16:00:00Z");
    const [t1Entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt, tooLateAt, purpose: "Check-in", why: "test",
      createdBy: "planner", status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: t1Entry!.id, kind: "memory_page", ref: goalRef,
    });
    const [t2Entry] = await db.insert(scheduleEntries).values({
      testerId: tester2!.id, dueAt, tooLateAt, purpose: "Check-in", why: "test",
      createdBy: "planner", status: "pending", createdAt: baseNow, updatedAt: baseNow,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: t2Entry!.id, kind: "memory_page", ref: goalRef,
    });

    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I'm done with reading", createdAt: new Date("2026-12-01T14:00:00Z"),
    });

    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "close_goal", {
      page: `p:${goalRef}`,
      status: "done",
      quoted_words: "I'm done with reading",
    }, { at: new Date("2026-12-01T14:01:00Z"), budget, checker });

    expect(result.ok).toBe(true);

    // Tester 1's entry is cancelled
    const [pe1] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, t1Entry!.id));
    expect(pe1!.status).toBe("cancelled");

    // Tester 2's entry is NOT cancelled
    const [pe2] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, t2Entry!.id));
    expect(pe2!.status).toBe("pending");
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

// ── X8: designRuns parameter removed from writer ──

describe("X8 · designRuns cleanup", () => {
  it("runCompareStep does not accept a designRuns parameter", async () => {
    const { runCompareStep } = await import("../src/memory/writer.js");
    // After cleanup, runCompareStep takes 4 params (model, transcript, fileChunkTexts, currentEntries)
    // Before cleanup it took 5 (model, transcript, designRuns, fileChunkTexts, currentEntries)
    expect(runCompareStep.length).toBe(4);
  });

  it("WriterContextOpts has no designRuns field", () => {
    const writerSource = readFileSync("src/memory/writer.ts", "utf8");
    // The interface should not contain designRuns
    const ifaceStart = writerSource.indexOf("interface WriterContextOpts");
    const ifaceEnd = writerSource.indexOf("}", ifaceStart);
    const ifaceBody = writerSource.slice(ifaceStart, ifaceEnd);
    expect(ifaceBody).not.toContain("designRuns");
  });
});

// ── X9: deleteMemoryKeepAccountability keeps commitments, drops empty pages ──

describe("X9 · deleteMemoryKeepAccountability functional test", () => {
  it("keeps commitment page and to-do, deletes empty area and empty project", async () => {
    // Create the tree: root → area → goal (with commitment + to-do) + empty project
    const { ensureRequiredPages } = await import("../src/memory/store.js");
    const { root } = await ensureRequiredPages(db, tester, baseNow);

    // Area page with a goal that has accountability entries
    const areaResult = await createPage(db, tester.id, { kind: "area", title: "Life", parentId: root.id }, baseNow);
    if (!areaResult.ok) throw new Error(areaResult.error);
    const area = areaResult.value;

    const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Read more", parentId: area.id }, baseNow);
    if (!goalResult.ok) throw new Error(goalResult.error);
    const goal = goalResult.value;

    const [sourceMsg] = await db.select().from(messages).where(eq(messages.contactNumber, tester.phone)).limit(1);
    const commitment = await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "commitment", text: "Read 10 pages daily", sourceMessageId: sourceMsg!.id }, baseNow);
    await addAccountabilityDetail(db, commitment.id, tester.id, { quotedYes: "I will", quoteMessageId: sourceMsg!.id, routeVersion: 0 });

    const todo = await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "todo", text: "Buy the book", when: "2026-12-05", sourceMessageId: sourceMsg!.id }, baseNow);
    await addAccountabilityDetail(db, todo.id, tester.id, { commitmentId: commitment.id });

    // Empty area with an empty goal page inside it (no entries in either)
    const emptyAreaResult = await createPage(db, tester.id, { kind: "area", title: "Empty Area", parentId: root.id }, baseNow);
    if (!emptyAreaResult.ok) throw new Error(emptyAreaResult.error);
    const emptyArea = emptyAreaResult.value;

    const emptyGoalResult = await createPage(db, tester.id, { kind: "goal", title: "Empty Goal", parentId: emptyArea.id }, baseNow);
    if (!emptyGoalResult.ok) throw new Error(emptyGoalResult.error);
    const emptyGoal = emptyGoalResult.value;

    // Also an empty project (tier 1, no children) to test a pure leaf deletion
    const emptyProjectResult = await createPage(db, tester.id, { kind: "project", title: "Empty Project", parentId: root.id }, baseNow);
    if (!emptyProjectResult.ok) throw new Error(emptyProjectResult.error);
    const emptyProject = emptyProjectResult.value;

    // Run deleteMemoryKeepAccountability
    await deleteMemoryKeepAccountability(db, tester.id);

    // The commitment page and its to-do survive
    const [commitmentRow] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitment.id));
    expect(commitmentRow).toBeDefined();
    const [todoRow] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, todo.id));
    expect(todoRow).toBeDefined();
    const [goalRow] = await db.select().from(memoryPages).where(eq(memoryPages.id, goal.id));
    expect(goalRow).toBeDefined();

    // The empty project is deleted (pure leaf, no entries)
    const [emptyProjectRow] = await db.select().from(memoryPages).where(eq(memoryPages.id, emptyProject.id));
    expect(emptyProjectRow).toBeUndefined();

    // The empty area is deleted once its child (empty goal) was deleted first
    const [emptyGoalRow] = await db.select().from(memoryPages).where(eq(memoryPages.id, emptyGoal.id));
    expect(emptyGoalRow).toBeUndefined();
    const [emptyAreaRow] = await db.select().from(memoryPages).where(eq(memoryPages.id, emptyArea.id));
    expect(emptyAreaRow).toBeUndefined();
  });
});

// ── X10: getAllLinks is deleted ──

describe("X10 · getAllLinks is dead code", () => {
  it("getAllLinks is not exported from store.ts", async () => {
    const store = await import("../src/memory/store.js");
    expect("getAllLinks" in store).toBe(false);
  });
});

// ---- Shared-rhythm cleanup (#465 X12 leftover from #476) ----

describe("a rhythm shared between commitments stays until all are ended", () => {
  async function setupSharedRhythm() {
    const c = await seedCommitment(db, tester, baseNow, { commitment: "Study 2 hours", rhythm: "Every evening" });
    // A second commitment sharing the same rhythm.
    const [msg2] = await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "yes to flashcards", createdAt: baseNow }).returning();
    const c2 = await addEntry(db, { pageId: c.goal.id, testerId: tester.id, type: "commitment", text: "Flashcards daily", sourceMessageId: msg2!.id }, baseNow);
    await addAccountabilityDetail(db, c2.id, tester.id, { quotedYes: "yes", quoteMessageId: msg2!.id, routeVersion: 0 });
    // Link the existing rhythm to also serve c2.
    const { memoryEntryAccountability: mea } = await import("../src/db/schema.js");
    await db.update(mea).set({ servesCommitments: [c.commitment.id, c2.id] }).where(eq(mea.entryId, c.rhythm.id));
    return { c, c2, rhythm: c.rhythm, goal: c.goal };
  }

  const budget = (): LookupBudget => ({ lookups: 0, searches: 0 });
  const checker = new FakeClaudeModel("SAFE");

  it("closing the first commitment leaves the shared rhythm open", async () => {
    const { c, rhythm } = await setupSharedRhythm();
    await runMemoryTool(db, tester, "close_item", { ref: `e:${c.commitment.id.slice(0, 8)}`, status: "done", quoted_words: "I'm in" }, { at: baseNow, budget: budget(), checker });
    const [r] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, rhythm.id));
    expect(r!.status).toBe("open");
  });

  it("closing both commitments drops the shared rhythm", async () => {
    const { c, c2, rhythm } = await setupSharedRhythm();
    const r1 = await runMemoryTool(db, tester, "close_item", { ref: `e:${c.commitment.id.slice(0, 8)}`, status: "done", quoted_words: "I'm in" }, { at: baseNow, budget: budget(), checker });
    expect(r1.ok).toBe(true);
    const r2 = await runMemoryTool(db, tester, "close_item", { ref: `e:${c2.id.slice(0, 8)}`, status: "done", quoted_words: "I'm in" }, { at: baseNow, budget: budget(), checker });
    expect(r2.ok).toBe(true);
    const [r] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, rhythm.id));
    expect(r!.status).toBe("dropped");
  });

  it("close_goal drops all commitments and the shared rhythm in one go", async () => {
    const { goal, rhythm } = await setupSharedRhythm();
    await runMemoryTool(db, tester, "close_goal", { page: `p:${goal.id.slice(0, 8)}`, status: "done", quoted_words: "I'm in" }, { at: baseNow, budget: budget(), checker });
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.pageId, goal.id));
    const commitments = entries.filter((e) => e.type === "commitment");
    const rhythms = entries.filter((e) => e.type === "rhythm");
    for (const c of commitments) expect(c.status).toBe("done");
    for (const r of rhythms) expect(r.status).toBe("dropped");
  });
});
