/**
 * #442: Planning pass orchestrator.
 *
 * Entry point for both nightly runs and review runs (triggered by accountability changes).
 * Nightly: judge → design. Review: design only (no ended periods to judge mid-day).
 *
 * Runs inside the per-tester advisory lock (the keeper holds it).
 */

import { randomUUID } from "node:crypto";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import type { Tester, PlannerTrigger } from "../db/schema.js";
import { plannerRuns } from "../db/schema.js";
import { runJudge, type JudgeResult } from "./judge.js";
import { runDesigner, type DesignerResult } from "./designer.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";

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
  const runId = randomUUID().slice(0, 8);
  const ctx = { contact: maskNumber(tester.phone) };
  const isReview = trigger === "review";

  log.info({ ...ctx, event: "planning.start", trigger, runId }, "Planning pass started");

  // Phase 1: Judge (nightly only — review runs skip this)
  let judge: JudgeResult = { stepsJudged: 0, rounds: 0, costUsd: 0 };
  if (!isReview) {
    try {
      judge = await runJudge(db, tester, model, now, runId, log);
      log.info({ ...ctx, event: "planning.judge", stepsJudged: judge.stepsJudged, rounds: judge.rounds }, "Judge phase complete");
    } catch (err) {
      log.error({ ...ctx, err, event: "planning.judge.error" }, "Judge phase failed");
      // Continue to designer even if judge fails
    }
  }

  // Phase 2: Designer (always)
  let designer: DesignerResult = { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 };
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
  }

  const totalCostUsd = judge.costUsd + designer.costUsd;

  // Record the run
  await db.insert(plannerRuns).values({
    testerId: tester.id,
    trigger,
    status: "succeeded",
    startedAt: now,
    finishedAt: new Date(),
    costUsd: String(totalCostUsd),
  });

  log.info({
    ...ctx, event: "planning.done", runId, trigger,
    totalRounds: judge.rounds + designer.rounds,
    costUsd: totalCostUsd.toFixed(4),
  }, "Planning pass complete");

  return { judge, designer, totalCostUsd, runId };
}
