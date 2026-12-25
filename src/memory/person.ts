/**
 * #311 PR B: the person notes. Each night, after the memory pass files the day and before the planner, one writer call
 * keeps two notes per tester:
 * - the person card (~300 words, six sections): updated nightly, rebuilt from scratch on their Sundays;
 * - Current priorities: rewritten nightly.
 * Every line passes the sensitive and forget check on its own; a rejected line goes back to the writer with its reason,
 * and a line still rejected on the last round is dropped, so a saved note never holds one. A founder's edit of the card
 * is pinned: the writer keeps it every night (Sunday's rebuild included) unless newer evidence contradicts it.
 * The writer reads only what memory may read (from `memoryStart`: a reset or "forget everything" starts it again) and
 * never a forgotten text.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, desc, eq, gte, inArray, lte, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { withSendNote } from "../db/messages.js";
import {
  memoryDaily,
  memoryEntries,
  memoryPages,
  messages,
  onboardingCalls,
  pauses,
  personNoteRuns,
  personNotes,
  type PersonNote,
  type PersonNoteKind,
  type Tester,
} from "../db/schema.js";
import type { ClaudeModel } from "../claude/replier.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { localDate } from "../coach/state.js";
import { addDays, localClock, weekdayOf } from "../time.js";
import { safeError } from "../errors.js";
import { getCall } from "../onboarding/call.js";
import { plannedTexts } from "../schedule/planned.js";
import { gapsLine, newGaps, noteGaps, read, type Gaps } from "../coach/gaps.js";
import { isTesterActiveForPlanner, plannerCost } from "../schedule/planner-guard.js";
import { forgottenMessageIds } from "../schedule/texts.js";
import { memoryStart, messageRef, messageTime } from "./helpers.js";
import { entryRef, getForgetTopics, pageRef } from "./store.js";
import { judgedSteps } from "./views.js";
import { sensitiveCheck } from "./writer.js";
import { MEMORY_RUN_AT } from "./keeper.js";

/** The writer's rounds to resubmit after rejected lines; on the last, rejected lines are dropped. */
export const NOTE_CHECK_ROUNDS = 3;
/** Failed nights retry at most this often, and this many times a day (as the planner does). */
const RETRY_AFTER_MS = 60 * 60_000;
const MAX_ATTEMPTS = 3;
/** How far back the writer reads step days, daily summaries and plan changes; its texts are the last two days. */
const LOOKBACK_DAYS = 14;
const TEXT_HOURS = 48;
/** Haiku checks run this many at a time. */
const CHECKS_AT_ONCE = 8;

export const CARD_SECTIONS = ["WHO THEY ARE", "WHY THIS GOAL", "WHAT WORKS WITH THEM", "WHAT GETS IN THE WAY", "WHERE THEY ARE", "HANDLE WITH CARE"] as const;
export const PRIORITY_SECTIONS = ["NOW", "ALSO GOING ON", "PAST 14 DAYS"] as const;
const HEADINGS = new Set<string>([...CARD_SECTIONS, ...PRIORITY_SECTIONS]);

/** The block's labels for the two notes. */
export const CARD_LABEL = "THE PERSON CARD (who they are)";
export const PRIORITIES_LABEL = "CURRENT PRIORITIES (what matters to them now; their newest texts overrule it)";

// ─── Store ──────────────────────────────────────────────────────────────

export async function currentNotes(db: Db, testerId: string): Promise<{ card?: PersonNote; priorities?: PersonNote }> {
  const rows = await db.select().from(personNotes).where(eq(personNotes.testerId, testerId));
  return { card: rows.find((r) => r.kind === "card"), priorities: rows.find((r) => r.kind === "priorities") };
}

