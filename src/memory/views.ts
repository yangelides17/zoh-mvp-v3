/**
 * #420: Filtered views, summary-line computation, pattern counts, stall signal and streak.
 *
 * Everything here is computed on read, never stored.
 */

import { and, asc, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  type MemoryEntry,
  type MemoryEntryAccountability,
  type MemoryPage,
  type Verdict,
} from "../db/schema.js";
import { getMilestonesForCommitment, getCommitmentsForGoal, getCurrentMilestone, type MilestoneView } from "./milestone-tools.js";
import { getAccountabilityDetailBatch } from "./store.js";
import { localDate } from "../coach/state.js";

// ─── Types ──────────────────────────────────────────────────────────────

export type ReaderRole = "coach" | "memory_pass" | "planning_pass" | "proof_search";

export interface CommitmentView {
  entry: MemoryEntry;
  detail: MemoryEntryAccountability;
  label: string;
  milestones: MilestoneView[];
  currentMilestone: MilestoneView | null;
  routeAtRisk: { since: string; reason: string } | null;
}

export interface GoalPageView {
  page: MemoryPage;
  commitments: CommitmentView[];
  /** True when every commitment on this goal is closed (done/dropped/forgotten) — the coach should ask the person whether the goal is finished. */
  noLiveCommitment: boolean;
  /** The date (YYYY-MM-DD) the last commitment was closed, or null. The planning brief waits 3 days before flagging it. */
  noLiveCommitmentSince: string | null;
  rhythms: { entry: MemoryEntry; detail: MemoryEntryAccountability }[];
  steps: { entry: MemoryEntry; detail: MemoryEntryAccountability }[];
  logs: { entry: MemoryEntry; detail: MemoryEntryAccountability }[];
  knowledge: MemoryEntry[];
  summaryLines: { adherence: string | null; progress: string | null };
  patterns: PatternCounts;
  stallSignals: StallSignal[];
}

export interface PatternCounts {
  excused7d: number;
  excused28d: number;
  partlyKept7d: number;
  partlyKept28d: number;
  missRunLength: number;
  constraintBreaks: number;
}

export interface StallSignal {
  commitmentId: string;
  milestoneId: string;
  daysSinceProgress: number;
}

// ─── Judged steps (#445: what the weekly recap, the slip cap and the console read) ─────

export interface JudgedStep {
  stepId: string;
  /** The step's day (or its week's Monday). */
  date: string;
  text: string;
  verdict: Verdict;
  reason: string | null;
  goalPageId: string;
  judgedAt: Date;
}

