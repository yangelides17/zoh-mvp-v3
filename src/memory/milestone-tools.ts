/**
 * #420: Milestone tools — structured operations with order-key management,
 * adjacency guards, and route-version concurrency.
 *
 * Labels (C1, M1…) are computed from the current order and resolved at call time.
 * The model never sees or sets order keys; it uses labels.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  type MemoryEntry,
  type MemoryEntryAccountability,
  type MeasureType,
  type MeasureDirection,
} from "../db/schema.js";
import { addEntry, addAccountabilityDetail, updateAccountabilityDetail, type ChangelogCtx, type ScheduleHook } from "./store.js";

// ─── Types ──────────────────────────────────────────────────────────────

export interface MilestoneView {
  entry: MemoryEntry;
  detail: MemoryEntryAccountability;
  label: string; // M1, M2…
}

export interface MilestoneOrderResult {
  ok: true;
  milestones: MilestoneView[];
  newMilestone?: MilestoneView;
}

export interface MilestoneError {
  ok: false;
  error: string;
  currentOrder?: MilestoneView[];
}

type MilestoneResult = MilestoneOrderResult | MilestoneError;

export interface MeasureInput {
  type: MeasureType;
  label: string;
  amount: number;
  direction?: MeasureDirection;
}

export interface MilestoneDateInput {
  by?: string;
  from?: string;
  to?: string;
}

// ─── Order key helpers ──────────────────────────────────────────────────

/** Compute a key midway between two string-encoded numbers (or at the edges). */
export function orderKeyBetween(before: string | null, after: string | null): string {
  const low = before ? parseFloat(before) : 0;
  const high = after ? parseFloat(after) : (before ? parseFloat(before) + 2 : 2);
  return String((low + high) / 2);
}

/** Check if a key needs rebalancing (too many decimal places). */
function needsRebalance(key: string): boolean {
  const dec = key.split(".")[1];
  return !!dec && dec.length > 10;
}

/** Rebalance: assign integer keys 1, 2, 3… to milestones in order. */
async function rebalance(db: Db, commitmentId: string): Promise<void> {
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  for (let i = 0; i < milestones.length; i++) {
    const ms = milestones[i]!;
    await db
      .update(memoryEntryAccountability)
      .set({ orderKey: String(i + 1) })
      .where(eq(memoryEntryAccountability.entryId, ms.entry.id));
  }
}

// ─── Queries ────────────────────────────────────────────────────────────

/** Get milestones for a commitment, ordered by order_key. */
export async function getMilestonesForCommitment(db: Db, commitmentId: string): Promise<MilestoneView[]> {
  const rows = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntryAccountability.commitmentId, commitmentId),
        eq(memoryEntries.type, "milestone"),
      ),
    )
    .orderBy(asc(memoryEntryAccountability.orderKey));
  return rows.map((r, i) => ({ entry: r.entry, detail: r.detail, label: `M${i + 1}` }));
}

/** Get commitments for a goal page, labelled C1, C2… by creation order. */
export async function getCommitmentsForGoal(
  db: Db,
  goalPageId: string,
): Promise<{ entry: MemoryEntry; detail: MemoryEntryAccountability; label: string }[]> {
  const rows = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.pageId, goalPageId),
        eq(memoryEntries.type, "commitment"),
      ),
    )
    .orderBy(asc(memoryEntries.createdAt));
  return rows.map((r, i) => ({ entry: r.entry, detail: r.detail, label: `C${i + 1}` }));
}

/** Get the route version for a commitment. */
async function getRouteVersion(db: Db, commitmentId: string): Promise<number> {
  const [row] = await db
    .select({ routeVersion: memoryEntryAccountability.routeVersion })
    .from(memoryEntryAccountability)
    .where(eq(memoryEntryAccountability.entryId, commitmentId))
    .limit(1);
  return row?.routeVersion ?? 0;
}

/**
 * Atomically increment route_version iff it still equals seenVersion.
 * Uses UPDATE … WHERE route_version = seenVersion RETURNING so the check
 * and the increment are a single statement — no TOCTOU race.
 * Returns null on success (version bumped), or a MilestoneError with the
 * current order when the version has moved on.
 */
