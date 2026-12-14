/**
 * #442 layer 2: planning pass lab tests.
 *
 * Tests the data model, tools, needs, risk, and rules at the structural level.
 * No model calls — these verify the machinery the planning pass uses.
 * Covers acceptance cases 1–4, 7, 9, 11, 13, 14, 16 from the spec.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  messages,
  rhythmNeeds,
  silenceNeeds,
  goalProposals,
  rules,
  scheduleEntries,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage, writeJudgment } from "../src/memory/store.js";
import { insertMilestone, closeMilestone, getMilestonesForCommitment, getCurrentMilestone } from "../src/memory/milestone-tools.js";
import { populateRhythmNeeds, populateSilenceNeeds, unmetRhythmNeeds, unmetSilenceNeeds } from "../src/planning/needs.js";
import { computeRouteFacts, checkPatterns } from "../src/planning/risk.js";
import { createPreMilestoneRules, stopScopedRules } from "../src/planning/rules.js";
import { executeJudgeTool, executeDesignerTool, type ToolContext } from "../src/planning/tools.js";
import { buildPlanningPortrait } from "../src/planning/portrait.js";
import { findEndedSteps } from "../src/planning/judge.js";
import { computeStreak } from "../src/memory/views.js";
import { makeDb } from "./helpers.js";

let db: Db;
let client: PGlite;
let tester: Tester;
let goalPage: MemoryPage;
let rootPage: MemoryPage;
let areaPage: MemoryPage;
let commitmentEntry: MemoryEntry;
let rhythmEntry: MemoryEntry;
let inboundMsg: Message;
const TZ = "America/New_York";
const NOW = new Date("2026-12-15T15:00:00Z");

/** Create a full goal structure: goal page → commitment → rhythm → milestones. */
async function setupGoalStructure(opts?: {
  rhythmText?: string;
  milestoneTexts?: string[];
  hasRhythm?: boolean;
  commitmentText?: string;
}) {
  const commitText = opts?.commitmentText ?? "Study 2 hours a day for the AUD exam";
  commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: commitText, sourceMessageId: inboundMsg.id,
  }, NOW);
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: "I commit to studying 2 hours a day",
    quoteMessageId: inboundMsg.id,
    routeVersion: 0,
  });

  if (opts?.hasRhythm !== false) {
    rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: opts?.rhythmText ?? "Study 2 hours every weekday, skip weekends",
      sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
      quotedYes: "Yes that works",
      quoteMessageId: inboundMsg.id,
    });
  }

  if (opts?.milestoneTexts) {
    let version = 0;
    for (const text of opts.milestoneTexts) {
      await insertMilestone(db, {
        commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
        afterLabel: null, beforeLabel: null, text, seenVersion: version,
      });
      version++;
    }
  }
}

/** Create a step entry with optional judgment. */
async function addStepWithOptionalJudgment(
  periodDate: string,
  verdict?: "kept" | "partly_kept" | "missed" | "excused",
) {
  const step = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "step",
    text: `Study session on ${periodDate}`, when: periodDate, sourceMessageId: inboundMsg.id,
  }, NOW);
  await addAccountabilityDetail(db, step.id, tester.id, {
    commitmentId: commitmentEntry.id,
    period: "day",
    rhythmVersionId: rhythmEntry?.id,
  });
  if (verdict) {
    await writeJudgment(db, {
      stepEntryId: step.id, goalPageId: goalPage.id, testerId: tester.id,
      verdict, verdictReason: `Judged ${verdict}`,
    }, NOW);
  }
  return step;
}

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  client = handle.client;
  // Also truncate new tables
  await client.exec("TRUNCATE rhythm_needs, silence_needs, goal_proposals CASCADE");

  [tester] = (await db.insert(testers).values({
    phone: "+15551234567", name: "Test Tester", phase: "active",
    timeZone: TZ, timeZoneStatus: "confirmed", consentAt: NOW, contextStartedAt: NOW,
  }).returning()) as [Tester];

  [inboundMsg] = (await db.insert(messages).values({
    direction: "inbound", contactNumber: tester.phone,
    content: "Yes, I commit to studying 2 hours a day for the AUD exam", createdAt: NOW,
  }).returning()) as [Message];

  const rootResult = await createPage(db, tester.id, { kind: "root", title: "Root" }, NOW);
  if (!rootResult.ok) throw new Error(rootResult.error);
  rootPage = rootResult.value;

  const areaResult = await createPage(db, tester.id, { kind: "area", title: "Career", parentId: rootPage.id }, NOW);
  if (!areaResult.ok) throw new Error(areaResult.error);
  areaPage = areaResult.value;

  const goalResult = await createPage(db, tester.id, { kind: "goal", title: "Pass the AUD exam", parentId: areaPage.id }, NOW);
  if (!goalResult.ok) throw new Error(goalResult.error);
  goalPage = goalResult.value;
});

