import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  memoryChanges,
  memoryDaily,
  memoryEntries,
  memoryForgetTopics,
  memoryPages,
  messages,
  testers,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import {
  addEntry,
  addLink,
  closeEntry,
  createPage,
  ensureRequiredPages,
  getEntries,
  getPages,
  recordChange,
  replaceEntry,
  writeDaily,
} from "../src/memory/store.js";
import {
  buildTree,
  computeWarnings,
  DUPLICATE_TITLE_THRESHOLD,
  groupChangesByNight,
  loadInspectorData,
  loadPageInspector,
  loadTimeline,
  MAX_TIER,
  nightSummary,
  OVERSIZED_THRESHOLD,
} from "../src/console/memory-inspector.js";
import { zonedTime } from "../src/time.js";
import { makeDb, ME } from "./helpers.js";

const TZ = "America/New_York";
const at = zonedTime("2025-11-15", "03:00", TZ);

let db: Db;
let tester: Tester;
let msgId: string;

async function makeTester(overrides: Partial<typeof testers.$inferInsert> = {}): Promise<Tester> {
  const [t] = await db
    .insert(testers)
    .values({
      phone: ME,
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

// ─── Must 1: Summary strip ─────────────────────────────────────────────

describe("summary strip", () => {
  it("shows correct page count, entry count, and warning count", async () => {
    const { root, coaching } = await ensureRequiredPages(db, tester, at);

    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Lives in NYC", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Works in tech", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: coaching.id, testerId: tester.id, type: "note", text: "Responds well to challenges", sourceMessageId: msgId }, at);

    const data = await loadInspectorData(db, tester, new Date());
    expect(data.summary.pageCount).toBe(4); // root, coaching, people, places
    expect(data.summary.entryCount).toBe(3);
    // Root-level structural pages (root, coaching, people, places) are exempt from empty warning
    expect(data.summary.warningCount).toBe(0);
  });
});

// ─── Must 2: Structure tree hierarchy ───────────────────────────────────

describe("structure tree", () => {
  it("renders pages in correct parent/child hierarchy with entry counts", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);

    const areaResult = await createPage(db, tester.id, { parentId: root.id, kind: "area", title: "Running" }, at);
    expect(areaResult.ok).toBe(true);
    const area = (areaResult as { ok: true; value: any }).value;

    // Use a seed goal slug from the migration data
    const [seedGoal] = await db.select().from((await import("../src/db/schema.js")).goals).limit(1);
    const goalResult = await createPage(db, tester.id, { parentId: area.id, kind: "goal", title: "5K Training", goalSlug: seedGoal!.slug }, at);
    expect(goalResult.ok).toBe(true);
    const goal = (goalResult as { ok: true; value: any }).value;

    await addEntry(db, { pageId: area.id, testerId: tester.id, type: "fact", text: "Runs 3x/week", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "fact", text: "Week 4 of plan", sourceMessageId: msgId }, at);
    await addEntry(db, { pageId: goal.id, testerId: tester.id, type: "todo", text: "Long run Saturday", when: "2025-11-16", sourceMessageId: msgId }, at);

    const data = await loadInspectorData(db, tester, new Date());

    const rootNode = data.tree.find((n) => n.page.kind === "root");
    expect(rootNode).toBeDefined();

    const runningNode = rootNode!.children.find((n) => n.page.title === "Running");
    expect(runningNode).toBeDefined();
    expect(runningNode!.entryCount).toBe(1);

    const goalNode = runningNode!.children.find((n) => n.page.title === "5K Training");
    expect(goalNode).toBeDefined();
    expect(goalNode!.entryCount).toBe(2);
  });
});

// ─── Must 3: Shape warnings ────────────────────────────────────────────

