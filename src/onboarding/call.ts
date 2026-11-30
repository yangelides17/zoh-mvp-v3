import { asc, eq, max } from "drizzle-orm";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { goals, onboardingCalls, plans, PROOF_METHODS, stepDays, testers, WEEKDAYS, type CallBox, type OnboardingCall, type Tester } from "../db/schema.js";
import { safeError } from "../errors.js";
import type { MediaStore } from "../media/storage.js";
import { localClock } from "../time.js";
import { setFocusGoal } from "../testers/goals.js";
import { updateTester } from "../testers/testers.js";
import type { RecordingTranscriber } from "../transcription/recordings.js";
import type { Logger } from "../pipeline/inbound.js";

// Kept free of the coach and pipeline modules: the coach's tools and state import this one.
const localDate = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/**
 * #282: the onboarding call. A founder uploads recording 1 (everything before ZOH joins) and confirms the goal and
 * first step in the box, in either order: confirming never waits on the recording. Gemini transcribes it, then
 * Claude writes the call notes ZOH reads from then on and suggests the box's fields. Confirming starts the tester
 * on a first plan whose day 1 is the first step, and the onboarding hold: ZOH starts no text but the first step
 * until their plan is locked by text (#283).
 */

export const BOX_FIELDS = ["goalSlug", "step", "minutes", "timeZone", "proof", "notes"] as const satisfies readonly (keyof CallBox)[];

export async function getCall(db: Db, testerId: string): Promise<OnboardingCall | undefined> {
  const [row] = await db.select().from(onboardingCalls).where(eq(onboardingCalls.testerId, testerId));
  return row;
}

/** Confirmed and their plan not locked by text yet: ZOH starts no text but the first step. */
export const holdOn = (call: Pick<OnboardingCall, "confirmedAt" | "planLockedAt"> | undefined): boolean => !!call?.confirmedAt && !call.planLockedAt;

export async function callHold(db: Db, testerId: string): Promise<boolean> {
  return holdOn(await getCall(db, testerId));
}

