/**
 * #261: build the planner's cached portrait from the database.
 * Every query takes `now` and only returns data that existed by then,
 * so the planner never sees the future when the lab advances the clock.
 *
 * Every page shows its p: ref, every entry its e: ref, every text its m: ref,
 * every schedule entry and rule its full UUID, so the planner can set pointers
 * that resolve and cite them in the brief.
 */

import { and, asc, count, desc, eq, gte, lte, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryForgotten,
  memoryChanges,
  memoryDaily,
  memoryEntries,
  memoryPages,
  messages,
  plans,
  rules,
  scheduleEntries,
  stepDays,
  testerGoals,
  type Tester,
} from "../db/schema.js";
import { addDays, localClock, serviceDate, weekdayOf } from "../time.js";
import { summarizeDays } from "../tracker/streak.js";
import { isStepDay, nextStepDay } from "../tracker/plan.js";
import { loadRecentDays, localDate } from "../coach/state.js";
import { pageRef, entryRef } from "../memory/store.js";
import { messageRef, messageTime } from "../memory/helpers.js";
import { needsForDays, type Need } from "./needs.js";
import { notesSections } from "../memory/person.js";

/** Format a Date as "Mon 2026-12-01 09:15" in the tester's time zone. */
function localStamp(at: Date, tz: string): string {
  const d = localDate(at, tz);
  const dow = weekdayOf(d).slice(0, 3);
  const time = localClock(at, tz);
  return `${dow} ${d} ${time}`;
}

/** Message IDs the tester asked to forget — these are excluded from every text query. */
export async function forgottenMessageIds(db: Db, testerId: string): Promise<string[]> {
  const rows = await db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eq(memoryForgotten.testerId, testerId));
  return rows.map((r) => r.id);
}

