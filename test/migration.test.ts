/**
 * #445 (layer 5a): migration from old plan/step_day system to accountability.
 * All people and goals are invented.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  goals,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  plans,
  rules,
  scheduleEntries,
  scheduleEvents,
  schedulePointers,
  stepDays,
  takeaways,
  testers,
  testerGoals,
  type MemoryPage,
  type Message,
  type Plan,
  type Tester,
} from "../src/db/schema.js";
import { accountabilityBlock } from "../src/coach/accountability-context.js";
import { loadCoachState } from "../src/coach/state.js";
import { runTool } from "../src/coach/tools.js";
import { ensureRequiredPages, createPage, addEntry, entryRef, messageRef } from "../src/memory/store.js";
import { computeStreak } from "../src/memory/views.js";
import { isMigrated, migrateTester, formatReport, type MigrateOptions } from "../src/migration/migrate.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { makeDb } from "./helpers.js";

const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");
const GOAL_SLUG = "fun_skill";
// Must match the seeded goal title from drizzle/0011_starters.sql
const GOAL_TITLE = "Learn a fun skill (Rubik's cube, card trick, play a song, drawing)";
const GOAL2_SLUG = "daily_reading";
const GOAL2_TITLE = "Read daily";

let db: Db;
let tester: Tester;
let yesMsg: Message;
let goalPage: MemoryPage;
let plan1: Plan;
let plan2: Plan;

/** Build opts with --goal-page override for the main tester's existing goal page. */
function optsWithOverride(): MigrateOptions {
  return { dryRun: false, goalPageOverrides: new Map([[`${tester.id}:${GOAL_SLUG}`, `p:${goalPage.id.slice(0, 8)}`]]) };
}
function dryOptsWithOverride(): MigrateOptions {
  return { dryRun: true, goalPageOverrides: new Map([[`${tester.id}:${GOAL_SLUG}`, `p:${goalPage.id.slice(0, 8)}`]]) };
}

const noOverrideOpts: MigrateOptions = { dryRun: false, goalPageOverrides: new Map() };

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;

  await db.insert(goals).values([
    { slug: GOAL_SLUG, title: GOAL_TITLE, description: "Fun", sortOrder: 1, planQuestions: [] },
    { slug: GOAL2_SLUG, title: GOAL2_TITLE, description: "Read", sortOrder: 2, planQuestions: [] },
  ]).onConflictDoNothing();

  [tester] = await db.insert(testers).values({
    phone: "+15551234567", name: "Sam", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: new Date("2026-11-01T15:00:00Z"),
  }).returning() as [Tester];

  [yesMsg] = await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, let's do it! I'll practice Rubik's cube 10 minutes every day",
    createdAt: new Date("2026-11-10T17:55:00Z"),
  }).returning() as [Message];

  await db.insert(testerGoals).values({ testerId: tester.id, goalSlug: GOAL_SLUG, role: "focus" });
  await syncRuleDefaults(db); // Seed the rule defaults
  await copyRulesForTester(db, tester.id);

  const { root } = await ensureRequiredPages(db, tester, NOW);
  const area = await createPage(db, tester.id, { kind: "area", title: "Hobbies", parentId: root.id }, NOW);
  if (!area.ok) throw new Error(area.error);
  const gp = await createPage(db, tester.id, { kind: "goal", title: GOAL_TITLE, parentId: area.value.id }, NOW);
  if (!gp.ok) throw new Error(gp.error);
  goalPage = gp.value;

  [plan1] = await db.insert(plans).values({
    testerId: tester.id, goalSlug: GOAL_SLUG, status: "locked", version: 1,
    step: "Solve the white cross", stepTime: "18:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "video", reason: "Agreed on the call", commitment: "Practice Rubik's cube 10 minutes every day",
    destination: "Solve the cube under 2 minutes", startDate: "2026-11-10",
    lockedAt: new Date("2026-11-10T18:00:00Z"), createdAt: new Date("2026-11-10T18:00:00Z"), updatedAt: new Date("2026-11-10T18:00:00Z"),
  }).returning() as [Plan];

  await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, let's switch to 20 minutes with the timer app",
    createdAt: new Date("2026-12-01T17:55:00Z"),
  });

  [plan2] = await db.insert(plans).values({
    testerId: tester.id, goalSlug: GOAL_SLUG, status: "locked", version: 2,
    step: "Timed practice with the app", stepTime: "18:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "screenshot", reason: "Upgraded to timed practice", minutes: 20,
    commitment: "Practice Rubik's cube 20 minutes every day",
    destination: "Solve the cube under 2 minutes", startDate: "2026-12-01",
    changeKind: "upgrade",
    lockedAt: new Date("2026-12-01T18:00:00Z"), createdAt: new Date("2026-12-01T18:00:00Z"), updatedAt: new Date("2026-12-01T18:00:00Z"),
  }).returning() as [Plan];

  // Fix 4: proofVerdict added to some rows — only "clear" and "plausible" count as logsWithProof.
  for (const [date, status, planId, proof, proofVerdict] of [
    ["2026-11-11", "done", plan1.id, "Solved it!", "clear"] as const,
    ["2026-11-12", "done", plan1.id, "White cross done in 30 seconds", "plausible"] as const,
    ["2026-11-13", "missed", plan1.id, null, null] as const,
    ["2026-11-14", "done_reduced", plan1.id, null, null] as const,
    ["2026-11-15", "done", plan1.id, "Full solve!", null] as const,
    ["2026-12-02", "done", plan2.id, "1:45 on the timer", "unclear"] as const,
    ["2026-12-03", "done", plan2.id, "1:30!", "clear"] as const,
  ] as const) {
    await db.insert(stepDays).values({
      testerId: tester.id, date, status, planId,
      step: "Practice", proofSeen: proof, updatedAt: NOW,
      ...(proof ? { doneAt: new Date(`${date}T19:00:00Z`) } : {}),
      ...(proofVerdict ? { proofVerdict } : {}),
    });
  }
});

