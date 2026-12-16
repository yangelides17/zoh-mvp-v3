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
import type { ToolContext } from "../src/planning/tools.js";
import { judgedSteps } from "../src/memory/views.js";
import { endPause, startPause } from "../src/testers/pauses.js";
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

/** Default ToolContext for tests. G8: checker and quietClock are required. */
const defaultQuietClock = { timeZone: TZ, quietHoursStart: "22:00", quietHoursEnd: "09:00" };
function testCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return { db, tester, now: NOW, runId: "test-run", checker: new FakeClaudeModel("SAFE"), quietClock: defaultQuietClock, ...overrides };
}

// ─── Case 1: Route + rhythm — route_at_risk via planning pass ─────────

describe("case 1: route + rhythm", () => {
  it("scripted model flags route_at_risk and writes the brief", async () => {
    await setupGoalStructure({ milestoneTexts: ["Section 1–3", "Section 4–6"] });

    // No ended steps → judge returns immediately (no model call).
    // Designer: round 1 tools, round 2 end_turn.
    // #465 F20: a step must be designed for today's date to pass the coverage check.
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Study for AUD", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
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
    // #444: a kept verdict rests on a log.
    const runLog = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "5 km", when: "2026-12-14", sourceMessageId: inboundMsg.id }, NOW);
    await addAccountabilityDetail(db, runLog.id, tester.id, { stepId: step.id });

    // Judge: round 1 = write_judgment tool, round 2 = end_turn text.
    // Designer: round 1 = write_brief tool, round 2 = end_turn text.
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_judgment", input: {
        step_id: eref(step.id), verdict: "kept",
        reason: "Ran 5k but ran yesterday too", log_ids: [eref(runLog.id)],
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
        input: { step_id: eref(id), verdict: "missed", reason: "No reply", missed_basis: "no_word" },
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

// ─── #445: a break they asked for freezes the plan ───────────────────

describe("a break they asked for", () => {
  const at = (date: string, hhmm: string) => zonedTime(date, hhmm, TZ);
  async function step(date: string) {
    const s = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: `Study on ${date}`, when: date, sourceMessageId: inboundMsg.id }, NOW);
    await addAccountabilityDetail(db, s.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });
    return s;
  }
  const statusOf = async (id: string) => (await db.select().from(memoryEntries).where(eq(memoryEntries.id, id)))[0]!.status;

  it("while it's on, the nightly pass judges nothing and designs nothing", async () => {
    await setupGoalStructure();
    const yesterday = await step("2026-12-14");
    await startPause(db, tester, { at: at("2026-12-14", "08:00"), reason: "flu" });
    const model = new FakeClaudeModel().script({ tools: [{ name: "write_judgment", input: { step_id: eref(yesterday.id), verdict: "missed", reason: "No reply", missed_basis: "no_word" } }] }, "Judged.");

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(model.requests).toHaveLength(0);
    expect(result.judge.stepsJudged).toBe(0);
    expect(await statusOf(yesterday.id)).toBe("open");
    expect(await judgedSteps(db, tester.id, "2026-12-01", "2026-12-31")).toEqual([]);
  });

  it("once they're back, days that ended inside it close with no verdict, and the day after is judged as usual", async () => {
    await setupGoalStructure();
    const [sat, sun, mon] = [await step("2026-12-12"), await step("2026-12-13"), await step("2026-12-14")];
    // On a break from Saturday noon until Monday morning: Saturday and Sunday ended inside it, Monday didn't.
    await startPause(db, tester, { at: at("2026-12-12", "12:00"), reason: "family visit" });
    await endPause(db, tester.id, { at: at("2026-12-14", "10:00"), by: "tester" });
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_judgment", input: { step_id: eref(mon.id), verdict: "missed", reason: "No reply", missed_basis: "no_word" } }] },
      "Judged.",
      { tools: [{ name: "write_brief", input: { brief: "Back from a break.", refs: {} } }] },
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.judge.stepsJudged).toBe(1);
    // The judge was only ever shown Monday's step.
    const asked = JSON.stringify(model.requests[0]!.messages);
    expect(asked).toContain("Study on 2026-12-14");
    expect(asked).not.toContain("Study on 2026-12-12");
    expect(asked).not.toContain("Study on 2026-12-13");
    expect([await statusOf(sat.id), await statusOf(sun.id)]).toEqual(["dropped", "dropped"]);
    // No verdict on the paused days, so the streak neither breaks nor grows on them.
    expect((await judgedSteps(db, tester.id, "2026-12-01", "2026-12-31")).map((j) => [j.date, j.verdict])).toEqual([["2026-12-14", "missed"]]);
  });

  it("coming back queues a planning run, so the day they're back gets its steps", async () => {
    await startPause(db, tester, { at: at("2026-12-12", "12:00") });
    await endPause(db, tester.id, { at: at("2026-12-14", "10:00"), by: "tester" });
    const [row] = await db.select().from(testers).where(eq(testers.id, tester.id));
    expect(row!.reviewQueuedAt).toEqual(at("2026-12-14", "10:00"));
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

  it("design_step creates rhythm_needs; silence_needs populated after a pass", async () => {
    await setupGoalStructure();

    // The model designs a step with expected_work_times → upserts rhythm_need
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id),
          text: "Study session", period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref(rhythmEntry.id),
          expected_work_times: ["18:00"],
        }},
        { name: "write_brief", input: { brief: "Study plan.", refs: {} } },
      ]},
      "Done.",
    );
    await runPlanningPass(makeDeps(model), tester, NOW);

    const rNeeds = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.testerId, tester.id));
    expect(rNeeds.length).toBeGreaterThan(0);
    expect(rNeeds[0]!.expectedWorkTimes).toEqual(["18:00"]);

    const sNeeds = await db.select().from(silenceNeeds).where(eq(silenceNeeds.testerId, tester.id));
    expect(sNeeds.length).toBeGreaterThan(0);
  });
});

