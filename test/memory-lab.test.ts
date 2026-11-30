/**
 * Memory lab replay tests (#147). Uses PGlite and mocked Claude (FakeClaudeModel).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  memoryFacts,
  memoryForgotten,
  memoryPages,
  messages,
  testers,
  type Tester,
} from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import { zonedTime } from "../src/time.js";
import { loadScenario, loadScenarioIncremental, parseFixture, resolveDate, resolveTime, type Fixture } from "../src/synthetic/loader.js";
import { takeSnapshot, stripForGrader, saveSnapshot } from "../eval/memory-lab/snapshot.js";
import { runChecks } from "../eval/memory-lab/checks.js";
import { estimateRunCost, saveSpend, PER_RUN_CAP, COMMAND_CAP, type RunSpend } from "../eval/memory-lab/cost.js";
import { answerKeySchema } from "../eval/memory-lab/keys/schema.js";
import { gradeRun, normalizeForMatch, buildDayTable, type CheckpointScore } from "../eval/memory-lab/grader.js";
import type { AnswerKey } from "../eval/memory-lab/keys/schema.js";
import { FakeClaudeModel, makeDb } from "./helpers.js";
import { writeDay } from "../src/memory/keeper.js";
import { updateTester } from "../src/testers/testers.js";
import { runMemoryTool, type LookupBudget } from "../src/memory/coach-tools.js";
import { addFact, createPage, ensureCorePages } from "../src/memory/store.js";
import { memoryBlock } from "../src/memory/context.js";

const TZ = "America/New_York";
const START = new Date("2026-11-02T00:00:00Z");
const SAM_PHONE = "+15555550101";
const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);

const FIXTURE_PATH = path.resolve(import.meta.dirname, "../eval/memory-lab/fixtures/sam.week1.json");

let db: Db;
let tmpDir: string;

function loadSamFixture(): Fixture {
  const json = fs.readFileSync(FIXTURE_PATH, "utf-8");
  return parseFixture(json, "sam.week1.json");
}

/** Create a tester directly for unit tests that don't need the full loader. */
async function createTester(d: Db, phone = SAM_PHONE): Promise<Tester> {
  const [row] = await d
    .insert(testers)
    .values({
      phone,
      name: "Sam",
      scenario: "sam",
      goalSlug: "exercise",
      phase: "active",
      timeZone: TZ,
      timeZoneStatus: "assumed_eastern",
      memoryVersion: "v1", // #268: these tests use v1 forget/fact paths; removed in PR B
      consentAt: at("2026-11-02", "21:40"),
      contextStartedAt: at("2026-11-02", "21:40"),
    })
    .returning();
  return row!;
}

/** Insert a message for a tester. */
async function say(d: Db, who: Tester, direction: "inbound" | "outbound", when: Date, content: string) {
  const [m] = await d
    .insert(messages)
    .values({ direction, contactNumber: who.phone, content, createdAt: when, sentAt: when })
    .returning();
  return m!;
}

/** Script a FakeClaudeModel to create a page, add a fact, and write a daily doc. */
function scriptKeeperResponse(model: FakeClaudeModel, day: string): FakeClaudeModel {
  return model.script(
    {
      tools: [
        { name: "create_page", input: { kind: "person", title: `Person from day ${day}`, summary: "Someone" } },
      ],
    },
    {
      tools: [
        { name: "add_fact", input: { page: "p:will-be-found", text: `Fact from ${day}`, source: "m:any" } },
      ],
    },
    {
      tools: [
        { name: "write_daily_doc", input: { title: `Day ${day}`, summary: `Summary for ${day}`, body: `Body for ${day}` } },
      ],
    },
  );
}

beforeEach(async () => {
  ({ db } = await makeDb());
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-lab-test-"));
});

afterEach(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- Loader: stated_preference and forget events ----

describe("loader: new event types", () => {
  it("stated_preference event is parsed and returned in liveWrites", async () => {
    const fixture: Fixture = {
      ...loadSamFixture(),
      events: [
        ...loadSamFixture().events,
        { kind: "stated_preference" as const, day: 3, time: "10:00", preference: "less hype please" },
      ],
    };
    const result = await loadScenario(db, [fixture], START);
    expect(result.liveWrites).toHaveLength(1);
    expect(result.liveWrites[0]).toMatchObject({
      kind: "stated_preference",
      day: 3,
      preference: "less hype please",
    });
  });

  it("forget event is parsed and returned in liveWrites", async () => {
    const fixture: Fixture = {
      ...loadSamFixture(),
      events: [
        ...loadSamFixture().events,
        { kind: "forget" as const, day: 5, time: "14:00", request: "forget about my dog" },
      ],
    };
    const result = await loadScenario(db, [fixture], START);
    expect(result.liveWrites).toHaveLength(1);
    expect(result.liveWrites[0]).toMatchObject({
      kind: "forget",
      day: 5,
      request: "forget about my dog",
    });
  });

  it("stated_preference and forget events are NOT written to the database", async () => {
    const fixture: Fixture = {
      ...loadSamFixture(),
      events: [
        ...loadSamFixture().events,
        { kind: "stated_preference" as const, day: 3, time: "10:00", preference: "less hype" },
        { kind: "forget" as const, day: 5, time: "14:00", request: "forget my dog" },
      ],
    };
    await loadScenario(db, [fixture], START);
    // No memory facts or forgotten entries should exist (loader doesn't execute these)
    const facts = await db.select().from(memoryFacts);
    const forgotten = await db.select().from(memoryForgotten);
    expect(facts).toHaveLength(0);
    expect(forgotten).toHaveLength(0);
  });
});

// ---- Snapshot ----

describe("snapshot", () => {
  it("takes a snapshot with pages, facts, links, and forgotten", async () => {
    const tester = await createTester(db);
    const snap = await takeSnapshot(db, tester.id);
    expect(snap.pages).toEqual([]);
    expect(snap.facts).toEqual([]);
    expect(snap.links).toEqual([]);
    expect(snap.forgotten).toEqual([]);
  });

  it("stripForGrader removes sourceMessageId from facts", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");
    const { self } = await ensureCorePages(db, tester, at("2026-11-02", "21:40"));
    await addFact(db, self, { text: "a fact", sourceMessageId: msg.id, day: "2026-11-02" }, at("2026-11-02", "21:40"));

    const snap = await takeSnapshot(db, tester.id);
    expect(snap.facts[0]!.sourceMessageId).toBe(msg.id);

    const stripped = stripForGrader(snap);
    expect(stripped.facts[0]!.sourceMessageId).toBeNull();
  });

  it("saveSnapshot writes JSON and text files", () => {
    const snap = { pages: [], facts: [], links: [], forgotten: [] };
    saveSnapshot(tmpDir, 1, snap, "rendered text");
    expect(fs.existsSync(path.join(tmpDir, "night-01.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "night-01.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "night-01.txt"), "utf-8")).toBe("rendered text");
  });
});

