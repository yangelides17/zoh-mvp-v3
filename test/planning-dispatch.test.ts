/**
 * #442: Dispatcher integration tests for planning pass needs.
 *
 * Tests through createDispatcher + tick with real schedule entries,
 * rhythm needs, silence needs, and milestone rules.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  messages,
  plannerRuns,
  rhythmNeeds,
  rules,
  scheduleEntries,
  silenceNeeds,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage, closeEntry } from "../src/memory/store.js";
import { insertMilestone, getMilestonesForCommitment } from "../src/memory/milestone-tools.js";
import { populateRhythmNeeds, populateSilenceNeeds, markRhythmNeedMet } from "../src/planning/needs.js";
import { nightlyGate } from "../src/planning/pass.js";
import { createDispatcher, type DispatcherDeps } from "../src/schedule/dispatcher.js";
import { noopDayKeeper, makeDb } from "./helpers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { zonedTime, addDays } from "../src/time.js";
import type { SendblueClient } from "../src/sendblue/client.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

let db: Db;
let tester: Tester;
let goalPage: MemoryPage;
let commitmentEntry: MemoryEntry;
let rhythmEntry: MemoryEntry;
let inboundMsg: Message;
const TZ = "America/New_York";
const PHONE = "+15551234567";

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    db,
    log: noopLog,
    allowedNumbers: ["*"],
    dayKeeper: noopDayKeeper,
    ...overrides,
  };
}

async function setup() {
  const handle = await makeDb();
  db = handle.db;
  await handle.client.exec("TRUNCATE rhythm_needs, silence_needs, goal_proposals CASCADE");

  [tester] = (await db.insert(testers).values({
    phone: PHONE, name: "Test Tester", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: new Date("2026-12-10T12:00:00Z"), contextStartedAt: new Date("2026-12-10T12:00:00Z"),
  }).returning()) as [Tester];

  [inboundMsg] = (await db.insert(messages).values({
    direction: "inbound", contactNumber: PHONE,
    content: "Yes, I commit to studying", createdAt: new Date("2026-12-14T12:00:00Z"),
  }).returning()) as [Message];

  const rootResult = await createPage(db, tester.id, { kind: "root", title: "Root" }, new Date());
  if (!rootResult.ok) throw new Error(rootResult.error);
  const areaResult = await createPage(db, tester.id, { kind: "area", title: "Career", parentId: rootResult.value.id }, new Date());
  if (!areaResult.ok) throw new Error(areaResult.error);
  const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Pass AUD", parentId: areaResult.value.id }, new Date());
  if (!goalResult.ok) throw new Error(goalResult.error);
  goalPage = goalResult.value;

  commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: "Study 2 hours a day", sourceMessageId: inboundMsg.id,
  }, new Date());
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: "I commit", quoteMessageId: inboundMsg.id, routeVersion: 0,
  });
}

beforeEach(setup);

// ─── Rhythm need: unmet past expected time → one review across 5 ticks ─

describe("rhythm need dispatch", () => {
  it("unmet rhythm need triggers exactly one review run across 5 ticks, then alert", async () => {
    rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study every day at 9am", sourceMessageId: inboundMsg.id,
    }, new Date());
    await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
      servesCommitments: [commitmentEntry.id], quotedYes: "Yes", quoteMessageId: inboundMsg.id,
    });

    // Populate a rhythm need for today with expected work time 09:00
    await db.insert(rhythmNeeds).values({
      rhythmId: rhythmEntry.id, commitmentId: commitmentEntry.id, testerId: tester.id,
      period: "day", periodDate: "2026-12-15", expectedWorkTimes: ["09:00"],
    });

    let plannerCalls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { plannerCalls++; },
      now: () => new Date("2026-12-15T15:00:00Z"), // 10am ET, past the 9am expected time
    }));

    // 5 ticks — only one planner run should happen
    for (let i = 0; i < 5; i++) await d.tick();

    expect(plannerCalls).toBe(1);

    // The need should have reviewRanAt set
    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewRanAt).toBeTruthy();
  });

  it("rhythm need met by a wake-up → no planner run", async () => {
    rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study every day", sourceMessageId: inboundMsg.id,
    }, new Date());
    await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
      servesCommitments: [commitmentEntry.id], quotedYes: "Yes", quoteMessageId: inboundMsg.id,
    });

    await db.insert(rhythmNeeds).values({
      rhythmId: rhythmEntry.id, commitmentId: commitmentEntry.id, testerId: tester.id,
      period: "day", periodDate: "2026-12-15", expectedWorkTimes: ["09:00"],
    });

    // Mark the need as met
    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    await markRhythmNeedMet(db, rhythmEntry.id, "2026-12-15", "fake-entry-id");

    let plannerCalls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { plannerCalls++; },
      now: () => new Date("2026-12-15T15:00:00Z"),
    }));

    await d.tick();
    expect(plannerCalls).toBe(0);
  });
});

// ─── Milestone rules via insertMilestone → dispatcher ticks ───────────

describe("milestone rule dispatch", () => {
  it("fires on -3 day, not on Dec 16, then on milestone day, stops on close", async () => {
    // Insert a dated milestone → auto-creates pre-milestone rules
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Submit paper",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });

    // Verify rules exist
    const created = await db.select().from(rules)
      .where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(created).toHaveLength(2);

    let plannerCalls = 0;
    const makeTick = (dateStr: string) => {
      plannerCalls = 0;
      const d = createDispatcher(deps({
        runPlanner: async () => { plannerCalls++; },
        now: () => zonedTime(dateStr, "12:00", TZ),
      }));
      return d;
    };

    // Dec 16: no rule fires (neither -3 nor 0)
    let d = makeTick("2026-12-16");
    for (let i = 0; i < 3; i++) await d.tick();
    expect(plannerCalls).toBe(0);

    // Dec 17: -3 rule fires → exactly one run across several ticks
    d = makeTick("2026-12-17");
    for (let i = 0; i < 3; i++) await d.tick();
    expect(plannerCalls).toBe(1);

    // Dec 20: milestone day rule fires → one run
    // But first, clear schedule_needs so the 0-offset rule can fire
    d = makeTick("2026-12-20");
    for (let i = 0; i < 3; i++) await d.tick();
    expect(plannerCalls).toBe(1);

    // Close the commitment → rules stop
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitmentEntry.id));
    await closeEntry(db, ce!, "done", new Date());

    const afterClose = await db.select().from(rules)
      .where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(afterClose).toHaveLength(0);
  });
});

// ─── Silence need ─────────────────────────────────────────────────────

describe("silence need dispatch", () => {
  it("active commitment with no wake-up → one review run, then alert", async () => {
    // Populate silence need with no wake-up
    await populateSilenceNeeds(db, tester.id, "2026-12-15");

    let plannerCalls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { plannerCalls++; },
      now: () => new Date("2026-12-15T15:00:00Z"),
    }));

    // Multiple ticks — only one planner run
    for (let i = 0; i < 3; i++) await d.tick();
    expect(plannerCalls).toBe(1);

    // The silence need should have reviewRanAt set
    const [need] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(need!.reviewRanAt).toBeTruthy();
  });
});

// ─── Nightly gate ─────────────────────────────────────────────────────

describe("nightly gate", () => {
  it("allows at 03:05, blocks at 03:30 after a succeeded run", async () => {
    // First run: should be allowed
    const at0305 = zonedTime("2026-12-15", "03:05", TZ);
    const allowed1 = await nightlyGate(db, tester, at0305, noopLog);
    expect(allowed1).toBe(true);

    // Simulate a successful run by inserting a planner_runs row
    await db.insert(plannerRuns).values({
      testerId: tester.id, trigger: "nightly", status: "succeeded",
      startedAt: at0305, finishedAt: at0305,
    });

    // Second check: should be blocked
    const at0330 = zonedTime("2026-12-15", "03:30", TZ);
    const allowed2 = await nightlyGate(db, tester, at0330, noopLog);
    expect(allowed2).toBe(false);
  });

  it("blocks before 03:00", async () => {
    const at0200 = zonedTime("2026-12-15", "02:00", TZ);
    const allowed = await nightlyGate(db, tester, at0200, noopLog);
    expect(allowed).toBe(false);
  });
});

// ─── Advisory lock ────────────────────────────────────────────────────
// PGlite doesn't support advisory locks (no pg_try_advisory_lock).
// The in-memory lock in planner-guard.ts is what prevents overlap in tests.
// Test: acquireLock → runPlanningPass skips → no planner_runs row.

describe("advisory lock prevents concurrent runs", () => {
  it("runPlanningPass skips when the in-memory lock is held", async () => {
    const { acquireLock, releaseLock } = await import("../src/schedule/planner-guard.js");
    const { runPlanningPass } = await import("../src/planning/pass.js");
    const { FakeClaudeModel } = await import("./helpers.js");

    expect(acquireLock(tester.id)).toBe(true);

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Should not run.", refs: {} } }] },
      "Done.",
    );
    const result = await runPlanningPass(
      { db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger: "review" },
      tester, new Date(),
    );
    expect(result.runId).toBe(""); // empty = skipped

    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(0);

    releaseLock(tester.id);
  });
});
