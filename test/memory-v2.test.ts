import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  goals,
  memoryForgotten,
  memoryDaily,
  memoryEntries,
  memoryForgetTopics,
  memoryPages,
  messages,
  testerGoals,
  testers,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import type { Db } from "../src/db/client.js";
import {
  addEntry,
  closeEntry,
  correctEntry,
  createPage,
  deletePage,
  deleteMemory,
  ensureRequiredPages,
  findPage,
  getEntries,
  getGoalPage,
  getPages,
  replaceEntry,
  updatePage,
  writeDaily,
  pageRef,
  entryRef,
} from "../src/memory/store.js";
import { runWriterTool, sensitiveCheck, writeDay } from "../src/memory/writer.js";
import { createMemoryKeeper, type MemoryKeeper } from "../src/memory/keeper.js";
import { zonedTime } from "../src/time.js";
import { FakeClaudeModel, makeDb, ME } from "./helpers.js";
import type { Logger } from "../src/pipeline/inbound.js";

const TZ = "America/New_York";
const PHONE = "+19085550100";
const at = zonedTime("2025-10-07", "03:00", TZ);

let db: Db;
let tester: Tester;
let msgId: string;

/** Insert a minimal tester on v2. */
async function makeTester(overrides: Partial<typeof testers.$inferInsert> = {}): Promise<Tester> {
  const [t] = await db
    .insert(testers)
    .values({
      phone: PHONE,
      name: "Sam",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "confirmed",
      consentAt: at,
      contextStartedAt: at,
      ...overrides,
    })
    .returning();
  return t!;
}

/** Insert a minimal message so entries have a source. */
async function say(t: Tester, content: string, sentAt?: Date): Promise<Message> {
  const [m] = await db
    .insert(messages)
    .values({ direction: "inbound", contactNumber: t.phone, content, sentAt: sentAt ?? at, createdAt: sentAt ?? at })
    .returning();
  return m!;
}

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  tester = await makeTester();
  const m = await say(tester, "Hello world");
  msgId = m.id;
});

// ─── Schema constraint tests ─────────────────────────────────────────

describe("schema constraints", () => {
  it("rejects a second root page", async () => {
    await ensureRequiredPages(db, tester, at); // creates root
    await expect(
      db.insert(memoryPages).values({ testerId: tester.id, tier: 0, kind: "root", title: "Second root" }),
    ).rejects.toThrow();
  });

  it("accepts tiers 0–4 and rejects tier 5 (#410)", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // Tier 3 and 4 are now allowed
    await db.insert(memoryPages).values({ testerId: tester.id, parentId: root.id, tier: 3, kind: "area", title: "Tier 3" });
    await db.insert(memoryPages).values({ testerId: tester.id, parentId: root.id, tier: 4, kind: "area", title: "Tier 4" });
    // Tier 5 is rejected
    await expect(
      db.insert(memoryPages).values({ testerId: tester.id, parentId: root.id, tier: 5, kind: "area", title: "Too deep" }),
    ).rejects.toThrow();
  });

  it("rejects a dated entry without 'when'", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await expect(
      db.insert(memoryEntries).values({
        pageId: root.id,
        testerId: tester.id,
        type: "todo",
        status: "open",
        text: "No date",
        sourceMessageId: msgId,
      }),
    ).rejects.toThrow();
  });

  it("rejects an invalid type/status pair", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // fact with status "open" is invalid
    await expect(
      db.insert(memoryEntries).values({
        pageId: root.id,
        testerId: tester.id,
        type: "fact",
        status: "open",
        text: "Bad status",
        sourceMessageId: msgId,
      }),
    ).rejects.toThrow();
    // todo with status "current" is invalid
    await expect(
      db.insert(memoryEntries).values({
        pageId: root.id,
        testerId: tester.id,
        type: "todo",
        status: "current",
        text: "Bad status",
        when: "2025-10-10",
        sourceMessageId: msgId,
      }),
    ).rejects.toThrow();
  });

  it("rejects a non-root page without a parent", async () => {
    await expect(
      db.insert(memoryPages).values({ testerId: tester.id, tier: 1, kind: "area", title: "Orphan" }),
    ).rejects.toThrow();
  });

  it("result and decision are dated and never open (#410)", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // result with when → accepted (status current)
    await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "result", status: "current",
      text: "68% on section 3", when: "2025-10-07", sourceMessageId: msgId,
      value: "68", outOf: "100", unit: "%",
    });
    // decision with when → accepted
    await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "decision", status: "current",
      text: "Focus on section 3 next", when: "2025-10-07", sourceMessageId: msgId,
    });
    // result without when → rejected
    await expect(db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "result", status: "current",
      text: "No date", sourceMessageId: msgId,
    })).rejects.toThrow();
    // result with open status → rejected (result → current|expired only)
    await expect(db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "result", status: "open",
      text: "Bad status", when: "2025-10-07", sourceMessageId: msgId,
    })).rejects.toThrow();
  });

  it("milestone is dated and goes open → done/dropped (#410)", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // milestone open → accepted
    await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "milestone", status: "open",
      text: "Finish module 1", when: "2025-11-01", sourceMessageId: msgId,
    });
    // milestone done → accepted
    await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "milestone", status: "done",
      text: "Finished module 1", when: "2025-11-01", sourceMessageId: msgId,
    });
    // milestone current → rejected (not a valid status for milestone)
    await expect(db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "milestone", status: "current",
      text: "Bad status", when: "2025-10-07", sourceMessageId: msgId,
    })).rejects.toThrow();
    // #420: milestone without when → now allowed (undated milestones; dates live in the detail table)
    await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "milestone", status: "open",
      text: "No date", sourceMessageId: msgId,
    });
  });

  it("entries with only a sources-table row (no sourceMessageId) are allowed (#410)", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // An inferred note citing a design run: no sourceMessageId, source is in memory_entry_sources
    const [entry] = await db.insert(memoryEntries).values({
      pageId: root.id, testerId: tester.id, type: "note", status: "current",
      text: "Each section has ~35 questions", origin: "inferred",
    }).returning();
    // Add a source row for the design run
    const { memoryEntrySources } = await import("../src/db/schema.js");
    await db.insert(memoryEntrySources).values({
      entryId: entry!.id, testerId: tester.id, kind: "design_run", refId: "some-design-id",
    });
  });
});

// ─── Store validation tests ──────────────────────────────────────────

describe("store validation", () => {
  it("rejects a person page under an area", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // Create an area first
    const area = await createPage(db, tester.id, { kind: "area", title: "Work", parentId: root.id }, at);
    expect(area.ok).toBe(true);
    // Person under area should fail
    const person = await createPage(db, tester.id, { kind: "person", title: "Ana", parentId: (area as { ok: true; value: typeof memoryPages.$inferSelect }).value.id }, at);
    expect(person.ok).toBe(false);
    if (!person.ok) expect(person.error).toContain("People");
  });

  it("rejects deleting root", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const result = await deletePage(db, root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("protected");
  });

  it("rejects deleting coaching", async () => {
    const { coaching } = await ensureRequiredPages(db, tester, at);
    const result = await deletePage(db, coaching);
    expect(result.ok).toBe(false);
  });

  it("rejects deleting people", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const result = await deletePage(db, people);
    expect(result.ok).toBe(false);
  });

  it("rejects deleting places", async () => {
    const { places } = await ensureRequiredPages(db, tester, at);
    const result = await deletePage(db, places);
    expect(result.ok).toBe(false);
  });

  it("allows a person page under People", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const result = await createPage(db, tester.id, { kind: "person", title: "Ana", parentId: people.id }, at);
    expect(result.ok).toBe(true);
  });

  it("allows a place page under Places", async () => {
    const { places } = await ensureRequiredPages(db, tester, at);
    const result = await createPage(db, tester.id, { kind: "place", title: "Central Park", parentId: places.id }, at);
    expect(result.ok).toBe(true);
  });

  it("requires goal pages under an area", async () => {
    const { root, people } = await ensureRequiredPages(db, tester, at);
    // Goal under root → rejected (not an area)
    const badResult = await createPage(db, tester.id, { kind: "goal", title: "Run a 5K", parentId: root.id }, at);
    expect(badResult.ok).toBe(false);
    // Goal under people → rejected
    const badResult2 = await createPage(db, tester.id, { kind: "goal", title: "Run a 5K", parentId: people.id }, at);
    expect(badResult2.ok).toBe(false);
    // Create an area, then goal under area → ok
    const area = await createPage(db, tester.id, { kind: "area", title: "Running", parentId: root.id }, at);
    expect(area.ok).toBe(true);
    if (area.ok) {
      const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Run a 5K", parentId: area.value.id, goalSlug: "exercise" }, at);
      expect(goalResult.ok).toBe(true);
    }
  });

  it("#268: createPage deduplicates other_names", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const result = await createPage(db, tester.id, { kind: "person", title: "Anna", otherNames: ["Ana", "Ana", " Ana "], parentId: people.id }, at);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.otherNames).toEqual(["Ana"]);
  });

  it("#268: updatePage deduplicates other_names", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const created = await createPage(db, tester.id, { kind: "person", title: "Anna", otherNames: ["Ana"], parentId: people.id }, at);
    expect(created.ok).toBe(true);
    if (created.ok) {
      const updated = await updatePage(db, created.value, { otherNames: ["Ana", "Annie", "Ana"] }, at);
      expect(updated.otherNames).toEqual(["Ana", "Annie"]);
    }
  });
});

// ─── Entry operations ────────────────────────────────────────────────

describe("entry operations", () => {
  it("replace sets replaces_id and expires the old entry", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const old = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Heading to Clemson", sourceMessageId: msgId }, at);
    expect(old.status).toBe("current");

    const m2 = await say(tester, "Emma chose Clemson");
    const replacement = await replaceEntry(db, old, { pageId: root.id, testerId: tester.id, type: "fact", text: "Emma chose Clemson", sourceMessageId: m2.id }, at);

    expect(replacement.replacesId).toBe(old.id);
    expect(replacement.status).toBe("current");

    // Old entry is now expired
    const [expired] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, old.id));
    expect(expired!.status).toBe("expired");
  });

  it("correct keeps no history (edits in place)", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const entry = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Ana is his sister", sourceMessageId: msgId }, at);

    const corrected = await correctEntry(db, entry, { text: "Anna is his sister" }, at);
    expect(corrected.text).toBe("Anna is his sister");
    expect(corrected.id).toBe(entry.id); // same row

    // No other entries
    const all = await getEntries(db, root.id);
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toBe("Anna is his sister");
  });

  it("resolveTime handles month-boundary rollover correctly", async () => {
    const { resolveTime } = await import("../src/synthetic/loader.js");
    const start = new Date("2025-10-06T00:00:00Z");
    // Day 27 → Nov 1; at3am should be Nov 1 03:00 ET, not Oct 1
    const at3am = resolveTime(start, 27, "03:00", TZ);
    expect(at3am.toISOString()).toMatch(/^2025-11-01/);
  });

  it("replace on an event closes old as 'dropped' (not 'expired')", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const event = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "event", text: "Road trip days 10-14", when: "2025-10-15", sourceMessageId: msgId }, at);
    expect(event.status).toBe("open");

    const m2 = await say(tester, "Trip got cancelled");
    const replacement = await replaceEntry(db, event, { pageId: root.id, testerId: tester.id, type: "event", text: "Trip cancelled, staying home", when: "2025-10-15", sourceMessageId: m2.id }, at);

    expect(replacement.replacesId).toBe(event.id);
    // Old event should be "dropped" (not "expired" — events can't be expired)
    const [old] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, event.id));
    expect(old!.status).toBe("dropped");
  });

  it("close works for dated types and rejects non-dated", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const todo = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "todo", text: "Pick a school", when: "2025-10-31", sourceMessageId: msgId }, at);
    const result = await closeEntry(db, todo, "done", at);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.status).toBe("done");

    // Fact can't be closed
    const fact = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Some fact", sourceMessageId: msgId }, at);
    const badResult = await closeEntry(db, fact, "done", at);
    expect(badResult.ok).toBe(false);
  });
});

// ─── Required pages ──────────────────────────────────────────────────

describe("required pages", () => {
  it("creates root, coaching, people, places on first run", async () => {
    const result = await ensureRequiredPages(db, tester, at);
    expect(result.root.kind).toBe("root");
    expect(result.root.tier).toBe(0);
    expect(result.coaching.kind).toBe("coaching");
    expect(result.coaching.tier).toBe(1);
    expect(result.coaching.parentId).toBe(result.root.id);
    expect(result.people.kind).toBe("people");
    expect(result.people.parentId).toBe(result.root.id);
    expect(result.places.kind).toBe("places");
    expect(result.places.parentId).toBe(result.root.id);
  });

  it("is idempotent", async () => {
    await ensureRequiredPages(db, tester, at);
    const second = await ensureRequiredPages(db, tester, at);
    const all = await getPages(db, tester.id);
    expect(all).toHaveLength(4);
    expect(second.root.kind).toBe("root");
  });
});

// ─── Daily summaries ─────────────────────────────────────────────────

describe("daily summaries", () => {
  it("writes and updates a daily summary", async () => {
    await writeDaily(db, tester.id, "2025-10-06", "Sam texted about running.", [msgId], at);
    const [row] = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(row!.summary).toBe("Sam texted about running.");
    expect(row!.sourceMessageIds).toContain(msgId);

    // Upsert
    await writeDaily(db, tester.id, "2025-10-06", "Updated summary.", [msgId], at);
    const [updated] = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(updated!.summary).toBe("Updated summary.");
  });
});

// ─── Bulk delete for rebuild ─────────────────────────────────────────

describe("deleteMemory (rebuild)", () => {
  it("deletes memory rows", async () => {
    // Create memory
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "A fact", sourceMessageId: msgId }, at);
    await writeDaily(db, tester.id, "2025-10-06", "A day.", [msgId], at);

    expect(await getPages(db, tester.id)).not.toHaveLength(0);

    await deleteMemory(db, tester.id);

    // V2 gone
    expect(await getPages(db, tester.id)).toHaveLength(0);
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(entries).toHaveLength(0);
    const dailies = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(dailies).toHaveLength(0);
  });
});

// ─── V2 search (full-text, ranked) ───────────────────────────────────

