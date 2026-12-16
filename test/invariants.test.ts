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
import { makeDb, seedCommitment, seedStep, FakeClaudeModel } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  ACCOUNTABILITY_ENTRY_TYPES,
  memoryEntries, memoryEntryAccountability,
  messages, plans, testers, type MemoryEntryType, type Tester,
} from "../src/db/schema.js";
import { runWriterTool } from "../src/memory/writer.js";
import { addEntry, closeEntry, correctEntry, replaceEntry, ensureRequiredPages } from "../src/memory/store.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import type { ClaudeModel, ModelRequest, ModelResponse } from "../src/claude/replier.js";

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

/** Build a writer tool context for testing. Returns ctx and a valid m: ref for sources. */
async function writerCtx(committed: Awaited<ReturnType<typeof seedCommitment>>) {
  const [msg] = await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "day text", createdAt: new Date("2026-12-01T12:00:00Z"),
  }).returning();
  const msgRef = `m:${msg!.id.slice(0, 8)}`;
  const ctx = {
    db, tester, date: "2026-12-01", at: baseNow,
    openedPages: new Set([committed.goal.id]),
    createdPages: new Set<string>(),
    wroteDaily: false,
    dayMessageIds: new Set([msg!.id]),
    checker: new FakeClaudeModel("SAFE"),
    forgetTopics: [] as string[],
    atoms: [] as any[], // eslint-disable-line @typescript-eslint/no-explicit-any
    accountedItems: new Set<number>(),
    dismissedItems: new Set<number>(),
    designRunIds: new Set<string>(),
    fileIndex: new Map<string, { messageId?: string; callId?: string }>(),
    mediaOnlyMessageIds: new Set<string>(),
  };
  return { ctx, msgRef };
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tester = await insertTester();
});

// ── G9: every generic writer tool × every accountability kind ──────────

const ACCOUNTABILITY_KINDS = [...ACCOUNTABILITY_ENTRY_TYPES] as MemoryEntryType[];

