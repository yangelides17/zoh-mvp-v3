import { and, asc, eq, gte, like, lt, lte, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability, scheduleEntries, type Takeaway, type TakeawayEvidence, type Tester } from "../db/schema.js";
import { judgedSteps, type JudgedStep } from "../memory/views.js";
import { TAKEAWAY_HEAD } from "./today.js";
import { addDays, weekdayOf, zonedTime } from "../time.js";
import { LOOKBACK_KIND, LOOKBACK_MIN_STEP_DAYS, momentFor, ruleMoment } from "../schedule/moments.js";
import { activeRules, cancelEntry, meetNeed, pendingEntries, wentOrMayHave } from "../schedule/store.js";

/**
 * The Sunday look-back (#78): what counts as progress this week, shared by the coach's state, the
 * console's progress tab and the founders' weekly summary, so all three agree on "understood".
 */

/** One lesson and every time they showed it, oldest first. */
export interface Learning {
  text: string;
  evidence: { kind: TakeawayEvidence; day: string }[];
}

export interface Learnings {
  /** Applied in a step (in the window, when one is given): what counts as understood (#314: recall is gone). */
  understood: Learning[];
  /** Only ever put in their own words: starting to click, not understood yet. */
  explained: Learning[];
}

const SHOWN: readonly TakeawayEvidence[] = ["applied"];

/** The same lesson saved again (applied after explained) groups with the first, whatever the case or punctuation. */
const key = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Groups takeaway rows into lessons. Understood: applied, on or after `since` when given
 * (explained once isn't enough). Explained: put in their own words, never applied. A lesson shown only before `since`
 * is in neither: it was earlier progress.
 */
export function learnings(rows: Pick<Takeaway, "text" | "day" | "evidence">[], since?: string): Learnings {
  const byKey = new Map<string, Learning>();
  const ordered = [...rows].sort((a, b) => a.day.localeCompare(b.day));
  for (const row of ordered) {
    const k = key(row.text);
    const learning = byKey.get(k) ?? { text: row.text, evidence: [] };
    learning.evidence.push({ kind: row.evidence, day: row.day });
    byKey.set(k, learning);
  }
  const all = [...byKey.values()];
  return {
    understood: all.filter((l) => l.evidence.some((e) => SHOWN.includes(e.kind) && (!since || e.day >= since))),
    // An old "recalled" alone (#314: recall is gone) is neither: it was never put in their words here.
    explained: all.filter((l) => l.evidence.every((e) => !SHOWN.includes(e.kind)) && l.evidence.some((e) => e.kind === "explained")),
  };
}

/** "applied Fri 2026-10-30, recalled Sat 2026-10-31": how they showed a lesson. */
export function evidenceText(l: Learning): string {
  const day = (d: string) => `${weekdayOf(d)[0]!.toUpperCase()}${weekdayOf(d).slice(1)} ${d}`;
  return l.evidence.map((e) => `${e.kind} ${day(e.day)}`).join(", ");
}

/** The Monday that starts the week holding `date`. */
export function weekStart(date: string): string {
  const back = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 }[weekdayOf(date)];
  return addDays(date, -back);
}

export interface WeekLog {
  date: string;
  text: string;
  amount?: string;
}

export interface WeekLookback {
  /** Monday to the Sunday it's for. */
  from: string;
  to: string;
  /** #445: this week's judged steps, oldest first (the planning pass's verdicts, and the coach's on proof). */
  judged: JudgedStep[];
  /** What they logged this week, oldest first. */
  logs: WeekLog[];
  /** The lessons saved this week (save_takeaway's notes), oldest first. */
  takeaways: string[];
  /** The recap already happened today (in conversation, or the 6 pm text is being or was written). */
  recapped: boolean;
  /** Recorded in the reply being written now: that text still has to give it. */
  recappedNow: boolean;
}

/** Their judged steps through `date`: the look-back needs a few behind them first. */
export async function judgedStepCount(db: Db, tester: Pick<Tester, "id">, date: string): Promise<number> {
  return (await judgedSteps(db, tester.id, addDays(date, -365), date)).length;
}

/**
 * The week the Sunday look-back reads, on a Sunday with enough judged steps behind them; undefined on any other day.
 * #445: from the week's judgments and logs, and the takeaways saved in it.
 */
