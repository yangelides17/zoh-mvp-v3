/**
 * #261 PR 2: the forget hook for the schedule.
 * When the coach's forget tool fires:
 * - Cancel every pending entry whose pointers include the forgotten item — no model call.
 * - If everything: true, cancel all pending entries.
 * - Stop rules whose source_message_id is in memoryForgotten.
 * - Queue a planner run to rebuild the brief.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  rules,
  scheduleEntries,
  schedulePointers,
  type Tester,
} from "../db/schema.js";
import { cancelEntry, stopRule } from "./store.js";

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
    const hasForgetRef = pointers.some((p) => {
      if (p.kind === "message" && forgottenMessageIds.includes(p.ref)) return true;
      if (p.kind === "memory_page" && forgottenPageIds.some((id) => p.ref.startsWith(id.slice(0, 8)))) return true;
      if (p.kind === "memory_entry" && forgottenEntryIds.some((id) => p.ref.startsWith(id.slice(0, 8)))) return true;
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

/** Stop rules whose source_message_id is in the forgotten list. */
export async function forgetStopRules(
  db: Db,
  testerId: string,
  forgottenMessageIds: string[],
  now: Date,
): Promise<number> {
  if (forgottenMessageIds.length === 0) return 0;
  const affectedRules = await db
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.testerId, testerId),
        eq(rules.active, true),
        inArray(rules.sourceMessageId, forgottenMessageIds),
      ),
    );
  for (const rule of affectedRules) {
    await stopRule(db, rule.id, "source message forgotten", "system", now);
  }
  return affectedRules.length;
}

/**
 * Run all forget-hook actions: cancel pointed entries, stop rules, return a summary.
 * The caller is responsible for queueing the planner run.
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

  const rulesStopped = await forgetStopRules(db, testerId, opts.forgottenMessageIds, now);

  return { entriesCancelled, rulesStopped };
}
