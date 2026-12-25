/**
 * #261: one write path for schedule entries and rules. Every writer (planner, wake-up, live
 * replies, console) goes through here. Enforces all write-time checks from the spec.
 */

import { and, count, eq, exists, gte, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { localClock, quietNow, serviceDate, weekdayOf } from "../time.js";
import { validWindow } from "./needs.js";
import type { Db } from "../db/client.js";
import { arrived } from "../db/messages.js";
import {
  memoryEntries,
  memoryForgotten,
  memoryPages,
  messages,
  scheduleEntries,
  schedulePointers,
  scheduleLinks,
  scheduleEvents,
  scheduleNeeds,
  rules,
  ruleDefaults,
  testers,
  SCHEDULE_POINTER_KINDS,
  type ScheduleEntry,
  type ScheduleEntryStatus,
  type ScheduleCreatedBy,
  type SchedulePointerKind,
  type ScheduleLinkKind,
  type ScheduleEventKind,
} from "../db/schema.js";

// ---- Constants ----

/** Entries can't be more than 14 days out. */
export const MAX_DAYS_AHEAD_MS = 14 * 24 * 60 * 60_000;
/** Default too_late_at: due_at + 2 hours. */
const DEFAULT_TOO_LATE_MS = 2 * 60 * 60_000;
/** Warn (but don't reject) when another pending entry is within this window. */
const NEAR_ENTRY_MS = 30 * 60_000;
/** Maximum pending entries per tester (a runaway stop). */
const MAX_PENDING = 40;

// ---- Types ----

export interface AddEntryInput {
  testerId: string;
  dueAt: Date;
  tooLateAt?: Date;
  purpose: string;
  why: string;
  wrongIf?: string;
  exactText?: string;
  /** #434: approved wording ZOH may adjust if they've texted since (with `exactText`). */
  adjustable?: boolean;
  testerAsked?: boolean;
  /** Founder's "send now": skips quiet hours only (word-for-word texts). */
  sendNow?: boolean;
  createdBy: ScheduleCreatedBy;
  createdByRef?: string;
  ruleId?: string;
  /** When ruleId is set, the local date this entry meets (auto-marks the need). */
  needDate?: string;
  /** When ruleId is set, the resolved window (epoch ms) for validation. */
  ruleWindow?: { from: number; to: number };
  pointers?: { kind: SchedulePointerKind; ref: string }[];
  reason: string;
  /** Tester's IANA time zone, for local-time error messages. */
  timeZone?: string;
  /** Quiet hours config for the quiet-hours check (#12). Only planner entries are rejected. */
  quietClock?: import("../time.js").QuietClock;
  now: Date;
}

export interface AddEntryResult {
  entry: ScheduleEntry;
  warnings: string[];
}

export interface ChangeEntryInput {
  entryId: string;
  dueAt?: Date;
  tooLateAt?: Date;
  purpose?: string;
  why?: string;
  wrongIf?: string;
  status?: ScheduleEntryStatus;
  outcome?: string;
  /** #261 follow-up #11: link an entry to a need without cancelling it. */
  ruleId?: string;
  needDate?: string;
  reason: string;
  by: string;
  now: Date;
}

export interface StoreError {
  ok: false;
  error: string;
}

// ---- Formatting ----

/** Format a Date for error messages: local time if timeZone is known, ISO otherwise. */
function fmtTime(at: Date, tz?: string): string {
  if (!tz) return at.toISOString();
  const d = serviceDate(at, { timeZone: tz, quietHoursStart: "22:00", quietHoursEnd: "09:00" });
  return `${weekdayOf(d).slice(0, 3)} ${d} ${localClock(at, tz)}`;
}

// ---- Pointer normalization ----

/** Common model mistakes → valid pointer kinds. */
const POINTER_ALIASES: Record<string, SchedulePointerKind> = {
  entry: "memory_entry", page: "memory_page", mem_entry: "memory_entry", mem_page: "memory_page",
  msg: "message", text: "message",
};

/** Normalize a pointer kind from the model; returns null if unrecognizable. */
function normalizePointerKind(raw: string): SchedulePointerKind | null {
  const lower = raw.trim().toLowerCase();
  if ((SCHEDULE_POINTER_KINDS as readonly string[]).includes(lower)) return lower as SchedulePointerKind;
  return POINTER_ALIASES[lower] ?? null;
}

// ---- Write-time checks ----

/** Strip a ref prefix (e:, p:, m:) and return the raw hex prefix for UUID matching. */
function refPrefix(ref: string, prefix: string): string {
  return ref.trim().toLowerCase().replace(new RegExp(`^${prefix}:`), "");
}

/** Match a UUID column by its prefix (the planner uses short refs like e:e0924df3). */
function uuidLike(column: import("drizzle-orm/pg-core").PgColumn, prefix: string) {
  return sql`${column}::text like ${`${prefix}%`}`;
}

async function checkPointers(
  db: Db,
  testerId: string,
  pointers: { kind: SchedulePointerKind; ref: string }[],
): Promise<string | null> {
  for (const p of pointers) {
    switch (p.kind) {
      case "memory_entry": {
        const prefix = refPrefix(p.ref, "e");
        const [row] = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(and(uuidLike(memoryEntries.id, prefix), eq(memoryEntries.testerId, testerId))).limit(1);
        if (!row) return `Pointer to memory entry ${p.ref} does not resolve`;
        break;
      }
      case "memory_page": {
        const prefix = refPrefix(p.ref, "p");
        const [row] = await db.select({ id: memoryPages.id }).from(memoryPages).where(and(uuidLike(memoryPages.id, prefix), eq(memoryPages.testerId, testerId))).limit(1);
        if (!row) return `Pointer to memory page ${p.ref} does not resolve`;
        break;
      }
      case "message": {
        const prefix = refPrefix(p.ref, "m");
        const [row] = await db.select({ id: messages.id }).from(messages).where(uuidLike(messages.id, prefix)).limit(1);
        if (!row) return `Pointer to message ${p.ref} does not resolve`;
        // #261 follow-up #9: reject pointer to a forgotten message
        if (row) {
          const [forgotten] = await db.select({ messageId: memoryForgotten.messageId }).from(memoryForgotten).where(and(eq(memoryForgotten.testerId, testerId), eq(memoryForgotten.messageId, row.id))).limit(1);
          if (forgotten) return `Pointer to message ${p.ref} refers to a forgotten message`;
        }
        break;
      }
      // #445: plans and the goal menu are history. What a text is about is the commitment or its goal page.
      case "plan":
      case "goal":
        return `A ${p.kind} pointer is no longer used: point at the commitment (memory_entry) or the goal page (memory_page)`;
    }
  }
  return null;
}

// ---- Entry CRUD ----

/** Add a schedule entry with all write-time checks. */
export async function addEntry(db: Db, input: AddEntryInput): Promise<AddEntryResult | StoreError> {
  const { testerId, dueAt, purpose, why, createdBy, pointers, reason, now } = input;
  const tz = input.timeZone;
  const tooLateAt = input.tooLateAt ?? new Date(dueAt.getTime() + DEFAULT_TOO_LATE_MS);

  // Check: due_at in the future
  if (dueAt.getTime() <= now.getTime()) {
    return { ok: false, error: `due_at must be in the future (got ${fmtTime(dueAt, tz)}, now is ${fmtTime(now, tz)})` };
  }
  // Check: due_at within 14 days
  if (dueAt.getTime() - now.getTime() > MAX_DAYS_AHEAD_MS) {
    return { ok: false, error: `due_at must be within 14 days (got ${fmtTime(dueAt, tz)})` };
  }
  // Check: too_late_at after due_at
  if (tooLateAt.getTime() < dueAt.getTime()) {
    return { ok: false, error: `too_late_at (${fmtTime(tooLateAt, tz)}) must be after due_at (${fmtTime(dueAt, tz)})` };
  }
  // Check: reason required
  if (!reason?.trim()) {
    return { ok: false, error: `A reason is required for every change` };
  }
  // #261 follow-up #11: add_wakeup with rule_id but no need_date is an error
  if (input.ruleId && !input.needDate) {
    return { ok: false, error: `rule_id requires need_date (the local date this entry meets)` };
  }
  // #366: a text they turned off stays off, whoever tries to add one (a planner run that started before the stop).
  if (input.ruleId) {
    const [rule] = await db.select({ active: rules.active, title: rules.title }).from(rules).where(eq(rules.id, input.ruleId));
    if (rule && !rule.active) return { ok: false, error: `"${rule.title}" is turned off for them: no text for it until they ask for it back` };
  } else if (createdBy === "planner") {
    const [t] = await db.select({ extras: testers.plannerExtras }).from(testers).where(eq(testers.id, testerId));
    if (t && !t.extras) return { ok: false, error: `They turned off extra texts: only texts that meet one of their rules (rule_id and need_date)` };
  }
  // #261 follow-up #12: planner entries inside quiet hours are rejected (founder/first-step entries are timed by send checks)
  if (input.quietClock && createdBy === "planner" && quietNow(dueAt, input.quietClock)) {
    return { ok: false, error: `due_at (${fmtTime(dueAt, tz)}) is in quiet hours` };
  }
  // Check: due_at within the rule's window for that day
  if (input.ruleId && input.ruleWindow) {
    const w = input.ruleWindow;
    if (dueAt.getTime() < w.from || dueAt.getTime() > w.to) {
      const wFrom = fmtTime(new Date(w.from), tz) ?? new Date(w.from).toISOString();
      const wTo = fmtTime(new Date(w.to), tz) ?? new Date(w.to).toISOString();
      return { ok: false, error: `due_at (${fmtTime(dueAt, tz)}) is outside the rule's window (${wFrom} – ${wTo})` };
    }
  }
  // Normalize and validate pointer kinds, then check they resolve
  let normalizedPointers: { kind: SchedulePointerKind; ref: string }[] | undefined;
  if (pointers?.length) {
    normalizedPointers = [];
    for (const p of pointers) {
      const kind = normalizePointerKind(p.kind);
      if (!kind) return { ok: false, error: `Invalid pointer kind "${p.kind}" (expected: ${SCHEDULE_POINTER_KINDS.join(", ")})` };
      normalizedPointers.push({ kind, ref: p.ref });
    }
    const pErr = await checkPointers(db, testerId, normalizedPointers);
    if (pErr) return { ok: false, error: pErr };
  }
  // Check: at most 40 pending per tester
  const [pending] = await db
    .select({ n: count() })
    .from(scheduleEntries)
    .where(and(eq(scheduleEntries.testerId, testerId), eq(scheduleEntries.status, "pending")));
  if ((pending?.n ?? 0) >= MAX_PENDING) {
    return { ok: false, error: `At most ${MAX_PENDING} pending entries per tester (runaway stop)` };
  }

  // Insert the entry
  const [entry] = await db
    .insert(scheduleEntries)
    .values({
      testerId,
      dueAt,
      tooLateAt,
      purpose,
      why,
      wrongIf: input.wrongIf ?? null,
      exactText: input.exactText ?? null,
      adjustable: input.adjustable ?? false,
      testerAsked: input.testerAsked ?? false,
      sendNow: input.sendNow ?? false,
      createdBy,
      createdByRef: input.createdByRef ?? null,
      ruleId: input.ruleId ?? null,
      status: "pending",
      reviewedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  // Insert pointers (already validated and normalized above). #465 F28: refs go through pointerRef.
  if (normalizedPointers?.length) {
    for (const p of normalizedPointers) {
      await db.insert(schedulePointers).values({ entryId: entry!.id, kind: p.kind, ref: pointerRef(p.ref) });
    }
  }

  // Log the event
  await logEvent(db, { entryId: entry!.id, ruleId: input.ruleId, at: now, kind: "created", by: createdBy, note: reason });

  // Auto-mark the need met when a rule_id and date are provided
  if (input.ruleId && input.needDate) {
    await meetNeed(db, input.ruleId, testerId, input.needDate, entry!.id);
  }

  // Warning: near another pending entry
  const warnings: string[] = [];
  const nearStart = new Date(dueAt.getTime() - NEAR_ENTRY_MS);
  const nearEnd = new Date(dueAt.getTime() + NEAR_ENTRY_MS);
  const [near] = await db
    .select({ n: count() })
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "pending"),
        ne(scheduleEntries.id, entry!.id),
        gte(scheduleEntries.dueAt, nearStart),
        lte(scheduleEntries.dueAt, nearEnd),
      ),
    );
  if ((near?.n ?? 0) > 0) {
    warnings.push(`Another pending entry is within 30 minutes; consider merging`);
  }

  return { entry: entry!, warnings };
}

