import { and, asc, eq, gte, inArray, isNull, like, sql } from "drizzle-orm";
import { localDate } from "../coach/state.js";
import { BACK_OFF_FLAG } from "../coach/tools.js";
import { TAKEAWAY_HEAD, reflectionHead } from "../coach/today.js";
import type { Db } from "../db/client.js";
import {
  consoleMessages,
  flags,
  memoryEntries,
  memoryEntryAccountability,
  memoryEntrySources,
  memoryPages,
  messages,
  pauses,
  testers,
  type Message,
  type Pause,
  type Tester,
  type Verdict,
} from "../db/schema.js";
import { messageTime } from "../memory/helpers.js";
import { addDays, daysBetween, weekdayOf } from "../time.js";
import type { HitRate } from "../tracker/streak.js";
import { testerNow } from "../testers/clock.js";
import { pausedOn } from "../testers/pauses.js";
import { goalViews } from "./data.js";

/**
 * The beta numbers (spec: GitHub issue "Metrics"): worked out on each load from what's stored, read
 * only. Days are the tester's local days; paused days (#12) are left out of retention and active days.
 */

/** This many silent local days in a row (paused days skipped) end a retention run. */
export const SILENT_DAYS = 3;
/** A text this long after their previous one starts a new touch point. */
export const TOUCH_GAP_MS = 30 * 60_000;

export interface RetentionRun {
  from: string;
  to: string;
  /** Days in the run, paused days left out. */
  days: number;
}

export interface Retention {
  /** Every run, oldest first; the last is still going when `current` is set. */
  runs: RetentionRun[];
  current?: RetentionRun;
  /** Days retained across every run. */
  total: number;
  /** Times they came back after a silence. */
  comebacks: number;
}

/**
 * Retention from the day of their first text through today (rule 1). A run ends at their last text
 * before SILENT_DAYS silent days; texting again starts a new run. Today counts toward the run while it
 * lasts but never toward the silence, since the day isn't over.
 */
export function retention(textDays: Set<string>, start: string, today: string, paused: (date: string) => boolean): Retention {
  const runs: RetentionRun[] = [];
  let from = start;
  let last = start;
  let days = 0;
  let silent = 0;
  let comebacks = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) {
    if (textDays.has(d)) {
      if (silent >= SILENT_DAYS) {
        runs.push({ from, to: last, days });
        comebacks++;
        from = d;
        days = 0;
        silent = 0;
      }
      days += silent + 1;
      silent = 0;
      last = d;
    } else if (!paused(d) && d < today) {
      silent++;
    }
  }
  const ongoing = silent < SILENT_DAYS;
  // Silent days after their last text count once the run carries on through today.
  const current = ongoing ? { from, to: today, days: days + silent + (textDays.has(today) || paused(today) ? 0 : 1) } : undefined;
  if (current) runs.push(current);
  else runs.push({ from, to: last, days });
  return { runs, current, total: runs.reduce((n, r) => n + r.days, 0), comebacks };
}

export interface Engagement {
  /** Local days with a text from them. */
  activeDays: number;
  /** Days since their start, paused days left out unless they texted. */
  ofDays: number;
  touchPoints: number;
  messages: number;
}

/** Active days (rule 2) and touch points (rule 3) from their inbound texts, oldest first. */
export function engagement(texts: Date[], timeZone: string, start: string, today: string, paused: (date: string) => boolean): Engagement {
  const textDays = new Set(texts.map((at) => localDate(at, timeZone)));
  let ofDays = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) if (textDays.has(d) || !paused(d)) ofDays++;
  let touchPoints = 0;
  let previous: Date | undefined;
  for (const at of texts) {
    if (!previous || at.getTime() - previous.getTime() >= TOUCH_GAP_MS || localDate(at, timeZone) !== localDate(previous, timeZone)) touchPoints++;
    previous = at;
  }
  return { activeDays: textDays.size, ofDays, touchPoints, messages: texts.length };
}

/** Monday of the week `date` falls in. */
export function weekStart(date: string): string {
  const back = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 }[weekdayOf(date)];
  return addDays(date, -back);
}

