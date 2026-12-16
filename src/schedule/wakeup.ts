/**
 * #261 PR 2: the wake-up. The coach decides and writes in one pass:
 * - The entry's purpose, reason, wrong_if and "what's new" go into the goal.
 * - <!-- rules: wakeup --> is loaded alongside the moment rules.
 * - #354: the coach ends with one decision: send_this_text (as planned or reworded), skip_this_text or
 *   move_this_text. No decision after one more try: nothing is sent and the founders are alerted.
 * - The dispatcher handles sending, retries, and status updates.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { consoleMessages, suggestions, type ScheduleEntry, type Tester } from "../db/schema.js";
import { approvedKind, approvedProposal } from "../coach/next-steps.js";
import { THINKING_TOTAL_CHARS, type HeldText, type MovedText, type Replier, type ToolCallRecord } from "../claude/replier.js";
import type { Logger } from "../pipeline/inbound.js";
import { LOOKBACK_KIND, momentFor, type StartMoment } from "./moments.js";
import { recapGiven } from "../coach/week.js";
import { parseLocalDateTime, serviceDate } from "../time.js";
import { CHOSE_QUIET, NO_CLEAR_DECISION } from "./planned.js";
import { withDaySteps } from "../tracker/quiet.js";
import { newSincePlanned } from "./wakeup-context.js";
import { changeEntry } from "./store.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";
import { alertGaps } from "../console/alerts.js";

export interface WakeUpDeps {
  db: Db;
  log: Logger;
  /** The coach replier — decides and writes through the full voice + status sheet path. */
  replier?: Replier;
  /** Override the StartMoment (for eval or entries that know their moment). */
  momentOverride?: StartMoment;
}

export interface WakeUpResult {
  /** The text to send. Null means skip (declined) or move. */
  text: string | null;
  /** One-line reasoning; with no text and no move, why nothing went (the entry's outcome). */
  reasoning?: string;
  /** #354: nothing went and it wasn't ZOH's choice (no clear decision, a move that failed): the founders are alerted. */
  alert?: boolean;
  /** If the coach called move_this_text, the new time and reason. */
  movedTo?: { time: string; reason: string };
  /** #301: timings collected from the coach call, to store on the outbound message. */
  timings?: Record<string, string | number>;
}

/** Moments the coach can't decline (the scheduler already decided to send). */
const NON_DECLINABLE: readonly StartMoment[] = ["after_call"];

/**
 * Run the wake-up for a group of entries. The coach decides and writes in one call.
 * Returns the text to send, or null for a decline/move (with details in reasoning/movedTo).
 */