async function saveNote(db: Db, testerId: string, kind: PersonNoteKind, text: string, asOf: string, at: Date, costUsd?: number): Promise<void> {
  const values = { text, asOf, at, ...(costUsd !== undefined ? { costUsd: costUsd.toFixed(4) } : {}) };
  await db
    .insert(personNotes)
    .values({ testerId, kind, ...values })
    .onConflictDoUpdate({ target: [personNotes.testerId, personNotes.kind], set: values });
}

/** A founder's edit of the card: read from the next reply on, and pinned for the writer. Empty clears the pin. */
export async function saveCardEdit(db: Db, tester: Tester, text: string, by: string, at: Date): Promise<void> {
  const trimmed = text.trim();
  const edit = { pinned: trimmed || null, editedBy: by, editedAt: at };
  const { card } = await currentNotes(db, tester.id);
  if (!trimmed && !card) return;
  await db
    .insert(personNotes)
    .values({ testerId: tester.id, kind: "card", text: trimmed, asOf: localDate(at, tester.timeZone), at, ...edit })
    .onConflictDoUpdate({ target: [personNotes.testerId, personNotes.kind], set: { ...(trimmed ? { text: trimmed } : {}), ...edit } });
}

/**
 * "Forget X": drops every line of both notes (and the card's pinned edit) that cites a forgotten text, page or entry, or,
 * given the topic and a checker, that touches the topic. Runs before the planner's replan, so it reads them clean.
 */
export async function scrubNotes(db: Db, tester: Tester, opts: { refs: string[]; topic?: string; checker: ClaudeModel }): Promise<void> {
  try {
    await scrubLines(db, tester, opts);
  } catch {
    // The topic check failed: nothing they asked to forget may stay, so both notes go (the writer rebuilds them at 3 am).
    await db.delete(personNotes).where(eq(personNotes.testerId, tester.id));
  }
}

async function scrubLines(db: Db, tester: Tester, opts: { refs: string[]; topic?: string; checker: ClaudeModel }): Promise<void> {
  const rows = await db.select().from(personNotes).where(eq(personNotes.testerId, tester.id));
  for (const row of rows) {
    const keep = async (text: string | null) => {
      if (!text) return text;
      const lines = text.split("\n");
      const rejected = new Set(lines.flatMap((l, i) => (opts.refs.some((r) => l.includes(r)) ? [i] : [])));
      if (opts.topic && opts.checker) {
        const items = lines.flatMap((l, i) => (isItem(l) && !rejected.has(i) ? [i] : []));
        const reasons = await checkAll(opts.checker, items.map((i) => lines[i]!), [opts.topic]);
        items.forEach((i, n) => reasons[n] && rejected.add(i));
      }
      return lines.filter((_, i) => !rejected.has(i)).join("\n");
    };
    await db.update(personNotes).set({ text: (await keep(row.text)) ?? "", pinned: await keep(row.pinned) }).where(eq(personNotes.id, row.id));
  }
}

/** The two notes at the top of the person context, each with the day it reflects. Empty before the first night. */
export async function notesSections(db: Db, tester: Tester): Promise<string[]> {
  const { card, priorities } = await currentNotes(db, tester.id);
  const sections: string[] = [];
  if (card?.text.trim()) sections.push(`${CARD_LABEL}, as of ${card.asOf}\n${card.text.trim()}`);
  if (priorities?.text.trim()) sections.push(`${PRIORITIES_LABEL}, as of ${priorities.asOf}\n${priorities.text.trim()}`);
  return sections;
}

/**
 * Before their plan locks (re-planning after a goal switch), ZOH reads no memory block, but it does read the notes:
 * the person it already knows. None before their first night, and none after a reset.
 *
 * #465 F2: also loads the onboarding call's notes (until filed), so the after-call text and
 * onboarding follow-ups have the full picture.
 */