/**
 * Change a pending entry. #465 N4/DEC-25: the status check is in the UPDATE WHERE itself,
 * so a race can't change a sent entry. `allowClaimed` is for the dispatcher's internal move
 * (claimed → pending at a new time); external callers never set it.
 */
export async function changeEntry(db: Db, input: ChangeEntryInput & { allowClaimed?: boolean }): Promise<{ ok: true } | StoreError> {
  if (!input.reason?.trim()) {
    return { ok: false, error: `A reason is required for every change` };
  }
  // #465 N4: a move gets the same time checks as a new text
  if (input.dueAt !== undefined) {
    if (input.dueAt.getTime() <= input.now.getTime()) {
      return { ok: false, error: `due_at must be in the future (got ${input.dueAt.toISOString()}, now is ${input.now.toISOString()})` };
    }
    if (input.dueAt.getTime() - input.now.getTime() > MAX_DAYS_AHEAD_MS) {
      return { ok: false, error: `due_at must be within 14 days` };
    }
  }
  // Check: too_late_at after due_at (uses existing value when only one changes)
  if (input.dueAt !== undefined || input.tooLateAt !== undefined) {
    const dueAt = input.dueAt ?? (await db.select({ d: scheduleEntries.dueAt }).from(scheduleEntries).where(eq(scheduleEntries.id, input.entryId)))[0]?.d;
    const tooLateAt = input.tooLateAt ?? (await db.select({ t: scheduleEntries.tooLateAt }).from(scheduleEntries).where(eq(scheduleEntries.id, input.entryId)))[0]?.t;
    if (dueAt && tooLateAt && tooLateAt.getTime() < dueAt.getTime()) {
      return { ok: false, error: `too_late_at must be after due_at` };
    }
  }

  const set: Record<string, unknown> = { updatedAt: input.now };
  if (input.dueAt !== undefined) set.dueAt = input.dueAt;
  if (input.tooLateAt !== undefined) set.tooLateAt = input.tooLateAt;
  if (input.purpose !== undefined) set.purpose = input.purpose;
  if (input.why !== undefined) set.why = input.why;
  if (input.wrongIf !== undefined) set.wrongIf = input.wrongIf;
  if (input.status !== undefined) set.status = input.status;
  if (input.outcome !== undefined) set.outcome = input.outcome;
  // #261 follow-up #11: link to a need without cancelling
  if (input.ruleId !== undefined) set.ruleId = input.ruleId;

  // #465 N4/DEC-25: status check in the UPDATE WHERE, not a pre-read.
  const allowedStatuses = input.allowClaimed
    ? [sql`'pending'`, sql`'claimed'`]
    : [sql`'pending'`];
  const updated = await db.update(scheduleEntries).set(set)
    .where(and(eq(scheduleEntries.id, input.entryId), sql`${scheduleEntries.status} IN (${sql.join(allowedStatuses, sql`, `)})`))
    .returning({ id: scheduleEntries.id });
  if (updated.length === 0) {
    const [current] = await db.select({ status: scheduleEntries.status }).from(scheduleEntries).where(eq(scheduleEntries.id, input.entryId));
    return { ok: false, error: `Only a pending entry can be changed (this one is ${current?.status ?? "not found"})` };
  }
  await logEvent(db, { entryId: input.entryId, at: input.now, kind: "changed", by: input.by, note: input.reason });

  // Auto-mark the need met when rule_id and need_date are provided
  if (input.ruleId && input.needDate) {
    // Read the entry to get testerId
    const [entry] = await db.select({ testerId: scheduleEntries.testerId }).from(scheduleEntries).where(eq(scheduleEntries.id, input.entryId));
    if (entry) await meetNeed(db, input.ruleId, entry.testerId, input.needDate, input.entryId);
  }

  return { ok: true };
}

