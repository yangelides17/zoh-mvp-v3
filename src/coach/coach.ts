import type Anthropic from "@anthropic-ai/sdk";
import {
  DraftDroppedError,
  settled,
  NoReplyTextError,
  type HeldText,
  type MovedText,
  toClaudeMessages,
  type DroppedDraft,
  type ClaudeModel,
  type ModelRequest,
  type ModelResponse,
  type StartTextRequest,
  type Replier,
  type ReplyInput,
  type TokenUsage,
  type Effort,
  type CallRecord,
  type ToolCallRecord,
  THINKING_PER_CALL_CHARS,
} from "../claude/replier.js";
import { addSeen, allowance, linkKey, unseenLinks, withoutLinks } from "./links.js";
import { plainText } from "./plain.js";
import { parseLocalDateTime } from "../time.js";
import { MAX_CONTINUATIONS, MAX_PAGES, MAX_WEB_SEARCHES, runWatchVideo, WATCH_VIDEO_TOOL, webBudget, webTools, type WebBudget } from "./web.js";
import type { Db } from "../db/client.js";
import type { Goal, Tester } from "../db/schema.js";
import type { MediaStore } from "../media/storage.js";
import type { VideoWatcher } from "../video/gemini.js";
import {
  ALWAYS_MEMORY_TOOLS,
  MEMORY_TOOL_NAMES,
  MEMORY_TOOL_DEFINITIONS,
  runMemoryTool,
  type LookupBudget,
  type MemoryToolName,
} from "../memory/coach-tools.js";
import { memoryBlock, usesMemory } from "../memory/context.js";
import { newGaps } from "./gaps.js";
import { planningNotesBlock } from "../memory/person.js";
import { OPT_OUT_CONFIRMATION } from "../testers/commands.js";
import { getTester, updateTester } from "../testers/testers.js";
import { buildStateBlock, CALL_WAITING_INSTRUCTIONS, FIXED_INSTRUCTIONS, goalListFor, instructionsFor, PARTS, partsFor, STATE_HEADER, type Part } from "./prompt.js";
import { ACCOUNTABILITY_INSTRUCTIONS } from "./accountability-prompt.js";
import { effortFor } from "./effort.js";
import { dayStep, loadCoachState, localTime, morningText, onboardingComplete, type CoachState } from "./state.js";
import { runTool, TOOL_DEFINITIONS } from "./tools.js";
import { MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL } from "../schedule/tools.js";
import { nextStepDay } from "../tracker/plan.js";
import { DESIGN_STEP_TOOL, designForCoach, designStepInput, fallbackForCoach, planFallbackForCoach, planForCoach, questionForCoach, RETURN_DESIGN_TOOL, type DesignOutcome, type DesignRequest, type StepDesigner } from "./designer.js";

/**
 * Claude calls per reply. The last one can't use tools, so it always ends in text. Five, so a
 * memory lookup never squeezes out a save.
 */
export const MAX_ROUNDS = 5;

/** #312: while a design runs, the typing bubble is shown again this often (no holding text: Yanni, Dec 4). */
export const DESIGN_TYPING_MS = 15_000;
/** #312: a design asked for again within this long (a redraft after they texted, a retry) is the same one, not a new run. */
export const DESIGN_REUSE_MS = 10 * 60_000;

/**
 * Messages the coach sees during onboarding and planning: the whole conversation since the
 * tester's context started, capped for safety. Once the plan is locked, memory takes over
 * (src/memory/context.ts) and only the last two days come word for word.
 */
export const COACH_HISTORY_CAP = 200;
/** Claude calls for a text ZOH starts after lock: the day's step may be saved first, the last call writes (#76). */
export const START_TEXT_ROUNDS = 3;
/** The only tools a text ZOH starts may run: everything else waits for their reply. */
/** #78: record_week_recap is a no-op in the 6 pm recap (its slot is the record), allowed so a stray call can't derail the text. */
export const START_TEXT_TOOLS: readonly string[] = ["set_today_step", "record_week_recap"];
/**
 * #314 PR 3: the memory lookups a text ZOH starts can use (Yanni, Dec 5: memory only, no web search or video), with
 * a reply's caps, through the same handler a reply uses. Not for the first-step text, which must go out as agreed.
 */
export const START_TEXT_LOOKUPS: readonly MemoryToolName[] = ["open_pages", "search_memory", "open_file"];
/**
 * #386: what a tool call that broke (a database error, not a refusal) comes back as. The reply goes on: one broken
 * action used to end the whole reply in the system-down text, and every later reply that tried it again.
 */
export const TOOL_BROKE = "Something broke on our side, so this didn't finish. The team has been alerted.";

/** #37: what the coach is told when its whole reply after a save was only a save confirmation. */
export const SAVE_ONLY_NOTE =
  "[Your text can't be only a save confirmation: they never hear about saves. Write the whole text to them now, answering their last text and then its next move if it needs one (the next question, the plan or the proposal). Don't mention saving or this note.]";

/**
 * #37: a reply that only confirms a save ("Saved.", "I've saved all of that."): short, no question,
 * no • list, and about saving. A lock's hype line or a one-line confirmation of a change doesn't count.
 */
export function onlySaveConfirmation(text: string): boolean {
  return text.length > 0 && text.length <= 60 && !text.includes("?") && !text.includes("•") && /\b(saved|recorded|got (it|that) (all )?down)\b/i.test(text);
}

/**
 * #16: told to the reply that replaces dropped drafts (they texted again before it went out).
 * Null when the drafts did nothing and wrote nothing: the history already holds every text.
 */
export function droppedDraftNote(d: DroppedDraft | undefined): string | null {
  if (!d || (d.actions.length === 0 && !d.text)) return null;
  const parts = ["[They sent more before your reply went out, so it was never sent."];
  if (d.actions.length) parts.push(`Already done while answering, so keep it and don't redo it (change it only if their new texts ask): ${d.actions.join("; ")}.`);
  if (d.text) parts.push(`Your unsent draft, which they never saw: "${d.text}"`);
  parts.push("Reply once to everything they've sent since your last text. Don't mention this note.]");
  return parts.join(" ");
}

/** Lines per finished action in a dropped draft: the tool and the first line of its result. */
const ACTION_RESULT_CHARS = 200;

/** Why no design came, in the words the reply reads. */
const noDesignWhy = (out: { status: string }) => (out.status === "capped" ? "the day's designs are used up" : "the designer couldn't finish");

/**
 * #131: told when a round writes text alongside tool calls. Only the final round's text is sent, but the
 * model sees its own earlier text in the history and took it as said ("still waiting on your answer" to a
 * step they never saw).
 */
export const NOT_SENT_NOTE =
  "[Nothing has gone out yet: they haven't seen the text you wrote with these tool calls. Only your final text is sent, so write your whole reply to them next. Don't mention this note.]";

/** #108: told once when a reply's text has a tool's name on its own line (it wrote the call instead of making it). */
export const TOOL_AS_TEXT_NOTE =
  "[Your text had a tool's name on its own line, which they'd see. If you meant to use it, call it now; then write only your text to them. Don't mention this note.]";

/**
 * #162: told once when a reply has a link it didn't see this turn (an invented one breaks their trust), or a video it
 * didn't watch. If it still has one after this, the link is taken out before sending.
 */
export function unseenLinkNote(links: string[]): string {
  return `[Your text has ${links.length === 1 ? "a link" : "links"} you didn't find, open or get from them in this reply: ${links.join(", ")}. Only links from your searches, pages you opened or the texts may go to them, and a YouTube link only once you've watched it this reply (watch_video). Look it up now if you need it, or write your text without it. Don't mention this note.]`;
}

/** #108: a line that's only a tool's name ("mark_agreed", "`mark_agreed()`"). */
function isToolNameLine(line: string, names: readonly string[]): boolean {
  const bare = line.trim().replace(/^[`*_[(]+/, "").replace(/(\(\))?[`*_\]):.]*$/, "");
  return bare !== "" && names.includes(bare);
}

