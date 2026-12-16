/**
 * #445 (layer 5 of #420): migrate a tester from the old plan/step_day system to the new
 * accountability system (commitments, rhythms, milestones, steps, judgments, logs).
 *
 * No model call. Everything is deterministic. One transaction per tester: all writes
 * commit together or roll back. The "migrated" origin marker is written last.
 * Dry run = the real migration inside a transaction that rolls back.
 */

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  goals,
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  messages,
  plans,
  rules,
  scheduleEntries,
  schedulePointers,
  stepDays,
  stepDesigns,
  takeaways,
  testerGoals,
  type MemoryEntry,
  type MemoryPage,
  type Plan,
  type StepDay,
  type Tester,
  type Weekday,
} from "../db/schema.js";
import { addAccountabilityDetail, addEntry, createPage, ensureRequiredPages, type ChangelogCtx } from "../memory/store.js";
import { insertMilestone } from "../memory/milestone-tools.js";
import { populateSilenceNeeds, upsertRhythmNeed } from "../planning/needs.js";
import { computeStreak } from "../memory/views.js";
import { streakRuns, type DayRecord, type PlanTerms } from "../tracker/streak.js";
import { updateTester } from "../testers/testers.js";
import { cancelEntry } from "../schedule/store.js";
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
  resultsMergedIntoStepLogs: number;
  resultsStandalone: number;
  resultsConverted: { toFacts: number };
  rulesReScoped: number;
  pointersRewritten: number;
  pointersCancelled: number;
  plannerEntriesCancelled: number;
  rhythmNeedsCreated: number;
  silenceNeedsCreated: number;
  streakOld: number;
  streakNew: number | null;
  streakMismatch: boolean;
  streakAnchorDate: string | null;
  phaseTransition: string | null;
  needsConfirmation: boolean;
  quotedYesSource: string | null;
  skipped: boolean;
  skipReason?: string;
  /** Fix 1: old tester_goals when goal matching fails. */
  oldGoals: { slug: string; catalogTitle: string }[];
  /** Fix 1: existing goal pages when goal matching fails. */
  existingGoalPages: { ref: string; title: string; parentTitle: string | null }[];
  adoptedPageTitle: string | null;
  /** Fix 6: the commitment text written. */
  commitmentText: string | null;
  /** Fix 6: each rhythm version's details. */
  rhythmDetails: { text: string; date: string; status: string }[];
  /** Fix 6: per-step detail. */
  stepDetails: { date: string; oldStatus: string | null; newVerdict: string | null }[];
  /** Fix 6: first 80 chars of quoted yes. */
  quotedYesText: string | null;
  /** Fix 6: rule conversion details. */
  rulesConverted: { title: string; oldWindowType: string; newWindowType: string; newDaySemantics: string | null }[];
  /** Fix 7: takeaways migrated as notes. */
  takeawaysMigrated: number;
}

export interface MigrateOptions {
  dryRun: boolean;
  /** Per-goal overrides: key = `testerId:goalSlug`, value = `p:xxx`. */
  goalPageOverrides: Map<string, string>;
}

/** Thrown inside a transaction to roll it back for a dry run. */
class DryRunRollback extends Error { constructor() { super("dry run rollback"); } }

// ─── Helpers ─────────────────────────────────────────────────────────────

const DAY_NAMES: Record<Weekday, string> = {
  mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun",
};

function formatDays(days: Weekday[]): string {
  if (days.length === 7) return "every day";
  if (days.length === 5 && !days.includes("sat") && !days.includes("sun")) return "every weekday";
  return "every " + days.map((d) => DAY_NAMES[d]).join(", ");
}

function templateRhythmText(plan: Plan): string {
  // Fix 3: build ONLY from days, stepTime, minutes, proof — never include step text.
  let text = formatDays(plan.days as Weekday[]);
  if (plan.stepTime) text += ` around ${plan.stepTime}`;
  if (plan.minutes) text += ` about ${plan.minutes} minutes`;
  if (plan.proof) {
    const proofDesc = plan.proofNote ? `${plan.proof}: ${plan.proofNote}` : plan.proof;
    text += `; proof: ${proofDesc}`;
  }
  return text;
}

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

export async function isMigrated(db: Db, testerId: string): Promise<boolean> {
  const [row] = await db.select({ id: memoryEntries.id })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.origin, "migrated")))
    .limit(1);
  return !!row;
}

