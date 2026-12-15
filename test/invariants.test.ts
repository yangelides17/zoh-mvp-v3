/**
 * G2 · Invariant tests, named after each promise.
 * Running the real command or reply path, never the helper.
 *
 * G9 · The store guards its own kinds.
 * Generic create, replace, correct and close refuse accountability kinds.
 *
 * Part of #465. Shared G2, G9 tools (looping over every tool × kind through
 * real code) are not built yet and move to round 2.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type Tester,
} from "../src/db/schema.js";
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

// ── G9: F7 — writer close_entry on a commitment ────────────────────────

describe("G9 · close_entry through the writer refuses a commitment (F7, PR3)", () => {
  it.fails("the writer cannot close a commitment without a quoted yes", async () => {
    // F7: the nightly writer can close a commitment with no yes.
    // Today close_entry succeeds because store-level closeEntry includes
    // "commitment" in closableTypes with no accountability guard.
    const committed = await seedCommitment(db, tester, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "day text", createdAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();

    const checker = new FakeClaudeModel("SAFE");
    const ctx = {
      db, tester, date: "2026-12-01", at: baseNow,
      openedPages: new Set([committed.goal.id]),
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

    // After the fix: the writer's close_entry refuses accountability entries.
    expect(result.ok).toBe(false);
  });
});