/** Build the planner's portrait text. All data is filtered to `now`. */
export async function buildPortrait(db: Db, tester: Tester, now: Date): Promise<string> {
  const date = serviceDate(now, tester);
  const forgotten = await forgottenMessageIds(db, tester.id);
  const tz = tester.timeZone;
  const sections: string[] = [];

  // #311: the person card and Current priorities, written just before the planner runs each night.
  sections.push(...(await notesSections(db, tester)));

  // Memory map: every page's About with p: refs
  const memPages = await db
    .select()
    .from(memoryPages)
    .where(and(eq(memoryPages.testerId, tester.id), lte(memoryPages.createdAt, now)))
    .orderBy(asc(memoryPages.tier), asc(memoryPages.createdAt));
  if (memPages.length > 0) {
    const lines = memPages.map((p) => {
      const indent = "  ".repeat(p.tier);
      const about = p.about ? ` — ${p.about}` : "";
      return `${indent}${pageRef(p.id)} ${p.title} (${p.kind})${about}`;
    });
    sections.push(`MEMORY MAP\n${lines.join("\n")}`);
  }

  // Coaching page entries with e: refs
  const coaching = memPages.find((p) => p.kind === "coaching");
  if (coaching) {
    const entries = await db
      .select()
      .from(memoryEntries)
      .where(and(eq(memoryEntries.pageId, coaching.id), lte(memoryEntries.createdAt, now)))
      .orderBy(asc(memoryEntries.createdAt));
    if (entries.length > 0) {
      sections.push(`COACHING\n${entries.map((e) => `- ${entryRef(e.id)} ${e.text}`).join("\n")}`);
    }
  }

  // Goals, plans, tracker summary
  const goalRows = await db.select().from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  if (goalRows.length > 0) {
    const goalLines: string[] = [];
    for (const g of goalRows) {
      const [plan] = await db
        .select()
        .from(plans)
        .where(and(eq(plans.testerId, tester.id), eq(plans.goalSlug, g.goalSlug), eq(plans.status, "locked"), lte(plans.createdAt, now)))
        .orderBy(desc(plans.version))
        .limit(1);
      const recent = await loadRecentDays(db, tester, date);
      const summary = summarizeDays(recent, []);
      goalLines.push(`${g.goalSlug} (${g.role}): streak ${summary.streak}, ${summary.missesInARow} misses in a row${plan ? `, step "${plan.step}" at ${plan.stepTime}, ${plan.days.join("/")}${plan.minutes ? `, ${plan.minutes} min` : ""}` : ""}`);
      // #312: the coming step day's own step, from the step designer, or not designed yet (the plan's usual goes).
      const stepDay = plan && g.role === "focus" ? (isStepDay(plan, date) ? date : nextStepDay(plan, date)) : undefined;
      if (stepDay) {
        const [row] = await db.select({ step: stepDays.step }).from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, stepDay))).limit(1);
        goalLines.push(`  ${stepDay}'s step: ${row?.step ? `"${row.step}"` : "not designed yet (the plan's usual step)"}`);
      }
    }
    sections.push(`GOALS AND TRACKER\n${goalLines.join("\n")}`);
  }

  // #261 follow-up #12: quiet hours
  sections.push(`QUIET HOURS\n${tester.quietHoursStart}–${tester.quietHoursEnd} (${tester.timeZone})`);

  // #261 follow-up #7: silence and send state
  const lastInbound = await db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), lte(messages.createdAt, now)))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  const lastReplyAt = lastInbound[0]?.at;
  const daysSinceReply = lastReplyAt ? Math.floor((now.getTime() - lastReplyAt.getTime()) / (24 * 60 * 60_000)) : undefined;
  // Count entries sent since the last inbound text
  const unansweredEntries = lastReplyAt
    ? (await db.select({ n: count() }).from(scheduleEntries).where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "sent"), gte(scheduleEntries.createdAt, lastReplyAt), lte(scheduleEntries.createdAt, now))))[0]?.n ?? 0
    : 0;
  const pausedAt = tester.autoTextsPausedAt;
  const silenceLines: string[] = [];
  if (pausedAt) silenceLines.push(`ZOH's own texts are paused since ${localStamp(pausedAt, tz)}`);
  if (unansweredEntries > 0) silenceLines.push(`Entries sent unanswered: ${unansweredEntries}`);
  if (daysSinceReply !== undefined) silenceLines.push(`Days since their last text: ${daysSinceReply}`);
  else silenceLines.push("No inbound text on record");
  if (silenceLines.length > 0) sections.push(`SEND STATE\n${silenceLines.join("\n")}`);

  // #261 follow-up #1: setup step from the plan
  if (goalRows.length > 0) {
    for (const g of goalRows) {
      const [p] = await db
        .select()
        .from(plans)
        .where(and(eq(plans.testerId, tester.id), eq(plans.goalSlug, g.goalSlug), eq(plans.status, "locked"), lte(plans.createdAt, now)))
        .orderBy(desc(plans.version))
        .limit(1);
      if (p?.setupStep) {
        sections.push(`SETUP STEP (${g.goalSlug})\n${p.setupStep}`);
      }
    }
  }

  // Rules: full id and full guidance
  const testerRules = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));
  if (testerRules.length > 0) {
    const ruleLines = testerRules.map((r) => {
      const days = typeof r.days === "string" ? r.days : (r.days as string[]).join("/");
      const win = r.window as { from: string; to: string };
      return `- ${r.id} "${r.title}" (${r.required ? "required" : "optional"}, ${days}, window ${win.from}→${win.to})\n  ${r.guidance}`;
    });
    sections.push(`RULES\n${ruleLines.join("\n")}`);
  }

  // Open items for the next 2 weeks with e: refs
  const twoWeeks = addDays(date, 14);
  const openItems = await db
    .select()
    .from(memoryEntries)
    .where(
      and(
        eq(memoryEntries.testerId, tester.id),
        eq(memoryEntries.status, "open"),
        lte(memoryEntries.createdAt, now),
      ),
    )
    .orderBy(asc(memoryEntries.when));
  const relevantItems = openItems.filter((e) => !e.when || e.when <= twoWeeks);
  if (relevantItems.length > 0) {
    sections.push(`OPEN ITEMS (next 2 weeks)\n${relevantItems.map((e) => `- ${entryRef(e.id)} [${e.type}] ${e.text}${e.when ? ` (${e.when})` : ""}`).join("\n")}`);
  }

  // Last 7 daily summaries
  const dailies = await db
    .select()
    .from(memoryDaily)
    .where(and(eq(memoryDaily.testerId, tester.id), lte(memoryDaily.createdAt, now)))
    .orderBy(desc(memoryDaily.date))
    .limit(7);
  if (dailies.length > 0) {
    sections.push(`LAST ${dailies.length} DAILY SUMMARIES\n${dailies.reverse().map((d) => `${d.date} ${weekdayOf(d.date)}: ${d.summary}`).join("\n")}`);
  }

  // Last 72 hours of texts word for word with m: refs, local timestamps, who
  const textsSince = new Date(now.getTime() - 72 * 60 * 60_000);
  const recentTexts = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, textsSince),
        lte(messages.createdAt, now),
        forgotten.length > 0 ? notInArray(messages.id, forgotten) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt));
  if (recentTexts.length > 0) {
    const textLines = recentTexts.map((t) => {
      const who = t.direction === "inbound" ? tester.name ?? "Tester" : "ZOH";
      const at = messageTime(t);
      const stamp = localStamp(at, tz);
      const ref = messageRef(t.id);
      const media = t.mediaUrl ? `[${t.description ?? t.transcript?.slice(0, 200) ?? "media"}] ` : "";
      return `[${stamp}] ${ref} ${who}: ${media}${t.content ?? ""}`.trimEnd();
    });
    sections.push(`LAST 72 HOURS OF TEXTS\n${textLines.join("\n")}`);
  }

  // Schedule for the next 7 days with full ids
  const weekAhead = new Date(now.getTime() + 7 * 24 * 60 * 60_000);
  const upcoming = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        gte(scheduleEntries.dueAt, now),
        lte(scheduleEntries.dueAt, weekAhead),
        lte(scheduleEntries.createdAt, now),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
  if (upcoming.length > 0) {
    const entryLines = upcoming.map((e) => {
      const stamp = localStamp(e.dueAt, tz);
      // #433: one cancelled ahead of its time says why (its outcome), so it isn't planned again blind.
      return `- ${e.id} ${stamp} [${e.status}] ${e.purpose} (why: ${e.why}${e.wrongIf ? `; wrong_if: ${e.wrongIf}` : ""})${e.outcome ? ` → ${e.outcome}` : ""}`;
    });
    sections.push(`SCHEDULE (next 7 days)\n${entryLines.join("\n")}`);
  }

  // Last 14 days of entries with outcomes, full ids
  const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60_000);
  const past = await db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        gte(scheduleEntries.dueAt, twoWeeksAgo),
        lte(scheduleEntries.dueAt, now),
        lte(scheduleEntries.createdAt, now),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
  if (past.length > 0) {
    const pastLines = past.map((e) => {
      const stamp = localStamp(e.dueAt, tz);
      return `- ${e.id} ${stamp} [${e.status}] ${e.purpose}${e.outcome ? ` → ${e.outcome}` : ""}`;
    });
    sections.push(`PAST ENTRIES (14 days)\n${pastLines.join("\n")}`);
  }

  // Last night's changelog
  const yesterday = addDays(date, -1);
  const changelog = await db
    .select()
    .from(memoryChanges)
    .where(and(eq(memoryChanges.testerId, tester.id), eq(memoryChanges.night, yesterday), lte(memoryChanges.createdAt, now)))
    .orderBy(asc(memoryChanges.createdAt));
  if (changelog.length > 0) {
    sections.push(`LAST NIGHT'S CHANGELOG\n${changelog.map((c) => `- ${c.kind}: ${c.summary}`).join("\n")}`);
  }

  return sections.join("\n\n");
}