/** A person's steps with a current verdict whose period falls in [fromDate, toDate], oldest first. */
export async function judgedSteps(db: Db, testerId: string, fromDate: string, toDate: string): Promise<JudgedStep[]> {
  const step = alias(memoryEntries, "judged_step");
  const rows = await db
    .select({
      stepId: step.id, date: step.when, text: step.text, goalPageId: step.pageId,
      verdict: memoryEntryAccountability.verdict, reason: memoryEntryAccountability.verdictReason, judgedAt: memoryEntries.createdAt,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .innerJoin(step, eq(step.id, memoryEntryAccountability.judgmentStepId))
    .where(and(
      eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"),
      isNotNull(memoryEntryAccountability.verdict), gte(step.when, fromDate), lte(step.when, toDate),
    ))
    .orderBy(asc(step.when), asc(memoryEntries.createdAt));
  return rows.map((r) => ({ ...r, date: r.date!, verdict: r.verdict as Verdict }));
}

/** How many of their most recent judged steps, up to `date`, were missed with nothing kept, partly kept or excused since. */
export async function missesInARow(db: Db, testerId: string, date: string): Promise<number> {
  const recent = (await judgedSteps(db, testerId, dateMinusDays(date, 14), date)).reverse();
  const firstOther = recent.findIndex((j) => j.verdict !== "missed");
  return firstOther === -1 ? recent.length : firstOther;
}

// ─── Summary lines ──────────────────────────────────────────────────────

/** Compute adherence summary from step judgments for a goal page. */
/** Query current judgments for steps on a goal page within a date range. */
async function getJudgmentsForGoal(
  db: Db,
  goalPageId: string,
  fromDate: string,
  toDate: string,
): Promise<{ stepWhen: string | null; verdict: Verdict }[]> {
  // Alias for the step entries so we can filter by goal page and date
  const rows = await db
    .select({
      verdict: memoryEntryAccountability.verdict,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        sql`${memoryEntryAccountability.verdict} is not null`,
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) >= ${fromDate}`,
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) <= ${toDate}`,
      ),
    );
  return rows.map((r) => ({ stepWhen: r.stepWhen, verdict: r.verdict as Verdict }));
}

export async function computeAdherence(
  db: Db,
  goalPageId: string,
  asOfDate: string,
  timeZone: string,
  /** #465 N24 (DEC-38): optional commitment scope for per-commitment streak. */
  commitmentId?: string,
): Promise<string | null> {
  const fourWeeksAgo = dateMinusDays(asOfDate, 28);
  const judgments = await getJudgmentsForGoal(db, goalPageId, fourWeeksAgo, asOfDate);

  if (judgments.length === 0) return null;

  let kept = 0, partlyKept = 0, missed = 0, excused = 0;
  for (const j of judgments) {
    switch (j.verdict) {
      case "kept": kept++; break;
      case "partly_kept": partlyKept++; break;
      case "missed": missed++; break;
      case "excused": excused++; break;
    }
  }

  const total = kept + partlyKept + missed + excused;

  const parts: string[] = [`last 4 weeks: ${kept + partlyKept} of ${total} kept`];
  if (excused > 0) parts.push(`${excused} excused`);
  if (missed > 0) parts.push(`${missed} missed`);

  // #465 N24 (DEC-38): streak is per commitment, shown on the commitment line, not the goal-wide adherence.
  // Only include in adherence when a specific commitmentId is given (callers that need it).
  if (commitmentId) {
    const streak = await computeStreak(db, goalPageId, asOfDate, timeZone, commitmentId);
    if (streak) {
      const streakParts: string[] = [];
      if (streak.partlyKept > 0) streakParts.push(`${streak.partlyKept} partly`);
      if (streak.excused > 0) streakParts.push(`${streak.excused} excused`);
      const streakSuffix = streakParts.length > 0 ? ` (${streakParts.join(", ")})` : "";
      parts.push(`streak ${streak.length}${streakSuffix}`);
    }
  }

  return parts.join(" · ");
}

/** Compute progress summary from milestones for a commitment. */
export async function computeProgress(
  db: Db,
  commitmentId: string,
): Promise<string | null> {
  const current = await getCurrentMilestone(db, commitmentId);
  if (!current) return null;
  if (!current.detail.measureType) {
    // No measure — just show the milestone text and optional date
    const datePart = current.detail.byDate ? `, by ${current.detail.byDate}` : "";
    return `${current.label}: ${current.entry.text}${datePart}`;
  }

  if (current.detail.measureType === "total") {
    return computeTotalProgress(db, current);
  } else {
    return computeThresholdProgress(db, current);
  }
}

async function computeTotalProgress(db: Db, milestone: MilestoneView): Promise<string> {
  const logs = await db
    .select({ detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntryAccountability.logMilestoneId, milestone.entry.id),
        eq(memoryEntryAccountability.amountLabel, milestone.detail.measureLabel!),
      ),
    );

  let sum = 0;
  for (const l of logs) {
    sum += parseFloat(l.detail.amountValue ?? "0");
  }

  const target = parseFloat(milestone.detail.measureAmount ?? "0");
  const datePart = milestone.detail.byDate ? `, ${daysUntil(milestone.detail.byDate)} days left` : "";
  return `${milestone.label}: ${sum} of ${target} ${milestone.detail.measureLabel}${datePart}`;
}