function emptyResult(tester: Tester): MigrateResult {
  return {
    testerId: tester.id, testerName: tester.name, testerPhone: tester.phone,
    goalPageAdopted: false, goalPageCreated: false, goalPageAmbiguous: false, goalTitle: null,
    commitments: 0, rhythmVersions: 0, milestones: 0, steps: 0,
    judgments: { kept: 0, partly_kept: 0, missed: 0 },
    logs: 0, logsWithProof: 0,
    resultsMergedIntoStepLogs: 0, resultsStandalone: 0,
    resultsConverted: { toFacts: 0 },
    rulesReScoped: 0, pointersRewritten: 0, pointersCancelled: 0, plannerEntriesCancelled: 0,
    rhythmNeedsCreated: 0, silenceNeedsCreated: 0,
    streakOld: 0, streakNew: null, streakMismatch: false, streakAnchorDate: null,
    phaseTransition: null, needsConfirmation: false, quotedYesSource: null,
    skipped: false,
    oldGoals: [], existingGoalPages: [],
    adoptedPageTitle: null,
    commitmentText: null, rhythmDetails: [], stepDetails: [],
    quotedYesText: null, rulesConverted: [], takeawaysMigrated: 0,
  };
}

// ─── Core migration ──────────────────────────────────────────────────────

/**
 * Migrate one tester. All writes happen in a single transaction.
 * In dry-run mode, the same transaction runs but is rolled back at the end.
 * The result always reflects what was (or would be) written.
 */
export async function migrateTester(db: Db, tester: Tester, opts: MigrateOptions): Promise<MigrateResult> {
  const result = emptyResult(tester);

  if (await isMigrated(db, tester.id)) {
    result.skipped = true;
    result.skipReason = "already migrated";
    return result;
  }

  const testerGoalRows = await db.select().from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  const allPlans = await db.select().from(plans)
    .where(and(eq(plans.testerId, tester.id), eq(plans.status, "locked")))
    .orderBy(asc(plans.version));

  if (testerGoalRows.length === 0 && allPlans.length === 0) {
    result.skipped = true;
    result.skipReason = "no old-system data";
    return result;
  }

  // Fix 1: pre-check — for each testerGoal without an override, if the tester has ANY goal
  // pages at all, skip the whole tester. Only create when zero goal pages exist.
  const allGoalPages = await db.select().from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal")));

  for (const tg of testerGoalRows) {
    const [goal] = await db.select().from(goals).where(eq(goals.slug, tg.goalSlug));
    if (!goal) continue;
    const overrideKey = `${tester.id}:${tg.goalSlug}`;
    if (opts.goalPageOverrides.has(overrideKey)) continue;

    if (allGoalPages.length > 0) {
      // Populate result with diagnostic info
      for (const tg2 of testerGoalRows) {
        const [g] = await db.select().from(goals).where(eq(goals.slug, tg2.goalSlug));
        if (g) result.oldGoals.push({ slug: tg2.goalSlug, catalogTitle: g.title });
      }
      // Gather parent titles for each goal page
      const parentIds = [...new Set(allGoalPages.map((p) => p.parentId).filter(Boolean))] as string[];
      const parentPages = parentIds.length > 0
        ? await db.select().from(memoryPages).where(inArray(memoryPages.id, parentIds))
        : [];
      const parentMap = new Map(parentPages.map((p) => [p.id, p.title]));
      for (const gp of allGoalPages) {
        result.existingGoalPages.push({
          ref: `p:${gp.id.slice(0, 8)}`,
          title: gp.title,
          parentTitle: gp.parentId ? parentMap.get(gp.parentId) ?? null : null,
        });
      }
      result.goalTitle = goal.title;
      result.skipped = true;
      result.skipReason = `tester has ${allGoalPages.length} goal page(s) but no --goal-page override for "${goal.title}" — use --goal-page`;
      return result;
    }
  }

  // Run the migration in a single transaction. Dry-run rolls back at the end.
  try {
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await runMigration(txDb, tester, testerGoalRows, allPlans, opts, result);
      if (opts.dryRun) throw new DryRunRollback();
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return result;
    throw err;
  }

  return result;
}

