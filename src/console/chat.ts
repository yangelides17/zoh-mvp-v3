import type { AppEnv } from "../testers/env.js";
import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { settled, toClaudeMessages, type ClaudeModel, type Turn } from "../claude/replier.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { buildStateBlock } from "../coach/prompt.js";
import { loadCoachState, localTime } from "../coach/state.js";
import { EXTRAS, findRule, runTool, scheduleList, type ToolResult } from "../coach/tools.js";
import { loadVoiceDoc, splitVoicePage } from "../coach/voice.js";
import type { Db } from "../db/client.js";
import { withSendNote } from "../db/messages.js";
import { addGuidance } from "../coaching/coaching.js";
import { GUIDANCE_MAX_CHARS, GUIDANCE_MAX_LINES, listGuidance } from "../coaching/guidance.js";
import {
  consoleMessages,
  memoryEntryAccountability,
  MIN_DAYS_PER_WEEK,
  PLAN_ADJUST,
  PROOF_METHODS,
  SUGGESTION_KINDS,
  testers,
  WEEKDAYS,
  type ConsoleMessage,
  type Message,
  type PlanChanges,
  type RequestDelivery,
  type Tester,
  memoryEntries,
} from "../db/schema.js";
import { awaitingAnswer as raisedAwaiting, findSuggestion, readyToRaise, suggestionRef } from "../coach/next-steps.js";
import { MAX_CONTINUATIONS, runWatchVideo, WATCH_VIDEO_TOOL, webBudget, webTools } from "../coach/web.js";
import { addSeen, allowance, linkKey, linksIn } from "../coach/links.js";
import type { VideoWatcher } from "../video/gemini.js";
import { fileRef, kindOf, readAttachment, readFile } from "./attachments.js";
import { mediaKind, type MediaStore } from "../media/storage.js";
import type { SendblueClient } from "../sendblue/client.js";
import { MEMORY_TOOL_DEFINITIONS, runMemoryTool, type LookupBudget } from "../memory/coach-tools.js";
import { coachHistory, memoryBlock, usesMemory } from "../memory/context.js";
import { planningNotesBlock } from "../memory/person.js";
import { messageTime } from "../memory/helpers.js";
import { addDays, dayBounds, localClock, quietNow, quietOn, serviceDate, zonedTime, type QuietClock } from "../time.js";
import { withDaySteps } from "../tracker/quiet.js";
import { activePause } from "../testers/pauses.js";
import { goalTitles } from "./data.js";
import { addRequest, addThreadLine, APP_AUTHOR, awaitingAnswer, cancelRequest, COACH_AUTHOR, findRequest, founderTime, moveRequest, openRequests, requestRef } from "./requests.js";
import { markAlertSeen, PLAN_REVIEW_TOPIC } from "./alerts.js";
import { accountabilityBlock } from "../coach/accountability-context.js";
import { judgedSteps } from "../memory/views.js";
import { cancelDraft, createDraft, draftRef, findDraft, openDrafts } from "./drafts.js";
import { addFounderSuggestion, cancelSuggestion, decided, decideSuggestion, identicalOpen, listSuggestions, SuggestionError, withdrawSuggestion, type Decision } from "./suggestions.js";
import { createSendTextEntry, createOwnTextEntry, createNowEntry, createMorningEntry } from "../schedule/founder-entries.js";
import { addEntry, type AddEntryResult, type StoreError } from "../schedule/store.js";
import { MAX_DAYS_AHEAD_MS, pendingEntries, rulesWithKeys } from "../schedule/store.js";

/**
 * The console chat's coach (spec: GitHub issue "Founder console", 4): the same model, voice page,
 * memory and state as the texting coach, answering the founders about one tester. Everything it can
 * do is a capability below (rule 6): pausing, scheduling or plan edits later are one more entry.
 */

/** Claude calls per answer; the last can't use tools. */
export const CONSOLE_MAX_ROUNDS = 4;
/** Thread lines it reads back, newest kept. */
export const THREAD_SHOWN = 60;
/** #308: as the texting coach's, a ceiling that never cuts off its thinking; effort stays medium (wiring). */
export const CONSOLE_MAX_TOKENS = 16_000;

export const CONSOLE_INSTRUCTIONS = `You are ZOH, the texting coach, in the founders' console. The founders (Yanni and Stamati) are asking you about one tester, giving context, or asking you to reach them. You're their go-between with the tester. The tester never sees this chat. Below: your voice page (how you text testers), then what you see when you text this tester: state, memory, recent texts, the team's open requests and your open drafts.

Answering the founders:
- Plain and short: a line or two (a few for a real question). No markdown.
- About the tester: only what the record below shows (texts, step log, memory; open_pages and search_memory for more). If it isn't there, say you don't know. Never guess. Count misses and streaks from the state, never estimate them.
- Anything you'd do for them is a draft: your tool puts a card on their screen saying exactly what will happen, and nothing happens until a founder presses the card's button (it names what happens: Send now, Send at 6:00 PM, Approve) or tells you yes (then confirm_draft, the newest draft unless they name one). Say in a line what it'll do; never say it's done until confirm_draft says so, and don't ask whether to go ahead: the card's buttons ask. They want it different, before or after: a new draft with replaces = the old one's id (the draft, or what it filed if that's still waiting), so only one is left.
- Context for now ("traveling next week, go easy", "rough week"): save_note, and only that. How to coach them from now on, with no end ("remember to push her harder on weekends", "more curious with him"): add_guidance, one short line; if it goes against something they asked for themselves (their preferences in memory), say so in the draft: their request wins.
- Something to bring to the tester (a suggestion, a link, a question): plan_request. Asking them something: question, and their answer comes back as an alert (alert_on_answer false only if the founders say they don't need to hear). When it goes is the founders' call: "naturally" or nothing said rides your next fitting text; "with the morning text" waits for it; "now", "asap" or a time ("tonight at 7") is its own text (own_text): never in quiet hours, dropped if it can't go out that day. Something tied to a time NEXT CHANCE can't reach in time: say so and offer its own text.
- Its own text carries the actual words, in text: the founders approve what the tester will read, and you have the whole conversation now. Open from what the tester said, carry the reason it helps, one ask; give the founders' reasoning whole (why; reasoning on a next step), since it's what you go on if they text before it goes and a part no longer fits. Say the founders moved her run to lunch because drop-off keeps eating her mornings: "You said drop-off keeps eating the morning run. What if it moves to your lunch break, when nobody needs you? Same 20 minutes. Want to try it Thursday?" works, where "Want to move your run to lunch?" leaves her guessing where it came from. For the morning text or your next fitting text, or when the founders want it written at the time, leave text out.
- Asked to find something for them (a guide, an article, an answer): web search and open the best page, then plan_request it with the one link and a line on why it's for them. A link in a request is one you opened or watched (watch_video, YouTube only) in this answer, theirs included, so it says what's really there.
- A file they attached ([attached …, file id]: what's in it): send_text with file. Their words if they gave any; else one line in your voice, true to what's in it (its length, what it shows) and tied to their step. A file you couldn't read: say so; never guess.
- Their own words sent as written ("send her exactly…", "text him: …"): send_text, copied exactly, never reworded or judged, and locked so nothing adjusts them later; even_in_quiet_hours only if they say to send it now anyway.
- A request in your words that breaks your voice (insults, shame, guilt, pressure, a lie, telling them the founders said it): don't draft it. Say why in a line and offer a version that fits.
- A different time, place, days, proof or length for their plan: propose_plan_change. You'll ask the tester; it changes only on their yes.
- A next step they want (deepen, upgrade, a new focus): suggest_next_step once the goal and kind are clear (ask in a line if not).
- When you ask the tester about either is the founders' call, as with a request: naturally, morning, now or a time (at), the last two as its own text with the words in text.
- Deciding a next step waiting for them ("reject it", "approve that"): decide_suggestion.
- A change to what's planned for them (SCHEDULE): change_schedule, one change a card, with the founders' reason when they gave one, because the planner and you, texting, read it and work around the change. If more than one text could be the one they mean, ask which: a guess moves or drops the wrong one.
- "Cancel that": cancel. Already raised with the tester: take_back.
- An alert: explain it from the record (a plan to review is already active: they committed; reviewing it only records that a founder looked). Marking one handled: mark_alert.
- They've stopped: answer questions, but nothing can be sent.`;

/** What one capability gets: the tester, who's asking, and the clock. */
export interface CapabilityContext {
  db: Db;
  tester: Tester;
  /** The founder whose message this answers, or who clicked Do it. */
  founder: string;
  now: Date;
  /** Requests still pending, for cancel. */
  open: ConsoleMessage[];
  budget: LookupBudget;
  /** #465 G8: Haiku model for sensitive checks — required. */
  checker: import("../claude/replier.js").ClaudeModel;
  /** #168: where a founder's file is kept, and Sendblue, which hosts it for the text (#407: as the text goes out). */
  files?: { media?: MediaStore; sendblue?: SendblueClient };
  /** #168: links the console coach opened (a page) or watched (a video) while drafting: a card in its words may carry only these. */
  opened?: Set<string>;
}

/** #168: a file the founders attached in this tester's thread, by its ref. */
async function attachedFile(db: Db, testerId: string, ref: string): Promise<ConsoleMessage | undefined> {
  const wanted = ref.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^file\s+/, "");
  if (wanted.length < 8) return undefined;
  const rows = await db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, testerId), eq(consoleMessages.kind, "founder")));
  return rows.find((r) => r.mediaKey && r.id.startsWith(wanted));
}

/** #407: what a re-made text says to leave the original's file behind. */
const NO_FILE = "none";

/** #407: the file on what a text replaces (an open draft, or a text already queued), as the id send_text takes. */
async function replacedFile(ctx: CapabilityContext, draft: ConsoleMessage | undefined, replaces: string): Promise<string | undefined> {
  if (draft) {
    const file = draft.draftAction === "send_text" ? (draft.draftInput as { file?: unknown } | null)?.file : undefined;
    return typeof file === "string" ? file : undefined;
  }
  const key = findRequest(ctx.open, replaces)?.mediaKey;
  if (!key) return undefined;
  const [line] = await ctx.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, ctx.tester.id), eq(consoleMessages.kind, "founder"), eq(consoleMessages.mediaKey, key)));
  return line && fileRef(line);
}

/**
 * #168: the founders' file as the request carries it; a file that's gone stops the Do it (the card says why).
 * #407: it goes up to Sendblue as the text goes out (the dispatcher), so one set for days ahead never rides an old link.
 */
async function fileForSending(ctx: CapabilityContext, file: ConsoleMessage): Promise<{ key: string; contentType: string; name: string; account: string; partial: boolean }> {
  const { media, sendblue } = ctx.files ?? {};
  if (!media || !sendblue) throw new CapabilityError("Files can't be sent from this app (no bucket or Sendblue set up).");
  const object = await media.get(file.mediaKey!);
  if (!object) throw new CapabilityError("The file isn't in storage any more. Attach it again.");
  return { key: file.mediaKey!, contentType: file.mediaContentType ?? object.contentType, name: file.mediaName ?? "file", account: file.mediaAccount ?? "", partial: file.mediaPartial };
}

/** What a capability would do (#155): a line for the draft card, and the doing, run only once a founder confirms. */
export interface Prepared {
  summary: string;
  apply(): Promise<string>;
}

export interface Capability {
  tool: Anthropic.Tool;
  /** Checks the input against things as they stand now; throw a `CapabilityError` to hand the model (or the card) why not. */
  prepare(ctx: CapabilityContext, input: unknown): Promise<Prepared>;
}

export class CapabilityError extends Error {}

