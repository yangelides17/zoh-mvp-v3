/**
 * #261: data loading for the console Schedule tab.
 */

import { and, asc, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryV2Changes, ruleDefaults, rules, scheduleEntries, scheduleEvents, scheduleNeeds, plannerBriefs } from "../db/schema.js";
import { addDays, serviceDate } from "../time.js";
import type { ScheduleTabData } from "./views/schedule.js";
import type { Tester } from "../db/schema.js";

export async function loadScheduleTab(db: Db, tester: Tester, now: Date): Promise<ScheduleTabData> {
  const date = serviceDate(now, tester);

  // Entries: past 7 days + next 7 days
  const from = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
  const to = new Date(now.getTime() + 7 * 24 * 60 * 60_000);
  const entries = await db
    .select()
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, tester.id), gte(scheduleEntries.dueAt, from)))
    .orderBy(asc(scheduleEntries.dueAt));

  // Load events for each entry
  const entriesWithEvents = await Promise.all(
    entries.map(async (e) => ({
      ...e,
      events: await db.select().from(scheduleEvents).where(eq(scheduleEvents.entryId, e.id)).orderBy(asc(scheduleEvents.at)),
    })),
  );

  // Brief
  const briefs = await db
    .select()
    .from(plannerBriefs)
    .where(eq(plannerBriefs.testerId, tester.id))
    .orderBy(desc(plannerBriefs.at))
    .limit(5);

  // Rules
  const testerRules = await db.select().from(rules).where(eq(rules.testerId, tester.id));
  const defaults = await db.select().from(ruleDefaults);

  // Needs for the past 3 days + next 7 days
  const needsFrom = addDays(date, -3);
  const needsTo = addDays(date, 7);
  const needs = await db
    .select()
    .from(scheduleNeeds)
    .where(and(eq(scheduleNeeds.testerId, tester.id), gte(scheduleNeeds.date, needsFrom)));

  // Last night's changelog
  const yesterday = addDays(date, -1);
  const changelog = await db
    .select()
    .from(memoryV2Changes)
    .where(and(eq(memoryV2Changes.testerId, tester.id), eq(memoryV2Changes.night, yesterday)))
    .orderBy(asc(memoryV2Changes.createdAt));

  return {
    entries: entriesWithEvents,
    brief: briefs[0],
    pastBriefs: briefs,
    rules: testerRules,
    defaults,
    needs,
    changelog,
    costUsd: briefs[0]?.costUsd ?? undefined,
    timeZone: tester.timeZone,
  };
}