// ─── Case 14: One entry per item ──────────────────────────────────────

describe("case 14: ZOH-delivered work", () => {
  it("3 design_step calls produce exactly 3 steps", async () => {
    await setupGoalStructure({ rhythmText: "3 quiz questions a day" });

    // #465 F20: a step for today covers the coverage check; the 3 quiz steps are for tomorrow.
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Today's quiz", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 1", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 2", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Quiz 3", period: "day", period_date: "2026-12-16", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "3 quizzes.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.designer.stepsDesigned).toBe(4);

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

// ─── Daily gate: two keeper ticks on the same day = one nightly pass ──

describe("daily gate", () => {
  it("two ticks at 03:05 and 03:30 produce exactly one planner_runs row", async () => {
    await setupGoalStructure();

    // The planningPass callback includes the nightlyAllowed gate.
    // After the first successful run, nightlyAllowed blocks the second.
    // #465 F20: a step for today is needed for the coverage check.
    const model = new FakeClaudeModel().script(
      // First run: designer designs a step and writes brief
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Study for AUD", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "Morning brief.", refs: {} } },
      ] },
      "Done.",
      // If a second call gets through (it shouldn't), handle gracefully
      { tools: [{ name: "write_brief", input: { brief: "Second brief.", refs: {} } }] },
      "Done.",
    );

    // Use the real nightlyAllowed by running through the planning pass with the guard
    const { nightlyAllowed, isPastMemoryRunAt, isTesterActiveForPlanner } = await import("../src/schedule/planner-guard.js");
    const passCallback = async (t: Tester, now: Date) => {
      if (!isPastMemoryRunAt(now, t.timeZone)) return;
      if (!(await isTesterActiveForPlanner(db, t, now))) return;
      const check = await nightlyAllowed(db, t.id, now, t.timeZone);
      if (!check.allowed) return;
      await runPlanningPass({ db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger: "nightly" }, t, now);
    };

    const keeper = createMemoryKeeper({
      db, log: noopLog,
      model: new FakeClaudeModel("summary"), checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [tester.phone],
      planningPass: passCallback,
    });

    await keeper.tick(zonedTime("2026-12-15", "03:05", TZ));
    await keeper.tick(zonedTime("2026-12-15", "03:30", TZ));

    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.trigger).toBe("nightly");
    expect(runs[0]!.status).toBe("succeeded");
  });
});

// ─── Old planner absent after keeper tick ─────────────────────────────

describe("no old planner artifacts", () => {
  it("after a keeper tick, no stepDesign or afterMemoryPass callbacks run", async () => {
    await setupGoalStructure();

    // The keeper's MemoryKeeperDeps no longer has afterMemoryPass or stepDesign.
    // Verify by checking the type: attempting to pass them would be a type error.
    // At runtime, only planningPass is called.
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Brief.", refs: {} } }] },
      "Done.",
    );

    let planningPassCalled = false;
    const keeper = createMemoryKeeper({
      db, log: noopLog,
      model: new FakeClaudeModel("summary"), checker: new FakeClaudeModel("SAFE"),
      allowedNumbers: [tester.phone],
      planningPass: async (t, now) => {
        planningPassCalled = true;
        await runPlanningPass({ db, model, checker: new FakeClaudeModel("SAFE"), log: noopLog, trigger: "nightly" }, t, now);
      },
    });

    await keeper.tick(zonedTime("2026-12-15", "03:05", TZ));
    expect(planningPassCalled).toBe(true);

    // Every planner_runs row should be from the new planning pass (trigger "nightly")
    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs.every((r) => r.trigger === "nightly")).toBe(true);
    // No step_designs should have been created (old step designer is gone)
    const { stepDesigns } = await import("../src/db/schema.js");
    const designs = await db.select().from(stepDesigns).where(eq(stepDesigns.testerId, tester.id));
    expect(designs).toHaveLength(0);
  });
});