describe("G9 · the store refuses accountability kinds from generic tools", () => {

  // ── close_entry ──────────────────────────────────────────────────────
  describe("close_entry through the writer", () => {
    for (const kind of ACCOUNTABILITY_KINDS) {
      it(`refuses ${kind}`, async () => {
        const committed = await seedCommitment(db, tester, baseNow);
        // For step, seed one; for other kinds, use the committed entries directly
        let entryId: string;
        if (kind === "step") {
          const step = await seedStep(db, tester, committed, "2026-12-01");
          entryId = step.id;
        } else if (kind === "commitment") {
          entryId = committed.commitment.id;
        } else if (kind === "rhythm") {
          entryId = committed.rhythm.id;
        } else {
          // log and judgment: create a log entry
          const log = await addEntry(db, {
            pageId: committed.goal.id, testerId: tester.id, type: kind as MemoryEntryType,
            text: `Test ${kind}`, sourceMessageId: committed.yes.id, when: "2026-12-01",
          }, baseNow);
          entryId = log.id;
        }

        const { ctx } = await writerCtx(committed);
        const ref = `e:${entryId.slice(0, 8)}`;
        const result = await runWriterTool(ctx as any, "close_entry", { entry: ref, status: "dropped" }); // eslint-disable-line @typescript-eslint/no-explicit-any

        expect(result.ok).toBe(false);
        expect((result as { error: string }).error).toMatch(/accountability/i);
      });
    }
  });

  // ── correct_entry ────────────────────────────────────────────────────
  describe("correct_entry through the writer", () => {
    for (const kind of ACCOUNTABILITY_KINDS) {
      it(`refuses ${kind}`, async () => {
        const committed = await seedCommitment(db, tester, baseNow);
        let entryId: string;
        if (kind === "step") {
          const step = await seedStep(db, tester, committed, "2026-12-01");
          entryId = step.id;
        } else if (kind === "commitment") {
          entryId = committed.commitment.id;
        } else if (kind === "rhythm") {
          entryId = committed.rhythm.id;
        } else {
          const entry = await addEntry(db, {
            pageId: committed.goal.id, testerId: tester.id, type: kind as MemoryEntryType,
            text: `Test ${kind}`, sourceMessageId: committed.yes.id, when: "2026-12-01",
          }, baseNow);
          entryId = entry.id;
        }

        const { ctx } = await writerCtx(committed);
        const ref = `e:${entryId.slice(0, 8)}`;
        const result = await runWriterTool(ctx as any, "correct_entry", { entry: ref, text: "changed" }); // eslint-disable-line @typescript-eslint/no-explicit-any

        expect(result.ok).toBe(false);
        expect((result as { error: string }).error).toMatch(/accountability/i);
      });
    }
  });

  // ── replace_entry ────────────────────────────────────────────────────
  describe("replace_entry through the writer", () => {
    for (const kind of ACCOUNTABILITY_KINDS) {
      it(`refuses ${kind}`, async () => {
        const committed = await seedCommitment(db, tester, baseNow);
        let entryId: string;
        if (kind === "step") {
          const step = await seedStep(db, tester, committed, "2026-12-01");
          entryId = step.id;
        } else if (kind === "commitment") {
          entryId = committed.commitment.id;
        } else if (kind === "rhythm") {
          entryId = committed.rhythm.id;
        } else {
          const entry = await addEntry(db, {
            pageId: committed.goal.id, testerId: tester.id, type: kind as MemoryEntryType,
            text: `Test ${kind}`, sourceMessageId: committed.yes.id, when: "2026-12-01",
          }, baseNow);
          entryId = entry.id;
        }

        const { ctx, msgRef } = await writerCtx(committed);
        const ref = `e:${entryId.slice(0, 8)}`;
        const result = await runWriterTool(ctx as any, "replace_entry", { entry: ref, text: "changed", source: msgRef }); // eslint-disable-line @typescript-eslint/no-explicit-any

        expect(result.ok).toBe(false);
        expect((result as { error: string }).error).toMatch(/accountability/i);
      });
    }
  });

  // ── close_item through the coach refuses accountability kinds ────────
  describe("close_item through the coach", () => {
    for (const kind of ACCOUNTABILITY_KINDS.filter(k => k !== "milestone")) {
      it(`refuses ${kind}`, async () => {
        const committed = await seedCommitment(db, tester, baseNow);
        let entryId: string;
        if (kind === "step") {
          const step = await seedStep(db, tester, committed, "2026-12-01");
          entryId = step.id;
        } else if (kind === "commitment") {
          entryId = committed.commitment.id;
        } else if (kind === "rhythm") {
          entryId = committed.rhythm.id;
        } else {
          const entry = await addEntry(db, {
            pageId: committed.goal.id, testerId: tester.id, type: kind as MemoryEntryType,
            text: `Test ${kind}`, sourceMessageId: committed.yes.id, when: "2026-12-01",
          }, baseNow);
          entryId = entry.id;
        }

        const ref = `e:${entryId.slice(0, 8)}`;
        const checker = new FakeClaudeModel("SAFE");
        const budget: LookupBudget = { lookups: 0, searches: 0 };
        const result = await runMemoryTool(db, tester, "close_item", { ref, status: "done" }, {
          at: baseNow, budget, checker,
        });

        expect(result.ok).toBe(false);
      });
    }

    // N30 (later round): close_item on milestones should also be refused, but isn't yet.
    it.fails("refuses milestone (N30, later round)", async () => {
      const committed = await seedCommitment(db, tester, baseNow);
      const milestone = await addEntry(db, {
        pageId: committed.goal.id, testerId: tester.id, type: "milestone",
        text: "Finish book 1", sourceMessageId: committed.yes.id, when: "2027-01-01",
      }, baseNow);
      const ref = `e:${milestone.id.slice(0, 8)}`;
      const checker = new FakeClaudeModel("SAFE");
      const budget: LookupBudget = { lookups: 0, searches: 0 };
      const result = await runMemoryTool(db, tester, "close_item", { ref, status: "done" }, {
        at: baseNow, budget, checker,
      });
      expect(result.ok).toBe(false);
    });
  });

  // ── store-level closeEntry ───────────────────────────────────────────
  describe("store-level closeEntry", () => {
    for (const kind of ACCOUNTABILITY_KINDS) {
      it(`refuses ${kind} without allowAccountability`, async () => {
        const committed = await seedCommitment(db, tester, baseNow);
        let entry;
        if (kind === "commitment") entry = committed.commitment;
        else if (kind === "rhythm") entry = committed.rhythm;
        else if (kind === "step") {
          entry = await seedStep(db, tester, committed, "2026-12-01");
        } else {
          entry = await addEntry(db, {
            pageId: committed.goal.id, testerId: tester.id, type: kind as MemoryEntryType,
            text: `Test ${kind}`, sourceMessageId: committed.yes.id, when: "2026-12-01",
          }, baseNow);
        }
        const result = await closeEntry(db, entry, "dropped", baseNow);
        expect(result.ok).toBe(false);
      });
    }
  });
});

// ── G2: close_item ends a commitment with the person's source message ──