export async function planningNotesBlock(db: Db, tester: Tester, gaps?: Gaps): Promise<string | undefined> {
  // #344: on a last try, a card that can't be read is named in its place.
  const missed = gaps && newGaps();
  const sections = await read(missed, "their person card", () => notesSections(db, tester), []);

  // F2: load the onboarding call's notes, as memoryBlock does for active testers (context.ts §8).
  // Without this the after-call text has no call notes and says "mornings" for someone who trains after work.
  sections.push(...(await read(missed, "their onboarding call's notes", async () => {
    const [call] = await db.select({ notes: onboardingCalls.notes, filedAt: onboardingCalls.filedAt }).from(onboardingCalls).where(eq(onboardingCalls.testerId, tester.id));
    return call?.notes && !call.filedAt ? [`FROM THEIR ONBOARDING CALL (what they told the team on a video call before you joined)\n${call.notes}`] : [];
  }, [])));

  if (missed?.missing.size) {
    noteGaps(gaps, missed);
    sections.push(gapsLine(missed.missing.keys()));
  }
  return sections.length ? ["MEMORY (from before this new plan: who they are and what matters to them now)", ...sections].join("\n\n") : undefined;
}

// ─── The check ──────────────────────────────────────────────────────────

/** A line the check reads: not blank, not a section heading. */
function isItem(line: string): boolean {
  const t = line.trim().replace(/:$/, "");
  return t.length > 0 && !HEADINGS.has(t);
}

/** Each text checked on its own (a few at a time): the reason it was rejected, or null. */
async function checkAll(checker: ClaudeModel, texts: string[], forgetTopics: string[]): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (let i = 0; i < texts.length; i += CHECKS_AT_ONCE) {
    out.push(...(await Promise.all(texts.slice(i, i + CHECKS_AT_ONCE).map((t) => sensitiveCheck(checker, t, forgetTopics)))));
  }
  return out;
}

// ─── The writer ─────────────────────────────────────────────────────────

export const NOTES_INSTRUCTIONS = `You keep two short notes about one tester of ZOH, a texting coach that helps people take one small step a day toward a goal. ZOH reads both at the top of everything it knows about them, before every text it sends. Write them from the material below, for ZOH, in plain words.

THE PERSON CARD: about 300 words, in six sections, each a heading on its own line followed by "- " lines:
${CARD_SECTIONS.join(", ")}.
- Keep only what changes what ZOH would do or say. Never repeat the Coaching page (ZOH reads it in full).
- Never pad: a section can be one line or "- Not known yet." Judge whether older notes still hold; newer evidence wins.
- Handle with care: what to go gently around (a hard time, a sore subject), said neutrally.

CURRENT PRIORITIES: what matters to them now, in three sections, each a heading on its own line followed by "- " lines:
- NOW: only real priorities, ranked, at most 3; the step alone is fine. Per priority, one line of short labelled clauses where known: how they feel; where it stands; why now; what they've done, read, watched or sent; what's open or due; ZOH's last touch; how it relates to the step (the main tension, said plainly); who's involved; since when.
- ALSO GOING ON: side tasks and pressures worth keeping in mind.
- PAST 14 DAYS: priorities done, dropped or still open, each noting whether a text about it is already planned.

Both notes:
- Every line ends with what it rests on in brackets: the date and the ref (m:, p: or e:), e.g. "(Dec 2, m:1a2b3c4d)".
- Nothing sensitive: no health conditions, medication, mental health, money, legal or contact details, and nothing on a topic they asked ZOH to forget. Each line is checked; a rejected line comes back to you with the reason.
- A founder's edit of the card (when shown) stands: keep its lines unless newer material contradicts them.

Call save_notes once with both notes.`;

const SAVE_NOTES_TOOL: Anthropic.Tool = {
  name: "save_notes",
  description: "Save the person card and Current priorities, each as plain text: section headings on their own lines, \"- \" lines under them.",
  input_schema: {
    type: "object",
    properties: {
      card: { type: "string", description: "The person card, about 300 words, in its six sections." },
      priorities: { type: "string", description: "Current priorities: NOW, ALSO GOING ON, PAST 14 DAYS." },
    },
    required: ["card", "priorities"],
  },
};

