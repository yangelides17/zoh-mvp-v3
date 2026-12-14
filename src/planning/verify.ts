/**
 * #443: Quoted-yes and source-message verification for coach tools.
 *
 * make_commitment, make_rhythm, change_*, pause and resume all require a source message.
 * Commitment and rhythm creation additionally require a quoted-yes substring.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages } from "../db/schema.js";

/** 48-hour window for valid source messages. */
const SOURCE_MESSAGE_WINDOW_MS = 48 * 60 * 60_000;

export type VerifyResult =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/** Normalize whitespace for substring matching: collapse runs of whitespace to a single space, trim. */
function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Verify a source message: exists, inbound, for this tester, within 48h. */
export async function verifySourceMessage(
  db: Db,
  testerId: string,
  phone: string,
  sourceMessageId: string,
  now: Date,
): Promise<VerifyResult> {
  const [msg] = await db
    .select({ id: messages.id, direction: messages.direction, contactNumber: messages.contactNumber, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.id, sourceMessageId))
    .limit(1);

  if (!msg) return { ok: false, error: `Message not found: ${sourceMessageId}` };
  if (msg.contactNumber !== phone) return { ok: false, error: "That message is not from this person" };
  if (msg.direction !== "inbound") return { ok: false, error: "That message is from ZOH, not from them" };
  if (now.getTime() - msg.createdAt.getTime() > SOURCE_MESSAGE_WINDOW_MS) {
    return { ok: false, error: "That message is too old (over 48 hours)" };
  }
  return { ok: true, messageId: msg.id };
}

/** Verify a quoted yes: the quote appears in the cited message (case-insensitive, whitespace-normalized). */
export async function verifyQuotedYes(
  db: Db,
  testerId: string,
  phone: string,
  quotedYes: string,
  sourceMessageId: string,
  now: Date,
): Promise<VerifyResult> {
  const sourceCheck = await verifySourceMessage(db, testerId, phone, sourceMessageId, now);
  if (!sourceCheck.ok) return sourceCheck;

  const [msg] = await db
    .select({ content: messages.content })
    .from(messages)
    .where(eq(messages.id, sourceMessageId))
    .limit(1);

  const content = msg?.content;
  if (!content) return { ok: false, error: "That message has no text content" };

  const normalizedContent = normalize(content);
  const normalizedQuote = normalize(quotedYes);

  if (!normalizedContent.includes(normalizedQuote)) {
    return { ok: false, error: "The quote was not found in that message" };
  }

  return { ok: true, messageId: sourceMessageId };
}