describe("G2 · close_item ends a commitment with the person's quoted_words", () => {
  it("close_item ends a commitment when quoted_words match a recent message", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // The person texts "I want to stop this commitment"
    await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "I want to stop this commitment", createdAt: new Date("2026-12-01T14:00:00Z"),
    });

    const ref = `e:${committed.commitment.id.slice(0, 8)}`;
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "close_item", { ref, status: "dropped", quoted_words: "I want to stop this commitment" }, {
      at: new Date("2026-12-01T14:01:00Z"), budget, checker,
    });

    expect(result.ok).toBe(true);
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("dropped");
  });

  it("close_item without quoted_words refuses a commitment", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    const ref = `e:${committed.commitment.id.slice(0, 8)}`;
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "close_item", { ref, status: "dropped" }, {
      at: baseNow, budget, checker,
    });

    expect(result.ok).toBe(false);
    // The commitment should still be open
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("open");
  });
});

// ── G2: N13 — forget everything clears old plan tables ────────────────

describe("G2 · forget everything clears old plan tables (N13)", () => {
  it("no row for that person is left in any old table after forget everything", async () => {
    const { planInputs, plans: plansTable, stepDays, takeaways, pauses: pausesTable } = await import("../src/db/schema.js");

    // The insertTester already creates a plans row. Add rows in the other old tables.
    await db.insert(planInputs).values({ testerId: tester.id, goalSlug: "reading", what: "Read more books" });
    await db.insert(stepDays).values({
      testerId: tester.id, planId: (await db.select().from(plansTable).where(eq(plansTable.testerId, tester.id)))[0]!.id,
      date: "2026-12-01", status: "done",
    });
    await db.insert(takeaways).values({ testerId: tester.id, goalSlug: "reading", day: "2026-12-01", text: "Reading helps", evidence: "explained" });

    // Insert a message so forget everything has a source
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "forget everything", createdAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", { everything: true }, {
      at: baseNow, budget, sourceMessageId: msg!.id, checker,
    });
    expect(result.ok).toBe(true);

    // Every old plan table should be empty for this tester
    expect((await db.select().from(plansTable).where(eq(plansTable.testerId, tester.id))).length).toBe(0);
    expect((await db.select().from(planInputs).where(eq(planInputs.testerId, tester.id))).length).toBe(0);
    expect((await db.select().from(stepDays).where(eq(stepDays.testerId, tester.id))).length).toBe(0);
    expect((await db.select().from(takeaways).where(eq(takeaways.testerId, tester.id))).length).toBe(0);
  });

  it("an active break survives forget-everything with its reason cleared", async () => {
    const { pauses: pausesTable } = await import("../src/db/schema.js");

    // Create an active break (no endedAt)
    await db.insert(pausesTable).values({
      testerId: tester.id, startedAt: new Date("2026-11-28T12:00:00Z"),
      reason: "My dad is in the hospital",
    });

    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "forget everything", createdAt: new Date("2026-12-01T12:00:00Z"),
    }).returning();
    await ensureRequiredPages(db, tester, baseNow);

    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "forget", { everything: true }, {
      at: baseNow, budget, sourceMessageId: msg!.id, checker,
    });

    // The pause row must still exist (the break is still active)
    const rows = await db.select().from(pausesTable).where(eq(pausesTable.testerId, tester.id));
    expect(rows.length).toBe(1);
    // But the reason (personal detail) must be cleared
    expect(rows[0]!.reason).toBeNull();
  });
});

// ── G2: F29 — forgetting an area collects child pages ─────────────────

describe("G2 · forgetting an area cleans up child pages (F29)", () => {
  it("forget an area page; nothing under it is searchable", async () => {
    // Create an area page with a child goal page and entries
    const { createPage } = await import("../src/memory/store.js");
    const rootResult = await createPage(db, tester.id, { kind: "root", title: "Root" }, baseNow);
    if (!rootResult.ok) throw new Error(rootResult.error);
    const root = rootResult.value;
    const areaResult = await createPage(db, tester.id, { kind: "area", title: "Life", parentId: root.id }, baseNow);
    if (!areaResult.ok) throw new Error(areaResult.error);
    const area = areaResult.value;
    const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Exercise", parentId: area.id }, baseNow);
    if (!goalResult.ok) throw new Error(goalResult.error);
    const goal = goalResult.value;

    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "some text", createdAt: new Date("2026-11-30T20:00:00Z"),
    }).returning();

    // Add an entry on the child goal page
    await addEntry(db, {
      pageId: goal.id, testerId: tester.id, type: "fact",
      text: "Runs every morning", sourceMessageId: msg!.id,
    }, baseNow);

    const areaRef = `p:${area.id.slice(0, 8)}`;
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };

    await runMemoryTool(db, tester, "forget", { pages: [areaRef] }, {
      at: baseNow, budget, sourceMessageId: msg!.id, checker,
    });

    // Both the area and goal pages should be gone
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "runs morning", 10);
    expect(hits.length).toBe(0);

    // The entry should be gone too
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(entries.some(e => e.text === "Runs every morning")).toBe(false);
  });
});