/** #108: whether the text has a bare tool name on a line of its own. */
export function hasToolNameLine(text: string, names: readonly string[]): boolean {
  return text.split("\n").some((l) => isToolNameLine(l, names));
}

/** #108: the text without lines that are only a tool's name; it never reaches a tester. */
export function withoutToolNames(text: string, names: readonly string[]): string {
  return text
    .split("\n")
    .filter((l) => !isToolNameLine(l, names))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The coach's whole answer when it skips a kickoff it was allowed to skip (#42), or declines any text it starts (#109). */
export const SKIP = "SKIP";

/** #314: the first-step text always goes out: they're on the call, waiting for it. */
const MUST_SEND_NOTE = " This text goes out as you write it: they're waiting for it.";

/**
 * #354: what a planned text is told about its answer. Its words used to be sent unless code recognised a decline in
 * them, so "I'm skipping this one…" and reasoning in front of a reminder reached testers; now only a decision acts.
 */
/** #434: the same for a review of approved words: it can't be moved, since the founders set its time. */
const REVIEW_NOTE = " The app already checked stops, breaks and quiet hours. End with one decision: send_this_text or skip_this_text. Only the words you hand to send_this_text reach them; anything else you write here is your own thinking.";
const DECIDE_NOTE = " The app already checked stops, breaks and quiet hours. End with one decision: send_this_text, skip_this_text or move_this_text. Only the words you hand to send_this_text reach them; anything else you write here is your own thinking.";

/** #354: told once when a planned text's answer ended with no decision (words only, or nothing). */
export const NO_DECISION_NOTE =
  "[Nothing went out: only words handed to send_this_text reach them. Decide now: send_this_text with the exact text, skip_this_text if no text is needed, or move_this_text for a better time. Don't mention this note.]";

/** #109: every text ZOH starts may be declined, in one word, never with an explanation the tester would get. */
export const DECLINE_NOTE = ` The app already checked this text may go now (stops, breaks and quiet hours included). If it still shouldn't, answer only ${SKIP}: never explain.`;

/**
 * #109: a text ZOH starts that's really a decision about sending ("I'm not sending this text…",
 * "[No text sent. It's 9:05 PM…]"): the whole text in brackets, or opening with not sending.
 */
export function readsAsSendDecision(text: string): boolean {
  const t = text.trim();
  if (/^\[[\s\S]*\]$/.test(t)) return true;
  return /^\W*(i'?m not sending|i am not sending|not sending (this|it|a text|anything)|no text (sent|goes out)|nothing (sent|goes out|to send)|i won'?t send (this|it|a text|anything))\b/i.test(t.replace(/’/g, "'"));
}

/**
 * Output budget per Claude call. Thinking counts against it and the model can't see it: past it, the call is cut off
 * mid-thought (`max_tokens`, often with no text). #308: a ceiling, never a target (unused room costs nothing), so
 * effort (`effortFor`) decides how much it thinks; 2,000 cut off the hardest calls.
 */
export const COACH_MAX_TOKENS = 16_000;

export interface CoachOptions {
  db: Db;
  model: ClaudeModel;
  /** The voice, in place of the voice page's (tests); the rule sections always come from docs/coach-voice.md. */
  voice?: string;
  /** #163: our copies of their files, for open_file; without it, only what was read when they arrived. */
  media?: MediaStore;
  /** #163: re-watches a video for open_file, with their question. */
  watcher?: VideoWatcher;
  /**
   * #309: the app's notes (the status sheet and one-off notes) go in as system messages appended to the conversation,
   * and a reply only ever adds to what it sent: instructions and tools stay fixed, nothing earlier is moved or removed.
   * On unless false; false is #200's placement (the sheet at the end of the latest message, rebuilt every round).
   */
  appNotes?: boolean;
  /** #261: rebuilds their schedule and brief in the background after they ask ZOH to forget something. */
  replan?: (tester: Tester, now: Date) => void;
  /** #334: hooks called when memory changes affect the schedule (replace, close). */
  scheduleHook?: import("../memory/store.js").ScheduleHook;
  /** #443: Haiku model for the tier 2 accountability sensitive check on judge_step and design_step. */
  checker?: ClaudeModel;
  /** #312: designs the next step in its own call (design_step); without it, ZOH chooses steps itself as before. */
  designer?: StepDesigner;
  /** #312: how often the typing bubble is shown again during a design (tests shorten it). */
  designTypingMs?: number;
}

/**
 * The coach: one reply per inbound text, from a short tool loop. Tools save what it learns;
 * the app (not the model) moves the tester to `planning` once the goal and every required
 * plan question are saved, and tells the model to carry straight on into the plan.
 */
export function createCoach(opts: CoachOptions): Replier {
  const { db, model } = opts;
  // The page is read when prompt.ts loads at startup, so a missing page stops the app, not a reply.
  /** #200: the cached instruction blocks: onboarding's own prompt, or the core and the parts loaded so far. */
  // #443: accountability instructions appended to the last fixed block (not a separate cached
  // block) so the API's 4-breakpoint limit isn't exceeded. Before this PR the fixed blocks were
  // [core, moments] + memory = 3; a separate ACCOUNTABILITY_INSTRUCTIONS would push it to 4+1.
  const instructions = (phase: Tester["phase"], parts: readonly Part[]): string[] => {
    if (phase === "onboarding") return [`${FIXED_INSTRUCTIONS}\n\n${ACCOUNTABILITY_INSTRUCTIONS}`];
    if (phase === "call") return [`${CALL_WAITING_INSTRUCTIONS}\n\n${ACCOUNTABILITY_INSTRUCTIONS}`];
    const { core, moments } = instructionsFor(parts, opts.voice);
    if (moments) return [core, `${moments}\n\n${ACCOUNTABILITY_INSTRUCTIONS}`];
    return [`${core}\n\n${ACCOUNTABILITY_INSTRUCTIONS}`];
  };
  /** #309: the API turned app notes down as unsupported (another model): #200's placement until the app restarts. */
  let notesUnsupported = false;
  /** #309: whether this coach sends app notes now. */
  const notesOn = () => opts.appNotes !== false && !notesUnsupported;
  /**
   * #309: a call the API turned down over an app note (a 400 naming the system role). The reply carries on the old
   * way and says so in its call record; an "unsupported" one switches this coach to the old way until restart.
   */
  const notesRefused = (err: unknown): string | undefined => {
    const e = err as { status?: unknown; message?: unknown };
    if (e?.status !== 400 || typeof e.message !== "string" || !/system/i.test(e.message)) return undefined;
    if (/not supported/i.test(e.message)) notesUnsupported = true;
    return e.message.slice(0, 200);
  };
  /**
   * #312: designs running or just finished, by what was asked: a redraft (they texted mid-design) or a retry waits on
   * the same design rather than starting another. A failed one is dropped, so a retry can try again; so is one a
   * finished reply used, so a "no, something else" gets a new design.
   */
  const designs = new Map<string, { at: number; outcome: Promise<DesignOutcome> }>();
  const designFor = (key: string, start: () => Promise<DesignOutcome>): Promise<DesignOutcome> => {
    const at = Date.now();
    for (const [k, v] of designs) if (at - v.at > DESIGN_REUSE_MS) designs.delete(k);
    const known = designs.get(key);
    if (known) return known.outcome;
    const outcome = start();
    designs.set(key, { at, outcome });
    outcome.then((o) => !o.ok && designs.delete(key), () => designs.delete(key));
    return outcome;
  };
  /** #309: the moment instructions for parts reached partway through a reply, for its next app note. */
  const partsNote = (phase: Tester["phase"], added: readonly Part[]): string | undefined => {
    if (added.length === 0 || (phase !== "planning" && phase !== "active")) return undefined;
    return `${NEW_PARTS_HEADER}\n${instructionsFor(added, opts.voice).moments}`;
  };
  return {
    async reply({ tester: initial, turns, now, messageId, onUsage, onAction, onRefusal, onToolFailure, onSections, onCall, onActivity, onLookup, onMemory, onToolCall, onStateSheet, onGaps, interrupted, signal, dropped, media, carrying }: ReplyInput) {
      const messages = toClaudeMessages(turns);
      if (messages.length === 0) throw new Error("Nothing to reply to");
      // #16: the reply that replaces dropped drafts hears what they did and wrote (#309: in the opening app note).
      const note = droppedDraftNote(dropped);
      /** Actions this draft finished, handed on if it's dropped. */
      const done: string[] = [];
      // #162: the links it may send: everything in the texts, what a dropped draft found or wrote, and (below) the
      // state, memory, tool results, searches, opened pages and videos it watches.
      const allowed = allowance();
      addSeen(allowed, ...turns.map((t) => t.text), ...(dropped?.found ?? []), dropped?.text ?? "");
      for (const w of dropped?.watched ?? []) allowed.watched.add(linkKey(w));
      /** #162: links this draft's searches and pages turned up, and videos it watched, handed on if it's dropped. */
      const found: string[] = [];
      const watched: string[] = [];
      /** #312: designs this reply used; once it's written they've been shown, so the next ask designs afresh. */
      const usedDesigns: string[] = [];
      /** #16: a safe point. They texted again: stop here, before the next call, action or send. */
      const checkpoint = (text?: string) => {
        if (interrupted?.()) throw new DraftDroppedError(handOn(text));
      };
      const handOn = (text?: string): DroppedDraft => ({
        actions: done,
        ...(text ? { text } : {}),
        ...(found.length ? { found } : {}),
        ...(watched.length ? { watched } : {}),
      });
      // #344: the last try (the caller asks what was missing): a background read that fails is left out, not fatal.
      const gaps = onGaps ? newGaps() : undefined;
      // Read once per reply: it only changes overnight (or on a preference or forget, which the tool result reports).
      const memory = usesMemory(initial) ? await memoryBlock(db, initial, now, { gaps }) : await planningNotesBlock(db, initial, gaps);
      if (memory) {
        addSeen(allowed, memory);
        // #311: its size, kept with the message for later cost-per-tester work (no alert).
        onMemory?.(memory.length);
      }
      // #443: accountability data block — always loaded (the instructions are in the system prompt).
      // A failure degrades the reply (the coach sees no goals) but doesn't stop it. The gaps
      // mechanism logs the error, tells the coach what's missing, and alerts the founders (deduped
      // per tester per day).
      let acctBlock: string | undefined;
      try {
        const { accountabilityBlock: buildAcctBlock } = await import("./accountability-context.js");
        acctBlock = await buildAcctBlock(db, initial, now);
      } catch (err) {
        gaps?.missing.set("accountability", err instanceof Error ? err.message : String(err));
      }
      const budget: LookupBudget = { lookups: 0, searches: 0 };
      const web = webBudget();
      const usage: TokenUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
      /** #200: the parts this reply has loaded; a tool call can add one, never drop one. */
      let parts: Part[] = [];
      /** #309: #200's placement for this reply: the switch is off, or the API turned an app note down. */
      let inline = !notesOn();
      /** #301: the first round's state sheet and whether it changed, for the turn panel. */
      let firstSheet = "";
      let stateSheetChanged = false;
      try {
        return await replyLoop();
      } finally {
        if (gaps?.missing.size) onGaps?.(gaps.missing);
        onUsage?.({ ...usage, watches: web.watches });
        onSections?.(loadedNames(initial.phase, parts));
        // #301: report the first state sheet and whether it changed during the reply.
        onStateSheet?.(firstSheet, stateSheetChanged);
      }

      /** Counts what a call used and keeps the links it found. */
      function account(r: ModelResponse): void {
        addUsage(usage, r.usage);
        web.searches += r.usage?.searches ?? 0;
        web.fetches += r.usage?.fetches ?? 0;
        for (const line of r.lookups ?? []) onLookup?.(line);
        for (const link of r.found ?? []) {
          found.push(link);
          allowed.seen.add(linkKey(link));
        }
      }

      /**
       * #162: one round's call. A search that pauses (`pause_turn`) is let go on, up to `MAX_CONTINUATIONS`: the same
       * request with what it wrote so far, which the API resumes. Not a round, and no new sheet.
       */
      async function ask(req: ModelRequest & { effort: Effort }): Promise<ModelResponse> {
        let response = await model.create(req);
        account(response);
        onCall?.(record(req.effort, response));
        for (let n = 0; response.stopReason === "pause_turn" && n < MAX_CONTINUATIONS; n++) {
          const sofar = response.raw ?? (response.content as Anthropic.ContentBlockParam[]);
          // #309: with app notes the tools stay as sent; the old way re-caps the web tools at what's left.
          const tools = inline ? [...req.tools.filter((t) => !isWebTool(t.name)), ...webTools(web)] : req.tools;
          const next = await model.create({ ...req, messages: [...req.messages, { role: "assistant", content: sofar }], tools });
          account(next);
          onCall?.(record(req.effort, next));
          response = joinPaused(response, next);
        }
        if (response.stopReason === "pause_turn") onLookup?.(`search still paused after ${MAX_CONTINUATIONS} continuations`);
        return response;
      }

      async function replyLoop(): Promise<string> {
      const isFirstText = !turns.some((t) => t.role === "assistant");
      // Every text since ZOH's last reply: the model reads them as one message, so a commitment can be in any.
      const lastTesterText = turns
        .slice(turns.findLastIndex((t) => t.role === "assistant") + 1)
        .map((t) => t.text)
        .join("\n");
      // #157: what ZOH last said, so a deepen or upgrade is saved only once it was shown to them.
      const lastZohText = turns.findLast((t) => t.role === "assistant")?.text ?? "";

      let tester: Tester = initial;
      let justFinished = false;
      let state = await loadCoachState(db, tester, { now, isFirstText, lastTesterText, lastZohText, carrying }, gaps);
      // #162: the team's requests (and anything else on the sheet) may carry a link to pass on.
      addSeen(allowed, buildStateBlock(state));
      let fallbackText = "";
      // Fixed for the whole reply: changing tools mid-loop breaks the cache and the history's tool calls. #162: the old
      // way re-caps the web tools at what's left each round; #309: with app notes a spent one is withdrawn by a note.
      const ownTools = [...toolsFor(initial, state.goals, !!opts.designer), ...(opts.watcher && initial.phase !== "call" ? [WATCH_VIDEO_TOOL] : [])];
      // #282: waiting for the call, nothing to look up: the front desk answers about ZOH and the call.
      const replyTools = initial.phase === "call" ? ownTools : [...ownTools, ...webTools(webBudget())];
      const withdrawn = new Set<string>();
      // Onboarding keeps its condensed prompt so its rules stay sharp; afterwards, the core and what this moment needs.
      const reach = { media: !!media };
      parts = partsFor(state, reach);
      /** #309: the parts the instructions (or an app note) have given it so far, and the newest sheet it has read. */
      const fixedParts = parts;
      let shownParts = parts;
      let lastSheet = buildStateBlock(state);
      firstSheet = lastSheet;
      messages.push(appNote([...(note ? [note] : []), lastSheet]));
      /** #309: this round's request: the conversation as sent, or (the old way) #200's view of it. */
      const build = (): Pick<ModelRequest, "system" | "messages" | "tools" | "cacheLast"> =>
        inline
          ? {
              system: systemBlocks(instructions(initial.phase, parts), memory, acctBlock),
              messages: inlineView(messages, state, true),
              tools: initial.phase === "call" ? ownTools : [...ownTools, ...webTools(web)],
            }
          : { system: systemBlocks(instructions(initial.phase, fixedParts), memory, acctBlock), messages, tools: replyTools, cacheLast: true };
      /** Tool names and outcomes per round (never their inputs), for the error if no text comes back. */
      const trail: string[] = [];
      let retried = false;
      let nudgedPastSave = false;
      let nudgedPastToolName = false;
      let nudgedPastLinks = false;
      const toolNames = ownTools.map((t) => t.name);

      /**
       * #312: design_step. The designer runs in its own call; a redraft or retry asking the same waits on the same
       * design. The typing bubble is shown again every `DESIGN_TYPING_MS` while it runs. No design: the plan's usual step.
       */
      async function designStep(raw: unknown): Promise<{ text: string; error?: true }> {
        const parsed = designStepInput.safeParse(raw ?? {});
        if (!parsed.success) return { text: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), error: true };
        const designer = opts.designer;
        if (!designer) return { text: "No step designer here.", error: true };
        const { purpose, said } = parsed.data;
        if (purpose === "plan" || purpose === "plan_change") return designPlan(designer, purpose, said);
        const plan = state.plan;
        if (state.tester.phase !== "active" || !plan) return { text: "No locked plan yet.", error: true };
        // #370: on the call the next step is the first day of their plan, so the two are one design and one yes.
        if (state.onboardingCall && purpose === "next_step") {
          return { text: "On the onboarding call the next step comes with their plan, as one design: design_step (plan).", error: true };
        }
        const day = purpose === "step_change" ? (parsed.data.day ?? "today") : "next";
        if (day === "next" && state.reflection?.open) {
          return { text: "Today's reflection is still open: the next step comes once it has landed (save_reflection landed first).", error: true };
        }
        const date = day === "next" ? nextStepDay(plan, state.today) : state.today;
        if (!date) return { text: "No step day in the next week.", error: true };
        const asked = { tester, purpose, targetDate: date, ...(said ? { said } : {}), turns, sheet: buildStateBlock(state), now, ...(messageId ? { messageId } : {}) };
        const out = await runDesign(designer, asked, `the step for ${date}`);
        if (out.ok) return { text: designForCoach(out.result, day, date) };
        if (out.status === "asked") return { text: questionForCoach(out.ask, out.why, "step") };
        const usual = dayStep(plan);
        const doneStep = state.todayRow && isDoneRow(state.todayRow) ? state.todayRow.step : null;
        const again = doneStep && doneStep !== usual.step ? doneStep : undefined;
        return { text: fallbackForCoach(noDesignWhy(out), `${usual.step}${usual.minutes ? `, ${usual.minutes} min` : ""}`, again, day) };
      }

      /**
       * PR B: a plan from the designer: their first one once every answer it needs is in, or a change to a locked plan
       * beyond its time or length, with their words. #370: on an onboarding call too, once the first step's reflection
       * has landed: the founder's Confirm only set a placeholder, and the designer asks for what it's missing.
       */
      async function designPlan(designer: StepDesigner, purpose: "plan" | "plan_change", said: string | undefined): Promise<{ text: string; error?: true }> {
        const onCall = purpose === "plan" && !!state.onboardingCall && !!state.plan;
        if (onCall) {
          if (state.reflection?.open) return { text: "Today's reflection is still open: their plan comes once it has landed (save_reflection landed first).", error: true };
        } else if (purpose === "plan") {
          if (state.tester.phase === "active") return { text: "Their plan is locked: a change to it is plan_change, with their words.", error: true };
          if (state.tester.phase !== "planning" || !state.goal) return { text: "Finish the onboarding questions first.", error: true };
          if (state.openRequired.length) return { text: `Ask these first: ${state.openRequired.map((q) => q.key).join(", ")}`, error: true };
        } else {
          if (state.tester.phase !== "active" || !state.plan) return { text: "No locked plan yet: a plan before lock is purpose plan.", error: true };
          if (!said) return { text: "plan_change needs said: their words asking for the change, exactly.", error: true };
        }
        const asked = { tester: state.tester, purpose, targetDate: state.today, ...(said ? { said } : {}), turns, sheet: buildStateBlock(state), now, ...(messageId ? { messageId } : {}), ...(onCall ? { onCall } : {}) };
        const out = await runDesign(designer, asked, purpose === "plan" ? "their plan" : "the plan change");
        if (out.ok) return { text: planForCoach(out.result, purpose, onCall) };
        if (out.status === "asked") return { text: questionForCoach(out.ask, out.why, "plan") };
        return { text: planFallbackForCoach(noDesignWhy(out), purpose) };
      }

      /** Runs a design (or waits on the same one a redraft or retry already started), keeping the bubble up meanwhile. */
      async function runDesign(designer: StepDesigner, asked: DesignRequest, what: string): Promise<DesignOutcome> {
        const key = `${asked.tester.id}|${asked.purpose}|${asked.targetDate}|${asked.said ?? ""}`;
        usedDesigns.push(key);
        const typing = setInterval(() => onActivity?.("thinking"), opts.designTypingMs ?? DESIGN_TYPING_MS);
        let out: DesignOutcome;
        try {
          out = await designFor(key, () => designer.design(asked));
        } finally {
          clearInterval(typing);
        }
        if (!out.ok) {
          onLookup?.(out.status === "asked" ? `the designer asked before designing ${what} (design ${out.id}): ${out.ask.slice(0, ACTION_RESULT_CHARS)}` : `no design for ${what} (${out.status}: ${out.error.slice(0, ACTION_RESULT_CHARS)})`);
          return out;
        }
        for (const link of out.found) {
          found.push(link);
          allowed.seen.add(linkKey(link));
        }
        for (const url of out.watched) {
          watched.push(url);
          allowed.seen.add(linkKey(url));
          allowed.watched.add(linkKey(url));
        }
        onLookup?.(`designed ${what} (${out.status}, design ${out.id}): ${out.result.step.slice(0, ACTION_RESULT_CHARS)}`);
        const action = `design_step (${out.result.step.slice(0, ACTION_RESULT_CHARS)})`;
        done.push(action);
        onAction?.(action);
        return out;
      }

      for (let round = 1; round <= MAX_ROUNDS; round++) {
        const last = round === MAX_ROUNDS;
        checkpoint(fallbackText);
        // #308: decided again each round: a tool call that lands the reflection opens the next step at high effort.
        const effort = effortFor(state, !!opts.designer);
        const once = async (): Promise<ModelResponse> => {
          try {
            return await ask({
              ...build(),
              toolChoice: last ? "none" : "auto",
              effort,
              ...(signal ? { signal } : {}),
              ...(onActivity ? { onActivity } : {}),
              // #162: once it has searched, a timed-out call isn't retried (each can take two minutes).
              noRetry: web.searches + web.fetches + web.watches > 0,
            });
          } catch (err) {
            // Cut off because they texted again: nothing from this call ran.
            if (signal?.aborted) throw new DraftDroppedError(handOn(fallbackText));
            throw err;
          }
        };
        let response: ModelResponse;
        try {
          response = await once();
        } catch (err) {
          // #309: an app note turned down: this call again the old way, so they still get a reply.
          const refused = inline || err instanceof DraftDroppedError ? undefined : notesRefused(err);
          if (!refused) throw err;
          inline = true;
          onCall?.({ effort, stopReason: null, notesRefused: refused });
          response = await once();
        }
        const text = response.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        const calls = response.content.filter((b) => b.type === "tool_use");
        // Rarely a round comes back with neither text nor a tool call we can run: try that round again.
        if (!text && calls.length === 0 && !last && !retried) {
          retried = true;
          trail.push(`empty:${response.stopReason}:${(response.raw ?? []).map((b) => b.type).join("+") || "no blocks"}`);
          continue;
        }
        // #108: a tool's name written as text instead of called: once, ask it to make the call and write only the text.
        if (calls.length === 0 && !last && !nudgedPastToolName && hasToolNameLine(text, toolNames)) {
          nudgedPastToolName = true;
          trail.push("tool-as-text");
          messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
          messages.push({ role: "user", content: [{ type: "text", text: TOOL_AS_TEXT_NOTE }] });
          continue;
        }
        // #37: after saving, a bare "Saved." left testers at a dead end: once, ask for the real reply.
        if (calls.length === 0 && !last && !nudgedPastSave && trail.some((r) => r.includes(":ok")) && onlySaveConfirmation(text)) {
          nudgedPastSave = true;
          trail.push("save-only");
          messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
          messages.push({ role: "user", content: [{ type: "text", text: SAVE_ONLY_NOTE }] });
          continue;
        }
        if (calls.length === 0 || last) {
          let reply = withoutToolNames(text, ALL_TOOL_NAMES) || fallbackText;
          // #162: a link it never saw this turn, or a video it didn't watch: once, ask it to look it up or drop it.
          const unseen = unseenLinks(reply, allowed);
          if (unseen.length && !last && !nudgedPastLinks) {
            nudgedPastLinks = true;
            trail.push("unseen-link");
            messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
            messages.push({ role: "user", content: [{ type: "text", text: unseenLinkNote(unseen) }] });
            continue;
          }
          // Still there (or no round left to ask): it's taken out, never sent.
          if (unseen.length) {
            reply = withoutLinks(reply, unseen);
            onLookup?.(`removed a link it never saw: ${unseen.join(" ")}`);
          }
          reply = plainText(reply);
          if (!reply) {
            throw new NoReplyTextError(`Claude returned no text (stop_reason: ${response.stopReason}; rounds: ${trail.join(" | ") || "none"})`);
          }
          checkpoint(reply);
          for (const key of usedDesigns) designs.delete(key);
          return reply;
        }
        if (text) fallbackText = withoutToolNames(text, ALL_TOOL_NAMES);

        const results: (Anthropic.ToolResultBlockParam | Anthropic.TextBlockParam)[] = [];
        /** #301: cap a string for the tool call record. */
        const cap = (s: string, n = 500) => s.slice(0, n);
        for (const call of calls) {
          checkpoint(fallbackText);
          if (call.name === WATCH_VIDEO_TOOL.name) {
            const watchedNow = opts.watcher
              ? await runWatchVideo(opts.watcher, call.input, { budget: web, allowed, ...(onActivity ? { onActivity } : {}) })
              : ({ ok: false, error: "Videos can't be watched right now: say so if it matters." } as const);
            const url = String((call.input as { url?: unknown } | undefined)?.url ?? "");
            onLookup?.(watchedNow.ok ? `watched ${url}` : `couldn't watch ${url} (${(("cause" in watchedNow && watchedNow.cause) || watchedNow.error).slice(0, 120)})`);
            if (watchedNow.ok) {
              watched.push(url);
              const action = `watch_video (${watchedNow.message.split("\n")[0]!.slice(0, ACTION_RESULT_CHARS)})`;
              done.push(action);
              onAction?.(action);
            }
            onToolCall?.({ name: call.name, input: cap(url), ...(watchedNow.ok ? { result: cap(watchedNow.message) } : { error: cap(watchedNow.error) }) });
            results.push({ type: "tool_result", tool_use_id: call.id, ...(watchedNow.ok ? { content: watchedNow.message } : { content: watchedNow.error, is_error: true }) });
            continue;
          }
          if (call.name === DESIGN_STEP_TOOL.name) {
            const designed = await designStep(call.input);
            onToolCall?.({ name: call.name, input: cap(JSON.stringify(call.input)), ...(designed.error ? { error: cap(designed.text) } : { result: cap(designed.text) }) });
            results.push({ type: "tool_result", tool_use_id: call.id, content: designed.text, ...(designed.error ? { is_error: true } : {}) });
            continue;
          }
          const isMem = isMemoryTool(call.name);
          const run = () =>
            isMem
              ? runMemoryTool(db, tester, call.name, call.input, { at: now, budget, sourceMessageId: messageId, media: opts.media, watcher: opts.watcher, replan: opts.replan, scheduleHook: opts.scheduleHook })
              : runTool(db, state, call.name, call.input, now, { onPlanChange: opts.scheduleHook?.onPlanChange, replan: opts.replan, designer: !!opts.designer, scheduleHook: opts.scheduleHook, checker: opts.checker });
          let result: Awaited<ReturnType<typeof run>>;
          try {
            result = await run();
          } catch (err) {
            if (err instanceof DraftDroppedError) throw err;
            // #386: a tool that breaks fails alone: the coach is told, and the rest of the reply goes on.
            await onToolFailure?.(call.name, err);
            result = { ok: false, error: TOOL_BROKE };
            // It may have saved part of its work before breaking: the sheet shows what's really there.
            tester = (await getTester(db, tester.id)) ?? tester;
            state = await loadCoachState(db, tester, { now, isFirstText, justFinished, lastTesterText, lastZohText, carrying }, gaps);
          }
          if (result.ok && "optedOut" in result && result.optedOut) return OPT_OUT_CONFIRMATION;
          // #258: record memory tool calls so the eval grader can verify retrieval.
          if (isMem) {
            const args = JSON.stringify(call.input).slice(0, 200);
            const brief = result.ok ? result.message.split("\n").slice(0, 3).join(" | ").slice(0, 300) : `error: ${result.error}`;
            onLookup?.(`${call.name}(${args}) → ${brief}`);
          }
          onToolCall?.({ name: call.name, input: cap(JSON.stringify(call.input)), ...(result.ok ? { result: cap(result.message) } : { error: cap(result.error) }) });
          if (result.ok) {
            const action = `${call.name} (${result.message.split("\n")[0]!.slice(0, ACTION_RESULT_CHARS)})`;
            done.push(action);
            onAction?.(action);
            // #162: a document or memory it opened may hold a link to pass on.
            addSeen(allowed, result.message);
            tester = result.tester;
            state = await loadCoachState(db, tester, { now, isFirstText, justFinished, lastTesterText, lastZohText, carrying }, gaps);
            if (tester.phase === "onboarding" && onboardingComplete(state)) {
              tester = await updateTester(db, tester.id, { phase: "planning" });
              justFinished = true;
              state = await loadCoachState(db, tester, { now, isFirstText, justFinished, lastTesterText, lastZohText, carrying }, gaps);
            }
            parts = grown(parts, partsFor(state, reach));
          } else {
            onRefusal?.(`${call.name}: ${result.error.slice(0, ACTION_RESULT_CHARS)}`);
          }
          // #163: open_file hands back the file itself (a photo, a PDF) after its words.
          const files = result.ok && "blocks" in result ? (result.blocks ?? []) : [];
          const words = result.ok ? `${result.message}${progress(state, !!opts.designer)}` : "";
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            ...(result.ok
              ? { content: files.length ? [{ type: "text" as const, text: words }, ...files] : words }
              : { content: result.error, is_error: true }),
          });
        }

        trail.push(calls.map((c, i) => `${c.name}:${(results[i] as Anthropic.ToolResultBlockParam).is_error ? "error" : "ok"}`).join(","));
        messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
        messages.push({ role: "user", content: results });
        // #309: what changed, in one app note after the results: a moment just reached, a changed sheet, the notes.
        const words: string[] = [];
        const added = parts.filter((p) => !shownParts.includes(p));
        shownParts = parts;
        const rules = partsNote(initial.phase, added);
        if (rules) words.push(rules);
        const sheet = buildStateBlock(state);
        if (sheet !== lastSheet) { stateSheetChanged = true; words.push((lastSheet = sheet)); }
        // #131: text written with tool calls never reaches them; say so, so the next round doesn't treat it as seen.
        if (text) words.push(NOT_SENT_NOTE);
        // The model sometimes answers a forced-text round with nothing unless it's told why.
        if (round + 1 === MAX_ROUNDS) words.push(NO_MORE_TOOLS_NOTE);
        const spent = spentWebTools(web).filter((t) => !withdrawn.has(t));
        for (const t of spent) withdrawn.add(t);
        if (words.length || spent.length) messages.push(appNote(words, spent));
      }
      throw new Error("unreachable: the last round always returns");
      }
    },
    /**
     * A text ZOH starts itself: the same prompt, only `START_TEXT_TOOLS` offered (after lock, so the
     * day's step can be saved first; #196: a tool it can't use isn't offered), and a note in place
     * of a tester text naming the moment (the state block says it too).
     */
    async startText({ tester, turns, now, moment, goal, previous, wakeUp, approved, onSections, onCall, onToolCall, onStateSheet, onUsage, onLookup, onGaps }: StartTextRequest) {
      const fresh = previous ? ` Your last ${moment} text was: "${previous}". Make this one different: another opener, detail and shape.` : "";
      const goalNote = goal ? ` Goal: ${goal}.` : "";
      // #354: a planned text ends in a decision (send, skip or move); the first-step text is always written and sent.
      const decides = !!wakeUp && moment !== "call_first_step";
      const decline = moment === "call_first_step" ? MUST_SEND_NOTE : approved ? REVIEW_NOTE : decides ? DECIDE_NOTE : DECLINE_NOTE;
      const ask = decides ? `The ${moment} text is due now.` : `Write the ${moment} text now.`;
      const note = `[No new text from them. It's ${localTime(now, tester.timeZone)}. ${ask}${goalNote}${fresh}${decline}]`;
      const messages = toClaudeMessages([...turns, { role: "user", text: note }]);
      // #344: as in a reply, the last attempt at a text goes on without a background read that fails.
      const gaps = onGaps ? newGaps() : undefined;
      let state = await loadCoachState(db, tester, { now, isFirstText: false, nudgeMoment: moment }, gaps);
      const memory = usesMemory(tester) ? await memoryBlock(db, tester, now, { gaps }) : await planningNotesBlock(db, tester, gaps);
      const rounds = tester.phase === "active" ? START_TEXT_ROUNDS : 1;
      // #261 PR 2: wake-up texts get move_this_text alongside the normal nudge tools.
      const lookups = moment !== "call_first_step" && usesMemory(tester) ? START_TEXT_LOOKUPS : [];
      const budget: LookupBudget = { lookups: 0, searches: 0 };
      // #392: the morning text carries the team's requests as a reply does, and marks the ones it carries.
      // #434: and raises the team's next steps as a reply does, recording each one it raises.
      const startTools = morningText(moment) ? [...START_TEXT_TOOLS, "mark_request_done", "record_next_step"] : START_TEXT_TOOLS;
      // #434: a review of approved words only sends or skips: nothing else to save, look up or move.
      const nudgeTools = approved
        ? [SEND_REVIEWED_TEXT_TOOL, SKIP_THIS_TEXT_TOOL]
        : [
            ...toolsFor(tester, state.goals).filter((t) => startTools.includes(t.name)),
            ...MEMORY_TOOL_DEFINITIONS.filter((t) => lookups.includes(t.name as MemoryToolName)),
            ...(decides ? [SEND_THIS_TEXT_TOOL, SKIP_THIS_TEXT_TOOL] : []),
            ...(wakeUp ? [MOVE_THIS_TEXT_TOOL] : []),
          ];
      // A scheduled text also reads the wake-up's rules (its precedence and how to reshape, move or decline); a
      // review of approved words has its own, in its goal.
      let parts = wakeUp && !approved ? grown(partsFor(state), ["wakeup"]) : partsFor(state);
      let inline = !notesOn();
      const fixedParts = parts;
      let shownParts = parts;
      let lastSheet = buildStateBlock(state);
      /** #301: track state sheet for the turn panel. */
      const firstSheet = lastSheet;
      let stateSheetChanged = false;
      messages.push(appNote([lastSheet]));
      const build = (): Pick<ModelRequest, "system" | "messages" | "cacheLast"> =>
        inline
          ? { system: systemBlocks(instructions(tester.phase, parts), memory), messages: inlineView(messages, state, false) }
          : { system: systemBlocks(instructions(tester.phase, fixedParts), memory), messages, cacheLast: true };
      /** #301: cap a string for the tool call record. */
      const cap = (s: string, n = 500) => s.slice(0, n);
      try {
        return await nudgeLoop();
      } finally {
        if (gaps?.missing.size) onGaps?.(gaps.missing);
        onSections?.(loadedNames(tester.phase, parts));
        onStateSheet?.(firstSheet, stateSheetChanged);
      }

      /** #354: what one decision call comes to: the result to hand back, or why it can't act (told to ZOH, to decide again). */
      function decision(name: string, input: Record<string, unknown>): { result: string | HeldText | MovedText } | { error: string } {
        if (name === "send_this_text") {
          const text = plainText(withoutToolNames(String(input.text ?? ""), ALL_TOOL_NAMES));
          if (text && approved && String(input.changed_because ?? "").trim()) approved.onChanged(String(input.changed_because).trim());
          return text ? { result: text } : { error: "There was no text to send. Hand over the exact words, or skip_this_text." };
        }
        if (name === "skip_this_text") return { result: { held: true, wrote: String(input.reason ?? "").trim() || "no reason given" } };
        const at = parseLocalDateTime(String(input.new_time ?? ""), tester.timeZone);
        if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) {
          return { error: `new_time must be later than now (it's ${localTime(now, tester.timeZone)}), in their local time like '2026-12-02 14:00'.` };
        }
        return { result: { moved: true, time: at.toISOString(), reason: String(input.reason ?? "moved") } };
      }

      async function nudgeLoop() {
      let round = 1;
      let retried = false;
      let nudged = false;
      for (;;) {
        // #354: a planned text keeps its decision tools to the end, and gets one call past its rounds to decide.
        const last = round >= rounds;
        const extra = round > rounds;
        const effort = effortFor(state, !!opts.designer);
        const once = () => model.create({ ...build(), tools: nudgeTools, toolChoice: last && !decides ? "none" : "auto", effort });
        let response: ModelResponse;
        try {
          response = await once();
        } catch (err) {
          const refused = inline ? undefined : notesRefused(err);
          if (!refused) throw err;
          inline = true;
          onCall?.({ effort, stopReason: null, notesRefused: refused });
          response = await once();
        }
        onCall?.(record(effort, response));
        if (response.usage) onUsage?.(response.usage);
        const calls = last && !decides ? [] : response.content.filter((b) => b.type === "tool_use");
        if (calls.length) {
          const results: Anthropic.ToolResultBlockParam[] = [];
          const decisions = decides ? calls.filter((c) => DECISION_TOOLS.includes(c.name)) : [];
          let othersOk = true;
          for (const call of calls) {
            if (decisions.includes(call)) continue;
            if (decides && last) {
              othersOk = false;
              results.push({ type: "tool_result", tool_use_id: call.id, content: `No turns left for ${call.name}: decide now with ${DECISION_TOOLS.join(", ")}.`, is_error: true });
              continue;
            }
            if (lookups.includes(call.name as MemoryToolName)) {
              const found = await runMemoryTool(db, tester, call.name, call.input, { at: now, budget, media: opts.media });
              // #163: open_file hands back the file itself (a photo, a PDF) after its words.
              const files = found.ok ? (found.blocks ?? []) : [];
              // #301: record the lookup line and tool call for tracing.
              const brief = found.ok ? found.message.split("\n").slice(0, 3).join(" | ").slice(0, 300) : `error: ${found.error}`;
              onLookup?.(`${call.name}(${JSON.stringify(call.input).slice(0, 100)}) → ${brief}`);
              onToolCall?.({ name: call.name, input: cap(JSON.stringify(call.input)), ...(found.ok ? { result: cap(found.message) } : { error: cap(found.error) }) });
              results.push({
                type: "tool_result",
                tool_use_id: call.id,
                ...(found.ok ? { content: files.length ? [{ type: "text" as const, text: found.message }, ...files] : found.message } : { content: found.error, is_error: true }),
              });
              continue;
            }
            // #261 PR 2: move_this_text → return a move result to the wake-up (#354: a text that decides goes below).
            if (call.name === "move_this_text" && wakeUp) {
              const input = call.input as Record<string, unknown>;
              onToolCall?.({ name: call.name, input: cap(JSON.stringify(input)), result: "moved" });
              return { moved: true as const, time: String(input.new_time ?? ""), reason: String(input.reason ?? "moved") };
            }
            const result = startTools.includes(call.name)
              ? await runTool(db, state, call.name, call.input, now, { onPlanChange: opts.scheduleHook?.onPlanChange, scheduleHook: opts.scheduleHook, checker: opts.checker })
              : ({ ok: false, error: `Only ${[...startTools, ...(decides ? DECISION_TOOLS : [])].join(", ")} while writing a text you start.` } as const);
            if (result.ok) {
              state = await loadCoachState(db, result.tester, { now, isFirstText: false, nudgeMoment: moment }, gaps);
              parts = grown(parts, partsFor(state));
            } else {
              othersOk = false;
            }
            onToolCall?.({ name: call.name, input: cap(JSON.stringify(call.input)), ...(result.ok ? { result: cap(result.message) } : { error: cap(result.error) }) });
            results.push({ type: "tool_result", tool_use_id: call.id, ...(result.ok ? { content: result.message } : { content: result.error, is_error: true }) });
          }
          // #354: a decision acts only when it's the one decision of a whole answer and everything beside it went
          // through, so a text never tells them about a change that wasn't saved, and a cut-off text never goes.
          const refusal =
            decisions.length > 1 ? "One decision per text: choose only one of these."
            : !othersOk ? "Not done: another call in this answer didn't go through (see its result). Decide again."
            : response.stopReason !== "tool_use" ? "That answer was cut off. Decide again."
            : undefined;
          for (const call of decisions) {
            const input = call.input as Record<string, unknown>;
            const decided = refusal ? ({ error: refusal } as const) : decision(call.name, input);
            onToolCall?.({ name: call.name, input: cap(JSON.stringify(input)), ...("error" in decided ? { error: decided.error } : { result: "done" }) });
            if (!("error" in decided)) return decided.result;
            results.push({ type: "tool_result", tool_use_id: call.id, content: decided.error, is_error: true });
          }
          messages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
          messages.push({ role: "user", content: results });
          const words: string[] = [];
          const rules = partsNote(tester.phase, parts.filter((p) => !shownParts.includes(p)));
          shownParts = parts;
          if (rules) words.push(rules);
          const sheet = buildStateBlock(state);
          if (sheet !== lastSheet) { stateSheetChanged = true; words.push((lastSheet = sheet)); }
          if (!decides && response.content.some((b) => b.type === "text" && b.text.trim())) words.push(NOT_SENT_NOTE);
          if (words.length) messages.push(appNote(words));
          if (extra) return { held: true, undecided: true, wrote: "" } satisfies HeldText;
          round++;
          continue;
        }
        const text = response.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (decides) {
          // #354: words with no decision (or nothing at all) are never sent: one note, one more call, then quiet.
          if (nudged || extra) return { held: true, undecided: true, wrote: text } satisfies HeldText;
          nudged = true;
          if (text) messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
          messages.push({ role: "user", content: [{ type: "text", text: NO_DECISION_NOTE }] });
          round++;
          continue;
        }
        const skipped = new RegExp(`^\\W*${SKIP}\\b`).test(text);
        // #109: SKIP or words about not sending → decline (held, never sent).
        if (skipped || readsAsSendDecision(text)) return { held: true, wrote: text } satisfies HeldText;
        // #108: a tool's name on its own line never reaches them.
        const clean = plainText(withoutToolNames(text, ALL_TOOL_NAMES));
        if (clean) return clean;
        if (retried) throw new NoReplyTextError(`Claude returned no text for the start-text call (stop_reason: ${response.stopReason})`);
        retried = true;
      }
      }
    },
    check: () => model.check(),
  };
}