export async function loadWeek(db: Db, tester: Pick<Tester, "id" | "timeZone">, today: string, now: Date): Promise<WeekLookback | undefined> {
  if (weekdayOf(today) !== "sun") return undefined;
  if ((await judgedStepCount(db, tester, today)) < LOOKBACK_MIN_STEP_DAYS) return undefined;
  const from = weekStart(today);
  const judged = await judgedSteps(db, tester.id, from, today);
  const logRows = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "log"), gte(memoryEntries.createdAt, zonedTime(addDays(from, -1), "00:00", tester.timeZone))))
    .orderBy(asc(memoryEntries.createdAt));
  const logs = logRows
    .map(({ entry, detail }): WeekLog => ({
      date: detail.logAsOf ?? entry.when ?? localDay(entry.createdAt, tester.timeZone),
      text: entry.text,
      ...(detail.amountLabel ? { amount: [detail.amountValue, detail.amountLabel].filter(Boolean).join(" ") } : {}),
    }))
    .filter((l) => l.date >= from && l.date <= today);
  const notes = await db
    .select({ text: memoryEntries.text })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "note"), eq(memoryEntries.status, "current"), like(memoryEntries.text, `${TAKEAWAY_HEAD}%`), gte(memoryEntries.when, from), lte(memoryEntries.when, today)))
    .orderBy(asc(memoryEntries.createdAt));
  const given = await recapGiven(db, tester, today);
  // A reply's tool calls all run at its `now`: a recap recorded at exactly this instant is this reply's.
  return { from, to: today, judged, logs, takeaways: notes.map((n) => n.text), recapped: Boolean(given), recappedNow: given?.getTime() === now.getTime() };
}

const localDay = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/** The outcome on the record a reply leaves when it gives the week's recap: the 6 pm text's slot, taken. */
export const RECAP_IN_CONVERSATION = "the week's recap was given in conversation";

/**
 * When the week's recap was given on their local `date`, if it was: a look-back text that went out or may have (#494:
 * an entry for the week look-back rule), or a reply that recorded it with record_week_recap.
 */
export async function recapGiven(db: Db, tester: Pick<Tester, "id" | "timeZone">, date: string): Promise<Date | undefined> {
  const rows = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        or(eq(scheduleEntries.status, "skipped"), wentOrMayHave(db)),
        gte(scheduleEntries.updatedAt, zonedTime(date, "00:00", tester.timeZone)),
        lt(scheduleEntries.updatedAt, zonedTime(addDays(date, 1), "00:00", tester.timeZone)),
      ),
    );
  for (const row of rows) {
    if (row.status === "skipped" && row.createdBy === "coach" && row.outcome === RECAP_IN_CONVERSATION) return row.dueAt;
    if (row.status !== "skipped" && (await momentFor(db, row)) === LOOKBACK_KIND) return row.updatedAt;
  }
  return undefined;
}

/**
 * A reply gave the week's recap: today's look-back text is cancelled, and a skipped entry records it (meeting the
 * rule's need for today), so the next state and the planner both see the slot taken.
 */
export async function recordRecapInConversation(db: Db, tester: Pick<Tester, "id">, date: string, at: Date): Promise<void> {
  let ruleId: string | null = null;
  for (const rule of await activeRules(db, tester.id)) {
    if ((await ruleMoment(db, rule)) === LOOKBACK_KIND) ruleId = rule.id;
  }
  for (const entry of await pendingEntries(db, tester.id)) {
    if ((await momentFor(db, entry)) === LOOKBACK_KIND) await cancelEntry(db, entry.id, RECAP_IN_CONVERSATION, "coach", at);
  }
  const [record] = await db
    .insert(scheduleEntries)
    .values({
      testerId: tester.id,
      dueAt: at,
      tooLateAt: at,
      purpose: "Week look-back: given in conversation",
      why: "A reply gave the week's recap (record_week_recap), so no look-back text goes out today.",
      createdBy: "coach",
      ruleId,
      status: "skipped",
      outcome: RECAP_IN_CONVERSATION,
      createdAt: at,
      updatedAt: at,
    })
    .returning({ id: scheduleEntries.id });
  if (ruleId) await meetNeed(db, ruleId, tester.id, date, record!.id);
}