/** Cancel a pending entry. #465 N4: refuses anything not pending. */
export async function cancelEntry(db: Db, entryId: string, reason: string, by: string, now: Date): Promise<{ ok: true } | StoreError> {
  if (!reason?.trim()) return { ok: false, error: `A reason is required for every change` };
  const updated = await db
    .update(scheduleEntries)
    .set({ status: "cancelled", outcome: reason, updatedAt: now })
    .where(and(eq(scheduleEntries.id, entryId), eq(scheduleEntries.status, "pending")))
    .returning({ id: scheduleEntries.id });
  if (updated.length === 0) {
    const [current] = await db.select({ status: scheduleEntries.status }).from(scheduleEntries).where(eq(scheduleEntries.id, entryId));
    return { ok: false, error: `Only a pending entry can be cancelled (this one is ${current?.status ?? "not found"})` };
  }
  await logEvent(db, { entryId, at: now, kind: "cancelled", by, note: reason });
  return { ok: true };
}

/**
 * #394: cancels the scheduled text a founder's item queued, found by its ref ("request:<id>", "suggestion:<id>").
 * `exactText`: a word-for-word text queued before entries carried the ref is found by its words, one at a time.
 * False when that text is going out right now (claimed): the item can't be cancelled any more.
 */
export async function cancelEntriesFor(db: Db, opts: { testerId: string; ref: string; exactText?: string; by: string; now: Date }): Promise<boolean> {
  const live = (match: SQL) =>
    db
      .select({ id: scheduleEntries.id, status: scheduleEntries.status })
      .from(scheduleEntries)
      .where(and(eq(scheduleEntries.testerId, opts.testerId), eq(scheduleEntries.createdBy, "founder"), inArray(scheduleEntries.status, ["pending", "claimed"]), match))
      .orderBy(scheduleEntries.createdAt);
  let entries = await live(eq(scheduleEntries.createdByRef, opts.ref));
  if (!entries.length && opts.exactText) entries = (await live(and(isNull(scheduleEntries.createdByRef), eq(scheduleEntries.exactText, opts.exactText))!)).slice(0, 1);
  if (!entries.length) return true;
  const reason = `cancelled by ${opts.by}`;
  const cancelled = await db
    .update(scheduleEntries)
    .set({ status: "cancelled", outcome: reason, updatedAt: opts.now })
    .where(and(inArray(scheduleEntries.id, entries.map((e) => e.id)), eq(scheduleEntries.status, "pending")))
    .returning({ id: scheduleEntries.id });
  for (const e of cancelled) await logEvent(db, { entryId: e.id, at: opts.now, kind: "cancelled", by: opts.by, note: reason });
  return cancelled.length === entries.length;
}

