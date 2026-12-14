/**
 * #261 PR 2: founder texts as schedule entries.
 * - send_text → exact_text entry due now (dispatcher sends verbatim, no model).
 * - own_text → entry with purpose due now (wake-up writes it).
 * - ask-now proposals → due-now entry with the suggestion as a pointer.
 *
 * The "can't go now" behavior comes from: entry blocked by send checks → retried
 * each tick → past too_late_at → missed → founders alerted (founder entries always alert).
 */

import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { consoleMessages, scheduleEntries, type Tester } from "../db/schema.js";
import { addEntry, type AddEntryResult, type StoreError } from "./store.js";
import { dayBounds, serviceDate, addDays } from "../time.js";
import { withDaySteps } from "../tracker/quiet.js";

/** Default too_late_at for founder entries: 2 hours from now. */
const FOUNDER_TOO_LATE_MS = 2 * 60 * 60_000;

export interface FounderSendTextInput {
  tester: Tester;
  body: string;
  reason: string;
  now: Date;
  /** Founder's "send now": skips quiet hours only. */
  sendNow?: boolean;
  /** Links back to the console request ("request:<id>"): a cancel reaches this entry, and its send closes that request. */
  createdByRef?: string;
  /** #394: the time the founders set, with when it's too late; absent, it's due now. */
  timed?: FounderTime;
  /** #434: approved wording ZOH may adjust if they've texted since; absent, it's locked (always word for word). */
  adjustable?: boolean;
  /** #434: the founders' reasoning and what they asked for, whole: what ZOH adjusts from. */
  why?: string;
  /** #434: what it's for, when it isn't a plain text (a next step, a plan change). */
  purpose?: string;
}

/** #394: a founder text set for a time ("tonight at 7") waits for it. */
export interface FounderTime {
  dueAt: Date;
  tooLateAt: Date;
}

/** Create an exact_text entry for a founder's send_text request: due now, or at the time they set. */
export async function createSendTextEntry(
  db: Db,
  input: FounderSendTextInput,
): Promise<AddEntryResult | StoreError> {
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: input.timed?.dueAt ?? new Date(input.now.getTime() + 1000),
    tooLateAt: input.timed?.tooLateAt ?? (await founderTooLate(db, input.tester, input.now)),
    purpose: input.purpose ?? `Founder text: ${input.body.slice(0, 80)}`,
    why: input.why || input.reason || "Founder requested",
    exactText: input.body,
    adjustable: input.adjustable ?? false,
    createdBy: "founder",
    createdByRef: input.createdByRef,
    sendNow: input.sendNow ?? false,
    reason: input.reason || "Founder send_text",
    now: input.now,
  });
}

export interface FounderOwnTextInput {
  tester: Tester;
  body: string;
  reason: string;
  now: Date;
  /** Links back to the console request so the dispatcher can close it on send/fail. */
  createdByRef?: string;
  /** #394: the time the founders set, with when it's too late; absent, it's due now. */
  timed?: FounderTime;
}

/** Create an entry for a founder's own_text request (wake-up writes it): due now, or at the time they set. */
export async function createOwnTextEntry(
  db: Db,
  input: FounderOwnTextInput,
): Promise<AddEntryResult | StoreError> {
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: input.timed?.dueAt ?? new Date(input.now.getTime() + 1000),
    tooLateAt: input.timed?.tooLateAt ?? (await founderTooLate(db, input.tester, input.now)),
    purpose: `Founder asked ZOH to text about: ${input.body.slice(0, 100)}`,
    why: input.reason || "Founder requested",
    createdBy: "founder",
    createdByRef: input.createdByRef,
    reason: input.reason || "Founder own_text",
    now: input.now,
  });
}

export interface AskNowInput {
  tester: Tester;
  suggestionId: string;
  proposal: string;
  now: Date;
}

/** Create a due-now entry for an ask-now proposal. */
export async function createAskNowEntry(
  db: Db,
  input: AskNowInput,
): Promise<AddEntryResult | StoreError> {
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000),
    tooLateAt: new Date(input.now.getTime() + FOUNDER_TOO_LATE_MS),
    purpose: `Ask now: ${input.proposal.slice(0, 100)}`,
    why: "Founders asked ZOH to raise this now",
    createdBy: "founder",
    reason: "ask-now proposal",
    now: input.now,
  });
}

// ---- "Now" entries with extended too_late_at ----

export interface FounderNowInput {
  tester: Tester;
  purpose: string;
  why: string;
  now: Date;
  /** What queued it ("suggestion:<id>"): cancelling that cancels this entry. */
  createdByRef?: string;
}

/**
 * A "now" founder entry: due immediately, too_late_at at the end of the tester's next day.
 * Missed → founders alerted. Used for "now" requests and proposals that can't be sent yet
 * (mid-conversation, their quiet hours): they wait and retry each tick.
 */