/**
 * Fixed instructions first, each block cached (tools are cached with the first; #200: the core, then the parts this
 * moment loads); then the memory block once the plan is locked, cached too (it changes overnight). #309: the status
 * sheet is never here: it's an app note in the conversation (or, the old way, the end of the latest message).
 * #443: the accountability data block is not cached (it changes every reply) so the API's 4-breakpoint limit
 * isn't exceeded (fixed can be 2–3, plus memory = 3–4, leaving no room for a 5th).
 */
export function systemBlocks(fixed: string[], memory?: string, accountability?: string): Anthropic.TextBlockParam[] {
  return [
    ...fixed.map((text) => ({ type: "text" as const, text, cache_control: { type: "ephemeral" as const } })),
    ...(memory ? [{ type: "text" as const, text: memory, cache_control: { type: "ephemeral" as const } }] : []),
    ...(accountability ? [{ type: "text" as const, text: accountability }] : []),
  ];
}

/** #309: what opens an app note holding a moment's instructions the reply reached partway through. */
export const NEW_PARTS_HEADER = "INSTRUCTIONS FOR A MOMENT THIS REPLY JUST REACHED (they apply from here on, like the ones above):";

/** The forced-text round's note: the model sometimes answers it with nothing unless it's told why. */
export const NO_MORE_TOOLS_NOTE = "No more tool calls for this reply: write your text to the tester now.";