// ---- Rule additions ----

export interface AddRuleInput {
  testerId: string;
  title: string;
  guidance: string;
  days: string | string[];
  window: { from: string; to: string };
  required?: boolean;
  sourceMessageId?: string;
  reason: string;
  by: string;
  now: Date;
}

/** Add a new scheduling rule for a tester, with the same checks as other writes. */
export async function addRule(db: Db, input: AddRuleInput): Promise<{ ok: true; ruleId: string } | StoreError> {
  if (!input.reason?.trim()) return { ok: false, error: `A reason is required for every change` };
  if (!input.title?.trim()) return { ok: false, error: `A title is required` };
  if (!input.guidance?.trim()) return { ok: false, error: `Guidance is required` };
  const [rule] = await db.insert(rules).values({
    testerId: input.testerId,
    title: input.title,
    guidance: input.guidance,
    days: input.days,
    window: input.window,
    required: input.required ?? false,
    phase: "active",
    active: true,
    customized: true,
    sourceMessageId: input.sourceMessageId ?? null,
  }).returning();
  await logEvent(db, { ruleId: rule!.id, at: input.now, kind: "created", by: input.by, note: input.reason });
  return { ok: true, ruleId: rule!.id };
}

// ---- Rule changes ----

/**
 * #366: the two texts tied to the step itself. One of them stays on, because holding them to what they said they'd
 * do is what ZOH is for right now, and it can't do that if it never reaches out around the step.
 */