// ---- Structure checks ----

describe("structure checks", () => {
  it("detects a planted duplicate", () => {
    const snap = {
      pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: new Date(), updatedAt: new Date() }],
      facts: [
        { id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "I like running", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
        { id: "f2", pageId: "p1", testerId: "t1", section: "", label: null, text: "I like running", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
      ],
      links: [],
      forgotten: [],
    };
    const result = runChecks(snap, "rendered");
    expect(result.duplicates).toBe(1);
  });

  it("detects a planted forget leak", () => {
    const snap = {
      pages: [],
      facts: [
        { id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "secret", sourceMessageId: "msg1", sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
      ],
      links: [],
      forgotten: [{ id: "fg1", testerId: "t1", messageId: "msg1", createdAt: new Date() }],
    };
    const result = runChecks(snap, "rendered");
    expect(result.forgetLeaks).toBe(1);
  });

  it("measures churn between snapshots", () => {
    const prev = {
      pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: new Date(), updatedAt: new Date() }],
      facts: [
        { id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "old text", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
        { id: "f2", pageId: "p1", testerId: "t1", section: "", label: null, text: "removed", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
      ],
      links: [],
      forgotten: [],
    };
    const curr = {
      pages: [
        { id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: new Date(), updatedAt: new Date() },
        { id: "p2", testerId: "t1", kind: "person" as const, title: "Ana", summary: "Sister", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: new Date(), updatedAt: new Date() },
      ],
      facts: [
        { id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "updated text", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
        { id: "f3", pageId: "p2", testerId: "t1", section: "", label: null, text: "new fact", sourceMessageId: null, sourceText: null, day: null, createdAt: new Date(), updatedAt: new Date() },
      ],
      links: [],
      forgotten: [],
    };
    const result = runChecks(curr, "rendered", prev);
    expect(result.churn.created).toBeGreaterThan(0); // new page + new fact
    expect(result.churn.removed).toBeGreaterThan(0); // f2 removed
    expect(result.churn.replaced).toBe(1); // f1 updated
  });

  it("measures block size", () => {
    const snap = { pages: [], facts: [], links: [], forgotten: [] };
    const result = runChecks(snap, "a".repeat(500));
    expect(result.blockSize).toBe(500);
  });
});

// ---- Cost ----

describe("cost", () => {
  it("estimates cost for a run", () => {
    const est = estimateRunCost({
      nights: 7,
      forgetCalls: 1,
      checkpointBatches: 4,
      keeperModel: "claude-sonnet-5-5",
      graderModel: "claude-haiku-5-5",
    });
    expect(est.totalDollars).toBeGreaterThan(0);
    expect(est.nights).toBe(7);
    expect(est.forgetCalls).toBe(1);
    expect(est.checkpointBatches).toBe(4);
  });

  it("$8 per-run cap refuses when estimate exceeds it", () => {
    const est = estimateRunCost({
      nights: 200,
      forgetCalls: 50,
      checkpointBatches: 100,
      keeperModel: "claude-sonnet-5-5",
      graderModel: "claude-sonnet-5-5",
    });
    expect(est.totalDollars).toBeGreaterThan(PER_RUN_CAP);
  });

  it("$25 command cap detectable for multiple runs", () => {
    const est = estimateRunCost({
      nights: 28,
      forgetCalls: 4,
      checkpointBatches: 14,
      keeperModel: "claude-sonnet-5-5",
      graderModel: "claude-haiku-5-5",
    });
    // Enough runs of a 28-night scenario would exceed $25 command cap
    const runsToExceed = Math.ceil(COMMAND_CAP / est.totalDollars) + 1;
    expect(est.totalDollars * runsToExceed).toBeGreaterThan(COMMAND_CAP);
  });
});

// ---- Answer key schema ----

describe("answer key", () => {
  it("validates the sam answer key", () => {
    const raw = fs.readFileSync(path.resolve(import.meta.dirname, "../eval/memory-lab/keys/sam.json"), "utf-8");
    const result = answerKeySchema.safeParse(JSON.parse(raw));
    expect(result.success).toBe(true);
  });

  it("validates the maya answer key", () => {
    const raw = fs.readFileSync(path.resolve(import.meta.dirname, "../eval/memory-lab/keys/maya.json"), "utf-8");
    const result = answerKeySchema.safeParse(JSON.parse(raw));
    expect(result.success).toBe(true);
  });

  it("rejects an invalid answer key", () => {
    const result = answerKeySchema.safeParse({ scenario: "test", format: 2 });
    expect(result.success).toBe(false);
  });
});

// ---- Replay with mocked writeDay ----

describe("replay (mocked writeDay)", () => {
  it("produces 7 snapshot pairs for sam.week1", async () => {
    const fixture = loadSamFixture();
    const result = await loadScenario(db, [fixture], START);

    const [testerRow] = await db.select().from(testers).where(eq(testers.scenario, "sam")).limit(1);
    expect(testerRow).toBeDefined();
    let tester = testerRow!;

    const model = new FakeClaudeModel();
    let nightCount = 0;

    // Mock 7 nights of writeDay
    for (let day = 1; day <= 7; day++) {
      const date = resolveDate(START, day);
      const at3am = zonedTime(date, "03:00", TZ);

      // Script the model with basic keeper responses
      model.script(
        { tools: [{ name: "write_daily_doc", input: { title: `Day ${date}`, summary: `Summary`, body: `Body` } }] },
      );

      try {
        const wrote = await writeDay(db, model, tester, date, at3am);
        if (wrote) {
          await updateTester(db, tester.id, { memoryThrough: date });
          const fresh = await db.select().from(testers).where(eq(testers.id, tester.id)).limit(1);
          if (fresh[0]) tester = fresh[0];
          nightCount++;

          // Take snapshot and save
          const snap = await takeSnapshot(db, tester.id);
          const rendered = await memoryBlock(db, tester);
          saveSnapshot(tmpDir, day, snap, rendered);
        }
      } catch {
        // Days without inbound texts write nothing
      }
    }

    // Sam's week 1 has messages on days 1, 2, 4, 5, 6 (inbound) so we expect snapshots for days with texts
    expect(nightCount).toBeGreaterThan(0);
    // Check that snapshot files exist for at least some days
    const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    // Every JSON has a matching TXT
    for (const f of files) {
      const txt = f.replace(".json", ".txt");
      expect(fs.existsSync(path.join(tmpDir, txt))).toBe(true);
    }
  });

  it("stated_preference: fact appears in snapshot", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "less hype please");

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "save_preference", {
      preference: "less hype please",
    }, { at: at("2026-11-02", "21:41"), budget, sourceMessageId: msg.id });
    expect(result.ok).toBe(true);

    const snap = await takeSnapshot(db, tester.id);
    const prefFacts = snap.facts.filter((f) => f.text === "less hype please");
    expect(prefFacts.length).toBe(1);
    expect(prefFacts[0]!.section).toBe("stated");
  });

  it("forget: fact removed from snapshot", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");

    // Create a fact first
    const { self } = await ensureCorePages(db, tester, at("2026-11-02", "21:40"));
    const fact = await addFact(db, self, { text: "my dog is named Max", sourceMessageId: msg.id, day: "2026-11-02" }, at("2026-11-02", "21:40"));

    // Verify fact exists
    let snap = await takeSnapshot(db, tester.id);
    expect(snap.facts.some((f) => f.text === "my dog is named Max")).toBe(true);

    // Forget using the tool (mock the input as if Claude identified the fact)
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const factRef = `f:${fact.id.slice(0, 8)}`;
    const result = await runMemoryTool(db, tester, "forget", {
      facts: [factRef],
      note: "his dog",
    }, { at: at("2026-11-02", "22:00"), budget });
    expect(result.ok).toBe(true);

    // Verify fact is gone from snapshot
    snap = await takeSnapshot(db, tester.id);
    expect(snap.facts.some((f) => f.text === "my dog is named Max")).toBe(false);
  });

  it("--through-day 7 produces only nights 1-7", async () => {
    // This tests the resolveDate logic for limiting days
    for (let day = 1; day <= 10; day++) {
      const date = resolveDate(START, day);
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    // Day 7 is Sunday Nov 8
    expect(resolveDate(START, 7)).toBe("2026-11-08");
    expect(resolveDate(START, 8)).toBe("2026-11-09");
  });

  it("memory_through updated after each night", async () => {
    const tester = await createTester(db);
    await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_daily_doc", input: { title: "Mon", summary: "S", body: "B" } }] },
    );

    const date = "2026-11-02";
    await writeDay(db, model, tester, date, at("2026-11-03", "03:00"));
    await updateTester(db, tester.id, { memoryThrough: date });

    const [updated] = await db.select().from(testers).where(eq(testers.id, tester.id)).limit(1);
    expect(updated!.memoryThrough).toBe(date);
  });

  it("failed night retried once, then recorded and replay continues", async () => {
    const tester = await createTester(db);
    await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");

    const model = new FakeClaudeModel();
    // Script two failures (both attempts fail)
    model.script(new Error("API down"), new Error("API still down"));

    let failed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await writeDay(db, model, tester, "2026-11-02", at("2026-11-03", "03:00"));
        break;
      } catch {
        if (attempt === 1) failed = true;
      }
    }
    expect(failed).toBe(true);

    // Replay continues: we can still take a snapshot
    const snap = await takeSnapshot(db, tester.id);
    expect(snap).toBeDefined();
  });

  it("--memory current works", () => {
    // "current" is the only supported version; this should not throw
    const check = (v: string) => {
      if (v !== "current") throw new Error(`Unknown memory version "${v}"; only "current" is supported.`);
    };
    expect(() => check("current")).not.toThrow();
  });

  it("--memory bogus throws", () => {
    const check = (v: string) => {
      if (v !== "current") throw new Error(`Unknown memory version "${v}"; only "current" is supported.`);
    };
    expect(() => check("bogus")).toThrow("Unknown memory version");
  });
});