/** The actual migration logic, running inside a transaction. */
async function runMigration(
  db: Db, tester: Tester,
  testerGoalRows: (typeof testerGoals.$inferSelect)[],
  allPlans: Plan[], opts: MigrateOptions, result: MigrateResult,
): Promise<void> {
  const cl: ChangelogCtx = { timeZone: tester.timeZone };
  const { root } = await ensureRequiredPages(db, tester, new Date());

  // Fix 5: compute old streak anchor date before the transaction modifies data.
  // We gather step_days + plan terms per goal to compute the old streak anchor.
  const goalAnchorDates = new Map<string, string | null>();
  for (const tg of testerGoalRows) {
    if (tg.role === "dropped") continue;
    const goalPlans = allPlans.filter((p) => p.goalSlug === tg.goalSlug);
    if (goalPlans.length === 0) continue;
    const allStepDaysForGoal = await db.select().from(stepDays)
      .where(and(eq(stepDays.testerId, tester.id), inArray(stepDays.planId, goalPlans.map((p) => p.id))))
      .orderBy(asc(stepDays.date));
    const dayRecords: DayRecord[] = allStepDaysForGoal.map((sd) => ({
      date: sd.date, status: sd.status as "done" | "done_reduced" | "missed" | null, planId: sd.planId,
    }));
    const planTerms: PlanTerms[] = goalPlans.map((p) => ({
      id: p.id, version: p.version!, endsOn: p.endsOn, changeKind: p.changeKind,
    }));
    const { current } = streakRuns(dayRecords, planTerms);
    goalAnchorDates.set(tg.goalSlug, current?.from ?? null);
    result.streakOld = current?.length ?? 0;
    result.streakAnchorDate = current?.from ?? null;
  }

  const planToCommitment = new Map<string, string>();
  const planToRhythm = new Map<string, string>();
  const goalSlugToPage = new Map<string, string>();
  let activeRhythmId: string | null = null; // the latest non-dropped rhythm

  for (const tg of testerGoalRows) {
    const [goal] = await db.select().from(goals).where(eq(goals.slug, tg.goalSlug));
    if (!goal) continue;
    result.goalTitle = goal.title;

    const goalPage = await adoptOrCreateGoalPage(db, tester, goal.title, tg.goalSlug, tg.role, root, opts, result);
    if (!goalPage) continue;
    goalSlugToPage.set(tg.goalSlug, goalPage.id);

    const goalPlans = allPlans.filter((p) => p.goalSlug === tg.goalSlug);
    if (goalPlans.length === 0) continue;

    const isDropped = tg.role === "dropped";
    const streakAnchorDate = goalAnchorDates.get(tg.goalSlug) ?? null;

    const { commitmentId, rhythmVersionIds, latestRhythmId } = await migratePlans(
      db, tester, goalPage, goalPlans, isDropped, result, cl, streakAnchorDate,
    );
    if (!commitmentId) continue;

    for (const plan of goalPlans) {
      planToCommitment.set(plan.id, commitmentId);
      const rv = rhythmVersionIds.get(plan.id);
      if (rv) planToRhythm.set(plan.id, rv.id);
    }
    if (!isDropped && latestRhythmId) activeRhythmId = latestRhythmId;

    // Dropped goals: no steps, no needs, no wake-ups
    if (!isDropped) {
      const allStepDays = await db.select().from(stepDays)
        .where(and(eq(stepDays.testerId, tester.id), inArray(stepDays.planId, goalPlans.map((p) => p.id))))
        .orderBy(asc(stepDays.date));

      for (const sd of allStepDays) {
        await migrateStepDay(db, tester, goalPage, sd, commitmentId, rhythmVersionIds, goalPlans, result, cl);
      }

      await convertResults(db, tester, goalPage, commitmentId, result);

      // Fix 7: migrate takeaways as notes on the goal page
      await migrateTakeaways(db, tester, goalPage, tg.goalSlug, result, cl);

      await compareStreaks(db, goalPage, tester.timeZone, goalPlans, allStepDays, result);

      // Post-migration needs
      const today = addDays(new Date().toISOString().slice(0, 10), 0); // utc-ok: migration runs at a fixed point
      await populateSilenceNeeds(db, tester.id, today, tester.timeZone);
      result.silenceNeedsCreated++;
    }
  }

  // 2f. Rules: re-scope step-relative rules to the active rhythm
  await migrateRules(db, tester, activeRhythmId, result);

  // 2f. Schedule pointers: rewrite from plan/goal kinds to memory_entry/memory_page
  await migratePointers(db, tester, planToCommitment, planToRhythm, goalSlugToPage, result);

  // Cancel pending planner entries: the planning pass at migration replaces them.
  await cancelPlannerEntries(db, tester, result);

  // Phase transition
  if (tester.phase === "planning") {
    const hasCommitment = result.commitments > 0;
    const newPhase = hasCommitment ? "active" : "onboarding";
    await updateTester(db, tester.id, { phase: newPhase });
    result.phaseTransition = `planning → ${newPhase}`;
  }

  // Queue a review run for the planning pass (unless dropped)
  if (result.commitments > 0 && !result.skipped) {
    await updateTester(db, tester.id, { reviewQueuedAt: new Date() });
  }
}

// ─── Goal page adoption ──────────────────────────────────────────────────

