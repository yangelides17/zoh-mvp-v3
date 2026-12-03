/**
 * #261 PR 2: the wake-up. Two phases:
 * 1. Decide: check wrong_if, decide send/reshape/skip/move, log a real reason. "Move" moves
 *    the entry through the store.
 * 2. Write: hand to the coach's replier.nudge — full voice, status sheet, memory, tools,
 *    tool-name scrubbing. The entry's purpose/reason/"what's new" go in as the moment's goal.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, ruleDefaults, type ScheduleEntry, type Tester } from "../db/schema.js";
import type { ClaudeModel, HeldNudge, Replier } from "../claude/replier.js";
import type { Logger } from "../pipeline/inbound.js";
import type { NudgeMoment } from "../nudges/schedule.js";
import { buildWakeUpContext, formatWakeUpContext } from "./wakeup-context.js";
import { changeEntry } from "./store.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";
import { localTime } from "../coach/state.js";

export interface WakeUpDeps {
  db: Db;
  log: Logger;
  /** A light model for the decide phase (can be the same as the coach's). */
  model?: ClaudeModel;
  /** The coach replier — writes the text through the full voice + status sheet path. */
  replier?: Replier;
  /** Override the NudgeMoment (for eval or entries that know their moment). */
  momentOverride?: NudgeMoment;
}

export interface WakeUpResult {
  /** The text to send. Null means skip. */
  text: string | null;
  /** One-line reasoning. */
  reasoning?: string;
}

type Decision = "send" | "reshape" | "skip" | "move";
interface DecideResult {
  decision: Decision;
  reason: string;
  /** For "move": new due_at ISO string, from the decide call. */
  moveTo?: string;
}

/** Map a rule's key to the NudgeMoment the coach uses for that moment's rules and state. */
const RULE_KEY_TO_MOMENT: Record<string, NudgeMoment> = {
  kickoff: "kickoff",
  checkin: "checkin",
  followup: "followup",
  rest_day: "rest_day",
  week_lookback: "lookback",
  onboarding_followup: "stall",
  setup_reminder: "kickoff",
};

/** Look up which NudgeMoment an entry maps to, via its ruleId → rule → default key. */
async function momentFor(db: Db, entry: ScheduleEntry): Promise<NudgeMoment> {
  if (!entry.ruleId) return "team"; // planner's ad-hoc moments or founder entries
  const [rule] = await db.select({ defaultId: rules.defaultId, title: rules.title })
    .from(rules).where(eq(rules.id, entry.ruleId)).limit(1);
  if (!rule) return "team";
  // Try the default's key first (most reliable).
  if (rule.defaultId) {
    const [def] = await db.select({ title: ruleDefaults.title })
      .from(ruleDefaults).where(eq(ruleDefaults.id, rule.defaultId)).limit(1);
    if (def) {
      const key = def.title.toLowerCase().replace(/[^a-z_]/g, "");
      if (key in RULE_KEY_TO_MOMENT) return RULE_KEY_TO_MOMENT[key]!;
    }
  }
  // Fallback: match rule title.
  const title = rule.title.toLowerCase().replace(/[^a-z_]/g, "");
  return RULE_KEY_TO_MOMENT[title] ?? "team";
}

/**
 * Run the wake-up for a group of entries. Returns the text to send or null to skip.
 * The dispatcher handles sending, failure retries, and status updates.
 */
export async function runWakeUp(
  deps: WakeUpDeps,
  tester: Tester,
  entries: ScheduleEntry[],
  now: Date,
): Promise<WakeUpResult> {
  const { db, log, replier } = deps;
  if (!replier?.nudge) return { text: null, reasoning: "no replier configured" };

  const entry = entries[0]!;
  const ctx = await buildWakeUpContext(db, tester, entries, now);

  // ---- Phase 1: Decide ----
  const decision = await decide(deps, ctx, tester, now);

  // Unparseable decision: never send. Keep the entry pending; throw so the dispatcher
  // retries. On the second failure (attempt 2+), the dispatcher alerts the founders.
  if (!decision) {
    log.warn({ entryId: entry.id }, "Wake-up decide returned unparseable result; keeping entry pending");
    throw new Error("wake-up decide: unparseable decision");
  }

  log.info({ entryId: entry.id, decision: decision.decision, reason: decision.reason }, "Wake-up decided");

  if (decision.decision === "skip") {
    return { text: null, reasoning: decision.reason };
  }

  if (decision.decision === "move") {
    // Move the entry through the store. Extend tooLateAt by the same shift.
    if (decision.moveTo) {
      const newDue = new Date(decision.moveTo);
      const shift = newDue.getTime() - entry.dueAt.getTime();
      const newTooLate = new Date(entry.tooLateAt.getTime() + shift);
      const result = await changeEntry(db, {
        entryId: entry.id,
        dueAt: newDue,
        tooLateAt: newTooLate,
        reason: decision.reason,
        by: "wakeup",
        now,
      });
      if (!result.ok) {
        log.warn({ entryId: entry.id, error: result.error }, "Wake-up move failed");
      }
    }
    return { text: null, reasoning: `moved: ${decision.reason}` };
  }

  // ---- Phase 2: Write through the coach's replier.nudge ----
  const moment = deps.momentOverride ?? await momentFor(db, entry);

  // Load the conversation for the coach (same as the reply path).
  const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
  const turns = toTurns(history, new Map());

  // The entry's context goes into the moment note (the coach sees it as the nudge's goal).
  // "what's new since planned" is included so the coach can reshape if needed.
  const canSkip = moment === "kickoff" || moment === "kickoff_checkin";
  const entryNote = [
    `Purpose: ${entry.purpose}`,
    entry.why ? `Why: ${entry.why}` : "",
    ctx.newSincePlanned !== "(nothing new since planned)" ? `What's new since planned: ${ctx.newSincePlanned}` : "",
    decision.decision === "reshape" ? `Reshaping: ${decision.reason}` : "",
    !canSkip ? "This text must go out (the scheduler has already decided to send it)" : "",
  ].filter(Boolean).join(". ");

  try {
    const result = await replier.nudge({
      tester,
      turns,
      now,
      moment,
      goal: entryNote,
      carry: undefined,
      // Only kickoff-type moments can be skipped (conversation may have covered today's step).
      // Slip-ladder (one_a_day, after_miss, day_three) and scheduled moments must always write.
      mayskip: decision.decision === "send" && (moment === "kickoff" || moment === "kickoff_checkin"),
    });

    if (result === null) {
      return { text: null, reasoning: "coach skipped (conversation already covered it)" };
    }
    if (typeof result === "object" && "held" in result) {
      return { text: null, reasoning: `coach declined: ${(result as HeldNudge).wrote.slice(0, 100)}` };
    }
    return { text: result as string, reasoning: decision.reason };
  } catch (err) {
    log.error({ err: safeError(err), entryId: entry.id }, "Wake-up replier.nudge failed");
    throw err;
  }
}