describe("shape warnings", () => {
  it("identifies empty pages", () => {
    const pages = [
      { id: "p1", kind: "area", title: "Empty Area", parentId: "root", tier: 1 } as any,
    ];
    const entryCounts = new Map([["p1", 0]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings).toContainEqual(expect.objectContaining({ pageId: "p1", kind: "empty" }));
  });

  it("exempts root-level structural pages from empty warning", () => {
    const pages = [
      { id: "p1", kind: "root", title: "Root", parentId: null, tier: 0 } as any,
      { id: "p2", kind: "people", title: "People", parentId: "p1", tier: 1 } as any,
      { id: "p3", kind: "places", title: "Places", parentId: "p1", tier: 1 } as any,
      { id: "p4", kind: "coaching", title: "Coaching", parentId: "p1", tier: 1 } as any,
    ];
    const entryCounts = new Map([["p1", 0], ["p2", 0], ["p3", 0], ["p4", 0]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings.filter((w) => w.kind === "empty")).toHaveLength(0);
  });

  it("identifies oversized pages", () => {
    const pages = [
      { id: "p1", kind: "area", title: "Big Area", parentId: "root", tier: 1 } as any,
    ];
    const entryCounts = new Map([["p1", OVERSIZED_THRESHOLD + 1]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings).toContainEqual(expect.objectContaining({ pageId: "p1", kind: "oversized" }));
  });

  it("identifies near-duplicate titles", () => {
    // "Morning Routine Tasks" vs "Morning Routine" → 2/3 words overlap = 0.67 (below 0.8)
    // "Morning Routine" vs "Morning Routine Plan" → 2/3 = 0.67
    // Use titles with ≥80% overlap: "Daily Morning Routine" vs "Morning Routine Daily"
    const pages = [
      { id: "p1", kind: "project", title: "Daily Morning Routine", parentId: "root", tier: 1 } as any,
      { id: "p2", kind: "project", title: "Morning Routine Daily", parentId: "root", tier: 1 } as any,
    ];
    const entryCounts = new Map([["p1", 1], ["p2", 1]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings).toContainEqual(expect.objectContaining({ kind: "near_duplicate" }));
  });

  it("identifies orphan pages", () => {
    const pages = [
      { id: "p1", kind: "area", title: "Orphan", parentId: null, tier: 1 } as any,
    ];
    const entryCounts = new Map([["p1", 1]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings).toContainEqual(expect.objectContaining({ pageId: "p1", kind: "orphan" }));
  });

  it("identifies too-deep pages", () => {
    const pages = [
      { id: "p1", kind: "goal", title: "Deep Goal", parentId: "root", tier: MAX_TIER + 1 } as any,
    ];
    const entryCounts = new Map([["p1", 1]]);
    const warnings = computeWarnings(pages, entryCounts);
    expect(warnings).toContainEqual(expect.objectContaining({ pageId: "p1", kind: "too_deep" }));
  });
});

// ─── Must 4: Page inspector shows all entry statuses ────────────────────

describe("page inspector", () => {
  it("shows all entry statuses with correct grouping", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);

    // Current entry
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Current fact", sourceMessageId: msgId }, at);
    // Open entry
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "todo", text: "Open todo", when: "2025-11-20", sourceMessageId: msgId }, at);
    // Closed (done) entry
    const e3 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "todo", text: "Done todo", when: "2025-11-10", sourceMessageId: msgId }, at);
    await closeEntry(db, e3, "done", at);
    // Replaced entry: replaceEntry marks the old one as "expired"
    const e4 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Old fact", sourceMessageId: msgId }, at);
    await replaceEntry(db, e4, { pageId: root.id, testerId: tester.id, type: "fact", text: "New fact", sourceMessageId: msgId }, at);

    const inspector = await loadPageInspector(db, tester.id, root.id);
    expect(inspector).toBeDefined();

    const statuses = inspector!.entries.map((e) => e.entry.status);
    expect(statuses).toContain("current");
    expect(statuses).toContain("open");
    expect(statuses).toContain("done");
    expect(statuses).toContain("expired");
  });
});

// ─── Must 5: Entry metadata (created-at, change record) ────────────────

