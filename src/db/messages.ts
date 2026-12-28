import { and, asc, desc, eq, gt, gte, isNull, notInArray, or, sql } from "drizzle-orm";
import { failedStatus, NoTesterError } from "../sendblue/client.js";
import type { Db } from "./client.js";
import { messages, type Message, type NewMessage } from "./schema.js";

/**
 * Inserts an inbound message; returns null if this Sendblue handle was already stored (a retry).
 * Stamped after everything already stored for this contact (#57), so a text never ties with the reply before it.
 */
export async function insertInboundOnce(db: Db, row: Omit<NewMessage, "direction">): Promise<Message | null> {
  const createdAt =
    row.createdAt ??
    sql<Date>`greatest(now(), (select max(${messages.createdAt}) + interval '1 microsecond' from ${messages} where ${messages.contactNumber} = ${row.contactNumber}))`;
  const inserted = await db
    .insert(messages)
    .values({ ...row, createdAt, direction: "inbound" })
    .onConflictDoNothing({ target: messages.sendblueHandle })
    .returning();
  return inserted[0] ?? null;
}

/**
 * Inserts one of our texts. A reply is never stamped before the text it answers (#57): inbound
 * times come from the database (microseconds), ours from the app's clock (milliseconds), so a
 * reply saved in the same millisecond would otherwise sort ahead of its text.
 */
export async function insertOutbound(db: Db, row: Omit<NewMessage, "direction">): Promise<Message> {
  const at = row.createdAt ?? new Date();
  const createdAt = row.inReplyTo
    ? sql<Date>`greatest(${at.toISOString()}::timestamptz, (select ${messages.createdAt} + interval '1 microsecond' from ${messages} where ${messages.id} = ${row.inReplyTo}))`
    : at;
  const inserted = await db
    .insert(messages)
    .values({ ...row, createdAt, direction: "outbound" })
    .returning();
  const message = inserted[0];
  if (!message) throw new Error("insertOutbound returned no row");
  return message;
}

/**
 * #494: a text that didn't go out, kept in the conversation in its place. "SEND_FAILED" when it never arrived,
 * "SEND_UNKNOWN" when it may have; the full reason stays in `error` for the founders, and ZOH reads only the plain fact.
 */
export async function insertFailedOutbound(db: Db, err: unknown, row: Omit<NewMessage, "direction" | "status" | "error">): Promise<Message | undefined> {
  // A deleted tester's number is never written to again.
  if (err instanceof NoTesterError) return undefined;
  return insertOutbound(db, { ...row, status: failedStatus(err), error: (err instanceof Error ? err.message : String(err)).slice(0, 500) });
}

/**
 * #494: the plain fact about a text of ZOH's that didn't clearly go out, for every place its words are read; undefined for
 * one that did. Never the reason (that stays with the founders).
 */
export function sendNote(m: Pick<Message, "status">): string | undefined {
  if (m.status === "SEND_FAILED") return "[This text failed to send. They never received it.]";
  if (m.status === "SEND_UNKNOWN") return "[It's not known whether this text reached them.]";
  return undefined;
}

/** `sendNote` in front of a text's words, for the readers that show one text a line. */
export const withSendNote = (m: Pick<Message, "status">, words: string): string => [sendNote(m), words].filter(Boolean).join(" ");

/** #494: the texts they got, or may have (the founders' rule: unknown counts as delivered). */
export const arrived = () => sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`;

export async function updateMessage(
  db: Db,
  id: string,
  patch: Partial<Pick<NewMessage, "mediaKey" | "mediaContentType" | "transcript" | "description" | "status" | "error">>,
): Promise<void> {
  await db
    .update(messages)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(messages.id, id));
}

/** Shallow-merges keys into the message's timings JSON. */
export async function mergeTimings(db: Db, id: string, timings: Record<string, string | number>): Promise<void> {
  await db
    .update(messages)
    .set({
      timings: sql`${messages.timings} || ${JSON.stringify(timings)}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(messages.id, id));
}

/** Applies a Sendblue status update to one of our outbound messages. Returns rows updated. */
export async function updateStatusByHandle(
  db: Db,
  handle: string,
  status: string,
  error: string | null,
): Promise<number> {
  // #168: delivery only moves forward: a late "queued" or "sent" never undoes "delivered" or "read".
  const back = ["QUEUED", "PENDING", "SENT"].includes(status.toUpperCase());
  const updated = await db
    .update(messages)
    .set({ status, ...(error ? { error } : {}), updatedAt: new Date() })
    .where(
      and(
        eq(messages.sendblueHandle, handle),
        back ? or(isNull(messages.status), notInArray(sql`upper(${messages.status})`, ["DELIVERED", "READ"])) : undefined,
      ),
    )
    .returning({ id: messages.id });
  return updated.length;
}

/** The latest messages with one contact, oldest first; none from before `since` (the tester's context start).
 *  Command messages (stop, reset, checkpoint, env) are excluded so they don't appear in the coach's context. */
export async function recentConversation(
  db: Db,
  contactNumber: string,
  limit: number,
  since?: Date,
): Promise<Message[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, contactNumber),
        since ? gte(messages.createdAt, since) : undefined,
        isNull(sql`${messages.timings}->>'command'`),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit);
  return rows.reverse();
}

/** Every status that means an inbound text's handling finished, with or without a reply. */
const FINISHED = ["REPLIED", "REPLIED_WITH_ERRORS", "REPLY_DROPPED", "RECEIVED_NOT_ALLOWED", "RECEIVED_OTHER_APP"];
const unfinished = or(isNull(messages.status), notInArray(messages.status, FINISHED));

/**
 * #381: texts the app accepted but never finished handling, oldest first (one person's, or everyone's). Only
 * texts stored since this shipped carry the mark, so nothing from older history is ever picked up.
 */
export async function unansweredInbound(db: Db, contactNumber?: string): Promise<Message[]> {
  return db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.direction, "inbound"),
        sql`${messages.timings}->>'resumable' = '1'`,
        unfinished,
        contactNumber ? eq(messages.contactNumber, contactNumber) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

/**
 * #381: takes an unanswered text for one more reply, in one step, so it's taken once however many sweeps or new
 * texts reach for it, and never if it finished meanwhile or its reply may already have gone out. Returns the
 * text as it stands, or nothing when it wasn't there to take.
 */
export async function claimUnanswered(db: Db, id: string, at: Date): Promise<Message | undefined> {
  const [row] = await db
    .update(messages)
    .set({ timings: sql`${messages.timings} || ${JSON.stringify({ resumed_at: at.toISOString() })}::jsonb`, updatedAt: new Date() })
    .where(and(eq(messages.id, id), unfinished, sql`${messages.timings}->>'resumed_at' is null`, sql`${messages.timings}->>'reply_sending_at' is null`))
    .returning();
  return row;
}

/** #381: a later text of theirs that got its reply (commands aside): that reply had this one in view. */
export async function answeredLater(db: Db, text: Message): Promise<Message | undefined> {
  const [row] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.direction, "inbound"),
        eq(messages.contactNumber, text.contactNumber),
        gt(messages.createdAt, text.createdAt),
        eq(messages.status, "REPLIED"),
        sql`${messages.timings}->>'command' is null`,
      ),
    )
    .limit(1);
  return row;
}
