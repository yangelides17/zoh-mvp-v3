import { and, asc, count, desc, eq, gt, gte, inArray, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, stepDays, stepDesigns, type StepDesign, type Tester } from "../db/schema.js";

/**
 * #312: the step designer's log, read and written outside the designer itself: the step tools note what ZOH saved
 * from a design, and the guard checks a design exists for a day. Kept apart from `designer.ts` so the step tools
 * don't pull in the designer's prompt and model code.
 */

/** Designs a tester can have in a day; past it ZOH offers the plan's usual step (spec: a guard against a loop's bill). */
export const DESIGNS_PER_DAY = 6;
/** #370: questions the designer can ask them in a day, apart from the designs; past it, it designs on its best guesses. */
export const DESIGN_QUESTIONS_PER_DAY = 3;
/**
 * #393: how long a designed step and its why can be. The designer's return and the step save both read these: when
 * the save took less than the designer could write, overnight designs were dropped.
 */
export const DESIGN_STEP_CHARS = 1000;
export const DESIGN_WHY_CHARS = 600;
/** How far back a design shows the designer what it offered before and what became of it. */
export const DESIGNS_SHOWN_DAYS = 14;
const DESIGNS_SHOWN = 10;
/** Their next text after a design, cut here in the history. */
const NEXT_TEXT_CHARS = 160;

/** #312: the designs asked for while answering these texts, by the text, oldest first (for the console). */
export async function designsFor(db: Db, messageIds: string[]): Promise<Map<string, StepDesign[]>> {
  const byText = new Map<string, StepDesign[]>();
  if (!messageIds.length) return byText;
  const rows = await db.select().from(stepDesigns).where(inArray(stepDesigns.messageId, messageIds)).orderBy(asc(stepDesigns.at));
  for (const d of rows) byText.set(d.messageId!, [...(byText.get(d.messageId!) ?? []), d]);
  return byText;
}

/** Designs they've had today (their local day), any status but a question (#370: asking never uses up the day's designs), for the daily cap. */
export async function designsToday(db: Db, testerId: string, day: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(stepDesigns).where(and(eq(stepDesigns.testerId, testerId), eq(stepDesigns.day, day), ne(stepDesigns.status, "asked")));
  return row?.n ?? 0;
}

/** #370: the questions the designer has asked them today (their local day). */
export async function questionsToday(db: Db, testerId: string, day: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(stepDesigns).where(and(eq(stepDesigns.testerId, testerId), eq(stepDesigns.day, day), eq(stepDesigns.status, "asked")));
  return row?.n ?? 0;
}

/** Whether the designer was asked for this day's step at all (a failed or capped try counts: then ZOH's fallback goes; #370: a question it asked doesn't). */
export async function hasDesignFor(db: Db, testerId: string, targetDate: string): Promise<boolean> {
  const [row] = await db.select({ id: stepDesigns.id }).from(stepDesigns).where(and(eq(stepDesigns.testerId, testerId), eq(stepDesigns.targetDate, targetDate), ne(stepDesigns.status, "asked"))).limit(1);
  return !!row;
}

/** PR B: whether the designer was asked for their plan today (their local day; a failed or capped try counts; #370: a question it asked doesn't). */
export async function hasPlanDesignOn(db: Db, testerId: string, day: string): Promise<boolean> {
  const [row] = await db
    .select({ id: stepDesigns.id })
    .from(stepDesigns)
    .where(and(eq(stepDesigns.testerId, testerId), eq(stepDesigns.purpose, "plan"), eq(stepDesigns.day, day), ne(stepDesigns.status, "asked")))
    .limit(1);
  return !!row;
}

/** What ZOH saved for a day from its newest design, so later designs can tell what became of it. */
export async function noteSaved(db: Db, testerId: string, targetDate: string, step: string): Promise<void> {
  const [latest] = await db
    .select({ id: stepDesigns.id })
    .from(stepDesigns)
    .where(and(eq(stepDesigns.testerId, testerId), eq(stepDesigns.targetDate, targetDate), inArray(stepDesigns.status, ["ok", "cut_off"])))
    .orderBy(desc(stepDesigns.at))
    .limit(1);
  if (latest) await db.update(stepDesigns).set({ savedAs: step }).where(eq(stepDesigns.id, latest.id));
}

/**
 * The designs of the last two weeks and what became of each, newest first, worked out now rather than kept up to
 * date: the step ZOH saved from it against the step that day holds, whether they said yes, and their next text.
 */
export async function designHistory(db: Db, tester: Tester, now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - DESIGNS_SHOWN_DAYS * 24 * 60 * 60_000);
  const rows = await db
    .select()
    .from(stepDesigns)
    .where(and(eq(stepDesigns.testerId, tester.id), gte(stepDesigns.at, since), inArray(stepDesigns.status, ["ok", "cut_off"])))
    .orderBy(desc(stepDesigns.at))
    .limit(DESIGNS_SHOWN);
  const lines: string[] = [];
  for (const d of rows) {
    if (!d.result) continue;
    const [day] = await db.select().from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, d.targetDate))).limit(1);
    const [next] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gt(messages.createdAt, d.at)))
      .orderBy(asc(messages.createdAt))
      .limit(1);
    const said = next?.content ? `; their next text: "${clip(next.content)}"` : "";
    lines.push(`- ${d.targetDate} (${d.purpose}${d.said ? `, they'd said "${clip(d.said)}"` : ""}): "${d.result.step}" → ${outcome(d, day)}${said}`);
  }
  return lines;
}

function outcome(d: StepDesign, day: { step: string | null; agreedAt: Date | null; status: string | null } | undefined): string {
  if (!d.savedAs) return "not used";
  if (day?.step !== d.savedAs) return day?.step ? `changed to "${day.step}"` : "not kept";
  const how = day.status ? `, ${day.status.replace("_", " ")}` : "";
  return `${day.agreedAt ? "they said yes" : "offered, no yes"}${how}`;
}

const clip = (text: string) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > NEXT_TEXT_CHARS ? `${t.slice(0, NEXT_TEXT_CHARS)}…` : t;
};