// ─── Round-trip ──────────────────────────────────────────────────────────

describe("migration round-trip", () => {
  it("plan versions → commitment + rhythm versions; step_days → steps + migration judgments", async () => {
    const result = await migrateTester(db, tester, optsWithOverride());

    expect(result.skipped).toBe(false);
    expect(result.goalPageAdopted).toBe(true);
    expect(result.commitments).toBe(1);
    expect(result.rhythmVersions).toBe(2);
    expect(result.milestones).toBe(1);
    expect(result.steps).toBe(7);
    expect(result.judgments).toEqual({ kept: 5, partly_kept: 1, missed: 1 });
    expect(result.logs).toBe(5);
    // Fix 4: only clear/plausible count — 2 clear + 1 plausible = 3
    expect(result.logsWithProof).toBe(3);

    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.origin, "migrated")));
    expect(commitment!.text).toContain("Rubik's cube");

    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitment!.id));
    expect(detail!.quotedYes).toContain("let's do it");
    expect(detail!.needsConfirmation).toBeNull();

    const rhythms = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.origin, "migrated")))
      .orderBy(asc(memoryEntries.createdAt));
    expect(rhythms).toHaveLength(2);
    expect(rhythms[0]!.status).toBe("expired");
    expect(rhythms[1]!.status).toBe("open");

    // Fix 3: rhythm text contains only schedule info, not step text
    expect(rhythms[0]!.text).not.toContain("Solve the white cross");
    expect(rhythms[0]!.text).toContain("every weekday");
    expect(rhythms[0]!.text).toContain("around 18:00");
    expect(rhythms[0]!.text).toContain("proof: video");
    expect(rhythms[1]!.text).not.toContain("Timed practice");
    expect(rhythms[1]!.text).toContain("proof: screenshot");
    expect(rhythms[1]!.text).toContain("about 20 minutes");

    // Historical times: rhythm createdAt = plan.lockedAt
    expect(rhythms[0]!.createdAt.getTime()).toBe(plan1.lockedAt!.getTime());
    expect(rhythms[1]!.createdAt.getTime()).toBe(plan2.lockedAt!.getTime());

    const judgments = await db.select().from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "judgment")));
    for (const j of judgments) {
      expect(j.memory_entry_accountability.judgedBy).toBe("migration");
    }

    // Fix 5: streak anchor date is set
    expect(result.streakAnchorDate).toBeTruthy();
  });

  it("upgrade streak is preserved: streakRuns equals computeStreak", async () => {
    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.streakOld).toBe(2);
    expect(result.streakNew).toBe(2);
    // Fix 5: streakMismatch only when new < old; here they're equal so no mismatch
    expect(result.streakMismatch).toBe(false);
  });

  it("quoted yes from last inbound before lockedAt, or needs_confirmation", async () => {
    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.needsConfirmation).toBe(false);
    expect(result.quotedYesSource).toMatch(/^m:/);

    const [tester2] = await db.insert(testers).values({
      phone: "+15559999999", name: "NoYes", phase: "active",
      timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
    }).returning() as [Tester];
    await db.insert(testerGoals).values({ testerId: tester2.id, goalSlug: GOAL_SLUG, role: "focus" });
    await ensureRequiredPages(db, tester2, NOW);
    await db.insert(plans).values({
      testerId: tester2.id, goalSlug: GOAL_SLUG, status: "locked", version: 1,
      step: "Practice", stepTime: "18:00", days: ["mon", "tue", "wed", "thu", "fri"],
      proof: "photo", reason: "Call", lockedAt: new Date("2026-11-01T18:00:00Z"),
      createdAt: NOW, updatedAt: NOW,
    });
    // tester2 has no goal pages (only ensureRequiredPages), so noOverrideOpts is fine
    const result2 = await migrateTester(db, tester2, noOverrideOpts);
    expect(result2.needsConfirmation).toBe(true);
    const [c] = await db.select().from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(eq(memoryEntries.testerId, tester2.id), eq(memoryEntries.type, "commitment")));
    expect(c!.memory_entry_accountability.needsConfirmation).toBe(true);

    // The coach is told, for the commitment and for its rhythm, and each is cleared by a fresh yes through its tool.
    const NO_YES = "⚠ No quoted yes: get a fresh agreement and use";
    const block = () => accountabilityBlock(db, tester2, NOW);
    const refs = Object.fromEntries(await Promise.all((["commitment", "rhythm"] as const).map(async (type) => {
      const [e] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.testerId, tester2.id), eq(memoryEntries.type, type), eq(memoryEntries.status, "open")));
      return [type, entryRef(e!.id)] as const;
    }))) as Record<"commitment" | "rhythm", string>;
    expect(await block()).toContain(`${NO_YES} change_commitment.`);
    expect(await block()).toContain(`${NO_YES} change_rhythm.`);
    expect(await accountabilityBlock(db, tester, NOW)).not.toContain(NO_YES);

    const [fresh] = await db.insert(messages).values({
      direction: "inbound", contactNumber: tester2.phone, content: "yes, practicing every weekday at 6 still works for me", createdAt: new Date(NOW.getTime() + 60_000),
    }).returning() as [Message];
    const LATER = new Date(NOW.getTime() + 120_000);
    const tool = async (name: string, input: Record<string, unknown>) =>
      runTool(db, await loadCoachState(db, tester2, { now: LATER, isFirstText: false }), name, { ...input, quoted_yes: "practicing every weekday at 6 still works", source_message: messageRef(fresh.id) }, LATER);
    expect(await tool("change_commitment", { commitment_id: refs.commitment, text: "Practice the cube every weekday" })).toMatchObject({ ok: true });
    expect(await block()).not.toContain(`${NO_YES} change_commitment.`);
    expect(await block()).toContain(`${NO_YES} change_rhythm.`);
    expect(await tool("change_rhythm", { rhythm_id: refs.rhythm, text: "Practice every weekday at 6 pm; a photo as proof", streak_choice: "carry" })).toMatchObject({ ok: true });
    expect(await block()).not.toContain(NO_YES);
  });
});