const text = (max: number) => z.string().trim().min(1).max(max);
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) throw new CapabilityError(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  return parsed.data;
};
const localStamp = z.string().regex(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/, 'use "YYYY-MM-DD HH:MM"');
const stopped = (t: Tester, what = "nothing can be sent to them") => {
  if (t.stoppedAt) throw new CapabilityError(`They texted stop: ${what}. Tell the founders.`);
};
/** A time the founders named that has passed by the time it's confirmed (#155): never sent late. */
const notPast = (when: Date | undefined, now: Date) => {
  if (when && when.getTime() < now.getTime() - 60_000) throw new CapabilityError("That time has passed. Ask the founders for a new one.");
};
/** #394: a text set for a time is a schedule entry, and the schedule holds two weeks. */
const withinSchedule = (when: Date | undefined, now: Date) => {
  if (when && when.getTime() - now.getTime() > MAX_DAYS_AHEAD_MS) throw new CapabilityError("That's more than 14 days out, further than the schedule holds. Ask the founders for a nearer time.");
};
/** #394: a note for the card when the same words are already waiting: two alike can be meant, so it's the founders' call. */
const sameWaiting = (ctx: CapabilityContext, words: string, exact: boolean): string => {
  const twin = ctx.open.find((r) => r.exact === exact && r.body.trim().toLowerCase() === words.trim().toLowerCase());
  return twin ? ` Note: same as [${requestRef(twin.id)}], still waiting.` : "";
};
/** #394: an identical next step or plan change still open is refused: a second one would be raised twice. */
const notAlreadyWaiting = async (ctx: CapabilityContext, next: Parameters<typeof identicalOpen>[2]) => {
  const twin = await identicalOpen(ctx.db, ctx.tester.id, next);
  if (twin) throw new CapabilityError(`That's already waiting [${suggestionRef(twin.id)}]${twin.outcome ? ": ZOH raised it and is waiting on their answer" : ""}. Nothing new to file; tell the founders.`);
};
const theirs = (d: Date, t: Tester) => `${localTime(d, t.timeZone)} their time`;
const short = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const nameOf = (t: Tester) => t.name ?? "them";

/** #214: when ZOH raises a founder's proposal, as agreed in the chat. */
/**
 * #434: approved wording. A text of its own can carry the actual words the founders approve on the card: those go
 * out as they are, and only if it's unlocked and they've texted since does ZOH review them against what's new.
 */
const APPROVED_DOC =
  " text: for its own text, the actual words they'll read (approved on the card); leave it out for the morning text, your next fitting text, or when you're to write it at the time. exactly: true only for words the founders dictated, so nothing adjusts them.";
const approvedFields = { text: text(1000).optional(), exactly: z.boolean().optional(), zoh_writes: z.boolean().optional() };
const approvedProps = { text: { type: "string" }, exactly: { type: "boolean" } };
/** The approved words on a draft, unless the founders switched the card to "ZOH writes it" (the words stay on the draft). */
const approvedWords = (input: { text?: string; zoh_writes?: boolean }): string | undefined => (input.zoh_writes ? undefined : input.text);
/** The words are approved with their reason: it's all ZOH has to go on if they text before the text goes. */
function needsWhy(words: string | undefined, why: string | undefined): void {
  if (words && !why) throw new CapabilityError("Approved words go with the founders' reasoning (why; reasoning on a next step): it's what you go on if they text before it goes and a part no longer fits.");
}
const OWN_TEXT_ONLY = "Approved wording is only for its own text (now, or at a time): for the morning text or your next fitting text, leave text out and you write it then.";

/** When a text with approved words goes: when it's due, or when their quiet hours end; too late once that day ends. */
async function approvedTiming(ctx: CapabilityContext, at: string | undefined, evenInQuietHours = false): Promise<{ timed?: { dueAt: Date; tooLateAt: Date }; dueAt?: Date; expiresAt: Date; when: string }> {
  const t = ctx.tester;
  const asked = at ? zoned(at, t.timeZone) : undefined;
  notPast(asked, ctx.now);
  withinSchedule(asked, ctx.now);
  const due = asked && asked > ctx.now ? asked : ctx.now;
  const clock = await withDaySteps(ctx.db, t, ctx.now);
  const quiet = quietNow(due, clock);
  const first = quiet && !evenInQuietHours ? new Date(nextMorning(due, clock)) : due;
  const expiresAt = new Date(Math.max(dayBounds(serviceDate(first, clock), clock).end, first.getTime() + 3_600_000));
  const when =
    first.getTime() <= ctx.now.getTime() + 60_000
      ? `within a minute of your go-ahead${quiet ? " (even in their quiet hours)" : ""}`
      : `${quiet && !evenInQuietHours ? "when their quiet hours end, " : ""}at ${theirs(first, t)}`;
  const later = asked && asked > ctx.now;
  return { ...(later ? { timed: { dueAt: asked, tooLateAt: expiresAt }, dueAt: asked } : {}), expiresAt, when };
}

const PROPOSAL_WHEN = ["naturally", "morning", "now"] as const;
const PROPOSAL_WHEN_DOC =
  ' when, as agreed with the founders: naturally (default: your next fitting text, the morning text or a reply), morning (only the morning text), now (its own text right away). at: their local "YYYY-MM-DD HH:MM", its own text at that time.' + APPROVED_DOC;
/** Where a proposal goes, and how the card says it. "Now" in their quiet hours waits for the next text instead. */
async function proposalTiming(
  ctx: CapabilityContext,
  when: (typeof PROPOSAL_WHEN)[number] | undefined,
  at: string | undefined,
  approved: boolean,
): Promise<{ delivery: RequestDelivery; how: string; timed?: { dueAt: Date; tooLateAt: Date } }> {
  const t = ctx.tester;
  if (approved) {
    // #434: the founders approved these words for a text of its own; in quiet hours it goes when they end.
    if (!at && when !== "now") throw new CapabilityError(OWN_TEXT_ONLY);
    const timing = await approvedTiming(ctx, at);
    return { delivery: "own_text", how: `in its own text, ${timing.when}`, ...(timing.timed ? { timed: timing.timed } : {}) };
  }
  if (at) {
    // #434: ZOH's own text at a time the founders set, on a request's rules (never in quiet hours, dropped after that day).
    const due = zoned(at, t.timeZone);
    notPast(due, ctx.now);
    withinSchedule(due, ctx.now);
    const clock = await withDaySteps(ctx.db, t, ctx.now);
    if (quietNow(due, clock)) throw new CapabilityError(`That's inside their quiet hours: your own texts never go then. Offer ${localClock(new Date(nextMorning(due, clock)), t.timeZone)} their time.`);
    if (due > ctx.now) return { delivery: "own_text", how: `in its own text at ${theirs(due, t)}`, timed: { dueAt: due, tooLateAt: new Date(dayBounds(serviceDate(due, clock), clock).end) } };
    when = "now";
  }
  when ??= "naturally";
  if (when === "morning") {
    if (t.phase !== "active") throw new CapabilityError(`They're in ${t.phase}: no morning texts yet. Use naturally or now.`);
    return { delivery: "morning", how: "with the morning text" };
  }
  if (when === "now" && quietNow(ctx.now, await withDaySteps(ctx.db, t, ctx.now))) {
    return { delivery: "natural", how: "in its next text to them (it's their quiet hours, so not its own text now)" };
  }
  return when === "now" ? { delivery: "own_text", how: "in its own text now" } : { delivery: "natural", how: "in its next text to them" };
}

/** Everything the console coach can do: each one is drafted, and happens only once a founder confirms it (#155). */
/** #433: what change_schedule can do: the coach's schedule tool, without its list (the console reads SCHEDULE). Lengths fit that tool's. */
const SCHEDULE_ACTIONS = ["create_reminder", "create_rule", "change", "cancel", "stop_rule", "start_rule"] as const;
const SCHEDULE_CHANGE = z
  .object({
    action: z.enum(SCHEDULE_ACTIONS),
    due_at: localStamp.optional(),
    purpose: text(300).optional(),
    title: text(80).optional(),
    guidance: text(500).optional(),
    days: z.union([z.string(), z.array(z.string())]).optional(),
    window: z.object({ from: z.string(), to: z.string() }).optional(),
    entry_id: text(40).optional(),
    rule_id: text(40).optional(),
    new_due_at: localStamp.optional(),
    new_purpose: text(300).optional(),
    reason: text(160).optional(),
  })
  .strict();