/**
 * #309: an app note: a system message appended after a user turn (their texts or tool results), with the app's words
 * and any spent web tool withdrawn. It is never edited or removed later.
 */
export function appNote(words: string[], withdraw: readonly string[] = []): Anthropic.MessageParam {
  const content = [
    ...words.map((text) => ({ type: "text" as const, text })),
    ...withdraw.map((name) => ({ type: "tool_removal" as const, tool: { type: "tool_reference" as const, name } })),
  ];
  // A tool_removal block is a beta block the non-beta message types don't list; the rest is a plain system message.
  return { role: "system", content } as unknown as Anthropic.MessageParam;
}

/** #309: the web tools a reply has spent its allowance of, by name, for withdrawal. */
export function spentWebTools(used: WebBudget): string[] {
  return [...(used.searches >= MAX_WEB_SEARCHES ? ["web_search"] : []), ...(used.fetches >= MAX_PAGES ? ["web_fetch"] : [])];
}

/**
 * #309: the conversation as #200 sent it (the switch off, or an app note turned down): each app note's words joined to
 * the end of the user turn before it, its sheet and moment instructions left out (the old way rebuilds those every
 * call), the newest message cached (replies only), then the current sheet at the end of the latest message.
 */
export function inlineView(messages: readonly Anthropic.MessageParam[], state: CoachState, cache: boolean): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role !== "system") {
      out.push(m);
      continue;
    }
    const words = (typeof m.content === "string" ? [m.content] : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])))
      .filter((t) => !t.startsWith(STATE_HEADER) && !t.startsWith(NEW_PARTS_HEADER));
    const prev = out.at(-1);
    if (!prev || words.length === 0) continue;
    const content: Anthropic.ContentBlockParam[] = typeof prev.content === "string" ? [{ type: "text", text: prev.content }] : [...prev.content];
    // Same role as before, more text blocks: the cast only re-joins the role and content the spread split apart.
    out[out.length - 1] = { ...prev, content: [...content, ...words.map((text) => ({ type: "text" as const, text }))] } as Anthropic.MessageParam;
  }
  if (cache) cacheNewest(out);
  return withSheet(out, state);
}

