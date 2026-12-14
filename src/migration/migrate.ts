/**
 * #445 (layer 5 of #420): migrate a tester from the old plan/step_day system to the new
 * accountability system (commitments, rhythms, milestones, steps, judgments, logs).
 *
 * No model call. Everything is deterministic: templated rhythm text, only plan.destination
 * for milestones, deterministic goal-page matching. The migration writes directly to the
 * store, bypassing coach-tool verification (writeJudgment enforcement doesn't apply to
 * history).
 */

import { and, asc, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  goals,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  plans,
  schedulePointers,
  stepDays,
  stepDesigns,
  testerGoals,
  type MemoryEntry,
  type MemoryPage,
  type Plan,
  type StepDay,
  type Tester,
  type Weekday,
  WEEKDAYS,
} from "../db/schema.js";
import { addAccountabilityDetail, addEntry, createPage, ensureRequiredPages, type ChangelogCtx } from "../memory/store.js";
import { insertMilestone } from "../memory/milestone-tools.js";
import { populateSilenceNeeds } from "../planning/needs.js";
import { computeStreak } from "../memory/views.js";
import { streakRuns, type DayRecord, type PlanTerms } from "../tracker/streak.js";
import { updateTester } from "../testers/testers.js";
import { maskNumber } from "../pipeline/inbound.js";
import { addDays } from "../time.js";

// ─── Types ───────────────────────────────────────────────────────────────

export interface MigrateResult {
  testerId: string;
  testerName: string | null;
  testerPhone: string;
  goalPageAdopted: boolean;
  goalPageCreated: boolean;
  goalPageAmbiguous: boolean;
  goalTitle: string | null;
  commitments: number;
  rhythmVersions: number;
  milestones: number;
  steps: number;
  judgments: { kept: number; partly_kept: number; missed: number };
  logs: number;
  logsWithProof: number;
  resultsConverted: { toLogs: number; toFacts: number };
  rulesReScoped: number;
  pointersRewritten: number;
  pointersCanelled: number;
  streakOld: number;
  streakNew: number | null;
  streakMismatch: boolean;
  phaseTransition: string | null;
  needsConfirmation: boolean;
  quotedYesSource: string | null;
  skipped: boolean;
  skipReason?: string;
}

export interface MigrateOptions {
  dryRun: boolean;
  goalPageOverrides: Map<string, string>; // testerId → pageId
}

// ─── Helpers ─────────────────────────────────────────────────────────────

const DAY_NAMES: Record<Weekday, string> = {
  mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun",
};

function formatDays(days: Weekday[]): string {
  if (days.length === 7) return "every day";
  if (days.length === 5 && !days.includes("sat") && !days.includes("sun")) return "every weekday";
  return "every " + days.map((d) => DAY_NAMES[d]).join(", ");
}

/** Template a rhythm's text from the plan's scheduling fields. */
function templateRhythmText(plan: Plan): string {
  const parts: string[] = [plan.step];
  parts.push(formatDays(plan.days as Weekday[]));
  if (plan.stepTime) parts.push(`at ${plan.stepTime}`);
  if (plan.minutes) parts.push(`(${plan.minutes} min)`);
  if (plan.proof) {
    const proofDesc = plan.proofNote ? `${plan.proof}: ${plan.proofNote}` : plan.proof;
    parts.push(`; ${proofDesc} as proof`);
  }
  return parts.join(" ");
}

/** Find the last inbound message before a timestamp, within 30 minutes. */
async function findQuotedYesMessage(db: Db, tester: Tester, before: Date): Promise<{ id: string; content: string } | null> {
  const windowStart = new Date(before.getTime() - 30 * 60_000);
  const [msg] = await db.select({ id: messages.id, content: messages.content })
    .from(messages)
    .where(and(
      eq(messages.contactNumber, tester.phone),
      eq(messages.direction, "inbound"),
      sql`${messages.createdAt} >= ${windowStart}`,
      sql`${messages.createdAt} <= ${before}`,
    ))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return msg?.content ? { id: msg.id, content: msg.content } : null;
}

/** Check if this tester is already migrated (has any accountability detail with origin migrated). */
export async function isMigrated(db: Db, testerId: string): Promise<boolean> {
  const [row] = await db.select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.origin, "migrated")))
    .limit(1);
  return !!row;
}

// ─── Core migration ──────────────────────────────────────────────────────