export interface Progression {
  /** A goal on top of the first that's still live (a switch replaces one, so it isn't this). */
  addedGoal?: Date;
}

export interface TesterMetrics {
  tester: Tester;
  /** Their local day of their first text; undefined until they've texted. */
  start?: string;
  retention?: Retention;
  engagement?: Engagement;
  focusTitle?: string;
  /** The highest streak across all commitments on the focus goal. */
  bestStreak: number;
  hitRate?: HitRate;
  /** #465 N14: verified steps — judged kept or partly_kept whose cited logs have a proof file. */
  verified?: { thisWeek: number; total: number; perWeek: number };
  /** #465 N14: lessons — note entries with TAKEAWAY_HEAD, understood = evidence "applied". */
  understood?: { thisWeek: number; total: number };
  /** #465 N14: reflections — of steps judged kept or partly_kept, those with a reflection note. */
  reflections: { thisWeek?: Share; overall?: Share };
  /** The first step with a reflection note, where the rate starts counting. */
  reflectionsSince?: string;
  progression: Progression;
  backOff: { pauses: number; flags: number };
  stops: number;
}

export interface Share {
  of: number;
  with: number;
}

export interface Rollup {
  testers: number;
  retainedDays?: number;
  activeShare?: number;
  touchPointsPerDay?: number;
  messagesPerDay?: number;
  verifiedPerWeek?: number;
  /** Understood lessons per tester, in all. */
  understood?: number;
  reflectionRate?: number;
  /** The earliest day any tester's reflection rate counts from (#93). */
  reflectionsSince?: string;
  hitRate?: number;
  streak?: number;
  progressed: number;
  backOff: number;
  stops: number;
}

/** One tester's numbers, since their context started (a dev "reset" starts fresh). */
export async function testerMetrics(db: Db, tester: Tester, now: Date): Promise<TesterMetrics> {
  const at = testerNow(tester, now);
  const today = localDate(at, tester.timeZone);
  const since = tester.contextStartedAt;
  const inbound: Message[] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, since)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const texts = inbound.map(messageTime).filter((t) => t.getTime() <= at.getTime()).sort((a, b) => a.getTime() - b.getTime());
  // A dev "reset" deletes plans, goals, step days and pauses, but keeps messages, flags and alerts.
  const pauseRows: Pause[] = await db.select().from(pauses).where(eq(pauses.testerId, tester.id));
  const paused = (date: string) => pausedOn(pauseRows, date, tester);

  const views = await goalViews(db, tester, at);
  const focus = views.find((v) => v.goal.role === "focus");
  const monday = weekStart(today);

  const out: TesterMetrics = {
    tester,
    focusTitle: focus?.category,
    bestStreak: focus?.bestStreak ?? 0,
    hitRate: focus?.hitRate,
    reflections: {},
    progression: await progression(db, tester.id),
    backOff: {
      pauses: pauseRows.length,
      flags: (await db.select().from(flags).where(and(eq(flags.testerId, tester.id), eq(flags.kind, BACK_OFF_FLAG), gte(flags.createdAt, since)))).length,
    },
    stops: (
      await db
        .select()
        .from(consoleMessages)
        .where(and(eq(consoleMessages.testerId, tester.id), eq(consoleMessages.kind, "alert"), eq(consoleMessages.topic, "stop"), gte(consoleMessages.createdAt, since)))
    ).length,
  };
  if (texts.length) {
    const start = localDate(texts[0]!, tester.timeZone);
    out.start = start;
    out.retention = retention(new Set(texts.map((t) => localDate(t, tester.timeZone))), start, today, paused);
    out.engagement = engagement(texts, tester.timeZone, start, today, paused);
  }
  out.verified = await verified(db, tester, today);
  const reflResult = await reflections(db, tester, today, monday);
  out.reflections = reflResult.reflections;
  out.reflectionsSince = reflResult.since;
  // Lessons: notes with TAKEAWAY_HEAD
  const lessons = await db
    .select({ text: memoryEntries.text, when: memoryEntries.when })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), like(memoryEntries.text, `${TAKEAWAY_HEAD}%`)));
  const understood = lessons.filter((l) => l.text.startsWith(`${TAKEAWAY_HEAD}applied)`));
  if (out.verified || understood.length) {
    out.understood = { thisWeek: understood.filter((l) => (l.when ?? "") >= monday).length, total: understood.length };
  }
  return out;
}