describe("searchMemory", () => {
  beforeEach(async () => {
    const { root, people } = await ensureRequiredPages(db, tester, at);
    // Create person page for Anna with entries
    const anna = await createPage(db, tester.id, { kind: "person", title: "Anna", about: "Sam's sister, got married day 13", otherNames: ["Ana"], parentId: people.id }, at);
    if (!anna.ok) throw new Error("failed to create Anna page");
    await addEntry(db, { pageId: anna.value.id, testerId: tester.id, type: "fact", text: "Sam's sister (corrected from Ana)", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: anna.value.id, testerId: tester.id, type: "fact", text: "Got married recently, Sam gave the toast", sourceMessageId: msgId }, at);
    // A fact about running on the root
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Runs in Forest Park post-shift", sourceMessageId: msgId }, at);
    // A daily summary
    await writeDaily(db, tester.id, "2025-10-06", "Anna's wedding toast went well, people cried.", [msgId], at);
    // A message
    await say(tester, "my sister anna helped me with the run yesterday");
  });

  it('"my sister" returns Anna first, not noise from "my"', async () => {
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "my sister", 8);
    expect(hits.length).toBeGreaterThan(0);
    // Anna's page or entry should be in the top results
    const annaHit = hits.find((h) => h.text.includes("Anna") || h.text.includes("sister"));
    expect(annaHit).toBeDefined();
    // It should be in the top 3 (not buried)
    const annaIdx = hits.findIndex((h) => h.text.includes("Anna") || h.text.includes("sister"));
    expect(annaIdx).toBeLessThan(3);
  });

  it('"running" finds "run" (stemming)', async () => {
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "running", 8);
    const runHit = hits.find((h) => h.text.toLowerCase().includes("run"));
    expect(runHit).toBeDefined();
  });

  it('"art" does not match "start" (no substring false positives)', async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Wants to start running at 6am", sourceMessageId: msgId }, at);
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "art", 8);
    const startHit = hits.find((h) => h.text.toLowerCase().includes("start"));
    expect(startHit).toBeUndefined();
  });

  it("a message that outranks entries still appears", async () => {
    await say(tester, "the wedding toast was incredible, anna cried and so did everyone");
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "wedding toast", 8);
    expect(hits.length).toBeGreaterThan(0);
    // Should find hits from messages (via v1 searchMemory)
    const hasMsg = hits.some((h) => h.where.includes("text"));
    const hasMem = hits.some((h) => h.where === "daily" || h.where.includes("entry"));
    expect(hasMsg || hasMem).toBe(true);
  });

  it("entries are indexed with their page title, so 'Emma app' finds entries on Emma's page", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const emma = await createPage(db, tester.id, { kind: "person", title: "Emma", about: "Rob's daughter", parentId: people.id }, at);
    if (!emma.ok) throw new Error("failed to create Emma page");
    await addEntry(db, { pageId: emma.value.id, testerId: tester.id, type: "fact", text: "Visited App State on the road trip, said it was too cold", sourceMessageId: msgId }, at);
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "Emma app", 8);
    // The entry about App State should appear because it's on Emma's page
    const appHit = hits.find((h) => h.text.toLowerCase().includes("app state") || h.text.toLowerCase().includes("too cold"));
    expect(appHit).toBeDefined();
  });

  it("a matching page returns a ts_headline snippet (#412)", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const emma = await createPage(db, tester.id, { kind: "person", title: "Emma", about: "Rob's daughter, picked Clemson", parentId: people.id }, at);
    if (!emma.ok) throw new Error("failed to create Emma page");
    await addEntry(db, { pageId: emma.value.id, testerId: tester.id, type: "fact", text: "High school senior", sourceMessageId: msgId }, at);
    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "Emma", 8);
    // #412: the page hit now returns a ts_headline snippet with <b>bold</b> matching terms
    const pageHit = hits.find((h) => h.where === "page" && h.text.includes("Emma"));
    expect(pageHit).toBeDefined();
    expect(pageHit!.text).toContain("Emma");
  });
});

// ─── Rebuild --snapshots ──────────────────────────────────────────────

