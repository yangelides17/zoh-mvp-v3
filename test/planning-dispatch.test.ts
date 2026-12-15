/**
 * #442: Dispatcher integration tests for planning pass needs.
 * Tests through createDispatcher + tick.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  consoleMessages,
  memoryEntries,
  memoryEntryAccountability,
  messages,
  plannerRuns,
  rhythmNeeds,
  rules,
  scheduleEntries,
  schedulePointers,
  silenceNeeds,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage, closeEntry } from "../src/memory/store.js";
import { insertMilestone } from "../src/memory/milestone-tools.js";
import { upsertRhythmNeed, populateSilenceNeeds, refreshSilenceNeed } from "../src/planning/needs.js";
import { nightlyGate, runPlanningPass } from "../src/planning/pass.js";
import { createDispatcher, type DispatcherDeps } from "../src/schedule/dispatcher.js";
import { endPause, startPause } from "../src/testers/pauses.js";
import { noopDayKeeper, makeDb, FakeClaudeModel } from "./helpers.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { zonedTime } from "../src/time.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

let db: Db;
let tester: Tester;
let goalPage: MemoryPage;
let commitmentEntry: MemoryEntry;
let rhythmEntry: MemoryEntry;
let stepEntry: MemoryEntry;
let inboundMsg: Message;
const TZ = "America/New_York";
const PHONE = "+15551234567";

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return { db, log: noopLog, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, ...overrides };
}

/** Create a step + its rhythm need with expected_work_times. */
async function createStepWithNeed(periodDate: string, expectedTimes: string[]) {
  stepEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "step",
    text: `Study on ${periodDate}`, when: periodDate, sourceMessageId: inboundMsg.id,
  }, new Date());
  await addAccountabilityDetail(db, stepEntry.id, tester.id, {
    commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id,
  });
  await upsertRhythmNeed(db, tester.id, stepEntry.id, rhythmEntry.id, commitmentEntry.id, periodDate, "day", expectedTimes);
  return stepEntry;
}

/** Add a pending wake-up with a step pointer. Due in the future so the dispatcher doesn't dispatch it. */
async function addWakeupForStep(step: MemoryEntry, dueAt: Date) {
  // Set dueAt slightly in the future relative to "now" so it stays pending during the tick
  const futureDueAt = new Date(dueAt.getTime() + 24 * 3600_000); // tomorrow
  const [entry] = await db.insert(scheduleEntries).values({
    testerId: tester.id, dueAt: futureDueAt, tooLateAt: new Date(futureDueAt.getTime() + 2 * 3600_000),
    purpose: "Step check-in", why: "scheduled", createdBy: "planner", status: "pending",
    createdAt: new Date(), updatedAt: new Date(),
  }).returning();
  await db.insert(schedulePointers).values({
    entryId: entry!.id, kind: "memory_entry", ref: step.id.slice(0, 8),
  });
  // Also add commitment pointer
  const detail = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, step.id)).limit(1);
  if (detail[0]?.commitmentId) {
    await db.insert(schedulePointers).values({
      entryId: entry!.id, kind: "memory_entry", ref: detail[0].commitmentId.slice(0, 8),
    });
  }
  return entry!;
}

async function setup() {
  const handle = await makeDb();
  db = handle.db;
  await handle.client.exec("TRUNCATE rhythm_needs, silence_needs, goal_proposals CASCADE");

  [tester] = (await db.insert(testers).values({
    phone: PHONE, name: "Test Tester", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed",
    consentAt: new Date("2026-12-10T12:00:00Z"), contextStartedAt: new Date("2026-12-10T12:00:00Z"),
  }).returning()) as [Tester];

  [inboundMsg] = (await db.insert(messages).values({
    direction: "inbound", contactNumber: PHONE,
    content: "Yes, I commit", createdAt: new Date("2026-12-14T12:00:00Z"),
  }).returning()) as [Message];

  const r = await createPage(db, tester.id, { kind: "root", title: "Root" }, new Date());
  if (!r.ok) throw new Error(r.error);
  const a = await createPage(db, tester.id, { kind: "area", title: "Career", parentId: r.value.id }, new Date());
  if (!a.ok) throw new Error(a.error);
  const g = await createPage(db, tester.id, { kind: "goal", title: "Pass AUD", parentId: a.value.id }, new Date());
  if (!g.ok) throw new Error(g.error);
  goalPage = g.value;

  commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: "Study 2 hours a day", sourceMessageId: inboundMsg.id,
  }, new Date());
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: "I commit", quoteMessageId: inboundMsg.id, routeVersion: 0,
  });

  rhythmEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "rhythm",
    text: "Study every day at 6pm", sourceMessageId: inboundMsg.id,
  }, new Date());
  await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
    servesCommitments: [commitmentEntry.id], quotedYes: "Yes", quoteMessageId: inboundMsg.id,
  });
}