const FLOOR_KEYS: readonly string[] = ["checkin", "followup"];
export const FLOOR_REASON =
  "one text around the step stays on (the check-in before it or the follow-up after), because holding them to what they said they'd do is what you're for, and you can't do that without reaching out around the step. It's theirs to shape: which of the two, and what time";

/** A tester's rules with the built-in ones' stable key (kickoff, checkin...): what ZOH and code call them by. */
export async function rulesWithKeys(db: Db, testerId: string) {
  const rows = await db.select({ rule: rules, key: ruleDefaults.title }).from(rules).leftJoin(ruleDefaults, eq(ruleDefaults.id, rules.defaultId)).where(eq(rules.testerId, testerId));
  return rows.map((r) => ({ ...r.rule, key: r.key }));
}

/** A rule's built-in key and tester, if it has them. */
async function ruleKey(db: Db, ruleId: string) {
  const [row] = await db.select({ testerId: rules.testerId, key: ruleDefaults.title }).from(rules).leftJoin(ruleDefaults, eq(ruleDefaults.id, rules.defaultId)).where(eq(rules.id, ruleId));
  return row;
}

export interface ChangeRuleInput {
  ruleId: string;
  title?: string;
  guidance?: string;
  days?: string | string[];
  window?: { from: string; to: string };
  required?: boolean;
  reason: string;
  by: string;
  now: Date;
}

