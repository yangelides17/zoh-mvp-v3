import { and, eq, sql } from "drizzle-orm";
import { listGuidance } from "../coaching/guidance.js";
import { coachingHistory } from "../coaching/history.js";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryEntryAccountability, type CoachingChange, type CoachingGuidance, type ConsoleMessage, type MemoryEntry, type Tester } from "../db/schema.js";
import { ensureRequiredPages, getEntries } from "../memory/store.js";
import { NOTE_DAYS, notesForCoach } from "./requests.js";

/** #465 N14: an open commitment with its rhythms, as shown on the coaching card. */
export interface CommitmentSummary {
  text: string;
  rhythms: string[];
}

/** #158: everything that shapes how ZOH coaches one tester, on one card. */
export interface CoachingCard {
  guidance: CoachingGuidance[];
  /** Their style requests (stated preferences): notes on the Coaching page whose text matches a texted note, or filed from what they said. */
  style: { fact: MemoryEntry; texted: boolean }[];
  learned: MemoryEntry[];
  /** The founders' notes the coach reads right now, and when each drops off at the latest. */
  notes: { note: ConsoleMessage; dropsOff: Date }[];
  /** #465 N14: open commitments with their rhythms, replacing the old locked plan. */
  commitments: CommitmentSummary[];
  quiet: { start: string; end: string; chosen: boolean };
  history: CoachingChange[];
}

export async function coachingCard(db: Db, tester: Tester, now: Date): Promise<CoachingCard> {
  // v2: the Coaching page holds all preference entries as notes.
  const { coaching } = await ensureRequiredPages(db, tester, now);
  const entries = (await getEntries(db, coaching.id)).filter((e) => e.type === "note" && e.status === "current");
  // #410: stated vs learned distinguished by origin, not by matching styleNotes.
  const style = entries.filter((e) => e.origin === "stated").map((fact) => ({ fact, texted: true }));
  const learned = entries.filter((e) => e.origin === "inferred");

  // #465 N14: open commitments with their rhythms replace the old locked plan.
  const openCommitments = await db
    .select({ text: memoryEntries.text, id: memoryEntries.id })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
  const commitments: CommitmentSummary[] = [];
  for (const c of openCommitments) {
    // Rhythms have status "open" and link through servesCommitments (a text[] that includes the commitment id).
    const rhythms = await db
      .select({ text: memoryEntries.text })
      .from(memoryEntries)
      .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
      .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open"), sql`${c.id} = ANY(${memoryEntryAccountability.servesCommitments})`));
    commitments.push({ text: c.text, rhythms: rhythms.map((r) => r.text) });
  }

  return {
    guidance: await listGuidance(db, tester.id),
    style,
    learned,
    notes: (await notesForCoach(db, tester, now)).map((note) => ({ note, dropsOff: new Date(note.createdAt.getTime() + NOTE_DAYS * 86_400_000) })),
    commitments,
    quiet: { start: tester.quietHoursStart, end: tester.quietHoursEnd, chosen: tester.quietHoursChosen },
    history: await coachingHistory(db, tester.id),
  };
}