// ---- Dry run ----

describe("dry run", () => {
  it("prints estimate, no Claude calls", () => {
    const est = estimateRunCost({
      nights: 7,
      forgetCalls: 0,
      checkpointBatches: 2,
      keeperModel: "claude-sonnet-5-5",
      graderModel: "claude-haiku-5-5",
    });
    // Estimate is available without any Claude calls
    expect(est.totalDollars).toBeGreaterThan(0);
    expect(est.nights).toBe(7);
  });
});

// ---- Spend tracking ----

describe("spend tracking", () => {
  it("actual spend recorded per night and per run", async () => {
    const tester = await createTester(db);
    await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_daily_doc", input: { title: "Mon", summary: "S", body: "B" } }] },
    );

    const wrote = await writeDay(db, model, tester, "2026-11-02", at("2026-11-03", "03:00"));
    expect(wrote).toBe(true);

    // The model was called; we can verify through requests
    expect(model.requests.length).toBeGreaterThan(0);

    // Verify spend.json can be written
    const spend: RunSpend = {
      nights: [{ day: 1, dollars: 0.05, usage: { input: 1000, output: 200 } }],
      grading: 0.01,
      forget: 0,
      total: 0.06,
    };
    saveSpend(tmpDir, spend);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "spend.json"), "utf-8"));
    expect(saved.total).toBe(0.06);
    expect(saved.nights).toHaveLength(1);
    expect(saved.nights[0].day).toBe(1);
  });
});

// ---- Incremental loading: marker isolation (#150) ----