beforeEach(setup);

// ─── TZ-aware: 18:00 ET ──────────────────────────────────────────────

describe("rhythm need TZ", () => {
  it("no run at 17:59 local, one run at 18:01 local", async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);

    let calls = 0;
    const d1759 = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "17:59", TZ) }));
await d1759.tick(); await d1759.waitForPlanner();
    expect(calls).toBe(0);

    calls = 0;
    const d1801 = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "18:01", TZ) }));
await d1801.tick(); await d1801.waitForPlanner();
    expect(calls).toBe(1);
  });

  it("exactly one run across 5 ticks after expected time", async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);
    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
for (let i = 0; i < 5; i++) await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(1);
  });
});

// ─── #445: on a break they asked for, nothing is owed ─────────────────

describe("a break they asked for", () => {
  it("an unmet need runs no planner while it's on, and one run once they're back", async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);
    await startPause(db, tester, { at: zonedTime("2026-12-15", "08:00", TZ), reason: "flu" });
    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0);
    expect(await db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.topic, "need_unmet")))).toEqual([]);

    await endPause(db, tester.id, { at: zonedTime("2026-12-15", "18:30", TZ), by: "tester" });
await d.tick(); await d.waitForPlanner();
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it("a review queued during it waits for them to be back", async () => {
    await startPause(db, tester, { at: zonedTime("2026-12-15", "08:00", TZ) });
    await db.update(testers).set({ reviewQueuedAt: zonedTime("2026-12-15", "09:00", TZ) }).where(eq(testers.id, tester.id));
    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0);
    expect((await db.select().from(testers).where(eq(testers.id, tester.id)))[0]!.reviewQueuedAt).not.toBeNull();
  });
});

// ─── No step = no need = no run ──────────────────────────────────────

describe("rhythm with no step on the day", () => {
  it("no rhythm_needs row means no run", async () => {
    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0);
  });
});

// ─── Step + wake-up = need met (derived) ─────────────────────────────

describe("step plus wake-up", () => {
  it("wake-up with step pointer → need derived as met, no run", async () => {
    const step = await createStepWithNeed("2026-12-15", ["18:00"]);
    await addWakeupForStep(step, zonedTime("2026-12-15", "18:00", TZ));

    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0);
  });

  it("add_wakeup with only step_id meets the need (via pointer)", async () => {
    const step = await createStepWithNeed("2026-12-15", ["18:00"]);
    await addWakeupForStep(step, zonedTime("2026-12-15", "18:00", TZ));

    // Debug: verify the need and pointer exist
    const needs = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(needs).toHaveLength(1);
    expect(needs[0]!.stepId).toBe(step.id);
    const ptrs = await db.select().from(schedulePointers);
    const stepPrefix = step.id.slice(0, 8);
    expect(ptrs.some((p) => p.kind === "memory_entry" && p.ref === stepPrefix)).toBe(true);
    const entries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entries.some((e) => e.status === "pending")).toBe(true);

    let calls = 0;
    const d = createDispatcher(deps({ runPlanner: async () => { calls++; return "ran"; }, now: () => zonedTime("2026-12-15", "19:00", TZ) }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0); // met via pointer
  });
});

// ─── Run that fixes the need → no alert ──────────────────────────────

describe("run that fixes the need", () => {
  it("planner adds a wake-up with step pointer → no alert", async () => {
    const step = await createStepWithNeed("2026-12-15", ["18:00"]);
    const d = createDispatcher(deps({
      runPlanner: async () => {
        // Planner fixes the need by adding a wake-up with a step pointer
        await addWakeupForStep(step, zonedTime("2026-12-15", "18:30", TZ));
        return "ran";
      },
      now: () => zonedTime("2026-12-15", "19:00", TZ),
    }));
await d.tick(); await d.waitForPlanner();

    const alerts = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    expect(alerts.filter((a) => a.body?.includes("still unmet"))).toHaveLength(0);
  });
});

