import { and, eq, sql, type AnyColumn } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  DEFAULT_QUIET_HOURS,
  coachingChanges,
  coachingGuidance,
  consoleMessages,
  flags,
  jumps,
  maintenanceCheckins,
  memoryForgotten,
  messages,
  onboardingCalls,
  pauses,
  personNotes,
  stepDesigns,
  planInputs,
  plans,
  rules,
  scheduleEntries,
  scheduleEvents,
  stepDays,
  takeaways,
  suggestions,
  testerGoals,
  testers,
  type NewTester,
  type Tester,
} from "../db/schema.js";
import { guessTimeZone } from "./area-codes.js";
import { copyRulesForTester } from "../schedule/seed.js";

/** Fields the app or the coach may change on a tester. */
export type TesterPatch = Partial<
  Pick<
    NewTester,
    | "name"
    | "phase"
    | "goalSlug"
    | "timeZone"
    | "timeZoneStatus"
    | "clockOffsetMs"
    | "quietHoursStart"
    | "quietHoursEnd"
    | "quietHoursChosen"
    | "quietHoursAskedFor"
    | "plannerExtras"
    | "styleNotes"
    | "isTestUser"
    | "stoppedAt"
    | "autoTextsPausedAt"
    | "contextStartedAt"
    | "memorySince"
    | "memoryThrough"
    | "route"
    | "loadedCheckpoint"
    | "loadedAt"
    | "reviewQueuedAt"
  >
>;

/**
 * The tester for an allowed number, created on their first text (which is their consent), waiting for their
 * onboarding call (#282). `isTestUser` follows DEV_NUMBERS, so adding or removing a dev number takes effect on
 * their next text.
 */
export async function getOrCreateTester(
  db: Db,
  phone: string,
  opts: { firstTextAt: Date; isTestUser: boolean },
): Promise<Tester> {
  const { timeZone, status } = guessTimeZone(phone);
  await db
    .insert(testers)
    .values({
      phone,
      phase: "call",
      timeZone,
      timeZoneStatus: status,
      isTestUser: opts.isTestUser,
      consentAt: opts.firstTextAt,
      contextStartedAt: opts.firstTextAt,
    })
    .onConflictDoNothing({ target: testers.phone });
  const tester = await getTesterByPhone(db, phone);
  if (!tester) throw new Error("getOrCreateTester found no row after insert");
  // #261: copy rule defaults for a new tester (idempotent: skips rules they already have).
  await copyRulesForTester(db, tester.id);
  if (tester.isTestUser !== opts.isTestUser) return updateTester(db, tester.id, { isTestUser: opts.isTestUser });
  return tester;
}

export async function getTesterByPhone(db: Db, phone: string): Promise<Tester | undefined> {
  const rows = await db.select().from(testers).where(eq(testers.phone, phone)).limit(1);
  return rows[0];
}

export async function getTester(db: Db, id: string): Promise<Tester | undefined> {
  const rows = await db.select().from(testers).where(eq(testers.id, id)).limit(1);
  return rows[0];
}

/** The longest name the coach (save_name) or a founder (the console) can save. */
export const NAME_MAX = 60;

export async function updateTester(db: Db, id: string, patch: TesterPatch): Promise<Tester> {
  const rows = await db
    .update(testers)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(testers.id, id))
    .returning();
  const tester = rows[0];
  if (!tester) throw new Error("updateTester found no row");
  return tester;
}

/**
 * Dev-account "reset": back to a brand-new tester whose context starts at `at`.
 * Messages, flags, suggestions and the console thread stay in the database; plan inputs, plans, goals,
 * check-ins, step days, takeaways and memory are deleted (the old nudges table is no longer written; #325 drops it). A jumped clock (#14) goes back to real time,
 * and what stays moves back with it, so nothing is left in the future.
 */
