/**
 * #420: Filtered views, summary-line computation, pattern counts, stall signal and streak.
 *
 * Everything here is computed on read, never stored.
 */

import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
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

// ─── Summary lines ──────────────────────────────────────────────────────

/** Compute adherence summary from step judgments for a goal page. */
export async function computeAdherence(
  db: Db,
  goalPageId: string,
  asOfDate: string,
): Promise<string | null> {
  // Get all steps on this goal page from the last 28 days with verdicts
  const fourWeeksAgo = dateMinusDays(asOfDate, 28);

  const steps = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "step"),
        gte(memoryEntries.when, fourWeeksAgo),
        lte(memoryEntries.when, asOfDate),
        sql`${memoryEntryAccountability.verdict} is not null`,
      ),
    )
    .orderBy(asc(memoryEntries.when));

  if (steps.length === 0) return null;

  let kept = 0, partlyKept = 0, missed = 0, excused = 0;
  for (const s of steps) {
    switch (s.detail.verdict) {
      case "kept": kept++; break;
      case "partly_kept": partlyKept++; break;
      case "missed": missed++; break;
      case "excused": excused++; break;
    }
  }

  const total = kept + partlyKept + missed + excused;
  const streak = computeStreakFromSteps(steps.map((s) => s.detail));

  const parts: string[] = [`last 4 weeks: ${kept + partlyKept} of ${total} kept`];
  if (excused > 0) parts.push(`${excused} excused`);
  if (missed > 0) parts.push(`${missed} missed`);

  const streakParts: string[] = [];
  if (streak.partlyKept > 0) streakParts.push(`${streak.partlyKept} partly`);
  if (streak.excused > 0) streakParts.push(`${streak.excused} excused`);
  const streakSuffix = streakParts.length > 0 ? ` (${streakParts.join(", ")})` : "";
  parts.push(`streak ${streak.length}${streakSuffix}`);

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

  const steps = await db
    .select({ detail: memoryEntryAccountability, when: memoryEntries.when })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "step"),
        gte(memoryEntries.when, d28),
        lte(memoryEntries.when, asOfDate),
        sql`${memoryEntryAccountability.verdict} is not null`,
      ),
    )
    .orderBy(asc(memoryEntries.when));

  let excused7d = 0, excused28d = 0, partlyKept7d = 0, partlyKept28d = 0;
  let currentMissRun = 0, maxMissRun = 0, constraintBreaks = 0;

  for (const s of steps) {
    const inLast7 = (s.when ?? "") >= d7;
    if (s.detail.verdict === "excused") {
      excused28d++;
      if (inLast7) excused7d++;
    }
    if (s.detail.verdict === "partly_kept") {
      partlyKept28d++;
      if (inLast7) partlyKept7d++;
    }
    if (s.detail.verdict === "missed") {
      currentMissRun++;
      if (currentMissRun > maxMissRun) maxMissRun = currentMissRun;
    } else {
      currentMissRun = 0;
    }
    if (s.detail.constraintBreakNotes) constraintBreaks++;
  }

  return { excused7d, excused28d, partlyKept7d, partlyKept28d, missRunLength: maxMissRun, constraintBreaks };
}

// ─── Stall signal ───────────────────────────────────────────────────────

/** Check for stall: 14 days without progress (a log counting toward the current milestone). */
export async function checkStallSignal(
  db: Db,
  commitmentId: string,
  asOfDate: string,
): Promise<StallSignal | null> {
  const current = await getCurrentMilestone(db, commitmentId);
  if (!current) return null;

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

  const lastProgressDate = lastLog?.when ?? current.entry.createdAt.toISOString().slice(0, 10);
  const days = daysBetween(lastProgressDate, asOfDate);

  if (days >= 14) {
    return { commitmentId, milestoneId: current.entry.id, daysSinceProgress: days };
  }
  return null;
}

// ─── Streak computation ─────────────────────────────────────────────────

interface StreakResult {
  length: number;
  partlyKept: number;
  excused: number;
}

/** Compute streak from an array of detail rows (most recent first after reversal). */
function computeStreakFromSteps(details: Pick<MemoryEntryAccountability, "verdict">[]): StreakResult {
  let length = 0, partlyKept = 0, excused = 0;
  // Walk backward from the most recent
  for (let i = details.length - 1; i >= 0; i--) {
    const v = details[i]!.verdict;
    if (v === "missed") break;
    // Paused periods produce no steps, so they're naturally skipped
    if (v === "kept" || v === "partly_kept" || v === "excused") {
      length++;
      if (v === "partly_kept") partlyKept++;
      if (v === "excused") excused++;
    }
  }
  return { length, partlyKept, excused };
}

/** Compute streak for a commitment (all its steps, ordered by period date). */
export async function computeStreak(
  db: Db,
  goalPageId: string,
  asOfDate: string,
): Promise<StreakResult> {
  const steps = await db
    .select({ detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "step"),
        lte(memoryEntries.when, asOfDate),
        sql`${memoryEntryAccountability.verdict} is not null`,
      ),
    )
    .orderBy(asc(memoryEntries.when));

  return computeStreakFromSteps(steps.map((s) => s.detail));
}

// ─── Goal page view ─────────────────────────────────────────────────────

/** Build a filtered view of a goal page for a given reader role. */
export async function goalPageView(
  db: Db,
  goalPageId: string,
  reader: ReaderRole,
  asOfDate: string,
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
    commitments.push({
      entry: ce,
      detail,
      label: `C${i + 1}`,
      milestones,
      currentMilestone: currentMs,
      routeAtRisk: null, // Set by the planning pass in layer 2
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
  const adherence = reader !== "proof_search" ? await computeAdherence(db, goalPageId, asOfDate) : null;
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
    const stall = await checkStallSignal(db, c.entry.id, asOfDate);
    if (stall) stallSignals.push(stall);
  }

  return {
    page,
    commitments,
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

/** Get active goal pages for a tester, sorted by priority for the coach. */
export async function getActiveGoalPages(
  db: Db,
  testerId: string,
  asOfDate: string,
  limit = 3,
): Promise<MemoryPage[]> {
  // Get all active goal pages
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

  // TODO (layer 2/3): priority = steps due/overdue → nearest milestone → most recent activity
  // For now, return by most recent activity (updatedAt)
  return goalPages.slice(0, limit);
}

// ─── Helpers ────────────────────────────────────────────────────────────

function dateMinusDays(date: string, days: number): string {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  const f = new Date(from + "T12:00:00Z");
  const t = new Date(to + "T12:00:00Z");
  return Math.round((t.getTime() - f.getTime()) / (1000 * 60 * 60 * 24));
}

function daysUntil(date: string): number {
  return daysBetween(new Date().toISOString().slice(0, 10), date);
}