export const CAPABILITIES: Record<string, Capability> = {
  save_note: {
    tool: {
      name: "save_note",
      description: "Draft a note of the founders' context about this tester (travel, an injury, \"go easy this week\"). Once confirmed, the texting coach reads it from then on and never quotes it.",
      input_schema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
    },
    async prepare(ctx, input) {
      const { note } = parse(z.object({ note: text(500) }).strict(), input);
      return {
        summary: `Save a note for ZOH (it reads it from now on, never quotes it): "${note}"`,
        apply: async () => {
          await addThreadLine(ctx.db, { testerId: ctx.tester.id, kind: "note", author: ctx.founder, body: note, at: ctx.now });
          return "Note saved.";
        },
      };
    },
  },
  add_guidance: {
    tool: {
      name: "add_guidance",
      description: `Draft a lasting guidance line for how to coach this tester ("more curious with her: ask what she noticed"), at most ${GUIDANCE_MAX_CHARS} characters. Once confirmed it's on their Coaching card and the texting coach reads it on every text, never quoting it. clashes_with: their own request it goes against, if any (theirs wins).`,
      input_schema: { type: "object", properties: { line: { type: "string" }, clashes_with: { type: "string" } }, required: ["line"] },
    },
    async prepare(ctx, input) {
      const { line, clashes_with } = parse(z.object({ line: text(GUIDANCE_MAX_CHARS), clashes_with: text(200).optional() }).strict(), input);
      if ((await listGuidance(ctx.db, ctx.tester.id)).length >= GUIDANCE_MAX_LINES) {
        throw new CapabilityError(`They already have ${GUIDANCE_MAX_LINES} guidance lines: the founders should edit or remove one on the Coaching card first.`);
      }
      const clash = clashes_with ? ` Note: they asked "${clashes_with}" themselves, and their request wins.` : "";
      return {
        summary: `Add to ${nameOf(ctx.tester)}'s team guidance (ZOH reads it on every text, never quotes it): "${line}".${clash}`,
        apply: async () => {
          await addGuidance(ctx.db, ctx.tester, line, ctx.founder, ctx.now);
          return "Added to their guidance.";
        },
      };
    },
  },
  plan_request: {
    tool: {
      name: "plan_request",
      description:
        'Draft something to bring to the tester in your own words: what to do, specific enough for the texting coach (a suggestion, a link as is, a question). question: it asks them something whose answer the founders want back (alert_on_answer: false only if they say they don\'t need to hear). when, as agreed with the founders: naturally (default: the morning text or your next reply), morning (only the morning text), own_text (its own text, a manual nudge; at: when, or now). at: their local "YYYY-MM-DD HH:MM" (own_text: when it goes; otherwise not before then). too_late_after: their local time after which it\'s dropped instead of sent late. why: the founders\' reason, from this chat.' + APPROVED_DOC,
      input_schema: {
        type: "object",
        properties: {
          what: { type: "string" },
          why: { type: "string" },
          question: { type: "boolean" },
          alert_on_answer: { type: "boolean" },
          when: { type: "string", enum: ["naturally", "morning", "own_text"] },
          at: { type: "string" },
          too_late_after: { type: "string" },
          ...approvedProps,
        },
        required: ["what"],
      },
    },
    async prepare(ctx, input) {
      const { what, why, question = false, alert_on_answer = true, when = "naturally", at, too_late_after, exactly = false, ...wording } = parse(
        z
          .object({
            what: text(1000),
            why: text(500).optional(),
            ...approvedFields,
            question: z.boolean().optional(),
            alert_on_answer: z.boolean().optional(),
            when: z.enum(["naturally", "morning", "own_text"]).optional(),
            at: localStamp.optional(),
            too_late_after: localStamp.optional(),
          })
          .strict(),
        input,
      );
      const t = ctx.tester;
      stopped(t);
      const delivery = when === "naturally" ? "natural" : when;
      const words = approvedWords(wording);
      if (words && delivery !== "own_text") throw new CapabilityError(OWN_TEXT_ONLY);
      needsWhy(words, why);
      if (delivery === "morning" && t.phase !== "active") throw new CapabilityError(`They're in ${t.phase}: no morning texts yet. Use naturally (your next reply) or own_text.`);
      const asked = at ? zoned(at, t.timeZone) : undefined;
      notPast(asked, ctx.now);
      if (delivery === "own_text") withinSchedule(asked, ctx.now);
      const dueAt = delivery === "own_text" ? new Date(Math.max(asked?.getTime() ?? 0, ctx.now.getTime())) : asked;
      // #48: quiet hours that day, fitted around its step.
      const clock = await withDaySteps(ctx.db, t, ctx.now);
      if (delivery === "own_text" && quietNow(dueAt!, clock)) {
        const q = quietOn(serviceDate(dueAt!, clock), clock);
        throw new CapabilityError(
          `That's inside their quiet hours (${q.start} to ${q.end} their time): your own texts never go then. Offer ${localClock(new Date(nextMorning(dueAt!, clock)), t.timeZone)} their time, or send_text with even_in_quiet_hours if the founders want their own words sent now.`,
        );
      }
      // Its own text is about that day: by default, too late once their day ends (quiet hours start).
      const expiresAt = too_late_after ? zoned(too_late_after, t.timeZone) : delivery === "own_text" ? new Date(dayBounds(serviceDate(dueAt!, clock), clock).end) : undefined;
      if (expiresAt && expiresAt <= (dueAt ?? ctx.now)) throw new CapabilityError("too_late_after has to be after it can go out.");
      const until = expiresAt ? ` Dropped if it can't go out by ${theirs(expiresAt, t)}.` : "";
      const where =
        delivery === "own_text"
          ? `as its own text, ${dueAt!.getTime() <= ctx.now.getTime() + 60_000 ? "within a minute of your go-ahead" : `at ${theirs(dueAt!, t)}`}`
          : `${delivery === "morning" ? "with the morning text" : "in its next text to them that fits"}${dueAt ? `, not before ${theirs(dueAt, t)}` : ""}`;
      // #169: a question's answer comes back as an alert, unless the founders switched it off.
      const answers = question ? (alert_on_answer ? " A question: you'll get an alert when they answer (or don't)." : " A question: their answer is saved, with no alert.") : "";
      const timed = asked && asked > ctx.now ? { dueAt: asked, tooLateAt: expiresAt! } : undefined;
      if (words) {
        // #434: the founders approved these words. The request holds them (so no reply rewords it first) and the
        // scheduled text carries what it's for and why, for ZOH's review if they text before it goes.
        return {
          summary: `Text ${nameOf(t)} these approved words, as ZOH, ${where}${exactly ? ", locked" : ""}: "${words}"${until}${answers}${sameWaiting(ctx, words, true)}`,
          apply: async () => {
            const row = await addRequest(ctx.db, { testerId: t.id, author: ctx.founder, body: words, exact: true, sendNow: false, dueAt, delivery, expiresAt, at: ctx.now, question, alertOnAnswer: alert_on_answer });
            queued(await createSendTextEntry(ctx.db, { tester: t, body: words, reason: `Founder request [${requestRef(row.id)}]`, now: ctx.now, createdByRef: `request:${row.id}`, adjustable: !exactly, why: background(what, why), ...(timed ? { timed } : {}) }));
            return `Queued [${requestRef(row.id)}] ${where}.`;
          },
        };
      }
      return {
        summary: `ZOH ${question ? "asks" : "brings this up with"} ${nameOf(t)} in its own words, ${where}: ${what}.${until}${answers}${sameWaiting(ctx, what, false)}`,
        apply: async () => {
          const row = await addRequest(ctx.db, { testerId: t.id, author: ctx.founder, body: why ? `${what} (The team's reasoning: ${why})` : what, exact: false, sendNow: false, dueAt, delivery, expiresAt, at: ctx.now, question, alertOnAnswer: alert_on_answer });
          // #392: only its own text is a schedule entry. Natural and morning requests ride a reply or the morning
          // text as the request itself: a second record of one went out on its own and never closed the request.
          if (delivery === "own_text") {
            // #394: one set for a time waits for it (it used to be due right away).
            queued(await createOwnTextEntry(ctx.db, { tester: t, body: what, reason: `Founder request [${requestRef(row.id)}]`, now: ctx.now, createdByRef: `request:${row.id}`, ...(timed ? { timed } : {}) }));
          }
          return `Queued [${requestRef(row.id)}] ${where}.`;
        },
      };
    },
  },
  send_text: {
    tool: {
      name: "send_text",
      description:
        'Draft a text in the founders\' exact words, sent as ZOH word for word (copy their words exactly; never reword them). file: a file the founders attached ([file id] in the thread), sent with it; then words are theirs if they gave any, else your one line about it. A text that replaces one with a file keeps that file; file: "none" only when the founders say to drop it. at: their local "YYYY-MM-DD HH:MM" (default: right away). even_in_quiet_hours: only when the founders say to send it now even though it\'s late or early for them. Never past a stop; dropped at the end of that day if it couldn\'t go out.',
      input_schema: {
        type: "object",
        properties: { words: { type: "string" }, file: { type: "string" }, at: { type: "string" }, even_in_quiet_hours: { type: "boolean" }, exactly: { type: "boolean" }, why: { type: "string" } },
        required: ["words"],
      },
    },
    async prepare(ctx, input) {
      const { words, file, at, even_in_quiet_hours = false, exactly = true, why } = parse(
        z.object({ words: text(1000), file: text(40).optional(), at: localStamp.optional(), even_in_quiet_hours: z.boolean().optional(), exactly: z.boolean().optional(), why: text(500).optional() }).strict(),
        input,
      );
      const t = ctx.tester;
      stopped(t);
      // #168: a founder's file goes with it: one they attached in this tester's thread, and one ZOH could read.
      const attached = file ? await attachedFile(ctx.db, t.id, file) : undefined;
      if (file && !attached) throw new CapabilityError(`No file ${file} in their thread.`);
      if (attached?.mediaAccount?.startsWith("Couldn't")) throw new CapabilityError(`That file couldn't be read, so it can't be sent with a line about it: ${attached.mediaAccount} Tell the founders.`);
      const { timed, dueAt, expiresAt, when } = await approvedTiming(ctx, at, even_in_quiet_hours);
      return {
        summary: `Text ${nameOf(t)} word for word, as ZOH, ${when}${attached ? `, with ${attached.mediaName ? `"${attached.mediaName}"` : "the file"}${attached.mediaPartial ? " (only partly watched or read)" : ""}` : ""}: "${words}"${sameWaiting(ctx, words, true)}`,
        apply: async () => {
          const media = attached ? await fileForSending(ctx, attached) : undefined;
          const row = await addRequest(ctx.db, {
            testerId: t.id,
            author: ctx.founder,
            body: words,
            exact: true,
            sendNow: even_in_quiet_hours,
            dueAt,
            expiresAt,
            at: ctx.now,
            ...(media ? { media } : {}),
          });
          // #261 PR 2: also create a schedule entry for the dispatcher. #394: linked to the request (a cancel reaches
          // it), and one set for a time waits for it.
          queued(await createSendTextEntry(ctx.db, { tester: t, body: words, reason: `Founder send_text [${requestRef(row.id)}]`, now: ctx.now, sendNow: even_in_quiet_hours, createdByRef: `request:${row.id}`, adjustable: !exactly, ...(why ? { why } : {}), ...(timed ? { timed } : {}) }));
          return `Queued word for word [${requestRef(row.id)}], ${when}.`;
        },
      };
    },
  },
  suggest_next_step: {
    tool: {
      name: "suggest_next_step",
      description:
        "Draft a next step the founders decided on for this tester (#63). Once confirmed it's approved by that founder; the texting coach brings it up as its own idea when it fits. goal: the goal it builds on (its name or slug). kind: deepen (more of the same habit; the streak carries on), upgrade (a harder or different version, incl. a different step; a new streak), new_focus (move the focus to another goal, named in new_goal). proposal: what to propose, in plain words. reasoning: their why, if they gave one. Only once the goal and kind are clear: ask the founders first if not. A different time, place, days, proof or length: propose_plan_change." + PROPOSAL_WHEN_DOC,
      input_schema: {
        type: "object",
        properties: {
          goal: { type: "string" },
          kind: { type: "string", enum: [...SUGGESTION_KINDS] },
          proposal: { type: "string" },
          reasoning: { type: "string" },
          new_goal: { type: "string" },
          when: { type: "string", enum: [...PROPOSAL_WHEN] },
          at: { type: "string" },
          ...approvedProps,
        },
        required: ["goal", "kind", "proposal"],
      },
    },
    async prepare(ctx, input) {
      const { goal, kind, proposal, reasoning, new_goal, when, at, exactly = false, ...wording } = parse(
        z
          .object({ goal: text(80), kind: z.enum(SUGGESTION_KINDS), proposal: text(1000), reasoning: text(500).optional(), new_goal: text(80).optional(), when: z.enum(PROPOSAL_WHEN).optional(), at: localStamp.optional(), ...approvedFields })
          .strict(),
        input,
      );
      stopped(ctx.tester, "a next step can't reach them");
      const titles = await goalTitles(ctx.db);
      const find = (name: string) => {
        const wanted = name.trim().toLowerCase();
        return [...titles.values()].find((g) => g.slug.toLowerCase() === wanted || g.title.toLowerCase() === wanted);
      };
      const known = () => [...titles.values()].map((g) => `${g.slug} (${g.title})`).join(", ");
      const base = find(goal);
      if (!base) throw new CapabilityError(`No goal "${goal}". Goals: ${known()}.`);
      const next = new_goal ? find(new_goal) : undefined;
      if (kind === "new_focus" && !next) throw new CapabilityError(`A new focus needs new_goal, the goal to move to. Goals: ${known()}.`);
      await notAlreadyWaiting(ctx, { goalSlug: base.slug, kind, proposal, ...(next ? { newGoalSlug: next.slug } : {}) });
      const words = approvedWords(wording);
      const { delivery, how, timed } = await proposalTiming(ctx, when, at, !!words);
      needsWhy(words, reasoning);
      const label = `${kind.replace("_", " ")} on ${base.title}${next ? ` → ${next.title}` : ""}`;
      return {
        summary: words
          ? `File a next step for ${nameOf(ctx.tester)} (${label}): "${proposal}". It's raised with these approved words, ${how}${exactly ? ", locked" : ""}: "${words}"`
          : `File a next step for ${nameOf(ctx.tester)} (${label}): "${proposal}". ZOH raises it as its own idea, ${how}, and asks first.`,
        apply: async () => {
          const s = await addFounderSuggestion(ctx.db, { testerId: ctx.tester.id, goalSlug: base.slug, kind, proposal, reasoning, newGoalSlug: next?.slug, delivery, by: ctx.founder, at: ctx.now });
          // #434: only its own text is a scheduled text, linked to the next step (#394: cancelling that cancels it; the
          // wake-up reads the whole of it through the link). One for the morning or ZOH's next fitting text waits on
          // the sheet for that text: as an entry it went out on its own within a minute.
          if (delivery === "own_text") {
            queued(await ownText(ctx, { suggestionId: s.id, purpose: `Suggestion: ${proposal.slice(0, 100)}`, why: `${ctx.founder}: ${kind.replace("_", " ")}`, words, adjustable: !exactly, background: background(proposal, reasoning), timed }));
          }
          return `Filed [${suggestionRef(s.id)}], approved by ${ctx.founder}: ZOH raises it ${how}.`;
        },
      };
    },
  },
  propose_plan_change: {
    tool: {
      name: "propose_plan_change",
      description:
        'Draft a change to the tester\'s plan for ZOH to ask them about: only what changes. commitment: the e: ref of the commitment to change (required when they have more than one). time: their local 24-hour "HH:MM". days: step days (mon..sun). proof: photo, screenshot, voice, document or video (proof_note: which one). minutes: how long. why: the founders\' reason, if given. Nothing changes until the tester says yes; they can tweak it. A different step (more, harder, another activity): suggest_next_step.' + PROPOSAL_WHEN_DOC,
      input_schema: {
        type: "object",
        properties: {
          commitment: { type: "string", description: "The e: ref of the commitment to change (required when they have more than one open commitment)" },
          time: { type: "string" },
          place: { type: "string" },
          days: { type: "array", items: { type: "string", enum: [...WEEKDAYS] } },
          proof: { type: "string", enum: [...PROOF_METHODS] },
          proof_note: { type: "string" },
          minutes: { type: "integer" },
          why: { type: "string" },
          when: { type: "string", enum: [...PROPOSAL_WHEN] },
          at: { type: "string" },
          ...approvedProps,
        },
      },
    },
    async prepare(ctx, input) {
      const p = parse(
        z
          .object({
            commitment: text(20).optional(),
            time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24-hour "HH:MM"').optional(),
            place: text(120).optional(),
            days: z.array(z.enum(WEEKDAYS)).min(MIN_DAYS_PER_WEEK, `at least ${MIN_DAYS_PER_WEEK} days`).optional(),
            proof: z.enum(PROOF_METHODS).optional(),
            proof_note: text(120).optional(),
            minutes: z.number().int().min(1).max(600).optional(),
            why: text(500).optional(),
            when: z.enum(PROPOSAL_WHEN).optional(),
            at: localStamp.optional(),
            ...approvedFields,
          })
          .strict(),
        input,
      );
      const t = ctx.tester;
      stopped(t, "a plan change can't reach them");
      // #465 N14: require an open commitment instead of a locked plan.
      const openCommitments = await ctx.db
        .select({ id: memoryEntries.id, text: memoryEntries.text })
        .from(memoryEntries)
        .where(and(eq(memoryEntries.testerId, t.id), eq(memoryEntries.type, "commitment"), eq(memoryEntries.status, "open")));
      if (t.phase !== "active" || !openCommitments.length) throw new CapabilityError("They have no open commitment: there's nothing to change. Tell the founders.");
      let commitment: { id: string; text: string };
      if (openCommitments.length === 1 && !p.commitment) {
        commitment = openCommitments[0]!;
      } else if (openCommitments.length === 1 && p.commitment) {
        // Validate the ref even with one commitment.
        const prefix = p.commitment.replace(/^e:/, "");
        if (!openCommitments[0]!.id.startsWith(prefix)) throw new CapabilityError(`No open commitment matches "${p.commitment}". The only one is e:${openCommitments[0]!.id.slice(0, 8)} "${openCommitments[0]!.text}".`);
        commitment = openCommitments[0]!;
      } else if (p.commitment) {
        // Resolve the e: ref to a commitment id.
        const prefix = p.commitment.replace(/^e:/, "");
        const match = openCommitments.find((c) => c.id.startsWith(prefix));
        if (!match) throw new CapabilityError(`No open commitment matches "${p.commitment}". Choices: ${openCommitments.map((c) => `e:${c.id.slice(0, 8)} "${c.text}"`).join(", ")}.`);
        commitment = match;
      } else {
        throw new CapabilityError(`They have ${openCommitments.length} open commitments. Use the commitment input to name which one: ${openCommitments.map((c) => `e:${c.id.slice(0, 8)} "${c.text}"`).join(", ")}.`);
      }
      // Show the current rhythm as "now". Rhythms have status "open" and link through servesCommitments.
      const [rhythm] = await ctx.db
        .select({ text: memoryEntries.text })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntryAccountability.entryId, memoryEntries.id))
        .where(and(eq(memoryEntries.testerId, t.id), eq(memoryEntries.type, "rhythm"), eq(memoryEntries.status, "open"), sql`${commitment.id} = ANY(${memoryEntryAccountability.servesCommitments})`))
        .limit(1);
      const changes: PlanChanges = {
        ...(p.time !== undefined ? { stepTime: p.time } : {}),
        ...(p.place !== undefined ? { place: p.place } : {}),
        ...(p.days !== undefined ? { days: p.days } : {}),
        ...(p.proof !== undefined ? { proof: p.proof } : {}),
        ...(p.proof_note !== undefined ? { proofNote: p.proof_note } : {}),
        ...(p.minutes !== undefined ? { minutes: p.minutes } : {}),
      };
      if (!Object.keys(changes).length) throw new CapabilityError("No changes specified.");
      const rawProposal = describeChanges(changes);
      // When >1 commitment, include which one so ZOH knows what it's about.
      const multi = openCommitments.length > 1;
      const proposal = multi ? `${rawProposal} (on "${commitment.text}")` : rawProposal;
      const goalSlug = t.goalSlug ?? "";
      // The duplicate check includes the proposal text, which carries the commitment when multi.
      await notAlreadyWaiting(ctx, { goalSlug, kind: PLAN_ADJUST, proposal, planChanges: changes });
      const now = rhythm ? rhythm.text : commitment.text;
      const words = approvedWords(p);
      const { delivery, how, timed } = await proposalTiming(ctx, p.when, p.at, !!words);
      needsWhy(words, p.why);
      const commitmentLabel = multi ? ` on "${commitment.text}"` : "";
      return {
        summary: words
          ? `Propose to ${nameOf(t)}${commitmentLabel}: ${rawProposal} (now: ${now}). It's asked with these approved words, ${how}${p.exactly ? ", locked" : ""}: "${words}" Nothing changes until they say yes, and they can tweak it.`
          : `Propose to ${nameOf(t)}${commitmentLabel}: ${rawProposal} (now: ${now}). ZOH asks them first, ${how}; nothing changes until they say yes, and they can tweak it.`,
        apply: async () => {
          const s = await addFounderSuggestion(ctx.db, { testerId: t.id, goalSlug, kind: PLAN_ADJUST, proposal, reasoning: p.why, planChanges: changes, delivery, by: ctx.founder, at: ctx.now });
          // #434: only its own text is a scheduled text (see suggest_next_step).
          if (delivery === "own_text") {
            queued(await ownText(ctx, { suggestionId: s.id, purpose: `Plan change: ${proposal.slice(0, 100)}`, why: `${ctx.founder}: plan change`, words, adjustable: !p.exactly, background: background(`Plan change: ${proposal}`, p.why), timed }));
          }
          return `Proposed [${suggestionRef(s.id)}]: ZOH raises it ${how}.`;
        },
      };
    },
  },
  decide_suggestion: {
    tool: {
      name: "decide_suggestion",
      description:
        "Draft the founders' decision on a next step waiting for them (by its id): approve, reject, or change (kind and proposal: what they want instead). reason: their why, if given. The same as the card's buttons, once confirmed.",
      input_schema: {
        type: "object",
        properties: {
          suggestion: { type: "string" },
          decision: { type: "string", enum: ["approve", "reject", "change"] },
          kind: { type: "string", enum: [...SUGGESTION_KINDS] },
          proposal: { type: "string" },
          reason: { type: "string" },
        },
        required: ["suggestion", "decision"],
      },
    },
    async prepare(ctx, input) {
      const d = parse(
        z
          .object({
            suggestion: text(40),
            decision: z.enum(["approve", "reject", "change"]),
            kind: z.enum(SUGGESTION_KINDS).optional(),
            proposal: text(1000).optional(),
            reason: text(500).optional(),
          })
          .strict(),
        input,
      );
      const s = findSuggestion(await listSuggestions(ctx.db, ctx.tester.id), d.suggestion);
      if (!s) throw new CapabilityError(`No next step ${d.suggestion} for this tester.`);
      if (s.decision !== "waiting") throw new CapabilityError(`Already ${s.decision}${s.decidedBy ? ` by ${s.decidedBy}` : ""}: nothing to decide.`);
      if (d.decision === "change" && (!d.kind || !d.proposal)) throw new CapabilityError("A change needs kind and proposal: what they want instead.");
      const why = d.reason ? ` (why: ${d.reason})` : "";
      const summary =
        d.decision === "approve"
          ? `Approve: ${s.proposal}${why}. ZOH raises it as its own idea.`
          : d.decision === "reject"
            ? `Reject: ${s.proposal}${why}. It never reaches ${nameOf(ctx.tester)}.`
            : `Change it to ${d.kind!.replace("_", " ")}: "${d.proposal}"${why}. ZOH raises that instead.`;
      return {
        summary,
        apply: async () => {
          const decision: Decision =
            d.decision === "approve"
              ? { decision: "approved", reason: d.reason }
              : d.decision === "reject"
                ? { decision: "rejected", reason: d.reason }
                : { decision: "changed", kind: d.kind!, proposal: d.proposal!, reason: d.reason };
          try {
            await decideSuggestion(ctx.db, { testerId: ctx.tester.id, suggestionId: s.id, by: ctx.founder, at: ctx.now, ...decision });
          } catch (err) {
            if (err instanceof SuggestionError) throw new CapabilityError(err.message);
            throw err;
          }
          return `${decision.decision[0]!.toUpperCase()}${decision.decision.slice(1)} by ${ctx.founder}.`;
        },
      };
    },
  },
  cancel: {
    tool: {
      name: "cancel",
      description: "Draft cancelling something not played out yet, by its id: an open request (OPEN REQUESTS) or a next step the founders approved that ZOH hasn't raised yet.",
      input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
    async prepare(ctx, input) {
      const { id } = parse(z.object({ id: text(40) }).strict(), input);
      const request = findRequest(ctx.open, id);
      if (request) {
        return {
          summary: `Cancel: ${short(request.body)}. It won't go out.`,
          apply: async () => {
            if (!(await cancelRequest(ctx.db, { testerId: ctx.tester.id, requestId: request.id, at: ctx.now, by: ctx.founder }))) throw new CapabilityError("It's no longer pending (it went out, or is going out now).");
            return `Cancelled [${requestRef(request.id)}].`;
          },
        };
      }
      const s = findSuggestion(await listSuggestions(ctx.db, ctx.tester.id), id);
      if (!s) throw new CapabilityError(`Nothing open with id ${id}.`);
      if (s.decision === "waiting") throw new CapabilityError("That one waits for the founders: decide_suggestion reject.");
      if (raisedAwaiting(s)) throw new CapabilityError("ZOH already raised it with them: use take_back, so they're told it's off.");
      if (!readyToRaise(s)) throw new CapabilityError(`It already played out (${s.outcome ?? s.decision}).`);
      return {
        summary: `Cancel: ${short(s.proposal)}. ZOH won't raise it.`,
        apply: async () => {
          if (!(await cancelSuggestion(ctx.db, { testerId: ctx.tester.id, suggestionId: s.id, by: ctx.founder, at: ctx.now }))) throw new CapabilityError("It already played out (ZOH raised it, or is raising it now).");
          return `Cancelled [${suggestionRef(s.id)}].`;
        },
      };
    },
  },
  take_back: {
    tool: {
      name: "take_back",
      description: "Draft taking back a next step or plan change ZOH already raised with them (by its id): it's withdrawn, and ZOH tells them in its next text, in its own words. say: what the founders want it to tell them (\"let's keep your evenings as they are\").",
      input_schema: { type: "object", properties: { suggestion: { type: "string" }, say: { type: "string" } }, required: ["suggestion"] },
    },
    async prepare(ctx, input) {
      const { suggestion, say } = parse(z.object({ suggestion: text(40), say: text(500).optional() }).strict(), input);
      stopped(ctx.tester);
      const s = findSuggestion(await listSuggestions(ctx.db, ctx.tester.id), suggestion);
      if (!s || !raisedAwaiting(s)) throw new CapabilityError(`No raised next step ${suggestion} waiting on their answer${s && readyToRaise(s) ? ": it isn't raised yet, so cancel it" : ""}.`);
      const tell = say ?? "never mind that idea for now";
      return {
        summary: `Take back: ${short(s.proposal)}. ZOH tells ${nameOf(ctx.tester)} in its next text, in its own words: ${tell}.`,
        apply: async () => {
          if (!(await withdrawSuggestion(ctx.db, { testerId: ctx.tester.id, suggestionId: s.id, by: ctx.founder, at: ctx.now }))) throw new CapabilityError("They already answered it.");
          await addRequest(ctx.db, { testerId: ctx.tester.id, author: ctx.founder, body: `Take back the idea you raised (${s.proposal}): ${tell}`, exact: false, sendNow: false, at: ctx.now });
          // #261 PR 2: "in its next text" = morning entry.
          await createMorningEntry(ctx.db, { tester: ctx.tester, purpose: `Take back: ${s.proposal.slice(0, 80)}`, why: `${ctx.founder}: take back`, now: ctx.now });
          return "Taken back; ZOH tells them in its next text.";
        },
      };
    },
  },
  mark_alert: {
    tool: {
      name: "mark_alert",
      description: "Draft marking an alert (by its id) as handled: a plan to review becomes reviewed (the plan is already active; this records that a founder looked), anything else seen. One about a next step waiting for the founders clears when they decide it (decide_suggestion), not here.",
      input_schema: { type: "object", properties: { alert: { type: "string" } }, required: ["alert"] },
    },
    async prepare(ctx, input) {
      const { alert: ref } = parse(z.object({ alert: text(40) }).strict(), input);
      const wanted = ref.trim().toLowerCase().replace(/^\[|\]$/g, "");
      const rows = wanted.length >= 8 ? await ctx.db.select().from(consoleMessages).where(and(eq(consoleMessages.testerId, ctx.tester.id), eq(consoleMessages.kind, "alert"))) : [];
      const alert = rows.find((r) => r.id.startsWith(wanted));
      if (!alert) throw new CapabilityError(`No alert ${ref} for this tester.`);
      if (alert.seenAt) throw new CapabilityError(`Already ${alert.topic === PLAN_REVIEW_TOPIC ? "reviewed" : "seen"} by ${alert.seenBy}.`);
      const review = alert.topic === PLAN_REVIEW_TOPIC;
      return {
        summary: `${review ? "Mark reviewed" : "Mark seen"}: ${alert.body}.${review ? " Their plan is already active; this records that you've looked." : ""}`,
        apply: async () => {
          await markAlertSeen(ctx.db, { testerId: ctx.tester.id, alertId: alert.id, by: ctx.founder, at: ctx.now });
          return review ? "Marked reviewed." : "Marked seen.";
        },
      };
    },
  },
  change_schedule: {
    tool: {
      name: "change_schedule",
      description:
        'Draft one change to what\'s planned for them (SCHEDULE), by the id or name shown there. create_reminder: a text at a time (due_at, purpose), written by you then and theirs to move or cancel like their own reminder; something from the team they shouldn\'t be able to drop is a plan_request. change: move or reword a planned text (entry_id with new_due_at, new_purpose), or retime a repeating one (rule_id with window, days). cancel: drop a planned text (entry_id). stop_rule, start_rule: a repeating text off or on (rule_id). create_rule: a new repeating text (title, guidance, days, window). Times are theirs, "YYYY-MM-DD HH:MM". reason: why the founders want it, in a line, whenever they said.',
      input_schema: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...SCHEDULE_ACTIONS] },
          due_at: { type: "string" },
          purpose: { type: "string" },
          title: { type: "string" },
          guidance: { type: "string" },
          days: { description: 'step_days, rest_days, every_day, or a weekday list like ["mon","wed","fri"]' },
          window: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] },
          entry_id: { type: "string" },
          rule_id: { type: "string" },
          new_due_at: { type: "string" },
          new_purpose: { type: "string" },
          reason: { type: "string" },
        },
        required: ["action"],
      },
    },
    async prepare(ctx, input) {
      const { summary, toolInput, done, behind, movedTo } = await scheduleChange(ctx, parse(SCHEDULE_CHANGE, input));
      // The coach's own schedule tool, with the founder as who's acting: every check it makes for a tester's ask
      // (quiet hours, the two-week limit, the one text that stays around the step) is made here too.
      const run = async (db: Db) =>
        runTool(db, await loadCoachState(db, ctx.tester, { now: ctx.now, isFirstText: false }), "manage_schedule", toolInput, ctx.now, { founder: ctx.founder, checker: ctx.checker });
      // Tried and undone first, so a change that would be refused never becomes a card.
      const tried = await undone(ctx.db, run);
      if (!tried.ok) throw new CapabilityError(tried.error);
      return {
        summary,
        apply: async () => {
          const result = await run(ctx.db);
          if (!result.ok) throw new CapabilityError(result.error);
          // A cancelled text takes what's behind it along (the console's own cancel does the same): a request left
          // open would be raised in ZOH's next reply, the very thing the founders just cancelled. A moved text's
          // request moves with it, for the same reason.
          const [kind, id] = (behind ?? "").split(":");
          if (kind === "request" && id && movedTo) {
            const clock = await withDaySteps(ctx.db, ctx.tester, ctx.now);
            await moveRequest(ctx.db, { testerId: ctx.tester.id, requestId: id, dueAt: movedTo, dayEnd: new Date(dayBounds(serviceDate(movedTo, clock), clock).end) });
            return done ?? result.message;
          }
          if (kind === "request" && id) await cancelRequest(ctx.db, { testerId: ctx.tester.id, requestId: id, at: ctx.now, by: ctx.founder });
          if (kind === "suggestion" && id) await cancelSuggestion(ctx.db, { testerId: ctx.tester.id, suggestionId: id, by: ctx.founder, at: ctx.now });
          return done ?? result.message;
        },
      };
    },
  },
};