async function upsertCall(db: Db, testerId: string, set: Partial<typeof onboardingCalls.$inferInsert>, at: Date): Promise<OnboardingCall> {
  const [row] = await db
    .insert(onboardingCalls)
    .values({ testerId, ...set, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({ target: onboardingCalls.testerId, set: { ...set, updatedAt: at } })
    .returning();
  return row!;
}

/** ZOH's suggestions fill only the fields a founder hasn't touched (or left empty), and never after confirming. */
export function mergeSuggestions(call: Pick<OnboardingCall, "box" | "touched" | "confirmedAt">, suggested: CallBox): CallBox {
  if (call.confirmedAt) return call.box;
  const box: CallBox = { ...call.box };
  for (const field of BOX_FIELDS) {
    const value = suggested[field];
    if (value === undefined || call.touched.includes(field)) continue;
    (box as Record<string, unknown>)[field] = value;
  }
  return box;
}

/** A founder's edit of the box: the fields they sent are theirs from now on. */
export async function saveBox(db: Db, testerId: string, edit: CallBox, at: Date): Promise<OnboardingCall | string> {
  const call = await getCall(db, testerId);
  if (call?.confirmedAt) return "Already confirmed.";
  const fields = BOX_FIELDS.filter((f) => f in edit);
  const touched = [...new Set([...(call?.touched ?? []), ...fields])];
  return upsertCall(db, testerId, { box: { ...(call?.box ?? {}), ...edit }, touched }, at);
}

/** A new recording 1 replaces any earlier one: its transcript and notes start over. */
export async function saveRecording(db: Db, media: MediaStore, testerId: string, file: { bytes: Uint8Array; contentType: string }, key: string, at: Date): Promise<OnboardingCall> {
  await media.put(key, file.bytes, file.contentType);
  return upsertCall(
    db,
    testerId,
    { recordingKey: key, recordingType: file.contentType, recordingStatus: "uploaded", recordingDetail: null, transcript: null, notes: null, suggested: null, transcribeStartedAt: null, transcribeFinishedAt: null },
    at,
  );
}

export interface RecordingDeps {
  db: Db;
  media: MediaStore;
  transcriber: RecordingTranscriber;
  /** Writes the call notes and the box's suggestions. */
  model: ClaudeModel;
  log: Logger;
  now?: () => Date;
}

/** Transcribes recording 1, then writes the call notes and suggestions. Never throws: a failure is saved on the row. */
export async function processRecording(deps: RecordingDeps, testerId: string): Promise<void> {
  const { db } = deps;
  const clock = deps.now ?? (() => new Date());
  const call = await getCall(db, testerId);
  if (!call?.recordingKey) return;
  const key = call.recordingKey;
  const [tester] = await db.select({ name: testers.name }).from(testers).where(eq(testers.id, testerId));
  // A newer upload replaced this one meanwhile: its own run carries on.
  const stillThisOne = async () => (await getCall(db, testerId))?.recordingKey === key;
  const set = async (values: Partial<typeof onboardingCalls.$inferInsert>) => {
    if (await stillThisOne()) await db.update(onboardingCalls).set({ ...values, updatedAt: clock() }).where(eq(onboardingCalls.testerId, testerId));
  };
  try {
    const object = await deps.media.get(key);
    if (!object) throw new Error("the recording isn't in storage");
    await set({ recordingStatus: "transcribing", recordingDetail: null, transcribeStartedAt: clock() });
    const transcript = await deps.transcriber.transcribe(object.bytes, (done, total) => {
      void set({ recordingDetail: `${done} of ${total} part${total === 1 ? "" : "s"} done` });
    });
    await set({ recordingStatus: "summarizing", recordingDetail: null, transcript, transcribeFinishedAt: clock() });
    const goalRows = await db.select().from(goals).orderBy(asc(goals.sortOrder));
    const { notes, suggested } = await writeNotes(deps.model, transcript, goalRows, tester?.name ?? undefined);
    if (!(await stillThisOne())) return;
    const fresh = (await getCall(db, testerId))!;
    await set({ recordingStatus: "ready", notes, suggested, box: mergeSuggestions(fresh, suggested) });
  } catch (err) {
    deps.log.error({ testerId, err: safeError(err) }, "Onboarding call recording failed");
    await set({ recordingStatus: "failed", recordingDetail: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
  }
}

export const NOTES_INSTRUCTIONS = `You read the transcript of the first part of an onboarding call between a founder of ZOH (a texting coach) and a new person. Speakers are labeled; the founder is the one asking about the person. ZOH joins by text right after this part and must never ask what was already covered, so keep every detail.

Write JSON only, with these keys:
notes: detailed call notes for the coach, in plain short lines grouped under these labels: Who they are; Their goal and why it matters to them; What's in the way; What they've tried; How they learn best; Limits (time, money, health, anything to work around); Their week (when they're free, routines); The first step agreed on the call (what, how long, how they'll show it); Anything else personal they shared. Their own words where they matter. Only what was said: write "not discussed" under a label nothing covers. Never invent.
goalSlug: the one starter goal (from the list given) that fits what they want to work on, or omit if unclear.
step: the first step agreed on the call, fully defined (what, how much), or omit if none was agreed.
minutes: how long that step takes, as a number, or omit.
timeZone: their IANA time zone if they said where they live (America/Chicago for Dallas), or omit.
proof: how they'll show the step (one of: ${PROOF_METHODS.join(", ")}), or omit.
note: one or two lines for the coach's first text: the detail from the call most worth building on.`;

/** One Claude call: the call notes and the box's suggestions. */
export async function writeNotes(model: ClaudeModel, transcript: string, goalRows: { slug: string; title: string }[], name?: string): Promise<{ notes: string; suggested: CallBox }> {
  const goalsList = goalRows.map((g) => `${g.slug}: ${g.title}`).join("\n");
  const response = await model.create({
    system: [{ type: "text", text: NOTES_INSTRUCTIONS }],
    messages: [{ role: "user", content: [{ type: "text", text: `Starter goals:\n${goalsList}\n\n${name ? `Their name: ${name}\n\n` : ""}TRANSCRIPT\n${transcript}` }] }],
    tools: [],
  });
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) throw new Error("the call notes came back empty");
  const raw = JSON.parse(json) as Record<string, unknown>;
  const notes = typeof raw.notes === "string" ? raw.notes.trim() : Array.isArray(raw.notes) ? raw.notes.join("\n") : "";
  if (!notes) throw new Error("the call notes came back empty");
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const suggested: CallBox = {};
  const slug = str(raw.goalSlug);
  if (slug && goalRows.some((g) => g.slug === slug)) suggested.goalSlug = slug;
  const step = str(raw.step);
  if (step) suggested.step = step;
  const minutes = typeof raw.minutes === "number" ? Math.round(raw.minutes) : Number.parseInt(String(raw.minutes ?? ""), 10);
  if (Number.isFinite(minutes) && minutes > 0) suggested.minutes = minutes;
  const zone = str(raw.timeZone);
  if (zone && validZone(zone)) suggested.timeZone = zone;
  const proof = str(raw.proof);
  if (proof && (PROOF_METHODS as readonly string[]).includes(proof)) suggested.proof = proof as CallBox["proof"];
  const note = str(raw.note);
  if (note) suggested.notes = note;
  return { notes, suggested };
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A founder's Confirm: their goal and time zone, a first plan locked with the first step as today's (every day at
 * this time to start; settled by text in #283), and the hold. The first-step text is the caller's to send.
 */
export async function confirmCall(db: Db, tester: Tester, founder: string, at: Date): Promise<Tester | string> {
  const call = await getCall(db, tester.id);
  if (call?.confirmedAt) return "Already confirmed.";
  if (tester.phase !== "call") return "They're not waiting for an onboarding call.";
  const box = call?.box ?? {};
  const step = box.step?.trim();
  if (!box.goalSlug) return "Pick their goal first.";
  if (!step) return "Write their first step first.";
  const [goal] = await db.select().from(goals).where(eq(goals.slug, box.goalSlug));
  if (!goal) return "That goal isn't on the list.";
  const timeZone = box.timeZone && validZone(box.timeZone) ? box.timeZone : tester.timeZone;
  const today = localDate(at, timeZone);
  // All or nothing: a half-done confirm would read "Already confirmed" while they still wait, with no first step.
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ v: max(plans.version) }).from(plans).where(eq(plans.testerId, tester.id));
    const [plan] = await tx
      .insert(plans)
      .values({
        testerId: tester.id,
        goalSlug: goal.slug,
        status: "locked",
        version: (row?.v ?? 0) + 1,
        step,
        stepTime: localClock(at, timeZone),
        days: [...WEEKDAYS],
        proof: box.proof ?? "photo",
        reason: "Agreed on the onboarding call",
        minutes: box.minutes ?? null,
        startDate: today,
        lockedAt: at,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    // Locking is their yes to day 1's step, as when a plan locks by text.
    await tx.insert(stepDays).values({ testerId: tester.id, date: today, step, stepKind: "first", planId: plan!.id, agreedAt: at, updatedAt: at });
    await setFocusGoal(tx, tester.id, goal.slug, at, "remove");
    await upsertCall(tx, tester.id, { confirmedAt: at, confirmedBy: founder }, at);
    return updateTester(tx, tester.id, { phase: "active", goalSlug: goal.slug, timeZone, timeZoneStatus: box.timeZone ? "confirmed" : tester.timeZoneStatus });
  });
}

/** #283: their plan locked by text: the hold lifts and ZOH's regular texts start. */
export async function endHold(db: Db, testerId: string, at: Date): Promise<void> {
  await db.update(onboardingCalls).set({ planLockedAt: at, updatedAt: at }).where(eq(onboardingCalls.testerId, testerId));
}
