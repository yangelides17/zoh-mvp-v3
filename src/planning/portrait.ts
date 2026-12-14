/**
 * #442: The planning pass's read view — accountability data formatted for the model's prompt.
 *
 * Builds a text portrait from: active goal pages, commitments, rhythms, milestones,
 * adherence summaries, pattern counts, stall signals, mechanical route facts, schedule,
 * and the person's card/priorities.
 *
 * Used as a cached system-prompt block alongside the planning-pass instructions.
 */

import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  messages,
  scheduleEntries,
  type Tester,
} from "../db/schema.js";
import { goalPageView, computeStreak, getActiveGoalPages, type GoalPageView, type CommitmentView } from "../memory/views.js";
import { pageRef, entryRef } from "../memory/store.js";
import { messageRef } from "../memory/helpers.js";
import { notesSections } from "../memory/person.js";
import { addDays, localClock, serviceDate, weekdayOf } from "../time.js";
import { localDate } from "../coach/state.js";

// ─── Mechanical route facts ───────────────────────────────────────────

/** Amount left, days left, recent pace — for the model to judge route-at-risk. */
async function routeFacts(db: Db, cv: CommitmentView, asOfDate: string): Promise<string | null> {
  if (!cv.currentMilestone) return null;
  const ms = cv.currentMilestone;
  const parts: string[] = [];

  // Days left (if the milestone has a date)
  if (ms.detail.byDate) {
    const today = new Date(asOfDate);
    const target = new Date(ms.detail.byDate);
    const days = Math.ceil((target.getTime() - today.getTime()) / 86_400_000);
    parts.push(`${days} days left`);
  }

  // Amount done vs target (if measured)
  if (ms.detail.measureType && ms.detail.measureAmount) {
    const logs = await db
      .select({ val: memoryEntryAccountability.amountValue })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(
        and(
          eq(memoryEntries.type, "log"),
          eq(memoryEntryAccountability.logMilestoneId, ms.entry.id),
          eq(memoryEntryAccountability.amountLabel, ms.detail.measureLabel!),
        ),
      );
    const done = logs.reduce((s, l) => s + parseFloat(l.val ?? "0"), 0);
    const target = parseFloat(ms.detail.measureAmount);
    const left = target - done;
    parts.push(`${done} of ${target} ${ms.detail.measureLabel ?? ""} done (${left} left)`);

    // Recent pace: logs in the last 7 days
    const weekAgo = addDays(asOfDate, -7);
    const recentLogs = await db
      .select({ val: memoryEntryAccountability.amountValue })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(
        and(
          eq(memoryEntries.type, "log"),
          eq(memoryEntryAccountability.logMilestoneId, ms.entry.id),
          eq(memoryEntryAccountability.amountLabel, ms.detail.measureLabel!),
          gte(memoryEntries.when, weekAgo),
        ),
      );
    const recentTotal = recentLogs.reduce((s, l) => s + parseFloat(l.val ?? "0"), 0);
    parts.push(`pace last 7 days: ${recentTotal} ${ms.detail.measureLabel ?? ""}`);
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

// ─── Format helpers ───────────────────────────────────────────────────

function formatGoal(gv: GoalPageView, streakTexts: Map<string, string>): string {
  const lines: string[] = [];
  const p = gv.page;
  lines.push(`### ${p.title} [${pageRef(p.id)}] — ${p.status}`);
  if (p.about) lines.push(p.about);

  // Summary lines
  if (gv.summaryLines.adherence) lines.push(`Adherence: ${gv.summaryLines.adherence}`);
  if (gv.summaryLines.progress) lines.push(`Progress: ${gv.summaryLines.progress}`);

  // Commitments
  for (const cv of gv.commitments) {
    lines.push(`\n**${cv.label}** [${entryRef(cv.entry.id)}]: ${cv.entry.text} — ${cv.entry.status}`);
    if (cv.detail.riskSince) {
      lines.push(`  ⚠ ROUTE AT RISK since ${cv.detail.riskSince}: ${cv.detail.riskReason ?? "no reason recorded"}`);
    }
    const streak = streakTexts.get(cv.entry.id);
    if (streak) lines.push(`  Streak: ${streak}`);

    // Milestones
    if (cv.milestones.length > 0) {
      lines.push("  Milestones:");
      for (const ms of cv.milestones) {
        const current = ms === cv.currentMilestone ? " ← current" : "";
        const status = ms.entry.status !== "open" ? ` (${ms.entry.status})` : "";
        const datePart = ms.detail.byDate ? ` by ${ms.detail.byDate}` : "";
        const measure = ms.detail.measureType
          ? ` [${ms.detail.measureType}: ${ms.detail.measureAmount ?? "?"} ${ms.detail.measureLabel ?? ""}]`
          : "";
        lines.push(`    ${ms.label}: ${ms.entry.text}${datePart}${measure}${status}${current}`);
      }
    }
  }

  // Rhythms
  for (const r of gv.rhythms) {
    const serves = r.detail.servesCommitments?.length
      ? ` (serves ${r.detail.servesCommitments.join(", ")})`
      : "";
    const temp = r.detail.untilDate ? ` [temporary until ${r.detail.untilDate}]` : "";
    lines.push(`\nRhythm [${entryRef(r.entry.id)}]: ${r.entry.text}${serves}${temp} — ${r.entry.status}`);
  }

  // Patterns
  const pt = gv.patterns;
  if (pt.excused7d || pt.partlyKept7d || pt.missRunLength || pt.constraintBreaks) {
    const parts: string[] = [];
    if (pt.excused7d) parts.push(`${pt.excused7d} excused (7d)`);
    if (pt.excused28d) parts.push(`${pt.excused28d} excused (28d)`);
    if (pt.partlyKept7d) parts.push(`${pt.partlyKept7d} partly kept (7d)`);
    if (pt.missRunLength) parts.push(`miss run: ${pt.missRunLength}`);
    if (pt.constraintBreaks) parts.push(`constraint breaks: ${pt.constraintBreaks}`);
    lines.push(`Patterns: ${parts.join(", ")}`);
  }

  // Stall signals
  for (const s of gv.stallSignals) {
    lines.push(`⚠ Stall: ${s.daysSinceProgress} days without progress on commitment ${entryRef(s.commitmentId)}`);
  }

  return lines.join("\n");
}

// ─── Main builder ─────────────────────────────────────────────────────

export interface PlanningPortrait {
  text: string;
  goalViews: GoalPageView[];
}

/** Build the planning pass's portrait text. */
export async function buildPlanningPortrait(
  db: Db,
  tester: Tester,
  now: Date,
): Promise<PlanningPortrait> {
  const date = serviceDate(now, tester);
  const tz = tester.timeZone;
  const sections: string[] = [];

  // Person card and priorities
  sections.push(...(await notesSections(db, tester)));

  // Active goal pages
  const goalPages = await getActiveGoalPages(db, tester.id, date);
  const goalViews: GoalPageView[] = [];
  const streakTexts = new Map<string, string>();

  for (const gp of goalPages) {
    const gv = await goalPageView(db, gp.id, "planning_pass", date);
    goalViews.push(gv);

    // Compute streaks per commitment
    for (const cv of gv.commitments) {
      if (cv.entry.status !== "open") continue;
      const streak = await computeStreak(db, gv.page.id, date);
      if (streak.length > 0) {
        const parts = [`streak ${streak.length}`];
        if (streak.partlyKept) parts.push(`${streak.partlyKept} partly`);
        if (streak.excused) parts.push(`${streak.excused} excused`);
        streakTexts.set(cv.entry.id, parts.join(", "));
      }
    }

    // Mechanical route facts per commitment
    const goalLines: string[] = [formatGoal(gv, streakTexts)];
    for (const cv of gv.commitments) {
      const facts = await routeFacts(db, cv, date);
      if (facts) goalLines.push(`  Route facts for ${cv.label}: ${facts}`);
    }
    sections.push(goalLines.join("\n"));
  }

  if (goalViews.length === 0) {
    sections.push("No active goals.");
  }

  // Recent steps (open/overdue for judging)
  const openSteps = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.testerId, tester.id),
        eq(memoryEntries.type, "step"),
        eq(memoryEntries.status, "open"),
      ),
    )
    .orderBy(asc(memoryEntries.when));

  if (openSteps.length > 0) {
    sections.push("\n## Open steps");
    for (const s of openSteps) {
      const period = s.detail.period ?? "day";
      const when = s.entry.when ?? "no date";
      sections.push(`[${entryRef(s.entry.id)}] ${s.entry.text} — ${period} ${when}`);
    }
  }

  // Schedule: next 3 days
  const scheduleDates: string[] = [];
  for (let i = 0; i < 3; i++) scheduleDates.push(addDays(date, i));
  const schedFrom = new Date(`${scheduleDates[0]}T00:00:00`);
  const schedTo = new Date(`${scheduleDates[2]}T23:59:59`);
  const upcoming = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.status, "pending"),
        gte(scheduleEntries.dueAt, schedFrom),
        lte(scheduleEntries.dueAt, schedTo),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));

  if (upcoming.length > 0) {
    sections.push(`\n## Schedule (next 3 days: ${scheduleDates.join(", ")})`);
    for (const e of upcoming) {
      const time = localClock(e.dueAt, tz);
      const d = localDate(e.dueAt, tz);
      const dow = weekdayOf(d).slice(0, 3);
      sections.push(`${dow} ${d} ${time}: ${e.purpose} — ${e.why ?? ""} [${e.id}]`);
    }
  }

  // Goal proposals pending
  const { goalProposals } = await import("../db/schema.js");
  const proposals = await db
    .select()
    .from(goalProposals)
    .where(and(eq(goalProposals.testerId, tester.id), eq(goalProposals.status, "proposed")));
  if (proposals.length > 0) {
    sections.push("\n## Pending goal proposals");
    for (const p of proposals) {
      sections.push(`Signal: ${p.signal}`);
    }
  }

  return {
    text: sections.join("\n"),
    goalViews,
  };
}
