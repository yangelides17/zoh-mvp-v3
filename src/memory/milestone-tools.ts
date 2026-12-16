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
  newVersion?: number;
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
    .orderBy(asc(sql`cast(${memoryEntryAccountability.orderKey} as double precision)`), asc(memoryEntries.createdAt));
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
export async function getRouteVersion(db: Db, commitmentId: string): Promise<number> {
  const [row] = await db
    .select({ routeVersion: memoryEntryAccountability.routeVersion })
    .from(memoryEntryAccountability)
    .where(eq(memoryEntryAccountability.entryId, commitmentId))
    .limit(1);
  return row?.routeVersion ?? 0;
}

/**
 * Check that route_version still equals seenVersion (no concurrent change).
 * Does NOT bump the version — the caller bumps after all validation passes
 * so a refusal changes nothing.
 */
async function checkRouteVersion(
  db: Db,
  commitmentId: string,
  seenVersion: number,
): Promise<MilestoneError | null> {
  const current = await getRouteVersion(db, commitmentId);
  if (current === seenVersion) return null;

  const milestones = await getMilestonesForCommitment(db, commitmentId);
  return {
    ok: false,
    error: `Route changed since you last read it (seen version ${seenVersion}, current ${current}). Here is the current order.`,
    currentOrder: milestones,
  };
}

/**
 * Atomically bump route_version iff it still equals seenVersion.
 * Returns the new version on success, or a MilestoneError if the version moved
 * (a concurrent change slipped in between checkRouteVersion and this call).
 */
async function bumpRouteVersion(
  db: Db,
  commitmentId: string,
  seenVersion: number,
): Promise<number | MilestoneError> {
  const [row] = await db
    .update(memoryEntryAccountability)
    .set({ routeVersion: sql<number>`route_version + 1` })
    .where(
      and(
        eq(memoryEntryAccountability.entryId, commitmentId),
        eq(memoryEntryAccountability.routeVersion, seenVersion),
      ),
    )
    .returning({ routeVersion: memoryEntryAccountability.routeVersion });
  if (row) return row.routeVersion ?? 0;
  // Concurrent change — return the normal "Route changed" error
  const current = await getRouteVersion(db, commitmentId);
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  return {
    ok: false as const,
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
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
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
      // N29: insert after afterLabel — use the real next milestone as the upper bound
      // when afterLabel isn't last, so the new key falls between them.
      lowKey = milestones[afterIdx]!.detail.orderKey;
      const nextIdx = afterIdx + 1;
      highKey = nextIdx < milestones.length ? milestones[nextIdx]!.detail.orderKey : null;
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

    // Bump version only after all validation passed
    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    const freshMilestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const newMs = freshMilestones.find((m) => m.entry.id === entry.id);
    return { ok: true as const, milestones: freshMilestones, newMilestone: newMs, newVersion: bumpResult };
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
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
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

    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    return { ok: true, milestones: await getMilestonesForCommitment(tx, opts.commitmentId), newVersion: bumpResult };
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
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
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
      // N31: keep the entry's `when` in sync with the primary date
      const newWhen = opts.date.by ?? opts.date.from ?? null;
      await tx
        .update(memoryEntries)
        .set({ when: newWhen, updatedAt: new Date() })
        .where(eq(memoryEntries.id, target.entry.id));
    }
    if (Object.keys(detailPatch).length > 0) {
      await updateAccountabilityDetail(tx, target.entry.id, detailPatch);
    }

    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    return { ok: true, milestones: await getMilestonesForCommitment(tx, opts.commitmentId), newVersion: bumpResult };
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
    now: Date;
    timeZone: string;
    scheduleHook?: ScheduleHook;
  },
): Promise<MilestoneResult> {
  const txResult: MilestoneResult = await db.transaction(async (tx) => {
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const milestones = await getMilestonesForCommitment(tx, opts.commitmentId);
    const target = milestones.find((m) => m.label === opts.milestoneLabel);
    if (!target) return { ok: false, error: `Label ${opts.milestoneLabel} not found.`, currentOrder: milestones };

    if (target.entry.status !== "open") {
      return { ok: false, error: `Milestone ${opts.milestoneLabel} is already ${target.entry.status}.`, currentOrder: milestones };
    }

    // Validate the log: must exist, be a log, belong to this commitment, be linked to this milestone
    const [logRow] = await tx
      .select({ type: memoryEntries.type, detail: memoryEntryAccountability })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
      .where(eq(memoryEntries.id, opts.logEntryId))
      .limit(1);
    if (!logRow || logRow.type !== "log") return { ok: false, error: "The cited entry is not a log.", currentOrder: milestones };
    if (logRow.detail.logMilestoneId !== target.entry.id) return { ok: false, error: "That log is not linked to this milestone.", currentOrder: milestones };
    // One log can't close two milestones
    const [alreadyUsed] = await tx
      .select({ id: memoryEntryAccountability.entryId })
      .from(memoryEntryAccountability)
      .where(and(eq(memoryEntryAccountability.closedByLogId, opts.logEntryId)))
      .limit(1);
    if (alreadyUsed) return { ok: false, error: "That log already closed another milestone.", currentOrder: milestones };
    // If the milestone has a measure, check the target is met
    if (target.detail.measureType && target.detail.measureAmount) {
      const targetAmount = parseFloat(target.detail.measureAmount);
      const lowerIsBetter = target.detail.measureDirection === "lower";
      // Gather all logs for this milestone with this label
      const logs = await tx
        .select({ val: memoryEntryAccountability.amountValue })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(
          eq(memoryEntries.type, "log"),
          eq(memoryEntryAccountability.logMilestoneId, target.entry.id),
          eq(memoryEntryAccountability.amountLabel, target.detail.measureLabel!),
        ));
      const values = logs.map((l) => parseFloat(l.val ?? "0"));
      if (values.length === 0) return { ok: false, error: "No measured progress logged yet.", currentOrder: milestones };
      if (target.detail.measureType === "threshold") {
        const best = lowerIsBetter ? Math.min(...values) : Math.max(...values);
        const met = lowerIsBetter ? best <= targetAmount : best >= targetAmount;
        if (!met) return { ok: false, error: `Target not met: best is ${best}, need ${lowerIsBetter ? "≤" : "≥"} ${targetAmount}.`, currentOrder: milestones };
      } else {
        const total = values.reduce((a, b) => a + b, 0);
        if (total < targetAmount) return { ok: false, error: `Target not met: ${total} of ${targetAmount}.`, currentOrder: milestones };
      }
    }

    // Issue 7: use the passed-in now and their time zone, not server UTC
    const { localDate: ld } = await import("../coach/state.js");
    const today = ld(opts.now, opts.timeZone);

    await tx
      .update(memoryEntries)
      .set({ status: "done", updatedAt: opts.now })
      .where(eq(memoryEntries.id, target.entry.id));

    await updateAccountabilityDetail(tx, target.entry.id, {
      closedByLogId: opts.logEntryId,
      closedOn: today,
    });

    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    return { ok: true as const, milestones: await getMilestonesForCommitment(tx, opts.commitmentId), newVersion: bumpResult };
  });
  if (txResult.ok && opts.scheduleHook?.onAccountabilityChange) {
    const [detail] = await db.select({ testerId: memoryEntryAccountability.testerId }).from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, opts.commitmentId)).limit(1);
    if (detail) await opts.scheduleHook.onAccountabilityChange(db, detail.testerId, opts.now);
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
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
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

    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    return { ok: true as const, milestones: await getMilestonesForCommitment(tx, opts.commitmentId), newVersion: bumpResult };
  });
  if (txResult.ok && opts.scheduleHook?.onAccountabilityChange) {
    const [detail] = await db.select({ testerId: memoryEntryAccountability.testerId }).from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, opts.commitmentId)).limit(1);
    if (detail) await opts.scheduleHook.onAccountabilityChange(db, detail.testerId, new Date());
  }
  return txResult;
}