export async function resetTester(db: Db, tester: Tester, at: Date): Promise<Tester> {
  const moved = tester.clockOffsetMs;
  if (moved) await moveHistoryBack(db, tester, moved);
  const { timeZone, status } = guessTimeZone(tester.phone);
  // #158: a fresh start: the team's guidance and its history go too.
  await db.delete(coachingGuidance).where(eq(coachingGuidance.testerId, tester.id));
  await db.delete(coachingChanges).where(eq(coachingChanges.testerId, tester.id));
  await db.delete(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id));
  await db.delete(planInputs).where(eq(planInputs.testerId, tester.id));
  await db.delete(testerGoals).where(eq(testerGoals.testerId, tester.id));
  await db.delete(maintenanceCheckins).where(eq(maintenanceCheckins.testerId, tester.id));
  await db.delete(stepDays).where(eq(stepDays.testerId, tester.id));
  await db.delete(takeaways).where(eq(takeaways.testerId, tester.id));
  await db.delete(pauses).where(eq(pauses.testerId, tester.id));
  await db.delete(plans).where(eq(plans.testerId, tester.id));
  // #311: the person notes start again after their first night back.
  await db.delete(personNotes).where(eq(personNotes.testerId, tester.id));
  // #312: the step designer's log goes with the step days it was about.
  await db.delete(stepDesigns).where(eq(stepDesigns.testerId, tester.id));
  // #282: back to waiting for a call, so the onboarding call can be rehearsed from the start.
  await db.delete(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
  // #465 X11: delete all memory (pages, entries, daily summaries, links) so a re-migration starts clean.
  // Lazy import to avoid circular dependency (store.ts → coach-tools → tools → testers).
  const { deleteMemory } = await import("../memory/store.js");
  await deleteMemory(db, tester.id);
  // #320: cancel all pending schedule entries.
  const pending = await db
    .update(scheduleEntries)
    .set({ status: "cancelled", outcome: "tester reset", updatedAt: at })
    .where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.status, "pending")))
    .returning({ id: scheduleEntries.id });
  for (const row of pending) {
    await db.insert(scheduleEvents).values({ entryId: row.id, at, kind: "cancelled", by: "system", note: "tester reset" });
  }
  // #366: the texts they turned off or retimed go back to the defaults, like the rest of a fresh start.
  await db.delete(rules).where(eq(rules.testerId, tester.id));
  await copyRulesForTester(db, tester.id);
  return updateTester(db, tester.id, {
    plannerExtras: true,
    name: null,
    phase: "call",
    goalSlug: null,
    timeZone,
    timeZoneStatus: status,
    quietHoursStart: DEFAULT_QUIET_HOURS.start,
    quietHoursEnd: DEFAULT_QUIET_HOURS.end,
    styleNotes: "",
    stoppedAt: null,
    autoTextsPausedAt: null,
    contextStartedAt: new Date(at.getTime() - moved),
    clockOffsetMs: 0,
  });
}

/** Moves every kept timestamp of a jumped tester back by `ms`, their jumps' clock times included. */
async function moveHistoryBack(db: Db, tester: Tester, ms: number): Promise<void> {
  const back = (column: AnyColumn) => sql`${column} - interval '${sql.raw(String(Math.trunc(ms)))} milliseconds'`;
  await db
    .update(messages)
    .set({ sentAt: back(messages.sentAt), createdAt: back(messages.createdAt), updatedAt: back(messages.updatedAt), mediaDeletedAt: back(messages.mediaDeletedAt) })
    .where(eq(messages.contactNumber, tester.phone));
  await db.update(flags).set({ createdAt: back(flags.createdAt) }).where(eq(flags.testerId, tester.id));
  await db
    .update(suggestions)
    .set({
      decidedAt: back(suggestions.decidedAt),
      deliveredAt: back(suggestions.deliveredAt),
      outcomeAt: back(suggestions.outcomeAt),
      createdAt: back(suggestions.createdAt),
      updatedAt: back(suggestions.updatedAt),
    })
    .where(eq(suggestions.testerId, tester.id));
  await db
    .update(consoleMessages)
    .set({
      dueAt: back(consoleMessages.dueAt),
      expiresAt: back(consoleMessages.expiresAt),
      doneAt: back(consoleMessages.doneAt),
      answeredAt: back(consoleMessages.answeredAt),
      seenAt: back(consoleMessages.seenAt),
      createdAt: back(consoleMessages.createdAt),
    })
    .where(eq(consoleMessages.testerId, tester.id));
  await db.update(jumps).set({ fromAt: back(jumps.fromAt), toAt: back(jumps.toAt) }).where(eq(jumps.testerId, tester.id));
}
