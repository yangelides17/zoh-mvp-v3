/**
 * #445 (layer 5a): migration from old plan/step_day system to accountability.
 * All people and goals are invented.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  goals,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  plans,
  stepDays,
  stepDesigns,
  testers,
  testerGoals,
  type MemoryPage,
  type Message,
  type Plan,
  type Tester,
} from "../src/db/schema.js";
import { ensureRequiredPages, createPage } from "../src/memory/store.js";
import { computeStreak } from "../src/memory/views.js";
import { isMigrated, migrateTester, formatReport, type MigrateOptions } from "../src/migration/migrate.js";
import { makeDb } from "./helpers.js";

const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");
const GOAL_SLUG = "fun_skill";
// The seeded goal title from the migration; must match what's in drizzle/0011_starters.sql
const GOAL_TITLE = "Learn a fun skill (Rubik's cube, card trick, play a song, drawing)";

let db: Db;
let tester: Tester;
let yesMsg: Message;
let goalPage: MemoryPage;

const opts: MigrateOptions = { dryRun: false, goalPageOverrides: new Map() };
const dryOpts: MigrateOptions = { dryRun: true, goalPageOverrides: new Map() };

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;

  // Seed the goal
  await db.insert(goals).values({ slug: GOAL_SLUG, title: GOAL_TITLE, description: "Learn something fun", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();

  // Create a tester with old-system data
  [tester] = await db.insert(testers).values({
    phone: "+15551234567", name: "Sam", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: new Date("2026-11-01T15:00:00Z"),
  }).returning() as [Tester];

  // The yes message (inbound, before the plan lock)
  [yesMsg] = await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, let's do it! I'll practice Rubik's cube 10 minutes every day",
    createdAt: new Date("2026-11-10T17:55:00Z"),
  }).returning() as [Message];

  // A tester_goal
  await db.insert(testerGoals).values({ testerId: tester.id, goalSlug: GOAL_SLUG, role: "focus" });

  // Required pages
  const { root } = await ensureRequiredPages(db, tester, NOW);
  // A goal page that matches the goal title
  const area = await createPage(db, tester.id, { kind: "area", title: "Hobbies", parentId: root.id }, NOW);
  if (!area.ok) throw new Error(area.error);
  const gp = await createPage(db, tester.id, { kind: "goal", title: GOAL_TITLE, parentId: area.value.id }, NOW);
  if (!gp.ok) throw new Error(gp.error);
  goalPage = gp.value;

  // Two locked plan versions (version 1 → version 2 with a change)
  const [plan1] = await db.insert(plans).values({
    testerId: tester.id, goalSlug: GOAL_SLUG, status: "locked", version: 1,
    step: "Solve the white cross", stepTime: "18:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "video", reason: "Agreed on the call", commitment: "Practice Rubik's cube 10 minutes every day",
    destination: "Solve the cube under 2 minutes", startDate: "2026-11-10",
    lockedAt: new Date("2026-11-10T18:00:00Z"), createdAt: new Date("2026-11-10T18:00:00Z"), updatedAt: new Date("2026-11-10T18:00:00Z"),
  }).returning() as [Plan];

  const [yesMsg2] = await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, let's switch to 20 minutes with the timer app",
    createdAt: new Date("2026-12-01T17:55:00Z"),
  }).returning() as [Message];

  const [plan2] = await db.insert(plans).values({
    testerId: tester.id, goalSlug: GOAL_SLUG, status: "locked", version: 2,
    step: "Timed practice with the app", stepTime: "18:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "screenshot", reason: "Upgraded to timed practice", minutes: 20,
    commitment: "Practice Rubik's cube 20 minutes every day",
    destination: "Solve the cube under 2 minutes", startDate: "2026-12-01",
    changeKind: "upgrade",
    lockedAt: new Date("2026-12-01T18:00:00Z"), createdAt: new Date("2026-12-01T18:00:00Z"), updatedAt: new Date("2026-12-01T18:00:00Z"),
  }).returning() as [Plan];

  // Step days: 3 done, 1 missed, 1 done_reduced on plan 1; 2 done on plan 2
  for (const [date, status, planId, proof] of [
    ["2026-11-11", "done", plan1.id, "Solved it!"] as const,
    ["2026-11-12", "done", plan1.id, "White cross done in 30 seconds"] as const,
    ["2026-11-13", "missed", plan1.id, null] as const,
    ["2026-11-14", "done_reduced", plan1.id, null] as const,
    ["2026-11-15", "done", plan1.id, "Full solve!"] as const,
    ["2026-12-02", "done", plan2.id, "1:45 on the timer"] as const,
    ["2026-12-03", "done", plan2.id, "1:30!"] as const,
  ] as const) {
    await db.insert(stepDays).values({
      testerId: tester.id, date, status, planId,
      step: "Practice", proofSeen: proof, updatedAt: NOW,
    });
  }
});

describe("migration round-trip", () => {
  it("plan versions become a commitment + rhythm versions; step_days become steps + migration judgments", async () => {
    const result = await migrateTester(db, tester, opts);

    expect(result.skipped).toBe(false);
    expect(result.goalPageAdopted).toBe(true);
    expect(result.commitments).toBe(1);
    expect(result.rhythmVersions).toBe(2);
    expect(result.milestones).toBe(1);
    expect(result.steps).toBe(7);
    expect(result.judgments).toEqual({ kept: 5, partly_kept: 1, missed: 1 });
    expect(result.logs).toBe(5); // 5 step_days with proofSeen
    expect(result.logsWithProof).toBe(5);

    // Commitment was created with the right text
    const [commitment] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.origin, "migrated")));
    expect(commitment).toBeDefined();
    expect(commitment!.text).toContain("Rubik's cube");

    // The commitment's detail has the quoted yes from the inbound message
    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitment!.id));
    expect(detail!.quotedYes).toContain("let's do it");
    expect(detail!.needsConfirmation).toBeNull();

    // Two rhythm versions exist (first open, via replace chain)
    const rhythms = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.origin, "migrated")))
      .orderBy(asc(memoryEntries.createdAt));
    expect(rhythms).toHaveLength(2);
    expect(rhythms[0]!.status).toBe("expired"); // first version
    expect(rhythms[1]!.status).toBe("open"); // current version
    expect(rhythms[1]!.text).toContain("Timed practice");

    // The first rhythm has streakChoice "carry", the second "restart" (upgrade)
    const [rv1] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, rhythms[0]!.id));
    const [rv2] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, rhythms[1]!.id));
    expect(rv1!.streakChoice).toBe("carry");
    expect(rv2!.streakChoice).toBe("restart");

    // All judgments are judgedBy "migration"
    const judgments = await db.select().from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "judgment")));
    for (const j of judgments) {
      expect(j.memory_entry_accountability.judgedBy).toBe("migration");
      expect(j.memory_entry_accountability.verdictReason).toMatch(/^migrated from step_day/);
    }

    // The milestone was created from plan.destination
    const milestones = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "milestone")));
    expect(milestones).toHaveLength(1);
    expect(milestones[0]!.text).toBe("Solve the cube under 2 minutes");
  });

  it("quoted yes comes from the last inbound message before lockedAt, or needs_confirmation", async () => {
    // The first plan's yes message is at 17:55, lockedAt is 18:00 — within 30 min.
    const result = await migrateTester(db, tester, opts);
    expect(result.needsConfirmation).toBe(false);
    expect(result.quotedYesSource).toMatch(/^m:/);

    // Now test a tester with no message near lockedAt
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
    const result2 = await migrateTester(db, tester2, opts);
    expect(result2.needsConfirmation).toBe(true);
    // The commitment has needs_confirmation
    const [c] = await db.select().from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(eq(memoryEntries.testerId, tester2.id), eq(memoryEntries.type, "commitment")));
    expect(c!.memory_entry_accountability.needsConfirmation).toBe(true);
    expect(c!.memory_entry_accountability.quotedYes).toBeNull();
  });

  it("streak recompute runs and reports, old streak is computed from step_days", async () => {
    const result = await migrateTester(db, tester, opts);
    // The old streak: plan 2 has 2 done days (carry was broken by the upgrade).
    expect(result.streakOld).toBe(2);
    // The new streak is computed from migrated judgments.
    // A mismatch is flagged (the report shows both values for founder review).
    expect(typeof result.streakMismatch).toBe("boolean");
  });
});

describe("idempotent", () => {
  it("running migrate twice on the same tester is a no-op the second time", async () => {
    const first = await migrateTester(db, tester, opts);
    expect(first.skipped).toBe(false);

    const second = await migrateTester(db, tester, opts);
    expect(second.skipped).toBe(true);
    expect(second.skipReason).toBe("already migrated");
  });
});

describe("dry run", () => {
  it("writes nothing to the database", async () => {
    const before = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    const result = await migrateTester(db, tester, dryOpts);

    expect(result.skipped).toBe(false);
    expect(result.commitments).toBe(1);
    expect(result.steps).toBe(7);

    const after = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.testerId, tester.id));
    expect(after.length).toBe(before.length);

    // The report formats cleanly
    const report = formatReport(result);
    expect(report).toContain("adopted");
    expect(report).toContain("Commitment");
  });
});