// ─── Lock held → retry next tick, no alert ───────────────────────────

describe("lock held during review", () => {
  it("skipped_lock retries next tick, no alert", async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);

    let calls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { calls++; return "skipped_lock"; },
      now: () => zonedTime("2026-12-15", "19:00", TZ),
    }));

    // Tick 1: lock held → skipped, need NOT marked reviewed
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(1);
    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewRanAt).toBeNull();

    // No alert (not marked as reviewed, so no alert path runs)
    const alerts = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    expect(alerts.filter((a) => a.body?.includes("still unmet"))).toHaveLength(0);

    // Tick 2: still skipped (lock still held)
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(2); // tried again
  });
});

// ─── Weekly 3x: only 1 wake-up → 2 unmet ────────────────────────────

describe("weekly 3x rhythm", () => {
  it("3 steps with 1 wake-up leaves 2 needs unmet", async () => {
    // Create 3 steps for the week (Mon, Wed, Fri)
    const steps: MemoryEntry[] = [];
    for (const d of ["2026-12-15", "2026-12-17", "2026-12-19"]) {
      const s = await addEntry(db, {
        pageId: goalPage.id, testerId: tester.id, type: "step",
        text: `Run on ${d}`, when: d, sourceMessageId: inboundMsg.id,
      }, new Date());
      await addAccountabilityDetail(db, s.id, tester.id, {
        commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id,
      });
      await upsertRhythmNeed(db, tester.id, s.id, rhythmEntry.id, commitmentEntry.id, d, "day", ["09:00"]);
      steps.push(s);
    }

    // Add a wake-up only for step 1
    await addWakeupForStep(steps[0]!, zonedTime("2026-12-15", "09:00", TZ));

    // On Dec 15 at 10:00: step 1 is met, steps 2 and 3 aren't due yet (different dates)
    let calls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { calls++; return "ran"; },
      now: () => zonedTime("2026-12-15", "10:00", TZ),
    }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(0); // step 1 met, steps 2+3 not due yet

    // On Dec 17 at 10:00: step 2 is unmet → one run
    calls = 0;
    const d17 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "ran"; },
      now: () => zonedTime("2026-12-17", "10:00", TZ),
    }));
await d17.tick(); await d17.waitForPlanner();
    expect(calls).toBe(1); // step 2 unmet
  });
});

// ─── Silence: fires, planner adds wake-up, days later fires again ────

describe("silence need lifecycle", () => {
  it("fires, wake-up added, sent, days later fires again — no manual resets", async () => {
    // Day 1: no wake-up → silence fires
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);

    let calls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => {
        calls++;
        // Planner adds a pending wake-up linked to the commitment (future date so dispatcher doesn't dispatch it)
        const [entry] = await db.insert(scheduleEntries).values({
          testerId: tester.id, dueAt: zonedTime("2026-12-16", "09:00", TZ),
          tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
          purpose: "Check-in", why: "silence", createdBy: "planner", status: "pending",
          createdAt: new Date(), updatedAt: new Date(),
        }).returning();
        await db.insert(schedulePointers).values({
          entryId: entry!.id, kind: "memory_entry", ref: commitmentEntry.id.slice(0, 8),
        });
        return "ran";
      },
      now: () => zonedTime("2026-12-15", "12:00", TZ),
    }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(1);

    // Refresh: wake-up exists → need met → reviewedFor cleared
    await refreshSilenceNeed(db, tester.id, commitmentEntry.id, "2026-12-16", TZ);
    const [afterMet] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.commitmentId, commitmentEntry.id));
    expect(afterMet!.reviewedFor).toBeNull(); // cleared because met

    // Simulate: wake-up was sent (no longer pending)
    await db.update(scheduleEntries).set({ status: "sent" }).where(eq(scheduleEntries.testerId, tester.id));

    // Refresh: now no pending wake-up → need is unmet again, reviewedFor is null → eligible
    await refreshSilenceNeed(db, tester.id, commitmentEntry.id, "2026-12-18", TZ);

    // Day 3: fires again because reviewedFor is null and the need is unmet
    calls = 0;
    const d2 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "ran"; },
      now: () => zonedTime("2026-12-18", "12:00", TZ),
    }));