async function guardRouteVersion(
  db: Db,
  commitmentId: string,
  seenVersion: number,
): Promise<MilestoneError | null> {
  const [bumped] = await db
    .update(memoryEntryAccountability)
    .set({ routeVersion: sql<number>`route_version + 1` })
    .where(
      and(
        eq(memoryEntryAccountability.entryId, commitmentId),
        eq(memoryEntryAccountability.routeVersion, seenVersion),
      ),
    )
    .returning({ routeVersion: memoryEntryAccountability.routeVersion });

  if (bumped) return null;

  const current = await getRouteVersion(db, commitmentId);
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  return {
    ok: false,
    error: `Route changed since you last read it (seen version ${seenVersion}, current ${current}). Here is the current order.`,
    currentOrder: milestones,
  };
}

// ─── Milestone tools ────────────────────────────────────────────────────

/** Insert a new milestone into a commitment's ordered list. */
export async function insertMilestone(
  db: Db,
  opts: {
    commitmentId: string;
    goalPageId: string;
    testerId: string;
    afterLabel: string | null; // e.g. "M3" or null for start
    beforeLabel: string | null; // e.g. "M4" or null for end
    text: string;
    measure?: MeasureInput;
    date?: MilestoneDateInput;
    isFinal?: boolean;
    seenVersion: number;
    sourceMessageId?: string;
    changelog?: ChangelogCtx;
    scheduleHook?: ScheduleHook;
  },
): Promise<MilestoneResult> {
  const txResult: MilestoneResult = await db.transaction(async (tx) => {
    const versionErr = await guardRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);

    // Resolve labels to indices
    const afterIdx = opts.afterLabel ? milestones.findIndex((m) => m.label === opts.afterLabel) : -1;
    const beforeIdx = opts.beforeLabel ? milestones.findIndex((m) => m.label === opts.beforeLabel) : -1;

    if (opts.afterLabel && afterIdx === -1) {
      return { ok: false, error: `Label ${opts.afterLabel} not found.`, currentOrder: milestones };
    }
    if (opts.beforeLabel && beforeIdx === -1) {
      return { ok: false, error: `Label ${opts.beforeLabel} not found.`, currentOrder: milestones };
    }

    // Check adjacency
    if (opts.afterLabel && opts.beforeLabel) {
      if (beforeIdx !== afterIdx + 1) {
        return {
          ok: false,
          error: `${opts.afterLabel} and ${opts.beforeLabel} are not adjacent.`,
          currentOrder: milestones,
        };
      }
    }

    // Check final constraint
    if (opts.isFinal) {
      const existingFinal = milestones.find((m) => m.detail.isFinal);
      if (existingFinal) {
        return { ok: false, error: `A final milestone already exists: ${existingFinal.label}.`, currentOrder: milestones };
      }
      // Final must be last
      if (opts.beforeLabel) {
        return { ok: false, error: "A final milestone must be last in the order.", currentOrder: milestones };
      }
    }

    // Compute order key
    let lowKey: string | null = null;
    let highKey: string | null = null;
    if (opts.afterLabel === null && opts.beforeLabel === null) {
      // Append at end
      lowKey = milestones.length > 0 ? milestones[milestones.length - 1]!.detail.orderKey : null;
      highKey = null;
    } else if (opts.afterLabel === null) {
      // Insert before the first
      highKey = milestones[beforeIdx]!.detail.orderKey;
      lowKey = null;
    } else if (opts.beforeLabel === null) {
      // Insert after the last
      lowKey = milestones[afterIdx]!.detail.orderKey;
      highKey = null;
    } else {
      lowKey = milestones[afterIdx]!.detail.orderKey;
      highKey = milestones[beforeIdx]!.detail.orderKey;
    }
    const newKey = orderKeyBetween(lowKey, highKey);

    // Create the milestone entry
    const entry = await addEntry(tx, {
      pageId: opts.goalPageId,
      testerId: opts.testerId,
      type: "milestone",
      text: opts.text,
      when: opts.date?.by ?? opts.date?.from ?? undefined,
      sourceMessageId: opts.sourceMessageId,
    }, new Date(), opts.changelog);

    // Create the detail row
    await addAccountabilityDetail(tx, entry.id, opts.testerId, {
      commitmentId: opts.commitmentId,
      orderKey: newKey,
      measureType: opts.measure?.type ?? null,
      measureLabel: opts.measure?.label ?? null,
      measureAmount: opts.measure ? String(opts.measure.amount) : null,
      measureDirection: opts.measure?.direction ?? null,
      isFinal: opts.isFinal ?? null,
      byDate: opts.date?.by ?? null,
      fromDate: opts.date?.from ?? null,
      toDate: opts.date?.to ?? null,
    });

    // Rebalance if needed
    if (needsRebalance(newKey)) await rebalance(tx, opts.commitmentId);

    // Return fresh order
    const freshMilestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const newMs = freshMilestones.find((m) => m.entry.id === entry.id);
    return { ok: true as const, milestones: freshMilestones, newMilestone: newMs };
  });
  if (txResult.ok) {
    // #442: create pre-milestone rules when a commitment gets its first milestone
    if (txResult.milestones.length === 1) {
      const { createPreMilestoneRules } = await import("../planning/rules.js");
      await createPreMilestoneRules(db, opts.testerId, opts.commitmentId);
    }
    // #442: fire the accountability hook after transaction commits
    if (opts.scheduleHook?.onAccountabilityChange) {
      await opts.scheduleHook.onAccountabilityChange(db, opts.testerId, new Date());
    }
  }
  return txResult;
}

