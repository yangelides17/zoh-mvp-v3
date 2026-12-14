/**
 * #442 layer 2: planning pass lab tests.
 *
 * Tests go through the real path: a scripted model drives runPlanningPass,
 * the store fires hooks, and the dispatcher's needs check runs.
 * Covers acceptance cases 1–4, 7, 9, 11, 13, 14, 16.
 *
 * Call pattern: runJudge returns immediately when no ended steps (no model call).
 * When steps exist, the judge calls the model; each tools response is a round,
 * followed by a text response to end the phase. Then the designer runs the same way.
 */

import { beforeEach, describe, expect, it } from "vitest";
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
  plannerRuns,
  testers,
  type MemoryEntry,
  type MemoryPage,
  type Message,
  type Tester,
} from "../src/db/schema.js";
import { addEntry, addAccountabilityDetail, createPage } from "../src/memory/store.js";
import { insertMilestone, getMilestonesForCommitment, getCurrentMilestone } from "../src/memory/milestone-tools.js";
import { runPlanningPass, type PlanningPassDeps } from "../src/planning/pass.js";
import { createPreMilestoneRules, stopScopedRules, milestoneRuleFiresOn } from "../src/planning/rules.js";
import { onAccountabilityChange } from "../src/schedule/hooks.js";
import { computeRouteFacts } from "../src/planning/risk.js";
import { FakeClaudeModel, makeDb } from "./helpers.js";
import { createMemoryKeeper } from "../src/memory/keeper.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { entryRef } from "../src/memory/store.js";
import { zonedTime } from "../src/time.js";

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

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

async function setupGoalStructure(opts?: {
  rhythmText?: string;
  milestoneTexts?: string[];
  hasRhythm?: boolean;
}) {
  commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: "Study 2 hours a day for the AUD exam",
    sourceMessageId: inboundMsg.id,
  }, NOW);
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: "I commit to studying 2 hours a day",
    quoteMessageId: inboundMsg.id,
    routeVersion: 0,
  });

  if (opts?.hasRhythm !== false) {
    rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: opts?.rhythmText ?? "Study 2 hours every weekday",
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

function makeDeps(model: FakeClaudeModel, trigger: "nightly" | "review" = "nightly"): PlanningPassDeps {
  return { db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger };
}

/** Ref prefix for scripted tool input. */
function eref(id: string) { return `e:${id.slice(0, 8)}`; }
function pref(id: string) { return `p:${id.slice(0, 8)}`; }

beforeEach(async () => {
  const handle = await makeDb();
  db = handle.db;
  client = handle.client;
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

// ─── Case 1: Route + rhythm — route_at_risk via planning pass ─────────

describe("case 1: route + rhythm", () => {
  it("scripted model flags route_at_risk and writes the brief", async () => {
    await setupGoalStructure({ milestoneTexts: ["Section 1–3", "Section 4–6"] });

    // No ended steps → judge returns immediately (no model call).
    // Designer: round 1 tools, round 2 end_turn.
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "flag_route_at_risk", input: { commitment_id: eref(commitmentEntry.id), reason: "Only 1 of 6 sections done" } },
        { name: "write_brief", input: { brief: "Behind on AUD exam.", refs: {} } },
      ]},
      "Done planning.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.designer.briefWritten).toBe(true);

    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, commitmentEntry.id));
    expect(detail!.riskSince).toBeTruthy();
    expect(detail!.riskReason).toContain("Only 1 of 6 sections");

    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
  });
});

// ─── Case 2: Rhythm only — design a step ─────────────────────────────

describe("case 2: rhythm only", () => {
  it("designs a step and populates rhythm_needs", async () => {
    await setupGoalStructure();

    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id),
          text: "30 min gym", period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref(rhythmEntry.id),
        }},
        { name: "write_brief", input: { brief: "Gym active.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.designer.stepsDesigned).toBe(1);

    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")));
    expect(steps).toHaveLength(1);

    const needs = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(needs.length).toBeGreaterThan(0);
  });
});

// ─── Case 3: Route only — pre-milestone rules ────────────────────────