async function computeThresholdProgress(db: Db, milestone: MilestoneView): Promise<string> {
  const logs = await db
    .select({ detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntryAccountability.logMilestoneId, milestone.entry.id),
        eq(memoryEntryAccountability.amountLabel, milestone.detail.measureLabel!),
      ),
    );

  if (logs.length === 0) return `${milestone.label}: no data yet`;

  const isLower = milestone.detail.measureDirection === "lower";
  let best = parseFloat(logs[0]!.detail.amountValue ?? "0");
  for (const l of logs) {
    const val = parseFloat(l.detail.amountValue ?? "0");
    if (isLower ? val < best : val > best) best = val;
  }

  const target = parseFloat(milestone.detail.measureAmount ?? "0");
  const direction = isLower ? "under" : "over";
  return `${milestone.label}: current ${direction} ${target} · best ${best}`;
}

// ─── Pattern counts ─────────────────────────────────────────────────────

export async function computePatterns(
  db: Db,
  goalPageId: string,
  asOfDate: string,
): Promise<PatternCounts> {
  const d28 = dateMinusDays(asOfDate, 28);
  const d7 = dateMinusDays(asOfDate, 7);

  // Query judgments with their step dates and constraint break notes
  const judgments = await db
    .select({
      verdict: memoryEntryAccountability.verdict,
      constraintBreakNotes: memoryEntryAccountability.constraintBreakNotes,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        sql`${memoryEntryAccountability.verdict} is not null`,
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) >= ${d28}`,
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) <= ${asOfDate}`,
      ),
    );

  let excused7d = 0, excused28d = 0, partlyKept7d = 0, partlyKept28d = 0;
  let currentMissRun = 0, maxMissRun = 0, constraintBreaks = 0;

  // Sort by step date for miss-run calculation
  const sorted = [...judgments].sort((a, b) => (a.stepWhen ?? "").localeCompare(b.stepWhen ?? ""));

  for (const j of sorted) {
    const inLast7 = (j.stepWhen ?? "") >= d7;
    if (j.verdict === "excused") {
      excused28d++;
      if (inLast7) excused7d++;
    }
    if (j.verdict === "partly_kept") {
      partlyKept28d++;
      if (inLast7) partlyKept7d++;
    }
    if (j.verdict === "missed") {
      currentMissRun++;
      if (currentMissRun > maxMissRun) maxMissRun = currentMissRun;
    } else {
      currentMissRun = 0;
    }
    if (j.constraintBreakNotes) constraintBreaks++;
  }

  return { excused7d, excused28d, partlyKept7d, partlyKept28d, missRunLength: maxMissRun, constraintBreaks };
}

// ─── Stall signal ───────────────────────────────────────────────────────

/**
 * Check for stall: 14 days without progress (a log counting toward the current milestone).
 * #444: not while a dated to-do or follow-up linked to the commitment is still open and not yet due.
 * That is how "waiting on someone" is held: ZOH checks back on the date, and the stall returns after it.
 */
export async function checkStallSignal(
  db: Db,
  commitmentId: string,
  asOfDate: string,
  timeZone: string,
): Promise<StallSignal | null> {
  const current = await getCurrentMilestone(db, commitmentId);
  if (!current) return null;

  const [waiting] = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        inArray(memoryEntries.type, ["todo", "followup"]),
        eq(memoryEntries.status, "open"),
        eq(memoryEntryAccountability.commitmentId, commitmentId),
        sql`${memoryEntries.when} >= ${asOfDate}`,
      ),
    )
    .limit(1);
  if (waiting) return null;

  const [lastLog] = await db
    .select({ when: memoryEntries.when })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntryAccountability.logMilestoneId, current.entry.id),
      ),
    )
    .orderBy(desc(memoryEntries.when))
    .limit(1);

  // F24: when there's no log, count stall from when this milestone became current,
  // not from when it was created. It became current when the previous one was closed.
  let becameCurrentDate: string;
  if (lastLog?.when) {
    becameCurrentDate = lastLog.when;
  } else {
    // Find the most recently closed milestone before this one (its closedOn is when this one became current)
    const allMilestones = await getMilestonesForCommitment(db, commitmentId);
    const closedBefore = allMilestones
      .filter((m) => m.entry.status === "done" && m.detail.closedOn)
      .sort((a, b) => (b.detail.closedOn ?? "").localeCompare(a.detail.closedOn ?? ""));
    becameCurrentDate = closedBefore[0]?.detail.closedOn
      ?? localDate(current.entry.createdAt, timeZone);
  }
  const days = daysBetween(becameCurrentDate, asOfDate);

  if (days >= 14) {
    return { commitmentId, milestoneId: current.entry.id, daysSinceProgress: days };
  }
  return null;
}