// ── G2: F12 DEC-18 — forget asks before ending a commitment ──────────

describe("G2 · forget asks before ending a commitment (F12, DEC-18)", () => {
  it("forgetting a commitment's quoted-yes message returns what would end, doesn't end it", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // The commitment's quoted yes message is committed.yes
    // Forget that specific message via a note-based identification
    const checker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system?.map((b: { text: string }) => b.text).join(" ") ?? "";
        if (sys.includes("Identify memory items")) {
          // Identify the commitment entry itself for deletion
          const ref = `e:${committed.commitment.id.slice(0, 8)}`;
          return { content: [{ type: "text", text: `{"entries":["${ref}"],"pages":[],"summaries":[]}` }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", { note: "the gym commitment" }, {
      at: baseNow, budget, sourceMessageId: committed.yes.id, checker,
    });

    // The commitment should still be open (not ended)
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("open");

    // The result should tell the coach what would end, so it can ask the person
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.toLowerCase()).toMatch(/would end|confirm|commitment/);
    }
  });

  it("a second forget with the person's confirmation ends the commitment", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const commitRef = `e:${committed.commitment.id.slice(0, 8)}`;

    // The inbound that triggered round 1, with tool_calls recorded on it (as the pipeline does).
    const [triggerMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "forget the gym commitment",
      timings: { tool_calls: JSON.stringify([{
        name: "forget", input: "{}", error: `[${commitRef}] This would end a commitment. Confirm with them before proceeding.`,
      }]) },
      createdAt: new Date("2026-12-01T14:03:00Z"),
    }).returning();
    // ZOH's outbound with inReplyTo pointing to the inbound (no tool_calls on it)
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "That would end your gym commitment. Go ahead?",
      inReplyTo: triggerMsg!.id,
      createdAt: new Date("2026-12-01T14:04:00Z"),
    });

    // The person texts "yes end it" after ZOH warns about ending
    const [confirmMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "yes end it", createdAt: new Date("2026-12-01T14:05:00Z"),
    }).returning();

    const checker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system?.map((b: { text: string }) => b.text).join(" ") ?? "";
        if (sys.includes("Identify memory items")) {
          const ref = `e:${committed.commitment.id.slice(0, 8)}`;
          return { content: [{ type: "text", text: `{"entries":["${ref}"],"pages":[],"summaries":[]}` }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    // The second forget includes confirmed_with on the tool input (not on ctx)
    const result = await runMemoryTool(db, tester, "forget", {
      note: "the gym commitment",
      facts: [`e:${committed.commitment.id.slice(0, 8)}`],
      confirmed_with: "yes end it",
    }, {
      at: new Date("2026-12-01T14:06:00Z"), budget, sourceMessageId: confirmMsg!.id, checker,
    });

    // The result should succeed (the forget went through with the commitment ended)
    expect(result.ok).toBe(true);

    // The commitment should be ended or deleted (the forget flow deletes the entry after ending it)
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    // Entry is either gone (deleted) or closed (dropped)
    expect(!ce || ce.status !== "open").toBe(true);
  });

  it("a 'no' changes nothing: the commitment stays open", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const commitRef = `e:${committed.commitment.id.slice(0, 8)}`;

    // The inbound that triggered round 1, with tool_calls on it
    const [triggerMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "forget the gym commitment",
      timings: { tool_calls: JSON.stringify([{
        name: "forget", input: "{}", error: `[${commitRef}] This would end a commitment. Confirm with them before proceeding.`,
      }]) },
      createdAt: new Date("2026-12-01T13:58:00Z"),
    }).returning();
    // ZOH's outbound with inReplyTo
    await db.insert(messages).values({
      direction: "outbound", contactNumber: "+19085550100",
      content: "That would end your gym commitment. Go ahead?",
      inReplyTo: triggerMsg!.id,
      createdAt: new Date("2026-12-01T13:59:00Z"),
    });

    // The person texts "no keep it" — but findQuotedYes won't find "words they never said"
    const [noMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: "+19085550100",
      content: "no keep it", createdAt: baseNow,
    }).returning();

    const checker: ClaudeModel = {
      async create(req: ModelRequest): Promise<ModelResponse> {
        const sys = req.system?.map((b: { text: string }) => b.text).join(" ") ?? "";
        if (sys.includes("Identify memory items")) {
          const ref = `e:${committed.commitment.id.slice(0, 8)}`;
          return { content: [{ type: "text", text: `{"entries":["${ref}"],"pages":[],"summaries":[]}` }], stopReason: "end_turn" };
        }
        return { content: [{ type: "text", text: "SAFE" }], stopReason: "end_turn" };
      },
      async check() {},
    };

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    // Try to forget with confirmed_with containing words the person didn't say
    const result = await runMemoryTool(db, tester, "forget", {
      note: "the gym commitment",
      facts: [`e:${committed.commitment.id.slice(0, 8)}`],
      confirmed_with: "words they never said",
    }, {
      at: baseNow, budget, sourceMessageId: noMsg!.id, checker,
    });

    // The commitment should still be open (the confirmation failed)
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("open");
  });
});