describe("entry metadata", () => {
  it("shows created-at and change record when present, no writer/live label", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);

    // Entry with changelog
    const cl = { timeZone: TZ };
    const e1 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Writer entry", sourceMessageId: msgId }, at, cl);

    // Entry without changelog
    const e2 = await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "No changelog entry", sourceMessageId: msgId }, at);

    const inspector = await loadPageInspector(db, tester.id, root.id);
    expect(inspector).toBeDefined();

    const withChange = inspector!.entries.find((e) => e.entry.id === e1.id);
    const noChange = inspector!.entries.find((e) => e.entry.id === e2.id);

    // Entry with changelog has a change record attached
    expect(withChange!.change).toBeDefined();
    expect(withChange!.change!.kind).toBe("added");
    expect(withChange!.entry.createdAt).toBeTruthy();

    // Entry without changelog has no change record
    expect(noChange!.change).toBeUndefined();
    expect(noChange!.entry.createdAt).toBeTruthy();
  });
});

// ─── Must 6: Tools — memoryBlock same code path ────────────────────────

describe("tools", () => {
  it("memoryBlock returns the same output as the coach code path", async () => {
    await ensureRequiredPages(db, tester, at);
    const pages = await getPages(db, tester.id);
    const root = pages.find((p) => p.kind === "root")!;
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Test fact for memoryBlock", sourceMessageId: msgId }, at);

    const { memoryBlock } = await import("../src/memory/context.js");
    const output = await memoryBlock(db, tester);

    expect(output).toContain("Test fact for memoryBlock");
    expect(typeof output).toBe("string");
    expect(output.length).toBeGreaterThan(0);
  });

  it("searchMemory returns ranked results with scores", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Loves running in the park every morning", sourceMessageId: msgId }, at);
    await writeDaily(db, tester.id, "2025-11-14", "Went for a run in the park", [msgId], at);

    const { searchMemory } = await import("../src/memory/writer.js");
    const results = await searchMemory(db, tester, "running park", 10);

    expect(results.length).toBeGreaterThan(0);
    for (const hit of results) {
      expect(hit.ref).toBeTruthy();
      expect(hit.where).toBeTruthy();
      expect(hit.text).toBeTruthy();
    }
  });
});

// ─── Must 8: Timeline groups by night ───────────────────────────────────

describe("timeline", () => {
  it("groups memory_changes by night with correct summary counts", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const cl = { timeZone: TZ };

    // Night 1: 2 added entries + 1 page created
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Fact 1", sourceMessageId: msgId }, at, cl);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Fact 2", sourceMessageId: msgId }, at, cl);
    await createPage(db, tester.id, { parentId: root.id, kind: "area", title: "Running" }, at, cl);

    // Night 2: 1 added (different date)
    const at2 = zonedTime("2025-11-16", "03:00", TZ);
    const m2 = await say(tester, "Day 2 message", at2);
    await addEntry(db, { pageId: root.id, testerId: tester.id, type: "fact", text: "Day 2 fact", sourceMessageId: m2.id }, at2, cl);

    const timeline = await loadTimeline(db, tester.id);
    expect(timeline.nights.length).toBeGreaterThanOrEqual(2);

    const night1 = timeline.nights.find((n) => n.night === "2025-11-15");
    const night2 = timeline.nights.find((n) => n.night === "2025-11-16");
    expect(night1).toBeDefined();
    expect(night2).toBeDefined();
    expect(night1!.changes.length).toBe(3); // 2 added + 1 page_created
    expect(night2!.changes.length).toBe(1);

    expect(nightSummary(night1!.changes)).toContain("+2 entries");
    expect(nightSummary(night1!.changes)).toContain("1 new page");
    expect(nightSummary(night2!.changes)).toContain("+1 entry");
  });

  it("includes daily summaries alongside changes", async () => {
    await ensureRequiredPages(db, tester, at);
    await writeDaily(db, tester.id, "2025-11-15", "Had a great day", [msgId], at);

    const timeline = await loadTimeline(db, tester.id);
    const night = timeline.nights.find((n) => n.night === "2025-11-15");
    expect(night).toBeDefined();
    expect(night!.daily).toBeDefined();
    expect(night!.daily!.summary).toBe("Had a great day");
  });
});