export async function createNowEntry(
  db: Db,
  input: FounderNowInput,
): Promise<AddEntryResult | StoreError> {
  const clock = await withDaySteps(db, input.tester, input.now);
  const tomorrow = addDays(serviceDate(input.now, clock), 1);
  const { end } = dayBounds(tomorrow, clock);
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000),
    tooLateAt: new Date(end),
    purpose: input.purpose,
    why: input.why,
    createdBy: "founder",
    createdByRef: input.createdByRef,
    reason: "founder now",
    now: input.now,
  });
}

// ---- Morning entries ----

export interface MorningEntryInput {
  tester: Tester;
  purpose: string;
  why: string;
  now: Date;
  createdByRef?: string;
}

/**
 * A "morning" entry: due at the pending kickoff entry's time (or the kickoff window's
 * start if none), so they wake together and the wake-up writes one morning text.
 * too_late_at: end of that day's waking window.
 */
export async function createMorningEntry(
  db: Db,
  input: MorningEntryInput,
): Promise<AddEntryResult | StoreError> {
  const dueAt = await morningDueAt(db, input.tester, input.now);
  const clock = await withDaySteps(db, input.tester, input.now);
  const date = serviceDate(dueAt, clock);
  const { end } = dayBounds(date, clock);
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt,
    tooLateAt: new Date(end),
    purpose: input.purpose,
    why: input.why,
    createdBy: "founder",
    createdByRef: input.createdByRef,
    reason: "founder morning",
    now: input.now,
  });
}

// ---- Helpers ----

/**
 * tooLateAt for founder entries: end of the next day's waking window.
 * Quiet hours can be 10+ hours; a fixed 2-hour window would expire overnight.
 */
async function founderTooLate(db: Db, tester: Tester, now: Date): Promise<Date> {
  const clock = await withDaySteps(db, tester, now);
  const tomorrow = addDays(serviceDate(now, clock), 1);
  const { end } = dayBounds(tomorrow, clock);
  return new Date(end);
}

/**
 * Find the due time for a "morning" entry: the pending kickoff entry's time,
 * or the kickoff window's start (quiet hours end) if no kickoff is pending.
 */
async function morningDueAt(db: Db, tester: Tester, now: Date): Promise<Date> {
  const clock = await withDaySteps(db, tester, now);
  const date = serviceDate(now, clock);
  const { start } = dayBounds(date, clock);

  // If the morning window hasn't started yet, use its start.
  if (now.getTime() < start) {
    // Look for a pending kickoff entry for today.
    const [kickoff] = await db.select({ dueAt: scheduleEntries.dueAt })
      .from(scheduleEntries)
      .where(and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.status, "pending"),
      ))
      .orderBy(scheduleEntries.dueAt)
      .limit(1);
    return kickoff ? kickoff.dueAt : new Date(start);
  }

  // Morning window already open: due in 1 second (the dispatcher sends it now).
  return new Date(now.getTime() + 1000);
}

/**
 * #434: a founder edits a text that's waiting for its time: its approved words, its lock, or both. Only while it's
 * still pending, in one step, so an edit either lands before the scheduler takes the text or is refused: it can
 * never arrive half-applied or after the old words went. New words count as approved now, so only what the tester
 * says after this sends it to ZOH for review. False: it's already going out (or gone).
 */
export async function editQueuedText(db: Db, o: { testerId: string; ref: string; text?: string; exactly?: boolean; at: Date }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [entry] = await tx
      .update(scheduleEntries)
      .set({
        // A plain text is named by its opening words (the Schedule tab shows them).
        // Only changed words are a new approval: the card posts its words with every switch, and unlocking a text
        // because of something they said mustn't mark that as already read.
        ...(o.text ? { exactText: o.text, reviewedAt: sql`case when ${scheduleEntries.exactText} is distinct from ${o.text} then ${o.at.toISOString()}::timestamptz else ${scheduleEntries.reviewedAt} end`, ...(o.ref.startsWith("request:") ? { purpose: `Founder text: ${o.text.slice(0, 80)}` } : {}) } : {}),
        ...(o.exactly !== undefined ? { adjustable: !o.exactly } : {}),
        updatedAt: o.at,
      })
      .where(and(eq(scheduleEntries.testerId, o.testerId), eq(scheduleEntries.createdByRef, o.ref), eq(scheduleEntries.status, "pending"), isNotNull(scheduleEntries.exactText)))
      .returning({ id: scheduleEntries.id });
    if (!entry) return false;
    // A text's own card (its request) shows the words too.
    if (o.text && o.ref.startsWith("request:")) {
      await tx.update(consoleMessages).set({ body: o.text }).where(and(eq(consoleMessages.id, o.ref.slice("request:".length)), eq(consoleMessages.testerId, o.testerId)));
    }
    return true;
  });
}