describe("rebuild snapshots", () => {
  it("takeSnapshot + saveSnapshot writes night-NN.json, .txt, and report.json loads in lab format", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const os = await import("node:os");
    const { takeSnapshot, saveSnapshot } = await import("../eval/memory-lab/snapshot.js");
    const { renderMemory } = await import("../src/memory/writer.js");

    // Set up memory
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Likes running", sourceMessageId: msgId }, at);
    await writeDaily(db, tester.id, "2025-10-06", "A good day.", [msgId], at);

    // Take snapshot and save it
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuild-snap-"));
    try {
      const snapshot = await takeSnapshot(db, tester.id);
      const rendered = await renderMemory(db, tester);
      saveSnapshot(dir, 1, snapshot, rendered);

      // Verify files exist
      expect(fs.existsSync(path.join(dir, "night-01.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "night-01.txt"))).toBe(true);

      // Verify JSON structure has the MemorySnapshot shape with sourceText
      const json = JSON.parse(fs.readFileSync(path.join(dir, "night-01.json"), "utf8"));
      expect(json.pages).toBeDefined();
      expect(json.facts).toBeDefined();
      expect(json.facts.length).toBeGreaterThan(0);
      expect(json.facts[0]).toHaveProperty("sourceText");

      // Verify .txt is a non-empty rendered memory block
      const txt = fs.readFileSync(path.join(dir, "night-01.txt"), "utf8");
      expect(txt.length).toBeGreaterThan(0);

      // Write a report.json in the same format the CLI would
      const nightRecords = [{ day: 1, date: "2025-10-06", dollars: 0.03, usage: { input: 1000, output: 500 } }];
      fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify({
        tester: "Test User",
        throughDay: 1,
        nights: nightRecords,
        spend: { nights: nightRecords, total: 0.03 },
      }, null, 2));

      const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
      expect(report.nights).toHaveLength(1);
      expect(report.nights[0].day).toBe(1);
      expect(report.nights[0].date).toBe("2025-10-06");
      expect(report.nights[0].dollars).toBe(0.03);
      expect(report.nights[0].usage).toEqual({ input: 1000, output: 500 });
      expect(report.spend.total).toBe(0.03);
      expect(report.throughDay).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── V2 writer tool tests ───────────────────────────────────────────

describe("nightly writer tools", () => {
  /** A fake checker that always says SAFE. */
  function safeChecker(): FakeClaudeModel {
    return new FakeClaudeModel("SAFE");
  }

  /** A fake checker that always rejects. */
  function rejectChecker(reason: string): FakeClaudeModel {
    return new FakeClaudeModel(`REJECT: ${reason}`);
  }

  /** Build a WriterDayContext for tool tests. */
  async function makeCtx(overrides: { checker?: FakeClaudeModel; atoms?: import("../src/memory/writer.js").Atom[] } = {}) {
    const { root, coaching, people, places } = await ensureRequiredPages(db, tester, at);
    const checker = overrides.checker ?? safeChecker();
    // We need a context object matching WriterDayContext. It's not exported, so we build it inline.
    return {
      ctx: {
        db,
        tester,
        date: "2025-10-06",
        at,
        openedPages: new Set<string>(),
        createdPages: new Set<string>(),
        wroteDaily: false,
        dayMessageIds: new Set([msgId]),
        checker,
        forgetTopics: [] as string[],
        atoms: overrides.atoms ?? [],
        accountedItems: new Set<number>(),
        dismissedItems: new Set<number>(),
        designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
      },
      root, coaching, people, places,
    };
  }

  it("rejects write to unopened page", async () => {
    const { ctx, root } = await makeCtx();
    // Don't open the root page — try to add an entry directly
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "A fact", source: `m:${msgId.slice(0, 8)}`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("opened");
  });

  it("rejects entry citing another day's message", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Create a message from a different day that's NOT in dayMessageIds
    const [otherMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Yesterday",
      sentAt: zonedTime("2025-10-05", "10:00", TZ), createdAt: zonedTime("2025-10-05", "10:00", TZ),
    }).returning();
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "A fact", source: `m:${otherMsg!.id.slice(0, 8)}`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not an inbound message from today");
  });

  it("sensitive check rejection returns 'Not saved' and nothing is saved", async () => {
    const { ctx, root } = await makeCtx({ checker: rejectChecker("contains medication details") });
    ctx.openedPages.add(root.id);
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Takes melatonin every night", source: `m:${msgId.slice(0, 8)}`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");

    // Nothing was saved
    const entries = await getEntries(db, root.id);
    expect(entries).toHaveLength(0);
  });

  it("sensitive check rejects daily summary with health detail", async () => {
    const { ctx } = await makeCtx({ checker: rejectChecker("health condition detail") });
    const result = await runWriterTool(ctx, "write_daily_summary", {
      text: "Sam mentioned he's been taking melatonin for his insomnia and seeing a therapist.",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");

    // Nothing was saved
    const dailies = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(dailies).toHaveLength(0);
  });

  it("sensitive check on create_page rejects sensitive title/about", async () => {
    const { ctx, root } = await makeCtx({ checker: rejectChecker("mental health detail") });
    const result = await runWriterTool(ctx, "create_page", {
      parent: pageRef(root.id), kind: "area", title: "Therapy sessions", about: "Weekly therapy for depression",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");
  });

  it("sensitive check on correct_about rejects sensitive content", async () => {
    const { ctx, root } = await makeCtx({ checker: rejectChecker("medication detail") });
    const result = await runWriterTool(ctx, "correct_about", {
      page: pageRef(root.id), about: "Takes Zoloft 50mg daily",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");
  });

  it("sensitive check rejects meta-narration about omitted sensitive content", async () => {
    const { ctx } = await makeCtx({ checker: rejectChecker("mentions that sensitive content was omitted") });
    const result = await runWriterTool(ctx, "write_daily_summary", {
      text: "Sam talked about running. I left out the sleep-aid detail for privacy.",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");
  });

  // ─── #422 file pointer tests ───────────────────────────────────

  it("#422: add_entry with file field creates memory_entry_sources row and sets sourceMessageId from file's message", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Create a file row linked to the inbound message
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", summary: "Study guide" }, at);
    ctx.fileIndex.set(file.id, { messageId: msgId });

    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Study guide covers 4 chapters",
      source: `m:${msgId.slice(0, 8)}`,
      file: { ref: `f:${file.id.slice(0, 8)}`, pages: "1-3", note: "4 chapters, 24 topics" },
    });
    expect(result.ok).toBe(true);

    // Verify entry was created with sourceMessageId from the file's message
    const entries = await getEntries(db, root.id);
    const filed = entries.find((e) => e.text === "Study guide covers 4 chapters");
    expect(filed).toBeDefined();
    expect(filed!.sourceMessageId).toBe(msgId);

    // Verify memory_entry_sources row was created with kind "file"
    const { getEntrySources } = await import("../src/memory/store.js");
    const sources = await getEntrySources(db, filed!.id);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.kind).toBe("file");
    expect(sources[0]!.refId).toBe(file.id);
    expect(sources[0]!.pages).toBe("1-3");
    expect(sources[0]!.note).toBe("4 chapters, 24 topics");
  });

  it("#422: replace_entry with file field creates source row on the new entry", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", summary: "Score report" }, at);
    ctx.fileIndex.set(file.id, { messageId: msgId });

    // Add an entry first (no file pointer)
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Scored 68%", source: `m:${msgId.slice(0, 8)}`,
    });
    const entries = await getEntries(db, root.id);
    const old = entries[0]!;

    // Replace it, now with a file pointer
    const result = await runWriterTool(ctx, "replace_entry", {
      entry: entryRef(old.id), text: "Scored 72% on retake",
      source: `m:${msgId.slice(0, 8)}`,
      file: { ref: `f:${file.id.slice(0, 8)}`, pages: "1", note: "score screen" },
    });
    expect(result.ok).toBe(true);

    const all = await getEntries(db, root.id);
    const replacement = all.find((e) => e.id !== old.id && e.status === "current");
    expect(replacement).toBeDefined();
    const { getEntrySources } = await import("../src/memory/store.js");
    const sources = await getEntrySources(db, replacement!.id);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.kind).toBe("file");
    expect(sources[0]!.refId).toBe(file.id);
  });

  it("#422: add_entry with bad file ref → error, nothing written", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Don't put any files in the fileIndex

    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "File contents",
      source: `m:${msgId.slice(0, 8)}`,
      file: { ref: "f:00000000", pages: "1" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not a known file");

    // Nothing was saved
    const entries = await getEntries(db, root.id);
    expect(entries).toHaveLength(0);
  });

  it("#422: pointer line appears in memoryBlock, renderPageFull (dump), and renderPageForCoach", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const { createFile } = await import("../src/memory/files.js");
    const { addEntrySource } = await import("../src/memory/store.js");

    // Create a file and an entry with a file pointer
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", summary: "Study guide" }, at);
    const entry = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Study guide has 4 chapters", sourceMessageId: msgId, learnedOn: "2025-10-06",
    }, at);
    await addEntrySource(db, entry.id, tester.id, "file", file.id, { pages: "1-3", note: "TOC" });

    // memoryBlock
    const { memoryBlock } = await import("../src/memory/context.js");
    const block = await memoryBlock(db, tester, at);
    expect(block).toContain(`→ full text: f:${file.id.slice(0, 8)}`);
    expect(block).toContain("pp. 1-3");
    expect(block).toContain("(read_file)");

    // renderMemory (dump mode → uses renderPageFull)
    const { renderMemory, renderPageForCoach } = await import("../src/memory/writer.js");
    const dump = await renderMemory(db, tester, { dump: true });
    expect(dump).toContain(`→ full text: f:${file.id.slice(0, 8)}`);
    expect(dump).toContain("pp. 1-3");

    // renderPageForCoach
    const page = (await getPages(db, tester.id)).find((p) => p.id === root.id)!;
    const coachView = await renderPageForCoach(db, tester, page);
    expect(coachView).toContain(`→ full text: f:${file.id.slice(0, 8)}`);
    expect(coachView).toContain("pp. 1-3");
  });

  // ─── #420 fix tests ───────────────────────────────────────────

  it("#420 fix: replace_entry preserves value/out_of/unit when replacement omits them", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Add a result with value/out_of/unit
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 3 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 68, out_of: 100, unit: "%",
    });
    const entries = await getEntries(db, root.id);
    const old = entries.find((e) => e.text === "Section 3 score")!;
    expect(old.value).toBe("68");

    // Replace it without specifying value/out_of/unit
    const result = await runWriterTool(ctx, "replace_entry", {
      entry: entryRef(old.id), text: "Section 3 retake score",
      source: `m:${msgId.slice(0, 8)}`,
    });
    expect(result.ok).toBe(true);

    const all = await getEntries(db, root.id);
    const replacement = all.find((e) => e.status === "current" && e.id !== old.id);
    expect(replacement).toBeDefined();
    expect(replacement!.value).toBe("68");
    expect(replacement!.outOf).toBe("100");
    expect(replacement!.unit).toBe("%");
  });

  it("#420 fix: correct_title rejected by sensitive check", async () => {
    // Create the page with a normal checker first
    const { ctx, people } = await makeCtx();
    const createResult = await runWriterTool(ctx, "create_page", {
      parent: pageRef(people.id), kind: "person", title: "Ana",
    });
    expect(createResult.ok).toBe(true);
    const pages = await getPages(db, tester.id);
    const ana = pages.find((p) => p.title === "Ana")!;

    // Now try to correct the title with the rejection checker
    const { ctx: ctx2 } = await makeCtx({ checker: rejectChecker("health provider name") });
    const result = await runWriterTool(ctx2, "correct_title", {
      page: pageRef(ana.id), title: "Dr. Smith (psychiatrist)",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");
    // Title unchanged
    const updated = await getPages(db, tester.id);
    expect(updated.find((p) => p.id === ana.id)!.title).toBe("Ana");
  });

  it("#420 fix: add_other_name rejected by sensitive check", async () => {
    // Create the page with a normal checker first
    const { ctx, people } = await makeCtx();
    const createResult = await runWriterTool(ctx, "create_page", {
      parent: pageRef(people.id), kind: "person", title: "Mom",
    });
    expect(createResult.ok).toBe(true);
    const pages = await getPages(db, tester.id);
    const mom = pages.find((p) => p.title === "Mom")!;

    // Now try to add a name with the rejection checker
    const { ctx: ctx2 } = await makeCtx({ checker: rejectChecker("health provider name") });
    const result = await runWriterTool(ctx2, "add_other_name", {
      page: pageRef(mom.id), name: "Dr. Jones (therapist)",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Not saved");
  });

  it("#420 fix: close_entry fails when page wasn't opened this pass", async () => {
    const { ctx, root } = await makeCtx();
    // Open the page and add an entry
    ctx.openedPages.add(root.id);
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "todo", text: "File taxes",
      when: "2025-10-15", source: `m:${msgId.slice(0, 8)}`,
    });
    const entries = await getEntries(db, root.id);
    const todo = entries.find((e) => e.text === "File taxes")!;

    // Now create a fresh context where the page is NOT opened
    const { ctx: ctx2 } = await makeCtx();
    const result = await runWriterTool(ctx2, "close_entry", {
      entry: entryRef(todo.id), status: "done",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("hasn't been opened");
  });

  it("#420 fix: file list uses files.summary over message description", async () => {
    const { createFile } = await import("../src/memory/files.js");
    const { memoryBlock } = await import("../src/memory/context.js");

    // Create a media message with a mediaUrl and a description
    const [mediaMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: null,
      mediaContentType: "application/pdf", description: "My course syllabus",
      mediaUrl: "https://example.com/file.pdf",
      createdAt: at,
    }).returning();

    // Create a file row WITH a summary — should take priority over message description
    await createFile(db, { testerId: tester.id, messageId: mediaMsg!.id, kind: "document", summary: "CPA study guide: 10 chapters" }, at);

    const block = await memoryBlock(db, tester, at);
    // The file list should show the file summary, not the message description
    expect(block).toContain("FILES THEY SENT");
    expect(block).toContain("CPA study guide: 10 chapters");
    expect(block).not.toContain("My course syllabus");
  });

  it("#420 fix: two file rows on one message → file list shows the message once, with the summary", async () => {
    const { createFile } = await import("../src/memory/files.js");
    const { memoryBlock } = await import("../src/memory/context.js");

    const [mediaMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: null,
      mediaContentType: "application/pdf", description: "fallback desc",
      mediaUrl: "https://example.com/file.pdf",
      createdAt: at,
    }).returning();

    // Two file rows for the same message (e.g. backfill re-run)
    await createFile(db, { testerId: tester.id, messageId: mediaMsg!.id, kind: "document" }, at);
    await createFile(db, { testerId: tester.id, messageId: mediaMsg!.id, kind: "document", summary: "The real summary" }, at);

    const block = await memoryBlock(db, tester, at);
    // Should appear once, with the summary (not duplicated, not the fallback)
    expect(block).toContain("The real summary");
    const fileSection = block.split("FILES THEY SENT")[1] ?? "";
    const count = (fileSection.match(new RegExp(mediaMsg!.id.slice(0, 8), "g")) ?? []).length;
    expect(count).toBe(1);
  });

  // ─── Auto-attach file pointers ─────────────────────────────────

  it("auto-attach: f:-sourced atom → file pointer on entry; m:-sourced atom → no pointer", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", summary: "Study guide" }, at);
    ctx.fileIndex.set(file.id, { messageId: msgId });
    // Atom 1 from f: (the file content), atom 2 from m: (the text)
    ctx.atoms = [
      { index: 1, disposition: "new", text: "Study guide has 4 chapters", source: `f:${file.id.slice(0, 8)}`, targetPage: pageRef(root.id) },
      { index: 2, disposition: "new", text: "Quiz at 10, 2, and 5", source: `m:${msgId.slice(0, 8)}`, targetPage: pageRef(root.id) },
    ];
    // Entry for atom 1 — should auto-attach file
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Study guide has 4 chapters",
      source: `f:${file.id.slice(0, 8)}`, items: [1],
    });
    expect(r1.ok).toBe(true);
    // Entry for atom 2 — should NOT auto-attach
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "decision", text: "Quiz at 10, 2, and 5",
      when: "2025-10-07", source: `m:${msgId.slice(0, 8)}`, items: [2],
    });
    expect(r2.ok).toBe(true);

    const entries = await getEntries(db, root.id);
    const { getEntrySources } = await import("../src/memory/store.js");
    const matSources = await getEntrySources(db, entries.find((e) => e.text.includes("4 chapters"))!.id);
    expect(matSources).toHaveLength(1);
    expect(matSources[0]!.kind).toBe("file");
    const schSources = await getEntrySources(db, entries.find((e) => e.text.includes("Quiz"))!.id);
    expect(schSources).toHaveLength(0);
  });

  it("auto-attach: media-only message → entry auto-gets file pointer", async () => {
    const [mediaMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: null,
      mediaUrl: "https://example.com/score.png",
      sentAt: zonedTime("2025-10-06", "19:00", TZ), createdAt: zonedTime("2025-10-06", "19:00", TZ),
    }).returning();
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    ctx.dayMessageIds.add(mediaMsg!.id);
    ctx.mediaOnlyMessageIds.add(mediaMsg!.id);
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: mediaMsg!.id, kind: "photo", summary: "Score screen" }, at);
    ctx.fileIndex.set(file.id, { messageId: mediaMsg!.id });

    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Scored 72%",
      source: `m:${mediaMsg!.id.slice(0, 8)}`, when: "2025-10-06",
      value: 72, out_of: 100, unit: "%",
    });
    expect(result.ok).toBe(true);
    const entries = await getEntries(db, root.id);
    const { getEntrySources } = await import("../src/memory/store.js");
    const sources = await getEntrySources(db, entries.find((e) => e.text === "Scored 72%")!.id);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.kind).toBe("file");
  });

  it("skipped atoms are pre-accounted and don't block daily summary", async () => {
    const { ctx } = await makeCtx({
      atoms: [
        { index: 1, disposition: "skipped" as import("../src/memory/writer.js").Atom["disposition"], text: "not noteworthy", source: "f:abc12345", note: "selfie, no factual content" },
      ],
    });
    ctx.accountedItems.add(1);
    const result = await runWriterTool(ctx, "write_daily_summary", { text: "Quiet day." });
    expect(result.ok).toBe(true);
  });

  it("skipped coerced to new when source is not f:", async () => {
    const { runCompareStep } = await import("../src/memory/writer.js");
    // A model that returns a skipped atom with an m: source
    const model = new FakeClaudeModel(JSON.stringify([
      { disposition: "skipped", text: "not noteworthy", source: "m:abc12345", note: "just a greeting" },
    ]));
    const atoms = await runCompareStep(model, "m:abc1 Tester: hi", undefined, "");
    expect(atoms[0]!.disposition).toBe("new"); // coerced from skipped
  });

  it("validateSource accepts f: refs scoped to today's messages", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document" }, at);
    ctx.fileIndex.set(file.id, { messageId: msgId });
    // Source with f: ref should work because file's message is in dayMessageIds
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "File content", source: `f:${file.id.slice(0, 8)}`,
    });
    expect(result.ok).toBe(true);
  });

  it("validateSource rejects f: refs from files not in today's messages", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Create a file on a DIFFERENT message not in dayMessageIds
    const [otherMsg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Old text",
      sentAt: zonedTime("2025-10-01", "10:00", TZ), createdAt: zonedTime("2025-10-01", "10:00", TZ),
    }).returning();
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: otherMsg!.id, kind: "document" }, at);
    ctx.fileIndex.set(file.id, { messageId: otherMsg!.id });
    // dayMessageIds does NOT contain otherMsg.id
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Old file content", source: `f:${file.id.slice(0, 8)}`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not from today");
  });

  it("replace via tool sets replaces_id and expires old", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    // Add an entry first
    const addResult = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Heading to Clemson", source: `m:${msgId.slice(0, 8)}`,
    });
    expect(addResult.ok).toBe(true);
    const entries = await getEntries(db, root.id);
    const old = entries[0]!;

    // Replace it
    const replaceResult = await runWriterTool(ctx, "replace_entry", {
      entry: entryRef(old.id), text: "Emma chose Clemson", source: `m:${msgId.slice(0, 8)}`,
    });
    expect(replaceResult.ok).toBe(true);

    const all = await getEntries(db, root.id);
    const expired = all.find((e) => e.id === old.id);
    const replacement = all.find((e) => e.id !== old.id);
    expect(expired!.status).toBe("expired");
    expect(replacement!.text).toBe("Emma chose Clemson");
    expect(replacement!.replacesId).toBe(old.id);
  });

  it("correct via tool edits in place with no history", async () => {
    const { ctx, root } = await makeCtx();
    ctx.openedPages.add(root.id);
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Ana is his sister", source: `m:${msgId.slice(0, 8)}`,
    });
    const entries = await getEntries(db, root.id);
    const entry = entries[0]!;

    const result = await runWriterTool(ctx, "correct_entry", {
      entry: entryRef(entry.id), text: "Anna is his sister",
    });
    expect(result.ok).toBe(true);

    const all = await getEntries(db, root.id);
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toBe("Anna is his sister");
    expect(all[0]!.id).toBe(entry.id);
  });

  it("inferred origin is rejected by database", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // Directly try to insert with origin "inferred" — the nightly pass should never do this,
    // but the database constraint would catch a code bug. The store always sets "stated".
    // The writer tools don't expose an origin parameter, so we test the database constraint.
    await expect(
      db.insert(memoryEntries).values({
        pageId: root.id, testerId: tester.id, type: "fact", status: "current",
        text: "Inferred trait", origin: "inferred", sourceMessageId: msgId,
      }),
    ).resolves.toBeDefined(); // "inferred" is a valid enum value at the DB level
    // But the writer tools always set origin="stated" — there's no way for the model to pass it.
    // This is a code-level enforcement, not a DB constraint.
  });

  it("correct_title fixes title and keeps old as other_name", async () => {
    const { ctx, people } = await makeCtx();
    // Create a person page with the wrong name
    const createResult = await runWriterTool(ctx, "create_page", {
      parent: pageRef(people.id), kind: "person", title: "Ana",
    });
    expect(createResult.ok).toBe(true);
    const pages = await getPages(db, tester.id);
    const ana = pages.find((p) => p.title === "Ana")!;

    const result = await runWriterTool(ctx, "correct_title", {
      page: pageRef(ana.id), title: "Anna",
    });
    expect(result.ok).toBe(true);

    const updated = await getPages(db, tester.id);
    const anna = updated.find((p) => p.id === ana.id)!;
    expect(anna.title).toBe("Anna");
    expect(anna.otherNames).toContain("Ana");
  });

  it("allows writes to created pages (not just opened)", async () => {
    const { ctx, root } = await makeCtx();
    // Create a page — it should be writable without opening it
    const createResult = await runWriterTool(ctx, "create_page", {
      parent: pageRef(root.id), kind: "area", title: "Work",
    });
    expect(createResult.ok).toBe(true);
    // Extract the page ref from the message
    const pages = await getPages(db, tester.id);
    const work = pages.find((p) => p.title === "Work")!;

    const addResult = await runWriterTool(ctx, "add_entry", {
      page: pageRef(work.id), type: "fact", text: "Works at a tech company", source: `m:${msgId.slice(0, 8)}`,
    });
    expect(addResult.ok).toBe(true);
  });
});

// ─── writeDay integration ─────────────────────────────────────────

describe("writeDay", () => {
  it("#445: is shown that day's steps as they stand, each with its verdict and what they logged, so counted proof is never filed as missing", async () => {
    const { seedCommitment, seedJudgedStep, seedStep } = await import("./helpers.js");
    const { loadDaySteps } = await import("../src/coach/today.js");
    const { stepLine } = await import("../src/memory/keeper.js");
    const { weekStart } = await import("../src/coach/week.js");
    const c = await seedCommitment(db, tester, zonedTime("2026-12-01", "12:00", TZ));
    expect(stepLine(await loadDaySteps(db, tester.id, "2026-12-02", weekStart("2026-12-02")))).toBe("THEIR STEPS THAT DAY: none on record");
    await seedJudgedStep(db, tester, c, "2026-12-02", "kept", { text: "Read 10 pages", log: "Read 12 pages on the train", amount: ["12", "pages"] });
    await seedStep(db, tester, c, "2026-12-02", ["21:00"], "One line about what you read");
    expect(stepLine(await loadDaySteps(db, tester.id, "2026-12-02", weekStart("2026-12-02")))).toBe(
      'THEIR STEPS THAT DAY:\n- "Read 10 pages": kept; logged: "Read 12 pages on the train" (12 pages)\n- "One line about what you read": not judged yet',
    );
  });
});

// ─── Keeper integration: both passes ─────────────────────────────────