// ─── Transaction safety ──────────────────────────────────────────────────

describe("transaction safety", () => {
  it("Fix 1: existing goal pages without --goal-page override → skip with diagnostic info", async () => {
    // The beforeEach already created a goal page. Without an override, migration should skip.
    const before = await db.select({ id: memoryEntries.id }).from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.origin, "migrated")));

    const result = await migrateTester(db, tester, noOverrideOpts);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toContain("--goal-page");
    // Fix 1: diagnostic fields populated
    expect(result.oldGoals.length).toBeGreaterThan(0);
    expect(result.oldGoals[0]!.slug).toBe(GOAL_SLUG);
    expect(result.existingGoalPages.length).toBeGreaterThan(0);
    expect(result.existingGoalPages[0]!.title).toBe(GOAL_TITLE);
    expect(result.existingGoalPages[0]!.parentTitle).toBe("Hobbies");

    // Fix 6: skip report includes old goals and goal pages
    const report = formatReport(result);
    expect(report).toContain("Old goals:");
    expect(report).toContain(GOAL_SLUG);
    expect(report).toContain("Goal pages:");

    const after = await db.select({ id: memoryEntries.id }).from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.origin, "migrated")));
    expect(after.length).toBe(before.length);
  });

  it("a throw during step migration rolls back — nothing written, not marked migrated", async () => {
    // Mock addEntry to throw after the commitment is created but during step migration.
    // The whole transaction should roll back.
    const storeMod = await import("../src/memory/store.js");
    let callCount = 0;
    const original = storeMod.addEntry;
    const spy = vi.spyOn(storeMod, "addEntry").mockImplementation(async (...args) => {
      callCount++;
      // Let the first few calls through (commitment, rhythms, milestone), then throw on a step.
      if (callCount > 6) throw new Error("simulated step failure");
      return original(...args);
    });

    try {
      await expect(migrateTester(db, tester, optsWithOverride())).rejects.toThrow("simulated step failure");
    } finally {
      spy.mockRestore();
    }

    // Nothing was written — the transaction rolled back.
    expect(await isMigrated(db, tester.id)).toBe(false);
    const migrated = await db.select({ id: memoryEntries.id }).from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.origin, "migrated")));
    expect(migrated).toHaveLength(0);
  });
});