// ─── Streak computation ─────────────────────────────────────────────────

export interface StreakResult {
  length: number;
  partlyKept: number;
  excused: number;
}

/** Compute streak from an ordered array of verdicts (oldest first). Used for daily steps. */
function computeStreakFromVerdicts(verdicts: Verdict[]): StreakResult {
  let length = 0, partlyKept = 0, excused = 0;
  for (let i = verdicts.length - 1; i >= 0; i--) {
    const v = verdicts[i]!;
    if (v === "missed") break;
    if (v === "kept" || v === "partly_kept" || v === "excused") {
      length++;
      if (v === "partly_kept") partlyKept++;
      if (v === "excused") excused++;
    }
  }
  return { length, partlyKept, excused };
}

/**
 * #465 N21 (DEC-1): compute a weekly streak from verdicts grouped by week.
 * A week counts toward the streak if the number of non-missed verdicts >= the agreed count.
 * Kept, partly_kept and excused all count toward meeting the agreed count.
 *
 * #465 N23 (DEC-4): the first partial week (commitment started mid-week) can't break the streak.
 * #465 N22 (DEC-5): a break partway through lowers the week's agreed count proportionally.
 */
function computeWeeklyStreak(
  weeks: { monday: string; verdicts: Verdict[]; agreedCount: number; isFirstPartial: boolean }[],
): StreakResult {
  let length = 0, partlyKept = 0, excused = 0;
  // Walk backward from the most recent week
  for (let i = weeks.length - 1; i >= 0; i--) {
    const w = weeks[i]!;
    if (w.agreedCount <= 0) continue; // Week entirely on break — not counted
    const metCount = w.verdicts.filter((v) => v === "kept" || v === "partly_kept" || v === "excused").length;
    const weekMet = metCount >= w.agreedCount;
    if (!weekMet && !w.isFirstPartial) break; // Missed week breaks the streak (unless first partial)
    if (w.isFirstPartial) continue; // First partial week can't break or count
    if (weekMet) {
      length++;
      const pk = w.verdicts.filter((v) => v === "partly_kept").length;
      const ex = w.verdicts.filter((v) => v === "excused").length;
      partlyKept += pk;
      excused += ex;
    }
  }
  return { length, partlyKept, excused };
}

/**
 * Compute streak for a commitment on a goal page.
 *
 * #465 N24 (DEC-38): one streak per commitment, none for route-only. When commitmentId is
 * provided, only steps for that commitment are counted. Without it, all steps on the goal page
 * are counted (backward compat for callers that haven't been updated yet).
 *
 * #444: only count judgments on steps that carry a rhythm_version_id — route-only steps (no rhythm)
 * never count, so route-only goals have no streak.
 *
 * #465 N21 (DEC-1): weekly steps count by week, not by step. Daily steps count individually.
 */