async function adoptOrCreateGoalPage(
  db: Db, tester: Tester, goalTitle: string, goalSlug: string, role: string,
  root: MemoryPage, opts: MigrateOptions, result: MigrateResult,
): Promise<MemoryPage | null> {
  const now = new Date();
  const overrideKey = `${tester.id}:${goalSlug}`;
  const override = opts.goalPageOverrides.get(overrideKey);

  const allGoalPages = await db.select().from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal")));

  // Fix 1: if an override is given, adopt that specific page.
  if (override) {
    const pageId = override.replace(/^p:/, "");
    const page = allGoalPages.find((p) => p.id.startsWith(pageId));
    if (page) {
      result.goalPageAdopted = true;
      result.adoptedPageTitle = page.title;
      if (role === "dropped" && page.status !== "dropped") {
        await db.update(memoryPages).set({ status: "dropped", updatedAt: now }).where(eq(memoryPages.id, page.id));
      }
      return page;
    }
  }

  // Fix 1: the pre-check guarantees we only reach here when allGoalPages is empty
  // (no override and no pages) — create a new page.
  const areas = await db.select().from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "area")));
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
  isDropped: boolean, result: MigrateResult, cl: ChangelogCtx,
  streakAnchorDate: string | null,
): Promise<{ commitmentId: string | null; rhythmVersionIds: Map<string, { id: string; createdAt: Date }>; latestRhythmId: string | null }> {
  const rhythmVersionIds = new Map<string, { id: string; createdAt: Date }>();
  if (goalPlans.length === 0) return { commitmentId: null, rhythmVersionIds, latestRhythmId: null };

  const firstPlan = goalPlans[0]!;
  const commitmentTime = firstPlan.lockedAt ?? firstPlan.createdAt;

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

  // Fix 6: record first 80 chars of quoted yes
  result.quotedYesText = quotedYes ? quotedYes.slice(0, 80) : null;

  // Fix 2: commitment text from goal page title + destination, never plan.commitment
  // (which holds the person's agreement words like "Yes", used only as quotedYes above).
  const commitmentText = firstPlan.destination
    ? `${goalPage.title}: ${firstPlan.destination}`
    : goalPage.title;
  result.commitmentText = commitmentText;

  // Create commitment with historical time
  const commitmentEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "commitment",
    text: commitmentText, origin: "migrated",
    sourceMessageId: quoteMessageId ?? undefined,
  }, commitmentTime, cl);
  const commitmentStatus = isDropped ? "dropped" : "open";
  if (commitmentStatus !== "open") {
    await db.update(memoryEntries).set({ status: commitmentStatus, updatedAt: commitmentTime }).where(eq(memoryEntries.id, commitmentEntry.id));
  }
  await addAccountabilityDetail(db, commitmentEntry.id, tester.id, {
    quotedYes: quotedYes ?? undefined, quoteMessageId: quoteMessageId ?? undefined,
    needsConfirmation: needsConfirmation || null,
    routeVersion: 0,
    ...(isDropped ? { endedReason: "dropped" } : {}),
  });
  result.commitments++;

  // Rhythm versions (one per locked plan version, with historical times)
  let prevRhythmId: string | null = null;
  for (let i = 0; i < goalPlans.length; i++) {
    const plan = goalPlans[i]!;
    const rhythmTime = plan.lockedAt ?? plan.createdAt;
    const rhythmText = templateRhythmText(plan);

    let versionQuotedYes = quotedYes;
    let versionQuoteMessageId = quoteMessageId;
    let versionNeedsConfirmation = needsConfirmation;
    if (i > 0 && plan.lockedAt) {
      const msg = await findQuotedYesMessage(db, tester, plan.lockedAt);
      if (msg) { versionQuotedYes = msg.content; versionQuoteMessageId = msg.id; versionNeedsConfirmation = false; }
      else { versionQuotedYes = null; versionQuoteMessageId = null; versionNeedsConfirmation = true; }
    }

    const rhythmEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "rhythm",
      text: rhythmText, origin: "migrated",
      sourceMessageId: versionQuoteMessageId ?? undefined,
      replacesId: prevRhythmId ?? undefined,
    }, rhythmTime, cl);

    const rhythmStatus = isDropped ? "dropped" : (i < goalPlans.length - 1 ? "expired" : "open");
    if (rhythmStatus !== "open") {
      await db.update(memoryEntries).set({ status: rhythmStatus, updatedAt: rhythmTime }).where(eq(memoryEntries.id, rhythmEntry.id));
    }

    // Fix 5: include anchor date in streakChoiceReason on first rhythm version
    const streakChoiceReason = i === 0
      ? `Migrated from old system; anchor: ${streakAnchorDate ?? "none"}`
      : (plan.changeKind === "upgrade" ? "Plan upgrade" : "Plan change");

    await addAccountabilityDetail(db, rhythmEntry.id, tester.id, {
      servesCommitments: [commitmentEntry.id],
      quotedYes: versionQuotedYes ?? undefined,
      quoteMessageId: versionQuoteMessageId ?? undefined,
      needsConfirmation: versionNeedsConfirmation || null,
      untilDate: plan.endsOn ?? null,
      streakChoice: i === 0 ? "carry" : (plan.changeKind === "upgrade" ? "restart" : "carry"),
      streakChoiceReason,
      // #445: anchor the streak on the first rhythm version so computeStreak
      // excludes judgments before the old current streak's start date.
      ...(i === 0 && streakAnchorDate ? { streakAnchorDate } : {}),
      ...(isDropped ? { endedReason: "dropped" } : {}),
    });

    rhythmVersionIds.set(plan.id, { id: rhythmEntry.id, createdAt: rhythmTime });
    prevRhythmId = rhythmEntry.id;
    result.rhythmVersions++;
    // Fix 6: track rhythm details
    result.rhythmDetails.push({
      text: rhythmText,
      date: (plan.lockedAt ?? plan.createdAt).toISOString().slice(0, 10), // utc-ok: migration historical date
      status: rhythmStatus,
    });
  }

  // Milestone from plan.destination
  if (firstPlan.destination) {
    // Use the current route version so this works even if the commitment already has milestones
    const { getRouteVersion: grv } = await import("../memory/milestone-tools.js");
    const currentVersion = await grv(db, commitmentEntry.id);
    const msResult = await insertMilestone(db, {
      commitmentId: commitmentEntry.id, goalPageId: goalPage.id, testerId: tester.id,
      afterLabel: null, beforeLabel: null, text: firstPlan.destination, seenVersion: currentVersion,
    });
    if (msResult.ok) result.milestones++;
  }

  return { commitmentId: commitmentEntry.id, rhythmVersionIds, latestRhythmId: prevRhythmId };
}