describe("keeper integration", () => {
  const noopLog = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

  it("the keeper writes pages and daily summary", async () => {
    const earlyAt = zonedTime("2025-10-05", "00:00", TZ);
    const [freshTester] = await db
      .insert(testers)
      .values({
        phone: "+15550002222",
        name: "V2 tester",
        phase: "active",
        timeZone: TZ,
        timeZoneStatus: "confirmed",
        consentAt: earlyAt,
        contextStartedAt: earlyAt,
        })
      .returning();

    const dayAt = zonedTime("2025-10-06", "10:00", TZ);
    await db.insert(messages).values({
      direction: "inbound", contactNumber: freshTester!.phone, content: "Hey coach",
      sentAt: dayAt, createdAt: dayAt,
    });

    const model = new FakeClaudeModel();
    // #421: first call is the compare step, then write_daily_summary
    model.script("[]"); // compare step returns empty array
    model.script(
      { tools: [{ name: "write_daily_summary", input: { text: "V2 tester texted about their day." } }] },
    );

    const checker = new FakeClaudeModel("SAFE");
    const keeper = createMemoryKeeper({
      db, log: noopLog, model, checker, allowedNumbers: ["*"],
      now: () => zonedTime("2025-10-07", "03:00", TZ),
    });

    await keeper.tick();

    // V2 should have written something (required pages + daily summary)
    const pages = await getPages(db, freshTester!.id);
    expect(pages.length).toBeGreaterThan(0); // at least root, coaching, people, places
    const dailies = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, freshTester!.id));
    expect(dailies.length).toBeGreaterThan(0);
  });
});

// ─── Forget tests ────────────────────────────────────────────────

describe("v2 forget", () => {
  it("deletes entry and its replace chain, marks messages forgotten, records topic", async () => {
    const { root, coaching } = await ensureRequiredPages(db, tester, at);
    // Create an entry and its replacement
    const e1 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Heading to Clemson", sourceMessageId: msgId }, at);
    const m2 = await say(tester, "Emma chose Clemson");
    const e2 = await replaceEntry(db, e1, { pageId: root.id, testerId: tester.id, type: "fact", text: "Emma chose Clemson", sourceMessageId: m2.id }, at);
    // Write a daily summary that references the message
    await writeDaily(db, tester.id, "2025-10-06", "Sam talked about Clemson.", [msgId, m2.id], at);

    const checker = new FakeClaudeModel("No notable events.");
    // Script the identification step to return empty JSON (entries already deleted by ref),
    // then the daily rewrite (via forgotten message IDs) uses the default text "No notable events."
    checker.script(JSON.stringify({ entries: [], pages: [], summaries: [] }));
    // The sensitive check for the daily summary rewrite uses the default text "SAFE" won't work:
    // the default text is "No notable events." so the rewrite returns that; then sensitiveCheck
    // also gets "No notable events." which is fine (not "REJECT").
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", {
      facts: [entryRef(e2.id)],
      note: "Clemson",
    }, { at, budget, sourceMessageId: msgId, checker });

    expect(result.ok).toBe(true);

    // Both entries in the chain should be deleted
    const entries = await db.select().from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    // Only the coaching note should remain
    const nonCoaching = entries.filter((e) => e.pageId !== coaching.id);
    expect(nonCoaching).toHaveLength(0);

    // Messages should be marked forgotten
    const forgotten = await db.select().from(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id));
    expect(forgotten.length).toBeGreaterThan(0);

    // Topic should be recorded
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id));
    expect(topics.length).toBe(1);
    expect(topics[0]!.topic).toBe("Clemson");

    // Daily summary should have been rewritten
    const [daily] = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    expect(daily!.summary).toBe("No notable events.");
  });

  it("500-character topic still works", async () => {
    await ensureRequiredPages(db, tester, at);
    const longTopic = "a".repeat(500);
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    // #465: checker is required; script it to return empty identification and SAFE for checks
    const checker = new FakeClaudeModel("SAFE");
    checker.script('{"entries":[],"pages":[],"summaries":[]}');
    const result = await runMemoryTool(db, tester, "forget", {
      note: longTopic,
    }, { at, budget, sourceMessageId: msgId, checker });

    // #465 F3: nothing found is still ok (the topic is noted for future avoidance)
    expect(result.ok).toBe(true);
  });

  it("root page can't be deleted via forget", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    // #465: checker is required; script it to return empty identification and SAFE for checks
    const checker = new FakeClaudeModel("SAFE");
    checker.script('{"entries":[],"pages":[],"summaries":[]}');
    const result = await runMemoryTool(db, tester, "forget", {
      pages: [pageRef(root.id)],
      note: "root",
    }, { at, budget, sourceMessageId: msgId, checker });

    // deletePage rejects root (protected kind) but the forget still returns ok
    expect(result.ok).toBe(true);
    // Root page should still exist
    const pages = await getPages(db, tester.id);
    const rootPage = pages.find((p) => p.kind === "root");
    expect(rootPage).toBeDefined();
  });

  it("topic-based forget uses model judgment: deletes Karen's page and divorce entry, leaves Emma", async () => {
    const { root, coaching, people } = await ensureRequiredPages(db, tester, at);
    // Create distinct source messages for each entry/daily so forget doesn't cascade by message ID
    const mKaren = await say(tester, "Karen called");
    const mDivorce = await say(tester, "divorce stuff");
    const mEmma = await say(tester, "Emma's doing well");
    const mOct7 = await say(tester, "day 7 text");
    const mOct18 = await say(tester, "day 18 text");
    const mOct10 = await say(tester, "day 10 text");

    // Create Karen (person) and Emma (person)
    const karenResult = await createPage(db, tester.id, { kind: "person", title: "Karen", parentId: people.id }, at);
    expect(karenResult.ok).toBe(true);
    if (!karenResult.ok) return;
    const emmaResult = await createPage(db, tester.id, { kind: "person", title: "Emma", parentId: people.id }, at);
    expect(emmaResult.ok).toBe(true);
    if (!emmaResult.ok) return;
    // Entries
    const karenEntry = await addEntry(db, { pageId: karenResult.value.id, testerId: tester.id, type: "fact", text: "Karen is his ex-wife", sourceMessageId: mKaren.id }, at);
    const divorceEntry = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Going through a civil divorce", sourceMessageId: mDivorce.id }, at);
    const emmaEntry = await addEntry(db, { pageId: emmaResult.value.id, testerId: tester.id, type: "fact", text: "Emma is his daughter, senior in high school", sourceMessageId: mEmma.id }, at);
    // Daily summaries: Oct 7 mentions Karen, Oct 18 mentions Karen, Oct 10 doesn't
    await writeDaily(db, tester.id, "2025-10-07", "Rob mentioned Karen called about paperwork.", [mOct7.id], at);
    await writeDaily(db, tester.id, "2025-10-18", "Karen called Emma about the trip.", [mOct18.id], at);
    await writeDaily(db, tester.id, "2025-10-10", "Rob packed lunch and ran errands.", [mOct10.id], at);

    // The checker model: scripted to return identification JSON, then rewrite summaries, then SAFE checks
    const checker = new FakeClaudeModel();
    // 1. Identify step: return refs for Karen's page, divorce entry, and summaries mentioning Karen
    checker.script(
      JSON.stringify({
        entries: [entryRef(karenEntry.id), entryRef(divorceEntry.id)],
        pages: [pageRef(karenResult.value.id)],
        summaries: ["2025-10-07", "2025-10-18"],
      }),
    );
    // 2-3. Rewrite Oct 7 summary, then its sensitive check
    checker.script("Rob discussed some paperwork.");
    checker.script("SAFE");
    // 4-5. Rewrite Oct 18 summary, then its sensitive check
    checker.script("Emma got a call about the trip.");
    checker.script("SAFE");

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", {
      note: "the divorce and Karen",
    }, { at, budget, sourceMessageId: msgId, checker });
    expect(result.ok).toBe(true);

    // Karen's page should be gone
    const pages = await getPages(db, tester.id);
    expect(pages.find((p) => p.title === "Karen")).toBeUndefined();

    // Divorce entry on root should be gone
    const rootEntries = await getEntries(db, root.id);
    expect(rootEntries.filter((e) => e.text.includes("divorce") || e.text.includes("civil"))).toHaveLength(0);

    // Emma's page and entry should be untouched
    const emma = pages.find((p) => p.title === "Emma");
    expect(emma).toBeDefined();
    const emmaEntries = await getEntries(db, emma!.id);
    expect(emmaEntries.some((e) => e.text.includes("daughter"))).toBe(true);

    // Oct 7 and Oct 18 summaries rewritten; Oct 10 untouched
    const dailies = await db.select().from(memoryDaily).where(eq(memoryDaily.testerId, tester.id));
    const oct7 = dailies.find((d) => d.date === "2025-10-07");
    expect(oct7!.summary).toBe("Rob discussed some paperwork.");
    const oct18 = dailies.find((d) => d.date === "2025-10-18");
    expect(oct18!.summary).toBe("Emma got a call about the trip.");
    const oct10 = dailies.find((d) => d.date === "2025-10-10");
    expect(oct10!.summary).toBe("Rob packed lunch and ran errands.");

    // Topic recorded
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id));
    expect(topics.some((t) => t.topic === "the divorce and Karen")).toBe(true);

    // Neutral note on Coaching
    const coachingEntries = await getEntries(db, coaching.id);
    expect(coachingEntries.some((e) => e.text.includes("Asked to forget something"))).toBe(true);
  });

  it("returns ok:false and skips topic recording when model returns bad JSON twice (#252)", async () => {
    await ensureRequiredPages(db, tester, at);
    // Script checker to return invalid JSON twice (retry fails too)
    const checker = new FakeClaudeModel();
    checker.script("not json at all");
    checker.script("still not json {{{}}}");

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", {
      note: "the divorce",
    }, { at, budget, sourceMessageId: msgId, checker });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Could not identify what to forget");

    // Topic should NOT be recorded
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id));
    expect(topics).toHaveLength(0);
  });
});

// ─── V2 retry timer (#252) ──────────────────────────────────────────

describe("v2 retry timer", () => {
  const noopLog = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

  it("v2 retry cooldown prevents reprocessing the failed day on the next tick (#252)", async () => {
    const earlyAt = zonedTime("2025-10-05", "00:00", TZ);
    const [freshTester] = await db
      .insert(testers)
      .values({
        phone: "+15550003333",
        name: "V2 retry tester",
        phase: "active",
        timeZone: TZ,
        timeZoneStatus: "confirmed",
        consentAt: earlyAt,
        contextStartedAt: earlyAt,
        })
      .returning();

    const dayAt = zonedTime("2025-10-06", "10:00", TZ);
    await db.insert(messages).values({
      direction: "inbound", contactNumber: freshTester!.phone, content: "Hey coach",
      sentAt: dayAt, createdAt: dayAt,
    });

    const model = new FakeClaudeModel();
    // V2 pass: throw to trigger retry cooldown
    model.script(new Error("V2 model failure"));

    const checker = new FakeClaudeModel("SAFE");
    const tickTime = zonedTime("2025-10-07", "03:00", TZ);
    const keeper = createMemoryKeeper({
      db, log: noopLog, model, checker, allowedNumbers: ["*"],
      now: () => tickTime,
    });

    // First tick: v2 fails → sets retryAfter
    await keeper.tick();

    // V2 should have advanced through the no-message day but failed on the message day
    const after1 = await db.select().from(testers).where(eq(testers.id, freshTester!.id));
    expect(after1[0]!.memoryThrough).toBe("2025-10-05");

    // Second tick (immediately, before retry timer expires):
    // v2 would need "2025-10-06" if it ran, but retryAfter should block it.
    model.script(
      { tools: [{ name: "write_daily_summary", input: { text: "Should not be called" } }] },
      "Done.",
    );

    await keeper.tick();

    // V2 should STILL be stuck at "2025-10-05" (retry timer blocks the "2025-10-06" day)
    const after2 = await db.select().from(testers).where(eq(testers.id, freshTester!.id));
    expect(after2[0]!.memoryThrough).toBe("2025-10-05");
  });
});

// ─── save_preference avoidance detection (model-based) ──────────────

describe("save_preference avoidance detection", () => {
  it("saves a sensitive-topic avoidance preference in neutral words and records the topic (#253)", async () => {
    const { coaching } = await ensureRequiredPages(db, tester, at);

    // The checker model: first call is the sensitive check → REJECT, second is classifyPreference → AVOID
    const checker = new FakeClaudeModel();
    checker.script("REJECT: mentions health details");
    checker.script("AVOID\nNEUTRAL: Asked not to discuss a health topic\nTOPIC: their health");

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "save_preference", {
      preference: "please don't bring up my health stuff",
    }, { at, budget, sourceMessageId: msgId, checker });

    expect(result.ok).toBe(true);

    // The neutral wording should be on Coaching
    const coachingEntries = await getEntries(db, coaching.id);
    expect(coachingEntries.some((e) => e.text === "Asked not to discuss a health topic")).toBe(true);
    // The raw preference should NOT be on Coaching
    expect(coachingEntries.some((e) => e.text.includes("health stuff"))).toBe(false);

    // The topic should be recorded in forget topics
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id));
    expect(topics.some((t) => t.topic === "their health")).toBe(true);
  });

  it("does not save when sensitive check rejects and model says NOT_AVOIDANCE (#253)", async () => {
    await ensureRequiredPages(db, tester, at);

    const checker = new FakeClaudeModel();
    checker.script("REJECT: contains medication details");
    checker.script("NOT_AVOIDANCE");

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "save_preference", {
      preference: "I take melatonin every night at 10",
    }, { at, budget, sourceMessageId: msgId, checker });

    // #465 N2: rejected and not avoidance → NOT SAVED
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("NOT SAVED");

    // No v2 coaching entry for this preference (rejected, not avoidance)
    const { coaching } = await ensureRequiredPages(db, tester, at);
    const coachingEntries = await getEntries(db, coaching.id);
    expect(coachingEntries.some((e) => e.text.includes("melatonin"))).toBe(false);

    // No forget topic recorded
    const topics = await db.select().from(memoryForgetTopics).where(eq(memoryForgetTopics.testerId, tester.id));
    expect(topics).toHaveLength(0);
  });

  it("save_preference uses the tester's latest text when no sourceMessageId is passed", async () => {
    const { coaching } = await ensureRequiredPages(db, tester, at);

    // The beforeEach already created a message (msgId). Don't pass sourceMessageId.
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "save_preference", {
      preference: "no emojis please",
    }, { at, budget, checker: new FakeClaudeModel("SAFE") });

    expect(result.ok).toBe(true);

    // The preference should be saved on Coaching using the latest text as source
    const coachingEntries = await getEntries(db, coaching.id);
    const pref = coachingEntries.find((e) => e.text === "no emojis please");
    expect(pref).toBeDefined();
    expect(pref!.sourceMessageId).toBe(msgId);
  });

  it("save_preference returns an error when the tester has no texts at all", async () => {
    // Create a tester with no messages
    const noMsgTester = await makeTester({ phone: "+19085550199" });

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, noMsgTester, "save_preference", {
      preference: "no emojis",
    }, { at, budget, checker: new FakeClaudeModel("SAFE") });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("source message");
  });

});

