/**
 * #420: Quoted-yes verification.
 *
 * Before creating a commitment or rhythm, the coach must cite the person's exact words
 * and the message they came from. Code verifies the quote exists in the message.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages } from "../db/schema.js";

/** How many days old a message can be for a quoted yes. */
const MAX_QUOTE_AGE_DAYS = 7;

/** Normalize whitespace for fuzzy quote matching. */
function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export interface QuotedYesResult {
  ok: boolean;
  error?: string;
}

/**
 * Verify that a quoted yes appears in the cited message.
 * Checks: message exists, is from the person, is recent, and contains the quote.
 */
export async function verifyQuotedYes(
  db: Db,
  quote: string,
  messageId: string,
  testerId: string,
): Promise<QuotedYesResult> {
  const [msg] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);

  if (!msg) {
    return { ok: false, error: "Message not found." };
  }

  // Must be from the person (inbound)
  if (msg.direction !== "inbound") {
    return { ok: false, error: "The cited message is not from the person." };
  }

  // Must be recent
  const ageMs = Date.now() - msg.createdAt.getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  if (ageDays > MAX_QUOTE_AGE_DAYS) {
    return { ok: false, error: `The cited message is ${Math.round(ageDays)} days old (max ${MAX_QUOTE_AGE_DAYS}).` };
  }

  // Must contain the quote (fuzzy: normalize whitespace)
  const normalizedBody = normalizeWhitespace(msg.content ?? "");
  const normalizedQuote = normalizeWhitespace(quote);
  if (!normalizedBody.includes(normalizedQuote)) {
    return { ok: false, error: "The quoted text does not appear in the cited message." };
  }

  return { ok: true };
}