/** What the writer reads, all from `memoryStart` on and never a forgotten text. */
export async function notesMaterial(db: Db, tester: Tester, now: Date, opts: { rebuild: boolean }): Promise<string> {
  const start = memoryStart(tester);
  const startDate = localDate(start, tester.timeZone);
  const today = localDate(now, tester.timeZone);
  const since = addDays(today, -LOOKBACK_DAYS);
  const from = since > startDate ? since : startDate;
  const forgotten = await forgottenMessageIds(db, tester.id);
  const sections: string[] = [`TODAY: ${weekdayOf(today)} ${today} (their time). Name: ${tester.name ?? "unknown"}.`];

  const { card, priorities } = await currentNotes(db, tester.id);
  if (card?.pinned) sections.push(`THE FOUNDERS' EDIT OF THE CARD (${card.editedBy ?? "a founder"}, ${card.editedAt ? localDate(card.editedAt, tester.timeZone) : "earlier"}): keep it unless newer material contradicts it\n${card.pinned}`);
  if (card && !opts.rebuild) sections.push(`THE CARD AS IT STANDS (as of ${card.asOf}): update it\n${card.text}`);
  if (opts.rebuild) sections.push("SUNDAY: rebuild the card from the material, not from last week's card.");
  if (priorities) sections.push(`LAST NIGHT'S PRIORITIES (as of ${priorities.asOf}): rewrite them, moving what ended to PAST 14 DAYS\n${priorities.text}`);

  // Memory: every page with what was learned since memory starts, newest last; open items with their dates.
  const pages = await db.select().from(memoryPages).where(eq(memoryPages.testerId, tester.id)).orderBy(asc(memoryPages.tier), asc(memoryPages.createdAt));
  const entries = await db
    .select()
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), inArray(memoryEntries.status, ["current", "open"]), gte(memoryEntries.createdAt, start), lte(memoryEntries.createdAt, now)))
    .orderBy(asc(memoryEntries.createdAt));
  const pageLines: string[] = [];
  for (const page of pages) {
    const own = entries.filter((e) => e.pageId === page.id);
    if (!own.length) continue;
    pageLines.push(`${pageRef(page.id)} ${page.title} [${page.kind}]`);
    for (const e of own) pageLines.push(`  - ${entryRef(e.id)} [${e.type}${e.status === "open" ? ", open" : ""}${e.when ? `, ${e.when}` : ""}] ${e.text} (${e.learnedOn ?? localDate(e.createdAt, tester.timeZone)})`);
  }
  if (pageLines.length) sections.push(`MEMORY (what was filed, by page)\n${pageLines.join("\n")}`);

  const dailies = await db
    .select()
    .from(memoryDaily)
    .where(and(eq(memoryDaily.testerId, tester.id), gte(memoryDaily.date, from)))
    .orderBy(asc(memoryDaily.date));
  if (dailies.length) sections.push(`DAILY SUMMARIES\n${dailies.map((d) => `${d.date}: ${d.summary}`).join("\n")}`);

  // #445: how their steps went (each with its verdict and why), and what they've committed to since.
  const judged = await judgedSteps(db, tester.id, from, addDays(today, -1));
  if (judged.length) sections.push(`STEPS\n${judged.map((j) => `${j.date} ${j.verdict.replace("_", " ")} "${j.text}"${j.reason ? `: ${j.reason}` : ""}`).join("\n")}`);

  const agreed = await db
    .select()
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), inArray(memoryEntries.type, ["commitment", "rhythm"]), gte(memoryEntries.createdAt, start)))
    .orderBy(asc(memoryEntries.createdAt));
  if (agreed.length) {
    sections.push(`WHAT THEY'VE COMMITTED TO\n${agreed.map((e) => `${localDate(e.createdAt, tester.timeZone)} ${e.type} (${e.status === "expired" ? "since replaced" : e.status}): "${e.text}"`).join("\n")}`);
  }

  const breaks = await db.select().from(pauses).where(and(eq(pauses.testerId, tester.id), gte(pauses.startedAt, start))).orderBy(asc(pauses.startedAt));
  if (breaks.length) {
    sections.push(`BREAKS\n${breaks.map((b) => `${localDate(b.startedAt, tester.timeZone)}${b.until ? ` until ${b.until}` : ""}${b.endedAt ? `, ended ${localDate(b.endedAt, tester.timeZone)}` : ", still on"}${b.reason ? `: ${b.reason}` : ""}`).join("\n")}`);
  }

  const call = await getCall(db, tester.id);
  if (call?.card && call.cardApprovedAt) sections.push(`THEIR ONBOARDING CALL'S CARD (approved by the founders)\n${call.card}`);

  const textsFrom = new Date(Math.max(now.getTime() - TEXT_HOURS * 60 * 60_000, start.getTime()));
  const texts = await db
    .select()
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), gte(messages.createdAt, textsFrom), lte(messages.createdAt, now), forgotten.length ? notInArray(messages.id, forgotten) : undefined))
    .orderBy(asc(messages.createdAt));
  if (texts.length) {
    sections.push(
      `THE LAST TWO DAYS OF TEXTS\n${texts
        .map((m) => `${localDate(messageTime(m), tester.timeZone)} ${localClock(messageTime(m), tester.timeZone)} ${messageRef(m.id)} ${m.direction === "inbound" ? "Them" : "ZOH"}: ${withSendNote(m, `${m.description ? `[${m.description}] ` : ""}${m.content ?? ""}`)}`.trimEnd())
        .join("\n")}`,
    );
  }

  const planned = await plannedTexts(db, tester, now);
  sections.push(`TEXTS PLANNED FOR THE NEXT WEEK\n${planned.length ? planned.map((p) => `${localDate(p.dueAt, tester.timeZone)} ${localClock(p.dueAt, tester.timeZone)}: ${p.label}`).join("\n") : "None."}`);

  return sections.join("\n\n");
}