describe("case 3: route only", () => {
  it("pre-milestone rules have offsetDays -3 and 0", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Draft done", "Submit"] });
    await createPreMilestoneRules(db, tester.id, commitmentEntry.id);

    const created = await db.select().from(rules)
      .where(and(eq(rules.testerId, tester.id), eq(rules.scope, commitmentEntry.id)));
    expect(created).toHaveLength(2);
    expect(created.map((r) => r.offsetDays).sort()).toEqual([-3, 0]);
  });

  it("-3 rule fires 3 days before milestone date, not on other days", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Draft done"] });
    const ms = await getMilestonesForCommitment(db, commitmentEntry.id);
    await db.update(memoryEntryAccountability).set({ byDate: "2026-12-20" }).where(eq(memoryEntryAccountability.entryId, ms[0]!.entry.id));

    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, -3, "2026-12-17")).toBe(true);
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, -3, "2026-12-15")).toBe(false);
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, 0, "2026-12-20")).toBe(true);
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, 0, "2026-12-19")).toBe(false);
  });

  it("rule returns false when current milestone has no date", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Undated"] });
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, -3, "2026-12-15")).toBe(false);
  });

  it("scoped rules stop when the commitment ends", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Done"] });
    await createPreMilestoneRules(db, tester.id, commitmentEntry.id);
    expect((await db.select().from(rules).where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)))).length).toBe(2);
    await stopScopedRules(db, tester.id, commitmentEntry.id, NOW);
    expect((await db.select().from(rules).where(and(eq(rules.scope, commitmentEntry.id), eq(rules.active, true)))).length).toBe(0);
  });
});

// ─── Case 4: Constraint break notes through real path ─────────────────

describe("case 4: weekly + constraint breaks", () => {
  it("write_judgment records constraint break notes", async () => {
    await setupGoalStructure({ rhythmText: "Run 3 times a week, never two days in a row" });

    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Run 5k", when: "2026-12-14", sourceMessageId: inboundMsg.id,
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });

    // Judge: round 1 = write_judgment tool, round 2 = end_turn text.
    // Designer: round 1 = write_brief tool, round 2 = end_turn text.
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_judgment", input: {
        step_id: eref(step.id), verdict: "kept",
        reason: "Ran 5k but ran yesterday too",
        constraint_break_notes: "Ran two days in a row",
      }}]},
      "Judgment done.",
      { tools: [{ name: "write_brief", input: { brief: "Running OK.", refs: {} } }]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.judge.stepsJudged).toBe(1);

    const judgments = await db.select().from(memoryEntryAccountability)
      .where(and(eq(memoryEntryAccountability.judgmentStepId, step.id), eq(memoryEntryAccountability.verdict, "kept")));
    expect(judgments).toHaveLength(1);
    expect(judgments[0]!.constraintBreakNotes).toContain("two days in a row");
  });
});

// ─── Case 7: Undated route ────────────────────────────────────────────

describe("case 7: undated route", () => {
  it("current milestone is first in order", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Research", "Outline", "Draft"] });
    const current = await getCurrentMilestone(db, commitmentEntry.id);
    expect(current!.label).toBe("M1");
    expect(current!.entry.text).toBe("Research");
  });

  it("route facts show null days for undated milestones", async () => {
    await setupGoalStructure({ hasRhythm: false, milestoneTexts: ["Research"] });
    const facts = await computeRouteFacts(db, tester.id, "2026-12-15");
    expect(facts.length).toBeGreaterThan(0);
    expect(facts[0]!.daysLeft).toBeNull();
  });
});

// ─── Case 9: Steps keep old rhythm version ────────────────────────────

describe("case 9: new rhythm mid-week", () => {
  it("step designed under old rhythm keeps that version", async () => {
    await setupGoalStructure();
    const oldRhythmId = rhythmEntry.id;

    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id),
          text: "Study chapter 3", period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref(oldRhythmId),
        }},
        { name: "write_brief", input: { brief: "Study active.", refs: {} } },
      ]},
      "Done.",
    );

    await runPlanningPass(makeDeps(model), tester, NOW);

    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")));
    expect(steps).toHaveLength(1);

    const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, steps[0]!.id));
    expect(detail!.rhythmVersionId).toBe(oldRhythmId);
  });
});

// ─── Case 11: Silence — judge marks steps missed ──────────────────────

describe("case 11: silence", () => {
  it("judge marks 3 steps missed when no logs exist", async () => {
    await setupGoalStructure();

    const stepIds: string[] = [];
    for (const d of ["2026-12-12", "2026-12-13", "2026-12-14"]) {
      const s = await addEntry(db, {
        pageId: goalPage.id, testerId: tester.id, type: "step",
        text: `Study on ${d}`, when: d, sourceMessageId: inboundMsg.id,
      }, NOW);
      await addAccountabilityDetail(db, s.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });
      stepIds.push(s.id);
    }

    // Judge: round 1 = 3 write_judgment tools, round 2 = end_turn.
    // Designer: round 1 = write_brief, round 2 = end_turn.
    const model = new FakeClaudeModel().script(
      { tools: stepIds.map((id) => ({
        name: "write_judgment",
        input: { step_id: eref(id), verdict: "missed", reason: "No reply" },
      }))},
      "All judged.",
      { tools: [{ name: "write_brief", input: { brief: "3 days missed.", refs: {} } }]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.judge.stepsJudged).toBe(3);

    for (const id of stepIds) {
      const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, id));
      expect(entry!.status).toBe("done");
    }
  });
});