export async function migrateTester(
  db: Db, tester: Tester, opts: MigrateOptions,
): Promise<MigrateResult> {
  const result: MigrateResult = {
    testerId: tester.id,
    testerName: tester.name,
    testerPhone: tester.phone,
    goalPageAdopted: false, goalPageCreated: false, goalPageAmbiguous: false,
    goalTitle: null,
    commitments: 0, rhythmVersions: 0, milestones: 0, steps: 0,
    judgments: { kept: 0, partly_kept: 0, missed: 0 },
    logs: 0, logsWithProof: 0,
    resultsConverted: { toLogs: 0, toFacts: 0 },
    rulesReScoped: 0, pointersRewritten: 0, pointersCanelled: 0,
    streakOld: 0, streakNew: null, streakMismatch: false,
    phaseTransition: null, needsConfirmation: false,
    quotedYesSource: null, skipped: false,
  };

  // Idempotency: skip if already migrated
  if (await isMigrated(db, tester.id)) {
    result.skipped = true;
    result.skipReason = "already migrated";
    return result;
  }

  // Load old data
  const testerGoalRows = await db.select().from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  const allPlans = await db.select().from(plans)
    .where(and(eq(plans.testerId, tester.id), eq(plans.status, "locked")))
    .orderBy(asc(plans.version));

  if (testerGoalRows.length === 0 && allPlans.length === 0) {
    result.skipped = true;
    result.skipReason = "no old-system data";
    return result;
  }

  if (opts.dryRun) {
    // In dry-run mode, compute everything but don't write.
    // We still need to compute the report, so we do a "simulated" pass.
    return await computeDryRun(db, tester, testerGoalRows, allPlans, opts, result);
  }

  // ── Apply mode ──

  const now = new Date();
  const cl: ChangelogCtx = { timeZone: tester.timeZone };
  const { root } = await ensureRequiredPages(db, tester, now);

  // For each tester_goal, migrate
  for (const tg of testerGoalRows) {
    const [goal] = await db.select().from(goals).where(eq(goals.slug, tg.goalSlug));
    if (!goal) continue;
    result.goalTitle = goal.title;

    // 2a. Adopt or create goal page
    const goalPage = await adoptOrCreateGoalPage(db, tester, goal.title, tg.role, root, opts, result, now);
    if (!goalPage) continue; // ambiguous, flagged

    // Find plans for this goal
    const goalPlans = allPlans.filter((p) => p.goalSlug === tg.goalSlug);
    if (goalPlans.length === 0) continue;

    // 2b. Plans → commitment + rhythm versions
    const { commitmentId, rhythmVersionIds } = await migratePlans(
      db, tester, goalPage, goalPlans, result, now, cl,
    );
    if (!commitmentId) continue;

    // 2c. Step_days → steps + judgments
    const allStepDays = await db.select().from(stepDays)
      .where(and(eq(stepDays.testerId, tester.id), inArray(stepDays.planId, goalPlans.map((p) => p.id))))
      .orderBy(asc(stepDays.date));

    for (const sd of allStepDays) {
      await migrateStepDay(db, tester, goalPage, sd, commitmentId, rhythmVersionIds, goalPlans, result, now, cl);
    }

    // 2e. Convert result entries in place
    await convertResults(db, tester, goalPage, commitmentId, result, now);

    // 2g. Streak comparison
    await compareStreaks(db, tester, goalPage, tg, goalPlans, allStepDays, result);

    // 2i. Post-migration: silence needs + queue review
    await populateSilenceNeeds(db, tester.id, addDays(now.toISOString().slice(0, 10), 0), tester.timeZone);
    const { onAccountabilityChange } = await import("../schedule/hooks.js");
    await onAccountabilityChange(db, tester.id, now);
  }

  // 2h. Phase transition
  if (tester.phase === "planning") {
    const hasCommitment = await db.select({ id: memoryEntryAccountability.entryId })
      .from(memoryEntryAccountability)
      .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment")))
      .limit(1);
    const newPhase = hasCommitment.length > 0 ? "active" : "onboarding";
    await updateTester(db, tester.id, { phase: newPhase });
    result.phaseTransition = `planning → ${newPhase}`;
  }

  return result;
}

// ─── Goal page adoption ──────────────────────────────────────────────────