// ─── Step_day → step + judgment ──────────────────────────────────────────

async function migrateStepDay(
  db: Db, tester: Tester, goalPage: MemoryPage, sd: StepDay,
  commitmentId: string, rhythmVersionIds: Map<string, { id: string; createdAt: Date }>,
  goalPlans: Plan[], result: MigrateResult, cl: ChangelogCtx,
): Promise<void> {
  const stepTime = new Date(`${sd.date}T12:00:00Z`); // noon on the step's date

  // Find the rhythm version active on this step_day's date
  let rhythmVersionId: string | undefined;
  if (sd.planId) {
    const rv = rhythmVersionIds.get(sd.planId);
    if (rv) rhythmVersionId = rv.id;
  }
  if (!rhythmVersionId) {
    for (const plan of [...goalPlans].reverse()) {
      const rv = rhythmVersionIds.get(plan.id);
      if (rv && rv.createdAt <= new Date(`${sd.date}T23:59:59Z`)) { rhythmVersionId = rv.id; break; }
    }
  }

  let stepText = sd.step ?? goalPlans.find((p) => p.id === sd.planId)?.step ?? "Daily step";
  const [design] = await db.select({ savedAs: stepDesigns.savedAs })
    .from(stepDesigns)
    .where(and(eq(stepDesigns.testerId, tester.id), eq(stepDesigns.targetDate, sd.date)))
    .orderBy(desc(stepDesigns.at))
    .limit(1);
  if (design?.savedAs) stepText = design.savedAs;

  const [milestone] = await db.select({ id: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "milestone")))
    .limit(1);

  const stepEntry = await addEntry(db, {
    pageId: goalPage.id, testerId: tester.id, type: "step",
    text: stepText, when: sd.date, origin: "migrated",
  }, stepTime, cl);

  await addAccountabilityDetail(db, stepEntry.id, tester.id, {
    commitmentId, period: "day", rhythmVersionId, milestoneId: milestone?.id,
  });
  result.steps++;

  // Log (only where real proof exists)
  let logId: string | undefined;
  if (sd.proofSeen) {
    const proofTime = sd.doneAt ?? stepTime;
    const logEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "log",
      text: sd.proofSeen, when: sd.date, origin: "migrated",
    }, proofTime, cl);
    await addAccountabilityDetail(db, logEntry.id, tester.id, {
      stepId: stepEntry.id, logMilestoneId: milestone?.id,
    });
    logId = logEntry.id;
    result.logs++;
    // Fix 4: only count as logsWithProof when verdict is clear or plausible
    if (sd.proofVerdict === "clear" || sd.proofVerdict === "plausible") {
      result.logsWithProof++;
    }
  }

  // Judgment (only for closed step_days)
  const verdictMap: Record<string, "kept" | "partly_kept" | "missed"> = {
    done: "kept", done_reduced: "partly_kept", missed: "missed",
  };
  const verdict = sd.status ? verdictMap[sd.status] ?? "missed" : null;
  if (sd.status) {
    const judgmentTime = sd.doneAt ?? stepTime;

    const judgmentEntry = await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "judgment",
      text: `${verdict}: migrated from step_day ${sd.status}`, origin: "migrated",
    }, judgmentTime, cl);

    await addAccountabilityDetail(db, judgmentEntry.id, tester.id, {
      judgmentStepId: stepEntry.id, verdict: verdict!,
      verdictReason: `migrated from step_day ${sd.status}`,
      verdictLogIds: logId ? [logId] : null,
      judgedBy: "migration",
    });

    await db.update(memoryEntries).set({ status: "done", updatedAt: judgmentTime }).where(eq(memoryEntries.id, stepEntry.id));
    result.judgments[verdict!]++;
  }

  // Fix 6: track step details
  result.stepDetails.push({
    date: sd.date,
    oldStatus: sd.status ?? null,
    newVerdict: verdict ?? null,
  });
}