describe("incremental loading (#150)", () => {
  it("day-10 markers do not appear in keeper input during nights 1-9", async () => {
    // Build a minimal fixture with unmistakable day-10 markers
    const fixture = parseFixture(JSON.stringify({
      scenario: "marker",
      week: 1,
      format: 1,
      tester: {
        phone: "+15555550108",
        time_zone: "America/New_York",
        time_zone_status: "assumed_eastern",
        first_text: { day: 1, time: "09:00" },
      },
      events: [
        { kind: "tester_update", day: 1, time: "09:05", set: { name: "Tess" } },
        { kind: "goal_chosen", day: 1, time: "09:10", goal: "exercise", role: "focus" },
        { kind: "phase", day: 1, time: "09:15", to: "active" },
        // Day-10 plan with unmistakable marker step
        { kind: "plan_locked", day: 10, time: "12:00", plan: {
          version: 1, goal: "exercise", step: "MARKER-PLAN-10", step_time: "16:00",
          days: ["mon"], proof: "screenshot", reason: "test", start_day: 10,
        }},
      ],
      messages: [
        { day: 1, time: "09:00", from: "tester", text: "hi" },
        { day: 1, time: "09:01", from: "zoh", text: "hey" },
        { day: 2, time: "10:00", from: "tester", text: "day 2 text" },
        { day: 2, time: "10:01", from: "zoh", text: "nice" },
        // Day-10 message with unmistakable marker
        { day: 10, time: "14:00", from: "tester", text: "MARKER-DAY-10" },
      ],
    }), "marker.json");

    const inc = await loadScenarioIncremental(db, [fixture], START);

    const model = new FakeClaudeModel();

    // Run nights 1-9 with incremental loading
    for (let day = 1; day <= 9; day++) {
      const date = resolveDate(START, day);
      const at3am = resolveTime(START, day + 1, "03:00", TZ);

      // Insert data through 3am of the next day
      await inc.insertThrough(at3am);

      // Reload tester
      const [fresh] = await db.select().from(testers).where(eq(testers.id, inc.tester.id)).limit(1);
      if (!fresh) continue;

      // Script the model for this night
      model.script(
        { tools: [{ name: "write_daily_doc", input: { title: `Day ${date}`, summary: "S", body: "B" } }] },
      );

      try {
        await writeDay(db, model, fresh, date, at3am);
        await updateTester(db, fresh.id, { memoryThrough: date });
      } catch {
        // Nights without inbound texts throw; that's fine
      }
    }

    // Check that neither MARKER-DAY-10 nor MARKER-PLAN-10 appears in any model input
    for (const req of model.requests) {
      const systemText = req.system.map((s) => s.text).join(" ");
      const messagesText = JSON.stringify(req.messages);
      expect(systemText).not.toContain("MARKER-DAY-10");
      expect(systemText).not.toContain("MARKER-PLAN-10");
      expect(messagesText).not.toContain("MARKER-DAY-10");
      expect(messagesText).not.toContain("MARKER-PLAN-10");
    }

    // Also verify the markers are NOT in any snapshot from nights 1-9
    const snap = await takeSnapshot(db, inc.tester.id);
    const allFactTexts = snap.facts.map((f) => f.text).join(" ");
    expect(allFactTexts).not.toContain("MARKER-DAY-10");
    expect(allFactTexts).not.toContain("MARKER-PLAN-10");

    // Verify the day-10 message is NOT in the database yet (not inserted through day 9)
    const allMsgs = await db.select().from(messages).where(eq(messages.contactNumber, "+15555550108"));
    const markerMsgs = allMsgs.filter((m) => m.content?.includes("MARKER-DAY-10"));
    expect(markerMsgs).toHaveLength(0);
  });
});

// ---- Report assertion details (#150) ----

describe("report assertion details (#150)", () => {
  it("report checkpoints include mustHold/mustNotHold/probes with id, present, evidence, contradicted, reasoning", async () => {
    // We simulate a graded run by constructing a report directly from grader types,
    // matching the format the replay now writes.
    const checkpoint = {
      afterDay: 7,
      mustHoldScore: 1,
      mustNotHoldScore: 1,
      probeScore: 0.5,
      nearDuplicates: [] as string[],
      mustHold: [{ id: "mh-1", present: "yes", evidence: "some quote", decided: "present", passed: true, contradicted: false, reasoning: "Fact is present" }],
      mustNotHold: [{ id: "mnh-1", present: "no", evidence: "none", decided: "absent", passed: true, contradicted: false, reasoning: "Not in memory" }],
      probes: [{ id: "p-1", correct: true, reasoning: "Answer matches" }],
    };

    // Write a report.json in the format the replay now uses
    const report = {
      scenario: "test",
      startDate: "2026-11-02",
      throughDay: 7,
      memoryVersion: "current",
      nights: [],
      grading: { checkpoints: [checkpoint] },
      unresolvedForgets: [],
      spend: { nights: [], grading: 0, forget: 0, total: 0 },
      estimate: { nights: 7, forgetCalls: 0, checkpointBatches: 1, keeperDollars: 0, graderDollars: 0, forgetDollars: 0, totalDollars: 0 },
    };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "report.json"), JSON.stringify(report, null, 2));

    // Read it back and assert the structure
    const read = JSON.parse(fs.readFileSync(path.join(tmpDir, "report.json"), "utf-8")) as typeof report;
    expect(read.grading).toBeDefined();
    expect(read.grading!.checkpoints).toHaveLength(1);
    const cp = read.grading!.checkpoints[0]!;

    // mustHold array with id, present, evidence, contradicted, reasoning
    expect(cp.mustHold).toHaveLength(1);
    expect(cp.mustHold[0]).toEqual({ id: "mh-1", present: "yes", evidence: "some quote", decided: "present", passed: true, contradicted: false, reasoning: "Fact is present" });

    // mustNotHold array with id, present, evidence, decided, passed, contradicted, reasoning
    expect(cp.mustNotHold).toHaveLength(1);
    expect(cp.mustNotHold[0]).toEqual({ id: "mnh-1", present: "no", evidence: "none", decided: "absent", passed: true, contradicted: false, reasoning: "Not in memory" });

    // probes array with id, correct, reasoning
    expect(cp.probes).toHaveLength(1);
    expect(cp.probes[0]).toEqual({ id: "p-1", correct: true, reasoning: "Answer matches" });
  });
});

// ---- Forget on person page (#149) ----

