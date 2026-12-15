/**
 * #261 PR 2: the forget hook for the schedule.
 * When the coach's forget tool fires:
 * - Cancel every pending entry whose pointers include the forgotten item — no model call.
 * - If everything: true, cancel all pending entries.
 * - Stop rules whose source_message_id is in memoryForgotten.
 * - Queue a planner run to rebuild the brief.
 *
 * #334: schedule hooks for memory changes.
 * - onReplace: a memory entry was replaced — move pointers, queue review.
 * - onClose: a dated entry was closed — queue review.
 * - onPlanChange: plan was changed/locked, goal switched — queue review.
 */

import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  rules,
  scheduleEntries,
  schedulePointers,
  stepDesigns,
  testers,
  type Tester,
} from "../db/schema.js";
import { cancelEntry, pointerMatches, pointerRef, stopRule } from "./store.js";

/**
 * Cancel pending entries whose pointers reference the forgotten items.
 * Returns the number of entries cancelled.
 */
export async function forgetCancelEntries(
  db: Db,
  testerId: string,
  forgottenMessageIds: string[],
  forgottenPageIds: string[],
  forgottenEntryIds: string[],
  now: Date,
): Promise<number> {
  // Find pending entries whose pointers reference any of the forgotten items.
  const pending = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending")));

  let cancelled = 0;
  for (const entry of pending) {
    const pointers = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry.id));
    // #465 F28: use pointerMatches (prefix comparison) since refs are now 8-char hex.
    const hasForgetRef = pointers.some((p) => {
      if (p.kind === "message" && forgottenMessageIds.some((id) => pointerMatches(p.ref, id))) return true;
      if (p.kind === "memory_page" && forgottenPageIds.some((id) => pointerMatches(p.ref, id))) return true;
      if (p.kind === "memory_entry" && forgottenEntryIds.some((id) => pointerMatches(p.ref, id))) return true;
      return false;
    });
    if (hasForgetRef) {
      await cancelEntry(db, entry.id, "source forgotten", "system", now);
      cancelled++;
    }
  }
  return cancelled;
}

/** Cancel all pending entries for a tester (forget everything). */
export async function forgetCancelAll(db: Db, testerId: string, now: Date): Promise<number> {
  const pending = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending")));

  for (const entry of pending) {
    await cancelEntry(db, entry.id, "forget everything", "system", now);
  }
  return pending.length;
}

/** Stop rules whose source_message_id is in the forgotten list ("everything": every rule that came from their texts). */
export async function forgetStopRules(
  db: Db,
  testerId: string,
  forgottenMessageIds: string[],
  now: Date,
  everything = false,
): Promise<number> {
  if (!everything && forgottenMessageIds.length === 0) return 0;
  const affectedRules = await db
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.testerId, testerId),
        eq(rules.active, true),
        everything ? isNotNull(rules.sourceMessageId) : inArray(rules.sourceMessageId, forgottenMessageIds),
      ),
    );
  for (const rule of affectedRules) {
    await stopRule(db, rule.id, "source message forgotten", "system", now);
  }
  return affectedRules.length;
}

/**
 * Run all forget-hook actions: cancel pointed entries, stop rules, return a summary.
 * The caller queues the planner run (the coach's forget tool, through its `replan`).
 */
export async function runForgetHook(
  db: Db,
  testerId: string,
  opts: {
    everything?: boolean;
    forgottenMessageIds: string[];
    forgottenPageIds?: string[];
    forgottenEntryIds?: string[];
    now: Date;
  },
): Promise<{ entriesCancelled: number; rulesStopped: number }> {
  const { now } = opts;

  const entriesCancelled = opts.everything
    ? await forgetCancelAll(db, testerId, now)
    : await forgetCancelEntries(
        db,
        testerId,
        opts.forgottenMessageIds,
        opts.forgottenPageIds ?? [],
        opts.forgottenEntryIds ?? [],
        now,
      );

  const rulesStopped = await forgetStopRules(db, testerId, opts.forgottenMessageIds, now, opts.everything);
  // #312: the step designer's log quotes their texts; any forget clears it (short-lived context, so all of it is simplest).
  await db.delete(stepDesigns).where(eq(stepDesigns.testerId, testerId));

  return { entriesCancelled, rulesStopped };
}

// ---- #334: schedule hooks for memory changes ----

/** Queue a planner review: set review_queued_at if not already set (the 2-min window counts from the first change). */
async function queueReview(db: Db, testerId: string, now: Date): Promise<void> {
  await db
    .update(testers)
    .set({ reviewQueuedAt: now })
    .where(and(eq(testers.id, testerId), isNull(testers.reviewQueuedAt)));
}

/**
 * A memory entry was replaced (the world changed). Move schedule pointers from oldEntryId to
 * newEntryId and queue a planner review so the brief catches up.
 */
export async function onReplace(db: Db, testerId: string, oldEntryId: string, newEntryId: string, now: Date): Promise<void> {
  // Find pending entries whose pointers reference the old entry.
  const pending = await db
    .select({ id: scheduleEntries.id })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending")));

  for (const entry of pending) {
    const pointers = await db.select().from(schedulePointers).where(and(eq(schedulePointers.entryId, entry.id), eq(schedulePointers.kind, "memory_entry")));
    for (const p of pointers) {
      if (oldEntryId.startsWith(p.ref) || p.ref.startsWith(oldEntryId.slice(0, 8))) {
        // #465 F28: use the canonical 8-char ref.
        await db.update(schedulePointers).set({ ref: pointerRef(newEntryId) }).where(eq(schedulePointers.id, p.id));
      }
    }
  }

  await queueReview(db, testerId, now);
}

/** A dated memory entry was closed (done or dropped). Queue a planner review. */
export async function onClose(db: Db, testerId: string, _entryId: string, now: Date): Promise<void> {
  await queueReview(db, testerId, now);
}

/** The plan was changed, locked, or the goal switched. Queue a planner review for plan-pointed entries. */
export async function onPlanChange(db: Db, testerId: string, now: Date): Promise<void> {
  await queueReview(db, testerId, now);
}

/** #442: a commitment, milestone, or rhythm was created, replaced, or closed. Queue a review run of the planning pass. */
export async function onAccountabilityChange(db: Db, testerId: string, now: Date): Promise<void> {
  await queueReview(db, testerId, now);
}