// ─── Goal proposals ───────────────────────────────────────────────────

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

// ─── Error recording ──────────────────────────────────────────────────

describe("planner_runs error recording", () => {
  it("records 'failed' when the designer throws", async () => {
    await setupGoalStructure();
    const model = new FakeClaudeModel().script(new Error("model overloaded"));
    await runPlanningPass(makeDeps(model), tester, NOW);

    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
  });
});

// ─── Review lock ──────────────────────────────────────────────────────

describe("review run while lock is held", () => {
  it("skips when the in-memory lock is held", async () => {
    await setupGoalStructure();

    // Acquire the in-memory lock first
    const { acquireLock, releaseLock } = await import("../src/schedule/planner-guard.js");
    expect(acquireLock(tester.id)).toBe(true);

    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_brief", input: { brief: "Should not run.", refs: {} } }] },
      "Done.",
    );
    // runPlanningPass acquires the lock internally — it should skip
    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.outcome).toBe("skipped_lock");

    // No planner_runs row should exist
    const runs = await db.select().from(plannerRuns).where(eq(plannerRuns.testerId, tester.id));
    expect(runs).toHaveLength(0);

    releaseLock(tester.id);
  });
});

// ─── E2E: insertMilestone → dispatch on -3 day → close commitment ─────

describe("e2e: pre-milestone rules fire on the right days", () => {
  it("insertMilestone creates rules, -3 fires, day before doesn't, close stops them", async () => {
    await setupGoalStructure({ hasRhythm: false });

    // Insert a dated milestone → should auto-create pre-milestone rules
    await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: "Submit paper",
      date: { by: "2026-12-20" }, seenVersion: 0,
    });

    // Verify rules were created with offsets -3 and 0
    const created = await db.select().from(rules)
      .where(and(eq(rules.testerId, tester.id), eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(created).toHaveLength(2);
    expect(created.map((r) => r.offsetDays).sort()).toEqual([-3, 0]);

    // milestoneRuleFiresOn on the -3 day (Dec 17)
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, -3, "2026-12-17")).toBe(true);
    // milestoneRuleFiresOn on the day before (Dec 16) — should NOT fire
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, -3, "2026-12-16")).toBe(false);
    // The 0-offset rule fires on Dec 20
    expect(await milestoneRuleFiresOn(db, commitmentEntry.id, 0, "2026-12-20")).toBe(true);

    // Close the commitment → scoped rules should be stopped
    const { closeEntry } = await import("../src/memory/store.js");
    const [ce] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, commitmentEntry.id));
    await closeEntry(db, ce!, "done", NOW, undefined, undefined, { allowAccountability: true });

    const after = await db.select().from(rules)
      .where(and(eq(rules.testerId, tester.id), eq(rules.scope, commitmentEntry.id), eq(rules.active, true)));
    expect(after).toHaveLength(0);
  });
});