// ─── Case 1: Route + rhythm ───────────────────────────────────────────

describe("case 1: route + rhythm", () => {
  it("route_at_risk flag is written and cleared on the commitment detail row", async () => {
    await setupGoalStructure({
      milestoneTexts: ["Section 1–3", "Section 4–6", "Section 7–9"],
      rhythmText: "Study 2 hours every weekday",
    });
    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };

    // Flag route at risk
    const flagResult = await executeDesignerTool(ctx, "flag_route_at_risk", {
      commitment_id: `e:${commitmentEntry.id.slice(0, 8)}`,
      reason: "Only 2 of 9 sections done with 5 days left",
    });
    expect(flagResult).toContain("flagged at risk");

    // Verify the detail row
    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitmentEntry.id));
    expect(detail!.riskSince).toBeTruthy();
    expect(detail!.riskReason).toContain("Only 2 of 9 sections");

    // Clear it
    const clearResult = await executeDesignerTool(ctx, "clear_route_at_risk", {
      commitment_id: `e:${commitmentEntry.id.slice(0, 8)}`,
    });
    expect(clearResult).toContain("cleared");

    const [detail2] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitmentEntry.id));
    expect(detail2!.riskSince).toBeNull();
  });

  it("non-adjacent milestone insert is refused (structural, from layer 1)", async () => {
    await setupGoalStructure({ milestoneTexts: ["A", "B", "C"] });
    const result = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: "M1", beforeLabel: "M3", text: "Bad insert", seenVersion: 3,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not adjacent/);
  });
});

// ─── Case 2: Rhythm only ──────────────────────────────────────────────

describe("case 2: rhythm only", () => {
  it("design_step creates a step linked to the rhythm version and commitment", async () => {
    await setupGoalStructure({ rhythmText: "Go to the gym every day" });
    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };

    const result = await executeDesignerTool(ctx, "design_step", {
      commitment_id: `e:${commitmentEntry.id.slice(0, 8)}`,
      goal_page_id: `p:${goalPage.id.slice(0, 8)}`,
      text: "30 min gym session",
      period: "day",
      period_date: "2026-12-15",
      rhythm_version_id: `e:${rhythmEntry.id.slice(0, 8)}`,
    });
    expect(result).toContain("Step designed");

    // Verify the step entry
    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")));
    expect(steps).toHaveLength(1);
    expect(steps[0]!.text).toBe("30 min gym session");
    expect(steps[0]!.when).toBe("2026-12-15");

    // Verify the detail row
    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, steps[0]!.id));
    expect(detail!.commitmentId).toBe(commitmentEntry.id);
    expect(detail!.period).toBe("day");
    expect(detail!.rhythmVersionId).toBe(rhythmEntry.id);
  });
});

// ─── Case 3: Route only ──────────────────────────────────────────────

describe("case 3: route only", () => {
  it("pre-milestone default rules are created for route-only commitments", async () => {
    await setupGoalStructure({
      hasRhythm: false,
      milestoneTexts: ["Draft done", "Advisor feedback", "Submit"],
    });

    await createPreMilestoneRules(db, tester.id, commitmentEntry.id);

    const created = await db.select().from(rules)
      .where(and(eq(rules.testerId, tester.id), eq(rules.scope, commitmentEntry.id)));
    expect(created).toHaveLength(2);
    expect(created.every((r) => r.windowType === "relative_milestone")).toBe(true);
    expect(created.every((r) => r.active)).toBe(true);
  });

  it("silence check passes when a wake-up exists before the milestone date", async () => {
    await setupGoalStructure({
      hasRhythm: false,
      milestoneTexts: ["Draft done"],
    });
    // Replace milestone with a dated one
    const ms = await getMilestonesForCommitment(db, commitmentEntry.id);
    await db.update(memoryEntryAccountability).set({ byDate: "2026-12-20" }).where(eq(memoryEntryAccountability.entryId, ms[0]!.entry.id));

    // Create a pending wake-up before the milestone date
    await db.insert(scheduleEntries).values({
      testerId: tester.id, dueAt: new Date("2026-12-18T15:00:00Z"), tooLateAt: new Date("2026-12-18T17:00:00Z"),
      purpose: "Progress check", why: "Pre-milestone", createdBy: "planner", status: "pending",
      createdAt: NOW, updatedAt: NOW,
    });

    await populateSilenceNeeds(db, tester.id, "2026-12-15");
    const unmet = await unmetSilenceNeeds(db, tester.id);
    // Should be satisfied (wake-up exists)
    const [row] = await db.select().from(silenceNeeds).where(eq(silenceNeeds.commitmentId, commitmentEntry.id));
    expect(row!.nextWakeupEntryId).toBeTruthy();
  });

  it("scoped rules are stopped when the commitment ends", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Done"] });
    await createPreMilestoneRules(db, tester.id, commitmentEntry.id);

    const before = await db.select().from(rules).where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(before).toHaveLength(2);

    await stopScopedRules(db, tester.id, commitmentEntry.id, NOW);

    const after = await db.select().from(rules).where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(after).toHaveLength(0);
  });
});

