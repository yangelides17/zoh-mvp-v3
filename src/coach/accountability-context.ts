/**
 * #443: Accountability block for the coach's system prompt.
 *
 * Up to 3 goals in full (code-enforced). Priority:
 * (a) has steps due/overdue today, (b) nearest milestone date, (c) most recent activity.
 * Per goal: commitments, milestones, rhythms, today's steps, streaks, summary lines, patterns.
 * One line each for the rest.
 *
 * Also includes pending goal proposals and today's agenda with step/commitment pointers.
 */

import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  goalProposals,
  memoryEntries,
  memoryEntryAccountability,
  scheduleEntries,
  schedulePointers,
  type Tester,
} from "../db/schema.js";
import { goalPageView, computeStreak, getActiveGoalPages, type GoalPageView } from "../memory/views.js";
import { pageRef, entryRef } from "../memory/store.js";
import { addDays, localClock, serviceDate, weekdayOf } from "../time.js";
import { localDate } from "./state.js";

/** Max goals shown in full. */
const MAX_FULL_GOALS = 3;

/** Build the accountability data block for the coach's system prompt.
 *  The instructions are always loaded separately (Fix 2); this is data only. */
export async function accountabilityBlock(db: Db, tester: Tester, now: Date): Promise<string> {
  const date = serviceDate(now, tester);
  const tz = tester.timeZone;
  const sections: string[] = ["# ACCOUNTABILITY STATE"];

  const goalPages = await getActiveGoalPages(db, tester.id, date);
  if (goalPages.length === 0) {
    sections.push("No active goals.");
    return sections.join("\n");
  }

  {
    // Load all views for priority sorting
    const views: { gv: GoalPageView; priority: { hasDueSteps: boolean; nearestMilestoneDate: string | null; latestActivity: Date } }[] = [];

    for (const gp of goalPages) {
      const gv = await goalPageView(db, gp.id, "coach", date, tz);
      const hasDueSteps = gv.steps.some((s) => s.entry.status === "open" && (s.entry.when ?? "") <= date);
      const milestoneDates = gv.commitments
        .flatMap((c) => c.milestones.filter((m) => m.entry.status === "open" && m.detail.byDate).map((m) => m.detail.byDate!))
        .sort();
      const nearestMilestoneDate = milestoneDates[0] ?? null;
      const latestActivity = gv.commitments.reduce((latest, c) => {
        const e = c.entry.updatedAt ?? c.entry.createdAt;
        return e > latest ? e : latest;
      }, gp.updatedAt ?? gp.createdAt);

      views.push({ gv, priority: { hasDueSteps, nearestMilestoneDate, latestActivity } });
    }

    // Sort by priority
    views.sort((a, b) => {
      if (a.priority.hasDueSteps !== b.priority.hasDueSteps) return a.priority.hasDueSteps ? -1 : 1;
      if (a.priority.nearestMilestoneDate !== b.priority.nearestMilestoneDate) {
        if (!a.priority.nearestMilestoneDate) return 1;
        if (!b.priority.nearestMilestoneDate) return -1;
        return a.priority.nearestMilestoneDate.localeCompare(b.priority.nearestMilestoneDate);
      }
      return b.priority.latestActivity.getTime() - a.priority.latestActivity.getTime();
    });

    // Top 3 in full, rest in one line
    for (let i = 0; i < views.length; i++) {
      const { gv } = views[i]!;
      if (i < MAX_FULL_GOALS) {
        sections.push(await formatGoalFull(db, gv, date, tz, tester.id));
      } else {
        const latest = views[i]!.priority.latestActivity;
        sections.push(`${gv.page.title} [${pageRef(gv.page.id)}] — ${gv.page.status} (last activity: ${localDate(latest, tz)})`);
      }
    }
  }

  // #465 N25 (DEC-9): show recent no_word misses so ZOH asks instead of tells.
  const [recentNoWord] = await db.select({
    stepWhen: sql<string>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
  })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.testerId, tester.id),
      eq(memoryEntries.type, "judgment"),
      eq(memoryEntries.status, "current"),
      eq(memoryEntryAccountability.verdict, "missed"),
      eq(memoryEntryAccountability.missedBasis, "no_word"),
    ))
    .orderBy(sql`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId}) desc`)
    .limit(1);
  // Only show if the step was within the last 2 days (not stale misses from weeks ago).
  if (recentNoWord && recentNoWord.stepWhen) {
    const { addDays: ad } = await import("../time.js");
    const cutoff = ad(date, -2);
    if (recentNoWord.stepWhen >= cutoff) {
      sections.push(`\n⚠ Last missed step (${recentNoWord.stepWhen}) was recorded as no_word — when you text about it, ask how it went rather than assuming they missed it. A late report can still change the verdict.`);
    }
  }

  // Pending goal proposals
  const proposals = await db.select().from(goalProposals)
    .where(and(eq(goalProposals.testerId, tester.id), eq(goalProposals.status, "proposed")));
  if (proposals.length > 0) {
    sections.push("\n## Goal proposals (from the planning pass)");
    sections.push("Raise one when it fits naturally in conversation. Use accept_goal_proposal or decline_goal_proposal.");
    for (const p of proposals) {
      sections.push(`- "${p.signal}" (id: ${p.id})`);
    }
  }

  // Today's agenda: pending schedule entries for the next 24h with pointers
  const agendaFrom = now;
  const agendaTo = new Date(now.getTime() + 24 * 60 * 60_000);
  const agenda = await db.select().from(scheduleEntries).where(and(
    eq(scheduleEntries.testerId, tester.id),
    eq(scheduleEntries.status, "pending"),
    gte(scheduleEntries.dueAt, agendaFrom),
    lte(scheduleEntries.dueAt, agendaTo),
  )).orderBy(asc(scheduleEntries.dueAt));

  if (agenda.length > 0) {
    sections.push(`\n## Today's agenda (${agenda.length} entries)`);
    for (const e of agenda) {
      const time = localClock(e.dueAt, tz);
      // Look up pointers to show which commitment this serves
      const ptrs = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, e.id));
      const commitmentPtr = ptrs.find((p) => p.kind === "memory_entry");
      const ptrNote = commitmentPtr ? ` [linked: ${commitmentPtr.ref}]` : "";
      sections.push(`${time}: ${e.purpose}${ptrNote} (${e.id})`);
    }
  }

  return sections.join("\n");
}