/** Move a milestone to a new position in the order. */
export async function moveMilestone(
  db: Db,
  opts: {
    commitmentId: string;
    milestoneLabel: string;
    afterLabel: string | null;
    beforeLabel: string | null;
    seenVersion: number;
  },
): Promise<MilestoneResult> {
  return db.transaction(async (tx) => {
    const versionErr = await guardRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const target = milestones.find((m) => m.label === opts.milestoneLabel);
    if (!target) return { ok: false, error: `Label ${opts.milestoneLabel} not found.`, currentOrder: milestones };

    // Resolve after/before
    const others = milestones.filter((m) => m.label !== opts.milestoneLabel);
    const afterIdx = opts.afterLabel ? others.findIndex((m) => m.label === opts.afterLabel) : -1;
    const beforeIdx = opts.beforeLabel ? others.findIndex((m) => m.label === opts.beforeLabel) : -1;

    if (opts.afterLabel && afterIdx === -1) return { ok: false, error: `Label ${opts.afterLabel} not found.`, currentOrder: milestones };
    if (opts.beforeLabel && beforeIdx === -1) return { ok: false, error: `Label ${opts.beforeLabel} not found.`, currentOrder: milestones };

    if (opts.afterLabel && opts.beforeLabel && beforeIdx !== afterIdx + 1) {
      return { ok: false, error: `${opts.afterLabel} and ${opts.beforeLabel} are not adjacent (after removing ${opts.milestoneLabel}).`, currentOrder: milestones };
    }

    // Final must stay last
    if (target.detail.isFinal && opts.beforeLabel) {
      return { ok: false, error: "A final milestone must be last in the order.", currentOrder: milestones };
    }

    const lowKey = opts.afterLabel ? others[afterIdx]!.detail.orderKey : null;
    const highKey = opts.beforeLabel ? others[beforeIdx]!.detail.orderKey : null;
    const newKey = orderKeyBetween(lowKey, highKey);

    await updateAccountabilityDetail(tx, target.entry.id, { orderKey: newKey });
    if (needsRebalance(newKey)) await rebalance(tx, opts.commitmentId);

    return { ok: true, milestones: await getMilestonesForCommitment(tx, opts.commitmentId) };
  });
}