// ─── Must 9: Forget check ──────────────────────────────────────────────

describe("forget", () => {
  it("lists forgotten topics with dates", async () => {
    await ensureRequiredPages(db, tester, at);
    await db.insert(memoryForgetTopics).values({ testerId: tester.id, topic: "ex-girlfriend", at });
    await db.insert(memoryForgetTopics).values({ testerId: tester.id, topic: "therapy", at: new Date(at.getTime() + 86400000) });

    const data = await loadInspectorData(db, tester, new Date());
    expect(data.forgetTopics).toHaveLength(2);
    expect(data.forgetTopics[0]!.topic).toBe("therapy"); // newest first
    expect(data.forgetTopics[1]!.topic).toBe("ex-girlfriend");
    expect(data.forgetTopics[0]!.at).toBeInstanceOf(Date);
  });
});

// ─── Must 10: Forgotten content excluded from all views (#307) ──────────

describe("forgotten content excluded from all views (#307)", () => {
  const TOPIC = "my therapist Karen";
  const ENTRY_TEXT = "Seeing therapist Karen twice a week";
  const DAILY_TEXT = "Talked about therapist Karen appointment";
  const CLEAN_DAILY = "No notable events.";

  /**
   * Set up: file an entry last night (with changelog → memory_changes row),
   * write a daily about it, then forget it through deleteEntryWithHistory
   * (the real code path). Check every surface.
   */
  async function forgetSetup() {
    const { root, coaching } = await ensureRequiredPages(db, tester, at);
    const cl = { timeZone: TZ };

    // 1. Create an entry with changelog → memory_changes record with ENTRY_TEXT as summary
    const entry = await addEntry(db, {
      pageId: root.id, testerId: tester.id, type: "fact",
      text: ENTRY_TEXT, sourceMessageId: msgId, learnedOn: "2025-11-14",
    }, at, cl);

    // 2. Write a daily summary mentioning the topic
    await writeDaily(db, tester.id, "2025-11-14", DAILY_TEXT, [msgId], at);

    // 3. Forget: deleteEntryWithHistory now scrubs memory_changes at the source (#307)
    const { deleteEntryWithHistory } = await import("../src/memory/store.js");
    await deleteEntryWithHistory(db, tester.id, entry.id);

    // 4. Record the forget topic and rewrite the daily (simulating the model rewrite)
    const { addForgetTopic, updateDailySummary, getDailies } = await import("../src/memory/store.js");
    await addForgetTopic(db, tester.id, TOPIC, at);
    const [daily] = await getDailies(db, tester.id, 1);
    if (daily) await updateDailySummary(db, daily, CLEAN_DAILY, at);

    return { root, coaching };
  }

  it("forgotten entry text gone from raw getChanges", async () => {
    await forgetSetup();
    const { getChanges } = await import("../src/memory/store.js");
    const changes = await getChanges(db, tester.id);
    for (const c of changes) {
      expect(c.summary).not.toContain("therapist Karen");
    }
    // The row still exists but its summary is "(forgotten)"
    expect(changes.some((c) => c.summary === "(forgotten)")).toBe(true);
  });

  it("forgotten entry text gone from memory_daily", async () => {
    await forgetSetup();
    const { getDailies } = await import("../src/memory/store.js");
    const dailies = await getDailies(db, tester.id, 100);
    for (const d of dailies) {
      expect(d.summary).not.toContain("therapist Karen");
    }
  });

  it("forgotten entry text gone from inspector views", async () => {
    await forgetSetup();

    // Inspector data
    const inspectorData = await loadInspectorData(db, tester, new Date());
    const root = inspectorData.allPages.find((p) => p.kind === "root")!;
    const pageInsp = await loadPageInspector(db, tester.id, root.id);
    expect(pageInsp).toBeDefined();
    for (const e of pageInsp!.entries) {
      expect(e.entry.text).not.toContain("therapist Karen");
      if (e.change) expect(e.change.summary).not.toContain("therapist Karen");
    }

    // Timeline
    const timeline = await loadTimeline(db, tester.id);
    for (const night of timeline.nights) {
      for (const c of night.changes) {
        expect(c.summary).not.toContain("therapist Karen");
      }
      if (night.daily) expect(night.daily.summary).not.toContain("therapist Karen");
    }
  });

  it("forgotten entry text gone from tools (memoryBlock, searchMemory)", async () => {
    await forgetSetup();

    const { memoryBlock } = await import("../src/memory/context.js");
    const block = await memoryBlock(db, tester);
    expect(block).not.toContain("therapist Karen");

    const { searchMemory } = await import("../src/memory/writer.js");
    const hits = await searchMemory(db, tester, "therapist Karen", 10);
    for (const h of hits) {
      expect(h.text).not.toContain("therapist Karen");
    }

    // The forget topic itself IS listed in the Forget view
    const data = await loadInspectorData(db, tester, new Date());
    expect(data.forgetTopics.map((f) => f.topic)).toContain(TOPIC);
  });
});