/** Still theirs to keep: a version that was replaced or ended needs no fresh yes. */
const live = (e: { status: string }) => e.status === "open" || e.status === "paused";

async function formatGoalFull(db: Db, gv: GoalPageView, date: string, timeZone: string, testerId: string): Promise<string> {
  const lines: string[] = [];
  const p = gv.page;
  lines.push(`### ${p.title} [${pageRef(p.id)}] — ${p.status}`);
  if (p.about) lines.push(p.about);

  if (gv.summaryLines.adherence) lines.push(`Adherence: ${gv.summaryLines.adherence}`);
  if (gv.summaryLines.progress) lines.push(`Progress: ${gv.summaryLines.progress}`);

  for (const cv of gv.commitments) {
    // N27/DEC-20: show route_version so the milestone tools can pass it back
    const rv = cv.detail.routeVersion ?? 0;
    // #465 N24 (DEC-38): per-commitment streak on its own line.
    let streakNote = "";
    if (cv.entry.status === "open") {
      const s = await computeStreak(db, gv.page.id, date, timeZone, cv.entry.id);
      if (s && s.length > 0) {
        const parts = [`streak ${s.length}`];
        if (s.partlyKept) parts.push(`${s.partlyKept} partly`);
        if (s.excused) parts.push(`${s.excused} excused`);
        streakNote = ` · ${parts.join(", ")}`;
      }
    }
    lines.push(`\n**${cv.label}** [${entryRef(cv.entry.id)}]: ${cv.entry.text} — ${cv.entry.status} (route_version: ${rv})${streakNote}`);
    // #445: a migrated commitment with no yes on record; change_commitment's new version carries the fresh one.
    if (cv.detail.needsConfirmation && live(cv.entry)) lines.push("  ⚠ No quoted yes: get a fresh agreement and use change_commitment.");
    if (cv.routeAtRisk) {
      lines.push(`  ⚠ ROUTE AT RISK since ${cv.routeAtRisk.since}: ${cv.routeAtRisk.reason}`);
    }

    if (cv.milestones.length > 0) {
      lines.push("  Milestones:");
      for (const ms of cv.milestones) {
        const current = ms === cv.currentMilestone ? " ← current" : "";
        const status = ms.entry.status !== "open" ? ` (${ms.entry.status})` : "";
        const datePart = ms.detail.byDate ? ` by ${ms.detail.byDate}` : "";
        const measure = ms.detail.measureType
          ? ` [${ms.detail.measureType}: ${ms.detail.measureAmount ?? "?"} ${ms.detail.measureLabel ?? ""}]`
          : "";
        lines.push(`    ${ms.label} [${entryRef(ms.entry.id)}]: ${ms.entry.text}${datePart}${measure}${status}${current}`);
      }
    }
  }

  for (const r of gv.rhythms) {
    const serves = r.detail.servesCommitments?.length
      ? ` (serves ${r.detail.servesCommitments.map((id: string) => id.slice(0, 8)).join(", ")})`
      : "";
    const temp = r.detail.untilDate ? ` [temporary until ${r.detail.untilDate}]` : "";
    lines.push(`\nRhythm [${entryRef(r.entry.id)}]: ${r.entry.text}${serves}${temp} — ${r.entry.status}`);
    if (r.detail.needsConfirmation && live(r.entry)) lines.push("  ⚠ No quoted yes: get a fresh agreement and use change_rhythm.");
  }

  // Today's and overdue steps
  const dueSteps = gv.steps.filter((s) => s.entry.status === "open" && (s.entry.when ?? "") <= date);
  if (dueSteps.length > 0) {
    lines.push("\nSteps (today/overdue):");
    for (const s of dueSteps) {
      const pd = s.detail.period === "week" && s.detail.plannedDay ? ` planned_day: ${s.detail.plannedDay}` : "";
      lines.push(`  [${entryRef(s.entry.id)}] ${s.entry.text} — ${s.detail.period ?? "day"} ${s.entry.when ?? ""}${pd}`);
    }
  }

  // Tomorrow's open steps (not in gv.steps which only has today/overdue for the coach reader)
  const tomorrow = addDays(date, 1);
  const tomorrowRows = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.pageId, gv.page.id),
      eq(memoryEntries.type, "step"),
      eq(memoryEntries.status, "open"),
      eq(memoryEntries.when, tomorrow),
    ));
  const tomorrowSteps = tomorrowRows;
  if (tomorrowSteps.length > 0) {
    lines.push("\nSteps (tomorrow):");
    for (const s of tomorrowSteps) {
      const pd = s.detail.period === "week" && s.detail.plannedDay ? ` planned_day: ${s.detail.plannedDay}` : "";
      lines.push(`  [${entryRef(s.entry.id)}] ${s.entry.text} — ${s.detail.period ?? "day"} ${s.entry.when ?? ""}${pd}`);
    }
  }

  // Steps judged in the last 2 days
  const { judgedSteps } = await import("../memory/views.js");
  const cutoff = addDays(date, -2);
  const recent = await judgedSteps(db, testerId, cutoff, date);
  // Only show those belonging to this goal
  const goalJudged = recent.filter((j) => j.goalPageId === gv.page.id);
  if (goalJudged.length > 0) {
    lines.push("\nRecent verdicts (last 2 days):");
    for (const j of goalJudged) {
      lines.push(`  [${entryRef(j.stepId)}] ${j.text} ${j.date} — ${j.verdict}`);
    }
  }

  // Patterns
  const pt = gv.patterns;
  if (pt.excused7d || pt.partlyKept7d || pt.missRunLength || pt.constraintBreaks) {
    const parts: string[] = [];
    if (pt.excused7d) parts.push(`${pt.excused7d} excused (7d)`);
    if (pt.partlyKept7d) parts.push(`${pt.partlyKept7d} partly kept (7d)`);
    if (pt.missRunLength) parts.push(`miss run: ${pt.missRunLength}`);
    if (pt.constraintBreaks) parts.push(`constraint breaks: ${pt.constraintBreaks}`);
    lines.push(`Patterns: ${parts.join(", ")}`);
  }

  for (const s of gv.stallSignals) {
    lines.push(`⚠ Stall: ${s.daysSinceProgress} days without progress on commitment ${entryRef(s.commitmentId)}`);
  }

  return lines.join("\n");
}