// ─── Dropped goal ────────────────────────────────────────────────────────

describe("dropped goal", () => {
  it("a dropped goal creates commitment and rhythm as dropped, with no steps or needs", async () => {
    await db.update(testerGoals).set({ role: "dropped" }).where(eq(testerGoals.testerId, tester.id));
    const result = await migrateTester(db, tester, optsWithOverride());

    expect(result.commitments).toBe(1);
    expect(result.rhythmVersions).toBe(2);
    expect(result.steps).toBe(0);
    expect(result.judgments).toEqual({ kept: 0, partly_kept: 0, missed: 0 });

    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.origin, "migrated")));
    expect(commitment!.status).toBe("dropped");

    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitment!.id));
    expect(detail!.endedReason).toBe("dropped");

    const rhythms = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm")));
    for (const r of rhythms) expect(r.status).toBe("dropped");
  });
});

// ─── Rules and pointers ─────────────────────────────────────────────────

describe("rules and pointers", () => {
  it("step-relative seeded rules become relative_rhythm, unscoped; day semantics set", async () => {
    // A tester from before the new rule shapes (defaults version 1, or a rule they customized, which the
    // defaults sync leaves alone): unscoped, clock, step_days/rest_days, no day semantics.
    await db.update(rules).set({ windowType: "clock", daySemantics: null }).where(eq(rules.testerId, tester.id));
    const before = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));
    const kickoffBefore = before.find((r) => r.title === "kickoff");
    expect(kickoffBefore).toBeDefined();
    expect(kickoffBefore!.scope).toBeNull();
    expect(kickoffBefore!.windowType).toBe("clock");

    const result = await migrateTester(db, tester, optsWithOverride());
    // kickoff, checkin, followup: step-relative ends → relative_rhythm
    // rest_day: clock ends, but days "rest_days" → daySemantics set
    expect(result.rulesReScoped).toBeGreaterThanOrEqual(4);

    const after = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));

    const kickoff = after.find((r) => r.title === "kickoff")!;
    expect(kickoff.windowType).toBe("relative_rhythm");
    expect(kickoff.scope).toBeNull(); // unscoped — applies to all steps
    expect(kickoff.daySemantics).toBe("rhythm_applies");

    const checkin = after.find((r) => r.title === "checkin")!;
    expect(checkin.windowType).toBe("relative_rhythm");
    expect(checkin.scope).toBeNull();

    const restDay = after.find((r) => r.title === "rest_day")!;
    expect(restDay.windowType).toBe("clock"); // {wake, wake_plus_180} — no step-relative ends
    expect(restDay.daySemantics).toBe("rhythm_doesnt");
    expect(restDay.scope).toBeNull();

    // week_lookback: {from:"18:00", to:"day_end"}, days:["sun"] — pure clock, unchanged
    const lookback = after.find((r) => r.title === "week_lookback")!;
    expect(lookback.windowType).toBe("clock");
    expect(lookback.scope).toBeNull();
    expect(lookback.daySemantics).toBeNull();
  });

  it("pending schedule pointers from plans are rewritten to memory entries", async () => {
    const tooLate = new Date(NOW.getTime() + 2 * 60 * 60_000);
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: NOW, tooLateAt: tooLate, purpose: "Kickoff",
      why: "Morning text", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    await db.insert(schedulePointers).values({
      entryId: entry!.id, kind: "plan", ref: plan1.id,
    });

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.pointersRewritten).toBeGreaterThan(0);

    const [ptr] = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry!.id));
    expect(ptr!.kind).toBe("memory_entry");
  });
});

