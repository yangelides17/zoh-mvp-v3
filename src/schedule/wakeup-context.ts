/**
 * #261 PR 2: build the wake-up's context from the entry, brief, texts, schedule.
 * Forgotten messages are excluded from texts and read_texts.
 */

import { and, asc, desc, eq, gte, lte, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  messages,
  scheduleEntries,
  scheduleEvents,
  schedulePointers,
  type ScheduleEntry,
  type Tester,
} from "../db/schema.js";
import { currentBrief } from "./brief.js";
import { forgottenMessageIds, readTexts, formatText } from "./portrait.js";
import { pendingEntries, entryPointers } from "./store.js";
import { localClock, serviceDate, weekdayOf } from "../time.js";
import { localDate } from "../coach/state.js";
import { memoryBlock, usesMemory } from "../memory/context.js";
import { WAKEUP_RULES } from "../coach/prompt.js";

const HOURS_72 = 72 * 60 * 60_000;
const HOURS_48 = 48 * 60 * 60_000;
const HOURS_36 = 36 * 60 * 60_000;

/** Format a date for the wake-up's context. */
function localStamp(at: Date, tz: string): string {
  const d = localDate(at, tz);
  const dow = weekdayOf(d).slice(0, 3);
  return `${dow} ${d} ${localClock(at, tz)}`;
}

export interface WakeUpContext {
  /** The entry being woken, with pointers resolved. */
  entry: ScheduleEntry;
  pointers: { kind: string; ref: string }[];
  /** The situation brief (omitted if >36h old). */
  brief?: string;
  briefAge?: string;
  /** Last 72 hours of texts, forgotten excluded. */
  recentTexts: string;
  /** Next 48 hours of pending entries. */
  upcomingSchedule: string;
  /** V2 coach memory context (memory map, coaching, goals, plans, tracker). */
  memoryContext?: string;
  /** Events since reviewed_at ("new since planned"). */
  newSincePlanned: string;
  /** Other entries in the wake-together group. */
  groupEntries: ScheduleEntry[];
}

export async function buildWakeUpContext(
  db: Db,
  tester: Tester,
  entries: ScheduleEntry[],
  now: Date,
): Promise<WakeUpContext> {
  const entry = entries[0]!;
  const tz = tester.timeZone;

  // 1. Pointers resolved fresh.
  const pointers = await entryPointers(db, entry.id);

  // 2. Brief (omitted if >36h old).
  const brief = await currentBrief(db, tester.id);
  const briefAge = brief ? now.getTime() - brief.at.getTime() : Infinity;
  const briefText = brief && briefAge <= HOURS_36 ? brief.brief : undefined;
  const briefAgeStr = brief ? `${Math.round(briefAge / (60 * 60_000))}h old` : "none";

  // 3. Last 72 hours of texts (forgotten excluded).
  const textsFrom = new Date(now.getTime() - HOURS_72);
  const forgotten = await forgottenMessageIds(db, tester.id);
  const texts = await readTexts(db, tester, textsFrom, now, now, forgotten);
  const recentTexts = texts.length > 0
    ? texts.map((t) => formatText(t, tester)).join("\n")
    : "(no texts in the last 72 hours)";

  // 4. Next 48 hours of pending entries.
  const upcoming = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.status, "pending"),
        gte(scheduleEntries.dueAt, now),
        lte(scheduleEntries.dueAt, new Date(now.getTime() + HOURS_48)),
      ),
    )
    .orderBy(scheduleEntries.dueAt);
  const upcomingSchedule = upcoming.length > 0
    ? upcoming.map((e) => `${localStamp(e.dueAt, tz)} — ${e.purpose} (why: ${e.why}${e.wrongIf ? `; wrong if: ${e.wrongIf}` : ""})`).join("\n")
    : "(nothing scheduled in the next 48 hours)";

  // 5. V2 coach memory context.
  const memoryContext = usesMemory(tester) ? await memoryBlock(db, tester) : undefined;

  // 6. New since reviewed_at.
  const reviewedAt = entry.reviewedAt ?? entry.createdAt;
  const newEvents = await db
    .select()
    .from(scheduleEvents)
    .where(and(eq(scheduleEvents.entryId, entry.id), gte(scheduleEvents.at, reviewedAt)))
    .orderBy(asc(scheduleEvents.at));
  const newSincePlanned = newEvents.length > 0
    ? newEvents.map((e) => `${localStamp(e.at, tz)}: ${e.kind} — ${e.note ?? ""}`).join("\n")
    : "(nothing new since planned)";

  return {
    entry,
    pointers: pointers.map((p) => ({ kind: p.kind, ref: p.ref })),
    brief: briefText,
    briefAge: briefAgeStr,
    recentTexts,
    upcomingSchedule,
    memoryContext,
    newSincePlanned,
    groupEntries: entries,
  };
}

/** Format the wake-up's system context as a string for the model. */
export function formatWakeUpContext(ctx: WakeUpContext, tester: Tester, now: Date): string {
  const tz = tester.timeZone;
  const sections: string[] = [];

  sections.push(`# Wake-up context — ${localStamp(now, tz)}`);
  sections.push(`\n## Instructions\n${WAKEUP_RULES}`);
  sections.push(`\n## This entry\nPurpose: ${ctx.entry.purpose}\nWhy: ${ctx.entry.why}${ctx.entry.wrongIf ? `\nWrong if: ${ctx.entry.wrongIf}` : ""}\nDue: ${localStamp(ctx.entry.dueAt, tz)}\nPointers: ${ctx.pointers.length > 0 ? ctx.pointers.map((p) => `${p.kind}:${p.ref}`).join(", ") : "none"}`);

  if (ctx.groupEntries.length > 1) {
    sections.push(`\n## Other entries waking together\n${ctx.groupEntries.slice(1).map((e) => `- ${localStamp(e.dueAt, tz)}: ${e.purpose}`).join("\n")}`);
  }

  if (ctx.brief) {
    sections.push(`\n## Situation brief (${ctx.briefAge})\n${ctx.brief}`);
  } else {
    sections.push(`\n## Situation brief\n(${ctx.briefAge}; too old, omitted)`);
  }

  sections.push(`\n## New since this was planned\n${ctx.newSincePlanned}`);
  sections.push(`\n## Last 72 hours of texts\n${ctx.recentTexts}`);
  sections.push(`\n## Next 48 hours\n${ctx.upcomingSchedule}`);

  if (ctx.memoryContext) {
    sections.push(`\n## Memory\n${ctx.memoryContext}`);
  }

  return sections.join("\n");
}