const NO_TEXT = "No pending text with that id: it already went out or was cancelled. SCHEDULE shows what's planned.";
const NO_REPEATING = "No repeating text with that name or id. SCHEDULE shows what's set.";

/**
 * Runs a change and rolls it back: what it would answer, with nothing written. Only database writes are undone, so
 * what runs here must do nothing else (no text sent, no planner run, no outside call): see manage_schedule.
 */
async function undone(db: Db, run: (db: Db) => Promise<ToolResult>): Promise<ToolResult> {
  const rollback = new Error("undone");
  let result: ToolResult | undefined;
  try {
    // A transaction has the same query API as the database, as in confirmInTransaction.
    await db.transaction(async (tx) => {
      result = await run(tx as unknown as Db);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
  return result!;
}

/**
 * #433: a founder's schedule change as its card says it, and as the coach's schedule tool takes it. The founder's
 * reason (or, with none, the bare fact) goes where the planner and the text's writer read it: the text's why on an
 * add, move or reword, the outcome on a cancel, so they work around the change with nothing in code holding it.
 */
async function scheduleChange(
  ctx: CapabilityContext,
  c: z.infer<typeof SCHEDULE_CHANGE>,
): Promise<{ summary: string; toolInput: Record<string, unknown>; done?: string; /** A cancelled or moved text's request or next step ("request:<id>", "suggestion:<id>"): cancelled with it, a request's time moved with it. */ behind?: string; movedTo?: Date }> {
  const tz = ctx.tester.timeZone;
  const because = c.reason ? `: ${c.reason}` : "";
  const why = c.reason ? ` Why: ${c.reason}` : "";
  const when = (stamp: string) => zonedTime(stamp.slice(0, 10), stamp.slice(11, 16), tz);
  const entry = async () => {
    const found = c.entry_id ? (await pendingEntries(ctx.db, ctx.tester.id)).find((e) => e.id === c.entry_id) : undefined;
    if (!found) throw new CapabilityError(NO_TEXT);
    const rule = found.ruleId ? (await rulesWithKeys(ctx.db, ctx.tester.id)).find((r) => r.id === found.ruleId) : undefined;
    return { ...found, label: rule ? rule.title.replace(/_/g, " ") : short(found.purpose, 60) };
  };
  const repeating = async () => {
    if (c.rule_id === EXTRAS) return "the planner's extra texts";
    const rule = c.rule_id ? await findRule(ctx.db, ctx.tester, c.rule_id) : undefined;
    if (!rule) throw new CapabilityError(NO_REPEATING);
    return `"${rule.title.replace(/_/g, " ")}"`;
  };
  switch (c.action) {
    case "create_reminder": {
      if (!c.due_at || !c.purpose) throw new CapabilityError("create_reminder needs due_at and purpose.");
      return {
        summary: `Add a text: ${short(c.purpose)}, ${theirs(when(c.due_at), ctx.tester)}. ZOH writes it then; it's theirs to move or cancel.${why}`,
        toolInput: { action: c.action, due_at: c.due_at, purpose: c.purpose, why: `${ctx.founder} added this${because}`, reason: `${ctx.founder} added it${because}` },
        done: "Added.",
      };
    }
    case "change": {
      if (c.entry_id) {
        if (!c.new_due_at && !c.new_purpose) throw new CapabilityError("change needs new_due_at or new_purpose.");
        const e = await entry();
        const from = localTime(e.dueAt, tz);
        const to = c.new_due_at ? localTime(when(c.new_due_at), tz) : undefined;
        // "This one text": the planner reads the note, and a one-off change isn't a new standing time or wording.
        const note = `${ctx.founder} ${[to ? `moved this one text from ${from} to ${to}${e.ruleId ? " (its usual time stands)" : ""}` : "", c.new_purpose ? (to ? "reworded it" : "reworded this one text") : ""].filter(Boolean).join(" and ")}${because}`;
        const reworded = c.new_purpose ? ` Now for: ${short(c.new_purpose)}.` : "";
        return {
          summary: to ? `Move: ${e.label}, ${from} → ${to} their time.${reworded}${why}` : `Reword: ${e.label}, ${from} their time.${reworded}${why}`,
          toolInput: { action: c.action, entry_id: e.id, new_due_at: c.new_due_at, new_purpose: c.new_purpose, why: note.length > 270 ? note : `${short(e.why, 297 - note.length)} | ${note}`, reason: note },
          done: to ? "Moved." : "Reworded.",
          ...(c.new_due_at && e.createdByRef?.startsWith("request:") ? { behind: e.createdByRef, movedTo: when(c.new_due_at) } : {}),
        };
      }
      const name = await repeating();
      const parts = [c.days !== undefined ? `on ${Array.isArray(c.days) ? c.days.join(", ") : c.days.replace(/_/g, " ")}` : "", c.window ? `at ${c.window.from} to ${c.window.to}` : "", c.guidance ? `for: ${short(c.guidance)}` : ""].filter(Boolean);
      if (!parts.length) throw new CapabilityError("change needs what changes: days, window or guidance.");
      return {
        summary: `Change ${name}: ${parts.join(", ")}. What's planned from it follows.${why}`,
        toolInput: { action: c.action, rule_id: c.rule_id, days: c.days, window: c.window, guidance: c.guidance, reason: `${ctx.founder} changed it${because}` },
      };
    }
    case "cancel": {
      const e = await entry();
      const behind = e.createdByRef && /^(request|suggestion):/.test(e.createdByRef) ? e.createdByRef : undefined;
      return {
        summary: `Cancel: ${e.label}, ${theirs(e.dueAt, ctx.tester)}. It won't go out.${behind ? ` Its ${behind.startsWith("request") ? "request" : "next step"} is cancelled with it.` : ""}${why}`,
        toolInput: { action: c.action, entry_id: e.id, reason: `${ctx.founder} cancelled this one text${because}` },
        done: "Cancelled.",
        ...(behind ? { behind } : {}),
      };
    }
    case "stop_rule":
    case "start_rule": {
      const off = c.action === "stop_rule";
      return {
        summary: `Turn ${off ? "off" : "on"} ${await repeating()}.${off ? " What's planned from it is cancelled." : ""}${why}`,
        toolInput: { action: c.action, rule_id: c.rule_id, reason: `${ctx.founder} turned it ${off ? "off" : "on"}${because}` },
      };
    }
    case "create_rule": {
      if (!c.title || !c.guidance || c.days === undefined || !c.window) throw new CapabilityError("create_rule needs title, guidance, days and window.");
      return {
        summary: `Add a repeating text "${c.title}": ${short(c.guidance)}, on ${Array.isArray(c.days) ? c.days.join(", ") : c.days.replace(/_/g, " ")}, at ${c.window.from} to ${c.window.to}, from tomorrow.${why}`,
        toolInput: { action: c.action, title: c.title, guidance: c.guidance, days: c.days, window: c.window, reason: `${ctx.founder} added it${because}` },
      };
    }
  }
}

/** A founder's plan change in plain words: "step at 7:30 am at the gym, on mon, wed, fri, proof by screenshot". */
function describeChanges(c: PlanChanges): string {
  const parts = [
    c.stepTime && `at ${ampm(c.stepTime)}`,
    c.place && `at ${c.place}`,
    c.days && `on ${c.days.join(", ")}`,
    c.minutes && `for ${c.minutes} min`,
    c.proof && `proof by ${c.proof}${c.proofNote ? ` (${c.proofNote})` : ""}`,
    !c.proof && c.proofNote && `proof: ${c.proofNote}`,
  ].filter(Boolean);
  return `step ${parts.join(", ")}`;
}

/** "07:30" → "7:30 am". */
function ampm(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

/** #394: the new item couldn't be filed after its original was cancelled: the whole Do it is undone. */
class ReplaceUndone extends Error {}

/** #434: what a text with approved words is for and why, whole: what ZOH reviews it against if they text before it goes. */
const background = (what: string, why: string | undefined): string => (why ? `${what}. The team's reasoning: ${why}` : what);

/**
 * #434: a next step's or plan change's own text, linked to it (#394: cancelling that cancels it): the approved
 * words, or an entry ZOH writes from the whole of it (read through the link), now or at the time the founders set.
 */
async function ownText(
  ctx: CapabilityContext,
  o: { suggestionId: string; purpose: string; why: string; words?: string; adjustable: boolean; background: string; timed?: { dueAt: Date; tooLateAt: Date } },
): Promise<AddEntryResult | StoreError> {
  const createdByRef = `suggestion:${o.suggestionId}`;
  const timed = o.timed ? { timed: o.timed } : {};
  if (o.words) return createSendTextEntry(ctx.db, { tester: ctx.tester, body: o.words, reason: o.why, now: ctx.now, createdByRef, purpose: o.purpose, adjustable: o.adjustable, why: o.background, ...timed });
  if (o.timed) return addEntry(ctx.db, { testerId: ctx.tester.id, dueAt: o.timed.dueAt, tooLateAt: o.timed.tooLateAt, purpose: o.purpose, why: o.why, createdBy: "founder", createdByRef, reason: "founder own text", now: ctx.now });
  return createNowEntry(ctx.db, { tester: ctx.tester, purpose: o.purpose, why: o.why, now: ctx.now, createdByRef });
}

/** #404: the text behind a card couldn't be scheduled: the whole Do it is undone, so nothing reads "queued" with no text behind it. */
class NotQueued extends Error {}
function queued(result: AddEntryResult | StoreError): void {
  if (!("entry" in result)) throw new NotQueued(`Its text couldn't be scheduled (${result.error}), so nothing was filed.`);
}

/** #394: something still waiting that a draft can replace: an open request, or an approved next step ZOH hasn't raised. */
async function waitingItem(ctx: CapabilityContext, ref: string): Promise<{ ref: string; what: string; cancel(): Promise<boolean> }> {
  const by = { testerId: ctx.tester.id, at: ctx.now, by: ctx.founder };
  const request = findRequest(ctx.open, ref);
  if (request) return { ref: requestRef(request.id), what: request.body, cancel: async () => Boolean(await cancelRequest(ctx.db, { ...by, requestId: request.id })) };
  const s = findSuggestion(await listSuggestions(ctx.db, ctx.tester.id), ref);
  if (s && readyToRaise(s)) return { ref: suggestionRef(s.id), what: decided(s).proposal, cancel: async () => Boolean(await cancelSuggestion(ctx.db, { ...by, suggestionId: s.id })) };
  if (s && raisedAwaiting(s)) throw new CapabilityError("ZOH already raised that one with them, so it can't be replaced. Tell the founders: take_back tells them it's off, and the new one is its own draft.");
  throw new CapabilityError(`Nothing still waiting with id ${ref}: it went out, was cancelled, or isn't an open request or an approved next step. Nothing to replace; tell the founders.`);
}

/**
 * What a draft would do, as its capability checks it now. #394: one that replaces something still waiting says so
 * on the card, and its Do it cancels the original and files the new one together, or does neither.
 */
async function prepareDraft(ctx: CapabilityContext, capability: Capability, input: unknown): Promise<Prepared> {
  const { replaces, ...rest } = (input ?? {}) as Record<string, unknown>;
  const prepared = await capability.prepare(ctx, rest);
  if (typeof replaces !== "string") return prepared;
  const old = await waitingItem(ctx, replaces);
  return {
    summary: `Replace [${old.ref}] (${short(old.what, 80)}) with this. ${prepared.summary}`,
    apply: async () => {
      if (!(await old.cancel())) throw new CapabilityError(`[${old.ref}] went out or is going out now, so nothing was replaced or filed`);
      try {
        return `Replaced [${old.ref}]. ${await prepared.apply()}`;
      } catch (err) {
        if (err instanceof CapabilityError) throw new ReplaceUndone(err.message);
        throw err;
      }
    },
  };
}

/**
 * #155: does a draft, once a founder confirms it (Do it, or a typed yes). Exactly once: the draft flips
 * to confirmed and the capability runs in one transaction, re-checked against things as they are now.
 */
export async function confirmDraft(
  db: Db,
  opts: { testerId: string; draftId: string; founder: string; now: Date; checker: ClaudeModel; files?: CapabilityContext["files"] },
): Promise<{ ok: true; result: string } | { ok: false; error: string }> {
  try {
    return await confirmInTransaction(db, opts);
  } catch (err) {
    if (!(err instanceof ReplaceUndone) && !(err instanceof NotQueued)) throw err;
    // The transaction rolled back (the original is waiting again); the card says why nothing happened.
    const why = err instanceof ReplaceUndone ? `${err.message} Nothing was replaced.` : err.message;
    await db.update(consoleMessages).set({ draftStatus: "failed", draftResult: why }).where(and(eq(consoleMessages.id, opts.draftId), eq(consoleMessages.testerId, opts.testerId), eq(consoleMessages.draftStatus, "draft")));
    return { ok: false, error: why };
  }
}

async function confirmInTransaction(
  db: Db,
  opts: { testerId: string; draftId: string; founder: string; now: Date; files?: CapabilityContext["files"]; checker: ClaudeModel },
): Promise<{ ok: true; result: string } | { ok: false; error: string }> {
  return db.transaction(async (tx) => {
    const [draft] = await tx
      .update(consoleMessages)
      .set({ draftStatus: "confirmed" })
      .where(and(eq(consoleMessages.id, opts.draftId), eq(consoleMessages.testerId, opts.testerId), eq(consoleMessages.kind, "draft"), eq(consoleMessages.draftStatus, "draft")))
      .returning();
    if (!draft) {
      const [row] = await tx.select().from(consoleMessages).where(and(eq(consoleMessages.id, opts.draftId), eq(consoleMessages.testerId, opts.testerId)));
      return { ok: false as const, error: row?.draftStatus ? `Already ${row.draftStatus}${row.draftResult ? `: ${row.draftResult}` : ""}` : "No such draft" };
    }
    const capability = CAPABILITIES[draft.draftAction ?? ""];
    const [tester] = await tx.select().from(testers).where(eq(testers.id, opts.testerId));
    const fail = async (why: string) => {
      await tx.update(consoleMessages).set({ draftStatus: "failed", draftResult: why }).where(eq(consoleMessages.id, draft.id));
      return { ok: false as const, error: why };
    };
    if (!capability || !tester) return fail("It can't be done any more.");
    // A transaction has the same query API as the database (drizzle's PgTransaction); the cast only hides its rollback().
    const txDb = tx as unknown as Db;
    const ctx: CapabilityContext = {
      db: txDb,
      tester,
      founder: opts.founder,
      now: opts.now,
      open: await openRequests(txDb, tester.id),
      budget: { lookups: 0, searches: 0 },
      checker: opts.checker,
      ...(opts.files ? { files: opts.files } : {}),
    };
    try {
      const result = await (await prepareDraft(ctx, capability, draft.draftInput)).apply();
      const done = `${result} (${opts.founder}, ${founderTime(opts.now)})`;
      await tx.update(consoleMessages).set({ draftResult: done }).where(eq(consoleMessages.id, draft.id));
      return { ok: true as const, result: done };
    } catch (err) {
      if (err instanceof CapabilityError) return fail(err.message);
      throw err;
    }
  });
}

/**
 * #169/#168: changes a draft before anyone confirms it (the answer-alert switch, an edit of its words). The new
 * input is checked as the capability would check it, and the card's summary follows. Only while it's a draft.
 */
/** #434: where each kind of draft keeps its brief (what ZOH writes from) and its Why. */
const CARD_FIELDS: Record<string, { brief?: string; why: string }> = {
  send_text: { why: "why" },
  plan_request: { brief: "what", why: "why" },
  suggest_next_step: { brief: "proposal", why: "reasoning" },
  propose_plan_change: { why: "why" },
};

/**
 * #434: the parts of a draft a founder reads and edits on its card. `body`: the approved words, or the brief when
 * ZOH writes it (a plan change's brief is its fields, so it has none). `canSwitch`: it holds approved words, so the
 * card can go between them and "ZOH writes it". Undefined for a draft that isn't a message to the tester.
 */
export function cardFields(
  action: string | null,
  input: Record<string, unknown>,
): { approved: boolean; canSwitch: boolean; locked: boolean; body?: { field: string; value: string }; why: { field: string; value: string } } | undefined {
  const f = CARD_FIELDS[action ?? ""];
  if (!f) return undefined;
  const str = (k: string | undefined) => (k && typeof input[k] === "string" ? (input[k] as string) : undefined);
  const dictated = action === "send_text";
  const approved = dictated || (str("text") !== undefined && input.zoh_writes !== true);
  const field = dictated ? "words" : approved ? "text" : f.brief;
  const value = str(field);
  return {
    approved,
    canSwitch: !dictated && str("text") !== undefined,
    locked: approved && (typeof input.exactly === "boolean" ? input.exactly : dictated),
    ...(field && value !== undefined ? { body: { field, value } } : {}),
    why: { field: f.why, value: str(f.why) ?? "" },
  };
}

/** #434: what a founder changed on a draft's card, as a change to the draft: its body, its Why, the lock, who writes it. */
export function cardChange(form: { text?: string; why?: string; exactly?: boolean; zohWrites?: boolean }) {
  return (input: Record<string, unknown>, action: string | null): Record<string, unknown> => {
    const fields = cardFields(action, input);
    if (!fields) return input;
    // The body is saved under what the card showed, before any switch of who writes it.
    if (fields.body && form.text) input[fields.body.field] = form.text;
    if (form.why !== undefined) {
      if (form.why) input[fields.why.field] = form.why;
      else delete input[fields.why.field];
    }
    if (form.exactly !== undefined) input.exactly = form.exactly;
    if (form.zohWrites !== undefined && fields.canSwitch) input.zoh_writes = form.zohWrites;
    return input;
  };
}

export async function editDraft(
  db: Db,
  opts: { testerId: string; draftId: string; founder: string; now: Date; checker: ClaudeModel; change: (input: Record<string, unknown>, action: string | null) => Record<string, unknown> },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [draft] = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.id, opts.draftId), eq(consoleMessages.testerId, opts.testerId), eq(consoleMessages.kind, "draft"), eq(consoleMessages.draftStatus, "draft")));
  const capability = CAPABILITIES[draft?.draftAction ?? ""];
  const [tester] = await db.select().from(testers).where(eq(testers.id, opts.testerId));
  if (!draft || !capability || !tester) return { ok: false, error: "not a draft any more" };
  const input = opts.change({ ...((draft.draftInput ?? {}) as Record<string, unknown>) }, draft.draftAction);
  const ctx: CapabilityContext = { db, tester, founder: opts.founder, now: opts.now, open: await openRequests(db, tester.id), budget: { lookups: 0, searches: 0 }, checker: opts.checker };
  try {
    const prepared = await prepareDraft(ctx, capability, input);
    const [row] = await db
      .update(consoleMessages)
      .set({ draftInput: input, body: prepared.summary })
      .where(and(eq(consoleMessages.id, draft.id), eq(consoleMessages.draftStatus, "draft")))
      .returning({ id: consoleMessages.id });
    return row ? { ok: true } : { ok: false, error: "not a draft any more" };
  } catch (err) {
    if (err instanceof CapabilityError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Memory lookups, read-only: the console never saves preferences or forgets for a tester. */
const LOOKUPS = ["open_pages", "search_memory"];

export interface ConsoleCoach {
  /**
   * Answers the founders' latest message in a tester's thread, if it isn't answered yet, and
   * stores the answer there. One at a time per tester, so both founders' messages go in order.
   */
  answer(testerId: string, now: Date): Promise<ConsoleMessage | undefined>;
  /** #435: what's in a file that isn't on a tester's thread (a blast's), read the way an attached one is. */
  readFile?(file: { key: string; contentType: string; name: string }): Promise<string>;
}

export interface ConsoleCoachOptions {
  db: Db;
  model: ClaudeModel;
  /** #465 G8: Haiku model for sensitive checks — required. */
  checker: ClaudeModel;
  voice?: string;
  /** #168: the founders' files (stored, read before answering), and YouTube links it watches. */
  media?: MediaStore;
  sendblue?: SendblueClient;
  watcher?: VideoWatcher;
}

export function createConsoleCoach(opts: ConsoleCoachOptions): ConsoleCoach {
  const { db, model } = opts;
  // #196 (Yanni, Nov 16): the console reads only the voice, not the texting coach's rule sections (plan agreement,
  // nudges, proof, the look-back, next steps, the team, memory), as before #196 moved them into the page. If the
  // console seems confused about why ZOH did something in practice (asked for a screenshot, didn't count "ok" as a
  // yes, held a request), this may be why: it doesn't know those rules. Giving it `splitVoicePage(...).rules` too was
  // left for later, with its own console eval, since it could also follow rules meant for texting testers.
  const fixed = `${CONSOLE_INSTRUCTIONS}\n\nVOICE PAGE (how you text testers)\n${opts.voice ?? splitVoicePage(loadVoiceDoc()).voice}`;
  const chains = new Map<string, Promise<unknown>>();

  async function answer(testerId: string, now: Date): Promise<ConsoleMessage | undefined> {
    const [tester] = await db.select().from(testers).where(eq(testers.id, testerId));
    if (!tester) return undefined;
    const shown = (await db.select().from(consoleMessages).where(eq(consoleMessages.testerId, testerId)).orderBy(asc(consoleMessages.createdAt))).slice(-THREAD_SHOWN);
    const lastFounder = awaitingAnswer(shown);
    if (!lastFounder) return undefined;
    // #168: a file the founders attached is read once, before the coach answers, so it knows what's in it.
    const thread: ConsoleMessage[] = [];
    for (const m of shown) thread.push(m.kind === "founder" && m.mediaKey && !m.mediaAccount ? await readAttachment(db, { media: opts.media, model, watcher: opts.watcher }, m) : m);
    const files = { media: opts.media, sendblue: opts.sendblue };
    // #168: links it may put on a card in its words: only pages it opened or videos it watched in this answer.
    const opened = new Set<string>();
    const allowed = allowance();
    addSeen(allowed, ...thread.map((m) => m.body));

    const budget: LookupBudget = { lookups: 0, searches: 0 };
    const memory = usesMemory(tester) ? await memoryBlock(db, tester, now) : await planningNotesBlock(db, tester);
    const tools = [
      ...Object.values(CAPABILITIES).map((c) => withReplaces(c.tool)),
      CONFIRM_TOOL,
      ...(opts.watcher ? [WATCH_VIDEO_TOOL] : []),
      ...(memory ? MEMORY_TOOL_DEFINITIONS.filter((t) => LOOKUPS.includes(t.name)) : []),
    ];
    // #162: the founders can ask it to find something for a tester; what it finds goes out only through a draft.
    const web = webBudget();
    const messages = toClaudeMessages(thread.map(threadTurn));
    let fallback = "";
    let continued = 0;
    for (let round = 1; round <= CONSOLE_MAX_ROUNDS; round++) {
      const last = round === CONSOLE_MAX_ROUNDS;
      const context = await recordBlock(db, tester, now);
      const response = await model.create({
        system: [
          { type: "text", text: fixed, cache_control: { type: "ephemeral" } },
          ...(memory ? [{ type: "text" as const, text: memory }] : []),
          { type: "text", text: context },
        ],
        messages,
        tools: [...tools, ...webTools(web)],
        toolChoice: last ? "none" : "auto",
        noRetry: web.searches + web.fetches > 0,
      });
      web.searches += response.usage?.searches ?? 0;
      web.fetches += response.usage?.fetches ?? 0;
      addSeen(allowed, ...(response.found ?? []));
      for (const line of response.lookups ?? []) if (line.startsWith("opened ")) opened.add(linkKey(line.slice("opened ".length)));
      // A search that paused goes on where it stopped (not a round), at most twice.
      if (response.stopReason === "pause_turn" && continued < MAX_CONTINUATIONS) {
        continued++;
        round--;
        messages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
        continue;
      }
      const reply = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      const calls = response.content.filter((b) => b.type === "tool_use");
      if (calls.length === 0 || last) {
        const body = reply || fallback || "Sorry, I couldn't answer that just now. Try again?";
        // After any draft this answer made (stamped `now`), so the card sits above the words about it.
        return addThreadLine(db, { testerId, kind: "coach", author: COACH_AUTHOR, body, at: new Date(Math.max(now.getTime() + 1, lastFounder.createdAt.getTime() + 1)) });
      }
      if (reply) fallback = reply;
      const ctx: CapabilityContext = { db, tester, founder: lastFounder.author ?? "Founder", now, open: await openRequests(db, testerId), budget, checker: opts.checker, files, opened };
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        if (call.name === WATCH_VIDEO_TOOL.name && opts.watcher) {
          // #168: a YouTube link watched here may go on a card.
          const watched = await runWatchVideo(opts.watcher, call.input, { budget: web, allowed });
          if (watched.ok) for (const key of allowed.watched) opened.add(key);
          results.push({ type: "tool_result", tool_use_id: call.id, ...(watched.ok ? { content: watched.message } : { content: watched.error, is_error: true }) });
          continue;
        }
        results.push({ type: "tool_result", tool_use_id: call.id, ...(await runCapability(ctx, call.name, call.input, lastFounder.createdAt)) });
      }
      messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
      messages.push({ role: "user", content: results });
    }
    return undefined;
  }

  return {
    readFile: (file) => readFile({ media: opts.media, model, watcher: opts.watcher }, file),
    answer(testerId, now) {
      const next = (chains.get(testerId) ?? Promise.resolve()).then(() => answer(testerId, now));
      const settled = next.catch(() => undefined);
      chains.set(testerId, settled);
      void settled.then(() => {
        if (chains.get(testerId) === settled) chains.delete(testerId);
      });
      return next;
    },
  };
}

/**
 * A founder's message from the chat box, for the console coach to answer (`needsAnswer`). #155: there's
 * no "send exactly this" box any more: their own words go out through a send_text draft.
 */
export async function postFounderMessage(
  db: Db,
  opts: {
    tester: Tester;
    founder: string;
    body: string;
    now: Date;
    /** Staging and production (#82): set when the other app owns this number, which this app never texts. */
    elsewhere?: AppEnv;
    /** #168: a file they attached, already in the bucket. */
    attachment?: { key: string; contentType: string; name: string };
  },
): Promise<{ needsAnswer: boolean }> {
  const { tester, founder, body, now } = opts;
  await addThreadLine(db, { testerId: tester.id, kind: "founder", author: founder, body, at: now, ...(opts.attachment ? { attachment: opts.attachment } : {}) });
  if (!opts.elsewhere) return { needsAnswer: true };
  await addThreadLine(db, {
    testerId: tester.id,
    kind: "coach",
    author: APP_AUTHOR,
    body: `This number is on ${opts.elsewhere} right now, so this console can't text them. Use the ${opts.elsewhere} console, or have them text "env ${opts.elsewhere === "staging" ? "production" : "staging"}" first.`,
    at: new Date(now.getTime() + 1),
  });
  return { needsAnswer: false };
}

/** #155: every capability can replace a draft the founders asked to change (its id). */
function withReplaces(tool: Anthropic.Tool): Anthropic.Tool {
  const schema = tool.input_schema as { properties?: Record<string, unknown> };
  return {
    ...tool,
    input_schema: { ...tool.input_schema, properties: { ...schema.properties, replaces: { type: "string", description: "The id of what this one replaces, because the founders asked to change it: an open draft, or something already filed and still waiting (an open request, an approved next step you haven't raised). Its Do it then cancels the original and files this one together, so the original never lingers beside it." } } },
  };
}

const CONFIRM_TOOL: Anthropic.Tool = {
  name: "confirm_draft",
  description: "Do a draft the founders just told you yes to (\"yes\", \"do it\", \"go ahead\"): the newest open draft, or the one by its id. Only on their clear yes, never on your own.",
  input_schema: { type: "object", properties: { draft: { type: "string" } } },
};

/**
 * Runs a lookup, drafts a capability (#155: nothing happens until a founder confirms), or confirms a
 * draft on the founder's typed yes. `askedAt`: the founder line this answers.
 */
async function runCapability(ctx: CapabilityContext, name: string, input: unknown, askedAt: Date): Promise<{ content: string; is_error?: boolean }> {
  try {
    if (LOOKUPS.includes(name)) {
      const result = await runMemoryTool(ctx.db, ctx.tester, name, input, { at: ctx.now, budget: ctx.budget, checker: ctx.checker });
      return result.ok ? { content: result.message } : { content: result.error, is_error: true };
    }
    if (name === CONFIRM_TOOL.name) return { content: await confirmTyped(ctx, input, askedAt) };
    const capability = CAPABILITIES[name];
    if (!capability) return { content: `Unknown tool "${name}"`, is_error: true };
    const { replaces, ...rest } = (input ?? {}) as Record<string, unknown>;
    // #168: a card in its own words carries only links it opened or watched while drafting (never one it guessed at).
    if (name === "plan_request" && ctx.opened && typeof rest.what === "string") {
      const unopened = linksIn(rest.what).filter((link) => !ctx.opened!.has(linkKey(link)));
      if (unopened.length) {
        throw new CapabilityError(`Open it first so the card says what's really there: ${unopened.join(", ")} (web_fetch for a page, watch_video for YouTube).`);
      }
    }
    // #394: replaces names an open draft (dropped for this one) or something already filed and still waiting (kept
    // on this draft: its Do it cancels that and files this, together).
    const old = typeof replaces === "string" ? await findDraft(ctx.db, ctx.tester.id, replaces) : undefined;
    if (old && old.draftStatus !== "draft") {
      throw new CapabilityError(`That draft was already ${old.draftStatus}${old.draftResult ? ` (${old.draftResult})` : ""}. To change what it filed, replaces = that item's id, if it's still waiting; otherwise tell the founders.`);
    }
    // #407: a text re-made from one with a file keeps the file, unless the founders dropped it (file: "none").
    if (name === "send_text") {
      if (rest.file === undefined && typeof replaces === "string") {
        const file = await replacedFile(ctx, old, replaces);
        if (file) rest.file = file;
      } else if (rest.file === NO_FILE) delete rest.file;
    }
    const kept = typeof replaces === "string" && !old ? { ...rest, replaces } : rest;
    const prepared = await prepareDraft(ctx, capability, kept);
    if (old) await cancelDraft(ctx.db, { testerId: ctx.tester.id, draftId: old.id, by: ctx.founder });
    const draft = await createDraft(ctx.db, { testerId: ctx.tester.id, author: ctx.founder, action: name, input: kept, summary: prepared.summary, at: ctx.now });
    return {
      content: `Draft [${draftRef(draft.id)}] is on their screen: "${prepared.summary}" Nothing has happened yet: it waits for a founder's go-ahead.`,
    };
  } catch (err) {
    if (err instanceof CapabilityError) return { content: err.message, is_error: true };
    throw err;
  }
}

/** A typed yes (#155): only for a draft made before the founder's latest line, so it can't confirm itself. */
async function confirmTyped(ctx: CapabilityContext, input: unknown, askedAt: Date): Promise<string> {
  const { draft: ref } = parse(z.object({ draft: text(40).optional() }).strict(), input);
  const open = await openDrafts(ctx.db, ctx.tester.id);
  const draft = ref ? await findDraft(ctx.db, ctx.tester.id, ref) : open.at(-1);
  if (!draft) throw new CapabilityError("No open draft to do.");
  if (draft.draftStatus !== "draft") throw new CapabilityError(`That draft was already ${draft.draftStatus}${draft.draftResult ? ` (${draft.draftResult})` : ""}.`);
  if (draft.createdAt >= askedAt) throw new CapabilityError("Not yet: a draft is done only once they say so, after seeing it. Tell them what it'll do and wait for their yes.");
  const done = await confirmDraft(ctx.db, { testerId: ctx.tester.id, draftId: draft.id, founder: ctx.founder, now: ctx.now, checker: ctx.checker, ...(ctx.files ? { files: ctx.files } : {}) });
  if (!done.ok) throw new CapabilityError(`Couldn't do it: ${done.error}. Tell the founders.`);
  return `Done: ${done.result} Tell them in a line.`;
}

/** A thread line as the console coach reads it: the founders and the record speak as "user", its own answers as "assistant". */
function threadTurn(m: ConsoleMessage): Turn {
  const at = founderTime(m.createdAt);
  switch (m.kind) {
    case "coach":
      // "Done" and "couldn't send" lines are the app's, not answers: the coach reads them as the record.
      return m.author === APP_AUTHOR ? { role: "user", text: `[${at}, app] ${m.body}` } : { role: "assistant", text: m.body };
    case "founder": {
      // #168: what's in a file they attached, read when it arrived.
      const file = m.mediaKey
        ? `\n[attached ${kindOf(m.mediaContentType ?? "", m.mediaName ?? "")} "${m.mediaName ?? "file"}", file ${fileRef(m)}${m.mediaPartial ? ", only partly watched or read" : ""}: ${m.mediaAccount ?? "not read yet"}]`
        : "";
      return { role: "user", text: `${m.author ?? "Founder"} (${at}): ${m.body}${file}` };
    }
    case "note":
      return { role: "user", text: `[${at}, note saved for ${m.author ?? "the team"}] ${m.body}` };
    case "request": {
      // #169: a question's answer (or that they talked past it), for "what did she say?".
      const answer = m.answerStatus === "answered" ? ` → they answered: ${m.answer}` : m.answerStatus === "dodged" ? " → they talked past it" : "";
      return { role: "user", text: `[${at}, ${m.question ? "question" : "request"} ${requestRef(m.id)} from ${m.author ?? "the team"}${m.exact ? ", word for word" : ""}, ${m.requestStatus}] ${m.body}${answer}` };
    }
    case "alert":
      return { role: "user", text: `[${at}, alert ${m.id.slice(0, 8)}: ${m.topic ?? "alert"}${m.seenAt ? `, ${m.topic === PLAN_REVIEW_TOPIC ? "reviewed" : "seen"} by ${m.seenBy}` : ""}] ${m.body}${m.why ? ` (why: ${m.why})` : ""}` };
    case "summary":
      return { role: "user", text: `[${at}, weekly summary] ${m.body}` };
    case "draft":
      return { role: "user", text: `[${at}, your draft ${draftRef(m.id)} for ${m.author ?? "the team"}, ${m.draftStatus}${m.draftResult ? `: ${m.draftResult}` : ""}] ${m.body}` };
  }
}

/** What the console coach sees about the tester right now: the texting coach's state, recent texts, open requests and when ZOH can next reach them. */
async function recordBlock(db: Db, tester: Tester, now: Date): Promise<string> {
  const state = await loadCoachState(db, tester, { now, isFirstText: false });
  const texts = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
  const open = await openRequests(db, tester.id);
  // The record is rebuilt every round: a request this answer just queued is named as such, not as an earlier one.
  const requests = open.map(
    (r) =>
      `- [${requestRef(r.id)}] ${r.createdAt.getTime() === now.getTime() ? "you just queued it in this answer" : `from ${r.author ?? "the team"}`}${r.exact ? ", word for word" : `, ${DELIVERY_LABELS[r.delivery]}`}${r.dueAt ? `${r.delivery === "own_text" ? ", at" : ", not before"} ${localTime(r.dueAt, tester.timeZone)}` : ""}${r.expiresAt ? `, dropped after ${localTime(r.expiresAt, tester.timeZone)}` : ""}: ${r.body}`,
  );
  return [
    `THE TESTER (as the texting coach sees them; its instructions there are for texting, not for you)\n${buildStateBlock(state, { full: true })}`,
    `RECENT TEXTS (oldest first, their local time)\n${texts.map((m) => textLine(m, tester)).join("\n") || "(none yet)"}`,
    // #445: what they've agreed to, as the coach reads it, and their steps day by day.
    ...(state.committed ? [await accountabilityBlock(db, tester, now), `STEP LOG (one line per step; count from this, never work dates out yourself)\n${await stepLog(db, tester, state.today)}`] : []),
    `OPEN REQUESTS\n${requests.join("\n") || "(none)"}`,
    `SCHEDULE (change_schedule, by the id or name shown; times are theirs)\n${await scheduleList(db, tester, { forFounders: true })}`,
    `YOUR OPEN DRAFTS (waiting for a founder's go-ahead; newest last)\n${(await openDrafts(db, tester.id)).map((d) => `- [${draftRef(d.id)}] ${d.createdAt.getTime() === now.getTime() ? "you just drafted it in this answer" : `for ${d.author ?? "the team"}`}: ${d.body}`).join("\n") || "(none)"}`,
    `NEXT STEPS WAITING FOR THE FOUNDERS' DECISION (decide_suggestion)\n${(await listSuggestions(db, tester.id)).filter((x) => x.decision === "waiting").map((x) => `- [${suggestionRef(x.id)}] ${x.kind.replace("_", " ")}${x.newGoalSlug ? ` to ${x.newGoalSlug}` : ""}, raised by ${x.raisedBy === "tester" ? "them" : x.raisedBy}: ${x.proposal}${x.reasoning ? ` (${x.reasoning})` : ""}`).join("\n") || "(none)"}`,
    `NEXT CHANCE to reach them: ${await nextChance(db, tester, now)}`,
    `Now: ${founderTime(now)} Eastern (founders), ${localTime(now, tester.timeZone)} their time.`,
  ].join("\n\n");
}

export const DELIVERY_LABELS: Record<RequestDelivery, string> = { natural: "naturally", morning: "with the morning text", own_text: "its own text" };

/** Days shown before and after today in the console's step log. */
export const STEP_LOG_PAST_DAYS = 14;
export const STEP_LOG_NEXT_DAYS = 7;

/**
 * The focus goal's days, oldest first: the last two weeks with how each went, today, and the
 * next week's step days. Dated with weekdays so the console coach reads counts and "tomorrow"
 * off the page (eval: it miscounted streaks and step days when it worked them out itself).
 */
export async function stepLog(db: Db, tester: Tester, today: string): Promise<string> {
  const label = (date: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
  const day = (date: string) => `${label(date)}${date === today ? " (today)" : date === addDays(today, 1) ? " (tomorrow)" : date === addDays(today, -1) ? " (yesterday)" : ""}`;
  // #445: judged steps of the last two weeks with their verdicts, then the open ones designed for today and ahead.
  const judged = await judgedSteps(db, tester.id, addDays(today, -STEP_LOG_PAST_DAYS), today);
  const open = await db
    .select({ date: memoryEntries.when, text: memoryEntries.text })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, tester.id), eq(memoryEntries.type, "step"), eq(memoryEntries.status, "open"), gte(memoryEntries.when, addDays(today, -STEP_LOG_PAST_DAYS)), lte(memoryEntries.when, addDays(today, STEP_LOG_NEXT_DAYS))))
    .orderBy(asc(memoryEntries.when));
  const lines = [
    ...judged.map((j) => `${day(j.date)}: ${j.verdict.replace("_", " ")}, step: ${j.text}${j.reason ? ` (${j.reason})` : ""}`),
    ...open.map((s) => `${day(s.date!)}: ${s.date! < today ? "not judged yet" : "open"}, step: ${s.text}`),
  ];
  return lines.join("\n") || "(no steps yet)";
}

function textLine(m: Message, tester: Tester): string {
  const who = m.direction === "inbound" ? "Them" : "ZOH";
  const parts: string[] = [];
  if (m.mediaUrl) {
    const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl);
    parts.push(kind === "audio" ? `[voice note${m.transcript ? `: ${m.transcript}` : ""}]` : kind === "image" ? `[photo${m.description ? `: ${m.description}` : ""}]` : `[${kind}]`);
  }
  if (m.content?.trim()) parts.push(m.content.trim());
  return `${localTime(messageTime(m), tester.timeZone)} ${who}: ${withSendNote(m, parts.join(" "))}`;
}