/** #200: what opens the status sheet when it rides in their latest message, so it's never read as their words. */
export const SHEET_LABEL = "[Written by the app, not by them: the status sheet for this text. They never see it.]";

/**
 * #200: the messages with the status sheet as the last thing in the latest one. Only this call's copy carries it, so
 * the conversation never holds an old sheet: there's exactly one, rebuilt every round.
 */
export function withSheet(messages: Anthropic.MessageParam[], state: CoachState): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (!last) return messages;
  const content: Anthropic.ContentBlockParam[] = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  // Same role as before, one more text block: the cast only re-joins the role and content the spread split apart.
  const withIt = { ...last, content: [...content, { type: "text", text: `${SHEET_LABEL}\n${buildStateBlock(state)}` }] } as Anthropic.MessageParam;
  return [...messages.slice(0, -1), withIt];
}

/** #261 PR 2: the wake-up's move tool — reschedule this text to a new time. */
const MOVE_THIS_TEXT_TOOL: Anthropic.Tool = {
  name: "move_this_text",
  description: "Reschedule this text to a new time (the conflict is about timing, not about the text itself). You're asked again then.",
  input_schema: {
    type: "object" as const,
    properties: {
      new_time: { type: "string", description: "The new time in their local time, later than now, e.g. '2026-12-02 14:00'." },
      reason: { type: "string", description: "One-line reason for the move." },
    },
    required: ["new_time", "reason"],
  },
};