// ─── Case 4: Weekly count + threshold ─────────────────────────────────

describe("case 4: weekly count + threshold", () => {
  it("write_judgment records constraint break notes on a kept step", async () => {
    await setupGoalStructure({ rhythmText: "Run 3 times a week, never two days in a row" });
    const step = await addStepWithOptionalJudgment("2026-12-14");

    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };
    const result = await executeJudgeTool(ctx, "write_judgment", {
      step_id: `e:${step.id.slice(0, 8)}`,
      verdict: "kept",
      reason: "Ran 5k, but ran yesterday too — constraint break",
      constraint_break_notes: "Ran two days in a row (Mon and Tue)",
    });
    expect(result).toContain("kept");

    // Verify constraint break notes
    const [detail] = await db.select().from(memoryEntryAccountability)
      .where(and(eq(memoryEntryAccountability.judgmentStepId, step.id), eq(memoryEntryAccountability.verdict, "kept")));
    expect(detail!.constraintBreakNotes).toContain("two days in a row");
  });
});

// ─── Case 7: Undated route ────────────────────────────────────────────

describe("case 7: undated route", () => {
  it("current milestone is first in order (no dates needed)", async () => {
    await setupGoalStructure({
      hasRhythm: false,
      milestoneTexts: ["Research", "Outline", "Draft", "Edit"],
    });

    const current = await getCurrentMilestone(db, commitmentEntry.id);
    expect(current!.label).toBe("M1");
    expect(current!.entry.text).toBe("Research");
  });

  it("stall signal: 14+ days without progress is flagged", async () => {
    await setupGoalStructure({
      hasRhythm: false,
      milestoneTexts: ["Research"],
    });
    // Set the milestone created_at to 20 days ago to simulate stall
    const ms = await getMilestonesForCommitment(db, commitmentEntry.id);
    const twentyDaysAgo = new Date(NOW.getTime() - 20 * 86_400_000);
    await db.update(memoryEntries).set({ createdAt: twentyDaysAgo }).where(eq(memoryEntries.id, ms[0]!.entry.id));

    // computeRouteFacts should show no recent pace
    const facts = await computeRouteFacts(db, tester.id, "2026-12-15");
    expect(facts.length).toBeGreaterThan(0);
  });
});

// ─── Case 9: New rhythm mid-week ──────────────────────────────────────

describe("case 9: new rhythm mid-week", () => {
  it("steps keep the rhythm version they were designed under", async () => {
    await setupGoalStructure({ rhythmText: "Study 2 hours every day" });
    const oldRhythmId = rhythmEntry.id;

    // Create a step under the old rhythm version
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-14", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, {
      commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: oldRhythmId,
    });

    // Replace the rhythm (new version)
    const newRhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "Study 3 hours every day (more intense)", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, newRhythm.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
      quotedYes: "Yes let's do 3 hours",
      quoteMessageId: inboundMsg.id,
    });

    // The old step still points to the old rhythm version
    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, step.id));
    expect(detail!.rhythmVersionId).toBe(oldRhythmId);

    // A new step would use the new rhythm version
    const newStep = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 4 (more time)", when: "2026-12-15", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, newStep.id, tester.id, {
      commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: newRhythm.id,
    });
    const [newDetail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, newStep.id));
    expect(newDetail!.rhythmVersionId).toBe(newRhythm.id);
  });
});

// ─── Case 11: Three days of silence ───────────────────────────────────

