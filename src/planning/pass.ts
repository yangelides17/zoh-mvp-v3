/**
 * #442: Planning pass orchestrator.
 *
 * Entry point for both nightly runs and review runs (triggered by accountability changes).
 * Nightly: judge → design → needs. Review: design → needs (no ended periods to judge mid-day).
 *
 * Uses the planner guard for the per-tester in-memory lock and run recording.
 */

import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import type { Tester, PlannerTrigger } from "../db/schema.js";
import { acquireLock, releaseLock, recordRunStart, recordRunEnd, nightlyAllowed, isPastMemoryRunAt, isTesterActiveForPlanner, alertIfExhausted } from "../schedule/planner-guard.js";
import { runJudge, type JudgeResult } from "./judge.js";
import { runDesigner, type DesignerResult } from "./designer.js";
import { populateRhythmNeeds, populateSilenceNeeds } from "./needs.js";
import { checkPatterns } from "./risk.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { addDays, serviceDate } from "../time.js";

/**
 * The nightly gate: should the planning pass run now for this tester?
 * Uses the same checks the old planner used. Exported for testing.
 */
export async function nightlyGate(
  db: Db,
  tester: Tester,
  now: Date,
  log: Logger,
): Promise<boolean> {
  if (!isPastMemoryRunAt(now, tester.timeZone)) return false;
  if (!(await isTesterActiveForPlanner(db, tester, now))) return false;
  const check = await nightlyAllowed(db, tester.id, now, tester.timeZone);
  if (!check.allowed) {
    await alertIfExhausted(db, tester.id, now, tester.timeZone, log);
    return false;
  }
  return true;
}

export interface PlanningPassResult {
  judge: JudgeResult;
  designer: DesignerResult;
  totalCostUsd: number;
  runId: string;
}

export interface PlanningPassDeps {
  db: Db;
  model: ClaudeModel;
  checker?: ClaudeModel;
  log: Logger;
  trigger: PlannerTrigger;
}

/** Run the full planning pass for one tester. */
export async function runPlanningPass(
  deps: PlanningPassDeps,
  tester: Tester,
  now: Date,
): Promise<PlanningPassResult> {
  const { db, model, checker, log, trigger } = deps;
  const ctx = { contact: maskNumber(tester.phone) };
  const isReview = trigger === "review";

  // Per-tester in-memory lock (same as the old planner guard)
  if (!acquireLock(tester.id)) {
    log.info({ ...ctx, event: "planning.lock_held" }, "Planning pass already running, skipping");
    return { judge: { stepsJudged: 0, rounds: 0, costUsd: 0 }, designer: { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 }, totalCostUsd: 0, runId: "" };
  }

  const runId = await recordRunStart(db, tester.id, trigger, now);
  log.info({ ...ctx, event: "planning.start", trigger, runId }, "Planning pass started");

  let judge: JudgeResult = { stepsJudged: 0, rounds: 0, costUsd: 0 };
  let designer: DesignerResult = { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 };
  let failed = false;

  try {
    // Phase 1: Judge (nightly only — review runs skip this)
    if (!isReview) {
      try {
        judge = await runJudge(db, tester, model, now, runId, log);
        log.info({ ...ctx, event: "planning.judge", stepsJudged: judge.stepsJudged, rounds: judge.rounds }, "Judge phase complete");
      } catch (err) {
        log.error({ ...ctx, err, event: "planning.judge.error" }, "Judge phase failed");
        // Continue to designer even if judge fails — record as partial later
      }
    }

    // Phase 2: Designer (always)
    try {
      designer = await runDesigner(db, tester, model, checker, now, runId, log);
      log.info({
        ...ctx, event: "planning.designer",
        stepsDesigned: designer.stepsDesigned,
        wakeupsAdded: designer.wakeupsAdded,
        briefWritten: designer.briefWritten,
        rounds: designer.rounds,
      }, "Designer phase complete");
    } catch (err) {
      log.error({ ...ctx, err, event: "planning.designer.error" }, "Designer phase failed");
      failed = true;
    }

    // Phase 3: Populate needs (after steps are designed)
    const date = serviceDate(now, tester);
    const dates: string[] = [];
    for (let i = 0; i < 3; i++) dates.push(addDays(date, i));
    await populateRhythmNeeds(db, tester.id, dates);
    await populateSilenceNeeds(db, tester.id, date);

    // Phase 4: Check patterns (>3 excused in 7 → founder review)
    await checkPatterns(db, tester, date, now);

  } catch (err) {
    log.error({ ...ctx, err, event: "planning.error" }, "Planning pass failed");
    failed = true;
  } finally {
    const totalCostUsd = judge.costUsd + designer.costUsd;
    const status = failed ? "failed" : "succeeded";
    await recordRunEnd(db, runId, status, new Date(), totalCostUsd);
    releaseLock(tester.id);

    log.info({
      ...ctx, event: "planning.done", runId, trigger, status,
      totalRounds: judge.rounds + designer.rounds,
      costUsd: totalCostUsd.toFixed(4),
    }, "Planning pass complete");
  }

  return { judge, designer, totalCostUsd: judge.costUsd + designer.costUsd, runId };
}