// ─── Privacy: tier 2 on steps and judgments ───────────────────────────

describe("tiered privacy checks", () => {
  it("judgment reason mentioning another person's overdose is blocked", async () => {
    await setupGoalStructure();
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-14",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });

    // The checker rejects: another person's sensitive detail
    const checker = new FakeClaudeModel("REJECT: mentions another person's overdose");
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_judgment", input: {
        step_id: eref(step.id), verdict: "excused",
        reason: "My sister relapsed and overdosed, I had to go to the hospital",
      }}]},
      "Done.",
      { tools: [{ name: "write_brief", input: { brief: "Hard week.", refs: {} } }]},
      "Done.",
    );

    const result = await runPlanningPass({ db, model, checker, log: noopLog, trigger: "nightly" }, tester, NOW);
    // #444: only verdicts that were written count as judged
    expect(result.judge.stepsJudged).toBe(0);
    // No judgment entry written (the step stays open)
    const judgments = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.judgmentStepId, step.id));
    expect(judgments).toHaveLength(0);
  });

  it("judgment about the person's own anxiety is allowed", async () => {
    await setupGoalStructure();
    const step = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "step",
      text: "Study chapter 3", when: "2026-12-14",
    }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });

    // The checker allows: the person's own mental health
    const checker = new FakeClaudeModel("SAFE");
    const model = new FakeClaudeModel().script(
      { tools: [{ name: "write_judgment", input: {
        step_id: eref(step.id), verdict: "excused",
        reason: "Skipped, my anxiety was bad today",
        source_message: `m:${inboundMsg.id.slice(0, 8)}`, // #444: excused rests on a message from them
      }}]},
      "Done.",
      { tools: [{ name: "write_brief", input: { brief: "Tough day.", refs: {} } }]},
      "Done.",
    );

    const result = await runPlanningPass({ db, model, checker, log: noopLog, trigger: "nightly" }, tester, NOW);
    expect(result.judge.stepsJudged).toBe(1);
    const judgments = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.judgmentStepId, step.id));
    expect(judgments).toHaveLength(1);
    expect(judgments[0]!.verdict).toBe("excused");
  });

  it("design_step text about another person's therapy is blocked", async () => {
    await setupGoalStructure();

    const checker = new FakeClaudeModel("REJECT: another person's therapy");
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: {
          commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id),
          text: "Help my friend through their therapy session",
          period: "day", period_date: "2026-12-15",
          rhythm_version_id: eref(rhythmEntry.id),
        }},
        { name: "write_brief", input: { brief: "Support.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass({ db, model, checker, log: noopLog, trigger: "nightly" }, tester, NOW);
    // The step was blocked — no step entry created
    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step")));
    expect(steps).toHaveLength(0);
  });
});

// ─── #465 F10: planner cancel, move, replace tools ───────────────────