/** #108, #200: every tool's name, offered in this reply or not, so none written as text reaches them. */
/** #354: sends a planned text: the only way its words reach the tester. */
const SEND_THIS_TEXT_TOOL: Anthropic.Tool = {
  name: "send_this_text",
  description: "Send this text to them now. They get exactly the words in `text` and nothing else you wrote, so it holds only what you'd say to them.",
  input_schema: {
    type: "object" as const,
    properties: { text: { type: "string", description: "The whole text, word for word as they'll read it." } },
    required: ["text"],
  },
};

/** #434: the same, for words the founders approved: sent as they are, or with the one part that no longer fits changed. */
const SEND_REVIEWED_TEXT_TOOL: Anthropic.Tool = {
  name: "send_this_text",
  description: "Send this text to them now. They get exactly the words in `text` and nothing else you wrote: the approved words as they are, or with only the part that no longer fits changed.",
  input_schema: {
    type: "object" as const,
    properties: {
      text: { type: "string", description: "The whole text, word for word as they'll read it." },
      changed_because: { type: "string", description: "Only if you changed the approved words: one line for the team on what they said that made the change needed." },
    },
    required: ["text"],
  },
};

/** #354: declines a planned text: nothing is sent. */
const SKIP_THIS_TEXT_TOOL: Anthropic.Tool = {
  name: "skip_this_text",
  description: "Send nothing this time, because what this text was for is already handled or it would add nothing. They get no text and never see the reason; the team does.",
  input_schema: {
    type: "object" as const,
    properties: { reason: { type: "string", description: "One line on why no text is needed." } },
    required: ["reason"],
  },
};