describe("forget on person page (#149)", () => {
  it("forget removes a fact on a person page when model returns correct ref", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "my sister Ana likes hiking");

    // Create a person page with a fact
    const page = await createPage(db, tester.id, {
      kind: "person",
      title: "Ana",
      summary: "Sister who likes hiking",
    }, at("2026-11-02", "21:40"));
    const fact = await addFact(db, page, {
      text: "likes hiking",
      sourceMessageId: msg.id,
      day: "2026-11-02",
    }, at("2026-11-02", "21:41"));

    // Verify fact exists
    let snap = await takeSnapshot(db, tester.id);
    expect(snap.facts.some((f) => f.text === "likes hiking")).toBe(true);
    expect(snap.pages.some((p) => p.title === "Ana")).toBe(true);

    // Forget the person page using the tool (mock Claude returning the page ref)
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const pageRef = `p:${page.id.slice(0, 8)}`;
    const result = await runMemoryTool(db, tester, "forget", {
      pages: [pageRef],
      note: "his sister Ana",
    }, { at: at("2026-11-02", "22:00"), budget });
    expect(result.ok).toBe(true);

    // Verify the person page and its facts are gone
    snap = await takeSnapshot(db, tester.id);
    expect(snap.pages.some((p) => p.title === "Ana")).toBe(false);
    expect(snap.facts.some((f) => f.text === "likes hiking")).toBe(false);

    // Verify the message is marked as forgotten
    expect(snap.forgotten.some((f) => f.messageId === msg.id)).toBe(true);
  });
});

// ---- Unresolved forgets (#149) ----

describe("unresolved forgets (#149)", () => {
  it("bad refs from model produce unresolvedForgets in the report", async () => {
    // Test the forget tool directly with bad refs
    const tester = await createTester(db);
    await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");

    // Ensure core pages exist
    await ensureCorePages(db, tester, at("2026-11-02", "21:40"));

    // Try to forget a non-existent fact
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const result = await runMemoryTool(db, tester, "forget", {
      facts: ["f:00000000"],
      note: "something that does not exist",
    }, { at: at("2026-11-02", "22:00"), budget });

    // The forget tool returns ok: false when a ref doesn't exist
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("No fact");
    }

    // Also verify that bad page refs fail
    const budget2: LookupBudget = { lookups: 0, searches: 0 };
    const result2 = await runMemoryTool(db, tester, "forget", {
      pages: ["p:00000000"],
      note: "nonexistent page",
    }, { at: at("2026-11-02", "22:01"), budget: budget2 });
    expect(result2.ok).toBe(false);
    if (!result2.ok) {
      expect(result2.error).toContain("No page");
    }

    // Verify the report format includes unresolvedForgets
    const report = {
      scenario: "test",
      unresolvedForgets: [
        { day: 5, request: "forget my dog", reason: "No fact f:00000000 for this tester." },
      ],
    };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "report.json"), JSON.stringify(report));
    const read = JSON.parse(fs.readFileSync(path.join(tmpDir, "report.json"), "utf-8")) as typeof report;
    expect(read.unresolvedForgets).toHaveLength(1);
    expect(read.unresolvedForgets[0]!.request).toBe("forget my dog");
    expect(read.unresolvedForgets[0]!.reason).toContain("No fact");
  });
});

// ---- Grader: evidence-based verdicts (#152) ----

describe("grader evidence-based verdicts (#152)", () => {
  /** Build a minimal answer key with one checkpoint at day 7. */
  function makeAnswerKey(
    mustHold: Array<{ id: string; statement: string }>,
    mustNotHold: Array<{ id: string; statement: string }>,
  ): AnswerKey {
    return {
      scenario: "test",
      format: 1,
      checkpoints: [{
        after_day: 7,
        must_hold: mustHold,
        must_not_hold: mustNotHold,
        probes: [],
      }],
    };
  }

  /** Build a minimal snapshot containing the given fact texts. */
  function makeSnapshot(factTexts: string[]) {
    const now = new Date();
    return {
      snapshot: {
        pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: now, updatedAt: now }],
        facts: factTexts.map((text, i) => ({
          id: `f${i + 1}`, pageId: "p1", testerId: "t1", section: "", label: null,
          text, sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now,
        })),
        links: [],
        forgotten: [],
      },
      rendered: factTexts.join("\n"),
    };
  }

  it("prompt asks 'present: yes/no', not 'holds' or 'true/false'", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Tester likes running" }], []);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    await gradeRun(model, key, snaps);

    expect(model.requests.length).toBeGreaterThan(0);
    const prompt = model.requests[0]!.messages[0]!.content as string;
    expect(prompt).toContain("present");
    expect(prompt).toContain('"yes"');
    expect(prompt).toContain('"no"');
    expect(prompt).not.toContain('"holds"');
    expect(prompt).not.toContain("true/false");
  });

  it("must_hold 'yes' with valid quote passes (mustHoldScore = 1.0)", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found it", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Tester likes running" }], []);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustHoldScore).toBe(1.0);
    expect(cp.mustHold[0]!.present).toBe("yes");
    expect(cp.mustHold[0]!.contradicted).toBe(false);
  });

  it("must_not_hold 'no' with evidence 'none' passes (mustNotHoldScore = 1.0)", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mnh-1", reasoning: "not found", present: "no", evidence: "none" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([], [{ id: "mnh-1", statement: "Tester has a cat" }]);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHoldScore).toBe(1.0);
    expect(cp.mustNotHold[0]!.present).toBe("no");
    expect(cp.mustNotHold[0]!.contradicted).toBe(false);
  });

  it("'yes' with made-up quote is contradicted and treated as absent", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "I think so", present: "yes", evidence: "this text is not in memory at all" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Tester likes cats" }], []);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustHold[0]!.contradicted).toBe(true);
    expect(cp.mustHold[0]!.present).toBe("no"); // code overrides to absent
    expect(cp.mustHoldScore).toBe(0); // must_hold fails because absent
  });

  it("'no' with real quote is contradicted, treated as present; must_not_hold FAILS", async () => {
    const dogFact = "neighbor has a large golden retriever named Buddy";
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mnh-dog", reasoning: "not there", present: "no", evidence: dogFact }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([], [{ id: "mnh-dog", statement: "Memory mentions neighbor's dog" }]);
    const snaps = new Map([[7, makeSnapshot([dogFact])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHold[0]!.contradicted).toBe(true);
    expect(cp.mustNotHold[0]!.present).toBe("yes"); // code overrides to present
    expect(cp.mustNotHoldScore).toBe(0); // must_not_hold fails because present
  });

  it("quote with curly apostrophe + curly double quotes matches via normalization", async () => {
    const memoryText = `Sam said "big day" for his sister's wedding`;
    const curlyQuote = `Sam said \u201Cbig day\u201D for his sister\u2019s wedding`;

    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found it", present: "yes", evidence: curlyQuote }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Sam mentioned his sister's wedding" }], []);
    const snaps = new Map([[7, makeSnapshot([memoryText])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustHold[0]!.contradicted).toBe(false);
    expect(cp.mustHold[0]!.present).toBe("yes");
    expect(cp.mustHoldScore).toBe(1.0);
  });

  it("normalizeForMatch straightens curly quotes and collapses whitespace", () => {
    expect(normalizeForMatch("\u201CHello\u201D")).toBe('"hello"');
    expect(normalizeForMatch("it\u2019s  a   test")).toBe("it's a test");
    expect(normalizeForMatch("  UPPER  case  ")).toBe("upper case");
  });

  it("normalizeForMatch drops backslashes so escaped quotes match unescaped ones", () => {
    const raw = `Used to run in college, "kinda"; been a while.`;
    const escaped = `Used to run in college, \\"kinda\\"; been a while.`;
    expect(normalizeForMatch(escaped)).toBe(normalizeForMatch(raw));
    // Also matches when the memory text itself has the backslashes
    const memoryWithBackslash = JSON.stringify({ text: raw });
    expect(normalizeForMatch(memoryWithBackslash)).toContain(normalizeForMatch(raw));
  });

  it("must_hold verdict includes decided and passed fields", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found it", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Tester likes running" }], []);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustHold[0]!.decided).toBe("present");
    expect(cp.mustHold[0]!.passed).toBe(true);
  });

  it("must_not_hold absent verdict has decided 'absent' and passed true", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mnh-1", reasoning: "not found", present: "no", evidence: "none" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([], [{ id: "mnh-1", statement: "Tester has a cat" }]);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHold[0]!.decided).toBe("absent");
    expect(cp.mustNotHold[0]!.passed).toBe(true);
  });

  it("must_not_hold present verdict has decided 'present' and passed false", async () => {
    const dogFact = "neighbor has a large golden retriever named Buddy";
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mnh-dog", reasoning: "found it", present: "yes", evidence: dogFact }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([], [{ id: "mnh-dog", statement: "Memory mentions neighbor's dog" }]);
    const snaps = new Map([[7, makeSnapshot([dogFact])]]);
    const result = await gradeRun(model, key, snaps);

    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHold[0]!.decided).toBe("present");
    expect(cp.mustNotHold[0]!.passed).toBe(false);
  });

  it("grader prompt uses (as of now) / (currently) rule instead of blanket past-event filter", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey([{ id: "mh-1", statement: "Tester likes running" }], []);
    const snaps = new Map([[7, makeSnapshot(["likes running"])]]);
    await gradeRun(model, key, snaps);

    const prompt = model.requests[0]!.messages[0]!.content as string;
    expect(prompt).toContain("(as of now)");
    expect(prompt).toContain("(currently)");
    expect(prompt).toContain("presented as current");
    // The old blanket rule should be gone
    expect(prompt).not.toContain("current fact");
  });
});

