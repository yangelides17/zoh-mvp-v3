import { and, desc, eq } from "drizzle-orm";
import { listGuidance } from "../coaching/guidance.js";
import { coachingHistory } from "../coaching/history.js";
import type { Db } from "../db/client.js";
import { plans, type CoachingChange, type CoachingGuidance, type ConsoleMessage, type MemoryV2Entry, type Plan, type Tester } from "../db/schema.js";
import { ensureV2RequiredPages, getV2Entries } from "../memory/v2-store.js";
import { NOTE_DAYS, notesForCoach } from "./requests.js";

/** #158: everything that shapes how ZOH coaches one tester, on one card. */
export interface CoachingCard {
  guidance: CoachingGuidance[];
  /** Their style requests (stated preferences): notes on the Coaching page whose text matches a texted note, or filed from what they said. */
  style: { fact: MemoryV2Entry; texted: boolean }[];
  learned: MemoryV2Entry[];
  /** The founders' notes the coach reads right now, and when each drops off at the latest. */
  notes: { note: ConsoleMessage; dropsOff: Date }[];
  /** Their saved plan (the newest locked version of their focus goal). */
  plan?: Plan;
  quiet: { start: string; end: string; chosen: boolean };
  history: CoachingChange[];
}

export async function coachingCard(db: Db, tester: Tester, now: Date): Promise<CoachingCard> {
  // v2: the Coaching page holds all preference entries as notes.
  const { coaching } = await ensureV2RequiredPages(db, tester, now);
  const entries = (await getV2Entries(db, coaching.id)).filter((e) => e.type === "note" && e.status === "current");
  const texted = new Set(tester.styleNotes.split(";").map((n) => n.trim().toLowerCase()).filter(Boolean));
  // Style (stated): entries whose text matches a styleNotes entry. Learned: entries with an origin of "inferred".
  const style = entries.filter((e) => e.origin === "stated").map((fact) => ({ fact, texted: texted.has(fact.text.trim().toLowerCase()) }));
  const learned = entries.filter((e) => e.origin === "inferred");
  const [plan] = tester.goalSlug
    ? await db
        .select()
        .from(plans)
        .where(and(eq(plans.testerId, tester.id), eq(plans.goalSlug, tester.goalSlug), eq(plans.status, "locked")))
        .orderBy(desc(plans.version))
        .limit(1)
    : [];
  return {
    guidance: await listGuidance(db, tester.id),
    style,
    learned,
    notes: (await notesForCoach(db, tester, now)).map((note) => ({ note, dropsOff: new Date(note.createdAt.getTime() + NOTE_DAYS * 86_400_000) })),
    plan,
    quiet: { start: tester.quietHoursStart, end: tester.quietHoursEnd, chosen: tester.quietHoursChosen },
    history: await coachingHistory(db, tester.id),
  };
}