// ─── Convert result entries ──────────────────────────────────────────────

async function convertResults(
  db: Db, tester: Tester, goalPage: MemoryPage,
  commitmentId: string, result: MigrateResult,
): Promise<void> {
  const now = new Date();
  const results = await db.select().from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.pageId, goalPage.id), eq(memoryEntries.type, "result")));

  const [milestone] = await db.select({ id: memoryEntryAccountability.entryId })
    .from(memoryEntryAccountability)
    .innerJoin(memoryEntries, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntryAccountability.commitmentId, commitmentId), eq(memoryEntries.type, "milestone")))
    .limit(1);

  // #445 Fix 3: find existing migrated logs (from migrateStepDay) so we can merge instead of duplicate.
  const existingLogs = await db.select({ id: memoryEntries.id, when: memoryEntries.when })
    .from(memoryEntries)
    .where(and(
      eq(memoryEntries.testerId, tester.id),
      eq(memoryEntries.pageId, goalPage.id),
      eq(memoryEntries.type, "log"),
      eq(memoryEntries.origin, "migrated"),
    ));
  const logsByDate = new Map(existingLogs.map((l) => [l.when, l.id]));

  for (const r of results) {
    if (goalPage.status !== "dropped" && (r.value || r.unit)) {
      // Check if a migrated log already exists on the same date (from migrateStepDay).
      const existingLogId = r.when ? logsByDate.get(r.when) : undefined;
      if (existingLogId) {
        // Merge amount data into the existing step log's accountability detail.
        await db.update(memoryEntryAccountability).set({
          amountLabel: r.unit ?? undefined,
          amountValue: r.value ?? undefined,
        }).where(eq(memoryEntryAccountability.entryId, existingLogId));
        // Remove the duplicate result entry.
        await db.delete(memoryEntries).where(eq(memoryEntries.id, r.id));
        result.resultsMergedIntoStepLogs++;
      } else {
        // result→log: log requires status open|done|dropped; result was "current". Set "done" (historical).
        await db.update(memoryEntries).set({ type: "log", status: "done", updatedAt: now }).where(eq(memoryEntries.id, r.id));
        await addAccountabilityDetail(db, r.id, tester.id, {
          amountLabel: r.unit ?? undefined, amountValue: r.value ?? undefined,
          logMilestoneId: milestone?.id,
        });
        result.resultsStandalone++;
      }
    } else {
      await db.update(memoryEntries).set({ type: "fact", updatedAt: now }).where(eq(memoryEntries.id, r.id));
      result.resultsConverted.toFacts++;
    }
  }
}

// ─── Streak comparison ───────────────────────────────────────────────────

async function compareStreaks(
  db: Db, goalPage: MemoryPage, timeZone: string,
  _goalPlans: Plan[], _allStepDays: StepDay[], result: MigrateResult,
): Promise<void> {
  // Fix 5: streakOld and streakAnchorDate are computed before the transaction in runMigration.
  // Here we only compute the new streak and compare.
  const today = new Date().toISOString().slice(0, 10); // utc-ok: migration runs at a fixed point
  // #465 N24 (DEC-38): compute the max streak across commitments on this goal page.
  const { getCommitmentsForGoal } = await import("../memory/milestone-tools.js");
  const commitments = await getCommitmentsForGoal(db, goalPage.id);
  let maxStreak = 0;
  if (commitments.length > 0) {
    for (const c of commitments) {
      const s = await computeStreak(db, goalPage.id, today, timeZone, c.entry.id);
      if (s && s.length > maxStreak) maxStreak = s.length;
    }
  } else {
    const s = await computeStreak(db, goalPage.id, today, timeZone);
    maxStreak = s?.length ?? 0;
  }
  result.streakNew = maxStreak;
  // Fix 5: MISMATCH only when new < old (data loss). new >= old is expected (more lenient rules).
  result.streakMismatch = (result.streakNew ?? 0) < result.streakOld;
}

// ─── Rules migration (plan 2f) ──────────────────────────────────────────

/**
 * Step-relative window keywords from the old seeded defaults.
 * These resolve against the plan's stepTime in the old system.
 * They should become `window_type: "relative_rhythm"`, scoped to the rhythm.
 */
const STEP_RELATIVE = /^(step|step_minus_\d+|step_plus_done|step_plus_done_plus_\d+)$/;

/** True if either end of the window uses a step-relative keyword. */
function hasStepRelativeEnd(w: { from: string; to: string }): boolean {
  return STEP_RELATIVE.test(w.from) || STEP_RELATIVE.test(w.to);
}