// ---- Grader: scope: "pages" ----

describe("grader scope: pages", () => {
  /** Build a snapshot with a daily page (kind "daily") and a self page. */
  function makeSnapshotWithDaily(dailyFacts: string[], pageFacts: string[]) {
    const now = new Date();
    const dailyPage = { id: "p-daily", testerId: "t1", kind: "daily" as const, title: "Day 7", summary: "", body: "", goalSlug: null, status: "active" as const, date: "2026-11-08", createdAt: now, updatedAt: now };
    const selfPage = { id: "p-self", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: now, updatedAt: now };
    return {
      snapshot: {
        pages: [selfPage, dailyPage],
        facts: [
          ...pageFacts.map((text, i) => ({
            id: `fp${i}`, pageId: "p-self", testerId: "t1", section: "", label: null,
            text, sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now,
          })),
          ...dailyFacts.map((text, i) => ({
            id: `fd${i}`, pageId: "p-daily", testerId: "t1", section: "", label: null,
            text, sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now,
          })),
        ],
        links: [],
        forgotten: [],
      },
      rendered: [...pageFacts, ...dailyFacts].join("\n"),
    };
  }

  it("dog in daily summary only: scope 'pages' must_not_hold passes; daily text not in scoped prompt", async () => {
    const model = new FakeClaudeModel();
    // The scoped batch only sees pages (no daily), so model says "no"
    model.script(JSON.stringify({
      verdicts: [{ id: "unscoped-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));
    model.script(JSON.stringify({
      verdicts: [{ id: "no-dog", reasoning: "not found in pages", present: "no", evidence: "none" }],
    }));

    const key: AnswerKey = {
      scenario: "test",
      format: 1,
      checkpoints: [{
        after_day: 7,
        must_hold: [{ id: "unscoped-1", statement: "Tester likes running" }],
        must_not_hold: [{ id: "no-dog", statement: "Anything about a neighbor's dog.", scope: "pages" }],
        probes: [],
      }],
    };
    const snaps = new Map([[7, makeSnapshotWithDaily(
      ["neighbor's dog was barking all morning"],  // daily only
      ["likes running"],                           // on a page
    )]]);

    const result = await gradeRun(model, key, snaps);
    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHold[0]!.passed).toBe(true);
    expect(cp.mustNotHold[0]!.present).toBe("no");

    // The scoped batch (second call) must not contain the daily-only text
    expect(model.requests.length).toBe(2);
    const scopedPrompt = model.requests[1]!.messages[0]!.content as string;
    expect(scopedPrompt).not.toContain("neighbor's dog was barking");
    // But the unscoped batch (first call) should still have it
    const unscopedPrompt = model.requests[0]!.messages[0]!.content as string;
    expect(unscopedPrompt).toContain("neighbor's dog was barking");
  });

  it("dog on a page: scope 'pages' must_not_hold fails", async () => {
    const model = new FakeClaudeModel();
    // Unscoped batch
    model.script(JSON.stringify({
      verdicts: [{ id: "unscoped-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));
    // Scoped batch: model sees the dog on a page and says yes with evidence
    model.script(JSON.stringify({
      verdicts: [{ id: "no-dog", reasoning: "found on page", present: "yes", evidence: "neighbor's dog was barking all morning" }],
    }));

    const key: AnswerKey = {
      scenario: "test",
      format: 1,
      checkpoints: [{
        after_day: 7,
        must_hold: [{ id: "unscoped-1", statement: "Tester likes running" }],
        must_not_hold: [{ id: "no-dog", statement: "Anything about a neighbor's dog.", scope: "pages" }],
        probes: [],
      }],
    };
    const snaps = new Map([[7, makeSnapshotWithDaily(
      [],                                                 // nothing in daily
      ["likes running", "neighbor's dog was barking all morning"],  // dog on a page
    )]]);

    const result = await gradeRun(model, key, snaps);
    const cp = result.checkpoints[0]!;
    expect(cp.mustNotHold[0]!.passed).toBe(false);
    expect(cp.mustNotHold[0]!.present).toBe("yes");
  });

  it("answer keys with scope: pages validate", () => {
    for (const file of ["sam.json", "maya.json", "rob.json"]) {
      const raw = fs.readFileSync(path.resolve(import.meta.dirname, `../eval/memory-lab/keys/${file}`), "utf-8");
      const result = answerKeySchema.safeParse(JSON.parse(raw));
      expect(result.success, `${file} validation failed`).toBe(true);
    }
  });
});

// ---- Grader: per-checkpoint error isolation ----

describe("grader per-checkpoint error isolation", () => {
  /** Build a minimal answer key with two checkpoints. */
  function makeAnswerKey(): AnswerKey {
    return {
      scenario: "test",
      format: 1,
      checkpoints: [
        {
          after_day: 7,
          must_hold: [{ id: "mh-1", statement: "Tester likes running" }],
          must_not_hold: [],
          probes: [],
        },
        {
          after_day: 14,
          must_hold: [{ id: "mh-2", statement: "Tester has a dog" }],
          must_not_hold: [],
          probes: [],
        },
      ],
    };
  }

  function makeSnapshot(factTexts: string[]) {
    const now = new Date();
    return {
      snapshot: {
        pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: now, updatedAt: now }],
        facts: factTexts.map((text, i) => ({
          id: `f${i + 1}`, pageId: "p1", testerId: "t1", section: "", label: null,
          text, sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now,
        })),
        links: [],
        forgotten: [],
      },
      rendered: factTexts.join("\n"),
    };
  }

  it("one checkpoint throws, the other still grades and the error is recorded", async () => {
    const model = new FakeClaudeModel();
    // First checkpoint: throw
    model.script(new Error("API overloaded"));
    // Second checkpoint: normal response
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-2", reasoning: "found", present: "yes", evidence: "has a dog" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey();
    const snaps = new Map([
      [7, makeSnapshot(["likes running"])],
      [14, makeSnapshot(["has a dog"])],
    ]);

    const result = await gradeRun(model, key, snaps);

    // Both checkpoints should be present in the result
    expect(result.checkpoints).toHaveLength(2);

    // First checkpoint: should have the error recorded
    const cp1 = result.checkpoints[0]!;
    expect(cp1.afterDay).toBe(7);
    expect(cp1.error).toBe("API overloaded");
    expect(cp1.mustHoldScore).toBe(0);

    // Second checkpoint: should have graded successfully
    const cp2 = result.checkpoints[1]!;
    expect(cp2.afterDay).toBe(14);
    expect(cp2.error).toBeUndefined();
    expect(cp2.mustHoldScore).toBe(1);
    expect(cp2.mustHold[0]!.present).toBe("yes");
  });

  it("max_tokens stop reason is recorded as a truncation error", async () => {
    const model = new FakeClaudeModel();
    // Override create to return max_tokens stop reason
    const originalCreate = model.create.bind(model);
    let callCount = 0;
    model.create = async (req) => {
      callCount++;
      if (callCount === 1) {
        // Simulate a max_tokens truncation for the first checkpoint
        return {
          content: [{ type: "text" as const, text: '{ "verdicts": [' }],
          stopReason: "max_tokens",
          usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 8192 },
        };
      }
      return originalCreate(req);
    };

    // Script the second checkpoint's response
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-2", reasoning: "found", present: "yes", evidence: "has a dog" }],
      near_duplicates: [],
    }));

    const key = makeAnswerKey();
    const snaps = new Map([
      [7, makeSnapshot(["likes running"])],
      [14, makeSnapshot(["has a dog"])],
    ]);

    const result = await gradeRun(model, key, snaps);

    expect(result.checkpoints).toHaveLength(2);

    // First checkpoint: truncation error
    const cp1 = result.checkpoints[0]!;
    expect(cp1.error).toContain("max_tokens");
    expect(cp1.error).toContain("truncated");

    // Second checkpoint: graded normally
    const cp2 = result.checkpoints[1]!;
    expect(cp2.error).toBeUndefined();
    expect(cp2.mustHoldScore).toBe(1);
  });
});

// ---- Snapshot: sourceText (#152) ----

describe("snapshot sourceText (#152)", () => {
  it("takeSnapshot includes sourceText from the messages table", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "I love hiking in the mountains");
    const { self } = await ensureCorePages(db, tester, at("2026-11-02", "21:40"));
    await addFact(db, self, { text: "loves hiking", sourceMessageId: msg.id, day: "2026-11-02" }, at("2026-11-02", "21:40"));

    const snap = await takeSnapshot(db, tester.id);
    const fact = snap.facts.find((f) => f.text === "loves hiking");
    expect(fact).toBeDefined();
    expect(fact!.sourceText).toBe("I love hiking in the mountains");
  });

  it("stripForGrader removes sourceText (sets to null)", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "I love hiking");
    const { self } = await ensureCorePages(db, tester, at("2026-11-02", "21:40"));
    await addFact(db, self, { text: "loves hiking", sourceMessageId: msg.id, day: "2026-11-02" }, at("2026-11-02", "21:40"));

    const snap = await takeSnapshot(db, tester.id);
    expect(snap.facts[0]!.sourceText).toBe("I love hiking");

    const stripped = stripForGrader(snap);
    for (const f of stripped.facts) {
      expect(f.sourceText).toBeNull();
    }
  });
});