// ─── Planner entry cancellation ─────────────────────────────────────────

describe("planner entry cancellation", () => {
  it("pending planner entries are cancelled; coach entries stay pending", async () => {
    const tooLate = new Date(NOW.getTime() + 2 * 60 * 60_000);

    // 2 planner entries
    const [plannerEntry1] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: NOW, tooLateAt: tooLate, purpose: "Kickoff",
      why: "Morning text", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    await db.insert(schedulePointers).values({ entryId: plannerEntry1!.id, kind: "plan", ref: plan1.id });

    const [plannerEntry2] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: new Date(NOW.getTime() + 60_000), tooLateAt: tooLate, purpose: "Check-in",
      why: "Evening text", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();
    await db.insert(schedulePointers).values({ entryId: plannerEntry2!.id, kind: "plan", ref: plan2.id });

    // 1 coach entry
    const [coachEntry] = await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: new Date(NOW.getTime() + 120_000), tooLateAt: tooLate, purpose: "Follow-up",
      why: "Coach follow-up", createdBy: "coach", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    }).returning();

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.plannerEntriesCancelled).toBe(2);

    // Both planner entries cancelled
    const [pe1] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, plannerEntry1!.id));
    expect(pe1!.status).toBe("cancelled");
    const [pe2] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, plannerEntry2!.id));
    expect(pe2!.status).toBe("cancelled");

    // Coach entry still pending
    const [ce] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.id, coachEntry!.id));
    expect(ce!.status).toBe("pending");

    // Schedule events logged for cancelled entries
    const events = await db.select().from(scheduleEvents)
      .where(eq(scheduleEvents.kind, "cancelled"));
    const cancelledIds = events.map((e) => e.entryId);
    expect(cancelledIds).toContain(plannerEntry1!.id);
    expect(cancelledIds).toContain(plannerEntry2!.id);

    // Report shows the count
    const report = formatReport(result);
    expect(report).toContain("Planner entries cancelled: 2");
  });
});

// ─── Idempotent ──────────────────────────────────────────────────────────

describe("idempotent", () => {
  it("running migrate twice is a no-op the second time", async () => {
    const first = await migrateTester(db, tester, optsWithOverride());
    expect(first.skipped).toBe(false);
    const second = await migrateTester(db, tester, optsWithOverride());
    expect(second.skipped).toBe(true);
    expect(second.skipReason).toBe("already migrated");
  });
});

// ─── Dry run ─────────────────────────────────────────────────────────────