/**
 * #465 N14: verified steps — judged kept or partly_kept, whose cited log entries have a proof file
 * in memory_entry_sources. This week and total/perWeek since their first step.
 */
async function verified(db: Db, tester: Tester, today: string): Promise<TesterMetrics["verified"]> {
  // All judged steps with kept/partly_kept verdicts.
  const judged = await db
    .select({ stepId: memoryEntryAccountability.judgmentStepId, stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})` })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"),
      inArray(memoryEntryAccountability.verdict, ["kept", "partly_kept"]),
    ));
  if (!judged.length) return undefined;

  const stepIds = judged.map((j) => j.stepId!).filter(Boolean);
  // Find logs that cite these steps and have proof files in memory_entry_sources.
  const logsWithProof = stepIds.length ? await db
    .select({ stepId: memoryEntryAccountability.stepId })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .innerJoin(memoryEntrySources, eq(memoryEntrySources.entryId, memoryEntries.id))
    .where(and(
      eq(memoryEntries.type, "log"), inArray(memoryEntryAccountability.stepId, stepIds),
      eq(memoryEntrySources.kind, "file"),
    )) : [];
  const provenStepIds = new Set(logsWithProof.map((l) => l.stepId));
  const proven = judged.filter((j) => j.stepId && provenStepIds.has(j.stepId));
  // Someone with kept steps but no proof sees 0, not a dash.
  const dates = proven.map((p) => p.stepWhen).filter((d): d is string => !!d);
  if (!dates.length) return { thisWeek: 0, total: 0, perWeek: 0 };
  const earliest = dates.sort()[0]!;
  const monday = weekStart(today);
  const weeks = Math.max(1, (daysBetween(earliest, today) + 1) / 7);
  return { thisWeek: dates.filter((d) => d >= monday).length, total: dates.length, perWeek: dates.length / weeks };
}

/**
 * #465 N14: reflections — of steps judged kept or partly_kept, the share that have a reflection note.
 * save_reflection writes the note with reflectionHead(date, stepRef), so we match by step ref
 * to distinguish two steps on the same day.
 */
async function reflections(db: Db, tester: Tester, today: string, monday: string): Promise<{ reflections: TesterMetrics["reflections"]; since?: string }> {
  const judged = await db
    .select({
      stepId: memoryEntryAccountability.judgmentStepId,
      stepWhen: sql<string | null>`(select "when" from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
      goalPageId: sql<string>`(select page_id from memory_entries s where s.id = ${memoryEntryAccountability.judgmentStepId})`,
    })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"),
      inArray(memoryEntryAccountability.verdict, ["kept", "partly_kept"]),
    ));
  if (!judged.length) return { reflections: {} };

  // Reflection notes keyed by page + their content (which includes the date and step ref).
  const reflectionNotes = await db
    .select({ text: memoryEntries.text, pageId: memoryEntries.pageId })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), like(memoryEntries.text, "Reflection on %")));
  // Build a set of "pageId:stepRef" keys from reflections that include a step ref,
  // and a fallback set of "pageId:date" for reflections without one.
  const reflectionByRef = new Set<string>();
  const reflectionByDate = new Set<string>();
  for (const n of reflectionNotes) {
    const refMatch = n.text.match(/Reflection on (\d{4}-\d{2}-\d{2}) \((e:[0-9a-f]+)\)/);
    if (refMatch) {
      reflectionByRef.add(`${n.pageId}:${refMatch[2]}`);
    } else {
      const dateMatch = n.text.match(/Reflection on (\d{4}-\d{2}-\d{2})/);
      if (dateMatch) reflectionByDate.add(`${n.pageId}:${dateMatch[1]}`);
    }
  }

  const hasReflection = (j: { stepId: string | null; stepWhen: string | null; goalPageId: string }): boolean => {
    if (!j.stepId) return false;
    const ref = `e:${j.stepId.slice(0, 8)}`;
    if (reflectionByRef.has(`${j.goalPageId}:${ref}`)) return true;
    // Fallback: match by date only when no step-specific note exists.
    return j.stepWhen ? reflectionByDate.has(`${j.goalPageId}:${j.stepWhen}`) : false;
  };

  const withRefl = judged.filter(hasReflection);
  const sinceDate = withRefl.map((j) => j.stepWhen).filter((d): d is string => !!d).sort()[0];

  const thisWeekJudged = judged.filter((j) => (j.stepWhen ?? "") >= monday);
  const overall: Share | undefined = judged.length
    ? { of: judged.length, with: withRefl.length }
    : undefined;
  const thisWeek: Share | undefined = thisWeekJudged.length
    ? { of: thisWeekJudged.length, with: thisWeekJudged.filter(hasReflection).length }
    : undefined;
  return { reflections: { thisWeek, overall }, since: sinceDate };
}