/**
 * Old-system rules are the seeded defaults: unscoped, with days "step_days"/"rest_days"
 * and plan-relative windows like {from:"wake", to:"step_minus_60"}.
 *
 * What we do:
 * - Rules with any step-relative window end → windowType "relative_rhythm", scoped to the
 *   The window keywords stay as they are (5b rewires the dispatcher to resolve them against
 *   each step's expected_work_times instead of the plan's stepTime). Mixed ends (e.g.
 *   {from:"wake", to:"step_minus_60"}) are set to relative_rhythm: the dispatcher resolves
 *   "wake" and "day_end" as clock regardless of windowType.
 * - days "step_days" → daySemantics "rhythm_applies" (at least one open step that day).
 * - days "rest_days" → daySemantics "rhythm_doesnt" (no open step that day).
 * - Rules stay **unscoped** — a tester with two goals keeps one kickoff/checkin set that
 *   applies to all their steps (scoping to one rhythm would lose coverage for the second).
 * - Pure clock windows (all HH:MM, wake, day_end, wake_plus_N) stay clock.
 */
async function migrateRules(
  db: Db, tester: Tester,
  _activeRhythmId: string | null,
  result: MigrateResult,
): Promise<void> {
  const testerRules = await db.select().from(rules)
    .where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));

  for (const rule of testerRules) {
    if (rule.scope) continue; // already scoped (from layer 2+)

    const window = rule.window as { from: string; to: string };
    const days = rule.days as string | string[];
    const stepRelative = hasStepRelativeEnd(window);
    const hasOldDays = days === "step_days" || days === "rest_days";

    if (!stepRelative && !hasOldDays) continue;

    const updates: Record<string, unknown> = { updatedAt: new Date() };

    if (stepRelative) {
      updates.windowType = "relative_rhythm";
    }

    if (hasOldDays) {
      updates.daySemantics = days === "step_days" ? "rhythm_applies" : "rhythm_doesnt";
    }

    if (Object.keys(updates).length > 1) {
      await db.update(rules).set(updates).where(eq(rules.id, rule.id));
      result.rulesReScoped++;
      // Fix 6: track rule conversion details
      result.rulesConverted.push({
        title: rule.title ?? "(unnamed)",
        oldWindowType: rule.windowType ?? "clock",
        newWindowType: (updates.windowType as string) ?? rule.windowType ?? "clock",
        newDaySemantics: (updates.daySemantics as string) ?? null,
      });
    }
  }
}

// ─── Pointer migration (plan 2f) ────────────────────────────────────────

async function migratePointers(
  db: Db, tester: Tester,
  planToCommitment: Map<string, string>,
  planToRhythm: Map<string, string>,
  goalSlugToPage: Map<string, string>,
  result: MigrateResult,
): Promise<void> {
  const now = new Date();
  // Find pending schedule entries for this tester
  const pending = await db.select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "pending")));

  for (const entry of pending) {
    const ptrs = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry.id));
    let rewritten = false;
    let broken = false;
    for (const ptr of ptrs) {
      if (ptr.kind === "plan") {
        const newId = planToCommitment.get(ptr.ref) ?? planToRhythm.get(ptr.ref);
        if (newId) {
          // #465 F28: use the canonical 8-char ref (no e: prefix).
          await db.update(schedulePointers).set({ kind: "memory_entry", ref: newId.slice(0, 8) }).where(eq(schedulePointers.id, ptr.id));
          rewritten = true;
        } else { broken = true; }
      } else if (ptr.kind === "goal") {
        const pageId = goalSlugToPage.get(ptr.ref);
        if (pageId) {
          // #465 F28: use the canonical 8-char ref (no p: prefix).
          await db.update(schedulePointers).set({ kind: "memory_page", ref: pageId.slice(0, 8) }).where(eq(schedulePointers.id, ptr.id));
          rewritten = true;
        } else { broken = true; }
      }
    }
    if (broken) {
      await cancelEntry(db, entry.id, "migration: pointer no longer resolves", "migration", now);
      result.pointersCancelled++;
    } else if (rewritten) {
      result.pointersRewritten++;
    }
  }
}

// ─── Cancel planner entries ─────────────────────────────────────────────

/**
 * Cancel every pending schedule entry created by the planner for this tester.
 * The planning pass at migration replaces them; coach and person entries stay.
 */
async function cancelPlannerEntries(db: Db, tester: Tester, result: MigrateResult): Promise<void> {
  const now = new Date();
  const pending = await db.select({ id: scheduleEntries.id, createdBy: scheduleEntries.createdBy })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "pending")));

  for (const entry of pending) {
    if (entry.createdBy !== "planner") continue;
    await cancelEntry(db, entry.id, "cancelled: replaced by the planning pass at migration", "migration", now);
    result.plannerEntriesCancelled++;
  }
}

// ─── Takeaways migration (Fix 7) ────────────────────────────────────────