describe("dry run", () => {
  it("equals the apply report and writes nothing", async () => {
    const before = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const dryResult = await migrateTester(db, tester, dryOptsWithOverride());

    expect(dryResult.skipped).toBe(false);
    expect(dryResult.commitments).toBe(1);
    expect(dryResult.steps).toBe(7);
    expect(dryResult.streakNew).toBe(2);
    expect(dryResult.streakMismatch).toBe(false);

    const after = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(after.length).toBe(before.length);
    expect(await isMigrated(db, tester.id)).toBe(false);

    const report = formatReport(dryResult);
    expect(report).toContain("adopted");

    const applyResult = await migrateTester(db, tester, optsWithOverride());
    expect(applyResult.commitments).toBe(dryResult.commitments);
    expect(applyResult.steps).toBe(dryResult.steps);
    expect(applyResult.streakOld).toBe(dryResult.streakOld);
    expect(applyResult.streakNew).toBe(dryResult.streakNew);
  });
});

// ─── Fix 1: goal matching with zero pages → creates ─────────────────────

describe("Fix 1: goal matching", () => {
  it("creates a goal page when tester has zero existing goal pages", async () => {
    // Remove the goal page created by beforeEach
    await db.delete(memoryPages).where(eq(memoryPages.id, goalPage.id));

    const result = await migrateTester(db, tester, noOverrideOpts);
    expect(result.skipped).toBe(false);
    expect(result.goalPageCreated).toBe(true);
    expect(result.goalPageAdopted).toBe(false);
  });
});

// ─── Fix 2: commitment text ─────────────────────────────────────────────

describe("Fix 2: commitment text fallback", () => {
  it("uses goal page title + destination when plan.commitment is null", async () => {
    // Clear the commitment field on both plans
    await db.update(plans).set({ commitment: null }).where(eq(plans.testerId, tester.id));

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);
    // Fix 2: commitment text should contain goal title, not step text
    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.origin, "migrated")));
    expect(commitment!.text).toContain(GOAL_TITLE);
    expect(commitment!.text).toContain("Solve the cube under 2 minutes");
    // Should NOT contain the step text
    expect(commitment!.text).not.toContain("Solve the white cross");
    expect(result.commitmentText).toContain(GOAL_TITLE);
  });
});

// ─── Fix 5: streak anchoring ────────────────────────────────────────────

describe("Fix 5: streak anchoring", () => {
  it("new >= old is not a mismatch; anchor date is set", async () => {
    const result = await migrateTester(db, tester, optsWithOverride());
    // The new system is more lenient (partly_kept counts), so new >= old
    expect(result.streakNew).toBeGreaterThanOrEqual(result.streakOld);
    expect(result.streakMismatch).toBe(false);
    expect(result.streakAnchorDate).toBeTruthy();

    // Fix 5: check the first rhythm version has the anchor in its reason
    const rhythms = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.origin, "migrated")))
      .orderBy(asc(memoryEntries.createdAt));
    const [firstDetail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, rhythms[0]!.id));
    expect(firstDetail!.streakChoiceReason).toContain("anchor:");
  });
});

// ─── Fix 7: takeaways ──────────────────────────────────────────────────

describe("Fix 7: takeaways migration", () => {
  it("takeaway rows become note entries on the goal page", async () => {
    // Insert synthetic takeaway rows
    await db.insert(takeaways).values([
      { testerId: tester.id, goalSlug: GOAL_SLUG, day: "2026-11-12", text: "Timing matters for the cross", evidence: "explained", createdAt: new Date("2026-11-12T20:00:00Z") },
      { testerId: tester.id, goalSlug: GOAL_SLUG, day: "2026-11-15", text: "Finger tricks speed it up", evidence: "applied", createdAt: new Date("2026-11-15T20:00:00Z") },
    ]);

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);
    expect(result.takeawaysMigrated).toBe(2);

    // Verify note entries were created on the goal page
    const notes = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.origin, "migrated")));
    expect(notes).toHaveLength(2);
    expect(notes.some((n) => n.text.includes("Takeaway (explained): Timing matters for the cross"))).toBe(true);
    expect(notes.some((n) => n.text.includes("Takeaway (applied): Finger tricks speed it up"))).toBe(true);
    // Each should be on the goal page
    for (const n of notes) expect(n.pageId).toBe(goalPage.id);

    // Report mentions takeaways
    const report = formatReport(result);
    expect(report).toContain("Takeaways migrated: 2");
  });
});