async function adoptOrCreateGoalPage(
  db: Db, tester: Tester, goalTitle: string, role: string,
  root: MemoryPage, opts: MigrateOptions, result: MigrateResult, now: Date,
): Promise<MemoryPage | null> {
  // Check for override
  const override = opts.goalPageOverrides.get(tester.id);

  // Find matching goal pages
  const allGoalPages = await db.select().from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal")));

  const normalTitle = goalTitle.toLowerCase().trim();
  const matches = allGoalPages.filter((p) => p.title.toLowerCase().trim() === normalTitle);

  if (override) {
    const pageId = override.replace(/^p:/, "");
    const page = allGoalPages.find((p) => p.id.startsWith(pageId));
    if (page) { result.goalPageAdopted = true; return page; }
  }

  if (matches.length === 1) {
    result.goalPageAdopted = true;
    const page = matches[0]!;
    // Set status based on role
    if (role === "dropped" && page.status !== "dropped") {
      await db.update(memoryPages).set({ status: "dropped", updatedAt: now }).where(eq(memoryPages.id, page.id));
    }
    return page;
  }

  if (matches.length > 1) {
    result.goalPageAmbiguous = true;
    return null;
  }

  // No match — create
  // Find an area page to put it under (first area, or create one)
  const areas = await db.select().from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "area")));
  const parentId = areas[0]?.id ?? root.id;
  // If no area exists, create a generic one
  let parent: MemoryPage;
  if (areas.length === 0) {
    const r = await createPage(db, tester.id, { kind: "area", title: "Goals", parentId: root.id }, now);
    if (!r.ok) throw new Error(r.error);
    parent = r.value;
  } else {
    parent = areas[0]!;
  }
  const pageResult = await createPage(db, tester.id, {
    kind: "goal", title: goalTitle, parentId: parent.id,
    status: role === "dropped" ? "dropped" : "active",
  }, now);
  if (!pageResult.ok) throw new Error(pageResult.error);
  result.goalPageCreated = true;
  return pageResult.value;
}

// ─── Plans → commitments + rhythm versions ───────────────────────────────

async function migratePlans(
  db: Db, tester: Tester, goalPage: MemoryPage, goalPlans: Plan[],
  result: MigrateResult, now: Date, cl: ChangelogCtx,
): Promise<{ commitmentId: string | null; rhythmVersionIds: Map<string, { id: string; createdAt: Date }> }> {
  const rhythmVersionIds = new Map<string, { id: string; createdAt: Date }>();
  if (goalPlans.length === 0) return { commitmentId: null, rhythmVersionIds };

  const firstPlan = goalPlans[0]!;

  // Find quoted yes
  let quotedYes: string | null = null;
  let quoteMessageId: string | null = null;
  let needsConfirmation = false;

  if (firstPlan.lockedAt) {
    const msg = await findQuotedYesMessage(db, tester, firstPlan.lockedAt);
    if (msg) {
      quotedYes = msg.content;
      quoteMessageId = msg.id;
      result.quotedYesSource = `m:${msg.id.slice(0, 8)}`;
    }
  }
  if (!quotedYes) {
    needsConfirmation = true;
    result.needsConfirmation = true;
    result.quotedYesSource = "NEEDS CONFIRMATION";
  }

  // Commitment text
  const commitmentText = firstPlan.commitment ?? `${firstPlan.step}${firstPlan.destination ? ` → ${firstPlan.destination}` : ""}`;

  // Create the commitment
  const commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: commitmentText, origin: "migrated",
    sourceMessageId: quoteMessageId ?? undefined,
  }, now, cl);
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: quotedYes ?? undefined, quoteMessageId: quoteMessageId ?? undefined,
    needsConfirmation: needsConfirmation || null,
    routeVersion: 0,
  });
  result.commitments++;

  // Create rhythm versions (one per locked plan version)
  let prevRhythmId: string | null = null;
  for (let i = 0; i < goalPlans.length; i++) {
    const plan = goalPlans[i]!;
    const rhythmText = templateRhythmText(plan);

    // Find quoted yes for this version
    let versionQuotedYes = quotedYes;
    let versionQuoteMessageId = quoteMessageId;
    let versionNeedsConfirmation = needsConfirmation;
    if (i > 0 && plan.lockedAt) {
      const msg = await findQuotedYesMessage(db, tester, plan.lockedAt);
      if (msg) {
        versionQuotedYes = msg.content;
        versionQuoteMessageId = msg.id;
        versionNeedsConfirmation = false;
      } else {
        versionQuotedYes = null;
        versionQuoteMessageId = null;
        versionNeedsConfirmation = true;
      }
    }

    const rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: rhythmText, origin: "migrated",
      sourceMessageId: versionQuoteMessageId ?? undefined,
      replacesId: prevRhythmId ?? undefined,
    }, now, cl);

    await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
      quotedYes: versionQuotedYes ?? undefined,
      quoteMessageId: versionQuoteMessageId ?? undefined,
      needsConfirmation: versionNeedsConfirmation || null,
      untilDate: plan.endsOn ?? null,
      streakChoice: i === 0 ? "carry" : (plan.changeKind === "upgrade" ? "restart" : "carry"),
      streakChoiceReason: i === 0 ? "Migrated from old system" : (plan.changeKind === "upgrade" ? "Plan upgrade" : "Plan change"),
    });

    // If this replaces the previous rhythm, mark the old one as expired
    if (prevRhythmId) {
      await db.update(memoryEntries).set({ status: "expired", updatedAt: now }).where(eq(memoryEntries.id, prevRhythmId));
    }

    rhythmVersionIds.set(plan.id, { id: rhythmEntry.id, createdAt: plan.lockedAt ?? plan.createdAt });
    prevRhythmId = rhythmEntry.id;
    result.rhythmVersions++;
  }

  // Milestone from plan.destination (first plan only, if it has one)
  if (firstPlan.destination) {
    const msResult = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: firstPlan.destination,
      date: firstPlan.startDate ? undefined : undefined, // No invented dates
      seenVersion: 0,
    });
    if (msResult.ok) result.milestones++;
  }

  return { commitmentId: commitmentEntry.id, rhythmVersionIds };
}

