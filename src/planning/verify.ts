/**
 * #443: Quoted-yes and source-message verification for coach tools.
 *
 * make_commitment, make_rhythm, change_*, pause and resume all require a source message.
 * Commitment and rhythm creation additionally require a quoted-yes substring.
 *
 * The model sends refs (m:xxxxxxxx) the same way it does for every other tool. These
 * functions resolve the ref to a full message ID using the existing findMessage from
 * store.ts, scoped to this tester, then verify direction, age and content.
 */

import type { Db } from "../db/client.js";
import { findMessage } from "../memory/store.js";
import type { Tester } from "../db/schema.js";

/** 48-hour window for valid source messages. */
const SOURCE_MESSAGE_WINDOW_MS = 48 * 60 * 60_000;

export type VerifyResult =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/** Normalize whitespace for substring matching: collapse runs of whitespace to a single space, trim. */
function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Verify a source message: resolve the m: ref (or full UUID), check it's inbound,
 * for this tester, and within 48h. Returns the full resolved message ID.
 */
export async function verifySourceMessage(
  db: Db,
  tester: Tester,
  sourceMessageRef: string,
  now: Date,
): Promise<VerifyResult> {
  const msg = await findMessage(db, tester, sourceMessageRef);
  if (!msg) return { ok: false, error: `Message not found: ${sourceMessageRef}` };
  if (msg.direction !== "inbound") return { ok: false, error: "That message is from ZOH, not from them" };
  if (now.getTime() - msg.createdAt.getTime() > SOURCE_MESSAGE_WINDOW_MS) {
    return { ok: false, error: "That message is too old (over 48 hours)" };
  }
  return { ok: true, messageId: msg.id };
}

/**
 * Verify a quoted yes: resolve the m: ref, check the quote appears in the message
 * (case-insensitive, whitespace-normalized). Returns the full resolved message ID.
 */
export async function verifyQuotedYes(
  db: Db,
  tester: Tester,
  quotedYes: string,
  sourceMessageRef: string,
  now: Date,
): Promise<VerifyResult> {
  const sourceCheck = await verifySourceMessage(db, tester, sourceMessageRef, now);
  if (!sourceCheck.ok) return sourceCheck;

  // Re-fetch for content (findMessage already proved it exists and is this tester's)
  const msg = await findMessage(db, tester, sourceMessageRef);
  const content = msg?.content;
  if (!content) return { ok: false, error: "That message has no text content" };

  const normalizedContent = normalize(content);
  const normalizedQuote = normalize(quotedYes);

  if (!normalizedContent.includes(normalizedQuote)) {
    return { ok: false, error: "The quote was not found in that message" };
  }

  return { ok: true, messageId: sourceCheck.messageId };
}
