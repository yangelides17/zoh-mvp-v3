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
import { activePause } from "../testers/pauses.js";
import { runDesigner, type DesignerResult } from "./designer.js";
import { populateSilenceNeeds } from "./needs.js";
import { checkPatterns } from "./risk.js";
import { raiseAlert } from "../console/alerts.js";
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

export type PlanningPassOutcome = "ran" | "skipped_lock" | "skipped_break" | "failed";

export interface PlanningPassResult {
  outcome: PlanningPassOutcome;
  judge: JudgeResult;
  designer: DesignerResult;
  totalCostUsd: number;
  runId: string;
}

export interface PlanningPassDeps {
  db: Db;
  model: ClaudeModel;
  /** #465 G8: required — leaving it out doesn't compile. */
  checker: ClaudeModel;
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

  // #445: a break they asked for freezes their plan: nothing is judged or designed until they're back
  // (coming back queues a review run). #465 F9: returns its own outcome, not skipped_lock.
  if (await activePause(db, tester.id)) {
    log.info({ ...ctx, event: "planning.on_break", trigger }, "Planning pass skipped: they're on a break");
    return { outcome: "skipped_break", judge: { stepsJudged: 0, stepsExpected: 0, partial: false, rounds: 0, costUsd: 0 }, designer: { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 }, totalCostUsd: 0, runId: "" };
  }

  // Per-tester in-memory lock (same as the old planner guard)
  if (!acquireLock(tester.id)) {
    log.info({ ...ctx, event: "planning.lock_held" }, "Planning pass already running, skipping");
    return { outcome: "skipped_lock", judge: { stepsJudged: 0, stepsExpected: 0, partial: false, rounds: 0, costUsd: 0 }, designer: { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 }, totalCostUsd: 0, runId: "" };
  }

  const runId = await recordRunStart(db, tester.id, trigger, now);
  log.info({ ...ctx, event: "planning.start", trigger, runId }, "Planning pass started");

  let judge: JudgeResult = { stepsJudged: 0, stepsExpected: 0, partial: false, rounds: 0, costUsd: 0 };
  let designer: DesignerResult = { stepsDesigned: 0, wakeupsAdded: 0, briefWritten: false, rounds: 0, costUsd: 0 };
  let failed = false;