// ─── Set route (N28, DEC-21) ──────────────────────────────────────────

export interface SetRouteMilestone {
  /** Existing label (M1, M2…) to keep, or null for a new milestone. */
  label?: string;
  text: string;
  measure?: MeasureInput;
  date?: MilestoneDateInput;
  isFinal?: boolean;
}

/**
 * N28, DEC-21: set the entire route in one call, replacing insert-one-at-a-time.
 * Existing milestones matched by label are updated in place (text, measure, date, position).
 * New milestones (no label) are created. Existing milestones not in the list are dropped.
 * One route-version bump for the whole operation.
 */
export async function setRoute(
  db: Db,
  opts: {
    commitmentId: string;
    goalPageId: string;
    testerId: string;
    milestones: SetRouteMilestone[];
    seenVersion: number;
    sourceMessageId?: string;
    changelog?: ChangelogCtx;
    scheduleHook?: ScheduleHook;
  },
): Promise<MilestoneResult> {
  const hadMilestonesBefore = (await getMilestonesForCommitment(db, opts.commitmentId)).length > 0;

  const txResult: MilestoneResult = await db.transaction(async (tx) => {
    const versionErr = await checkRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (versionErr) return versionErr;

    const existing = await getMilestonesForCommitment(tx, opts.commitmentId);
    const existingMap = new Map(existing.map((m) => [m.label, m]));

    // Validate: at most one isFinal and it must be last
    const finalIdx = opts.milestones.findIndex((m) => m.isFinal);
    if (finalIdx !== -1 && finalIdx !== opts.milestones.length - 1) {
      return { ok: false, error: "A final milestone must be last in the order.", currentOrder: existing };
    }

    // Validate: no duplicate labels
    const labels = opts.milestones.filter((m) => m.label).map((m) => m.label!);
    if (new Set(labels).size !== labels.length) {
      return { ok: false, error: "Duplicate labels in the route.", currentOrder: existing };
    }

    // Validate: all referenced labels exist
    for (const m of opts.milestones) {
      if (m.label && !existingMap.has(m.label)) {
        return { ok: false, error: `Label ${m.label} not found.`, currentOrder: existing };
      }
    }

    // Refuse if the caller tries to reference or reorder a done/dropped milestone
    for (const m of opts.milestones) {
      if (m.label) {
        const ex = existingMap.get(m.label)!;
        if (ex.entry.status !== "open") {
          return { ok: false, error: `${m.label} is ${ex.entry.status} and can't be changed.`, currentOrder: existing };
        }
      }
    }

    // Drop open milestones no longer in the route
    const keptLabels = new Set(labels);
    for (const m of existing) {
      if (!keptLabels.has(m.label) && m.entry.status === "open") {
        await tx
          .update(memoryEntries)
          .set({ status: "dropped", updatedAt: new Date() })
          .where(eq(memoryEntries.id, m.entry.id));
        await updateAccountabilityDetail(tx, m.entry.id, { dropReason: "replaced by set_route", orderKey: null });
      }
    }

    // Build the final order: done/dropped milestones keep their positions,
    // new and kept-open milestones fill the remaining slots.
    // Collect non-open milestones' positions (they're immovable).
    const doneSlots = new Map<number, MilestoneView>();
    for (const m of existing) {
      if (m.entry.status !== "open" && m.detail.orderKey) {
        doneSlots.set(parseFloat(m.detail.orderKey), m);
      }
    }

    // Move kept-open milestones to temporary negative keys to avoid collisions
    for (const m of existing) {
      if (keptLabels.has(m.label) && m.entry.status === "open") {
        await updateAccountabilityDetail(tx, m.entry.id, { orderKey: `-${m.detail.orderKey}` });
      }
    }

    // Assign positions: skip slots occupied by done/dropped milestones
    let slot = 1;
    for (let i = 0; i < opts.milestones.length; i++) {
      // Skip past any done/dropped milestone positions
      while (doneSlots.has(slot)) slot++;
      const spec = opts.milestones[i]!;
      const orderKey = String(slot);
      slot++;

      if (spec.label) {
        const ex = existingMap.get(spec.label)!;
        const entryPatch: { text?: string; when?: string | null; updatedAt: Date } = { updatedAt: new Date() };
        if (spec.text !== ex.entry.text) entryPatch.text = spec.text;
        if (spec.date) entryPatch.when = spec.date.by ?? spec.date.from ?? null;
        await tx.update(memoryEntries).set(entryPatch).where(eq(memoryEntries.id, ex.entry.id));

        const detailPatch: Partial<MemoryEntryAccountability> = { orderKey };
        if (spec.measure) {
          detailPatch.measureType = spec.measure.type;
          detailPatch.measureLabel = spec.measure.label;
          detailPatch.measureAmount = String(spec.measure.amount);
          detailPatch.measureDirection = spec.measure.direction ?? null;
        }
        if (spec.date) {
          detailPatch.byDate = spec.date.by ?? null;
          detailPatch.fromDate = spec.date.from ?? null;
          detailPatch.toDate = spec.date.to ?? null;
        }
        detailPatch.isFinal = spec.isFinal ?? null;
        await updateAccountabilityDetail(tx, ex.entry.id, detailPatch);
      } else {
        const entry = await addEntry(tx, {
          pageId: opts.goalPageId,
          testerId: opts.testerId,
          type: "milestone",
          text: spec.text,
          when: spec.date?.by ?? spec.date?.from ?? undefined,
          sourceMessageId: opts.sourceMessageId,
        }, new Date(), opts.changelog);

        await addAccountabilityDetail(tx, entry.id, opts.testerId, {
          commitmentId: opts.commitmentId,
          orderKey,
          measureType: spec.measure?.type ?? null,
          measureLabel: spec.measure?.label ?? null,
          measureAmount: spec.measure ? String(spec.measure.amount) : null,
          measureDirection: spec.measure?.direction ?? null,
          isFinal: spec.isFinal ?? null,
          byDate: spec.date?.by ?? null,
          fromDate: spec.date?.from ?? null,
          toDate: spec.date?.to ?? null,
        });
      }
    }

    const bumpResult = await bumpRouteVersion(tx, opts.commitmentId, opts.seenVersion);
    if (typeof bumpResult !== "number") return bumpResult;
    return { ok: true as const, milestones: await getMilestonesForCommitment(tx, opts.commitmentId), newVersion: bumpResult };
  });

  if (txResult.ok) {
    // Create pre-milestone rules when a commitment gets its first milestone
    if (!hadMilestonesBefore && txResult.milestones.length > 0) {
      const { createPreMilestoneRules } = await import("../planning/rules.js");
      await createPreMilestoneRules(db, opts.testerId, opts.commitmentId);
    }
    if (opts.scheduleHook?.onAccountabilityChange) {
      await opts.scheduleHook.onAccountabilityChange(db, opts.testerId, new Date());
    }
  }
  return txResult;
}

/** Get the current milestone (first open one in order) for a commitment. */
export async function getCurrentMilestone(db: Db, commitmentId: string): Promise<MilestoneView | null> {
  const milestones = await getMilestonesForCommitment(db, commitmentId);
  return milestones.find((m) => m.entry.status === "open") ?? null;
}
