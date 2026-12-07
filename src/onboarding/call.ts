import { and, asc, desc, eq, gte, max } from "drizzle-orm";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { goals, messages, onboardingCalls, plans, PROOF_METHODS, stepDays, testers, WEEKDAYS, type CallBox, type OnboardingCall, type Plan, type Tester } from "../db/schema.js";
import { safeError } from "../errors.js";
import type { MediaStore } from "../media/storage.js";
import { localClock } from "../time.js";
import { setFocusGoal } from "../testers/goals.js";
import { updateTester } from "../testers/testers.js";
import { isStepDay, nextStepDay } from "../tracker/plan.js";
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

/** Onboarding is open (the console's Onboarding tab shows) from a new number's call until the summary card is approved. */
export const onboardingOpen = (tester: Pick<Tester, "phase">, call: OnboardingCall | undefined): boolean =>
  !call?.cardApprovedAt && (tester.phase === "call" || !!call?.confirmedAt);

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

/** Recording 1 (before ZOH joins) or #284's recording 2 (from bringing ZOH in to the end of the call). */
export type Which = 1 | 2;

/** Each recording's columns: the same steps (stored, transcribed, read), side by side on the row. */
const COLUMNS = {
  1: { key: "recordingKey", type: "recordingType", status: "recordingStatus", detail: "recordingDetail", started: "transcribeStartedAt", finished: "transcribeFinishedAt", transcript: "transcript" },
  2: { key: "rec2Key", type: "rec2Type", status: "rec2Status", detail: "rec2Detail", started: "rec2StartedAt", finished: "rec2FinishedAt", transcript: "rec2Transcript" },
} as const satisfies Record<Which, Record<string, keyof OnboardingCall>>;

/** A recording's columns read off a row. */
export function recording(call: OnboardingCall, which: Which) {
  const c = COLUMNS[which];
  return { key: call[c.key], status: call[c.status], detail: call[c.detail], startedAt: call[c.started], finishedAt: call[c.finished], transcript: call[c.transcript] };
}

/** A new recording replaces any earlier one: its transcript and what was read from it start over. */
export async function saveRecording(db: Db, media: MediaStore, testerId: string, file: { bytes: Uint8Array; contentType: string }, key: string, at: Date, which: Which = 1): Promise<OnboardingCall> {
  await media.put(key, file.bytes, file.contentType);
  const c = COLUMNS[which];
  const fresh = { [c.key]: key, [c.type]: file.contentType, [c.status]: "uploaded", [c.detail]: null, [c.transcript]: null, [c.started]: null, [c.finished]: null };
  return upsertCall(db, testerId, which === 1 ? { ...fresh, notes: null, suggested: null } : { ...fresh, rec2Summary: null }, at);
}

export interface RecordingDeps {
  db: Db;
  media: MediaStore;
  transcriber: RecordingTranscriber;
  /** Writes the call notes and the box's suggestions (recording 1), recording 2's summary and the card. */
  model: ClaudeModel;
  log: Logger;
  now?: () => Date;
}

/**
 * Transcribes a recording, then reads it: recording 1 into the call notes and suggestions; recording 2 into its
 * summary (the caller then makes the card, #284, so a card failure isn't the recording's). Never throws: a failure is saved.
 */