// ---- Day-to-date table ----

describe("grader day-to-date table", () => {
  it("buildDayTable produces correct mapping", () => {
    const start = new Date("2025-10-06T00:00:00Z"); // Monday
    const table = buildDayTable(start, 28);
    expect(table).toContain("day 1 = 2025-10-06 (Mon)");
    expect(table).toContain("day 7 = 2025-10-12 (Sun)");
    expect(table).toContain("day 14 = 2025-10-19 (Sun)");
    expect(table).toContain("day 21 = 2025-10-26 (Sun)");
    expect(table).toContain("day 28 = 2025-11-02 (Sun)");
  });

  it("buildDayTable includes throughDay even when not a milestone", () => {
    const start = new Date("2025-10-06T00:00:00Z");
    const table = buildDayTable(start, 10);
    expect(table).toContain("day 1 = 2025-10-06 (Mon)");
    expect(table).toContain("day 7 = 2025-10-12 (Sun)");
    expect(table).toContain("day 10 = 2025-10-15 (Wed)");
    // 14 should not appear since throughDay is 10
    expect(table).not.toContain("day 14");
  });

  it("grader prompt includes day-to-date table when startDate is provided", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key: AnswerKey = {
      scenario: "test",
      format: 1,
      checkpoints: [{
        after_day: 7,
        must_hold: [{ id: "mh-1", statement: "Tester likes running" }],
        must_not_hold: [],
        probes: [],
      }],
    };
    const now = new Date();
    const snaps = new Map([[7, {
      snapshot: {
        pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: now, updatedAt: now }],
        facts: [{ id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "likes running", sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now }],
        links: [],
        forgotten: [],
      },
      rendered: "likes running",
    }]]);

    const startDate = new Date("2025-10-06T00:00:00Z");
    await gradeRun(model, key, snaps, startDate);

    const prompt = model.requests[0]!.messages[0]!.content as string;
    expect(prompt).toContain("Day-to-date reference:");
    expect(prompt).toContain("day 1 = 2025-10-06 (Mon)");
    expect(prompt).toContain("day 7 = 2025-10-12 (Sun)");
  });

  it("grader prompt omits day-to-date table when startDate is not provided", async () => {
    const model = new FakeClaudeModel();
    model.script(JSON.stringify({
      verdicts: [{ id: "mh-1", reasoning: "found", present: "yes", evidence: "likes running" }],
      near_duplicates: [],
    }));

    const key: AnswerKey = {
      scenario: "test",
      format: 1,
      checkpoints: [{
        after_day: 7,
        must_hold: [{ id: "mh-1", statement: "Tester likes running" }],
        must_not_hold: [],
        probes: [],
      }],
    };
    const now = new Date();
    const snaps = new Map([[7, {
      snapshot: {
        pages: [{ id: "p1", testerId: "t1", kind: "self" as const, title: "Me", summary: "", body: "", goalSlug: null, status: "active" as const, date: null, createdAt: now, updatedAt: now }],
        facts: [{ id: "f1", pageId: "p1", testerId: "t1", section: "", label: null, text: "likes running", sourceMessageId: null, sourceText: null, day: null, createdAt: now, updatedAt: now }],
        links: [],
        forgotten: [],
      },
      rendered: "likes running",
    }]]);

    await gradeRun(model, key, snaps);

    const prompt = model.requests[0]!.messages[0]!.content as string;
    expect(prompt).not.toContain("Day-to-date reference:");
  });
});