export async function runWakeUp(
  deps: WakeUpDeps,
  tester: Tester,
  entries: ScheduleEntry[],
  now: Date,
  opts: { allowGaps?: boolean } = {},
): Promise<WakeUpResult> {
  const { db, log, replier } = deps;
  if (!replier?.startText) return { text: null, reasoning: "no replier configured" };

  const entry = entries[0]!;
  const fresh = await newSincePlanned(db, tester, entry);
  const moment = deps.momentOverride ?? await momentFor(db, entry);
  const canDecline = !NON_DECLINABLE.includes(moment);
  // One recap a week: a look-back text after the recap was given today (in a reply, or an earlier text) never goes.
  if (moment === LOOKBACK_KIND && entries.length === 1 && (await recapGiven(db, tester, serviceDate(now, await withDaySteps(db, tester, now))))) {
    return { text: null, reasoning: "the week's recap was already given today" };
  }

  // #434: words the founders approved, reviewed because they've texted since (the dispatcher decides that).
  const approved = entry.exactText ?? undefined;
  let changedBecause: string | undefined;
  // #434: a founder's entry names what it's for in a short label; the whole of it is read fresh through its link.
  const whole = approved ? [] : await Promise.all(entries.map((e) => founderBrief(db, e)));
  // #443: step neighbourhood — load the step and its context for step-linked wake-ups.
  let neighbourhood = "";
  try {
    const { buildStepNeighbourhood } = await import("./wakeup-context.js");
    neighbourhood = await buildStepNeighbourhood(db, tester, entry) ?? "";
  } catch {
    // Non-fatal: fall back to purpose/why/wrongIf
  }

  // Build the goal: everything the coach needs to decide and write.
  const goalParts = [
    `Purpose: ${whole[0] ?? entry.purpose}`,
    entry.why ? `Why: ${entry.why}` : "",
    entry.wrongIf ? `Wrong if: ${entry.wrongIf}` : "",
    fresh ? `What's new since planned: ${fresh}` : "",
    neighbourhood ? `Step context:\n${neighbourhood}` : "",
    !canDecline ? "This text must go out (the scheduler already decided to send it)" : "",
    entries.length > 1
      ? `Your one decision covers these too, due now as well: ${entries.slice(1).map((e, i) => `${whole[i + 1] ?? e.purpose}${e.wrongIf ? ` (wrong if: ${e.wrongIf})` : ""}${e.testerAsked ? " (they asked for this one)" : ""}`).join("; ")}`
      : "",
  ];
  const goal = approved ? reviewGoal(approved, entry.why) : goalParts.filter(Boolean).join(". ");

  // Load the conversation for the coach.
  const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
  const turns = toTurns(history, new Map());

  // #301: collect timings from the coach call for the turn panel.
  const timings: Record<string, string | number> = {};
  const collectCall = (c: import("../claude/replier.js").CallRecord) => {
    timings.claude_effort = timings.claude_effort ? `${timings.claude_effort},${c.effort}` : c.effort;
    timings.claude_stop = timings.claude_stop ? `${timings.claude_stop},${c.stopReason}` : String(c.stopReason);
    if (c.thinking) {
      const prev = String(timings.thinking ?? "");
      const sep = prev ? "---\n" : "";
      timings.thinking = (prev + sep + c.thinking).slice(0, THINKING_TOTAL_CHARS);
    }
  };
  const collectToolCall = (tc: ToolCallRecord) => {
    const arr: ToolCallRecord[] = timings.tool_calls ? JSON.parse(String(timings.tool_calls)) as ToolCallRecord[] : [];
    arr.push(tc);
    timings.tool_calls = JSON.stringify(arr);
  };
  /** #344: what the last attempt went without. */
  let missing: Map<string, string> | undefined;
  try {
    const result = await replier.startText({
      ...(opts.allowGaps ? { onGaps: (m: Map<string, string>) => (missing = m) } : {}),
      tester,
      turns,
      now,
      moment,
      goal,
      wakeUp: true,
      ...(approved ? { approved: { onChanged: (because: string) => (changedBecause = because) } } : {}),
      onCall: collectCall,
      onToolCall: collectToolCall,
      onStateSheet: (sheet, changed) => {
        timings.state_sheet = sheet;
        if (changed) timings.state_sheet_changed = 1;
      },
      onUsage: (u) => {
        timings.claude_input_tokens = Number(timings.claude_input_tokens ?? 0) + u.input;
        timings.claude_cache_read_tokens = Number(timings.claude_cache_read_tokens ?? 0) + u.cacheRead;
        timings.claude_cache_write_tokens = Number(timings.claude_cache_write_tokens ?? 0) + u.cacheWrite;
        timings.claude_output_tokens = Number(timings.claude_output_tokens ?? 0) + u.output;
      },
      onSections: (s) => { timings.coach_sections = s.join(","); },
      onLookup: (l) => {
        const lines = timings.lookups ? `${timings.lookups}\n${l}` : l;
        timings.lookups = String(lines).slice(0, 10_000);
      },
    });

    // Coach declined.
    if (result === null) {
      return { text: null, reasoning: "coach declined (conversation already covered it)", timings };
    }
    if (typeof result === "object" && "held" in result) {
      const held = result as HeldText;
      // #354: its own reason when it chose quiet; what it wrote instead when it never decided.
      if (held.undecided) return { text: null, reasoning: `${NO_CLEAR_DECISION}${held.wrote ? `: ${held.wrote.slice(0, 150)}` : ""}`, alert: true, timings };
      return { text: null, reasoning: `${CHOSE_QUIET}${held.wrote.slice(0, 300)}`, timings };
    }

    // Coach called move_this_text → execute the move through the store.
    if (typeof result === "object" && "moved" in result) {
      const moved = result as MovedText;
      const newDue = parseLocalDateTime(moved.time, tester.timeZone);
      const shift = newDue.getTime() - entry.dueAt.getTime();
      const newTooLate = new Date(entry.tooLateAt.getTime() + shift);
      if (Number.isNaN(newDue.getTime())) {
        log.warn({ entryId: entry.id, time: moved.time }, "Wake-up move had no valid time; skipped instead");
        return { text: null, reasoning: `move failed (no valid time): ${moved.reason}`, alert: true, timings };
      }
      // Back to pending at the new time, so the dispatcher sends it then.
      // allowClaimed: the entry was claimed by the dispatcher before the wake-up ran.
      const storeResult = await changeEntry(db, {
        entryId: entry.id,
        dueAt: newDue,
        tooLateAt: newTooLate,
        status: "pending",
        reason: moved.reason,
        by: "wakeup",
        now,
        allowClaimed: true,
      });
      if (!storeResult.ok) {
        log.warn({ entryId: entry.id, error: storeResult.error }, "Wake-up move failed; skipped instead");
        return { text: null, reasoning: `move failed: ${storeResult.error}`, alert: true, timings };
      }
      return { text: null, reasoning: `moved: ${moved.reason}`, movedTo: { time: moved.time, reason: moved.reason }, timings };
    }

    return { text: result as string, reasoning: approved ? changedBecause : `${entry.purpose}`, timings };
  } catch (err) {
    log.error({ err: safeError(err), entryId: entry.id }, "Wake-up replier.startText failed");
    throw err;
  } finally {
    if (missing) {
      log.error({ entryId: entry.id, missing: [...missing] }, "A scheduled text was written without part of its context");
      await alertGaps(db, tester.id, missing, "a scheduled text was written without it", now);
    }
  }
}

