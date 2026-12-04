/**
 * #261 PR 2: founder texts as schedule entries.
 * - send_text → exact_text entry due now (dispatcher sends verbatim, no model).
 * - own_text → entry with purpose due now (wake-up writes it).
 * - ask-now proposals → due-now entry with the suggestion as a pointer.
 *
 * The "can't go now" behavior comes from: entry blocked by send checks → retried
 * each tick → past too_late_at → missed → founders alerted (founder entries always alert).
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { scheduleEntries, type Tester } from "../db/schema.js";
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
}

/** Create an exact_text entry due now for a founder's send_text request. */
export async function createSendTextEntry(
  db: Db,
  input: FounderSendTextInput,
): Promise<AddEntryResult | StoreError> {
  const tooLateAt = await founderTooLate(db, input.tester, input.now);
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000),
    tooLateAt,
    purpose: `Founder text: ${input.body.slice(0, 80)}`,
    why: input.reason || "Founder requested",
    exactText: input.body,
    createdBy: "founder",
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
}

/** Create an entry due now for a founder's own_text request (wake-up writes it). */
export async function createOwnTextEntry(
  db: Db,
  input: FounderOwnTextInput,
): Promise<AddEntryResult | StoreError> {
  const tooLateAt = await founderTooLate(db, input.tester, input.now);
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000),
    tooLateAt,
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
  /** Tag for the dispatcher (e.g. "new_focus:<slug>" for goal-cap check). */
  createdByRef?: string;
}

/**
 * A "now" founder entry: due immediately, too_late_at at the end of the tester's next day.
 * Missed → founders alerted. Used for "now" requests and proposals that can't be sent yet
 * (3 unanswered, mid-conversation): they wait and retry each tick.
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

// ---- Maintenance check-in entry ----

export interface CheckinEntryInput {
  tester: Tester;
  goalSlug: string;
  goalTitle: string;
  now: Date;
}

/**
 * A maintenance check-in entry: its own text, due at the morning kickoff time
 * so it wakes together with the kickoff. The wake-up asks the check-in question.
 */
export async function createCheckinEntry(
  db: Db,
  input: CheckinEntryInput,
): Promise<AddEntryResult | StoreError> {
  const dueAt = await morningDueAt(db, input.tester, input.now);
  const clock = await withDaySteps(db, input.tester, input.now);
  const date = serviceDate(dueAt, clock);
  const { end } = dayBounds(date, clock);
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt,
    tooLateAt: new Date(end),
    purpose: `Maintenance check-in: ${input.goalTitle}`,
    why: `Light check-in on ${input.goalTitle} (maintenance goal)`,
    createdBy: "founder",
    reason: "maintenance check-in",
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