export async function computeStreak(
  db: Db,
  goalPageId: string,
  asOfDate: string,
  timeZone: string,
  commitmentId?: string,
): Promise<StreakResult | null> {
  // Join through the step to check rhythm_version_id, period and commitment
  const judgments = await db
    .select({
      verdict: memoryEntryAccountability.verdict,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
      rhythmVersionId: sql<string | null>`(select rhythm_version_id from memory_entry_accountability sa where sa.entry_id = ${memoryEntryAccountability.judgmentStepId})`,
      stepPeriod: sql<string | null>`(select period from memory_entry_accountability sa where sa.entry_id = ${memoryEntryAccountability.judgmentStepId})`,
      stepCommitmentId: sql<string | null>`(select commitment_id from memory_entry_accountability sa where sa.entry_id = ${memoryEntryAccountability.judgmentStepId})`,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "judgment"),
        eq(memoryEntries.status, "current"),
        sql`${memoryEntryAccountability.verdict} is not null`,
        sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) <= ${asOfDate}`,
      ),
    );

  // Only count steps with a rhythm version (DEC-38: route-only have no streak)
  let withRhythm = judgments.filter((j) => j.rhythmVersionId != null);
  // #465 N24: scope to one commitment when given
  if (commitmentId) {
    withRhythm = withRhythm.filter((j) => j.stepCommitmentId === commitmentId);
  }
  if (withRhythm.length === 0) return null;

  // Streak restart / anchor cutoff
  const latestRhythmIds = [...new Set(withRhythm.map((j) => j.rhythmVersionId!))];
  let restartCutoff: Date | null = null;
  let anchorCutoff: string | null = null;
  for (const rvId of latestRhythmIds) {
    const [rv] = await db.select({
      streakChoice: memoryEntryAccountability.streakChoice,
      streakAnchorDate: memoryEntryAccountability.streakAnchorDate,
      createdAt: memoryEntries.createdAt,
    })
      .from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(eq(memoryEntryAccountability.entryId, rvId)).limit(1);
    if (rv?.streakChoice === "restart" && rv.createdAt) {
      if (!restartCutoff || rv.createdAt > restartCutoff) restartCutoff = rv.createdAt;
    }
    if (rv?.streakAnchorDate) {
      if (!anchorCutoff || rv.streakAnchorDate > anchorCutoff) anchorCutoff = rv.streakAnchorDate;
    }
  }

  let effectiveCutoffDate: string | null = null;
  if (restartCutoff) {
    effectiveCutoffDate = localDate(restartCutoff, timeZone);
  }
  if (anchorCutoff) {
    if (!effectiveCutoffDate || anchorCutoff > effectiveCutoffDate) {
      effectiveCutoffDate = anchorCutoff;
    }
  }

  let filtered = withRhythm;
  if (effectiveCutoffDate) {
    filtered = withRhythm.filter((j) => (j.stepWhen ?? "") >= effectiveCutoffDate);
  }
  if (filtered.length === 0) return null;

  const sorted = [...filtered].sort((a, b) => (a.stepWhen ?? "").localeCompare(b.stepWhen ?? ""));

  // #465 N21: split into daily and weekly steps
  const daily = sorted.filter((j) => j.stepPeriod !== "week");
  const weekly = sorted.filter((j) => j.stepPeriod === "week");

  if (weekly.length > 0) {
    // Weekly streak: group by the step's Monday (stepWhen for weekly steps)
    // #465 N21: only include weeks that are over (Sunday < asOfDate).
    const weekMap = new Map<string, Verdict[]>();
    for (const j of weekly) {
      const monday = j.stepWhen ?? "";
      const sunday = dateMinusDays(monday, -6);
      if (sunday >= asOfDate) continue; // week not over yet
      if (!weekMap.has(monday)) weekMap.set(monday, []);
      weekMap.get(monday)!.push(j.verdict as Verdict);
    }
    if (weekMap.size === 0) return daily.length > 0 ? computeStreakFromVerdicts(daily.map((j) => j.verdict as Verdict)) : null;

    // The commitment's createdAt determines if the first week is partial (N23)
    let commitmentCreatedDate: string | null = null;
    let testerId: string | null = null;
    if (commitmentId) {
      const [cRow] = await db.select({ createdAt: memoryEntries.createdAt, testerId: memoryEntries.testerId })
        .from(memoryEntries).where(eq(memoryEntries.id, commitmentId)).limit(1);
      if (cRow) {
        commitmentCreatedDate = localDate(cRow.createdAt, timeZone);
        testerId = cRow.testerId;
      }
    }

    // #465 N22 (DEC-5): load pauses to check for breaks overlapping each week
    const { pausesSince } = await import("../testers/pauses.js");
    const { addDays: ad, zonedTime: zt } = await import("../time.js");
    const mondays = [...weekMap.keys()].sort();
    const earliestMonday = mondays[0]!;
    const pauses = testerId ? await pausesSince(db, testerId, zt(earliestMonday, "00:00", timeZone)) : [];

    // #465 N21: the agreed count per week is ALL non-dropped weekly steps for the commitment,
    // not just the judged ones. Query the full set once.
    const stepCountByWeek = new Map<string, number>();
    if (commitmentId) {
      const { ne } = await import("drizzle-orm");
      const allSteps = await db.select({ when: memoryEntries.when })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(
          eq(memoryEntries.testerId, testerId ?? ""),
          eq(memoryEntries.type, "step"),
          ne(memoryEntries.status, "dropped"),
          eq(memoryEntryAccountability.commitmentId, commitmentId),
          eq(memoryEntryAccountability.period, "week"),
        ));
      for (const s of allSteps) {
        const w = s.when ?? "";
        stepCountByWeek.set(w, (stepCountByWeek.get(w) ?? 0) + 1);
      }
    }

    const weeks = await Promise.all(mondays.map(async (monday) => {
      const verdicts = weekMap.get(monday)!;
      const fullAgreed = commitmentId ? (stepCountByWeek.get(monday) ?? verdicts.length) : verdicts.length;

      // N22 (DEC-5): count how many days in this week were on a break
      let breakDays = 0;
      for (let d = 0; d < 7; d++) {
        const dayDate = ad(monday, d);
        const dayEnd = zt(dayDate, "23:59", timeZone).getTime();
        const onBreak = pauses.some((p) =>
          p.startedAt.getTime() <= dayEnd && (p.endedAt === null || p.endedAt.getTime() > dayEnd),
        );
        if (onBreak) breakDays++;
      }
      const activeDays = 7 - breakDays;
      // Prorate: ceil(fullAgreed * activeDays / 7), minimum 1 when activeDays > 0, 0 when entirely on break
      const agreedCount = activeDays <= 0 ? 0 : Math.max(1, Math.ceil(fullAgreed * activeDays / 7));

      // N23: is this the first partial week?
      let isFirstPartial = false;
      if (commitmentCreatedDate && monday === mondays[0]) {
        if (commitmentCreatedDate > monday) isFirstPartial = true;
      }
      return { monday, verdicts, agreedCount, isFirstPartial };
    }));

    return computeWeeklyStreak(weeks);
  }

  // Daily streak: unchanged
  return computeStreakFromVerdicts(daily.map((j) => j.verdict as Verdict));
}

// ─── Goal page view ─────────────────────────────────────────────────────

/** Build a filtered view of a goal page for a given reader role. */
export async function goalPageView(
  db: Db,
  goalPageId: string,
  reader: ReaderRole,
  asOfDate: string,
  timeZone: string,
): Promise<GoalPageView> {
  const [page] = await db.select().from(memoryPages).where(eq(memoryPages.id, goalPageId)).limit(1);
  if (!page) throw new Error(`Goal page ${goalPageId} not found`);

  // Get all entries on this page
  const allEntries = await db
    .select()
    .from(memoryEntries)
    .where(eq(memoryEntries.pageId, goalPageId))
    .orderBy(asc(memoryEntries.createdAt));

  // Batch-load detail rows
  const detailMap = await getAccountabilityDetailBatch(db, allEntries.map((e) => e.id));

  // Split by type
  const commitmentEntries = allEntries.filter((e) => e.type === "commitment");
  const rhythmEntries = allEntries.filter((e) => e.type === "rhythm");
  const stepEntries = allEntries.filter((e) => e.type === "step");
  const logEntries = allEntries.filter((e) => e.type === "log");
  const knowledgeEntries = allEntries.filter((e) =>
    !["commitment", "rhythm", "step", "log", "judgment", "milestone"].includes(e.type),
  );

  // Build commitment views
  const commitments: CommitmentView[] = [];
  for (let i = 0; i < commitmentEntries.length; i++) {
    const ce = commitmentEntries[i]!;
    const detail = detailMap.get(ce.id);
    if (!detail) continue;
    const milestones = await getMilestonesForCommitment(db, ce.id);
    const currentMs = milestones.find((m) => m.entry.status === "open") ?? null;
    // F23: read the stored route-at-risk flag
    const routeAtRisk = detail.riskSince && detail.riskReason
      ? { since: detail.riskSince, reason: detail.riskReason }
      : null;
    commitments.push({
      entry: ce,
      detail,
      label: `C${i + 1}`,
      milestones,
      currentMilestone: currentMs,
      routeAtRisk,
    });
  }

  // Apply reader filters for steps
  let filteredSteps = stepEntries;
  if (reader === "coach") {
    // Today's and overdue steps
    filteredSteps = stepEntries.filter((s) => (s.when ?? "") <= asOfDate);
  } else if (reader === "planning_pass") {
    // Recent judgments and logs — handled via patterns
    filteredSteps = stepEntries;
  } else if (reader === "proof_search") {
    filteredSteps = stepEntries;
  }

  const stepsWithDetail = filteredSteps
    .map((e) => ({ entry: e, detail: detailMap.get(e.id)! }))
    .filter((s) => s.detail);

  const logsWithDetail = logEntries
    .map((e) => ({ entry: e, detail: detailMap.get(e.id)! }))
    .filter((l) => l.detail);

  const rhythmsWithDetail = rhythmEntries
    .map((e) => ({ entry: e, detail: detailMap.get(e.id)! }))
    .filter((r) => r.detail);

  // Summary lines
  const adherence = reader !== "proof_search" ? await computeAdherence(db, goalPageId, asOfDate, timeZone) : null;
  let progress: string | null = null;
  if (commitments.length > 0 && reader !== "proof_search") {
    // Progress for the first commitment with a current milestone
    for (const c of commitments) {
      progress = await computeProgress(db, c.entry.id);
      if (progress) break;
    }
  }

  // Patterns
  const patterns = reader === "planning_pass" || reader === "coach"
    ? await computePatterns(db, goalPageId, asOfDate)
    : { excused7d: 0, excused28d: 0, partlyKept7d: 0, partlyKept28d: 0, missRunLength: 0, constraintBreaks: 0 };

  // Stall signals
  const stallSignals: StallSignal[] = [];
  for (const c of commitments) {
    if (c.entry.status !== "open") continue;
    const stall = await checkStallSignal(db, c.entry.id, asOfDate, timeZone);
    if (stall) stallSignals.push(stall);
  }

  const noLiveCommitment = commitments.length > 0 && commitments.every((c) => c.entry.status !== "open" && c.entry.status !== "paused");
  const noLiveCommitmentSince = noLiveCommitment
    ? commitments.reduce<string | null>((latest, c) => {
        const d = c.entry.updatedAt.toISOString().slice(0, 10); // utc-ok: #465 N6 noLiveCommitmentSince
        return !latest || d > latest ? d : latest;
      }, null)
    : null;

  return {
    page,
    commitments,
    noLiveCommitment,
    noLiveCommitmentSince,
    rhythms: rhythmsWithDetail,
    steps: stepsWithDetail,
    logs: logsWithDetail,
    knowledge: reader === "proof_search" ? [] : knowledgeEntries,
    summaryLines: { adherence, progress },
    patterns,
    stallSignals,
  };
}

// ─── Multi-goal view (for the coach's memory block) ─────────────────────

/**
 * Get active goal pages for a tester, sorted by most recent activity.
 * #465 F13: no default limit — returns all active goals. Callers that need a subset pass a limit.
 */
export async function getActiveGoalPages(
  db: Db,
  testerId: string,
  asOfDate: string,
  limit?: number,
): Promise<MemoryPage[]> {
  const goalPages = await db
    .select()
    .from(memoryPages)
    .where(
      and(
        eq(memoryPages.testerId, testerId),
        eq(memoryPages.kind, "goal"),
        inArray(memoryPages.status, ["active"]),
      ),
    )
    .orderBy(desc(memoryPages.updatedAt));
  return limit ? goalPages.slice(0, limit) : goalPages;
}

// ─── Helpers ────────────────────────────────────────────────────────────

function dateMinusDays(date: string, days: number): string {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10); // utc-ok: pure date arithmetic on UTC noon
}

function daysBetween(from: string, to: string): number {
  const f = new Date(from + "T12:00:00Z");
  const t = new Date(to + "T12:00:00Z");
  return Math.round((t.getTime() - f.getTime()) / (1000 * 60 * 60 * 24));
}

function daysUntil(date: string): number {
  return daysBetween(new Date().toISOString().slice(0, 10), date); // utc-ok: pure date arithmetic
}
