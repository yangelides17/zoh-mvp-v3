/**
 * #443, #465 PR2: Quoted-yes and source-message verification for coach tools.
 *
 * make_commitment, make_rhythm, change_*, pause and resume all require a source message.
 * Commitment and rhythm creation additionally require a quoted-yes substring.
 *
 * F1 (DEC-12): for a yes, code searches every inbound message since ZOH last wrote,
 * voice transcripts included. The coach gives only the quote; code finds the message.
 *
 * F15: one "what they said" accessor — text or transcript — used by the judge.
 * #490: the yes check uses theirOwnWords instead, which counts a transcript only for a voice note.
 *
 * N9: every inbound message since ZOH last wrote is searched, not just the latest.
 */

import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { findMessage } from "../memory/store.js";
import { memoryStart } from "../memory/helpers.js";
import { mediaKind } from "../media/storage.js";
import { messages, type Message, type Tester } from "../db/schema.js";

/** 48-hour window for valid source messages. */
const SOURCE_MESSAGE_WINDOW_MS = 48 * 60 * 60_000;

export type VerifyResult =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/**
 * F15: what a person said in a message — their text, their transcript, or both joined.
 * When a message has both content and a transcript (e.g. a photo with a caption and a
 * voice note), the quote may appear in either.
 */
export function whatTheySaid(msg: Pick<Message, "content" | "transcript">): string | undefined {
  const c = msg.content?.trim();
  const t = msg.transcript?.trim();
  if (c && t) return `${c} ${t}`;
  return c || t || undefined;
}

/**
 * #490: only the person's own words — for the yes check. Typed text always counts; a
 * transcript counts only when the media is audio (a voice note). A document's text and
 * a model's account of a video are not something they said. No media info fails closed.
 */
export function theirOwnWords(
  msg: Pick<Message, "content" | "transcript" | "mediaContentType" | "mediaUrl">,
): string | undefined {
  const c = msg.content?.trim();
  const isVoiceNote = mediaKind(msg.mediaContentType ?? undefined, msg.mediaUrl ?? "") === "audio";
  const t = isVoiceNote ? msg.transcript?.trim() : undefined;
  if (c && t) return `${c} ${t}`;
  return c || t || undefined;
}

/**
 * Normalize for matching: collapse whitespace, strip punctuation and emoji,
 * unify curly and straight apostrophes, lowercase.
 */
function normalize(s: string): string {
  return s
    .replace(/[\u2018\u2019\u2032]/g, "'") // curly/prime → straight apostrophe
    .replace(/[\u201C\u201D]/g, '"')        // curly quotes → straight
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "") // strip emoji
    .replace(/[^\p{L}\p{N}\s']/gu, " ")    // strip punctuation (keep letters, numbers, apostrophes)
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Word-boundary matching: the quote must appear as whole words, not as part of other words.
 * "yes" must not match "yesterday". Uses a regex with word boundaries on the normalized text
 * (which has punctuation and emoji stripped already).
 */
function containsWholeWords(haystack: string, needle: string): boolean {
  if (!needle) return false; // empty quote is always refused
  // Escape regex special chars in the needle, then wrap in Unicode-aware word boundaries.
  // \b doesn't work for non-Latin scripts, so we use lookaround with \p{L}\p{N} instead.
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|(?<=[^\\p{L}\\p{N}]))${escaped}(?:$|(?=[^\\p{L}\\p{N}]))`, "iu");
  return re.test(haystack);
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
 * appears in the message (case-insensitive, whitespace-normalized, word-boundary, text
 * or a voice note's transcript). Returns the full resolved message ID.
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
  // #490: their typed text, plus a transcript only for voice notes
  const said = msg ? theirOwnWords(msg) : undefined;
  if (!said) return { ok: false, error: "NOT SAVED — that message has no text content" };

  if (!containsWholeWords(normalize(said), normalize(quotedYes))) {
    return { ok: false, error: "NOT SAVED — the quote was not found in that message" };
  }

  return { ok: true, messageId: sourceCheck.messageId };
}

/** The delivered filter: excludes SEND_FAILED outbound messages and holding texts (timings.holding). */
const delivered = sql`coalesce(${messages.status}, '') <> 'SEND_FAILED' AND ${messages.timings}->>'holding' IS NULL`;

/**
 * F1, N9 (DEC-12): find the quoted yes by searching every inbound message since ZOH last
 * wrote, voice transcripts included. Returns the message ID of the match. The coach gives
 * only the quote; this function finds where it came from.
 *
 * Search order: newest first, so a bare "yes" in the latest exchange wins (DEC-14).
 * Only messages from the last 48 hours and after contextStartedAt qualify.
 * SEND_FAILED outbound messages are ignored when finding ZOH's last text.
 */
export async function findQuotedYes(
  db: Db,
  tester: Tester,
  quotedYes: string,
  now: Date,
): Promise<VerifyResult> {
  if (!quotedYes.trim()) return { ok: false, error: "NOT SAVED — no quote given" };
  const cutoff = new Date(now.getTime() - SOURCE_MESSAGE_WINDOW_MS);
  const contextStart = memoryStart(tester);
  const earliest = cutoff > contextStart ? cutoff : contextStart;

  // Find ZOH's last delivered outbound message to this person
  const [lastOutbound] = await db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "outbound"), delivered))
    .orderBy(desc(messages.createdAt))
    .limit(1);

  // All inbound since ZOH last wrote (or the earliest allowed, whichever is later)
  const since = lastOutbound && lastOutbound.createdAt > earliest ? lastOutbound.createdAt : earliest;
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
    if (msg.createdAt < contextStart) continue;
    const said = theirOwnWords(msg);
    if (!said) continue;
    if (containsWholeWords(normalize(said), normalizedQuote)) {
      return { ok: true, messageId: msg.id };
    }
  }

  return { ok: false, error: "NOT SAVED — the quote was not found in any recent message from them" };
}

/**
 * N10 (DEC-13): find ZOH's last delivered outbound message before a given message.
 * This is the "proposal" that their yes answered. When no yesMessageId is given,
 * returns the latest delivered outbound overall.
 */
export async function findProposalMessage(
  db: Db,
  tester: Pick<Tester, "phone">,
  yesMessageId?: string,
): Promise<string | undefined> {
  if (yesMessageId) {
    // Find the yes message's timestamp, then find ZOH's last delivered text before it
    const [yesMsg] = await db.select({ createdAt: messages.createdAt }).from(messages).where(eq(messages.id, yesMessageId)).limit(1);
    if (yesMsg) {
      const [row] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.contactNumber, tester.phone),
          eq(messages.direction, "outbound"),
          delivered,
          sql`${messages.createdAt} < ${yesMsg.createdAt}`,
        ))
        .orderBy(desc(messages.createdAt))
        .limit(1);
      return row?.id;
    }
  }
  // Fallback: latest delivered outbound
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "outbound"), delivered))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row?.id;
}