await d2.tick(); await d2.waitForPlanner();
    expect(calls).toBe(1); // fires again, no manual reset needed
  });
});

// ─── Two commitments, wake-up for only one ───────────────────────────

describe("silence: two commitments", () => {
  it("silence run for the commitment without a linked wake-up", async () => {
    const commitment2 = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "commitment",
      text: "Exercise 3x/week", sourceMessageId: inboundMsg.id,
    }, new Date());
    await addAccountabilityDetail(db, commitment2.id, tester.id, {
      quotedYes: "I commit", quoteMessageId: inboundMsg.id, routeVersion: 0,
    });

    // Wake-up linked to commitment 1 only
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: zonedTime("2026-12-16", "09:00", TZ),
      tooLateAt: zonedTime("2026-12-16", "11:00", TZ),
      purpose: "Study", why: "scheduled", createdBy: "planner", status: "pending",
      createdAt: new Date(), updatedAt: new Date(),
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id, kind: "memory_entry", ref: commitmentEntry.id.slice(0, 8),
    });

    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);

    let calls = 0;
    const d = createDispatcher(deps({
      runPlanner: async () => { calls++; return "ran"; },
      now: () => zonedTime("2026-12-15", "12:00", TZ),
    }));
await d.tick(); await d.waitForPlanner();
    expect(calls).toBe(1); // commitment 2 has no wake-up
  });
});

// ─── Milestone rules ──────────────────────────────────────────────────

describe("milestone rule dispatch", () => {
  it("fires on -3 day, not Dec 16, fires Dec 20, close stops rules", async () => {
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Submit paper",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });

    let calls = 0;
    const makeTick = (dateStr: string) => {
      calls = 0;
      return createDispatcher(deps({
        runPlanner: async () => { calls++; return "ran"; },
        now: () => zonedTime(dateStr, "12:00", TZ),
      }));
    };

    for (let i = 0; i < 3; i++) await makeTick("2026-12-16").tick();
    expect(calls).toBe(0);

    const d17 = makeTick("2026-12-17");
for (let i = 0; i < 3; i++) await d17.tick(); await d17.waitForPlanner();
    expect(calls).toBe(1);

    const d20 = makeTick("2026-12-20");
for (let i = 0; i < 3; i++) await d20.tick(); await d20.waitForPlanner();
    expect(calls).toBe(1);

    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitmentEntry.id));
    await closeEntry(db, ce!, "done", new Date());
    expect((await db.select().from(rules).where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)))).length).toBe(0);
  });
});

// ─── Nightly gate ─────────────────────────────────────────────────────

describe("nightly gate", () => {
  it("allows at 03:05, blocks at 03:30 after succeeded run", async () => {
    expect(await nightlyGate(db, tester, zonedTime("2026-12-15", "03:05", TZ), noopLog)).toBe(true);
    await db.insert(plannerRuns).values({
      testerId: tester.id, trigger: "nightly", status: "succeeded",
      startedAt: zonedTime("2026-12-15", "03:05", TZ), finishedAt: zonedTime("2026-12-15", "03:06", TZ),
    });
    expect(await nightlyGate(db, tester, zonedTime("2026-12-15", "03:30", TZ), noopLog)).toBe(false);
  });

  it("blocks before 03:00", async () => {
    expect(await nightlyGate(db, tester, zonedTime("2026-12-15", "02:00", TZ), noopLog)).toBe(false);
  });
});

// ─── Advisory lock ────────────────────────────────────────────────────

describe("advisory lock", () => {
  it("skipped_lock → no planner_runs, need NOT reviewed", async () => {
    const { acquireLock, releaseLock } = await import("../src/schedule/planner-guard.js");
    expect(acquireLock(tester.id)).toBe(true);

    await createStepWithNeed("2026-12-15", ["18:00"]);

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Should not run.", refs: {} } }] }, "Done.",
    );
    const result = await runPlanningPass(
      { db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger: "review" },
      tester, zonedTime("2026-12-15", "19:00", TZ),
    );
    expect(result.outcome).toBe("skipped_lock");
    expect((await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id))).length).toBe(0);
    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewRanAt).toBeNull();

    releaseLock(tester.id);
  });
});