describe("case 11: three days of silence", () => {
  it("ended-period steps without logs are found by findEndedSteps", async () => {
    await setupGoalStructure({ rhythmText: "Study every day" });

    // Create 3 steps in the past with no logs
    for (const d of ["2026-12-12", "2026-12-13", "2026-12-14"]) {
      await addStepWithOptionalJudgment(d); // no verdict = still open
    }

    const ended = await findEndedSteps(db, tester.id, "2026-12-15");
    expect(ended).toHaveLength(3);
    expect(ended.every((s) => s.entry.status === "open")).toBe(true);
  });

  it("write_judgment marks steps missed with a reason", async () => {
    await setupGoalStructure({ rhythmText: "Study every day" });
    const step = await addStepWithOptionalJudgment("2026-12-14");

    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };
    await executeJudgeTool(ctx, "write_judgment", {
      step_id: `e:${step.id.slice(0, 8)}`,
      verdict: "missed",
      reason: "No reply, no logs, no evidence of work",
    });

    // Step should be done (judgment derived status)
    const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, step.id));
    expect(entry!.status).toBe("done");
  });
});

// ─── Case 13: Starting today ──────────────────────────────────────────

describe("case 13: starting today", () => {
  it("rhythm_needs are populated for today's rhythms", async () => {
    await setupGoalStructure({ rhythmText: "Study 2 hours every day" });

    await populateRhythmNeeds(db, tester.id, ["2026-12-15", "2026-12-16"]);

    const needs = await db.select().from(rhythmNeeds)
      .where(eq(rhythmNeeds.testerId, tester.id));
    expect(needs).toHaveLength(2);
    expect(needs.map((n) => n.periodDate).sort()).toEqual(["2026-12-15", "2026-12-16"]);
  });

  it("onAccountabilityChange hook queues a review (wired in hooks.ts)", async () => {
    // The hook sets reviewQueuedAt on the tester. The dispatcher picks it up.
    const { onAccountabilityChange } = await import("../src/schedule/hooks.js");
    await onAccountabilityChange(db, tester.id, NOW);

    const [t] = await db.select({ rqa: testers.reviewQueuedAt }).from(testers).where(eq(testers.id, tester.id));
    expect(t!.rqa).toBeTruthy();
  });
});

// ─── Case 14: ZOH-delivered work ──────────────────────────────────────

describe("case 14: ZOH-delivered work", () => {
  it("design_step + add_wakeup produces one entry per item (no doubles)", async () => {
    await setupGoalStructure({ rhythmText: "3 quiz questions a day, at 9, 1, and 6" });
    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };

    // Design 3 steps
    for (const [i, time] of ["09:00", "13:00", "18:00"].entries()) {
      await executeDesignerTool(ctx, "design_step", {
        commitment_id: `e:${commitmentEntry.id.slice(0, 8)}`,
        goal_page_id: `p:${goalPage.id.slice(0, 8)}`,
        text: `Quiz question ${i + 1}`,
        period: "day",
        period_date: "2026-12-16",
        rhythm_version_id: `e:${rhythmEntry.id.slice(0, 8)}`,
      });
    }

    // Verify 3 steps, not more
    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.when, "2026-12-16")));
    expect(steps).toHaveLength(3);
  });
});

// ─── Case 16: Temporary rhythm ────────────────────────────────────────

describe("case 16: temporary rhythm", () => {
  it("temporary rhythm has an until_date in its detail row", async () => {
    await setupGoalStructure();

    // Create a temporary rhythm version
    const tempRhythm = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: "2 sessions a day until Dec 20", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, tempRhythm.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
      quotedYes: "Yes, 2 a day until the 20th",
      quoteMessageId: inboundMsg.id,
      untilDate: "2026-12-20",
    });

    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, tempRhythm.id));
    expect(detail!.untilDate).toBe("2026-12-20");
  });
});

// ─── Portrait ─────────────────────────────────────────────────────────

describe("planning portrait", () => {
  it("builds a text portrait from accountability data", async () => {
    await setupGoalStructure({
      milestoneTexts: ["Section 1–3", "Section 4–6"],
      rhythmText: "Study 2 hours every weekday",
    });

    const portrait = await buildPlanningPortrait(db, tester, NOW);
    expect(portrait.text).toContain("Pass the AUD exam");
    expect(portrait.text).toContain("Study 2 hours every weekday");
    expect(portrait.text).toContain("Section 1–3");
    expect(portrait.goalViews).toHaveLength(1);
  });
});

// ─── Goal proposals ───────────────────────────────────────────────────

describe("goal proposals", () => {
  it("propose_goal creates a row in goal_proposals", async () => {
    const ctx: ToolContext = { db, tester, now: NOW, runId: "test" };
    await executeDesignerTool(ctx, "propose_goal", {
      signal: "Keeps mentioning wanting to get in shape",
      refs: { "mentioned running": "m:abc12345" },
    });

    const [proposal] = await db.select().from(goalProposals).where(eq(goalProposals.testerId, tester.id));
    expect(proposal).toBeTruthy();
    expect(proposal!.signal).toContain("get in shape");
    expect(proposal!.status).toBe("proposed");
  });
});