/** #465 N14: addedGoal from active goal pages (the only progression metric that remains). */
async function progression(db: Db, testerId: string): Promise<Progression> {
  const goalPages = await db
    .select({ createdAt: memoryPages.createdAt })
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, testerId), eq(memoryPages.kind, "goal"), eq(memoryPages.status, "active")))
    .orderBy(asc(memoryPages.createdAt));
  return { addedGoal: goalPages.length > 1 ? goalPages.at(-1)!.createdAt : undefined };
}

const average = (values: number[]): number | undefined => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined);

/** Averages across testers, each skipping testers with nothing to count yet. */
export function rollup(rows: TesterMetrics[]): Rollup {
  const engaged = rows.filter((r) => r.engagement && r.engagement.activeDays > 0);
  return {
    testers: rows.length,
    retainedDays: average(rows.flatMap((r) => (r.retention ? [r.retention.total] : []))),
    activeShare: average(engaged.flatMap((r) => (r.engagement!.ofDays ? [r.engagement!.activeDays / r.engagement!.ofDays] : []))),
    touchPointsPerDay: average(engaged.map((r) => r.engagement!.touchPoints / r.engagement!.activeDays)),
    messagesPerDay: average(engaged.map((r) => r.engagement!.messages / r.engagement!.activeDays)),
    verifiedPerWeek: average(rows.flatMap((r) => (r.verified ? [r.verified.perWeek] : []))),
    understood: average(rows.flatMap((r) => (r.understood ? [r.understood.total] : []))),
    reflectionRate: average(rows.flatMap((r) => (r.reflections.overall ? [r.reflections.overall.with / r.reflections.overall.of] : []))),
    reflectionsSince: rows.flatMap((r) => (r.reflectionsSince ? [r.reflectionsSince] : [])).sort()[0],
    hitRate: average(rows.flatMap((r) => (r.hitRate?.closed ? [r.hitRate.done / r.hitRate.closed] : []))),
    streak: average(rows.flatMap((r) => (r.focusTitle ? [r.bestStreak] : []))),
    progressed: rows.filter((r) => r.progression.addedGoal).length,
    backOff: rows.reduce((n, r) => n + r.backOff.pauses + r.backOff.flags, 0),
    stops: rows.reduce((n, r) => n + r.stops, 0),
  };
}

/** The Metrics page: real testers only unless `includeTest`, longest-running first. */
export async function metricsPage(db: Db, now: Date, opts: { includeTest: boolean }): Promise<{ rows: TesterMetrics[]; rollup: Rollup }> {
  const all = await db.select().from(testers).where(and(isNull(testers.scenario), opts.includeTest ? undefined : eq(testers.isTestUser, false)));
  const rows: TesterMetrics[] = [];
  for (const tester of all) rows.push(await testerMetrics(db, tester, now));
  rows.sort((a, b) => (a.start ?? "9999").localeCompare(b.start ?? "9999") || (a.tester.name ?? "").localeCompare(b.tester.name ?? ""));
  return { rows, rollup: rollup(rows) };
}