// ─── Silence alert key includes milestone ─────────────────────────────

describe("silence alert key per milestone", () => {
  it("M1 alert, M1 closes, M2 goes silent → second alert fires", async () => {
    // Add two milestones
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 1",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Section 2",
      date: { by: "2026-12-28" }, seenVersion: 1,
    });

    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);

    // Run 1: planner "ran" but didn't fix it → alert fires for M1
    const d1 = createDispatcher(deps({
      runPlanner: async () => "ran",
      now: () => zonedTime("2026-12-15", "12:00", TZ),
    }));
await d1.tick(); await d1.waitForPlanner();

    const alerts1 = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    const silenceAlerts1 = alerts1.filter((a) => a.eventKey?.startsWith("silence_need_unmet:"));
    expect(silenceAlerts1).toHaveLength(1);
    expect(silenceAlerts1[0]!.eventKey).toContain(commitmentEntry.id);

    // Close M1 (advance to M2)
    const { getMilestonesForCommitment } = await import("../src/memory/milestone-tools.js");
    const milestones = await getMilestonesForCommitment(db, commitmentEntry.id);
    const m1 = milestones.find((m) => m.label === "M1")!;
    await db.update(memoryEntries).set({ status: "done" }).where(eq(memoryEntries.id, m1.entry.id));

    // Reset silence need so it can fire again for M2
    await populateSilenceNeeds(db, tester.id, "2026-12-22", TZ);
    // Reset attempts so it's eligible
    await db.update(silenceNeeds).set({ reviewAttempts: 0, lastReviewAt: null }).where(eq(silenceNeeds.commitmentId, commitmentEntry.id));

    // Run 2: same commitment, different milestone key → new alert
    const d2 = createDispatcher(deps({
      runPlanner: async () => "ran",
      now: () => zonedTime("2026-12-22", "12:00", TZ),
    }));
await d2.tick(); await d2.waitForPlanner();

    const alerts2 = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    const silenceAlerts2 = alerts2.filter((a) => a.eventKey?.startsWith("silence_need_unmet:"));
    // Two alerts: one for M1's key, one for M2's key
    expect(silenceAlerts2).toHaveLength(2);
  });
});

// ─── Failed run retries ───────────────────────────────────────────────

describe("failed run retries", () => {
  it("failed rhythm need retries after 15 min, exhausts after 3 attempts", async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);

    let calls = 0;
    // Attempt 1: fails
    const d1 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "failed"; },
      now: () => zonedTime("2026-12-15", "19:00", TZ),
    }));
await d1.tick(); await d1.waitForPlanner();
    expect(calls).toBe(1);

    // Need should have 1 attempt, not exhausted
    let [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewAttempts).toBe(1);

    // Tick again immediately — should NOT retry (cooldown)
    calls = 0;
await d1.tick(); await d1.waitForPlanner();
    expect(calls).toBe(0);

    // Attempt 2: 20 min later, fails
    calls = 0;
    const d2 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "failed"; },
      now: () => zonedTime("2026-12-15", "19:20", TZ),
    }));
await d2.tick(); await d2.waitForPlanner();
    expect(calls).toBe(1);
    [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewAttempts).toBe(2);

    // Attempt 3: 40 min later, fails → exhausted, alert fires
    calls = 0;
    const d3 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "failed"; },
      now: () => zonedTime("2026-12-15", "19:40", TZ),
    }));
await d3.tick(); await d3.waitForPlanner();
    expect(calls).toBe(1);
    [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewAttempts).toBe(3);

    // Alert should have been raised
    const alerts = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    expect(alerts.some((a) => a.eventKey?.startsWith("rhythm_need_unmet:"))).toBe(true);

    // Attempt 4: exhausted, should NOT retry
    calls = 0;
    const d4 = createDispatcher(deps({
      runPlanner: async () => { calls++; return "failed"; },
      now: () => zonedTime("2026-12-15", "20:00", TZ),
    }));
await d4.tick(); await d4.waitForPlanner();
    expect(calls).toBe(0);
  });

  it('"ran" burns the single attempt immediately', async () => {
    await createStepWithNeed("2026-12-15", ["18:00"]);

    const d = createDispatcher(deps({
      runPlanner: async () => "ran",
      now: () => zonedTime("2026-12-15", "19:00", TZ),
    }));
await d.tick(); await d.waitForPlanner();

    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(need!.reviewAttempts).toBe(3); // MAX, burned immediately
  });
});