describe("result→log status constraint", () => {
  it("converting a result entry with status=current to log satisfies the type_status_check", async () => {
    // Create a result entry on the goal page (status "current", with a value so it converts to log)
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "result",
      text: "31 practice questions completed", value: "31", unit: "questions",
      when: "2026-12-07", origin: "stated",
    }, new Date("2026-12-07T20:00:00Z"));

    // Also create one without value/unit (converts to fact, should stay current)
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "result",
      text: "Practiced with the timer app", when: "2026-12-08", origin: "stated",
    }, new Date("2026-12-08T20:00:00Z"));

    // Run the real migration (not dry-run) — this would throw if the constraint is violated
    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);
    expect(result.resultsStandalone).toBe(1);
    expect(result.resultsConverted.toFacts).toBe(1);

    // Verify the converted log has status "done" (not "current")
    const [log] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "log"),
        eq(memoryEntries.text, "31 practice questions completed")));
    expect(log!.status).toBe("done");

    // Verify the converted fact kept status "current"
    const [fact] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "fact"),
        eq(memoryEntries.text, "Practiced with the timer app")));
    expect(fact!.status).toBe("current");
  });
});

// ─── Fix 1 (new): commitment text never uses plan.commitment ───────────

describe("Fix 1: commitment text never uses plan.commitment as text", () => {
  it("plan.commitment = 'Yes' produces goal title + destination, not 'Yes'", async () => {
    // Set plan.commitment to a bare agreement word
    await db.update(plans).set({ commitment: "Yes" }).where(eq(plans.testerId, tester.id));

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);

    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.origin, "migrated")));
    // Should NOT be "Yes"
    expect(commitment!.text).not.toBe("Yes");
    // Should contain the goal page title
    expect(commitment!.text).toContain(GOAL_TITLE);
    // Should contain the destination
    expect(commitment!.text).toContain("Solve the cube under 2 minutes");
  });
});

// ─── Fix 2 (new): streak anchor via computeStreak ──────────────────────

describe("Fix 2: streak anchor date", () => {
  it("computeStreak respects streakAnchorDate; without it returns the full run", async () => {
    // Create a fresh tester "Alex" with migrated data directly (not through migrateTester).
    const [alex] = await db.insert(testers).values({
      phone: "+15550009999", name: "Alex", phase: "active",
      timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
    }).returning() as [Tester];

    const { root } = await ensureRequiredPages(db, alex, NOW);
    const area = await createPage(db, alex.id, { kind: "area", title: "Goals", parentId: root.id }, NOW);
    if (!area.ok) throw new Error(area.error);
    const gp = await createPage(db, alex.id, { kind: "goal", title: "Fun skill", parentId: area.value.id }, NOW);
    if (!gp.ok) throw new Error(gp.error);
    const alexGoalPage = gp.value;

    // Create a commitment
    const commitEntry = await addEntry(db, {
      pageId: alexGoalPage.id, testerId: alex.id, type: "commitment",
      text: "Fun skill: get good", origin: "migrated",
    }, new Date("2026-12-01T12:00:00Z"));

    // Create a rhythm version with streakAnchorDate = 2026-12-12
    const rhythmEntry = await addEntry(db, {
      pageId: alexGoalPage.id, testerId: alex.id, type: "rhythm",
      text: "every day around 18:00", origin: "migrated",
    }, new Date("2026-12-01T12:00:00Z"));

    const { addAccountabilityDetail: addDetail } = await import("../src/memory/store.js");
    await addDetail(db, commitEntry.id, alex.id, { routeVersion: 0 });
    await addDetail(db, rhythmEntry.id, alex.id, {
      servesCommitments: [commitEntry.id],
      streakChoice: "carry",
      streakAnchorDate: "2026-12-12",
    });

    // Create steps + judgments for 12-07 through 12-12.
    // Verdicts: kept, kept, kept, partly_kept, partly_kept, kept
    const verdicts: Array<[string, "kept" | "partly_kept" | "missed"]> = [
      ["2026-12-07", "kept"],
      ["2026-12-08", "kept"],
      ["2026-12-09", "kept"],
      ["2026-12-10", "partly_kept"],
      ["2026-12-11", "partly_kept"],
      ["2026-12-12", "kept"],
    ];
    for (const [date, verdict] of verdicts) {
      const stepTime = new Date(`${date}T12:00:00Z`);
      const stepEntry = await addEntry(db, {
        pageId: alexGoalPage.id, testerId: alex.id, type: "step",
        text: "Practice", when: date, origin: "migrated",
      }, stepTime);
      await addDetail(db, stepEntry.id, alex.id, {
        commitmentId: commitEntry.id, period: "day", rhythmVersionId: rhythmEntry.id,
      });
      const judgmentEntry = await addEntry(db, {
        pageId: alexGoalPage.id, testerId: alex.id, type: "judgment",
        text: `${verdict}: migrated`, origin: "migrated",
      }, stepTime);
      await addDetail(db, judgmentEntry.id, alex.id, {
        judgmentStepId: stepEntry.id, verdict, verdictReason: "migrated", judgedBy: "migration",
      });
      await db.update(memoryEntries).set({ status: "done" }).where(eq(memoryEntries.id, stepEntry.id));
    }

    // With anchor at 12-12, only that day counts → streak 1.
    const streakAnchored = await computeStreak(db, alexGoalPage.id, "2026-12-12", "America/New_York");
    expect(streakAnchored).not.toBeNull();
    expect(streakAnchored!.length).toBe(1);

    // Remove the anchor → all 6 days count (no "missed" anywhere), streak 6.
    await db.update(memoryEntryAccountability).set({ streakAnchorDate: null })
      .where(eq(memoryEntryAccountability.entryId, rhythmEntry.id));
    const streakNoAnchor = await computeStreak(db, alexGoalPage.id, "2026-12-12", "America/New_York");
    expect(streakNoAnchor).not.toBeNull();
    expect(streakNoAnchor!.length).toBe(6);
  });
});