// ---- Decide phase ----

async function decide(
  deps: WakeUpDeps,
  ctx: import("./wakeup-context.js").WakeUpContext,
  tester: Tester,
  now: Date,
): Promise<DecideResult | null> {
  const entry = ctx.entry;

  // Simple cases that don't need a model call:
  // No wrong_if and nothing new since planned → send as planned.
  if (!entry.wrongIf && ctx.newSincePlanned === "(nothing new since planned)") {
    return { decision: "send", reason: `${entry.purpose}: nothing new, sending as planned` };
  }

  // If we have a model, use it for the decision.
  if (deps.model) {
    return decideWithModel(deps.model, ctx, tester, now);
  }

  // No model and there is a wrong_if or new events: send anyway (the coach will adapt).
  return { decision: "send", reason: `${entry.purpose}: no decide model, sending` };
}

/** The tool the decide model calls to return its structured decision. */
const DECIDE_TOOL = {
  name: "decide",
  description: "Return your decision for this wake-up entry.",
  input_schema: {
    type: "object" as const,
    properties: {
      decision: { type: "string" as const, enum: ["send", "reshape", "skip", "move"], description: "What to do with this entry." },
      reason: { type: "string" as const, description: "One-line reason for the decision." },
      move_to: { type: "string" as const, description: "ISO 8601 datetime to reschedule to (only when decision is 'move')." },
    },
    required: ["decision", "reason"],
  },
};

async function decideWithModel(
  model: ClaudeModel,
  ctx: import("./wakeup-context.js").WakeUpContext,
  tester: Tester,
  now: Date,
): Promise<DecideResult | null> {
  const systemPrompt = formatWakeUpContext(ctx, tester, now);
  const userMessage = [
    `Decide what to do with this entry. Its purpose is: "${ctx.entry.purpose}".`,
    ctx.entry.wrongIf ? `Wrong if: ${ctx.entry.wrongIf}` : "",
    "",
    "You MUST call the decide tool with your decision (send, reshape, skip, or move) and a one-line reason. Do not write text — call the tool.",
  ].filter(Boolean).join("\n");

  const response = await model.create({
    system: [{ type: "text", text: systemPrompt }],
    messages: [{ role: "user", content: userMessage }],
    // The decide model must support forced tool_choice (e.g. Sonnet 4.6; Sonnet 5.5 does not).
    tools: [DECIDE_TOOL],
    toolChoice: { type: "tool", name: "decide" },
  });

  // Extract the tool call (preferred).
  const call = response.content.find((b) => b.type === "tool_use" && b.name === "decide");
  if (call && call.type === "tool_use") {
    const input = call.input as Record<string, unknown>;
    const decision = input.decision as string | undefined;
    const reason = input.reason as string | undefined;
    if (decision && reason && ["send", "reshape", "skip", "move"].includes(decision)) {
      return {
        decision: decision as Decision,
        reason,
        moveTo: decision === "move" ? (input.move_to as string | undefined) : undefined,
      };
    }
  }

  // Fallback: parse text if the model didn't call the tool.
  const text = response.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text).join("\n").trim();
  const firstLine = text.split("\n")[0] ?? "";
  // Match the keyword anywhere in the first line (handles "I would SKIP: ...", "Decision: SKIP ..." etc.)
  for (const [keyword, dec] of [["SKIP", "skip"], ["RESHAPE", "reshape"], ["MOVE", "move"], ["SEND", "send"]] as const) {
    const m = new RegExp(`\\b${keyword}\\b[:\\s]*(.*)`, "i").exec(firstLine);
    if (m) {
      const rest = m[1]?.trim() || text.split("\n").slice(1).join(" ").trim() || `decided to ${dec}`;
      if (dec === "move") {
        const moveMatch = /^(\d{4}-\d{2}-\d{2}[\w:.+-]*)\s+(.+)/.exec(rest);
        return { decision: dec, reason: moveMatch ? moveMatch[2]!.trim() : rest, moveTo: moveMatch?.[1] };
      }
      return { decision: dec, reason: rest };
    }
  }

  return null; // truly unparseable
}

/**
 * Create a WakeUpFn compatible with the dispatcher's interface.
 * This wraps runWakeUp into the shape the dispatcher expects.
 */
export function createWakeUpFn(deps: WakeUpDeps): import("./dispatcher.js").WakeUpFn {
  return async (db, tester, entries, now) => {
    const result = await runWakeUp({ ...deps, db }, tester, entries, now);
    if (!result.text) return null;
    return { text: result.text, reasoning: result.reasoning };
  };
}