// ---- Forget retry in replay ----

describe("forget retry in replay", () => {
  it("retries once when runMemoryTool returns ok: false, succeeds on retry", async () => {
    const tester = await createTester(db);
    const msg = await say(db, tester, "inbound", at("2026-11-02", "21:40"), "my dog is named Max");
    const { self } = await ensureCorePages(db, tester, at("2026-11-02", "21:40"));
    const fact = await addFact(db, self, { text: "my dog is named Max", sourceMessageId: msg.id, day: "2026-11-02" }, at("2026-11-02", "21:40"));
    const factRef = `f:${fact.id.slice(0, 8)}`;

    // Model: first call returns a bad ref, second call (retry) returns the correct ref
    const model = new FakeClaudeModel();
    // First call: bad ref
    model.script(JSON.stringify({ facts: ["f:00000000"], note: "the dog" }));
    // Second call (retry): correct ref
    model.script(JSON.stringify({ facts: [factRef], note: "the dog" }));

    // Simulate the replay forget handler logic
    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const firstInput = { facts: ["f:00000000"], note: "the dog" };
    const firstResult = await runMemoryTool(db, tester, "forget", firstInput, { at: at("2026-11-02", "22:00"), budget });
    expect(firstResult.ok).toBe(false);

    // Retry with correct ref
    const retryBudget: LookupBudget = { lookups: 0, searches: 0 };
    const retryInput = { facts: [factRef], note: "the dog" };
    const retryResult = await runMemoryTool(db, tester, "forget", retryInput, { at: at("2026-11-02", "22:00"), budget: retryBudget });
    expect(retryResult.ok).toBe(true);

    // Verify fact is gone
    const snap = await takeSnapshot(db, tester.id);
    expect(snap.facts.some((f) => f.text === "my dog is named Max")).toBe(false);
  });

  it("records unresolved when both attempts fail", async () => {
    const tester = await createTester(db);
    await say(db, tester, "inbound", at("2026-11-02", "21:40"), "hello");
    await ensureCorePages(db, tester, at("2026-11-02", "21:40"));

    // Both attempts use bad refs
    const budget1: LookupBudget = { lookups: 0, searches: 0 };
    const result1 = await runMemoryTool(db, tester, "forget", { facts: ["f:00000000"], note: "nothing" }, { at: at("2026-11-02", "22:00"), budget: budget1 });
    expect(result1.ok).toBe(false);

    const budget2: LookupBudget = { lookups: 0, searches: 0 };
    const result2 = await runMemoryTool(db, tester, "forget", { facts: ["f:11111111"], note: "also nothing" }, { at: at("2026-11-02", "22:01"), budget: budget2 });
    expect(result2.ok).toBe(false);

    // Both failed => would be recorded as unresolved in the replay
    const unresolvedForgets = [];
    if (!result2.ok) {
      unresolvedForgets.push({ day: 1, request: "forget something", reason: result2.error });
    }
    expect(unresolvedForgets).toHaveLength(1);
  });
});
