/**
 * #443, #465 PR2: Quoted-yes and source-message verification for coach tools.
 *
 * make_commitment, make_rhythm, change_*, pause and resume all require a source message.
 * Commitment and rhythm creation additionally require a quoted-yes substring.
 *
 * F1 (DEC-12): for a yes, code searches every inbound message since ZOH last wrote,
 * voice transcripts included. The coach gives only the quote; code finds the message.
 *
 * F15: one "what they said" accessor — text or transcript — used by the yes check
 * and the judge.
 *
 * N9: every inbound message since ZOH last wrote is searched, not just the latest.
 */

import { and, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { findMessage } from "../memory/store.js";
import { messages, type Message, type Tester } from "../db/schema.js";

/** 48-hour window for valid source messages. */
const SOURCE_MESSAGE_WINDOW_MS = 48 * 60 * 60_000;

export type VerifyResult =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/** F15: what a person said in a message — their text, or the transcript of a voice note or document. */
export function whatTheySaid(msg: Pick<Message, "content" | "transcript">): string | undefined {
  return msg.content?.trim() || msg.transcript?.trim() || undefined;
}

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
  if (!msg) return { ok: false, error: `NOT SAVED — message not found: ${sourceMessageRef}` };
  if (msg.direction !== "inbound") return { ok: false, error: "NOT SAVED — that message is from ZOH, not from them" };
  if (now.getTime() - msg.createdAt.getTime() > SOURCE_MESSAGE_WINDOW_MS) {
    return { ok: false, error: "NOT SAVED — that message is too old (over 48 hours)" };
  }
  return { ok: true, messageId: msg.id };
}

/**
 * Verify a quoted yes against a specific message: resolve the m: ref, check the quote
 * appears in the message (case-insensitive, whitespace-normalized, text or transcript).
 * Returns the full resolved message ID.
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

  const msg = await findMessage(db, tester, sourceMessageRef);
  // F15: check both content and transcript (voice notes, documents)
  const said = msg ? whatTheySaid(msg) : undefined;
  if (!said) return { ok: false, error: "NOT SAVED — that message has no text content" };

  const normalizedContent = normalize(said);
  const normalizedQuote = normalize(quotedYes);

  if (!normalizedContent.includes(normalizedQuote)) {
    return { ok: false, error: "NOT SAVED — the quote was not found in that message" };
  }

  return { ok: true, messageId: sourceCheck.messageId };
}

/**
 * F1, N9 (DEC-12): find the quoted yes by searching every inbound message since ZOH last
 * wrote, voice transcripts included. Returns the message ID of the match. The coach gives
 * only the quote; this function finds where it came from.
 *
 * Search order: newest first, so a bare "yes" in the latest exchange wins (DEC-14).
 * Only messages from the last 48 hours qualify.
 */
export async function findQuotedYes(
  db: Db,
  tester: Tester,
  quotedYes: string,
  now: Date,
): Promise<VerifyResult> {
  const cutoff = new Date(now.getTime() - SOURCE_MESSAGE_WINDOW_MS);

  // Find ZOH's last outbound message to this person
  const [lastOutbound] = await db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "outbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);

  // All inbound since ZOH last wrote (or the cutoff, whichever is later)
  const since = lastOutbound && lastOutbound.createdAt > cutoff ? lastOutbound.createdAt : cutoff;
  const inbound = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.contactNumber, tester.phone),
      eq(messages.direction, "inbound"),
      gte(messages.createdAt, since),
    ))
    .orderBy(desc(messages.createdAt));

  if (inbound.length === 0) {
    return { ok: false, error: "NOT SAVED — no recent inbound messages found" };
  }

  const normalizedQuote = normalize(quotedYes);

  // Search newest first (DEC-14: a bare "yes" counts only in the latest exchange)
  for (const msg of inbound) {
    if (now.getTime() - msg.createdAt.getTime() > SOURCE_MESSAGE_WINDOW_MS) continue;
    const said = whatTheySaid(msg);
    if (!said) continue;
    if (normalize(said).includes(normalizedQuote)) {
      return { ok: true, messageId: msg.id };
    }
  }

  return { ok: false, error: "NOT SAVED — the quote was not found in any recent message from them" };
}

/**
 * N10 (DEC-13): find ZOH's most recent outbound message to this person.
 * This is the "proposal" that their yes answered.
 */
export async function findProposalMessage(
  db: Db,
  tester: Pick<Tester, "phone">,
): Promise<string | undefined> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "outbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row?.id;
}
