/**
 * #261: data loading for the console Schedule tab.
 */

import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryChanges, messages, plannerRuns, ruleDefaults, rules, scheduleEntries, scheduleEvents, scheduleNeeds, plannerBriefs } from "../db/schema.js";
import { addDays, serviceDate } from "../time.js";
import { acquireLock, releaseLock } from "../schedule/planner-guard.js";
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
    .from(memoryChanges)
    .where(and(eq(memoryChanges.testerId, tester.id), eq(memoryChanges.night, yesterday)))
    .orderBy(asc(memoryChanges.createdAt));

  // #261 follow-up #3: rejected moments from the latest planner run
  const [latestRun] = await db
    .select({ rejected: plannerRuns.rejected })
    .from(plannerRuns)
    .where(and(eq(plannerRuns.testerId, tester.id), eq(plannerRuns.status, "succeeded")))
    .orderBy(desc(plannerRuns.startedAt))
    .limit(1);
  const rejected = (latestRun?.rejected as { moment: string; reason: string }[] | null) ?? [];

  // #261 follow-up #10: check if planner is currently running (try to acquire and immediately release)
  const plannerRunning = !acquireLock(tester.id);
  if (!plannerRunning) releaseLock(tester.id); // we didn't actually need it

  // #261 PR 2: load sent text and reply for sent entries.
  const sentMessageIds = entries.filter((e) => e.messageId).map((e) => e.messageId!);
  const sentTexts = new Map<string, { text: string; status: string | null; reply?: string }>();
  if (sentMessageIds.length > 0) {
    const sentMsgs = await db.select({ id: messages.id, content: messages.content, status: messages.status, sentAt: messages.sentAt, contactNumber: messages.contactNumber })
      .from(messages).where(inArray(messages.id, sentMessageIds));
    for (const msg of sentMsgs) {
      // Find the next inbound message after this one (the reply).
      const [reply] = msg.sentAt ? await db.select({ content: messages.content })
        .from(messages)
        .where(and(
          eq(messages.contactNumber, msg.contactNumber),
          eq(messages.direction, "inbound"),
          gte(messages.createdAt, msg.sentAt),
        ))
        .orderBy(asc(messages.createdAt))
        .limit(1) : [];
      sentTexts.set(msg.id, { text: msg.content ?? "", status: msg.status, reply: reply?.content ?? undefined });
    }
  }

  return {
    entries: entriesWithEvents.map((e) => ({
      ...e,
      sentText: e.messageId ? sentTexts.get(e.messageId)?.text : undefined,
      sentStatus: e.messageId ? sentTexts.get(e.messageId)?.status : undefined,
      replyText: e.messageId ? sentTexts.get(e.messageId)?.reply : undefined,
    })),
    brief: briefs[0],
    pastBriefs: briefs,
    rules: testerRules,
    defaults,
    needs,
    changelog,
    costUsd: briefs[0]?.costUsd ?? undefined,
    timeZone: tester.timeZone,
    now,
    rejected: rejected.length > 0 ? rejected : undefined,
    plannerRunning,
  };
}