/**
 * One writer run: reads the material, asks for both notes, checks every line, sends rejected lines back with their
 * reasons, and saves both notes (a line still rejected on the last round is dropped). Returns the cost.
 */
export async function writeNotes(db: Db, model: ClaudeModel, checker: ClaudeModel, tester: Tester, now: Date): Promise<number> {
  const today = localDate(now, tester.timeZone);
  const asOf = addDays(today, -1);
  const rebuild = weekdayOf(today) === "sun";
  const forgetTopics = await getForgetTopics(db, tester.id);
  const system: Anthropic.TextBlockParam[] = [{ type: "text", text: NOTES_INSTRUCTIONS }];
  const conversation: Anthropic.MessageParam[] = [{ role: "user", content: await notesMaterial(db, tester, now, { rebuild }) }];
  let cost = 0;
  for (let round = 1; round <= NOTE_CHECK_ROUNDS; round++) {
    // Asked for in the instructions, never forced: Claude Sonnet 5.5 answers a forced tool with a 400.
    const response = await model.create({ system, messages: conversation, tools: [SAVE_NOTES_TOOL], toolChoice: "auto" });
    if (response.usage) cost += plannerCost(response.usage);
    const call = response.content.find((b) => b.type === "tool_use");
    if (!call || call.type !== "tool_use") throw new Error("The notes writer saved nothing");
    const input = call.input as { card?: unknown; priorities?: unknown };
    const notes = { card: typeof input.card === "string" ? input.card : "", priorities: typeof input.priorities === "string" ? input.priorities : "" };
    const lines = { card: notes.card.split("\n"), priorities: notes.priorities.split("\n") };
    const rejected: { kind: PersonNoteKind; index: number; line: string; reason: string }[] = [];
    for (const kind of ["card", "priorities"] as const) {
      const items = lines[kind].flatMap((l, i) => (isItem(l) ? [i] : []));
      const reasons = await checkAll(checker, items.map((i) => lines[kind][i]!), forgetTopics);
      items.forEach((i, n) => {
        const reason = reasons[n];
        if (reason) rejected.push({ kind, index: i, line: lines[kind][i]!, reason });
      });
    }
    if (rejected.length && round < NOTE_CHECK_ROUNDS) {
      conversation.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
      conversation.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: call.id,
          is_error: true,
          content: `Not saved. These lines were rejected; call save_notes again with both notes, each rejected line rewritten without what was rejected, or left out:\n${rejected.map((r) => `- "${r.line.trim()}": ${r.reason}`).join("\n")}`,
        }],
      });
      continue;
    }
    const kept = { card: "", priorities: "" };
    for (const kind of ["card", "priorities"] as const) {
      const drop = new Set(rejected.filter((r) => r.kind === kind).map((r) => r.index));
      kept[kind] = lines[kind].filter((_, i) => !drop.has(i)).join("\n").trim();
    }
    // An empty note never replaces the last one; both empty is a failed run (retried, the last notes stay).
    if (!kept.card && !kept.priorities) throw new Error("The notes writer wrote two empty notes");
    for (const kind of ["card", "priorities"] as const) {
      if (kept[kind]) await saveNote(db, tester.id, kind, kept[kind], asOf, now, kind === "card" ? cost : undefined);
    }
    return cost;
  }
  return cost;
}