/**
 * When a request can next reach the tester, for the console coach's "what and when": ZOH's next planned
 * text (the schedule's next pending entry, since #305), or the reply to their next text, whichever comes first.
 */
export async function nextChance(db: Db, tester: Tester, now: Date): Promise<string> {
  if (tester.stoppedAt) return "never: they texted stop, so nothing is sent.";
  const pause = await activePause(db, tester.id);
  if (pause) {
    const until = pause.until ? `until the morning of ${pause.until}` : "until they say they're back";
    return `in your reply to their next text: they asked for a break, so ZOH starts no texts ${until}.`;
  }
  const [next] = await pendingEntries(db, tester.id, now);
  if (!next) return "in your reply to their next text (no text from ZOH is planned yet).";
  return `ZOH's next planned text, ${localTime(next.dueAt, tester.timeZone)} their time, or sooner, in your reply, if they text first.`;
}

/** When their next day starts (its quiet hours end): today's if that's still ahead, otherwise tomorrow's. */
function nextMorning(at: Date, clock: QuietClock): number {
  const today = serviceDate(at, clock);
  const start = dayBounds(today, clock).start;
  return at.getTime() < start ? start : dayBounds(addDays(today, 1), clock).start;
}

/** Their local "YYYY-MM-DD HH:MM" as an instant. */
function zoned(local: string, timeZone: string): Date {
  const [date, time] = local.split(" ") as [string, string];
  return zonedTime(date, time, timeZone);
}