// ─── Step_day → step + judgment ──────────────────────────────────────────

async function migrateStepDay(
  db: Db, tester: Tester, goalPage: MemoryPage, sd: StepDay,
  commitmentId: string, rhythmVersionIds: Map<string, { id: string; createdAt: Date }>,
  goalPlans: Plan[], result: MigrateResult, now: Date, cl: ChangelogCtx,
): Promise<void> {
  // Find the rhythm version active on this step_day's date
  let rhythmVersionId: string | undefined;
  if (sd.planId) {
    const rv = rhythmVersionIds.get(sd.planId);
    if (rv) rhythmVersionId = rv.id;
  }
  if (!rhythmVersionId) {
    // Find the latest rhythm version whose plan was locked before or on this date
    for (const plan of [...goalPlans].reverse()) {
      const rv = rhythmVersionIds.get(plan.id);
      if (rv && rv.createdAt <= new Date(`${sd.date}T23:59:59Z`)) {
        rhythmVersionId = rv.id;
        break;
      }
    }
  }

  // Find designed step text
  let stepText = sd.step ?? goalPlans.find((p) => p.id === sd.planId)?.step ?? "Daily step";
  const [design] = await db.select({ savedAs: stepDesigns.savedAs, result: stepDesigns.result })
    .from(stepDesigns)
    .where(and(eq(stepDesigns.testerId, tester.id), eq(stepDesigns.targetDate, sd.date)))
    .orderBy(desc(stepDesigns.at))
    .limit(1);
  if (design?.savedAs) stepText = design.savedAs;

  // Get the milestone for this step (the first open milestone on the commitment)
  const [milestone] = await db.select({ id: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntryAccountability.commitmentId, commitmentId),
      eq(memoryEntries.type, "milestone"),
    ))
    .limit(1);

  // Create the step entry
  const stepEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "step",
    text: stepText, when: sd.date, origin: "migrated",
  }, now, cl);

  await addAccountabilityDetail(db, stepEntry.id, tester.id, {
    commitmentId,
    period: "day",
    rhythmVersionId,
    milestoneId: milestone?.id,
  });
  result.steps++;

  // Log (only where real proof exists)
  let logId: string | undefined;
  if (sd.proofSeen) {
    const logEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: sd.proofSeen, when: sd.date, origin: "migrated",
    }, now, cl);
    await addAccountabilityDetail(db, logEntry.id, tester.id, {
      stepId: stepEntry.id,
      logMilestoneId: milestone?.id,
    });
    logId = logEntry.id;
    result.logs++;
    result.logsWithProof++;
  }

  // Judgment (only for closed step_days)
  if (sd.status) {
    const verdictMap: Record<string, "kept" | "partly_kept" | "missed"> = {
      done: "kept", done_reduced: "partly_kept", missed: "missed",
    };
    const verdict = verdictMap[sd.status!] ?? "missed";

    const judgmentEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "judgment",
      text: `${verdict}: migrated from step_day ${sd.status}`,
      origin: "migrated",
    }, now, cl);

    await addAccountabilityDetail(db, judgmentEntry.id, tester.id, {
      judgmentStepId: stepEntry.id,
      verdict,
      verdictReason: `migrated from step_day ${sd.status}`,
      verdictLogIds: logId ? [logId] : null,
      judgedBy: "migration",
    });

    // Mark step as done
    await db.update(memoryEntries).set({ status: "done", updatedAt: now }).where(eq(memoryEntries.id, stepEntry.id));

    const v = verdict as "kept" | "partly_kept" | "missed";
    if (v in result.judgments) result.judgments[v]++;
  }
}