/** Replace a milestone's text, measure, or dates (keeps position). */
export async function replaceMilestone(
  db: Db,
  opts: {
    commitmentId: string;
    milestoneLabel: string;
    text?: string;
    measure?: MeasureInput;
    date?: MilestoneDateInput;
    seenVersion: number;
  },
): Promise<MilestoneResult> {
  return db.transaction(async (tx) => {
    const versionErr = await guardRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const target = milestones.find((m) => m.label === opts.milestoneLabel);
    if (!target) return { ok: false, error: `Label ${opts.milestoneLabel} not found.`, currentOrder: milestones };

    // Update entry text if provided
    if (opts.text) {
      await tx
        .update(memoryEntries)
        .set({ text: opts.text, updatedAt: new Date() })
        .where(eq(memoryEntries.id, target.entry.id));
    }

    // Update detail fields
    const detailPatch: Partial<MemoryEntryAccountability> = {};
    if (opts.measure) {
      detailPatch.measureType = opts.measure.type;
      detailPatch.measureLabel = opts.measure.label;
      detailPatch.measureAmount = String(opts.measure.amount);
      detailPatch.measureDirection = opts.measure.direction ?? null;
    }
    if (opts.date) {
      detailPatch.byDate = opts.date.by ?? null;
      detailPatch.fromDate = opts.date.from ?? null;
      detailPatch.toDate = opts.date.to ?? null;
    }
    if (Object.keys(detailPatch).length > 0) {
      await updateAccountabilityDetail(tx, target.entry.id, detailPatch);
    }

    return { ok: true, milestones: await getMilestonesForCommitment(tx, opts.commitmentId) };
  });
}

/** Close a milestone by citing the log that reached it. */
export async function closeMilestone(
  db: Db,
  opts: {
    commitmentId: string;
    milestoneLabel: string;
    logEntryId: string;
    seenVersion: number;
    scheduleHook?: ScheduleHook;
  },
): Promise<MilestoneResult> {
  const txResult: MilestoneResult = await db.transaction(async (tx) => {
    const versionErr = await guardRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const target = milestones.find((m) => m.label === opts.milestoneLabel);
    if (!target) return { ok: false, error: `Label ${opts.milestoneLabel} not found.`, currentOrder: milestones };

    if (target.entry.status !== "open") {
      return { ok: false, error: `Milestone ${opts.milestoneLabel} is already ${target.entry.status}.`, currentOrder: milestones };
    }

    const now = new Date();
    const today = now.toISOString().slice(0, 10); // utc-ok: #465 milestone date PR7

    await tx
      .update(memoryEntries)
      .set({ status: "done", updatedAt: now })
      .where(eq(memoryEntries.id, target.entry.id));

    await updateAccountabilityDetail(tx, target.entry.id, {
      closedByLogId: opts.logEntryId,
      closedOn: today,
    });

    return { ok: true as const, milestones: await getMilestonesForCommitment(tx, opts.commitmentId) };
  });
  if (txResult.ok && opts.scheduleHook?.onAccountabilityChange) {
    const [detail] = await db.select({ testerId: memoryEntryAccountability.testerId }).from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, opts.commitmentId)).limit(1);
    if (detail) await opts.scheduleHook.onAccountabilityChange(db, detail.testerId, new Date());
  }
  return txResult;
}

/** Drop a milestone with a reason (kept as history). */
export async function dropMilestone(
  db: Db,
  opts: {
    commitmentId: string;
    milestoneLabel: string;
    reason: string;
    seenVersion: number;
    scheduleHook?: ScheduleHook;
  },
): Promise<MilestoneResult> {
  const txResult: MilestoneResult = await db.transaction(async (tx) => {
    const versionErr = await guardRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const target = milestones.find((m) => m.label === opts.milestoneLabel);
    if (!target) return { ok: false, error: `Label ${opts.milestoneLabel} not found.`, currentOrder: milestones };

    if (target.entry.status !== "open") {
      return { ok: false, error: `Milestone ${opts.milestoneLabel} is already ${target.entry.status}.`, currentOrder: milestones };
    }

    await tx
      .update(memoryEntries)
      .set({ status: "dropped", updatedAt: new Date() })
      .where(eq(memoryEntries.id, target.entry.id));

    await updateAccountabilityDetail(tx, target.entry.id, {
      dropReason: opts.reason,
    });

    return { ok: true as const, milestones: await getMilestonesForCommitment(tx, opts.commitmentId) };
  });
  if (txResult.ok && opts.scheduleHook?.onAccountabilityChange) {
    const [detail] = await db.select({ testerId: memoryEntryAccountability.testerId }).from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, opts.commitmentId)).limit(1);
    if (detail) await opts.scheduleHook.onAccountabilityChange(db, detail.testerId, new Date());
  }
  return txResult;
}

/** Get the current milestone (first open one in order) for a commitment. */
export async function getCurrentMilestone(db: Db, commitmentId: string): Promise<MilestoneView | null> {
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  return milestones.find((m) => m.entry.status === "open") ?? null;
}