/** #354: the three ways a planned text ends. */
const DECISION_TOOLS: readonly string[] = [SEND_THIS_TEXT_TOOL.name, SKIP_THIS_TEXT_TOOL.name, MOVE_THIS_TEXT_TOOL.name];

const ALL_TOOL_NAMES = [...TOOL_DEFINITIONS, ...MEMORY_TOOL_DEFINITIONS, WATCH_VIDEO_TOOL, MOVE_THIS_TEXT_TOOL, SEND_THIS_TEXT_TOOL, SKIP_THIS_TEXT_TOOL, MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL, DESIGN_STEP_TOOL, RETURN_DESIGN_TOOL].map((t) => t.name);

/** #162: Anthropic's web tools, whose caps change as a reply uses them. */
const isWebTool = (name: string) => name === "web_search" || name === "web_fetch";

/**
 * #162: a paused call and its continuation as one answer: everything it wrote, in order (sent back as one assistant
 * turn), the continuation's text if it wrote any, and every tool call.
 */
function joinPaused(paused: ModelResponse, next: ModelResponse): ModelResponse {
  const said = next.content.some((b) => b.type === "text");
  return {
    content: [...paused.content.filter((b) => b.type === "tool_use" || !said), ...next.content],
    raw: [...(paused.raw ?? (paused.content as Anthropic.ContentBlockParam[])), ...(next.raw ?? (next.content as Anthropic.ContentBlockParam[]))],
    stopReason: next.stopReason,
    found: [...(paused.found ?? []), ...(next.found ?? [])],
  };
}