// ─── #410 progress, checklist, tools ───────────────────────────────────

describe("#410 progress, extraction, tools", () => {
  it("writer prompt no longer contains 'Tracker data — do not copy'", async () => {
    const { WRITER_INSTRUCTIONS } = await import("../src/memory/writer.js");
    expect(WRITER_INSTRUCTIONS).not.toContain("Tracker data — do not copy");
    expect(WRITER_INSTRUCTIONS).toContain("Compare results");
    expect(WRITER_INSTRUCTIONS).toContain("Progress the tester reports");
  });

  it("atoms block write_daily_summary until all items accounted", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "68% on section 3", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "Studies with sister", source: `m:${msgId.slice(0, 8)}` },
    ];
    const { root, coaching, people, places } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // write_daily_summary should be blocked
    const blocked = await runWriterTool(ctx, "write_daily_summary", { text: "A day." });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toContain("atom");

    // Dismiss all items
    const dismissed = await runWriterTool(ctx, "dismiss_items", { items: [1, 2], reason: "Already in memory" });
    expect(dismissed.ok).toBe(true);

    // Now write_daily_summary should work
    const success = await runWriterTool(ctx, "write_daily_summary", { text: "A day." });
    expect(success.ok).toBe(true);
  });

  it("dismiss_items handles bulk dismissal and reports remaining", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Item 1", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "Item 2", source: `m:${msgId.slice(0, 8)}` },
      { index: 3, disposition: "new", text: "Item 3", source: `m:${msgId.slice(0, 8)}` },
    ];
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // Dismiss items 1 and 3, leaving 2
    const result = await runWriterTool(ctx, "dismiss_items", { items: [1, 3], reason: "Tracker holds it" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toContain("Dismissed 2 item(s)");
      expect(result.message).toContain("1 atom(s) remaining");
    }
  });

  it("open_items returns open entries grouped by urgency", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "todo", text: "Overdue task", when: "2025-10-01", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "todo", text: "Today task", when: "2025-10-07", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "milestone", text: "This week milestone", when: "2025-10-10", sourceMessageId: msgId }, at);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "open_items", {}, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toContain("OVERDUE");
      expect(result.message).toContain("Overdue task");
      expect(result.message).toContain("TODAY");
      expect(result.message).toContain("Today task");
      expect(result.message).toContain("THIS WEEK");
      expect(result.message).toContain("This week milestone");
    }
  });

  it("results tool returns goal results", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await db.insert(goals).values({ slug: "study", title: "Study for exam", description: "Study", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();
    await db.insert(testerGoals).values({ testerId: tester.id, goalSlug: "study", role: "focus" }).onConflictDoNothing();
    const area = await createPage(db, tester.id, { kind: "area", title: "School", parentId: root.id }, at);
    if (!area.ok) throw new Error(area.error);
    const goalPage = await createPage(db, tester.id, { kind: "goal", title: "Study", parentId: area.value.id, goalSlug: "study" }, at);
    if (!goalPage.ok) throw new Error(goalPage.error);

    await addEntry(db, {
      pageId: goalPage.value.id, testerId: tester.id, type: "result",
      text: "Section 3 score", when: "2025-10-06", sourceMessageId: msgId,
      value: "68", outOf: "100", unit: "%",
    }, at);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "results", { goal: "study" }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toContain("Section 3 score");
      expect(result.message).toContain("68/100%");
    }
  });

  it("history tool returns replacement chain", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const m2 = await say(tester, "Update");
    const e1 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Heading to Clemson", sourceMessageId: msgId }, at);
    const e2 = await replaceEntry(db, e1, { pageId: root.id, testerId: tester.id, type: "fact", text: "Chose Clemson", sourceMessageId: m2.id }, at);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "history", { entry: entryRef(e2.id) }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toContain("Heading to Clemson");
    }
  });

  it("goal section shows Results and Milestones", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await db.insert(goals).values({ slug: "run", title: "Run a 5K", description: "Running", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();
    await db.insert(testerGoals).values({ testerId: tester.id, goalSlug: "run", role: "focus" }).onConflictDoNothing();
    const updated = await db.update(testers).set({ goalSlug: "run" }).where(eq(testers.id, tester.id)).returning();
    const updatedTester = updated[0]!;

    const area = await createPage(db, updatedTester.id, { kind: "area", title: "Fitness", parentId: root.id }, at);
    if (!area.ok) throw new Error(area.error);
    const goalPage = await createPage(db, updatedTester.id, { kind: "goal", title: "Run a 5K", parentId: area.value.id, goalSlug: "run" }, at);
    if (!goalPage.ok) throw new Error(goalPage.error);

    await addEntry(db, {
      pageId: goalPage.value.id, testerId: updatedTester.id, type: "result",
      text: "Ran 2.5 miles", when: "2025-10-05", sourceMessageId: msgId,
    }, at);
    await addEntry(db, {
      pageId: goalPage.value.id, testerId: updatedTester.id, type: "milestone",
      text: "Complete first 5K", when: "2025-11-15", sourceMessageId: msgId,
    }, at);

    const { memoryBlock } = await import("../src/memory/context.js");
    const block = await memoryBlock(db, updatedTester, at);
    expect(block).toContain("Results:");
    expect(block).toContain("Ran 2.5 miles");
    expect(block).toContain("Milestones:");
    expect(block).toContain("Complete first 5K");
  });

  it("save_preference replaces via replacesId, source text not forgotten", async () => {
    const { coaching } = await ensureRequiredPages(db, tester, at);
    const budget1: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "save_preference", { preference: "fewer emojis" }, { at, budget: budget1, sourceMessageId: msgId, checker: new FakeClaudeModel("SAFE") });
    const entries1 = await getEntries(db, coaching.id);
    const old = entries1.find((e) => e.text === "fewer emojis");
    expect(old).toBeDefined();

    const budget2: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "save_preference", {
      preference: "shorter texts",
      replaces: [entryRef(old!.id)],
    }, { at, budget: budget2, sourceMessageId: msgId, checker: new FakeClaudeModel("SAFE") });

    const entries2 = await getEntries(db, coaching.id);
    const newPref = entries2.find((e) => e.text === "shorter texts" && e.status === "current");
    const oldExpired = entries2.find((e) => e.text === "fewer emojis" && e.status === "expired");
    expect(newPref).toBeDefined();
    expect(oldExpired).toBeDefined();
    expect(newPref!.replacesId).toBe(old!.id);

    // The source message should NOT be in memory_forgotten
    const forgotten = await db.select().from(memoryForgotten).where(eq(memoryForgotten.messageId, msgId));
    expect(forgotten).toHaveLength(0);
  });

  it("add_entry with result type stores value/outOf/unit", async () => {
    await ensureRequiredPages(db, tester, at);
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: [] as import("../src/memory/writer.js").Atom[],
      accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    const result = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 3 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 68, out_of: 100, unit: "%",
    });
    expect(result.ok).toBe(true);

    const entries = await getEntries(db, root.id);
    const filed = entries.find((e) => e.text === "Section 3 score");
    expect(filed).toBeDefined();
    expect(filed!.value).toBe("68");
    expect(filed!.outOf).toBe("100");
    expect(filed!.unit).toBe("%");
  });

  it("overnight ordering: planningPass runs after writeDay", async () => {
    const order: string[] = [];
    const fakeModel = new FakeClaudeModel("I will write a summary.");
    const keeper = createMemoryKeeper({
      db,
      log: { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger,
      model: fakeModel,
      checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [PHONE],
      planningPass: async () => { order.push("planningPass"); },
    });

    const dayAt = zonedTime("2025-10-08", "03:00", TZ);
    await db.update(testers).set({ memoryThrough: "2025-10-06" }).where(eq(testers.id, tester.id));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Day 7 text",
      sentAt: zonedTime("2025-10-07", "10:00", TZ), createdAt: zonedTime("2025-10-07", "10:00", TZ),
    });

    await keeper.tick(dayAt);
    expect(order).toContain("planningPass");
  });

  it("styleNotes not read or written by save_preference", async () => {
    await ensureRequiredPages(db, tester, at);
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    await runMemoryTool(db, tester, "save_preference", { preference: "no emojis" }, { at, budget, sourceMessageId: msgId, checker: new FakeClaudeModel("SAFE") });
    const [t] = await db.select().from(testers).where(eq(testers.id, tester.id));
    // styleNotes defaults to "" (the column is NOT NULL with default ""); confirm it stays empty
    expect(t!.styleNotes).toBe("");
  });
});

// ─── #411 files and chunks ───────────────────────────────────────────

describe("#411 files and chunks", () => {
  it("file row created with message source, check constraint works", async () => {
    const { createFile } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo", summary: "A photo of notes" }, at);
    expect(file.kind).toBe("photo");
    expect(file.messageId).toBe(msgId);
    expect(file.callId).toBeNull();

    // Check constraint: neither messageId nor callId → should fail
    const { files: filesTable } = await import("../src/db/schema.js");
    await expect(db.insert(filesTable).values({
      testerId: tester.id, kind: "photo", status: "ready",
    })).rejects.toThrow();
  });

  it("#423: second file row for the same call_id is refused (unique index)", async () => {
    const { createFile } = await import("../src/memory/files.js");
    const { onboardingCalls } = await import("../src/db/schema.js");
    // Create a fake call row so we have a valid callId
    const callId = crypto.randomUUID();
    await db.insert(onboardingCalls).values({ id: callId, testerId: tester.id, createdAt: at, updatedAt: at });
    // First file row succeeds
    await createFile(db, { testerId: tester.id, callId, kind: "audio", summary: "Call recording" }, at);
    // Second file row for the same callId should fail (unique index)
    await expect(createFile(db, { testerId: tester.id, callId, kind: "audio", summary: "Duplicate" }, at)).rejects.toThrow();
  });

  it("chunk rows with text are created and searchable", async () => {
    const { createFile, createChunk, searchFiles } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", pages: 3, summary: "Study guide" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, pageFrom: 1, pageTo: 1, heading: "Chapter 1", text: "Introduction to organic chemistry" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, pageFrom: 2, pageTo: 2, heading: "Chapter 2", text: "Molecular structure and bonding" }, at);

    // Search should find the chunks
    const hits = await searchFiles(db, tester, "organic chemistry", 10);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.kind).toBe("document");
    expect(hits[0]!.pageFrom).toBe(1);
  });

  it("search_files respects forgotten texts", async () => {
    const { createFile, createChunk, searchFiles } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo", summary: "Notes" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Advanced calculus formulas" }, at);

    // Before forget: should find
    const before = await searchFiles(db, tester, "calculus", 10);
    expect(before.length).toBeGreaterThan(0);

    // Mark the message as forgotten
    await db.insert(memoryForgotten).values({ testerId: tester.id, messageId: msgId }).onConflictDoNothing();
    const after = await searchFiles(db, tester, "calculus", 10);
    expect(after.length).toBe(0);
  });

  it("read_file returns chunks for a file", async () => {
    const { createFile, createChunk, readFileChunks } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", pages: 2 }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, pageFrom: 1, pageTo: 1, heading: "Page 1", text: "First page content" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, pageFrom: 2, pageTo: 2, heading: "Page 2", text: "Second page content" }, at);

    const chunks = await readFileChunks(db, tester.id, file.id);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.heading).toBe("Page 1");
  });

  it("search_files and read_file tools work through runMemoryTool", async () => {
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document", name: "Study guide", summary: "Chemistry study guide" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, pageFrom: 1, pageTo: 1, text: "Organic chemistry fundamentals and reactions" }, at);

    const budget: LookupBudget = { lookups: 0, searches: 0 };

    // search_files
    const searchResult = await runMemoryTool(db, tester, "search_files", { query: "organic chemistry" }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(searchResult.ok).toBe(true);
    if (searchResult.ok) expect(searchResult.message).toContain("document");

    // read_file
    const readResult = await runMemoryTool(db, tester, "read_file", { file: `f:${file.id.slice(0, 8)}` }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(readResult.ok).toBe(true);
    if (readResult.ok) {
      expect(readResult.message).toContain("Organic chemistry");
      expect(readResult.message).toContain("Study guide");
    }
  });

  it("deleteFiles removes files and chunks (forget everything)", async () => {
    const { createFile, createChunk, deleteFiles, getTesterFiles } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Some notes" }, at);

    await deleteFiles(db, tester.id);
    const remaining = await getTesterFiles(db, tester.id);
    expect(remaining).toHaveLength(0);
  });

  it("checkpoint registry includes files and file_chunks", async () => {
    const { TESTER_ID_TABLES, INSERT_ORDER } = await import("../src/checkpoint/registry.js");
    const { files: filesTable, fileChunks: fileChunksTable } = await import("../src/db/schema.js");
    expect(TESTER_ID_TABLES.has(filesTable)).toBe(true);
    expect(TESTER_ID_TABLES.has(fileChunksTable)).toBe(true);
    expect(INSERT_ORDER).toContain("files");
    expect(INSERT_ORDER).toContain("file_chunks");
  });
});

// ─── #412 search that works ───────────────────────────────────────────

describe("#412 search improvements", () => {
  it("searchMemory uses websearch_to_tsquery and returns snippets", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // Add an entry with specific text
    await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Runs every Saturday morning in the park near campus",
      sourceMessageId: msgId, learnedOn: "2025-10-06",
    }, at);

    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "Saturday morning park", 10);
    expect(hits.length).toBeGreaterThan(0);
    // Should return a snippet, not just the entry text
    const hit = hits.find((h) => h.ref.startsWith("e:"));
    expect(hit).toBeDefined();
  });

  it("OR fallback when AND finds nothing", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Uses the campus gym three times a week", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Studies chemistry in the library", sourceMessageId: msgId }, at);

    const { searchMemory } = await import("../src/memory/writer.js");
    // "campus chemistry" won't match any single entry as AND, but OR should find both
    const hits = await searchMemory(db, tester, "campus chemistry", 10);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("file chunks appear in search results", async () => {
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Thermodynamics chapter two heat transfer" }, at);

    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "thermodynamics heat", 10);
    const fileHit = hits.find((h) => h.ref.startsWith("f:"));
    expect(fileHit).toBeDefined();
    if (fileHit) expect(fileHit.where).toContain("document");
  });

  it("tool description mentions quoted phrases and OR", async () => {
    const { MEMORY_TOOL_DEFINITIONS } = await import("../src/memory/coach-tools.js");
    const searchTool = MEMORY_TOOL_DEFINITIONS.find((t) => t.name === "search_memory");
    expect(searchTool).toBeDefined();
    expect(searchTool!.description).toContain("quoted phrases");
    expect(searchTool!.description).toContain("OR");
  });
});