describe("#465 F10: planner cancel/move/replace", () => {
  it("cancel_wakeup cancels a planner entry", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    // Create a wakeup
    const r1 = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-15T14:00", purpose: "test", why: "test", reason: "test",
    });
    expect(r1).toContain("Wake-up added:");
    const entryId = r1.match(/Wake-up added: ([0-9a-f-]+)/)?.[1];
    // Cancel it
    const r2 = await executeDesignerTool(ctx, "cancel_wakeup", { entry_id: entryId, reason: "no longer needed" });
    expect(r2).toContain("cancelled");
  });

  it("cancel_wakeup refuses a founder entry", async () => {
    await setupGoalStructure();
    const { scheduleEntries: se } = await import("../src/db/schema.js");
    const { addEntry: add } = await import("../src/schedule/store.js");
    const r = await add(db, { testerId: tester.id, dueAt: new Date(NOW.getTime() + 3600_000), purpose: "test", why: "test", createdBy: "founder", reason: "test", now: NOW });
    const entryId = "entry" in r ? r.entry.id : "";
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    const result = await executeDesignerTool(ctx, "cancel_wakeup", { entry_id: entryId, reason: "test" });
    expect(result).toContain("created by founder");
  });

  it("replace_step replaces an open step with no log", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    // Create a step
    const r1 = await executeDesignerTool(ctx, "design_step", {
      commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id),
      text: "Study ch 1", period: "day", period_date: "2026-12-15",
      rhythm_version_id: eref(rhythmEntry.id),
    });
    expect(r1).toContain("Step designed:");
    const stepRef = r1.match(/Step designed: (e:[0-9a-f]+)/)?.[1];
    // Replace it
    const r2 = await executeDesignerTool(ctx, "replace_step", { old_step_id: stepRef, text: "Study ch 2 instead", reason: "changed focus" });
    expect(r2).toContain("Step replaced:");
    // The old step should be dropped
    const [old] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.type, "step"), eq(memoryEntries.text, "Study ch 1")));
    expect(old!.status).toBe("dropped");
    // The new step should be open
    const [fresh] = await db.select().from(memoryEntries).where(and(eq(memoryEntries.type, "step"), eq(memoryEntries.text, "Study ch 2 instead")));
    expect(fresh!.status).toBe("open");
  });

  it("replace_step refuses when step has a verdict (via judgmentStepId)", async () => {
    await setupGoalStructure();
    const step = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Judged", when: "2026-12-15" }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day" });
    // Seed a judgment entry for this step (like writeJudgment does)
    const judgment = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "judgment", text: "Kept: they did it" }, NOW);
    await addAccountabilityDetail(db, judgment.id, tester.id, { judgmentStepId: step.id, verdict: "kept", verdictReason: "did it" });
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    const r = await executeDesignerTool(ctx, "replace_step", { old_step_id: eref(step.id), text: "New", reason: "test" });
    expect(r).toContain("verdict");
  });

  it("replace_step refuses when step has a log", async () => {
    await setupGoalStructure();
    const step = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Logged", when: "2026-12-15" }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day" });
    const log = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "log", text: "Did it", when: "2026-12-15" }, NOW);
    await addAccountabilityDetail(db, log.id, tester.id, { stepId: step.id });
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    const r = await executeDesignerTool(ctx, "replace_step", { old_step_id: eref(step.id), text: "New", reason: "test" });
    expect(r).toContain("log");
  });

  it("replace_step refuses when period has ended", async () => {
    await setupGoalStructure();
    const step = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Past", when: "2026-12-14" }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day" });
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();
    const r = await executeDesignerTool(ctx, "replace_step", { old_step_id: eref(step.id), text: "New", reason: "test" });
    expect(r).toContain("ended");
  });
});

// ─── #465 F31+G8: add_wakeup inside quiet hours is refused ───────────

describe("#465 F31: add_wakeup inside quiet hours is refused", () => {
  it("a text at 2 am local is refused with the allowed window", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const quietClock = { timeZone: TZ, quietHoursStart: "22:00", quietHoursEnd: "09:00" };
    const ctx = testCtx({ quietClock });

    // 2 am ET on Dec 16 = 07:00 UTC, well inside 10pm-9am quiet hours
    const result = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-16T02:00",
      purpose: "Late night reminder",
      why: "testing",
      reason: "test",
    });
    expect(result).toContain("quiet hours");
  });
});

// ─── #465 designer prompt: 4 new rules ────────────────────────────────

