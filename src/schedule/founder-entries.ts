/**
 * #261 PR 2: founder texts as schedule entries.
 * - send_text → exact_text entry due now (dispatcher sends verbatim, no model).
 * - own_text → entry with purpose due now (wake-up writes it).
 * - ask-now proposals → due-now entry with the suggestion as a pointer.
 *
 * The "can't go now" behavior comes from: entry blocked by send checks → retried
 * each tick → past too_late_at → missed → founders alerted (founder entries always alert).
 */

import type { Db } from "../db/client.js";
import type { Tester } from "../db/schema.js";
import { addEntry, type AddEntryResult, type StoreError } from "./store.js";

/** Default too_late_at for founder entries: 2 hours from now. */
const FOUNDER_TOO_LATE_MS = 2 * 60 * 60_000;

export interface FounderSendTextInput {
  tester: Tester;
  body: string;
  reason: string;
  now: Date;
}

/** Create an exact_text entry due now for a founder's send_text request. */
export async function createSendTextEntry(
  db: Db,
  input: FounderSendTextInput,
): Promise<AddEntryResult | StoreError> {
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000), // 1 second in the future (must be future)
    tooLateAt: new Date(input.now.getTime() + FOUNDER_TOO_LATE_MS),
    purpose: `Founder text: ${input.body.slice(0, 80)}`,
    why: input.reason || "Founder requested",
    exactText: input.body,
    createdBy: "founder",
    reason: input.reason || "Founder send_text",
    now: input.now,
  });
}

export interface FounderOwnTextInput {
  tester: Tester;
  body: string;
  reason: string;
  now: Date;
}

/** Create an entry due now for a founder's own_text request (wake-up writes it). */
export async function createOwnTextEntry(
  db: Db,
  input: FounderOwnTextInput,
): Promise<AddEntryResult | StoreError> {
  return addEntry(db, {
    testerId: input.tester.id,
    dueAt: new Date(input.now.getTime() + 1000),
    tooLateAt: new Date(input.now.getTime() + FOUNDER_TOO_LATE_MS),
    purpose: `Founder asked ZOH to text about: ${input.body.slice(0, 100)}`,
    why: input.reason || "Founder requested",
    createdBy: "founder",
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
