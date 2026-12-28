/**
 * Reading a person's texts for the passes and the console: what was said between two times, as lines with their refs,
 * never a text they asked to forget. (#445: kept from the old schedule planner's portrait when it was removed.)
 */

import { and, asc, eq, gte, lte, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { withSendNote } from "../db/messages.js";
import { memoryForgotten, messages, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { messageRef } from "../memory/helpers.js";
import { localClock, weekdayOf } from "../time.js";

/** "Tue 2026-12-15 6:05 PM" in their zone. */
function localStamp(at: Date, tz: string): string {
  const d = localDate(at, tz);
  const dow = weekdayOf(d).slice(0, 3);
  const time = localClock(at, tz);
  return `${dow} ${d} ${time}`;
}

/** Message IDs the tester asked to forget — these are excluded from every text query. */
export async function forgottenMessageIds(db: Db, testerId: string): Promise<string[]> {
  const rows = await db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eq(memoryForgotten.testerId, testerId));
  return rows.map((r) => r.id);
}

/** Texts between two timestamps (never past `now`), excluding forgotten messages. */
export async function readTexts(db: Db, tester: Tester, from: Date, to: Date, now: Date, forgotten?: string[]) {
  const effectiveTo = to > now ? now : to;
  return db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        gte(messages.createdAt, from),
        lte(messages.createdAt, effectiveTo),
        forgotten?.length ? notInArray(messages.id, forgotten) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt));
}

/** A text as a line (with ref, timestamp, who). */
export function formatText(t: { id: string; direction: string; status: string | null; content: string | null; sentAt: Date | null; createdAt: Date; mediaUrl?: string | null; description?: string | null; transcript?: string | null }, tester: Tester): string {
  const who = t.direction === "inbound" ? tester.name ?? "Tester" : "ZOH";
  const at = t.sentAt ?? t.createdAt;
  const stamp = localStamp(at, tester.timeZone);
  const ref = messageRef(t.id);
  const media = t.mediaUrl ? `[${t.description ?? t.transcript?.slice(0, 200) ?? "media"}] ` : "";
  return `[${stamp}] ${ref} ${who}: ${withSendNote(t, `${media}${t.content ?? ""}`)}`.trimEnd();
}