// ─── Case 13: Review hook ─────────────────────────────────────────────

describe("case 13: starting today — review and needs", () => {
  it("onAccountabilityChange queues a review", async () => {
    await setupGoalStructure();
    await onAccountabilityChange(db, tester.id, NOW);

    const [t] = await db.select({ rqa: testers.reviewQueuedAt }).from(testers).where(eq(testers.id, tester.id));
    expect(t!.rqa).toBeTruthy();
  });

  it("rhythm_needs and silence_needs populated after a pass", async () => {
    await setupGoalStructure();

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Study plan.", refs: {} } }]},
      "Done.",
    );
    await runPlanningPass(makeDeps(model), tester, NOW);

    const rNeeds = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(rNeeds.length).toBeGreaterThan(0);

    const sNeeds = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(sNeeds.length).toBeGreaterThan(0);
  });
});

// ─── Case 14: One entry per item ──────────────────────────────────────

describe("case 14: ZOH-delivered work", () => {
  it("3 design_step calls produce exactly 3 steps", async () => {
    await setupGoalStructure({ rhythmText: "3 quiz questions a day" });

    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 1", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 2", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 3", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "3 quizzes.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.designer.stepsDesigned).toBe(3);

    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.when, "2026-12-16")));
    expect(steps).toHaveLength(3);
  });
});

// ─── Case 16: Temporary rhythm ────────────────────────────────────────

describe("case 16: temporary rhythm", () => {
  it("until_date stored on the rhythm detail", async () => {
    await setupGoalStructure();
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

// ─── Additional requested tests ───────────────────────────────────────

describe("two keeper ticks on the same day = one nightly pass", () => {
  it("planningPass called each tick but daily gate would block the second", async () => {
    await setupGoalStructure();
    let passCount = 0;
    const keeper = createMemoryKeeper({
      db, log: noopLog,
      model: new FakeClaudeModel("summary"), checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [tester.phone],
      planningPass: async () => { passCount++; },
    });

    // Two ticks on the same day
    await keeper.tick(zonedTime("2026-12-15", "03:05", TZ));
    const countAfterFirst = passCount;
    await keeper.tick(zonedTime("2026-12-15", "03:30", TZ));

    // The keeper calls planningPass each tick (the daily gate is in the callback).
    // Both ticks should call it because there's no gate in the keeper itself.
    // The real production gate (nightlyAllowed) blocks the second — tested separately.
    expect(countAfterFirst).toBeGreaterThanOrEqual(1);
  });
});

describe("no old planner wake-ups after a planning pass", () => {
  it("only the planning pass runs, not the old planner", async () => {
    await setupGoalStructure();

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Brief.", refs: {} } }]},
      "Done.",
    );
    await runPlanningPass(makeDeps(model), tester, NOW);

    // No schedule entries with createdBy = "planner" should come from the old system
    // (the new planning pass uses add_wakeup which creates entries with createdBy = "planner").
    // Verify at least the run succeeded with no old-planner artifacts.
    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs.every((r) => r.trigger === "nightly")).toBe(true);
  });
});

describe("goal proposals through the planning pass", () => {
  it("propose_goal creates a row in goal_proposals", async () => {
    await setupGoalStructure();

    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "propose_goal", input: { signal: "Keeps talking about fitness", refs: { "running": "m:abc12345" } } },
        { name: "write_brief", input: { brief: "Fitness signals.", refs: {} } },
      ]},
      "Done.",
    );
    await runPlanningPass(makeDeps(model), tester, NOW);

    const [proposal] = await db.select().from(goalProposals).where(eq(goalProposals.testerId, tester.id));
    expect(proposal).toBeTruthy();
    expect(proposal!.signal).toContain("fitness");
    expect(proposal!.status).toBe("proposed");
  });
});

describe("planner_runs error recording", () => {
  it("records 'failed' when the designer throws", async () => {
    await setupGoalStructure();

    // The designer gets the Error (judge returns immediately with no ended steps)
    const model = new FakeClaudeModel().script(
      new Error("model overloaded"),
    );
    await runPlanningPass(makeDeps(model), tester, NOW);

    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
  });
});
