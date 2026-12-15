/**
 * --no-planning flag on rebuild-cli: when set, the planning pass is skipped entirely.
 * No planner_runs, planner_briefs, goal_proposals or planner schedule entries are written.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { count, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  goalProposals,
  goals,
  memoryEntries,
  memoryPages,
  messages,
  plannerBriefs,
  plannerRuns,
  scheduleEntries,
  testers,
  type Tester,
} from "../src/db/schema.js";
import { ensureRequiredPages, createPage, addEntry } from "../src/memory/store.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { makeDb } from "./helpers.js";
import { postRebuildCleanup } from "../src/memory/rebuild-cleanup.js";

const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");
let db: Db;
let tester: Tester;

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;

  await db.insert(goals).values({ slug: "fun_skill", title: "Learn a fun skill", description: "Fun", sortOrder: 1, planQuestions: [] }).onConflictDoNothing();

  [tester] = await db.insert(testers).values({
    phone: "+15551234567", name: "Sam", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: new Date("2026-11-01T15:00:00Z"),
  }).returning() as [Tester];

  // A recent inbound message so isTesterActiveForPlanner would return true
  await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Hey", createdAt: new Date(NOW.getTime() - 60_000),
  });

  await syncRuleDefaults(db);
  await copyRulesForTester(db, tester.id);

  // Set up memory so the tester has goal pages (the planning pass would read them)
  const { root } = await ensureRequiredPages(db, tester, NOW);
  const area = await createPage(db, tester.id, { kind: "area", title: "Hobbies", parentId: root.id }, NOW);
  if (!area.ok) throw new Error(area.error);
  const gp = await createPage(db, tester.id, { kind: "goal", title: "Learn a fun skill", parentId: area.value.id }, NOW);
  if (!gp.ok) throw new Error(gp.error);
});

describe("--no-planning flag", () => {
  it("skips the planning pass: no planner_runs, planner_briefs, goal_proposals, or planner schedule entries", async () => {
    // Run with skipPlanning = true; apiKey is set so the planner *would* run otherwise
    await postRebuildCleanup(db, tester, NOW, "fake-api-key", true);

    const [runs] = await db.select({ n: count() }).from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs!.n).toBe(0);

    const [briefs] = await db.select({ n: count() }).from(plannerBriefs).where(eq(plannerBriefs.testerId, tester.id));
    expect(briefs!.n).toBe(0);

    const [proposals] = await db.select({ n: count() }).from(goalProposals).where(eq(goalProposals.testerId, tester.id));
    expect(proposals!.n).toBe(0);

    // The only schedule entries should be none (the planning pass creates them for wake-ups)
    const [entries] = await db.select({ n: count() }).from(scheduleEntries)
      .where(eq(scheduleEntries.testerId, tester.id));
    expect(entries!.n).toBe(0);
  });
});
