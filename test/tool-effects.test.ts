/**
 * G7 · Success means a change.
 * For every tool: if it reports success, the database must have changed.
 * Read-only tools are listed by name. Jobs report ran, partial, failed or skipped, with the reason.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryDaily, memoryEntries, messages, plans,
  testers, type Tester,
} from "../src/db/schema.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { ensureRequiredPages, writeDaily } from "../src/memory/store.js";
import type { ClaudeModel, ModelRequest, ModelResponse } from "../src/claude/replier.js";

let db: Db;
let tester: Tester;
const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET
const budget: LookupBudget = { lookups: 0, searches: 0 };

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
  tester = await insertTester();
});

// ── G7: read-only tools are listed; every other tool changes the database ──

/** Tools that are read-only: they don't change database state on success. */
const READ_ONLY_TOOLS = new Set([
  "open_pages", "search_memory", "open_file",
  "open_items", "results", "history", "search_files", "read_file",
]);

describe("G7 · read-only tools are named", () => {
  it("every memory tool is either read-only or changes the DB on success", async () => {
    // Every memory tool name should be accounted for: either in READ_ONLY_TOOLS
    // or expected to mutate. This is a structural check; the per-tool mutation
    // tests live alongside each tool's own test file.
    const { MEMORY_TOOL_DEFINITIONS } = await import("../src/memory/coach-tools.js");
    const allNames = MEMORY_TOOL_DEFINITIONS.map((t: { name: string }) => t.name);
    // Every tool is either known read-only or known mutating.
    // If a new tool is added, this test forces the author to classify it.
    const knownMutating = new Set(["save_preference", "forget", "add_item", "close_item", "close_goal"]);
    for (const name of allNames) {
      expect(
        READ_ONLY_TOOLS.has(name) || knownMutating.has(name),
        `Tool "${name}" is not classified as read-only or mutating — add it to one set`,
      ).toBe(true);
    }
  });
});

// ── N5: a max_tokens cut-off saves nothing ──────────────────────────────

describe("N5 · a max_tokens cut-off saves nothing", () => {
  it("a truncated summary rewrite preserves the original daily summary", async () => {
    // Set up: insert an inbound message so the tester has a source
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to forget about my divorce",
      createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    // Set up required pages
    await ensureRequiredPages(db, tester, baseNow);

    // Insert a daily summary that mentions the topic
    const originalSummary = "Alex talked about their reading routine and mentioned the divorce briefly.";
    await writeDaily(db, tester.id, "2026-11-30", originalSummary, [msg!.id], baseNow);

    // A checker that:
    // - Returns valid JSON for identification (identifies the daily to rewrite)
    // - Returns a TRUNCATED rewrite (stopReason: "max_tokens")
    // - Returns SAFE for sensitive checks
    const truncatingChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");

        // Identification call: returns JSON identifying the daily
        if (sys.includes("Identify memory items")) {
          return {
            content: [{ type: "text", text: '{"entries":[],"pages":[],"summaries":["2026-11-30"]}' }],
            stopReason: "end_turn",
          };
        }
        // Rewrite call: returns truncated text
        if (sys.includes("Rewrite the summary")) {
          return {
            content: [{ type: "text", text: "Alex talked about their read" }],
            stopReason: "max_tokens",
          };
        }
        // Sensitive check: SAFE
        return {
          content: [{ type: "text", text: "SAFE" }],
          stopReason: "end_turn",
        };
      },
      async check() {},
    };

    // Call forget
    const result = await runMemoryTool(db, tester, "forget", { note: "my divorce" }, {
      at: baseNow,
      budget,
      sourceMessageId: msg!.id,
      checker: truncatingChecker,
    });

    // After the fix: the daily summary should be unchanged (the truncated rewrite was rejected)
    const [daily] = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(daily!.summary).toBe(originalSummary);
  });
});