// ─── Convert result entries ──────────────────────────────────────────────

async function convertResults(
  db: Db, tester: Tester, goalPage: MemoryPage,
  commitmentId: string, result: MigrateResult, now: Date,
): Promise<void> {
  // Find result entries on this goal page
  const results = await db.select().from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.pageId, goalPage.id), eq(memoryEntries.type, "result")));

  // Get the first milestone for the commitment
  const [milestone] = await db.select({ id: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "milestone")))
    .limit(1);

  for (const r of results) {
    if (goalPage.status !== "dropped" && (r.value || r.unit)) {
      // Active goal with amounts → log
      await db.update(memoryEntries).set({ type: "log", updatedAt: now }).where(eq(memoryEntries.id, r.id));
      await addAccountabilityDetail(db, r.id, tester.id, {
        amountLabel: r.unit ?? undefined,
        amountValue: r.value ?? undefined,
        logMilestoneId: milestone?.id,
      });
      result.resultsConverted.toLogs++;
    } else {
      // Historical/no amounts → fact
      await db.update(memoryEntries).set({ type: "fact", updatedAt: now }).where(eq(memoryEntries.id, r.id));
      result.resultsConverted.toFacts++;
    }
  }
}

// ─── Streak comparison ───────────────────────────────────────────────────

async function compareStreaks(
  db: Db, tester: Tester, goalPage: MemoryPage,
  tg: typeof testerGoals.$inferSelect, goalPlans: Plan[],
  allStepDays: StepDay[], result: MigrateResult,
): Promise<void> {
  // Old streak
  const dayRecords: DayRecord[] = allStepDays.map((sd) => ({
    date: sd.date, status: sd.status as "done" | "done_reduced" | "missed" | null, planId: sd.planId,
  }));
  const planTerms: PlanTerms[] = goalPlans.map((p) => ({
    id: p.id, version: p.version!, endsOn: p.endsOn, changeKind: p.changeKind,
  }));
  const { current } = streakRuns(dayRecords, planTerms);
  result.streakOld = current?.length ?? 0;

  // New streak
  const today = new Date().toISOString().slice(0, 10);
  const newStreak = await computeStreak(db, goalPage.id, today);
  result.streakNew = newStreak?.length ?? null;
  result.streakMismatch = result.streakOld !== (result.streakNew ?? 0);
}

// ─── Dry run (compute report without writing) ────────────────────────────