async function migrateTakeaways(
  db: Db, tester: Tester, goalPage: MemoryPage, goalSlug: string,
  result: MigrateResult, cl: ChangelogCtx,
): Promise<void> {
  const rows = await db.select().from(takeaways)
    .where(and(eq(takeaways.testerId, tester.id), eq(takeaways.goalSlug, goalSlug)))
    .orderBy(asc(takeaways.day));

  for (const row of rows) {
    await addEntry(db, {
      pageId: goalPage.id, testerId: tester.id, type: "note",
      text: `Takeaway (${row.evidence}): ${row.text}`,
      when: row.day, origin: "migrated",
    }, row.createdAt, cl);
    result.takeawaysMigrated++;
  }
}

// ─── Report formatting ───────────────────────────────────────────────────

export function formatReport(result: MigrateResult): string {
  if (result.skipped) {
    const lines = [`  SKIPPED: ${result.skipReason}`];
    // Fix 6: when goal matching fails, print old goals + existing pages
    if (result.oldGoals.length > 0) {
      lines.push("  Old goals:");
      for (const g of result.oldGoals) lines.push(`    ${g.slug}: ${g.catalogTitle}`);
    }
    if (result.existingGoalPages.length > 0) {
      lines.push("  Goal pages:");
      for (const p of result.existingGoalPages) {
        const parent = p.parentTitle ? ` (under "${p.parentTitle}")` : "";
        lines.push(`    ${p.ref} "${p.title}"${parent}`);
      }
    }
    return lines.join("\n");
  }

  const lines: string[] = [];
  const add = (label: string, value: string | number | boolean | null) => {
    lines.push(`  ${label}: ${value ?? "none"}`);
  };

  add("Goal page", result.goalPageAdopted
    ? `adopted "${result.adoptedPageTitle}" (old goal: ${result.goalTitle})`
    : result.goalPageCreated ? `created "${result.goalTitle}"`
    : "none");

  // Commitment
  add("Commitment", result.commitmentText ?? "none");

  // Each rhythm version
  for (const rv of result.rhythmDetails) {
    lines.push(`  Rhythm: ${rv.date}  ${rv.text}  [${rv.status}]`);
  }

  // Milestones (always, even 0)
  add("Milestones", result.milestones);

  // Quoted yes
  add("Quoted yes", result.quotedYesText ?? "NEEDS CONFIRMATION");

  // Steps: each line
  if (result.stepDetails.length > 0) {
    lines.push(`  Steps (${result.steps}):`);
    for (const sd of result.stepDetails) {
      lines.push(`    ${sd.date}  ${sd.oldStatus ?? "open"} -> ${sd.newVerdict ?? "unjudged"}`);
    }
  } else {
    add("Steps", result.steps);
  }

  // Judgments
  if (result.steps > 0) add("Judgments", `${result.judgments.kept} kept, ${result.judgments.partly_kept} partly_kept, ${result.judgments.missed} missed`);

  // Logs
  add("Logs", `${result.logs} (${result.logsWithProof} with proof)`);

  if (result.resultsMergedIntoStepLogs || result.resultsStandalone || result.resultsConverted.toFacts) {
    add("Results", `${result.resultsMergedIntoStepLogs} merged into step logs, ${result.resultsStandalone} stand-alone logs, ${result.resultsConverted.toFacts} -> facts`);
  }

  // Streak
  if (result.streakOld > 0 || (result.streakNew ?? 0) > 0) {
    const anchor = result.streakAnchorDate ? ` (anchor: ${result.streakAnchorDate})` : "";
    const mismatch = result.streakMismatch ? " MISMATCH" : "";
    add("Streak", `old ${result.streakOld} -> new ${result.streakNew}${anchor}${mismatch}`);
  }

  // Rules
  if (result.rulesConverted.length > 0) {
    lines.push(`  Rules (${result.rulesReScoped}):`);
    for (const r of result.rulesConverted) {
      const ds = r.newDaySemantics ? `, ${r.newDaySemantics}` : "";
      lines.push(`    ${r.title}: ${r.oldWindowType} -> ${r.newWindowType}${ds}`);
    }
  } else {
    add("Rules re-scoped", result.rulesReScoped);
  }

  // Pointers
  add("Pointers", `rewritten ${result.pointersRewritten}, cancelled ${result.pointersCancelled}`);

  // Planner entries cancelled
  add("Planner entries cancelled", result.plannerEntriesCancelled);

  // Takeaways
  if (result.takeawaysMigrated > 0) {
    add("Takeaways migrated", result.takeawaysMigrated);
  }

  if (result.phaseTransition) add("Phase", result.phaseTransition);
  if (result.needsConfirmation) add("NEEDS CONFIRMATION", "No verified quoted yes found — the coach will ask for one");

  return lines.join("\n");
}

const ROLLBACK_WARNING = `
⚠ ROLLBACK: Redeploy the previous release (v0.9.0) and restore each tester's
pre-migrate checkpoint. Old tables are untouched (read-only), so the old code
resumes. Activity in the new system since migration is lost.
`.trim();

export { ROLLBACK_WARNING };