// ── G2: F12 — forgetting a fact doesn't end a commitment ──────────────

describe("G2 · forgetting a fact or log doesn't end a sharing commitment (F12)", () => {
  it("forget a fact that shares a source message with a commitment; the commitment stays open", async () => {
    const committed = await seedCommitment(db, tester, baseNow);

    // Add a fact that shares the same source message as the commitment's yes
    await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "fact",
      text: "Likes reading in the morning", sourceMessageId: committed.yes.id,
    }, baseNow);

    const factEntries = await db.select().from(memoryEntries)
      .where(eq(memoryEntries.testerId, tester.id));
    const fact = factEntries.find(e => e.text === "Likes reading in the morning")!;
    const factRef = `e:${fact.id.slice(0, 8)}`;

    // Forget the fact
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "forget", { facts: [factRef] }, {
      at: baseNow, budget, sourceMessageId: committed.yes.id, checker,
    });

    // The commitment should still be open
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("open");
  });

  it("forget a log that shares a source message; the commitment stays open (DEC-19)", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, committed, "2026-12-01");

    // Add a log entry
    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "Read 10 pages today", when: "2026-12-01", sourceMessageId: committed.yes.id,
    }, baseNow);
    const { addAccountabilityDetail } = await import("../src/memory/store.js");
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });

    const logRef = `e:${log.id.slice(0, 8)}`;

    // Forget the log
    const checker = new FakeClaudeModel("SAFE");
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "forget", { facts: [logRef] }, {
      at: baseNow, budget, sourceMessageId: committed.yes.id, checker,
    });

    // The commitment should still be open
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, committed.commitment.id));
    expect(ce!.status).toBe("open");
  });
});

// ── G2: F5 — rebuild keeps accountability ────────────────────────────────

describe("G2 · rebuild keeps accountability (F5)", () => {
  it("the rebuild's delete step preserves commitments, rhythms, steps, logs and verdicts", async () => {
    const committed = await seedCommitment(db, tester, baseNow);
    const step = await seedStep(db, tester, committed, "2026-12-01");
    const log = await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "log",
      text: "Read 10 pages", when: "2026-12-01", sourceMessageId: committed.yes.id,
    }, baseNow);
    const { addAccountabilityDetail, writeJudgment } = await import("../src/memory/store.js");
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: committed.goal.id, testerId: tester.id,
      verdict: "kept", verdictReason: "Photo proves it", verdictLogIds: [log.id], judgedBy: "coach",
    }, baseNow);

    // Also add a knowledge entry that SHOULD be deleted
    await addEntry(db, {
      pageId: committed.goal.id, testerId: tester.id, type: "fact",
      text: "They like mornings", sourceMessageId: committed.yes.id,
    }, baseNow);

    const before = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));

    // The real rebuild command calls rebuildDelete, which calls deleteMemoryKeepAccountability
    const { rebuildDelete } = await import("../src/memory/rebuild-delete.js");
    await rebuildDelete(db, tester.id);

    const after = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const types = new Set(after.map(e => e.type));

    // Accountability entries survive
    expect(types.has("commitment")).toBe(true);
    expect(types.has("rhythm")).toBe(true);
    expect(types.has("step")).toBe(true);
    expect(types.has("log")).toBe(true);
    expect(types.has("judgment")).toBe(true);

    // Knowledge entries are gone
    expect(after.some(e => e.type === "fact")).toBe(false);

    // Something was actually deleted
    expect(after.length).toBeLessThan(before.length);
  });
});
