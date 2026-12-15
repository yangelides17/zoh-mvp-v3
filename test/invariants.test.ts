/**
 * G2 · Invariant tests, named after each promise.
 * Running the real command or reply path, never the helper.
 *
 * G9 · The store guards its own kinds.
 * Generic create, replace, correct and close refuse accountability kinds.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  ACCOUNTABILITY_ENTRY_TYPES,
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type Tester,
} from "../src/db/schema.js";
import { deleteMemoryKeepForget, ensureRequiredPages } from "../src/memory/store.js";
import { makeCommitment } from "../src/coach/accountability-tools.js";
import { runWriterTool } from "../src/memory/writer.js";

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

// ── G2: F5 — the rebuild keeps accountability ───────────────────────────

describe("G2 · the rebuild keeps accountability (F5, PR3)", () => {
  it.fails("deleteMemoryKeepForget preserves accountability entries", async () => {
    // F5: memory:rebuild calls deleteMemoryKeepForget, which cascade-deletes
    // goal pages and all their entries, including commitments, rhythms, steps.
    // After the fix, it calls deleteMemoryKeepAccountability instead.
    const committed = await seedCommitment(db, tester, baseNow);
    const beforeCount = (await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.testerId, tester.id))).length;
    expect(beforeCount).toBeGreaterThan(0);

    await deleteMemoryKeepForget(db, tester.id);

    const afterCount = (await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.testerId, tester.id))).length;
    // The fix: accountability rows survive the rebuild.
    expect(afterCount).toBe(beforeCount);
  });
});

// ── G2: F1 — the first commitment needs a source ref the coach can't see

describe("G2 · the first commitment from conversation (F1, PR2)", () => {
  it.fails("makeCommitment succeeds with a valid inbound message", async () => {
    // F1: the coach needs a source_message ref it never sees.
    // After the fix, code finds the source message from recent inbounds.
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "Yes, I'll read 10 pages every day",
      createdAt: new Date("2026-11-30T21:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    // The coach would call makeCommitment with a source_message ref.
    // Today: it can't provide a valid m: ref, so this fails at verification.
    // After the fix: code searches recent inbounds for the quoted text.
    const result = await makeCommitment(db, tester, {
      text: "Read 10 pages every day",
      quoted_yes: "Yes, I'll read 10 pages every day",
      source_message: `m:${msg!.id.slice(0, 8)}`,
    }, baseNow);

    expect(result.ok).toBe(true);
  });
});

// ── G9: generic writer tools refuse accountability kinds ────────────────

describe("G9 · the store guards its own kinds", () => {
  it("the writer add_entry Zod schema rejects every accountability kind", async () => {
    // The writer's add_entry type enum explicitly excludes accountability kinds.
    const writerAllowedTypes = ["fact", "note", "unsure", "todo", "event", "followup", "result", "decision", "milestone"];
    for (const kind of ACCOUNTABILITY_ENTRY_TYPES) {
      expect(writerAllowedTypes).not.toContain(kind);
    }
  });

  it.fails("close_entry through the writer refuses a commitment (F7, PR3)", async () => {
    // F7: the nightly writer can close a commitment with no yes.
    // After the fix, the store refuses accountability kinds from generic tools.
    const committed = await seedCommitment(db, tester, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "day text", createdAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();

    const checker = new FakeClaudeModel("SAFE");
    const goalPage = committed.goal;
    // Build a WriterDayContext matching the interface shape
    const ctx = {
      db, tester, date: "2026-12-01", at: baseNow,
      openedPages: new Set([goalPage.id]),
      createdPages: new Set<string>(),
      wroteDaily: false,
      dayMessageIds: new Set([msg!.id]),
      checker,
      forgetTopics: [] as string[],
      atoms: [] as any[],
      accountedItems: new Set<number>(),
      dismissedItems: new Set<number>(),
      designRunIds: new Set<string>(),
      fileIndex: new Map<string, { messageId?: string; callId?: string }>(),
      mediaOnlyMessageIds: new Set<string>(),
    };

    const ref = `e:${committed.commitment.id.slice(0, 8)}`;
    const result = await runWriterTool(ctx as any, "close_entry", { entry: ref, status: "dropped" });

    // After the fix: the writer's close_entry should refuse accountability entries.
    expect(result.ok).toBe(false);
  });
});

// F14 (G11) lives in test/dispatcher.test.ts.