/** #308, #309: one call for the log: its effort, why it stopped, and any earlier reasoning the API found changed under it. */
function record(effort: Effort, r: ModelResponse): CallRecord {
  // #301: extract thinking from raw blocks (Anthropic includes thinking blocks alongside content).
  // The blocks are typed as ContentBlockParam but thinking blocks have { type: "thinking", thinking: string }.
  const thinking = (r.raw ?? [])
    .filter((b) => (b as { type: string }).type === "thinking")
    .map((b) => String((b as { thinking?: unknown }).thinking ?? ""))
    .filter(Boolean)
    .join("\n")
    .slice(0, THINKING_PER_CALL_CHARS) || undefined;
  return { effort, stopReason: r.stopReason, ...(r.mismatches?.length ? { mismatches: r.mismatches } : {}), ...(thinking ? { thinking } : {}) };
}

/** #200: the parts loaded so far, plus any the reply can now reach; never fewer. */
const grown = (had: readonly Part[], now: readonly Part[]): Part[] => PARTS.filter((p) => had.includes(p) || now.includes(p));

/** #200: what a reply or text ZOH started read, for the log. */
const loadedNames = (phase: Tester["phase"], parts: readonly Part[]): string[] => (phase === "onboarding" || phase === "call" ? [phase] : ["core", ...parts]);

/** #282: waiting for the call, ZOH only saves their name, passes feedback on, or stops. */
const CALL_WAITING_TOOLS = ["save_name", "opt_out", "send_feedback"];

/**
 * The tools for a reply: onboarding adds choose_goal; once the plan is locked, the memory lookups and forget. #311:
 * switch_goal lists the goals (titles and slugs), which the sheet no longer carries after lock.
 */
function toolsFor(tester: Tester, goals: readonly Pick<Goal, "slug" | "title">[], designer = false): Anthropic.Tool[] {
  if (tester.phase === "call") return TOOL_DEFINITIONS.filter((t) => CALL_WAITING_TOOLS.includes(t.name));
  const base = (tester.phase === "onboarding" ? TOOL_DEFINITIONS : TOOL_DEFINITIONS.filter((t) => t.name !== "choose_goal")).map((t) =>
    t.name === "switch_goal" ? { ...t, description: `${t.description} ${goalListFor(goals)}` } : t,
  );
  const memory = MEMORY_TOOL_DEFINITIONS.filter((t) => usesMemory(tester) || ALWAYS_MEMORY_TOOLS.includes(t.name as MemoryToolName));
  // #334: schedule tools only in active phase.
  const schedule = tester.phase === "active" ? [MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL] : [];
  // #312: the step designer: steps once the plan is locked; PR B, the plan itself (onboarding included, for the text
  // that finishes it and goes straight into the plan).
  const design = designer ? [DESIGN_STEP_TOOL] : [];
  return [...base, ...memory, ...schedule, ...design];
}

function isMemoryTool(name: string): name is MemoryToolName {
  return (MEMORY_TOOL_NAMES as string[]).includes(name);
}

/**
 * Caches the conversation up to the newest message (their latest text, then each round's tool results): every later
 * round in the reply re-reads it from cache instead of paying for it again. #162: the marker moves to the newest
 * message each round (one breakpoint, as the API allows four and the system prompt uses up to three), so a page
 * opened in one round isn't paid for in full again. (The marker isn't visible to the model.)
 */
function cacheNewest(messages: Anthropic.MessageParam[]): void {
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const [i, b] of m.content.entries()) {
      if ("cache_control" in b && b.cache_control) {
        const { cache_control: _, ...rest } = b;
        (m.content as Anthropic.ContentBlockParam[])[i] = rest as Anthropic.ContentBlockParam;
      }
    }
  }
  const last = messages.at(-1);
  if (!last || typeof last.content === "string") return;
  const blocks = last.content as Anthropic.ContentBlockParam[];
  const end = blocks.at(-1);
  if (end && (end.type === "text" || end.type === "image" || end.type === "tool_result" || end.type === "document")) {
    blocks[blocks.length - 1] = { ...end, cache_control: { type: "ephemeral" } };
  }
}

function addUsage(total: TokenUsage, u: TokenUsage | undefined): void {
  if (!u) return;
  total.input += u.input;
  total.cacheRead += u.cacheRead;
  total.cacheWrite += u.cacheWrite;
  total.output += u.output;
  if (u.searches) total.searches = (total.searches ?? 0) + u.searches;
  if (u.fetches) total.fetches = (total.fetches ?? 0) + u.fetches;
}

/** Short progress note on each successful tool result, so the next round sees what's left. */
function progress(state: CoachState, designer: boolean): string {
  if (!state.goal) return " Goal: not chosen yet.";
  // #312 PR B: with the step designer, the first plan is its design (propose_plan refuses one without it).
  if (state.justFinished && !state.draft) return ` Onboarding finished: ask the next thing the plan needs, or bridge into the plan with ${designer ? "design_step (plan)" : "propose_plan"}.`;
  const open = state.openRequired.map((q) => q.key).join(", ");
  return open ? ` Still open: ${open}.` : "";
}

/** #312: today's step done (in full or smaller), so the same step again is a fair offer when no design came. */
const isDoneRow = (row: { status: string | null }) => row.status === "done" || row.status === "done_reduced";