describe("#465 designer prompt: four rules from simulation", () => {
  it("the designer system prompt contains the four new rules", async () => {
    await setupGoalStructure();
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Study", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "Brief.", refs: {} } },
      ]},
      "Done.",
    );
    await runPlanningPass(makeDeps(model), tester, NOW);
    const system = model.requests[model.requests.length - 2]?.system?.map((b: { text: string }) => b.text).join("\n") ?? "";
    expect(system).toContain("newest texts win over older notes");
    expect(system).toContain("gone quiet");
    expect(system).toContain("recheck any texts already planned");
    expect(system).toContain("Never mention a forgotten topic");
  });
});

// ─── #465 N15: narrow health check for planned texts and brief ────────

describe("#465 N15: own health passes the narrow check", () => {
  it("add_wakeup with own health content passes (narrow check)", async () => {
    await setupGoalStructure({ rhythmText: "Walk 30 min every day for my blood pressure" });
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    // The checker uses accountabilitySensitiveCheck — "SAFE" means it passes.
    const ctx = testCtx();

    const result = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-15T14:00",
      purpose: "Morning walk for blood pressure",
      why: "Their commitment is walking for blood pressure",
      reason: "Step day",
    });
    expect(result).toContain("Wake-up added:");
  });

  it("add_wakeup with other person's health is blocked", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    // The checker rejects other people's health details.
    const ctx = testCtx({ checker: new FakeClaudeModel("REJECT: mentions another person's therapy") });

    const result = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-15T14:00",
      purpose: "Remind about friend's therapy",
      why: "Their friend needs support",
      reason: "Support",
    });
    expect(result).toContain("Blocked by accountability check:");
  });
});

// ─── #465 N26: judge must judge every ended step ──────────────────────

describe("#465 N26: partial judge makes the run fail", () => {
  it("judging 1 of 2 ended steps is a partial run", async () => {
    await setupGoalStructure();

    // Create two ended steps (yesterday)
    const step1 = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Study ch 1", when: "2026-12-14" }, NOW);
    await addAccountabilityDetail(db, step1.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });
    const step2 = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Study ch 2", when: "2026-12-14" }, NOW);
    await addAccountabilityDetail(db, step2.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });

    // The judge only judges one of the two
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "write_judgment", input: { step_id: eref(step1.id), verdict: "missed", reason: "No logs", missed_basis: "no_word" } },
      ]},
      "Done judging.",
      // Designer: add step for today + brief
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Study today", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "Catching up.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model), tester, NOW);
    expect(result.judge.partial).toBe(true);
    expect(result.judge.stepsJudged).toBe(1);
    expect(result.judge.stepsExpected).toBe(2);
    expect(result.outcome).toBe("failed");
  });
});

// ─── #465 N18: design_step is idempotent ──────────────────────────────

describe("#465 N18: design_step called twice, one step", () => {
  it("same commitment + period + date returns the existing step", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();

    const stepInput = {
      commitment_id: eref(commitmentEntry.id),
      goal_page_id: pref(goalPage.id),
      text: "Study 2 hours",
      period: "day",
      period_date: "2026-12-15",
      rhythm_version_id: eref(rhythmEntry.id),
    };

    const result1 = await executeDesignerTool(ctx, "design_step", stepInput);
    expect(result1).toContain("Step designed:");

    // Call again with same parameters
    const result2 = await executeDesignerTool(ctx, "design_step", stepInput);
    expect(result2).toContain("Step already exists:");

    // Only one step in the DB
    const steps = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.status, "open")));
    expect(steps).toHaveLength(1);
  });
});

// ─── #465 N17: decline_rhythm_need records something real ─────────────