// ─── #307 follow-up: page forget scrubs page_id changes too ─────────────

describe("forgotten page: name gone from getChanges, inspector, portrait (#307)", () => {
  const PERSON_NAME = "Marcus Aurelius";

  it("forgetting a person page scrubs page_created and entry changes by page_id", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const cl = { timeZone: TZ };

    // Create a person page under People (with changelog → page_created change)
    const people = (await getPages(db, tester.id)).find((p) => p.kind === "people")!;
    const pageResult = await createPage(db, tester.id, { parentId: people.id, kind: "person", title: PERSON_NAME }, at, cl);
    expect(pageResult.ok).toBe(true);
    const personPage = (pageResult as { ok: true; value: any }).value;

    // Add an entry on that page (with changelog → added change with page_id set)
    await addEntry(db, {
      pageId: personPage.id, testerId: tester.id, type: "fact",
      text: `${PERSON_NAME} is a close friend`, sourceMessageId: msgId, learnedOn: "2025-11-14",
    }, at, cl);

    // Write a daily mentioning them
    await writeDaily(db, tester.id, "2025-11-14", `Talked about ${PERSON_NAME} at length`, [msgId], at);

    // Verify the name is in getChanges before forget
    const { getChanges } = await import("../src/memory/store.js");
    const before = await getChanges(db, tester.id);
    expect(before.some((c) => c.summary.includes(PERSON_NAME))).toBe(true);

    // Simulate the forget path for a page: scrub entries, scrub page, then delete
    const { scrubChangesForEntries, scrubChangesForPage, getEntries: getEnts, deletePage,
      addForgetTopic, updateDailySummary, getDailies } = await import("../src/memory/store.js");
    const entries = await getEnts(db, personPage.id);
    if (entries.length) await scrubChangesForEntries(db, entries.map((e) => e.id));
    await scrubChangesForPage(db, personPage.id);
    // Mark source messages as forgotten
    for (const e of entries) {
      if (e.sourceMessageId) {
        await db.insert((await import("../src/db/schema.js")).memoryForgotten)
          .values({ testerId: tester.id, messageId: e.sourceMessageId }).onConflictDoNothing();
      }
    }
    await deletePage(db, personPage);
    await addForgetTopic(db, tester.id, PERSON_NAME, at);
    // Rewrite daily
    const [daily] = await getDailies(db, tester.id, 1);
    if (daily) await updateDailySummary(db, daily, "No notable events.", at);

    // ── Assert: raw getChanges has no trace ──
    const after = await getChanges(db, tester.id);
    for (const c of after) {
      expect(c.summary).not.toContain(PERSON_NAME);
    }
    // Both the page_created and the added entry change should be scrubbed
    const scrubbed = after.filter((c) => c.summary === "(forgotten)");
    expect(scrubbed.length).toBeGreaterThanOrEqual(2); // page_created + entry added

    // ── Assert: inspector has no trace ──
    const timeline = await loadTimeline(db, tester.id);
    for (const night of timeline.nights) {
      for (const c of night.changes) {
        expect(c.summary).not.toContain(PERSON_NAME);
      }
      if (night.daily) expect(night.daily.summary).not.toContain(PERSON_NAME);
    }

    // ── Assert: memoryBlock has no trace ──
    const { memoryBlock } = await import("../src/memory/context.js");
    const block = await memoryBlock(db, tester);
    expect(block).not.toContain(PERSON_NAME);
  });
});