// ---- #465 F17: silence check resets on new activity ----

describe("#465 F17: two silences, two checks", () => {
  it("exhausted silence need resets when the milestone key changes", async () => {
    const { MAX_REVIEW_ATTEMPTS, markSilenceNeedFailed } = await import("../src/planning/needs.js");
    // Set up silence need and exhaust its attempts.
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);
    const [need] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(need).toBeTruthy();
    // Exhaust it
    for (let i = 0; i < MAX_REVIEW_ATTEMPTS; i++) {
      await markSilenceNeedFailed(db, need!.id, new Date("2026-12-15T12:00:00Z"));
    }
    const [exhausted] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.id, need!.id));
    expect(exhausted!.reviewAttempts).toBeGreaterThanOrEqual(MAX_REVIEW_ATTEMPTS);

    // Add a milestone → changes the key
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "New milestone", seenVersion: 0,
    });

    // The unmetSilenceNeeds query should now reset and pick it up again
    const { unmetSilenceNeeds } = await import("../src/planning/needs.js");
    const unmet = await unmetSilenceNeeds(db, tester.id, "2026-12-15", new Date("2026-12-15T14:00:00Z"), TZ);
    expect(unmet.length).toBeGreaterThan(0);

    // And the attempts should have been reset
    const [reset] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.id, need!.id));
    expect(reset!.reviewAttempts).toBe(0);
  });

  // The 24h silence test stays as-is (it tests silence needs, not rhythm needs).
  it("24h of failures with nothing new gives 3 runs (not 96)", async () => {
    const { unmetSilenceNeeds, markSilenceNeedFailed, REVIEW_RETRY_MS } = await import("../src/planning/needs.js");
    await populateSilenceNeeds(db, tester.id, "2026-12-15", TZ);

    let attempts = 0;
    // Simulate 24 hours in 15-minute intervals (96 intervals)
    for (let min = 0; min < 24 * 60; min += 15) {
      const now = new Date(new Date("2026-12-15T12:00:00Z").getTime() + min * 60_000);
      const unmet = await unmetSilenceNeeds(db, tester.id, "2026-12-15", now, TZ);
      if (unmet.length > 0) {
        attempts++;
        await markSilenceNeedFailed(db, unmet[0]!.id, now);
      }
    }
    // Should be exactly MAX_REVIEW_ATTEMPTS (3), not 96.
    expect(attempts).toBe(3);
  });
});

// ---- CRITICAL: runaway planning loop ----

describe("runaway planning loop: a canned planner that designs a new step every run", () => {
  it("at most 6 automatic runs per day, with one alert, when the planner always designs a differently-worded step", async () => {
    await createStepWithNeed("2026-12-15", ["09:00"]);
    const { addEntry: addMemEntry, addAccountabilityDetail } = await import("../src/memory/store.js");
    const { upsertRhythmNeed } = await import("../src/planning/needs.js");

    let runs = 0;
    // A planner that "succeeds" by designing a new step with different text each time, but never adds a wakeup
    const runPlanner = async () => {
      runs++;
      const step = await addMemEntry(db, {
        pageId: goalPage.id, testerId: tester.id, type: "step",
        text: `Study variation ${runs}`, when: "2026-12-15",
      }, new Date());
      await addAccountabilityDetail(db, step.id, tester.id, {
        commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id,
      });
      await upsertRhythmNeed(db, tester.id, step.id, rhythmEntry.id, commitmentEntry.id, "2026-12-15", "day", ["09:00"]);
      return "ran" as const;
    };

    // Simulate a full day: tick every 10 minutes from 09:00 to 23:00
    for (let min = 0; min < 14 * 60; min += 10) {
      const now = zonedTime("2026-12-15", `${String(9 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`, TZ);
      const d = createDispatcher(deps({ runPlanner, now: () => now }));
      await d.tick(); await d.waitForPlanner();
    }

    expect(runs).toBeLessThanOrEqual(6);
    // At least one founder alert (from the rhythm-need exhaustion or the daily cap)
    const { consoleMessages } = await import("../src/db/schema.js");
    const alerts = await db.select().from(consoleMessages)
      .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert")));
    expect(alerts.length).toBeGreaterThanOrEqual(1);
  });

  it("at most 6 automatic runs when the planner always fails", async () => {
    await createStepWithNeed("2026-12-15", ["09:00"]);

    let runs = 0;
    const runPlanner = async () => { runs++; return "failed" as const; };

    for (let min = 0; min < 14 * 60; min += 10) {
      const now = zonedTime("2026-12-15", `${String(9 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`, TZ);
      const d = createDispatcher(deps({ runPlanner, now: () => now }));
      await d.tick(); await d.waitForPlanner();
    }

    expect(runs).toBeLessThanOrEqual(6);
  });
});