describe("#465 N17: decline records", () => {
  it("decline_rhythm_need writes to rhythm_needs and is queryable", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const { upsertRhythmNeed } = await import("../src/planning/needs.js");
    const ctx = testCtx();

    // Create a step so there's a rhythm need to decline
    const step = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Study", when: "2026-12-15" }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });
    await upsertRhythmNeed(db, tester.id, step.id, rhythmEntry.id, commitmentEntry.id, "2026-12-15", "day", []);

    const result = await executeDesignerTool(ctx, "decline_rhythm_need", {
      rhythm_id: eref(rhythmEntry.id),
      period_date: "2026-12-15",
      reason: "They're at a conference today",
    });
    expect(result).toContain("declined");

    // Verify the rhythm_need has a declined reason
    const [need] = await db.select().from(rhythmNeeds).where(eq(rhythmNeeds.rhythmId, rhythmEntry.id));
    expect(need!.declinedReason).toBe("They're at a conference today");
  });

  it("declining a rhythm with no step and no existing row creates a row", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();

    // No step, no rhythm_needs row — just the rhythm entry
    const result = await executeDesignerTool(ctx, "decline_rhythm_need", {
      rhythm_id: eref(rhythmEntry.id),
      period_date: "2026-12-15",
      reason: "Rest day",
    });
    expect(result).toContain("declined");

    // A row should now exist
    const [need] = await db.select().from(rhythmNeeds)
      .where(and(eq(rhythmNeeds.rhythmId, rhythmEntry.id), eq(rhythmNeeds.periodDate, "2026-12-15")));
    expect(need).toBeTruthy();
    expect(need!.declinedReason).toBe("Rest day");
  });
});

// ─── #465 F20: run success requires coverage ──────────────────────────

describe("#465 F20: run with active rhythms but no steps or declines fails", () => {
  it("a nightly run that designs nothing for active rhythms is marked failed", async () => {
    await setupGoalStructure();
    // Designer does nothing but write a brief — no steps for tomorrow, no declines
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "write_brief", input: { brief: "Nothing to do.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model, "nightly"), tester, NOW);
    // A nightly run that left active rhythms without a step or decline should fail
    expect(result.outcome).toBe("failed");

    // The planner_runs record should show 'failed'
    const [run] = await db.select().from(plannerRuns).where(eq(plannerRuns.id, result.runId));
    expect(run!.status).toBe("failed");
  });

  it("a review run without steps is still 'ran' (exempt)", async () => {
    await setupGoalStructure();
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "write_brief", input: { brief: "Quick update.", refs: {} } },
      ]},
      "Done.",
    );

    const result = await runPlanningPass(makeDeps(model, "review"), tester, NOW);
    expect(result.outcome).toBe("ran");
  });
});

// ─── #465 F15: voice-only messages reach the judge ──────────────────────

describe("#465 F15: voice note with transcript reaches the judge", () => {
  it("a voice-only 'I did it' appears in the judge prompt", async () => {
    await setupGoalStructure();
    // A step whose period ended yesterday
    const step = await addEntry(db, { pageId: goalPage.id, testerId: tester.id, type: "step", text: "Study ch 1", when: "2026-12-14" }, NOW);
    await addAccountabilityDetail(db, step.id, tester.id, { commitmentId: commitmentEntry.id, period: "day", rhythmVersionId: rhythmEntry.id });

    // A voice note (no content, only transcript) on that day
    await db.insert(messages).values({
      direction: "inbound", contactNumber: tester.phone,
      content: null, transcript: "I did it, finished studying chapter one",
      createdAt: new Date("2026-12-14T20:00:00Z"),
    });

    // The judge should see the transcript
    const model = new FakeClaudeModel().script(
      { tools: [
        { name: "write_judgment", input: { step_id: eref(step.id), verdict: "kept", reason: "They said they did it", log_ids: [] } },
      ]},
      "Done.",
      // Designer: add step for today + brief
      { tools: [
        { name: "design_step", input: { commitment_id: eref(commitmentEntry.id), goal_page_id: pref(goalPage.id), text: "Study today", period: "day", period_date: "2026-12-15", rhythm_version_id: eref(rhythmEntry.id) } },
        { name: "write_brief", input: { brief: "On track.", refs: {} } },
      ]},
      "Done.",
    );

    await runPlanningPass(makeDeps(model), tester, NOW);

    // The judge's user message should contain "finished studying chapter one" from the transcript
    const judgeRequest = model.requests[0]!;
    const userMsg = judgeRequest.messages.find((m: { role: string }) => m.role === "user");
    const userText = typeof userMsg?.content === "string" ? userMsg.content : "";
    expect(userText).toContain("finished studying chapter one");
  });
});

// ── Fix 3: drop_step tool and rhythm version replaced marker ──