/** Planner discovery tool: read texts between two timestamps (filtered by now), excluding forgotten messages. */
export async function readTexts(db: Db, tester: Tester, from: Date, to: Date, now: Date, forgotten?: string[]) {
  const effectiveTo = to > now ? now : to;
  return db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, from),
        lte(messages.createdAt, effectiveTo),
        forgotten?.length ? notInArray(messages.id, forgotten) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt));
}

/** Format a text row for the planner (with ref, timestamp, who). */
export function formatText(t: { id: string; direction: string; content: string | null; sentAt: Date | null; createdAt: Date; mediaUrl?: string | null; description?: string | null; transcript?: string | null }, tester: Tester): string {
  const who = t.direction === "inbound" ? tester.name ?? "Tester" : "ZOH";
  const at = t.sentAt ?? t.createdAt;
  const stamp = localStamp(at, tester.timeZone);
  const ref = messageRef(t.id);
  const media = t.mediaUrl ? `[${t.description ?? t.transcript?.slice(0, 200) ?? "media"}] ` : "";
  return `[${stamp}] ${ref} ${who}: ${media}${t.content ?? ""}`.trimEnd();
}

/** Planner discovery tool: tracker history (step days with outcomes, filtered by now). */
export async function trackerHistory(db: Db, tester: Tester, days: number, now: Date) {
  const date = serviceDate(now, tester);
  const since = addDays(date, -days);
  return db
    .select()
    .from(stepDays)
    .where(
      and(
        eq(stepDays.testerId, tester.id),
        gte(stepDays.date, since),
        lte(stepDays.createdAt, now),
      ),
    )
    .orderBy(asc(stepDays.date));
}

/** Planner discovery tool: past entries (what it tried before, filtered by now). */
export async function pastEntries(db: Db, tester: Tester, days: number, now: Date) {
  const since = new Date(now.getTime() - days * 24 * 60 * 60_000);
  return db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, tester.id),
        gte(scheduleEntries.dueAt, since),
        lte(scheduleEntries.dueAt, now),
        lte(scheduleEntries.createdAt, now),
      ),
    )
    .orderBy(asc(scheduleEntries.dueAt));
}

/**
 * Compute needs for the planner and format them with full guidance, local-time windows.
 * Returns the raw needs and a formatted string for the planner's context.
 */
export function formatNeeds(needs: Need[], tz: string): string {
  if (needs.length === 0) return "";
  const lines = needs.map((n) => {
    if (n.windowEmpty) {
      return `- ${n.date} ${weekdayOf(n.date)} ${n.ruleId} "${n.ruleTitle}" (${n.required ? "REQUIRED" : "optional"}) ${n.windowEmpty}`;
    }
    const from = new Date(n.windowFrom);
    const to = new Date(n.windowTo);
    return `- ${n.date} ${weekdayOf(n.date)} ${n.ruleId} "${n.ruleTitle}" (${n.required ? "REQUIRED" : "optional"}) window ${localClock(from, tz)}–${localClock(to, tz)}`;
  });
  return `NEEDS TO MEET\n${lines.join("\n")}`;
}
