/**
 * #442: The planning pass's read view — accountability data formatted for the model's prompt.
 *
 * Builds a text portrait from: active goal pages, commitments, rhythms, milestones,
 * adherence summaries, pattern counts, stall signals, mechanical route facts, schedule,
 * and the person's card/priorities.
 *
 * Used as a cached system-prompt block alongside the planning-pass instructions.
 */

import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  onboardingCalls,
  scheduleEntries,
  type Tester,
} from "../db/schema.js";
import { goalPageView, computeStreak, getActiveGoalPages, type GoalPageView, type CommitmentView } from "../memory/views.js";
import { pageRef, entryRef } from "../memory/store.js";
import { notesSections } from "../memory/person.js";
import { addDays, localClock, serviceDate, weekdayOf, zonedTime } from "../time.js";
import { ruleNeeds, ruleNeedsSection } from "./rule-needs.js";
import { localDate } from "../coach/state.js";
import { computeRouteFacts, type RouteFacts } from "./risk.js";

/** Format mechanical route facts for display in the portrait. */
function formatRouteFacts(f: RouteFacts): string | null {
  const parts: string[] = [];
  if (f.daysLeft != null) parts.push(`${f.daysLeft} days left`);
  if (f.amountTarget != null) {
    const label = f.amountLabel ?? "";
    if (f.amountDone == null) {
      parts.push(`target: ${f.amountTarget} ${label} (nothing logged yet)`);
    } else if (f.measureDirection === "lower") {
      // Lower-is-better: best 27, target 25 → "best 27 of ≤25 min"
      const met = f.amountDone <= f.amountTarget;
      parts.push(`best ${f.amountDone} ${label}${met ? " ✓" : ` (target: ≤${f.amountTarget})`}`);
    } else {
      parts.push(`${f.amountDone} of ${f.amountTarget} ${label} done (${f.amountTarget - f.amountDone} left)`);
    }
  }
  if (f.recentPace7d != null) parts.push(`pace last 7 days: ${f.recentPace7d} ${f.amountLabel ?? ""}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

// ─── Format helpers ───────────────────────────────────────────────────

function formatGoal(gv: GoalPageView, streakTexts: Map<string, string>, asOfDate: string): string {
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

  // #444: flag when every commitment on a goal is closed — the planning brief waits 3+ days before raising it.
  if (gv.noLiveCommitment && gv.noLiveCommitmentSince && addDays(gv.noLiveCommitmentSince, 3) <= asOfDate) {
    lines.push("⚠ No live commitment — every commitment is closed. The coach should ask the person whether the goal is finished or what's next.");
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

  // N11: during onboarding, show the planner what was agreed on the call so it designs matching steps.
  // The call notes include an "Agreed on the call" section with what, how often, when, proof.
  const [call] = await db.select({ notes: onboardingCalls.notes, filedAt: onboardingCalls.filedAt })
    .from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
  if (call?.notes && !call.filedAt) {
    sections.push(`FROM THEIR ONBOARDING CALL\n${call.notes}`);
  }

  // Active goal pages
  const goalPages = await getActiveGoalPages(db, tester.id, date);
  const goalViews: GoalPageView[] = [];
  const streakTexts = new Map<string, string>();

  for (const gp of goalPages) {
    const gv = await goalPageView(db, gp.id, "planning_pass", date, tester.timeZone);
    goalViews.push(gv);

    // Compute streaks per commitment
    for (const cv of gv.commitments) {
      if (cv.entry.status !== "open") continue;
      // #465 N24 (DEC-38): streak is per commitment, not per goal.
      const streak = await computeStreak(db, gv.page.id, date, tester.timeZone, cv.entry.id);
      if (streak && streak.length > 0) {
        const parts = [`streak ${streak.length}`];
        if (streak.partlyKept) parts.push(`${streak.partlyKept} partly`);
        if (streak.excused) parts.push(`${streak.excused} excused`);
        streakTexts.set(cv.entry.id, parts.join(", "));
      }
    }

    sections.push(formatGoal(gv, streakTexts, date));
  }

  // Mechanical route facts (one computeRouteFacts call for all commitments)
  const allFacts = await computeRouteFacts(db, tester.id, date);
  for (const f of allFacts) {
    const formatted = formatRouteFacts(f);
    if (formatted) sections.push(`Route facts for ${entryRef(f.commitmentId)}: ${formatted}`);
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
      // Mark steps whose rhythm version has been replaced (expired/dropped).
      let replaced = "";
      if (s.detail.rhythmVersionId) {
        const [rv] = await db.select({ status: memoryEntries.status }).from(memoryEntries).where(eq(memoryEntries.id, s.detail.rhythmVersionId)).limit(1);
        if (rv && rv.status !== "open" && rv.status !== "paused") replaced = " ⚠ rhythm version replaced";
      }
      sections.push(`[${entryRef(s.entry.id)}] ${s.entry.text} — ${period} ${when}${replaced}`);
    }
  }

  // Schedule: next 3 days
  const scheduleDates: string[] = [];
  for (let i = 0; i < 3; i++) scheduleDates.push(addDays(date, i));
  // #465 N6: use the person's time zone, not server-local parsing.
  const schedFrom = zonedTime(scheduleDates[0]!, "00:00", tester.timeZone);
  const schedTo = zonedTime(scheduleDates[2]!, "23:59", tester.timeZone);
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

  // #445: the texts their rules call for today and tomorrow, resolved against the steps' expected times.
  // #465 N1: filter out onboarding_followup on non-fire days. Check each date separately,
  // so a fire day today doesn't leak tomorrow's follow-up (and vice versa).
  const tomorrow = addDays(date, 1);
  let needs = await ruleNeeds(db, tester, [date, tomorrow], now);
  if (tester.phase === "onboarding") {
    const { onboardingFollowupAllowed } = await import("../schedule/dispatcher.js");
    const { rulesWithKeys } = await import("../schedule/store.js");
    const keyed = await rulesWithKeys(db, tester.id);
    const followupRuleId = keyed.find((r) => r.key === "onboarding_followup")?.id;
    if (followupRuleId) {
      // Check today and tomorrow independently
      const todayAllowed = await onboardingFollowupAllowed(db, tester, now);
      const tomorrowNow = new Date(now.getTime() + 24 * 60 * 60_000);
      const tomorrowAllowed = await onboardingFollowupAllowed(db, tester, tomorrowNow);
      needs = needs.filter((n) => {
        if (n.ruleId !== followupRuleId) return true;
        return n.date === date ? todayAllowed : tomorrowAllowed;
      });
    }
  }
  sections.push(...ruleNeedsSection(needs, tz));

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

  // #442: milestone rules due today — tell the planner why it was woken
  const { rules } = await import("../db/schema.js");
  const { milestoneRuleFiresOn, resolveMilestoneRuleDate } = await import("./rules.js");
  const { activeRules } = await import("../schedule/store.js");
  const allRules = await activeRules(db, tester.id);
  const msRules = allRules.filter((r) => (r as { windowType?: string }).windowType === "relative_milestone");
  // F22: include rule_id so the planner can pass it to add_wakeup
  const dueRules: string[] = [];
  for (const rule of msRules) {
    const scope = (rule as { scope?: string }).scope;
    const offset = (rule as { offsetDays?: number }).offsetDays;
    if (!scope || offset == null) continue;
    if (await milestoneRuleFiresOn(db, scope, offset, date)) {
      const fireDate = await resolveMilestoneRuleDate(db, scope, offset);
      dueRules.push(`[rule_id ${rule.id}] "${rule.title}": ${rule.guidance} (fires today, milestone date ${fireDate ?? "?"})`);
    }
  }
  if (dueRules.length > 0) {
    sections.push("\n## Milestone rules due today\nMeet each with an add_wakeup carrying its rule_id and need_date (today's date).");
    for (const r of dueRules) sections.push(`- ${r}`);
  }

  return {
    text: sections.join("\n"),
    goalViews,
  };
}