export async function processRecording(deps: RecordingDeps, testerId: string, which: Which = 1): Promise<void> {
  const { db } = deps;
  const clock = deps.now ?? (() => new Date());
  const c = COLUMNS[which];
  const call = await getCall(db, testerId);
  const key = call?.[c.key];
  if (!key) return;
  const [tester] = await db.select({ name: testers.name }).from(testers).where(eq(testers.id, testerId));
  // A newer upload replaced this one meanwhile: its own run carries on.
  const stillThisOne = async () => (await getCall(db, testerId))?.[c.key] === key;
  const set = async (values: Partial<typeof onboardingCalls.$inferInsert>) => {
    if (await stillThisOne()) await db.update(onboardingCalls).set({ ...values, updatedAt: clock() }).where(eq(onboardingCalls.testerId, testerId));
  };
  try {
    const object = await deps.media.get(key);
    if (!object) throw new Error("the recording isn't in storage");
    await set({ [c.status]: "transcribing", [c.detail]: null, [c.started]: clock() });
    const transcript = await deps.transcriber.transcribe(object.bytes, (done, total) => {
      void set({ [c.detail]: `${done} of ${total} part${total === 1 ? "" : "s"} done` });
    });
    await set({ [c.status]: "summarizing", [c.detail]: null, [c.transcript]: transcript, [c.finished]: clock() });
    if (which === 2) {
      const summary = await writeRecording2Summary(deps.model, transcript, tester?.name ?? undefined);
      if (!(await stillThisOne())) return;
      await set({ rec2Status: "ready", rec2Summary: summary });
      return;
    }
    const goalRows = await db.select().from(goals).orderBy(asc(goals.sortOrder));
    const { notes, suggested } = await writeNotes(deps.model, transcript, goalRows, tester?.name ?? undefined);
    if (!(await stillThisOne())) return;
    const fresh = (await getCall(db, testerId))!;
    await set({ recordingStatus: "ready", notes, suggested, box: mergeSuggestions(fresh, suggested) });
  } catch (err) {
    deps.log.error({ testerId, which, err: safeError(err) }, "Onboarding call recording failed");
    await set({ [c.status]: "failed", [c.detail]: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
  }
}

const textOf = (response: Awaited<ReturnType<ClaudeModel["create"]>>) =>
  response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();

export const RECORDING_2_INSTRUCTIONS = `You read the transcript of the second part of an onboarding call between a founder of ZOH (a texting coach) and a new person: from when ZOH joined by text to the end of the call. Speakers are labeled; the founder is the one asking about the person. Write a short summary for the founders in plain lines: what happened, anything new the person said about themselves, their goal or their week, and anything they said about ZOH or the onboarding. Only what was said; never invent. No preamble.`;

async function writeRecording2Summary(model: ClaudeModel, transcript: string, name?: string): Promise<string> {
  const response = await model.create({
    system: [{ type: "text", text: RECORDING_2_INSTRUCTIONS }],
    messages: [{ role: "user", content: [{ type: "text", text: `${name ? `Their name: ${name}\n\n` : ""}TRANSCRIPT\n${transcript}` }] }],
    tools: [],
  });
  const summary = textOf(response);
  if (!summary) throw new Error("the summary came back empty");
  return summary;
}

/** The heading the card ends with: what's under it is deleted from memory, never filed. */
export const NOT_TRUE = "Not true:";

export const CARD_INSTRUCTIONS = `You write the summary card of one person's onboarding with ZOH (a texting coach), for the two founders to check and approve. Approving it decides what goes into the person's long-term memory. You get the transcript of recording 1 (the call before ZOH joined), recording 2 if there is one (the rest of the call), and every text since ZOH joined. Speakers in the transcripts are labeled; the founder is the one asking about the person.

Write plain text only (no markdown symbols), one fact or point per line, in exactly these four parts, each starting with its heading on its own line:
Summary: a few lines on how the onboarding went.
What we learned: their goal and why it matters, their life and work, people they mentioned, places, their schedule and limits, what's in the way, what they've tried, how they learn best, and anything else that matters for coaching them.
Their feedback: what they said about ZOH and about the onboarding itself (the call, the texts, the flow), in their words where they matter. Write "none given" if they said nothing.
The plan: the plan as agreed (the step, when, how long, which days, how they'll show it) and the next step.
Only what they said or agreed to; the founders' own words are context, not facts about the person. Never invent. End with the line "${NOT_TRUE}" and nothing under it.`;

/** #284: the card from both transcripts and every text since the first step. Replaces any card not yet approved. */
export async function makeCard(deps: Pick<RecordingDeps, "db" | "model" | "now">, testerId: string, at: Date): Promise<OnboardingCall | string> {
  const { db } = deps;
  const call = await getCall(db, testerId);
  if (!call?.planLockedAt) return "The card comes once their plan is locked.";
  if (call.cardApprovedAt) return "Already approved.";
  const [tester] = await db.select().from(testers).where(eq(testers.id, testerId));
  const since = call.confirmedAt ?? call.createdAt;
  const texts = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester!.phone), gte(messages.createdAt, since)))
    .orderBy(asc(messages.createdAt));
  const lines = texts.map((m) => `${m.direction === "inbound" ? "Them" : "ZOH"}: ${m.content || m.description || m.transcript || "(media)"}`);
  const material = [
    `Their name: ${tester!.name ?? "not given"}`,
    `RECORDING 1 (before ZOH joined)\n${call.transcript ?? "(not uploaded)"}`,
    `RECORDING 2 (after ZOH joined)\n${call.rec2Transcript ?? "(none: the founders said nothing useful happened off the texts)"}`,
    `TEXTS SINCE ZOH JOINED\n${lines.join("\n") || "(none)"}`,
  ].join("\n\n");
  const response = await deps.model.create({ system: [{ type: "text", text: CARD_INSTRUCTIONS }], messages: [{ role: "user", content: [{ type: "text", text: material }] }], tools: [] });
  let card = textOf(response);
  if (!card) return "The card came back empty. Try again.";
  if (!card.includes(NOT_TRUE)) card = `${card}\n\n${NOT_TRUE}`;
  // Approved meanwhile: the founder's card stands.
  if ((await getCall(db, testerId))?.cardApprovedAt) return "Already approved.";
  return upsertCall(db, testerId, { card, cardMadeAt: at, cardEdited: false }, at);
}