// ─── Fix 3 (new): duplicate logs ──────────────────────────────────────

describe("Fix 3: duplicate logs merged", () => {
  it("result entry on same date as step_day proof merges into the step log", async () => {
    // The beforeEach has a step_day on 2026-11-11 with proofSeen = "Solved it!".
    // Add a result entry on the same date with amount data.
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "result",
      text: "5 solves completed", value: "5", unit: "solves",
      when: "2026-11-11", origin: "stated",
    }, new Date("2026-11-11T20:00:00Z"));

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);

    // Should have merged the result into the step log, not created a second log.
    const logsOnDate = await db.select().from(memoryEntries)
      .where(and(
        eq(memoryEntries.testerId, tester.id),
        eq(memoryEntries.pageId, goalPage.id),
        eq(memoryEntries.type, "log"),
        eq(memoryEntries.when, "2026-11-11"),
      ));
    expect(logsOnDate).toHaveLength(1);

    // The single log has the step linkage (from migrateStepDay)
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, logsOnDate[0]!.id));
    expect(detail!.stepId).toBeTruthy();
    // AND the amount data (merged from the result)
    expect(detail!.amountLabel).toBe("solves");
    expect(detail!.amountValue).toBe("5");

    // Report reflects the merge
    expect(result.resultsMergedIntoStepLogs).toBe(1);
    const report = formatReport(result);
    expect(report).toContain("merged into step logs");
  });
});

// ─── Adopted page title in report ──────────────────────────────────────

describe("adopted page title in report", () => {
  it("report shows adopted page title alongside old goal title", async () => {
    // The beforeEach creates goalPage titled GOAL_TITLE and testerGoal with GOAL_SLUG.
    // Rename the goal page to something different from the catalog goal title.
    await db.update(memoryPages).set({ title: "CPA AUD exam" }).where(eq(memoryPages.id, goalPage.id));

    const result = await migrateTester(db, tester, optsWithOverride());
    expect(result.skipped).toBe(false);
    expect(result.goalPageAdopted).toBe(true);
    expect(result.adoptedPageTitle).toBe("CPA AUD exam");

    const report = formatReport(result);
    expect(report).toContain('adopted "CPA AUD exam"');
    expect(report).toContain(`(old goal: ${GOAL_TITLE})`);
  });
});
