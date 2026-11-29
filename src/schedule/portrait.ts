/**
 * #261: build the planner's cached portrait from the database.
 * Every query takes `now` and only returns data that existed by then,
 * so the planner never sees the future when the lab advances the clock.
 */

import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryV2Changes,
  memoryV2Daily,
  memoryV2Entries,
  memoryV2Pages,
  messages,
  plans,
  scheduleEntries,
  rules,
  stepDays,
  testerGoals,
  type Tester,
} from "../db/schema.js";
import { addDays, serviceDate } from "../time.js";
import { summarizeDays } from "../tracker/streak.js";
import { loadRecentDays } from "../coach/state.js";

/** Build the planner's portrait text. All data is filtered to `now`. */
export async function buildPortrait(db: Db, tester: Tester, now: Date): Promise<string> {
  const date = serviceDate(now, tester);
  const sections: string[] = [];

  // Memory map: every page's About
  const memPages = await db
    .select()
    .from(memoryV2Pages)
    .where(and(eq(memoryV2Pages.testerId, tester.id), lte(memoryV2Pages.createdAt, now)))
    .orderBy(asc(memoryV2Pages.tier), asc(memoryV2Pages.createdAt));
  if (memPages.length > 0) {
    const lines = memPages.map((p) => {
      const indent = "  ".repeat(p.tier);
      const about = p.about ? `: ${p.about}` : "";
      return `${indent}${p.title} (${p.kind})${about}`;
    });
    sections.push(`MEMORY MAP\n${lines.join("\n")}`);
  }

  // Coaching page entries
  const coaching = memPages.find((p) => p.kind === "coaching");
  if (coaching) {
    const entries = await db
      .select()
      .from(memoryV2Entries)
      .where(and(eq(memoryV2Entries.pageId, coaching.id), lte(memoryV2Entries.createdAt, now)))
      .orderBy(asc(memoryV2Entries.createdAt));
    if (entries.length > 0) {
      sections.push(`COACHING\n${entries.map((e) => `- ${e.text}`).join("\n")}`);
    }
  }

  // Goals, plans, tracker summary
  const goals = await db.select().from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  if (goals.length > 0) {
    const goalLines: string[] = [];
    for (const g of goals) {
      const [plan] = await db
        .select()
        .from(plans)
        .where(and(eq(plans.testerId, tester.id), eq(plans.goalSlug, g.goalSlug), eq(plans.status, "locked"), lte(plans.createdAt, now)))
        .orderBy(desc(plans.version))
        .limit(1);
      const recent = await loadRecentDays(db, tester, date);
      const summary = summarizeDays(recent, []);
      goalLines.push(`${g.goalSlug} (${g.role}): streak ${summary.streak}, ${summary.missesInARow} misses in a row${plan ? `, step "${plan.step}" at ${plan.stepTime}, ${plan.days.join("/")}` : ""}`);
    }
    sections.push(`GOALS AND TRACKER\n${goalLines.join("\n")}`);
  }

  // Rules
  const testerRules = await db.select().from(rules).where(and(eq(rules.testerId, tester.id), eq(rules.active, true)));
  if (testerRules.length > 0) {
    const ruleLines = testerRules.map((r) => `- ${r.title} (${r.required ? "required" : "optional"}, ${typeof r.days === "string" ? r.days : (r.days as string[]).join("/")}): ${r.guidance.slice(0, 100)}`);
    sections.push(`RULES\n${ruleLines.join("\n")}`);
  }

  // Open items for the next 2 weeks
  const twoWeeks = addDays(date, 14);
  const openItems = await db
    .select()
    .from(memoryV2Entries)
    .where(
      and(
        eq(memoryV2Entries.testerId, tester.id),
        eq(memoryV2Entries.status, "open"),
        lte(memoryV2Entries.createdAt, now),
      ),
    )
    .orderBy(asc(memoryV2Entries.when));
  const relevantItems = openItems.filter((e) => !e.when || e.when <= twoWeeks);
  if (relevantItems.length > 0) {
    sections.push(`OPEN ITEMS (next 2 weeks)\n${relevantItems.map((e) => `- [${e.type}] ${e.text}${e.when ? ` (${e.when})` : ""}`).join("\n")}`);
  }

  // Last 7 daily summaries
  const dailies = await db
    .select()
    .from(memoryV2Daily)
    .where(and(eq(memoryV2Daily.testerId, tester.id), lte(memoryV2Daily.createdAt, now)))
    .orderBy(desc(memoryV2Daily.date))
    .limit(7);
  if (dailies.length > 0) {
    sections.push(`LAST ${dailies.length} DAILY SUMMARIES\n${dailies.reverse().map((d) => `${d.date}: ${d.summary}`).join("\n")}`);
  }

  // Last 72 hours of texts word for word
  const textsSince = new Date(now.getTime() - 72 * 60 * 60_000);
  const recentTexts = await db
    .select({ direction: messages.direction, content: messages.content, sentAt: messages.sentAt, createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, textsSince),
        lte(messages.createdAt, now),
      ),
    )
    .orderBy(asc(messages.createdAt));
  if (recentTexts.length > 0) {
    const textLines = recentTexts.map((t) => {
      const who = t.direction === "inbound" ? tester.name ?? "them" : "ZOH";
      return `[${who}] ${t.content ?? "(media)"}`;
    });
    sections.push(`LAST 72 HOURS OF TEXTS\n${textLines.join("\n")}`);
  }

  // Schedule for the next 7 days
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
    const entryLines = upcoming.map((e) => `- ${e.dueAt.toISOString()} [${e.status}] ${e.purpose} (why: ${e.why}${e.wrongIf ? `; wrong_if: ${e.wrongIf}` : ""})`);
    sections.push(`SCHEDULE (next 7 days)\n${entryLines.join("\n")}`);
  }

  // Last 14 days of entries with outcomes
  const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60_000);
  const pastEntries = await db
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
  if (pastEntries.length > 0) {
    const pastLines = pastEntries.map((e) => `- ${e.dueAt.toISOString()} [${e.status}] ${e.purpose}${e.outcome ? ` → ${e.outcome}` : ""}`);
    sections.push(`PAST ENTRIES (14 days)\n${pastLines.join("\n")}`);
  }

  // Last night's changelog
  const yesterday = addDays(date, -1);
  const changelog = await db
    .select()
    .from(memoryV2Changes)
    .where(and(eq(memoryV2Changes.testerId, tester.id), eq(memoryV2Changes.night, yesterday), lte(memoryV2Changes.createdAt, now)))
    .orderBy(asc(memoryV2Changes.createdAt));
  if (changelog.length > 0) {
    sections.push(`LAST NIGHT'S CHANGELOG\n${changelog.map((c) => `- ${c.kind}: ${c.summary}`).join("\n")}`);
  }

  return sections.join("\n\n");
}

/** Planner discovery tool: read texts between two timestamps (filtered by now). */
export async function readTexts(db: Db, tester: Tester, from: Date, to: Date, now: Date) {
  const effectiveTo = to > now ? now : to;
  return db
    .select({ direction: messages.direction, content: messages.content, sentAt: messages.sentAt, createdAt: messages.createdAt, id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, from),
        lte(messages.createdAt, effectiveTo),
      ),
    )
    .orderBy(asc(messages.createdAt));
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