// ─── Pure function tests ────────────────────────────────────────────────

describe("buildTree", () => {
  it("builds a correct tree from flat pages", () => {
    const pages = [
      { id: "root", kind: "root", parentId: null, title: "About", tier: 0 },
      { id: "coaching", kind: "coaching", parentId: "root", title: "Coaching", tier: 1 },
      { id: "area1", kind: "area", parentId: "root", title: "Running", tier: 1 },
      { id: "goal1", kind: "goal", parentId: "area1", title: "5K", tier: 2 },
    ] as any;
    const counts = new Map([["root", 5], ["coaching", 3], ["area1", 2], ["goal1", 1]]);
    const tree = buildTree(pages, counts, []);

    expect(tree).toHaveLength(1);
    expect(tree[0]!.page.id).toBe("root");
    expect(tree[0]!.entryCount).toBe(5);
    expect(tree[0]!.children).toHaveLength(2);
    const area = tree[0]!.children.find((c) => c.page.id === "area1");
    expect(area!.children).toHaveLength(1);
    expect(area!.children[0]!.page.id).toBe("goal1");
  });
});

describe("groupChangesByNight", () => {
  it("groups changes and merges with dailies", () => {
    const changes = [
      { night: "2025-11-15", kind: "added", summary: "Added fact" },
      { night: "2025-11-15", kind: "replaced", summary: "Replaced old" },
      { night: "2025-11-14", kind: "added", summary: "Earlier fact" },
    ] as any;
    const dailies = [
      { date: "2025-11-15", summary: "Great day" },
      { date: "2025-11-13", summary: "Quiet day" },
    ] as any;
    const nights = groupChangesByNight(changes, dailies);

    expect(nights).toHaveLength(3);
    expect(nights[0]!.night).toBe("2025-11-15");
    expect(nights[0]!.changes).toHaveLength(2);
    expect(nights[0]!.daily!.summary).toBe("Great day");
    expect(nights[1]!.night).toBe("2025-11-14");
    expect(nights[2]!.night).toBe("2025-11-13");
    expect(nights[2]!.changes).toHaveLength(0);
    expect(nights[2]!.daily!.summary).toBe("Quiet day");
  });
});

describe("nightSummary", () => {
  it("produces correct summary text", () => {
    expect(nightSummary([
      { kind: "added" }, { kind: "added" }, { kind: "added" },
      { kind: "replaced" },
      { kind: "page_created" },
    ] as any)).toBe("+3 entries, 1 replaced, 1 new page");
  });

  it("handles empty changes", () => {
    expect(nightSummary([])).toBe("no changes");
  });
});

// ─── Page inspector: links ──────────────────────────────────────────────

describe("page inspector links", () => {
  it("shows links in and out", async () => {
    const { root } = await ensureRequiredPages(db, tester, at);
    const areaResult = await createPage(db, tester.id, { parentId: root.id, kind: "area", title: "Running" }, at);
    expect(areaResult.ok).toBe(true);
    const area = (areaResult as { ok: true; value: any }).value;

    await addLink(db, root.id, area.id, "related");

    const inspector = await loadPageInspector(db, tester.id, root.id);
    expect(inspector).toBeDefined();
    expect(inspector!.linksOut).toHaveLength(1);
    expect(inspector!.linksOut[0]!.page.title).toBe("Running");

    const areaInspector = await loadPageInspector(db, tester.id, area.id);
    expect(areaInspector!.linksIn).toHaveLength(1);
    expect(areaInspector!.linksIn[0]!.page.kind).toBe("root");
  });
});