/**
 * The nightly step (keeper, after the day is filed, before the planner): once per tester-day, only past the memory-run
 * hour, once memory is filed through yesterday, and only for testers the planner considers active. A failure retries
 * hourly (at most 3 a day), never blocks the planner, and leaves the last notes, which show the day they reflect.
 */
export async function nightlyNotes(deps: { db: Db; model: ClaudeModel; checker: ClaudeModel; log: Logger }, tester: Tester, now: Date): Promise<void> {
  const { db, log } = deps;
  const date = localDate(now, tester.timeZone);
  if (localClock(now, tester.timeZone) < MEMORY_RUN_AT) return;
  if (!tester.memoryThrough || tester.memoryThrough < addDays(date, -1)) return;
  if (!(await isTesterActiveForPlanner(db, tester, now))) return;
  const runs = await db
    .select()
    .from(personNoteRuns)
    .where(and(eq(personNoteRuns.testerId, tester.id), eq(personNoteRuns.date, date)))
    .orderBy(desc(personNoteRuns.startedAt));
  // A run still "started" an hour on was cut off (a deploy, a crash): it counts as failed.
  const live = (r: (typeof runs)[number]) => r.status === "succeeded" || (r.status === "started" && now.getTime() - r.startedAt.getTime() < RETRY_AFTER_MS);
  if (runs.some(live) || runs.length >= MAX_ATTEMPTS) return;
  if (runs[0] && now.getTime() - runs[0].startedAt.getTime() < RETRY_AFTER_MS) return;
  const [run] = await db.insert(personNoteRuns).values({ testerId: tester.id, date, startedAt: now }).returning();
  const started = Date.now();
  try {
    const cost = await writeNotes(db, deps.model, deps.checker, tester, now);
    const durationMs = Date.now() - started;
    await db.update(personNoteRuns).set({ status: "succeeded", finishedAt: new Date(now.getTime() + durationMs), durationMs, costUsd: cost.toFixed(4) }).where(eq(personNoteRuns.id, run!.id));
    log.info({ contact: maskNumber(tester.phone), durationMs, costUsd: cost.toFixed(4) }, "Person notes written");
  } catch (err) {
    const durationMs = Date.now() - started;
    await db.update(personNoteRuns).set({ status: "failed", finishedAt: new Date(now.getTime() + durationMs), durationMs, error: String(err).slice(0, 500) }).where(eq(personNoteRuns.id, run!.id));
    log.error({ contact: maskNumber(tester.phone), err: safeError(err) }, "Person notes failed; the last ones stay, as of their day");
  }
}