async function computeDryRun(
  db: Db, tester: Tester,
  testerGoalRows: (typeof testerGoals.$inferSelect)[],
  allPlans: Plan[], opts: MigrateOptions, result: MigrateResult,
): Promise<MigrateResult> {
  for (const tg of testerGoalRows) {
    const [goal] = await db.select().from(goals).where(eq(goals.slug, tg.goalSlug));
    if (!goal) continue;
    result.goalTitle = goal.title;

    // Check goal page match
    const allGoalPages = await db.select().from(memoryPages)
      .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal")));
    const normalTitle = goal.title.toLowerCase().trim();
    const matches = allGoalPages.filter((p) => p.title.toLowerCase().trim() === normalTitle);
    const override = opts.goalPageOverrides.get(tester.id);

    if (override) {
      result.goalPageAdopted = true;
    } else if (matches.length === 1) {
      result.goalPageAdopted = true;
    } else if (matches.length > 1) {
      result.goalPageAmbiguous = true;
    } else {
      result.goalPageCreated = true;
    }

    // Plans for this goal
    const goalPlans = allPlans.filter((p) => p.goalSlug === tg.goalSlug);
    if (goalPlans.length === 0) continue;

    // Count commitments and rhythm versions
    result.commitments++;
    result.rhythmVersions += goalPlans.length;

    // Check quoted yes
    const firstPlan = goalPlans[0]!;
    if (firstPlan.lockedAt) {
      const msg = await findQuotedYesMessage(db, tester, firstPlan.lockedAt);
      if (msg) {
        result.quotedYesSource = `m:${msg.id.slice(0, 8)} "${msg.content.slice(0, 80)}${msg.content.length > 80 ? "…" : ""}"`;
      } else {
        result.needsConfirmation = true;
        result.quotedYesSource = "NEEDS CONFIRMATION";
      }
    } else {
      result.needsConfirmation = true;
      result.quotedYesSource = "NEEDS CONFIRMATION (no lockedAt)";
    }

    // Milestone
    if (firstPlan.destination) result.milestones++;

    // Count step_days
    const allStepDays = await db.select().from(stepDays)
      .where(and(eq(stepDays.testerId, tester.id), inArray(stepDays.planId, goalPlans.map((p) => p.id))))
      .orderBy(asc(stepDays.date));

    for (const sd of allStepDays) {
      result.steps++;
      if (sd.proofSeen) { result.logs++; result.logsWithProof++; }
      if (sd.status === "done") result.judgments.kept++;
      else if (sd.status === "done_reduced") result.judgments.partly_kept++;
      else if (sd.status === "missed") result.judgments.missed++;
    }

    // Result conversions
    const goalPageId = matches[0]?.id;
    if (goalPageId) {
      const results = await db.select().from(memoryEntries)
        .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.pageId, goalPageId), eq(memoryEntries.type, "result")));
      for (const r of results) {
        if (tg.role !== "dropped" && (r.value || r.unit)) result.resultsConverted.toLogs++;
        else result.resultsConverted.toFacts++;
      }
    }

    // Streak comparison (old only, since nothing is written yet)
    const dayRecords: DayRecord[] = allStepDays.map((sd) => ({
      date: sd.date, status: sd.status as "done" | "done_reduced" | "missed" | null, planId: sd.planId,
    }));
    const planTerms: PlanTerms[] = goalPlans.map((p) => ({
      id: p.id, version: p.version!, endsOn: p.endsOn, changeKind: p.changeKind,
    }));
    const { current } = streakRuns(dayRecords, planTerms);
    result.streakOld = current?.length ?? 0;
    // Can't compute new streak in dry run (nothing was written)
    result.streakNew = null;
  }

  // Phase transition
  if (tester.phase === "planning") {
    const hasGoal = testerGoalRows.some((tg) => tg.role !== "dropped");
    result.phaseTransition = `planning → ${hasGoal ? "active" : "onboarding"}`;
  }

  return result;
}

// ─── Report formatting ───────────────────────────────────────────────────

export function formatReport(result: MigrateResult): string {
  if (result.skipped) return `  SKIPPED: ${result.skipReason}`;

  const lines: string[] = [];
  const add = (label: string, value: string | number | boolean | null) => {
    if (value !== null && value !== false) lines.push(`  ${label}: ${value}`);
  };

  add("Goal page", result.goalPageAmbiguous ? "AMBIGUOUS — use --goal-page to resolve"
    : result.goalPageAdopted ? `adopted "${result.goalTitle}"`
    : result.goalPageCreated ? `created "${result.goalTitle}"`
    : "none");
  add("Commitment(s)", result.commitments);
  add("Rhythm versions", result.rhythmVersions);
  add("Milestones", result.milestones);
  add("Quoted yes", result.quotedYesSource);
  add("Steps", result.steps);
  add("Judgments", `${result.judgments.kept} kept, ${result.judgments.partly_kept} partly_kept, ${result.judgments.missed} missed`);
  add("Logs", `${result.logs} (${result.logsWithProof} with proof)`);
  if (result.resultsConverted.toLogs || result.resultsConverted.toFacts) {
    add("Converted results", `${result.resultsConverted.toLogs} → logs, ${result.resultsConverted.toFacts} → facts`);
  }
  if (result.streakOld > 0 || result.streakNew) {
    const match = result.streakMismatch ? " ⚠ MISMATCH" : "";
    add("Streak", `old ${result.streakOld}, new ${result.streakNew ?? "(dry run)"}${match}`);
  }
  if (result.phaseTransition) add("Phase", result.phaseTransition);
  if (result.needsConfirmation) add("⚠ NEEDS CONFIRMATION", "No verified quoted yes found — the coach will ask for one");

  return lines.join("\n");
}

const ROLLBACK_WARNING = `
⚠ ROLLBACK: Redeploy the previous release (v0.9.0) and restore each tester's
pre-migrate checkpoint. Old tables are untouched (read-only), so the old code
resumes. Activity in the new system since migration is lost.
`.trim();

export { ROLLBACK_WARNING };