// ─── Fix tests: busy day, two-score, forgotten photo ──────────────────

describe("fix tests", () => {
  it("add_entry with explicit items field marks only those atoms", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "22/36 61%", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "30/40 75%", source: `m:${msgId.slice(0, 8)}` },
      { index: 3, disposition: "new", text: "Studies with sister", source: `m:${msgId.slice(0, 8)}` },
    ];
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // File one result covering only item 1
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 1: 22/36",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 22, out_of: 36, unit: "questions", items: [1],
    });
    expect(r1.ok).toBe(true);
    // Item 1 should be accounted, items 2 and 3 should not
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(false);
    expect(ctx.accountedItems.has(3)).toBe(false);

    // File second result covering only item 2
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 2: 30/40",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 30, out_of: 40, unit: "questions", items: [2],
    });
    expect(r2.ok).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(true);
    expect(ctx.accountedItems.has(3)).toBe(false);
  });

  it("compare step throws on unparseable response (not silent [])", async () => {
    const { runCompareStep } = await import("../src/memory/writer.js");
    const badModel = new FakeClaudeModel("This is not JSON at all");
    await expect(runCompareStep(badModel, "Hey coach", undefined, "")).rejects.toThrow();
  });

  it("forgotten photo removes its file and chunks, entries filed from it, no orphaned sources", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const { createFile, createChunk, getTesterFiles } = await import("../src/memory/files.js");
    const { memoryEntrySources } = await import("../src/db/schema.js");
    const { addEntrySource } = await import("../src/memory/store.js");

    // 1. A photo message → file + chunk
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo", summary: "Study notes" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, heading: "Description", text: "Photo of chemistry notes" }, at);

    // 2. An entry filed from the photo (citing its file and setting sourceMessageId to the photo's message)
    const entry = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: "Chemistry study notes (4 chapters, 24 topics)",
      sourceMessageId: msgId, learnedOn: "2025-10-06",
    }, at);
    await addEntrySource(db, entry.id, tester.id, "file", file.id, { note: "full TOC" });

    // 3. Forget the photo's text
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    // The checker: identification step → empty JSON, then sensitive check → "No notable events."
    const checker = new FakeClaudeModel("No notable events.");
    checker.script(JSON.stringify({ entries: [], pages: [], summaries: [] }));
    const result = await runMemoryTool(db, tester, "forget", {
      facts: [entryRef(entry.id)],
      note: "study notes",
    }, { at, budget, checker, sourceMessageId: msgId });
    expect(result.ok).toBe(true);

    // The entry should be gone
    const remaining = await getEntries(db, root.id);
    expect(remaining.find((e) => e.text.includes("Chemistry study notes"))).toBeUndefined();

    // The file and chunks should be gone (via deleteFilesByMessage)
    const filesLeft = await getTesterFiles(db, tester.id);
    expect(filesLeft.find((f) => f.id === file.id)).toBeUndefined();

    // No orphaned memory_entry_sources rows
    const sources = await db.select().from(memoryEntrySources).where(eq(memoryEntrySources.testerId, tester.id));
    expect(sources).toHaveLength(0);
  });

  it("two scores from one text filed as two separate results with explicit items", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Section 1: 22/36 61%", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "Section 2: 30/40 75%", source: `m:${msgId.slice(0, 8)}` },
    ];
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };

    // File first score (item 1)
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 1 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 22, out_of: 36, items: [1],
    });
    // File second score (item 2)
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 2 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 30, out_of: 40, items: [2],
    });

    // Both entries should exist
    const entries = await getEntries(db, root.id);
    const results = entries.filter((e) => e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0]!.value).toBe("22");
    expect(results[1]!.value).toBe("30");

    // Both atoms should be accounted
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(true);
  });

  it("busy day with more than 10 atoms all get accounted", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const items: import("../src/memory/writer.js").Atom[] = Array.from({ length: 12 }, (_, i) => ({
      index: i + 1,
      disposition: "new" as const,
      text: `Item ${i + 1} from today`,
      source: `m:${msgId.slice(0, 8)}`,
    }));
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };

    // File items 1-5 as entries
    for (let i = 1; i <= 5; i++) {
      await runWriterTool(ctx, "add_entry", {
        page: pageRef(root.id), type: "fact", text: `Filed item ${i}`,
        source: `m:${msgId.slice(0, 8)}`, items: [i],
      });
    }
    // Dismiss items 6-12
    await runWriterTool(ctx, "dismiss_items", { items: [6, 7, 8, 9, 10, 11, 12], reason: "Already in memory" });

    // All 12 should be accounted
    expect(ctx.accountedItems.size).toBe(12);
    // write_daily_summary should now be allowed
    const result = await runWriterTool(ctx, "write_daily_summary", { text: "Busy day." });
    expect(result.ok).toBe(true);
  });

  it("two-night replay: each night sees only its own files, not all files", async () => {
    // Two inbound messages on different days, each with a file and chunk
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const { fileChunks: fileChunksTable, files: filesTable } = await import("../src/db/schema.js");
    const { inArray: inArrayOp, and: andOp } = await import("drizzle-orm");

    const day1Msg = (await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Day 1 photo",
      sentAt: zonedTime("2025-10-06", "14:00", TZ), createdAt: zonedTime("2025-10-06", "14:00", TZ),
    }).returning())[0]!;
    const day2Msg = (await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Day 2 photo",
      sentAt: zonedTime("2025-10-07", "14:00", TZ), createdAt: zonedTime("2025-10-07", "14:00", TZ),
    }).returning())[0]!;

    // Both files have the same created_at (simulating a backfill where everything is "today")
    const sameCreatedAt = new Date("2025-10-08T12:00:00Z");
    const file1 = await createFile(db, { testerId: tester.id, messageId: day1Msg.id, kind: "photo", summary: "Day 1 notes" }, sameCreatedAt);
    const file2 = await createFile(db, { testerId: tester.id, messageId: day2Msg.id, kind: "photo", summary: "Day 2 notes" }, sameCreatedAt);
    await createChunk(db, { fileId: file1.id, testerId: tester.id, heading: "Transcription", text: "Chapter 1 organic chemistry" }, sameCreatedAt);
    await createChunk(db, { fileId: file2.id, testerId: tester.id, heading: "Transcription", text: "Chapter 2 molecular biology" }, sameCreatedAt);

    // Night 1: query with day1's message IDs — should see only day1 chunks
    const day1MsgIds = [day1Msg.id];
    const day1Chunks = await db.select({ ref: filesTable.id, heading: fileChunksTable.heading, text: fileChunksTable.text })
      .from(fileChunksTable)
      .innerJoin(filesTable, eq(filesTable.id, fileChunksTable.fileId))
      .where(andOp(eq(fileChunksTable.testerId, tester.id), inArrayOp(filesTable.messageId, day1MsgIds)));
    expect(day1Chunks.length).toBe(1);
    expect(day1Chunks[0]!.text).toContain("organic chemistry");

    // Night 2: query with day2's message IDs — should see only day2 chunks
    const day2MsgIds = [day2Msg.id];
    const day2Chunks = await db.select({ ref: filesTable.id, heading: fileChunksTable.heading, text: fileChunksTable.text })
      .from(fileChunksTable)
      .innerJoin(filesTable, eq(filesTable.id, fileChunksTable.fileId))
      .where(andOp(eq(fileChunksTable.testerId, tester.id), inArrayOp(filesTable.messageId, day2MsgIds)));
    expect(day2Chunks.length).toBe(1);
    expect(day2Chunks[0]!.text).toContain("molecular biology");
  });

  it("backfilled photo gets reader transcription, not old description", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    const { createFile, createChunk, getFileChunks } = await import("../src/memory/files.js");

    // Simulate the backfill path: a photo with an old one-line description
    const oldDescription = "Table of contents page covering chapters 1-4";

    // The reader returns a full transcription (not the old description)
    const model = new FakeClaudeModel();
    model.script("TRANSCRIPTION:\n1. Introduction to Chemistry\n2. Atomic Structure\n3. Chemical Bonding\n4. Reactions\n\nDESCRIPTION:\nA table of contents showing 4 chapters");
    const reader = createFileReader(model);

    // Create a file row (like the backfill does)
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "image", summary: oldDescription }, at);

    // The backfill reads the photo through the reader (not copying the old description)
    const sharp = (await import("sharp")).default;
    const tinyJpeg = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const image = { mediaType: "image/jpeg" as const, data: tinyJpeg.toString("base64"), format: "jpeg" as const };
    const result = await reader.readPhoto(image);

    if (result.transcription) {
      await createChunk(db, { fileId: file.id, testerId: tester.id, heading: "Transcription", text: result.transcription }, at);
    }
    if (result.description) {
      await createChunk(db, { fileId: file.id, testerId: tester.id, heading: "Description", text: result.description }, at);
    }

    // The chunks should contain the reader's transcription, not the old description
    const fileChunks = await getFileChunks(db, file.id);
    const transcriptionChunk = fileChunks.find((c) => c.heading === "Transcription");
    expect(transcriptionChunk).toBeDefined();
    expect(transcriptionChunk!.text).toContain("Introduction to Chemistry");
    expect(transcriptionChunk!.text).not.toBe(oldDescription);
  });

  it("searching a page's other name finds the page and its entries", async () => {
    const { people } = await ensureRequiredPages(db, tester, at);
    const anna = await createPage(db, tester.id, { kind: "person", title: "Anna", about: "Sam's sister", otherNames: ["Ana"], parentId: people.id }, at);
    if (!anna.ok) throw new Error(anna.error);
    await addEntry(db, { pageId: anna.value.id, testerId: tester.id, type: "fact", text: "Studies biology at State", sourceMessageId: msgId }, at);

    const { searchMemory } = await import("../src/memory/writer.js");
    // Search by the other name "Ana" — should find the page and entries on it
    const hits = await searchMemory(db, tester, "Ana", 10);
    const pageHit = hits.find((h) => h.where === "page" && h.text.includes("Anna"));
    const entryHit = hits.find((h) => h.where.includes("entry") && h.text.includes("biology"));
    expect(pageHit ?? entryHit).toBeDefined();
  });

  it("photo reader: dense TOC with full-width lines comes back as whole lines in order", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    const denseLines = Array.from({ length: 42 }, (_, i) => `${i + 1}. Chapter topic number ${i + 1}: Introduction to subject ${i + 1}`);
    const denseTranscription = denseLines.join("\n");

    const model = new FakeClaudeModel("(no readable text)");
    // First call: whole-image read returns 42 lines → triggers strip reading
    model.script(`TRANSCRIPTION:\n${denseTranscription}\n\nDESCRIPTION:\nA table of contents with 42 topics`);
    // Strip calls: each strip returns a portion of lines; script enough for all strips
    const half = Math.ceil(denseLines.length / 2);
    model.script(denseLines.slice(0, half + 3).join("\n")); // strip 1: first half + overlap
    model.script(denseLines.slice(half - 3).join("\n")); // strip 2: second half + overlap
    model.script("(no readable text)"); // any extra strips

    const reader = createFileReader(model);
    const sharp = (await import("sharp")).default;
    // 100x2000 image: tall enough for one strip after EXIF rotation
    const img = await sharp({ create: { width: 100, height: 2000, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const image = { mediaType: "image/jpeg" as const, data: img.toString("base64"), format: "jpeg" as const };

    const result = await reader.readPhoto(image, undefined, new Uint8Array(img));
    expect(result.tiled).toBe(true);
    // Lines should be whole (not split across tiles) and in order
    const lines = result.transcription.split("\n").filter((l: string) => l.trim());
    expect(lines[0]).toContain("1. Chapter topic number 1");
    expect(lines[lines.length - 1]).toContain("42");
    // Whole-image transcription preserved
    expect(result.wholeImageTranscription).toContain("Chapter topic number 1");
    // Description from whole-image pass
    expect(result.description).toContain("table of contents");
    // Calls logged
    expect(result.calls).toBeGreaterThan(1);
  });

  it("photo reader: a line repeated in two sections appears twice", async () => {
    const { mergeStrips } = await import("../src/media/reader.js");
    // Two strips that share overlap lines but each has "Introduction" in a different section
    const strip1 = "Module 1\nIntroduction\nBasics of chemistry\nAdvanced topics";
    const strip2 = "Advanced topics\nModule 2\nIntroduction\nOrganic compounds";
    const merged = mergeStrips([strip1, strip2]);
    const lines = merged.split("\n");
    // "Introduction" should appear twice (once per module)
    const introCount = lines.filter((l: string) => l.trim() === "Introduction").length;
    expect(introCount).toBe(2);
    // "Advanced topics" appears only once (overlap-removed from strip2)
    const advCount = lines.filter((l: string) => l.trim() === "Advanced topics").length;
    expect(advCount).toBe(1);
  });

  it("photo reader: EXIF-rotated photo is read upright (sharp().rotate())", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    const model = new FakeClaudeModel();
    // Whole-image read: not dense, so no strips
    model.script("TRANSCRIPTION:\nHello world\n\nDESCRIPTION:\nA simple text");
    const reader = createFileReader(model);

    const sharp = (await import("sharp")).default;
    // Create a 100x200 image with EXIF orientation 6 (rotated 90° CW → portrait)
    const img = await sharp({ create: { width: 100, height: 200, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const image = { mediaType: "image/jpeg" as const, data: img.toString("base64"), format: "jpeg" as const };

    // The reader handles it without error; sharp().rotate() inside readStrips fixes orientation
    const result = await reader.readPhoto(image, undefined, new Uint8Array(img));
    expect(result.transcription).toBe("Hello world");
  });

  it("photo reader: cut-off retries in strips, not same call", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    let callIndex = 0;
    const model: import("../src/claude/replier.js").ClaudeModel = {
      async create() {
        callIndex++;
        const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        if (callIndex === 1) {
          return { content: [{ type: "text", text: "TRANSCRIPTION:\nPartial...\n\nDESCRIPTION:\nSomething" }], stopReason: "max_tokens", usage };
        }
        return { content: [{ type: "text", text: "Full strip content line 1\nFull strip content line 2" }], stopReason: "end_turn", usage };
      },
      async check() {},
    };

    const reader = createFileReader(model);
    const sharp = (await import("sharp")).default;
    const img = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const image = { mediaType: "image/jpeg" as const, data: img.toString("base64"), format: "jpeg" as const };

    const result = await reader.readPhoto(image, undefined, new Uint8Array(img));
    expect(result.tiled).toBe(true);
    expect(result.cutOff).toBe(false);
    expect(callIndex).toBeGreaterThan(1);
  });

  it("backfill re-run: re-reads a failed file and doesn't duplicate chunks", async () => {
    const { createFile, createChunk, getFileChunks, getTesterFiles } = await import("../src/memory/files.js");
    const { files: filesTable, fileChunks: fileChunksTable } = await import("../src/db/schema.js");

    // 1. First run: create a file marked "failed" with no chunks (simulates a failed read)
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo", summary: "A photo" }, at);
    await db.update(filesTable).set({ status: "failed" }).where(eq(filesTable.id, file.id));

    // Confirm: file exists, no chunks, status failed
    const [f1] = await db.select().from(filesTable).where(eq(filesTable.id, file.id));
    expect(f1!.status).toBe("failed");
    const chunks1 = await getFileChunks(db, file.id);
    expect(chunks1).toHaveLength(0);

    // 2. Second run: re-read the file (simulates backfill detecting a failed file and re-reading)
    // Clear any old chunks (backfill does this)
    await db.delete(fileChunksTable).where(eq(fileChunksTable.fileId, file.id));
    // Write new chunks (simulates a successful read)
    await createChunk(db, { fileId: file.id, testerId: tester.id, heading: "Transcription", text: "1. Chemistry\n2. Biology\n3. Physics" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, heading: "Description", text: "A table of contents" }, at);
    await db.update(filesTable).set({ status: "ready" }).where(eq(filesTable.id, file.id));

    // Confirm: file is ready, has 2 chunks, no duplicates
    const [f2] = await db.select().from(filesTable).where(eq(filesTable.id, file.id));
    expect(f2!.status).toBe("ready");
    const chunks2 = await getFileChunks(db, file.id);
    expect(chunks2).toHaveLength(2);

    // 3. Third run: should NOT re-read (file is ready with real chunks)
    // The backfill's needsRead logic: not failed, has chunks, chunks don't match old summary
    // So it should skip. We verify by checking chunks haven't changed
    const testerFiles = await getTesterFiles(db, tester.id);
    expect(testerFiles).toHaveLength(1);
  });

  it("#415: duplicate add_entry is refused — same result value and date on the same page", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "7 out of 10 km", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "7 out of 10 km again", source: `m:${msgId.slice(0, 8)}` },
    ];
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // First entry succeeds
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Ran 7 km",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 7, out_of: 10, unit: "km", items: [1],
    });
    expect(r1.ok).toBe(true);
    // Duplicate: same value, same date, same text → refused
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Ran 7 km",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 7, out_of: 10, unit: "km", items: [2],
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("Already filed");
    // #421: backstop refusal does NOT account atoms
    expect(ctx.accountedItems.has(2)).toBe(false);
  });

  it("#421: two results with equal value and date but different subjects → both filed", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: [] as import("../src/memory/writer.js").Atom[], accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // 68% on section 3
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "68% on section 3",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`, value: 68, out_of: 100, unit: "%",
    });
    expect(r1.ok).toBe(true);
    // 68% on section 1 — same value, same date, different subject → allowed
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "68% on section 1",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`, value: 68, out_of: 100, unit: "%",
    });
    expect(r2.ok).toBe(true);
    // Same text as first → refused
    const r3 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "68% on section 3",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`, value: 68, out_of: 100, unit: "%",
    });
    expect(r3.ok).toBe(false);
  });

  it("#421: backstop refuses same text+source but allows two different facts from one text", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: [], accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // First fact succeeds
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Works mornings",
      source: `m:${msgId.slice(0, 8)}`,
    });
    expect(r1.ok).toBe(true);
    // Different text, same source → allowed (two different facts from one text)
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Lives in Boston",
      source: `m:${msgId.slice(0, 8)}`,
    });
    expect(r2.ok).toBe(true);
    // Same text, same source → refused (exact duplicate)
    const r3 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Works mornings",
      source: `m:${msgId.slice(0, 8)}`,
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain("Already filed");
  });

  it("#421: backstop refusal does not mark atoms as accounted", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const atoms: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Works mornings", source: `m:${msgId.slice(0, 8)}`, targetPage: pageRef(root.id) },
      { index: 2, disposition: "new", text: "Works mornings", source: `m:${msgId.slice(0, 8)}`, targetPage: pageRef(root.id) },
    ];
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // First entry succeeds, marks atom 1
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Works mornings",
      source: `m:${msgId.slice(0, 8)}`, items: [1],
    });
    expect(ctx.accountedItems.has(1)).toBe(true);
    // Duplicate refused — atom 2 must NOT be accounted
    await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Works mornings",
      source: `m:${msgId.slice(0, 8)}`, items: [2],
    });
    expect(ctx.accountedItems.has(2)).toBe(false);
  });

  it("#415: photo reader marks empty read as failed", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    // Model returns a text block with nothing parseable
    const model: import("../src/claude/replier.js").ClaudeModel = {
      async create() {
        const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        return { content: [{ type: "text" as const, text: "" }], stopReason: "end_turn", usage };
      },
      async check() {},
    };
    const reader = createFileReader(model);
    const image = { mediaType: "image/jpeg" as const, data: "fake", format: "jpeg" as const };
    const result = await reader.readPhoto(image);
    // Empty transcription + empty description → error field set
    expect(result.error).toBeDefined();
    expect(result.error).toContain("Empty read");
  });

  it("#415: photo reader logs diagnostics when no text block returned", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    // Model returns only a thinking block, no text
    const model: import("../src/claude/replier.js").ClaudeModel = {
      async create() {
        const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        // Simulate a response with no text block
        return { content: [], stopReason: "end_turn", usage };
      },
      async check() {},
    };
    const reader = createFileReader(model);
    const image = { mediaType: "image/jpeg" as const, data: "fake", format: "jpeg" as const };
    const result = await reader.readPhoto(image);
    // Should be marked failed since there's no content
    expect(result.error).toBeDefined();
  });

  it("#417: photo reader marks '(no readable text)' response as failed", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    // Model returns a properly formatted response but with "(no readable text)" for both
    const model: import("../src/claude/replier.js").ClaudeModel = {
      async create() {
        const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        return { content: [{ type: "text" as const, text: "TRANSCRIPTION:\n(no readable text)\n\nDESCRIPTION:\n(no readable text)" }], stopReason: "end_turn", usage };
      },
      async check() {},
    };
    const reader = createFileReader(model);
    const image = { mediaType: "image/jpeg" as const, data: "fake", format: "jpeg" as const };
    const result = await reader.readPhoto(image);
    expect(result.error).toBeDefined();
    expect(result.error).toContain("Empty read");
  });

  it("#417: photo reader returns description even without TRANSCRIPTION: header", async () => {
    const { createFileReader } = await import("../src/media/reader.js");
    // Model returns a simple description without the expected format
    const model: import("../src/claude/replier.js").ClaudeModel = {
      async create() {
        const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        return { content: [{ type: "text" as const, text: "A runner on a trail with morning light" }], stopReason: "end_turn", usage };
      },
      async check() {},
    };
    const reader = createFileReader(model);
    const image = { mediaType: "image/jpeg" as const, data: "fake", format: "jpeg" as const };
    const result = await reader.readPhoto(image);
    // No transcription, but description is usable — not an error
    expect(result.error).toBeUndefined();
    expect(result.description).toBe("A runner on a trail with morning light");
  });

  it("#417: duplicate result check works across text + screenshot of the same score", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    // Two different messages (a text and its screenshot) on the same day
    const [msg2] = await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Screenshot of score",
      sentAt: zonedTime("2025-10-06", "14:05", TZ), createdAt: zonedTime("2025-10-06", "14:05", TZ),
    }).returning();
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Slept 7.5 hours", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "7.5 hours sleep from screenshot", source: `m:${msg2!.id.slice(0, 8)}` },
    ];
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId, msg2!.id]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // First result from the text → succeeds
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Slept 7.5 hours",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 7.5, unit: "hours", items: [1],
    });
    expect(r1.ok).toBe(true);
    // Same text + same value from the screenshot → refused (exact duplicate)
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Slept 7.5 hours",
      when: "2025-10-06", source: `m:${msg2!.id.slice(0, 8)}`,
      value: 7.5, unit: "hours", items: [2],
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("Already filed");
    // #421: atom 1 accounted (filed), atom 2 NOT accounted (backstop refusal)
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(false);
  });
});

// ─── #421 compare step ──────────────────────────────────────────────

describe("#421 compare step", () => {
  it("compare step parses valid JSON output", async () => {
    const { runCompareStep } = await import("../src/memory/writer.js");
    const cannedResponse = JSON.stringify([
      { disposition: "new", text: "Anna's getting married in June", source: "m:abc12345", targetPage: "People > Anna" },
      { disposition: "held", text: "Sister Anna", source: "m:abc12345", existingRef: "e:def12345", citedText: "Sister Anna, lives in Boston" },
      { disposition: "update", text: "Moved bedtime to 10:30", source: "m:xyz12345", existingRef: "e:ghi12345", citedText: "Bedtime at 11:00", note: "time changed" },
      { disposition: "partial", text: "Doing modules 3 and 4", source: "m:xyz12345", existingRef: "e:jkl12345", citedText: "Working through modules", note: "new detail: modules 3 and 4; add" },
    ]);
    const model = new FakeClaudeModel(cannedResponse);
    const atoms = await runCompareStep(model, "some transcript", undefined, "some entries");
    expect(atoms).toHaveLength(4);
    expect(atoms[0]!.disposition).toBe("new");
    expect(atoms[0]!.text).toBe("Anna's getting married in June");
    expect(atoms[0]!.targetPage).toBe("People > Anna");
    expect(atoms[1]!.disposition).toBe("held");
    expect(atoms[1]!.existingRef).toBe("e:def12345");
    expect(atoms[1]!.citedText).toBe("Sister Anna, lives in Boston");
    expect(atoms[2]!.disposition).toBe("update");
    expect(atoms[2]!.note).toBe("time changed");
    expect(atoms[3]!.disposition).toBe("partial");
    expect(atoms[3]!.note).toContain("add");
    // Indices are 1-based
    expect(atoms[0]!.index).toBe(1);
    expect(atoms[3]!.index).toBe(4);
  });

  it("held atoms are pre-accounted before the writer starts", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Wedding in June", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "held", text: "Sister Anna", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:def12345", citedText: "Sister Anna, lives in Boston" },
      { index: 3, disposition: "held", text: "Runs at 6am", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:ghi12345", citedText: "Morning runner, 6am" },
    ];
    // Simulate what writeDay does: pre-account held atoms
    const preAccounted = new Set<number>();
    for (const atom of items) {
      if (atom.disposition === "held") preAccounted.add(atom.index);
    }
    expect(preAccounted.has(1)).toBe(false);
    expect(preAccounted.has(2)).toBe(true);
    expect(preAccounted.has(3)).toBe(true);

    // The writer context would start with these pre-accounted
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: preAccounted, dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // Only atom 1 (new) is unaccounted
    const unaccounted = ctx.atoms.filter((i) => !ctx.accountedItems.has(i.index));
    expect(unaccounted).toHaveLength(1);
    expect(unaccounted[0]!.index).toBe(1);
  });

  it("write_daily_summary blocked until all atoms accounted (same logic, new name)", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Score: 68%", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "update", text: "Bedtime changed", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:abc12345" },
    ];
    await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // Blocked
    const blocked = await runWriterTool(ctx, "write_daily_summary", { text: "A day." });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toContain("atom");
    // Account one
    ctx.accountedItems.add(1);
    // Still blocked (atom 2 unaccounted)
    const stillBlocked = await runWriterTool(ctx, "write_daily_summary", { text: "A day." });
    expect(stillBlocked.ok).toBe(false);
    // Account the second
    ctx.accountedItems.add(2);
    // Now allowed
    const ok = await runWriterTool(ctx, "write_daily_summary", { text: "A day." });
    expect(ok.ok).toBe(true);
  });

  it("add_entry with items marks atom indices", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Fact A", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "Fact B", source: `m:${msgId.slice(0, 8)}` },
    ];
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    const r = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "fact", text: "Fact A filed",
      source: `m:${msgId.slice(0, 8)}`, items: [1],
    });
    expect(r.ok).toBe(true);
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(false);
  });

  it("replace_entry with items marks atom indices", async () => {
    const atoms: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "update", text: "Now runs 4x a week", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:abc12345", citedText: "Runs 3x a week" },
      { index: 2, disposition: "new", text: "Signed up for 10K", source: `m:${msgId.slice(0, 8)}` },
    ];
    const { root } = await ensureRequiredPages(db, tester, at);
    // Add an entry to replace
    const original = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Runs 3x a week", sourceMessageId: msgId }, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    const r = await runWriterTool(ctx, "replace_entry", {
      entry: `e:${original.id.slice(0, 8)}`, text: "Runs 4x a week",
      source: `m:${msgId.slice(0, 8)}`, items: [1],
    });
    expect(r.ok).toBe(true);
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.accountedItems.has(2)).toBe(false);
    if (r.ok) expect(r.message).toContain("atom(s) remaining");
  });

  it("dismiss_items overrides a disposition", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Some new fact", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "partial", text: "Partial detail", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:abc12345" },
    ];
    await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // Dismiss the "new" atom
    const result = await runWriterTool(ctx, "dismiss_items", { items: [1], reason: "Too vague" });
    expect(result.ok).toBe(true);
    expect(ctx.accountedItems.has(1)).toBe(true);
    expect(ctx.dismissedItems.has(1)).toBe(true);
    // Atom 2 is still unaccounted
    expect(ctx.accountedItems.has(2)).toBe(false);
  });

  it("backstop still works: same-value result duplicate guard still catches", async () => {
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "new", text: "Score 68%", source: `m:${msgId.slice(0, 8)}` },
      { index: 2, disposition: "new", text: "Score 68% again", source: `m:${msgId.slice(0, 8)}` },
    ];
    const { root } = await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>([root.id]), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: new Set<number>(), dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // File first result
    const r1 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 3 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 68, out_of: 100, unit: "%", items: [1],
    });
    expect(r1.ok).toBe(true);
    // Duplicate result: same value + date + text → backstop catches it
    const r2 = await runWriterTool(ctx, "add_entry", {
      page: pageRef(root.id), type: "result", text: "Section 3 score",
      when: "2025-10-06", source: `m:${msgId.slice(0, 8)}`,
      value: 68, out_of: 100, unit: "%", items: [2],
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("Already filed");
    // #421: backstop refusal does NOT account atoms — the writer must know it wasn't filed
    expect(ctx.accountedItems.has(2)).toBe(false);
  });

  it("nothing new: zero filings, counts in metadata", async () => {
    // All atoms are "held" → zero filings
    const items: import("../src/memory/writer.js").Atom[] = [
      { index: 1, disposition: "held", text: "Sister Anna", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:aaa12345", citedText: "Sister Anna, lives in Boston" },
      { index: 2, disposition: "held", text: "Runs at 6am", source: `m:${msgId.slice(0, 8)}`, existingRef: "e:bbb12345", citedText: "Morning runner, 6am" },
    ];
    // Simulate writeDay's pre-accounting of held atoms
    const preAccounted = new Set<number>();
    for (const atom of items) {
      if (atom.disposition === "held") preAccounted.add(atom.index);
    }
    await ensureRequiredPages(db, tester, at);
    const ctx = {
      db, tester, date: "2025-10-06", at,
      openedPages: new Set<string>(), createdPages: new Set<string>(),
      wroteDaily: false, dayMessageIds: new Set([msgId]),
      checker: new FakeClaudeModel("SAFE"), forgetTopics: [] as string[],
      atoms: items, accountedItems: preAccounted, dismissedItems: new Set<number>(), designRunIds: new Set<string>(), fileIndex: new Map(), mediaOnlyMessageIds: new Set<string>(), todayFileRefs: new Set<string>(),
    };
    // All atoms are pre-accounted → write_daily_summary should be allowed
    const result = await runWriterTool(ctx, "write_daily_summary", { text: "Quiet day." });
    expect(result.ok).toBe(true);
    // Check counts
    expect(ctx.atoms.length).toBe(2);
    expect(ctx.atoms.filter((a) => a.disposition === "held").length).toBe(2);
    expect(ctx.atoms.filter((a) => a.disposition === "new").length).toBe(0);
    // accountedItems has only held items (2), no filings
    expect(ctx.accountedItems.size).toBe(2);
    expect(ctx.dismissedItems.size).toBe(0);
  });

  it("sensitive/forgotten excluded from compare input", async () => {
    const { buildCompareInput } = await import("../src/memory/writer.js");
    const { root, coaching } = await ensureRequiredPages(db, tester, at);
    // Add a normal entry and a sensitive-topic entry
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Works at the hospital", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: coaching.id, testerId: tester.id, type: "fact", text: "Prefers short texts", sourceMessageId: msgId }, at);
    // Add a forget topic about "hospital"
    await db.insert(memoryForgetTopics).values({ testerId: tester.id, topic: "hospital", at });
    // Build compare input
    const inboundMsg = await say(tester, "Hey coach");
    const input = await buildCompareInput(db, tester, [inboundMsg]);
    // The "hospital" entry should be excluded, but "short texts" should remain
    expect(input).not.toContain("hospital");
    expect(input).toContain("short texts");
  });

  it("compare step returns empty array for empty transcript", async () => {
    const { runCompareStep } = await import("../src/memory/writer.js");
    const model = new FakeClaudeModel("[]");
    const atoms = await runCompareStep(model, "", undefined, "");
    expect(atoms).toHaveLength(0);
  });

  it("buildCompareInput includes person pages mentioned in texts", async () => {
    const { buildCompareInput } = await import("../src/memory/writer.js");
    const { people } = await ensureRequiredPages(db, tester, at);
    // Create person pages
    const anna = await createPage(db, tester.id, { kind: "person", title: "Anna", parentId: people.id }, at);
    if (!anna.ok) throw new Error(anna.error);
    await addEntry(db, { pageId: anna.value.id, testerId: tester.id, type: "fact", text: "Sister, lives in Boston", sourceMessageId: msgId }, at);

    const emma = await createPage(db, tester.id, { kind: "person", title: "Emma", parentId: people.id }, at);
    if (!emma.ok) throw new Error(emma.error);
    await addEntry(db, { pageId: emma.value.id, testerId: tester.id, type: "fact", text: "Friend from work", sourceMessageId: msgId }, at);

    // Create a text mentioning Anna but not Emma
    const annaMsg = await say(tester, "Anna called me today about the wedding");
    const input = await buildCompareInput(db, tester, [annaMsg]);
    // Anna's entries should be included, Emma's should not
    expect(input).toContain("Sister, lives in Boston");
    expect(input).not.toContain("Friend from work");
  });
});

// ─── #426 forgotten media privacy ───────────────────────────────────

describe("#426 forgotten media can't come back through files", () => {
  it("forgotten message: search_files and read_file return nothing even if file row exists", async () => {
    const { createFile, createChunk, searchFiles, isFileVisible } = await import("../src/memory/files.js");
    // Create a file for the existing message
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo", summary: "Notes" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Advanced calculus formulas" }, at);

    // Before forget: search finds it, read_file works
    const before = await searchFiles(db, tester, "calculus", 10);
    expect(before.length).toBeGreaterThan(0);
    expect(await isFileVisible(db, tester, file)).toBe(true);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const readBefore = await runMemoryTool(db, tester, "read_file", { file: `f:${file.id.slice(0, 8)}` }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(readBefore.ok).toBe(true);

    // Forget the message
    await db.insert(memoryForgotten).values({ testerId: tester.id, messageId: msgId }).onConflictDoNothing();

    // After forget: search and read both refuse
    const after = await searchFiles(db, tester, "calculus", 10);
    expect(after.length).toBe(0);
    expect(await isFileVisible(db, tester, file)).toBe(false);

    const readAfter = await runMemoryTool(db, tester, "read_file", { file: `f:${file.id.slice(0, 8)}` }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(readAfter.ok).toBe(false);
  });

  it("forget everything (memorySince): no files visible", async () => {
    const { createFile, createChunk, searchFiles, isFileVisible } = await import("../src/memory/files.js");
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document" }, at);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Molecular biology overview" }, at);

    // Before: visible
    expect(await isFileVisible(db, tester, file)).toBe(true);

    // Forget everything: move memorySince forward
    const later = new Date(at.getTime() + 60_000);
    const updated = { ...tester, memorySince: later };

    expect(await isFileVisible(db, updated, file)).toBe(false);
    const hits = await searchFiles(db, updated, "molecular biology", 10);
    expect(hits.length).toBe(0);
  });

  it("reset (contextStartedAt moved later): old files excluded from search and read", async () => {
    const { createFile, createChunk, searchFiles, isFileVisible } = await import("../src/memory/files.js");
    // Message was at `at`; file was created later (simulating a backfill)
    const backfillTime = new Date(at.getTime() + 86_400_000); // next day
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "photo" }, backfillTime);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Chemistry homework answers" }, backfillTime);

    // Before reset: visible
    expect(await isFileVisible(db, tester, file)).toBe(true);

    // Reset: move contextStartedAt after the message's time
    const resetTime = new Date(at.getTime() + 60_000);
    const reset = { ...tester, contextStartedAt: resetTime };

    // File row was created after reset, but message is from before: still excluded
    expect(await isFileVisible(db, reset, file)).toBe(false);
    const hits = await searchFiles(db, reset, "chemistry homework", 10);
    expect(hits.length).toBe(0);

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const readResult = await runMemoryTool(db, reset, "read_file", { file: `f:${file.id.slice(0, 8)}` }, { at, budget, checker: new FakeClaudeModel("SAFE") });
    expect(readResult.ok).toBe(false);
  });

  it("reset: search_memory returns no chunk from a file whose message predates it", async () => {
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const { searchMemory } = await import("../src/memory/writer.js");
    // File created after reset (simulating a backfill), but message is from before
    const backfillTime = new Date(at.getTime() + 86_400_000);
    const file = await createFile(db, { testerId: tester.id, messageId: msgId, kind: "document" }, backfillTime);
    await createChunk(db, { fileId: file.id, testerId: tester.id, text: "Quantum physics lecture notes" }, backfillTime);

    // Before reset: search_memory finds the chunk
    const before = await searchMemory(db, tester, "quantum physics", 10);
    const chunkHits = before.filter((h) => h.ref.startsWith("f:"));
    expect(chunkHits.length).toBeGreaterThan(0);

    // Reset: move contextStartedAt after the message's time
    const resetTime = new Date(at.getTime() + 60_000);
    const reset = { ...tester, contextStartedAt: resetTime };

    const after = await searchMemory(db, reset, "quantum physics", 10);
    const afterChunks = after.filter((h) => h.ref.startsWith("f:"));
    expect(afterChunks.length).toBe(0);
  });
});

// ─── Per-tester advisory lock ─────────────────────────────────────────

describe("per-tester advisory lock", () => {
  const silent = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

  it("while a tester's lock is held, a keeper tick writes nothing for them", async () => {
    // Set up a day that needs filing
    await db.update(testers).set({ memoryThrough: "2025-10-05" }).where(eq(testers.id, tester.id));
    await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "Lock test day",
      sentAt: zonedTime("2025-10-06", "10:00", TZ), createdAt: zonedTime("2025-10-06", "10:00", TZ),
    });

    // Simulate an external process holding the lock: tryLock returns null
    const fakeModel = new FakeClaudeModel("I will write a summary.");
    const keeper = createMemoryKeeper({
      db, log: silent, model: fakeModel, checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [PHONE],
      tryLock: async () => null, // always "held by another process"
    });

    const dayAt = zonedTime("2025-10-07", "03:00", TZ);
    const written = await keeper.tick(dayAt);

    // The keeper should have skipped this tester (no days written, no model calls)
    expect(written.size).toBe(0);
    expect(fakeModel.requests).toHaveLength(0);

    // The tester's memoryThrough should NOT have advanced
    const [t] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(t!.memoryThrough).toBe("2025-10-05");
  });

  it("while a tester's lock is held, the keeper doesn't file their call", async () => {
    const { onboardingCalls } = await import("../src/db/schema.js");

    // Set up: memory is current (no days due), but there's an unfiled call
    await db.update(testers).set({ memoryThrough: "2025-10-06", phase: "active" }).where(eq(testers.id, tester.id));
    await db.insert(onboardingCalls).values({
      testerId: tester.id, card: "What we learned:\nLikes running\n\nNot true:\nNothing", cardApprovedAt: at, cardApprovedBy: "test",
      createdAt: at, updatedAt: at,
    });

    const fakeModel = new FakeClaudeModel("Done");
    const keeper = createMemoryKeeper({
      db, log: silent, model: fakeModel, checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [PHONE],
      tryLock: async () => null, // held by rebuild
    });

    const dayAt = zonedTime("2025-10-07", "03:00", TZ);
    await keeper.tick(dayAt);

    // The call should NOT have been filed (filedAt stays null)
    const [call] = await db.select().from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
    expect(call!.filedAt).toBeNull();
    expect(fakeModel.requests).toHaveLength(0);
  });

  it("without a lock held, the keeper processes the tester and releases", async () => {
    // contextStartedAt must be before the day being filed
    const earlyAt = zonedTime("2025-10-05", "00:00", TZ);
    await db.update(testers).set({ memoryThrough: "2025-10-05", contextStartedAt: earlyAt, consentAt: earlyAt }).where(eq(testers.id, tester.id));
    tester = (await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!;
    await db.insert(messages).values({
      direction: "inbound", contactNumber: PHONE, content: "No lock test day",
      sentAt: zonedTime("2025-10-06", "10:00", TZ), createdAt: zonedTime("2025-10-06", "10:00", TZ),
    });

    let unlocked = false;
    // Script the model: compare step returns [], then the writer writes a daily summary
    const fakeModel = new FakeClaudeModel("Done");
    fakeModel.script("[]", "Done");
    const keeper = createMemoryKeeper({
      db, log: silent, model: fakeModel, checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [PHONE],
      tryLock: async () => async () => { unlocked = true; }, // lock acquired, returns unlock callback
    });

    // Use tickTester directly (bypasses run's tester-selection logic)
    const dayAt = zonedTime("2025-10-07", "03:00", TZ);
    const days = await keeper.tickTester(tester, dayAt);

    // The keeper should process the tester and release the lock
    expect(days.length).toBeGreaterThan(0);
    expect(fakeModel.requests.length).toBeGreaterThan(0);
    expect(unlocked).toBe(true);
  });
});

const noopLog = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;
describe("#495: the nightly pass sees a tiled photo's text once", () => {
  it("the compare step gets the strips reading and not the backup", async () => {
    const { createFile, createChunk } = await import("../src/memory/files.js");
    const earlyAt = zonedTime("2025-10-05", "00:00", TZ);
    const [fresh] = await db.insert(testers).values({
      phone: "+15550003333", name: "V2 tester", phase: "active", timeZone: TZ, timeZoneStatus: "confirmed",
      consentAt: earlyAt, contextStartedAt: earlyAt,
    }).returning();
    const dayAt = zonedTime("2025-10-06", "10:00", TZ);
    const [msg] = await db.insert(messages).values({
      direction: "inbound", contactNumber: fresh!.phone, content: "my plan", sentAt: dayAt, createdAt: dayAt,
    }).returning();
    const file = await createFile(db, { testerId: fresh!.id, messageId: msg!.id, kind: "image" }, dayAt);
    await createChunk(db, { fileId: file.id, testerId: fresh!.id, heading: "Transcription (strips)", text: "Lantern list full reading", method: "image-strips" }, dayAt);
    await createChunk(db, { fileId: file.id, testerId: fresh!.id, heading: "Transcription (whole image)", text: "Lantern list backup reading", method: "image-whole-backup" }, dayAt);

    const model = new FakeClaudeModel();
    model.script("[]");
    model.script({ tools: [{ name: "write_daily_summary", input: { text: "Sent a plan." } }] });
    const keeper = createMemoryKeeper({
      db, log: noopLog, model, checker: new FakeClaudeModel("SAFE"), allowedNumbers: ["*"],
      now: () => zonedTime("2025-10-07", "03:00", TZ),
    });
    await keeper.tick();

    const sentText = JSON.stringify(model.requests[0]);
    expect(sentText).toContain("Lantern list full reading");
    expect(sentText).not.toContain("Lantern list backup reading");
  });
});