/**
 * #434: the goal for a review of words the team approved. The team chose these words with the tester in mind, so
 * the default is to send them untouched; ZOH is only here because the tester has texted since, and something they
 * said may have made a part of it wrong.
 */
function reviewGoal(approved: string, background: string): string {
  return [
    `The team approved this text for them, word for word: "${approved}"`,
    `What it's for: ${background}`,
    "They've texted since the team approved it, so read what they said before it goes",
    "If it all still holds, send it exactly as approved: the team chose these words, and a rewording they didn't ask for is a text they never agreed to",
    "If something they said makes a part of it wrong (a time that no longer works, news that changes what's being asked), change only that part, keep the rest of the team's words, and say in changed_because what made it necessary, so the team can see why their text went out different",
    "Skip it only if sending it no longer makes sense at all, because the team can't be asked right now and a skipped text is one they have to send again",
    'For instance: approved "Want to try the 6:15 walk tonight?" and they said they\'re away until tomorrow → "Want to try the 6:15 walk tomorrow, once you\'re back?"; approved a text about a stretching guide and they said work is busy → it still holds, so it goes as approved',
  ].join(". ");
}

/**
 * #434: what the founders filed behind an entry, whole: their request as they wrote it, or the next step with their
 * reasoning. The entry's own purpose keeps only its first 100 characters, which lost the reasoning and cut links.
 */
async function founderBrief(db: Db, entry: ScheduleEntry): Promise<string | undefined> {
  const [kind, id] = (entry.createdByRef ?? "").split(":");
  if (kind === "request" && id) {
    const [request] = await db.select().from(consoleMessages).where(eq(consoleMessages.id, id));
    return request && `The team asked you to text them about this, in your own words: ${request.body}`;
  }
  if (kind === "suggestion" && id) {
    const [s] = await db.select().from(suggestions).where(eq(suggestions.id, id));
    if (!s) return undefined;
    const what = approvedKind(s) === "adjust" ? "plan change" : `next step (${approvedKind(s).replace("_", " ")})`;
    return `Raise this ${what} the team approved, as your own idea, and ask first: ${approvedProposal(s)}${s.reasoning ? `. The team's reasoning: ${s.reasoning}` : ""}`;
  }
  return undefined;
}

/**
 * Create a WakeUpFn compatible with the dispatcher's interface.
 */
export function createWakeUpFn(deps: WakeUpDeps): import("./dispatcher.js").WakeUpFn {
  return async (db, tester, entries, now, opts) => {
    const result = await runWakeUp({ ...deps, db }, tester, entries, now, opts);
    if (result.movedTo) return { moved: result.reasoning ?? "moved", timings: result.timings };
    if (!result.text) return { skipped: result.reasoning ?? "wake-up skipped", ...(result.alert ? { alert: true } : {}) };
    return { text: result.text, reasoning: result.reasoning, timings: result.timings };
  };
}
