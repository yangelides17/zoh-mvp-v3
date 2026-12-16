/**
 * #445: the founders' alerts that used to come from step days, now from judgments: a streak that just reached a
 * milestone, and a second step missed in a row on a commitment. Called after a verdict is written (the coach's
 * judge_step, the planning pass's write_judgment); each raises once, by its key.
 */

import { and, desc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { MILESTONES } from "../coach/next-steps.js";
import { raiseAlert } from "../console/alerts.js";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability, memoryPages } from "../db/schema.js";
import { computeStreak } from "./views.js";

export async function alertOnJudgment(db: Db, testerId: string, stepId: string, timeZone: string, at: Date): Promise<void> {
  const [step] = await db
    .select({ date: memoryEntries.when, pageId: memoryEntries.pageId, commitmentId: memoryEntryAccountability.commitmentId })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .where(eq(memoryEntries.id, stepId));
  if (!step?.date || !step.commitmentId) return;

  // The commitment's judged steps, newest step first (the step's own detail row names its commitment).
  const judged = alias(memoryEntries, "judged_step");
  const stepDetail = alias(memoryEntryAccountability, "judged_step_detail");
  const recent = await db
    .select({ stepId: judged.id, date: judged.when, verdict: memoryEntryAccountability.verdict })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
    .innerJoin(judged, eq(judged.id, memoryEntryAccountability.judgmentStepId))
    .innerJoin(stepDetail, eq(stepDetail.entryId, judged.id))
    .where(and(eq(memoryEntries.testerId, testerId), eq(memoryEntries.type, "judgment"), eq(memoryEntries.status, "current"), eq(stepDetail.commitmentId, step.commitmentId)))
    .orderBy(desc(judged.when), desc(memoryEntries.createdAt))
    .limit(3);
  // Only a verdict on their newest judged step says where they stand now (a late change to an old one doesn't).
  if (recent[0]?.stepId !== stepId) return;

  if (recent[0].verdict === "missed") {
    if (recent[1]?.verdict === "missed" && recent[2]?.verdict !== "missed") {
      const [commitment] = await db.select({ text: memoryEntries.text }).from(memoryEntries).where(eq(memoryEntries.id, step.commitmentId));
      await raiseAlert(db, { testerId, topic: "second_miss", key: `second_miss:${step.commitmentId}:${step.date}`, body: `Second missed step in a row (${step.date}) on "${commitment?.text ?? "their commitment"}"`, at });
    }
    return;
  }
  // #465 N24 (DEC-38): streak is per commitment, not per goal.
  const streak = await computeStreak(db, step.pageId, step.date, timeZone, step.commitmentId);
  if (!streak || !(MILESTONES as readonly number[]).includes(streak.length)) return;
  const [page] = await db.select({ title: memoryPages.title }).from(memoryPages).where(eq(memoryPages.id, step.pageId));
  await raiseAlert(db, { testerId, topic: "milestone", key: `milestone:${step.pageId}:${streak.length}:${step.date}`, body: `${streak.length} in a row on ${page?.title ?? "their goal"}`, at });
}