/** Change a tester's rule and mark it customized. On and off go through startRule and stopRule (#366). */
export async function changeRule(db: Db, input: ChangeRuleInput): Promise<{ ok: true } | StoreError> {
  if (!input.reason?.trim()) return { ok: false, error: `A reason is required for every change` };
  const key = (await ruleKey(db, input.ruleId))?.key;
  // #366: a built-in text keeps its name (labels and checkpoints find it by it), and the two floor texts their days.
  if (key && input.title !== undefined) return { ok: false, error: `A built-in text keeps its name; its time and wording can change` };
  if (key && FLOOR_KEYS.includes(key) && (input.days !== undefined || input.required !== undefined)) {
    return { ok: false, error: `The ${key} goes with every step day; its time can change` };
  }
  if (input.window !== undefined && !validWindow(input.window)) {
    return { ok: false, error: `Not a time window: from and to are each HH:MM or relative to the step (step_minus_30, step_plus_done_plus_15), from before to` };
  }
  const set: Record<string, unknown> = { customized: true, updatedAt: input.now };
  if (input.title !== undefined) set.title = input.title;
  if (input.guidance !== undefined) set.guidance = input.guidance;
  if (input.days !== undefined) set.days = input.days;
  if (input.window !== undefined) set.window = input.window;
  if (input.required !== undefined) set.required = input.required;
  await db.update(rules).set(set).where(eq(rules.id, input.ruleId));
  await logEvent(db, { ruleId: input.ruleId, at: input.now, kind: "changed", by: input.by, note: input.reason });
  return { ok: true };
}

/** The other floor text's row, when this rule is one of the two. */
async function floorPartner(db: Db, ruleId: string) {
  const row = await ruleKey(db, ruleId);
  if (!row?.key || !FLOOR_KEYS.includes(row.key)) return undefined;
  return (await rulesWithKeys(db, row.testerId)).find((r) => r.key !== row.key && FLOOR_KEYS.includes(r.key ?? ""));
}

/**
 * Stop (deactivate) a rule and cancel what's planned from it, so nothing queued still goes out. #366: the check-in
 * and the follow-up can't both be off; the one left standing becomes required, so it's planned every step day.
 */
export async function stopRule(db: Db, ruleId: string, reason: string, by: string, now: Date): Promise<{ ok: true } | StoreError> {
  if (!reason?.trim()) return { ok: false, error: `A reason is required for every change` };
  const partner = await floorPartner(db, ruleId);
  if (partner && !partner.active) return { ok: false, error: `Not stopped: ${FLOOR_REASON}.` };
  await db.update(rules).set({ active: false, customized: true, updatedAt: now }).where(eq(rules.id, ruleId));
  await logEvent(db, { ruleId, at: now, kind: "changed", by, note: `Stopped: ${reason}` });
  if (partner) {
    await db.update(rules).set({ required: true, customized: true, updatedAt: now }).where(eq(rules.id, partner.id));
    // A day the planner had passed on the one left standing (optional then) is open again, so the required check
    // plans it: without this, today could bring neither.
    const [t] = await db.select().from(testers).where(eq(testers.id, partner.testerId));
    if (t) await db.delete(scheduleNeeds).where(and(eq(scheduleNeeds.ruleId, partner.id), isNotNull(scheduleNeeds.declined), gte(scheduleNeeds.date, serviceDate(now, t))));
  }
  const pending = await db.select({ id: scheduleEntries.id }).from(scheduleEntries).where(and(eq(scheduleEntries.ruleId, ruleId), eq(scheduleEntries.status, "pending")));
  for (const e of pending) await cancelEntry(db, e.id, "its text was turned off", by, now);
  return { ok: true };
}

/** #366: turn a stopped rule back on. With both floor texts on again, neither has to be the one that goes. */
export async function startRule(db: Db, ruleId: string, reason: string, by: string, now: Date): Promise<{ ok: true } | StoreError> {
  if (!reason?.trim()) return { ok: false, error: `A reason is required for every change` };
  await db.update(rules).set({ active: true, updatedAt: now }).where(eq(rules.id, ruleId));
  await logEvent(db, { ruleId, at: now, kind: "changed", by, note: `Started: ${reason}` });
  const partner = await floorPartner(db, ruleId);
  if (partner) await db.update(rules).set({ required: false, updatedAt: now }).where(eq(rules.id, partner.id));
  return { ok: true };
}

