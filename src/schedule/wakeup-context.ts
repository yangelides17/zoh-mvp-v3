/**
 * #261 PR 2, trimmed in #311: what's new for a planned text since the planner last reviewed it.
 * #443: step neighbourhood — the step, rhythm, commitment, milestone, goal view, and
 * targeted search for step-linked wake-ups.
 */

import { and, asc, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  memoryPages,
  scheduleEvents,
  schedulePointers,
  type ScheduleEntry,
  type Tester,
} from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { localClock, serviceDate, weekdayOf } from "../time.js";
import { entryRef, pageRef } from "../memory/store.js";

/** Events on the entry since it was reviewed, one per line; undefined when nothing's new. */
export async function newSincePlanned(db: Db, tester: Pick<Tester, "timeZone">, entry: ScheduleEntry): Promise<string | undefined> {
  const events = await db
    .select()
    .from(scheduleEvents)
    .where(and(eq(scheduleEvents.entryId, entry.id), gt(scheduleEvents.at, entry.reviewedAt ?? entry.createdAt)))
    .orderBy(asc(scheduleEvents.at));
  if (!events.length) return undefined;
  const stamp = (at: Date) => {
    const d = localDate(at, tester.timeZone);
    return `${weekdayOf(d).slice(0, 3)} ${d} ${localClock(at, tester.timeZone)}`;
  };
  return events.map((e) => `${stamp(e.at)}: ${e.kind} — ${e.note ?? ""}`).join("\n");
}

/**
 * #443 §12.4: step neighbourhood for a step-linked wake-up.
 * Returns null when the entry has no step pointer.
 */
export async function buildStepNeighbourhood(
  db: Db,
  tester: Pick<Tester, "id" | "timeZone">,
  entry: ScheduleEntry,
): Promise<string | null> {
  // Find step pointer on this entry
  const pointers = await db.select().from(schedulePointers).where(eq(schedulePointers.entryId, entry.id));
  const stepPtr = pointers.find((p) => p.kind === "memory_entry");
  if (!stepPtr) return null;

  // Resolve the step entry by prefix
  const prefix = stepPtr.ref;
  const [stepRow] = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(eq(memoryEntries.type, "step"), eq(memoryEntries.testerId, tester.id)))
    .then((rows) => rows.filter((r) => r.entry.id.startsWith(prefix)));
  if (!stepRow) return null;

  const lines: string[] = [];
  lines.push(`Step [${entryRef(stepRow.entry.id)}]: ${stepRow.entry.text} — ${stepRow.detail.period ?? "day"} ${stepRow.entry.when ?? ""}`);

  // Rhythm version text
  if (stepRow.detail.rhythmVersionId) {
    const [rhythm] = await db.select({ text: memoryEntries.text }).from(memoryEntries)
      .where(eq(memoryEntries.id, stepRow.detail.rhythmVersionId)).limit(1);
    if (rhythm) lines.push(`Rhythm: ${rhythm.text}`);
  }

  // Commitment
  if (stepRow.detail.commitmentId) {
    const [commitment] = await db.select({ text: memoryEntries.text, id: memoryEntries.id }).from(memoryEntries)
      .where(eq(memoryEntries.id, stepRow.detail.commitmentId)).limit(1);
    if (commitment) lines.push(`Commitment [${entryRef(commitment.id)}]: ${commitment.text}`);
  }

  // Current milestone
  if (stepRow.detail.commitmentId) {
    const { getCurrentMilestone } = await import("../memory/milestone-tools.js");
    const ms = await getCurrentMilestone(db, stepRow.detail.commitmentId);
    if (ms) {
      const datePart = ms.detail.byDate ? ` by ${ms.detail.byDate}` : "";
      lines.push(`Current milestone [${entryRef(ms.entry.id)}]: ${ms.entry.text}${datePart}`);
    }
  }

  // Goal page view (title, about, summary)
  const [goalPage] = await db.select().from(memoryPages).where(eq(memoryPages.id, stepRow.entry.pageId)).limit(1);
  if (goalPage) {
    lines.push(`Goal [${pageRef(goalPage.id)}]: ${goalPage.title} — ${goalPage.status}`);
    if (goalPage.about) lines.push(`About: ${goalPage.about}`);
  }

  // Parent topic (area page)
  if (goalPage?.parentId) {
    const [parent] = await db.select({ title: memoryPages.title, about: memoryPages.about }).from(memoryPages)
      .where(eq(memoryPages.id, goalPage.parentId)).limit(1);
    if (parent) lines.push(`Topic: ${parent.title}${parent.about ? ` — ${parent.about}` : ""}`);
  }

  // Sibling goals (other active goals, one line each, up to 2)
  if (goalPage?.parentId) {
    const siblings = await db.select({ id: memoryPages.id, title: memoryPages.title, status: memoryPages.status }).from(memoryPages)
      .where(and(eq(memoryPages.parentId, goalPage.parentId), eq(memoryPages.kind, "goal")))
      .then((rows) => rows.filter((r) => r.id !== goalPage.id && r.status === "active").slice(0, 2));
    if (siblings.length > 0) {
      lines.push(`Other goals: ${siblings.map((s) => `${s.title} [${pageRef(s.id)}]`).join(", ")}`);
    }
  }

  // Targeted search on step text (up to 5 results)
  try {
    const { searchMemory } = await import("../memory/writer.js");
    const results = await searchMemory(db, { id: tester.id } as Tester, stepRow.entry.text, 5);
    if (results.length > 0) {
      lines.push(`Related: ${results.map((r) => `${r.text.slice(0, 80)}`).join("; ")}`);
    }
  } catch {
    // Non-fatal: search not available
  }

  return lines.join("\n");
}