  try {
    // Phase 0 (nightly only): revert expired temporary rhythms
    if (!isReview) {
      try {
        await revertExpiredTemporaryRhythms(db, tester, now, log);
      } catch (err) {
        log.error({ ...ctx, err, event: "planning.revert.error" }, "Temporary rhythm revert failed");
      }
    }

    // Phase 1: Judge (nightly only — review runs skip this)
    if (!isReview) {
      try {
        judge = await runJudge(db, tester, model, checker, now, runId, log);
        log.info({ ...ctx, event: "planning.judge", stepsJudged: judge.stepsJudged, rounds: judge.rounds }, "Judge phase complete");
        // #465 N26: a partial judge (not all ended steps judged) makes the run failed so it retries.
        if (judge.partial) {
          const date = serviceDate(now, tester);
          await raiseAlert(db, { testerId: tester.id, topic: "planning_error", key: `judge_partial:${tester.id}:${date}`, body: `The judge only judged ${judge.stepsJudged} of ${judge.stepsExpected} ended steps for ${maskNumber(tester.phone)} on ${date}`, at: now });
          failed = true;
        }
      } catch (err) {
        log.error({ ...ctx, err, event: "planning.judge.error" }, "Judge phase failed");
        const date = serviceDate(now, tester);
        await raiseAlert(db, { testerId: tester.id, topic: "planning_error", key: `judge_failed:${tester.id}:${date}`, body: `The judge failed for ${maskNumber(tester.phone)} on ${date}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), at: now });
        // #465 F20: a judge that throws makes the run failed. Continue to designer so steps are still planned.
        failed = true;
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
      const date = serviceDate(now, tester);
      await raiseAlert(db, { testerId: tester.id, topic: "planning_error", key: `designer_failed:${tester.id}:${date}`, body: `The designer failed for ${maskNumber(tester.phone)} on ${date}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), at: now });
      failed = true;
    }

    // Phase 2b (#465 F20, DEC-36): a nightly run must leave every active rhythm with a step or
    // a recorded decline for today. A run that leaves one uncovered isn't a success.
    // Review runs are exempt — they adjust, not cover everything.
    if (!failed && !isReview) {
      const dateF20 = serviceDate(now, tester);
      const uncovered = await uncoveredRhythms(db, tester.id, dateF20);
      if (uncovered.length > 0) {
        const names = uncovered.map((u) => u.text.slice(0, 60)).join("; ");
        log.warn({ ...ctx, event: "planning.uncovered_rhythms", count: uncovered.length }, `Active rhythms with no step or decline: ${names}`);
        await raiseAlert(db, { testerId: tester.id, topic: "planning_error", key: `uncovered_rhythms:${tester.id}:${dateF20}`, body: `${uncovered.length} active rhythm(s) with no step or decline after the planning pass: ${names}`.slice(0, 500), at: now });
        failed = true;
      }
    }

    // Phase 3: Silence needs (rhythm needs are created by design_step, not code)
    const date = serviceDate(now, tester);
    await populateSilenceNeeds(db, tester.id, date, tester.timeZone);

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

  return { outcome: failed ? "failed" : "ran", judge, designer, totalCostUsd: judge.costUsd + designer.costUsd, runId };
}

/**
 * #465 F20 (DEC-36): active rhythms that have no step or recorded decline for the current period.
 *
 * "Covered" means:
 * - A non-dropped step for this rhythm (via rhythmVersionId) whose period includes today:
 *   daily step with when = today, or weekly step with when = this Monday (covers Mon–Sun).
 *   Done/closed steps count. Only dropped ones don't.
 * - Or a declined rhythm_need for this rhythm and date.
 */
async function uncoveredRhythms(
  db: Db, testerId: string, date: string,
): Promise<{ id: string; text: string }[]> {
  const { memoryEntries: me, memoryEntryAccountability: mea, rhythmNeeds: rn } = await import("../db/schema.js");
  const { and: andOp, eq: eqOp, ne: neOp, inArray, isNotNull, sql: sqlTag } = await import("drizzle-orm");

  // Active rhythms for this tester
  const rhythms = await db.select({ id: me.id, text: me.text })
    .from(me)
    .where(andOp(eqOp(me.testerId, testerId), eqOp(me.type, "rhythm"), eqOp(me.status, "open")));

  const uncovered: { id: string; text: string }[] = [];
  for (const r of rhythms) {
    // Does it serve any open commitment? (A rhythm without one is inactive.)
    const [detail] = await db.select({ serves: mea.servesCommitments })
      .from(mea).where(eqOp(mea.entryId, r.id)).limit(1);
    if (!detail?.serves?.length) continue;
    const openCommitments = await db.select({ id: me.id }).from(me)
      .where(andOp(inArray(me.id, detail.serves), eqOp(me.status, "open")));
    if (openCommitments.length === 0) continue;

    // A step for this rhythm whose period includes today? Match by rhythmVersionId (not only commitment).
    // Daily: when = today. Weekly: when (Monday) <= today AND when + 6 >= today.
    // Non-dropped: open, done, or any status except "dropped".
    const [step] = await db.select({ id: me.id })
      .from(me)
      .innerJoin(mea, eqOp(me.id, mea.entryId))
      .where(andOp(
        eqOp(me.testerId, testerId),
        eqOp(me.type, "step"),
        neOp(me.status, "dropped"),
        eqOp(mea.rhythmVersionId, r.id),
        // Period includes today: daily when = date, weekly when <= date AND when+6 >= date
        // #465: outer parens so the OR doesn't escape the AND.
        sqlTag`((${mea.period} = 'day' AND ${me.when} = ${date})
            OR (${mea.period} = 'week' AND ${me.when} <= ${date} AND ${me.when}::date + 6 >= ${date}::date))`,
      ))
      .limit(1);
    if (step) continue;

    // A decline for this rhythm + date?
    const [declined] = await db.select({ id: rn.id })
      .from(rn)
      .where(andOp(eqOp(rn.rhythmId, r.id), eqOp(rn.periodDate, date), isNotNull(rn.declinedReason)))
      .limit(1);
    if (declined) continue;

    uncovered.push({ id: r.id, text: r.text });
  }
  return uncovered;
}

/**
 * #443: Revert expired temporary rhythms.
 * When a rhythm has until_date <= today, find the most recent non-temporary version
 * via the replaces_id chain. If found, create a new version reactivating it.
 * If none, end the rhythm (the planning pass will flag it).
 */
async function revertExpiredTemporaryRhythms(
  db: Db, tester: Tester, now: Date, log: Logger,
): Promise<void> {
  const { memoryEntries, memoryEntryAccountability } = await import("../db/schema.js");
  const { and, eq, lt } = await import("drizzle-orm");
  const { replaceEntry, addAccountabilityDetail } = await import("../memory/store.js");
  const { onAccountabilityChange } = await import("../schedule/hooks.js");
  const date = serviceDate(now, tester);

  // Find active temporary rhythms that have expired
  // #465 F26: the last day counts in full; revert the day AFTER (strict less-than).
  const expiredRhythms = await db.select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.testerId, tester.id),
      eq(memoryEntries.type, "rhythm"),
      eq(memoryEntries.status, "open"),
      lt(memoryEntryAccountability.untilDate, date),
    ));

  for (const { entry, detail } of expiredRhythms) {
    // Walk the replaces_id chain to find the most recent non-temporary version
    let previousId = entry.replacesId;
    let previousText: string | null = null;
    let previousServes: string[] | null = null;
    while (previousId) {
      const [prev] = await db.select({ text: memoryEntries.text, replacesId: memoryEntries.replacesId })
        .from(memoryEntries).where(eq(memoryEntries.id, previousId)).limit(1);
      if (!prev) break;
      const [prevDetail] = await db.select({ untilDate: memoryEntryAccountability.untilDate, serves: memoryEntryAccountability.servesCommitments })
        .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, previousId)).limit(1);
      if (!prevDetail?.untilDate) {
        // Found a non-temporary version
        previousText = prev.text;
        previousServes = prevDetail?.serves ?? null;
        break;
      }
      previousId = prev.replacesId;
    }

    if (previousText) {
      // Revert: create a new version with the old text
      const newEntry = await replaceEntry(db, entry, {
        pageId: entry.pageId, testerId: tester.id, type: "rhythm",
        text: previousText,
      }, now, undefined, undefined, { allowAccountability: true });
      await addAccountabilityDetail(db, newEntry.id, tester.id, {
        servesCommitments: previousServes ?? detail.servesCommitments,
      });
      log.info({ contact: maskNumber(tester.phone), rhythmId: entry.id }, "Temporary rhythm expired; reverted to previous version");
    } else {
      // No non-temporary version: end the rhythm
      await db.update(memoryEntries).set({ status: "done", updatedAt: now }).where(eq(memoryEntries.id, entry.id));
      log.info({ contact: maskNumber(tester.phone), rhythmId: entry.id }, "Temporary rhythm expired; no previous version, rhythm ended");
    }

    await onAccountabilityChange(db, tester.id, now);
  }
}