// ---- Needs ----

export async function meetNeed(db: Db, ruleId: string, testerId: string, date: string, entryId: string): Promise<void> {
  await db
    .insert(scheduleNeeds)
    .values({ ruleId, testerId, date, entryId })
    .onConflictDoUpdate({ target: [scheduleNeeds.ruleId, scheduleNeeds.testerId, scheduleNeeds.date], set: { entryId } });
}

export async function declineNeed(db: Db, ruleId: string, testerId: string, date: string, reason: string): Promise<void> {
  await db
    .insert(scheduleNeeds)
    .values({ ruleId, testerId, date, declined: reason })
    .onConflictDoUpdate({ target: [scheduleNeeds.ruleId, scheduleNeeds.testerId, scheduleNeeds.date], set: { declined: reason } });
}

// ---- Events ----

interface LogEventInput {
  entryId?: string;
  ruleId?: string;
  at: Date;
  kind: ScheduleEventKind;
  by: string;
  note?: string;
}

async function logEvent(db: Db, input: LogEventInput): Promise<void> {
  await db.insert(scheduleEvents).values({
    entryId: input.entryId ?? null,
    ruleId: input.ruleId ?? null,
    at: input.at,
    kind: input.kind,
    by: input.by,
    note: input.note ?? null,
  });
}

// ---- Queries ----

/**
 * #494: the entries whose text went out, or may have. The founders' rule: one that may have arrived counts as sent for
 * whatever decides if a text is still to plan, give or send. Read from the text the entry links to, so a failed entry
 * counts unless that text is known not to have arrived (or none was saved).
 */
export const wentOrMayHave = (db: Db): SQL =>
  or(
    eq(scheduleEntries.status, "sent"),
    and(eq(scheduleEntries.status, "failed"), exists(db.select({ one: sql`1` }).from(messages).where(and(eq(messages.id, scheduleEntries.messageId), arrived())))),
  )!;

/**
 * Texts ZOH started that went out, or may have (#494), after `since`. A group's entries share one text, so texts are
 * counted, not entries. `zohOnly` is the unanswered cap's count: only texts that surely went, and none of the founders'.
 */
export async function startedTextsSince(db: Db, testerId: string, since: Date, opts: { zohOnly?: boolean } = {}): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${messages.id})`.mapWith(Number) })
    .from(scheduleEntries)
    .innerJoin(messages, eq(messages.id, scheduleEntries.messageId))
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        // #435: the unanswered cap counts only texts ZOH started on its own, not the founders'.
        opts.zohOnly ? and(eq(scheduleEntries.status, "sent"), ne(scheduleEntries.createdBy, "founder")) : wentOrMayHave(db),
        sql`coalesce(${messages.sentAt}, ${messages.createdAt}) > ${since}`,
      ),
    );
  return row?.n ?? 0;
}

/** Pending entries for a tester, ordered by due_at. */
export async function pendingEntries(db: Db, testerId: string, now?: Date): Promise<ScheduleEntry[]> {
  return db
    .select()
    .from(scheduleEntries)
    .where(
      and(
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "pending"),
        now ? gte(scheduleEntries.dueAt, now) : undefined,
      ),
    )
    .orderBy(scheduleEntries.dueAt);
}

/** Pointers for an entry. */
export async function entryPointers(db: Db, entryId: string) {
  return db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entryId));
}

/** Active rules for a tester. */
export async function activeRules(db: Db, testerId: string) {
  return db.select().from(rules).where(and(eq(rules.testerId, testerId), eq(rules.active, true)));
}

// ---- #465 F28/G10: one link format ----

/**
 * The canonical pointer ref for a UUID: its first 8 hex characters.
 * Every writer must use this; the database check (migration G10) rejects anything else.
 */
export function pointerRef(uuid: string): string {
  return uuid.replace(/^[emp]:/, "").slice(0, 8).toLowerCase();
}

/** Compare a pointer ref to a UUID (either direction: ref to full, or full to ref). */
export function pointerMatches(ref: string, uuid: string): boolean {
  return pointerRef(uuid) === pointerRef(ref);
}

export { MAX_PENDING, NEAR_ENTRY_MS, DEFAULT_TOO_LATE_MS, logEvent };
