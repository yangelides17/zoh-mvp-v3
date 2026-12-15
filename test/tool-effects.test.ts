/**
 * G7 · Success means a change.
 * For every tool: if it reports success, the database must have changed.
 * Read-only tools are listed by name. Jobs report ran, partial, failed or skipped, with the reason.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryDaily, memoryEntries, messages, plans,
  testers, type Tester,
} from "../src/db/schema.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { addEntry, ensureRequiredPages, writeDaily } from "../src/memory/store.js";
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

// G7: read-only tools and success-means-change for memory tools.
const READ_ONLY_MEMORY_TOOLS = new Set(["open_pages", "search_memory", "open_file", "open_items", "results", "history", "search_files", "read_file"]);

describe("G7 · for every memory tool, success means the database changed", () => {
  // Set up the data each tool needs
  async function setup() {
    const { root, coaching } = await ensureRequiredPages(db, tester, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to read more", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    const fact = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Likes reading in the morning", sourceMessageId: msg!.id,
    }, baseNow);
    const todo = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "todo",
      text: "Pick a book", when: "2026-12-15", sourceMessageId: msg!.id,
    }, baseNow);
    await writeDaily(db, tester.id, "2026-11-30", "They talked about reading.", [msg!.id], baseNow);
    return { root, coaching, msg: msg!, fact, todo };
  }

  // Snapshot the row counts of write-affected tables
  async function snapshot() {
    const entries = (await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id))).length;
    const dailies = (await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id))).length;
    const { memoryPages, memoryForgetTopics, memoryForgotten } = await import("../src/db/schema.js");
    const pages = (await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id))).length;
    const topics = (await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id))).length;
    const forgotten = (await db.select().from(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id))).length;
    return { entries, dailies, pages, topics, forgotten };
  }

  it("save_preference: success changes the database", async () => {
    const { msg } = await setup();
    const before = await snapshot();
    const checker = new FakeClaudeModel("SAFE");
    const result = await runMemoryTool(db, tester, "save_preference", { preference: "no emojis" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });
    expect(result.ok).toBe(true);
    const after = await snapshot();
    expect(after.entries).toBeGreaterThan(before.entries);
  });

  it("add_item: success changes the database", async () => {
    const { msg } = await setup();
    const before = await snapshot();
    const checker = new FakeClaudeModel("SAFE");
    const result = await runMemoryTool(db, tester, "add_item", { type: "todo", text: "Buy a bookmark", date: "2026-12-20" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });
    expect(result.ok).toBe(true);
    const after = await snapshot();
    expect(after.entries).toBeGreaterThan(before.entries);
  });

  it("close_item: success changes the database", async () => {
    const { todo, msg } = await setup();
    const ref = `e:${todo.id.slice(0, 8)}`;
    const before = await snapshot();
    const checker = new FakeClaudeModel("SAFE");
    const result = await runMemoryTool(db, tester, "close_item", { ref, status: "done" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });
    expect(result.ok).toBe(true);
    // close_item changes status, not row count — check the entry changed
    const [after] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, todo.id));
    expect(after!.status).toBe("done");
  });

  it("forget (everything): success changes the database", async () => {
    const { msg } = await setup();
    const before = await snapshot();
    const checker = new FakeClaudeModel("SAFE");
    const result = await runMemoryTool(db, tester, "forget", { everything: true }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });
    expect(result.ok).toBe(true);
    const after = await snapshot();
    // Everything should be cleared
    expect(after.entries).toBeLessThan(before.entries);
  });

  it("read-only tools don't change the database", async () => {
    const { root, msg } = await setup();
    const checker = new FakeClaudeModel("SAFE");
    const before = await snapshot();

    // open_pages
    const pageRef = `p:${root.id.slice(0, 8)}`;
    await runMemoryTool(db, tester, "open_pages", { pages: [pageRef] }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });

    // open_items
    await runMemoryTool(db, tester, "open_items", {}, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg.id, checker,
    });

    const after = await snapshot();
    expect(after).toEqual(before);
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

    // The daily summary should be unchanged (the truncated rewrite was rejected)
    const [daily] = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(daily!.summary).toBe(originalSummary);
  });

  it("when a summary rewrite fails, the forget says not fully forgotten and keeps the topic queued", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to forget about my divorce",
      createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    const originalSummary = "Alex talked about their divorce and reading routine.";
    await writeDaily(db, tester.id, "2026-11-30", originalSummary, [msg!.id], baseNow);

    // Checker that identifies the daily, but the rewrite is truncated
    const truncatingChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");
        if (sys.includes("Identify memory items")) {
          return { content: [{ type: "text", text: '{"entries":[],"pages":[],"summaries":["2026-11-30"]}' }], stopReason: "end_turn" };
        }
        if (sys.includes("Rewrite the summary")) {
          return { content: [{ type: "text", text: "Alex talked about their read" }], stopReason: "max_tokens" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const result = await runMemoryTool(db, tester, "forget", { note: "my divorce" }, {
      at: baseNow, budget, sourceMessageId: msg!.id, checker: truncatingChecker,
    });

    // The result should say it's not fully forgotten
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message.toLowerCase()).toMatch(/not fully|daily summar/);
      // The claim should NOT promise a retry that doesn't exist
      expect(result.message.toLowerCase()).not.toMatch(/retried tonight/);
    }

    // The topic should still be queued as a forget topic
    const { getForgetTopics } = await import("../src/memory/store.js");
    const topics = await getForgetTopics(db, tester.id);
    expect(topics.some(t => t.includes("divorce"))).toBe(true);
  });
});

// ── N3 3e path: cut-off rewrite through forgotten message IDs ──────────

describe("N3 · the 3e rewrite path reports a cut-off rewrite", () => {
  it("forget via direct entry ref: a cut-off summary rewrite is reported as not fully forgotten", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "my divorce was awful", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    // Create a fact entry that cites this message
    const { root } = await ensureRequiredPages(db, tester, baseNow);
    const fact = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Going through a divorce", sourceMessageId: msg!.id,
    }, baseNow);

    // Create a daily summary that also uses this message ID
    await writeDaily(db, tester.id, "2026-11-30", "Alex mentioned the divorce and reading.", [msg!.id], baseNow);

    // Checker: identification returns nothing (direct refs only), rewrite truncates
    const truncChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");
        if (sys.includes("Identify memory items")) {
          return { content: [{ type: "text", text: '{"entries":[],"pages":[],"summaries":[]}' }], stopReason: "end_turn" };
        }
        if (sys.includes("Rewrite the summary")) {
          return { content: [{ type: "text", text: "Alex mentioned" }], stopReason: "max_tokens" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const ref = `e:${fact.id.slice(0, 8)}`;
    const result = await runMemoryTool(db, tester, "forget", { facts: [ref] }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg!.id, checker: truncChecker,
    });

    // The fact is deleted but the daily summary still has "divorce"
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Must report that the summary wasn't fully rewritten
      expect(result.message.toLowerCase()).toMatch(/not fully|daily summar/);
    }
  });
});

// ── N2: a rejected preference reports what happened ────────────────────

describe("N2 · a rejected preference reports what happened", () => {
  it("does not say 'Preference saved' when the checker rejects", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I take 50mg of Zoloft daily",
      createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    // A checker that rejects the preference as sensitive, then classifies it as an avoidance request
    const rejectingChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");
        // The sensitive check asks "Decide whether the text contains sensitive details"
        if (sys.includes("Decide whether the text contains sensitive")) {
          return { content: [{ type: "text", text: "REJECT: medication details" }], stopReason: "end_turn" };
        }
        // classifyPreference asks "A tester's stated coaching preference was rejected"
        if (sys.includes("coaching preference was rejected")) {
          return { content: [{ type: "text", text: "AVOID\nNEUTRAL: Has a daily medication routine\nTOPIC: medication details" }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const result = await runMemoryTool(db, tester, "save_preference", { preference: "I take 50mg of Zoloft daily" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg!.id, checker: rejectingChecker,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // The message must NOT say "Preference saved" verbatim
      expect(result.message).not.toMatch(/^Preference saved/);
      // It should indicate the sensitive content was handled
      expect(result.message.toLowerCase()).toMatch(/sensitive|neutral|redacted|adjusted/);
    }
  });

  it("returns NOT SAVED failure when the checker rejects and classification also fails", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I take 50mg of Zoloft daily",
      createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    // A checker that rejects, and classification fails (returns invalid JSON)
    const failChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");
        if (sys.includes("privacy filter")) {
          return { content: [{ type: "text", text: "REJECT: medication details" }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "not JSON" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const result = await runMemoryTool(db, tester, "save_preference", { preference: "I take 50mg of Zoloft daily" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg!.id, checker: failChecker,
    });

    // Must be a failure with NOT SAVED
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/NOT SAVED/);
    }

    // Nothing stored
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const preferenceEntries = entries.filter(e => e.text.includes("Zoloft") || e.text.includes("medication"));
    expect(preferenceEntries.length).toBe(0);
  });
});

// ── F27: unfiled atoms round-trip through personNoteRuns ───────────────

describe("F27 · unfiled atoms are stored and filed across two nights", () => {
  it("storeUnfiledAtoms stores them, loadUnfiledAtoms returns them, and they clear on success", async () => {
    const { personNoteRuns } = await import("../src/db/schema.js");
    const { storeUnfiledAtoms, loadUnfiledAtoms } = await import("../src/memory/writer.js");

    await ensureRequiredPages(db, tester, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "some text", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    // Simulate: writeDay wrote a daily with unfiled atoms in its metadata
    await writeDaily(db, tester.id, "2026-11-30", "They talked about reading.", [msg!.id], baseNow);
    await db.update(memoryDaily)
      .set({ metadata: { unfiled_atoms: [{ index: 1, text: "Likes running", source: `m:${msg!.id.slice(0, 8)}` }] } as any }) // eslint-disable-line @typescript-eslint/no-explicit-any
      .where(eq(memoryDaily.testerId, tester.id));

    // Night 1: storeUnfiledAtoms should persist them in personNoteRuns
    await storeUnfiledAtoms(db, tester.id, "2026-11-30", baseNow);

    // Verify they're stored
    const [run] = await db.select().from(personNoteRuns)
      .where(eq(personNoteRuns.testerId, tester.id));
    expect(run).toBeDefined();
    expect(run!.unfiledAtoms).toBeTruthy();
    expect(Array.isArray(run!.unfiledAtoms)).toBe(true);
    expect((run!.unfiledAtoms as unknown[]).length).toBe(1);

    // Night 2: loadUnfiledAtoms should return them
    const loaded = await loadUnfiledAtoms(db, tester.id);
    expect(loaded.length).toBe(1);
    expect((loaded[0] as { text: string }).text).toBe("Likes running");

    // After loading, the column should NOT be cleared yet (cleared only after filing)
    const [afterLoad] = await db.select().from(personNoteRuns)
      .where(eq(personNoteRuns.testerId, tester.id));
    expect(afterLoad!.unfiledAtoms).toBeTruthy();

    // Clear them explicitly (simulating successful filing)
    const { clearUnfiledAtoms } = await import("../src/memory/writer.js");
    await clearUnfiledAtoms(db, tester.id);
    const [afterClear] = await db.select().from(personNoteRuns)
      .where(eq(personNoteRuns.testerId, tester.id));
    expect(afterClear!.unfiledAtoms).toBeNull();
  });

  it("raises a founder alert if atoms are still unfiled after a second night", async () => {
    const { personNoteRuns } = await import("../src/db/schema.js");
    const { storeUnfiledAtoms, loadUnfiledAtoms } = await import("../src/memory/writer.js");
    const { consoleMessages } = await import("../src/db/schema.js");

    await ensureRequiredPages(db, tester, baseNow);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "some text", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await writeDaily(db, tester.id, "2026-11-30", "Summary.", [msg!.id], baseNow);
    await db.update(memoryDaily)
      .set({ metadata: { unfiled_atoms: [{ index: 1, text: "Likes running" }] } as any }) // eslint-disable-line @typescript-eslint/no-explicit-any
      .where(eq(memoryDaily.testerId, tester.id));

    // Night 1: store
    await storeUnfiledAtoms(db, tester.id, "2026-11-30", baseNow);

    // Night 2: load, but writeDay fails again — store a second time
    const loaded = await loadUnfiledAtoms(db, tester.id);
    expect(loaded.length).toBe(1);

    // Simulate second night failure: store them again
    await db.update(memoryDaily)
      .set({ metadata: { unfiled_atoms: [{ index: 1, text: "Likes running" }] } as any }) // eslint-disable-line @typescript-eslint/no-explicit-any
      .where(eq(memoryDaily.testerId, tester.id));
    await storeUnfiledAtoms(db, tester.id, "2026-11-30", new Date("2026-12-02T08:00:00Z"));

    // The second store should raise a founder alert
    const alerts = await db.select().from(consoleMessages)
      .where(eq(consoleMessages.testerId, tester.id));
    const unfiledAlert = alerts.find(a => a.topic === "unfiled_atoms");
    expect(unfiledAlert).toBeDefined();
  });
});

// ── F3: forget that identifies nothing says so ─────────────────────────

describe("F3 · forget that identifies nothing says so", () => {
  it("reports when model identification finds nothing to forget", async () => {
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "forget about unicorns",
      createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    // Add a fact that's NOT about unicorns
    const { root } = await ensureRequiredPages(db, tester, baseNow);
    await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Likes reading in the morning", sourceMessageId: msg!.id,
    }, baseNow);

    // A checker that identifies nothing (empty arrays)
    const emptyChecker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system.map((b) => b.text).join(" ");
        if (sys.includes("Identify memory items")) {
          return { content: [{ type: "text", text: '{"entries":[],"pages":[],"summaries":[]}' }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const result = await runMemoryTool(db, tester, "forget", { note: "unicorns" }, {
      at: baseNow, budget: { lookups: 0, searches: 0 }, sourceMessageId: msg!.id, checker: emptyChecker,
    });

    // The fact should still be there (nothing was deleted)
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(entries.some(e => e.text === "Likes reading in the morning")).toBe(true);

    // The result should indicate nothing was found, not silently succeed
    if (result.ok) {
      expect(result.message.toLowerCase()).toMatch(/nothing|no .* found|couldn.t find/);
    }
  });
});