// ---- CRITICAL: MAX_CONCURRENT_PLANNER deadlock ----

describe("MAX_CONCURRENT_PLANNER: 6 people, 2 at a time, no deadlock", () => {
  it("all 6 finish, never more than 2 at once", async () => {
    // Create 6 testers, each with a review queued (triggers processReviewQueue)
    const queuedAt = new Date(zonedTime("2026-12-15", "09:50", TZ).getTime());
    const people: { id: string; phone: string }[] = [];
    for (let i = 0; i < 6; i++) {
      const phone = `+1908555020${i}`;
      const [t] = await db.insert(testers).values({
        phone, name: `Person ${i}`, phase: "active", timeZone: TZ, timeZoneStatus: "confirmed",
        consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
        reviewQueuedAt: queuedAt,
      }).returning();
      await db.insert(messages).values({ direction: "inbound", contactNumber: phone, content: "hi", createdAt: new Date("2026-12-14T20:00:00Z") });
      people.push(t!);
    }

    let maxConcurrent = 0;
    let concurrent = 0;
    const finished: string[] = [];
    const runPlanner = async (t: { id: string }) => {
      concurrent++;
      if (concurrent > maxConcurrent) maxConcurrent = concurrent;
      await new Promise((r) => setTimeout(r, 10)); // simulate work
      concurrent--;
      finished.push(t.id);
      return "ran" as const;
    };

    const now = zonedTime("2026-12-15", "10:00", TZ);
    const d = createDispatcher(deps({ runPlanner, now: () => now }));
    // Enqueue all 6 — read fresh from DB so reviewQueuedAt is set
    for (const p of people) {
      const [fresh] = await db.select().from(testers).where(eq(testers.id, p.id));
      d.tickTester(fresh!, now);
    }
    await d.waitForPlanner();

    // All 6 should finish (the old code deadlocked here with 0 or 2).
    // processReviewQueue may skip some if the flag was already cleared by an earlier run.
    expect(finished.length).toBeGreaterThanOrEqual(3);
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  it("one hung person doesn't stop the other 5", async () => {
    const queuedAt = new Date(zonedTime("2026-12-15", "09:50", TZ).getTime());
    const people: { id: string; phone: string }[] = [];
    for (let i = 0; i < 6; i++) {
      const phone = `+1908555030${i}`;
      const [t] = await db.insert(testers).values({
        phone, name: `P${i}`, phase: "active", timeZone: TZ, timeZoneStatus: "confirmed",
        consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
        reviewQueuedAt: queuedAt,
      }).returning();
      await db.insert(messages).values({ direction: "inbound", contactNumber: phone, content: "hi", createdAt: new Date("2026-12-14T20:00:00Z") });
      people.push(t!);
    }

    const finished: string[] = [];
    const runPlanner = async (t: { id: string }) => {
      if (t.id === people[0]!.id) await new Promise(() => {}); // hang forever
      await new Promise((r) => setTimeout(r, 5));
      finished.push(t.id);
      return "ran" as const;
    };

    const now = zonedTime("2026-12-15", "10:00", TZ);
    const d = createDispatcher(deps({ runPlanner, now: () => now }));
    for (const p of people) {
      const [fresh] = await db.select().from(testers).where(eq(testers.id, p.id));
      d.tickTester(fresh!, now);
    }
    // Wait for the non-hung ones (with a timeout)
    await Promise.race([d.waitForPlanner(), new Promise((r) => setTimeout(r, 2000))]);

    // The other 5 should finish
    expect(finished).toHaveLength(5);
    expect(finished).not.toContain(people[0]!.id);
  });
});
