import { and, asc, desc, eq, gte, lt, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  flags,
  memoryForgotten,
  messages,
  plans,
  type Message,
  type Tester,
} from "../db/schema.js";
import { mediaKind } from "../media/storage.js";
import { GOAL_SWITCH_FLAG } from "../coach/tools.js";
import { addDays, zonedTime } from "../time.js";

/**
 * Shared memory helpers used by both the nightly pass and the coach tools.
 * Everything here is scoped to one tester.
 * Claude refers to rows by short refs ("p:1a2b3c4d" pages, "e:…" entries, "m:…" texts).
 */

/** Characters of a uuid in a short ref: plenty to be unique within one tester's rows. */
export const REF_LENGTH = 8;

export const messageRef = (id: string) => `m:${id.slice(0, REF_LENGTH)}`;

/** "m:1a2b3c4d" or "1a2b3c4d" → the hex prefix; undefined if it isn't one. */
function prefixOf(ref: string): string | undefined {
  const raw = ref.trim().toLowerCase().replace(/^m:/, "");
  return /^[0-9a-f-]{4,36}$/.test(raw) ? raw : undefined;
}

/**
 * When a text happened: Sendblue's sent time (what the nudge tick reads too), else when it was
 * stored. Memory files texts into days by this.
 */
export const sentTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
export const messageTime = (m: Pick<Message, "sentAt" | "createdAt">): Date => m.sentAt ?? m.createdAt;

/** Texts memory may read for this tester: since their context started and since "forget everything". */
export function memoryStart(tester: Pick<Tester, "contextStartedAt" | "memorySince">): Date {
  return tester.memorySince && tester.memorySince > tester.contextStartedAt ? tester.memorySince : tester.contextStartedAt;
}

/** One of the tester's own texts (in or out), never one from before memory may read. */
export async function findMessage(db: Db, tester: Tester, ref: string): Promise<Message | undefined> {
  const prefix = prefixOf(ref);
  if (!prefix) return undefined;
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, memoryStart(tester)),
        sql`${messages.id}::text like ${`${prefix}%`}`,
      ),
    )
    .limit(2);
  return rows.length === 1 ? rows[0] : undefined;
}

type TimelineKind = "photo" | "voice note" | "video" | "document" | "attachment";

export function mediaLabel(m: Message): TimelineKind {
  const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl ?? "");
  return kind === "image" ? "photo" : kind === "audio" ? "voice note" : kind === "video" ? "video" : kind === "document" ? "document" : "attachment";
}

/** What a media text holds, in words: its description or transcript, plus any caption. */
export function mediaText(m: Message): string {
  const parts = [m.description ?? m.transcript ?? "", m.content ?? ""].map((s) => s.trim()).filter(Boolean);
  return parts.join(" · ") || "(not described yet)";
}

/** Their texts (both ways) on one local day, oldest first; never a text behind something they asked to forget. */
export async function textsOn(db: Db, tester: Tester, date: string): Promise<Message[]> {
  const start = zonedTime(date, "00:00", tester.timeZone);
  const end = zonedTime(addDays(date, 1), "00:00", tester.timeZone);
  const forgotten = db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id));
  return db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, memoryStart(tester)),
        gte(sentTime, start),
        lt(sentTime, end),
        notInArray(messages.id, forgotten),
      ),
    )
    .orderBy(asc(sentTime), asc(messages.id));
}

/** Locked plan versions for a goal, oldest first: the step path. */
export async function stepPath(db: Db, testerId: string, goalSlug: string) {
  return db
    .select()
    .from(plans)
    .where(and(eq(plans.testerId, testerId), eq(plans.goalSlug, goalSlug), ne(plans.status, "draft")))
    .orderBy(asc(plans.version));
}

/** Goal switch reasons, keyed "from→to". */
export async function switchReasons(db: Db, tester: Tester): Promise<Map<string, { reason: string; at: Date }>> {
  const rows = await db
    .select()
    .from(flags)
    .where(and(eq(flags.testerId, tester.id), eq(flags.kind, GOAL_SWITCH_FLAG), gte(flags.createdAt, tester.contextStartedAt)))
    .orderBy(asc(flags.createdAt));
  const out = new Map<string, { reason: string; at: Date }>();
  for (const r of rows) {
    const detail = r.detail ?? "";
    const i = detail.indexOf(":");
    const pair = (i >= 0 ? detail.slice(0, i) : detail).replace(/\s/g, "");
    out.set(pair, { reason: i >= 0 ? detail.slice(i + 1).trim() : "", at: r.createdAt });
  }
  return out;
}