/** A founder's edit of the card, kept as typed: "Make it again" asks before replacing it. */
export async function saveCard(db: Db, testerId: string, card: string, at: Date): Promise<OnboardingCall | string> {
  const call = await getCall(db, testerId);
  if (!call?.card) return "There's no card yet.";
  if (call.cardApprovedAt) return "Already approved.";
  if (card.trim() === call.card.trim()) return call;
  return upsertCall(db, testerId, { card: card.trim(), cardEdited: true }, at);
}

/** #284: approving completes onboarding. Nothing else happens now: that night's memory pass files the call. */
export async function approveCard(db: Db, testerId: string, card: string, founder: string, at: Date): Promise<OnboardingCall | string> {
  const call = await getCall(db, testerId);
  if (!call?.card) return "There's no card yet.";
  if (call.cardApprovedAt) return "Already approved.";
  const text = card.trim() || call.card;
  return upsertCall(db, testerId, { card: text, cardEdited: call.cardEdited || text !== call.card, cardApprovedAt: at, cardApprovedBy: founder }, at);
}

/** One recording's transcript in the pieces it was transcribed in (#282 joins them with "[Part n of m]" headers). */
function splitPieces(transcript: string | null): string[] {
  if (!transcript?.trim()) return [];
  const parts = transcript.split(/^\[Part \d+ of \d+\]\n/m).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts : [transcript.trim()];
}

/** #284: what the nightly pass files, in order: recording 1's pieces, then recording 2's, each with its label. */
export function callPieces(call: Pick<OnboardingCall, "transcript" | "rec2Transcript">): { label: string; text: string }[] {
  const label = (rec: string, list: string[]) => list.map((text, i) => ({ label: `${rec}${list.length > 1 ? `, part ${i + 1} of ${list.length}` : ""}`, text }));
  return [...label("Recording 1 (before ZOH joined)", splitPieces(call.transcript)), ...label("Recording 2 (after ZOH joined)", splitPieces(call.rec2Transcript))];
}

/** #284: the founders approved the card and it isn't filed yet: the nightly pass's job. */
export const toFile = (call: OnboardingCall | undefined): call is OnboardingCall => !!call?.cardApprovedAt && !call.filedAt;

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

/**
 * #370: a yes on the call (theirs through `lock_plan`, or a founder's lock) is to the plan and its first day together.
 * When the plan shown carries their next step (not the call's first step again), that step is saved, agreed, for the
 * plan's first day after the call's: today itself when the yes comes on a later day. Returns the day, if one was saved.
 */
export async function agreeNextStep(db: Db, plan: Pick<Plan, "id" | "testerId" | "step" | "days" | "startDate">, today: string, at: Date): Promise<string | undefined> {
  if (!plan.startDate) return undefined;
  const [first] = await db.select({ step: stepDays.step }).from(stepDays).where(and(eq(stepDays.testerId, plan.testerId), eq(stepDays.date, plan.startDate)));
  if (plan.step === first?.step) return undefined;
  const date = today > plan.startDate && isStepDay(plan, today) ? today : nextStepDay(plan, today);
  if (!date) return undefined;
  const next = { step: plan.step, planId: plan.id, agreedAt: at, updatedAt: at };
  await db
    .insert(stepDays)
    .values({ testerId: plan.testerId, date, ...next })
    .onConflictDoUpdate({ target: [stepDays.testerId, stepDays.date], set: next });
  return date;
}

/**
 * #300: a founder locks the plan they agreed on the call when ZOH didn't: as `lock_plan` does on the call (the
 * schedule runs from now, the hold lifts, the next step they were shown is agreed), without their quoted words or a
 * plan review. A string says why not.
 */
export async function founderLock(db: Db, tester: Tester, at: Date): Promise<string | undefined> {
  const call = await getCall(db, tester.id);
  if (!call?.confirmedAt) return "Confirm the first step first.";
  if (call.planLockedAt) return "Their plan is already locked.";
  const [plan] = await db
    .select()
    .from(plans)
    .where(and(eq(plans.testerId, tester.id), eq(plans.status, "locked")))
    .orderBy(desc(plans.version))
    .limit(1);
  if (!plan) return "They have no plan to lock.";
  await db.update(plans).set({ lockedAt: at, updatedAt: at }).where(eq(plans.id, plan.id));
  await agreeNextStep(db, plan, localDate(at, tester.timeZone), at);
  await endHold(db, tester.id, at);
  return undefined;
}