describe("drop_step tool", () => {
  it("drops an open step with no log/verdict and cancels its pending texts", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const { scheduleEntries: se } = await import("../src/db/schema.js");
    const ctx = testCtx();

    // Design a step
    const stepResult = await executeDesignerTool(ctx, "design_step", {
      commitment_id: eref(commitmentEntry.id),
      goal_page_id: pref(goalPage.id),
      text: "Study chapter 3",
      period: "day",
      period_date: "2026-12-15",
      rhythm_version_id: eref(rhythmEntry.id),
    });
    expect(stepResult).toContain("Step designed:");
    const stepRef = stepResult.match(/Step designed: (e:[0-9a-f]+)/)?.[1];

    // Add a wakeup linked to the step
    const wakeResult = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-15T14:00", purpose: "Check in", why: "test", reason: "step",
      step_id: stepRef,
    });
    expect(wakeResult).toContain("Wake-up added:");

    // Drop the step
    const dropResult = await executeDesignerTool(ctx, "drop_step", {
      step_id: stepRef, reason: "rhythm changed",
    });
    expect(dropResult).toContain("Step dropped:");
    expect(dropResult).toContain("1 pending text(s) cancelled");

    // The step should be "dropped"
    const [step] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.status, "dropped")));
    expect(step).toBeTruthy();
  });

  it("refuses to drop a step with a log", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    const ctx = testCtx();

    // Design a step
    const stepResult = await executeDesignerTool(ctx, "design_step", {
      commitment_id: eref(commitmentEntry.id),
      goal_page_id: pref(goalPage.id),
      text: "Study chapter 3",
      period: "day",
      period_date: "2026-12-15",
      rhythm_version_id: eref(rhythmEntry.id),
    });
    const stepRef = stepResult.match(/Step designed: (e:[0-9a-f]+)/)?.[1];

    // Resolve the step's full UUID so we can link a log to it
    const [realStep] = await db.select().from(memoryEntries)
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.status, "open")));

    // Add a log linked to the step
    const logEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: "1 chapter", when: "2026-12-15",
    }, NOW);
    await addAccountabilityDetail(db, logEntry.id, tester.id, {
      stepId: realStep!.id,
    });

    const dropResult = await executeDesignerTool(ctx, "drop_step", {
      step_id: stepRef, reason: "rhythm changed",
    });
    expect(dropResult).toContain("has a log");
  });
});

// ── Fix 5: add_wakeup loads fresh withDaySteps so a 06:30 step adjusts quiet hours ──

describe("add_wakeup checks quiet hours with fresh withDaySteps", () => {
  it("a 06:30 step designed in the same run allows texts at 06:20 and 07:30", async () => {
    await setupGoalStructure();
    const { executeDesignerTool } = await import("../src/planning/tools.js");
    // Quiet hours 22:00–09:00. A 06:30 step is inside quiet hours, so withDaySteps
    // should pull the end earlier (to allow a check-in before the step).
    // Design a step with expected_work_times of 06:30 on 2026-12-16.
    const ctx = testCtx();
    const stepResult = await executeDesignerTool(ctx, "design_step", {
      commitment_id: eref(commitmentEntry.id),
      goal_page_id: pref(goalPage.id),
      text: "Early morning run",
      period: "day",
      period_date: "2026-12-16",
      rhythm_version_id: eref(rhythmEntry.id),
      expected_work_times: ["06:30"],
    });
    expect(stepResult).toContain("Step designed:");

    // Now add_wakeup at 06:20 on the same day — should succeed because withDaySteps
    // adjusts quiet hours for the morning step.
    const r1 = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-16T06:20", purpose: "Morning heads-up", why: "test", reason: "step at 06:30",
    });
    expect(r1).toContain("Wake-up added:");

    // And 07:30 should also succeed (after the step, well within waking hours).
    const r2 = await executeDesignerTool(ctx, "add_wakeup", {
      due_at: "2026-12-16T07:30", purpose: "Follow-up", why: "test", reason: "after step",
    });
    expect(r2).toContain("Wake-up added:");
  });
});
