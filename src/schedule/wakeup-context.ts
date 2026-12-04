/**
 * #261 PR 2, trimmed in #311: what's new for a planned text since the planner last reviewed it. Everything else a
 * scheduled text reads (the person context with the planner's brief, the status sheet with the week's planned
 * texts, the conversation) is the same as a reply's.
 */

import { and, asc, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { scheduleEvents, type ScheduleEntry, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { localClock, weekdayOf } from "../time.js";

/** Events on the entry since it was reviewed, one per line; undefined when nothing's new. */
export async function newSincePlanned(db: Db, tester: Pick<Tester, "timeZone">, entry: ScheduleEntry): Promise<string | undefined> {
  const events = await db
    .select()
    .from(scheduleEvents)
    // Strictly after: the event at the review itself (its creation, or the planner's review) isn't news.
    .where(and(eq(scheduleEvents.entryId, entry.id), gt(scheduleEvents.at, entry.reviewedAt ?? entry.createdAt)))
    .orderBy(asc(scheduleEvents.at));
  if (!events.length) return undefined;
  const stamp = (at: Date) => {
    const d = localDate(at, tester.timeZone);
    return `${weekdayOf(d).slice(0, 3)} ${d} ${localClock(at, tester.timeZone)}`;
  };
  return events.map((e) => `${stamp(e.at)}: ${e.kind} — ${e.note ?? ""}`).join("\n");
}
