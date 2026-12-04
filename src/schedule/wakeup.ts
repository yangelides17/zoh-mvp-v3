/**
 * #261 PR 2: the wake-up. The coach decides and writes in one pass:
 * - The entry's purpose, reason, wrong_if and "what's new" go into the goal.
 * - <!-- rules: wakeup --> is loaded alongside the moment rules.
 * - The coach writes the text, reshapes it, declines (SKIP → held), or calls move_this_text.
 * - The dispatcher handles sending, retries, and status updates.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { rules, ruleDefaults, type ScheduleEntry, type Tester } from "../db/schema.js";
import type { HeldText, MovedText, Replier } from "../claude/replier.js";
import type { Logger } from "../pipeline/inbound.js";
import type { StartMoment } from "./moments.js";
import { buildWakeUpContext } from "./wakeup-context.js";
import { changeEntry } from "./store.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";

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
  /** One-line reasoning. */
  reasoning?: string;
  /** If the coach called move_this_text, the new time and reason. */
  movedTo?: { time: string; reason: string };
}

/** Map a rule's key to the StartMoment the coach uses for that moment's rules and state. */
const RULE_KEY_TO_MOMENT: Record<string, StartMoment> = {
  kickoff: "kickoff",
  checkin: "checkin",
  followup: "followup",
  rest_day: "rest_day",
  week_lookback: "lookback",
  onboarding_followup: "stall",
  setup_reminder: "kickoff",
};

/** Moments the coach can't decline (the scheduler already decided to send). */
const NON_DECLINABLE: readonly StartMoment[] = ["one_a_day", "after_miss", "day_three", "call_first_step"];

/** Look up which StartMoment an entry maps to, via its ruleId → rule → default key. */
async function momentFor(db: Db, entry: ScheduleEntry): Promise<StartMoment> {
  if (!entry.ruleId) return "team";
  const [rule] = await db.select({ defaultId: rules.defaultId, title: rules.title })
    .from(rules).where(eq(rules.id, entry.ruleId)).limit(1);
  if (!rule) return "team";
  if (rule.defaultId) {
    const [def] = await db.select({ title: ruleDefaults.title })
      .from(ruleDefaults).where(eq(ruleDefaults.id, rule.defaultId)).limit(1);
    if (def) {
      const key = def.title.toLowerCase().replace(/[^a-z_]/g, "");
      if (key in RULE_KEY_TO_MOMENT) return RULE_KEY_TO_MOMENT[key]!;
    }
  }
  const title = rule.title.toLowerCase().replace(/[^a-z_]/g, "");
  return RULE_KEY_TO_MOMENT[title] ?? "team";
}

/**
 * Run the wake-up for a group of entries. The coach decides and writes in one call.
 * Returns the text to send, or null for a decline/move (with details in reasoning/movedTo).
 */
export async function runWakeUp(
  deps: WakeUpDeps,
  tester: Tester,
  entries: ScheduleEntry[],
  now: Date,
): Promise<WakeUpResult> {
  const { db, log, replier } = deps;
  if (!replier?.startText) return { text: null, reasoning: "no replier configured" };

  const entry = entries[0]!;
  const ctx = await buildWakeUpContext(db, tester, entries, now);
  const moment = deps.momentOverride ?? await momentFor(db, entry);
  const canDecline = !NON_DECLINABLE.includes(moment);

  // Build the goal: everything the coach needs to decide and write.
  const goalParts = [
    `Purpose: ${entry.purpose}`,
    entry.why ? `Why: ${entry.why}` : "",
    entry.wrongIf ? `Wrong if: ${entry.wrongIf}` : "",
    ctx.newSincePlanned !== "(nothing new since planned)" ? `What's new since planned: ${ctx.newSincePlanned}` : "",
    !entry.wrongIf && ctx.newSincePlanned === "(nothing new since planned)" ? "Nothing new since planned — send as planned" : "",
    !canDecline ? "This text must go out (the scheduler already decided to send it)" : "",
    entries.length > 1 ? `One text covers these too, due now as well: ${entries.slice(1).map((e) => e.purpose).join("; ")}` : "",
  ];
  if (ctx.brief) goalParts.push(`Situation brief: ${ctx.brief}`);
  const goal = goalParts.filter(Boolean).join(". ");

  // Load the conversation for the coach.
  const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
  const turns = toTurns(history, new Map());

  try {
    const result = await replier.startText({
      tester,
      turns,
      now,
      moment,
      goal,
      wakeUp: true,
    });

    // Coach declined.
    if (result === null) {
      return { text: null, reasoning: "coach declined (conversation already covered it)" };
    }
    if (typeof result === "object" && "held" in result) {
      return { text: null, reasoning: `coach declined: ${(result as HeldText).wrote.slice(0, 100)}` };
    }

    // Coach called move_this_text → execute the move through the store.
    if (typeof result === "object" && "moved" in result) {
      const moved = result as MovedText;
      const newDue = new Date(moved.time);
      const shift = newDue.getTime() - entry.dueAt.getTime();
      const newTooLate = new Date(entry.tooLateAt.getTime() + shift);
      if (Number.isNaN(newDue.getTime())) {
        log.warn({ entryId: entry.id, time: moved.time }, "Wake-up move had no valid time; skipped instead");
        return { text: null, reasoning: `move failed (no valid time): ${moved.reason}` };
      }
      // Back to pending at the new time, so the dispatcher sends it then.
      const storeResult = await changeEntry(db, {
        entryId: entry.id,
        dueAt: newDue,
        tooLateAt: newTooLate,
        status: "pending",
        reason: moved.reason,
        by: "wakeup",
        now,
      });
      if (!storeResult.ok) {
        log.warn({ entryId: entry.id, error: storeResult.error }, "Wake-up move failed; skipped instead");
        return { text: null, reasoning: `move failed: ${storeResult.error}` };
      }
      return { text: null, reasoning: `moved: ${moved.reason}`, movedTo: { time: moved.time, reason: moved.reason } };
    }

    return { text: result as string, reasoning: `${entry.purpose}` };
  } catch (err) {
    log.error({ err: safeError(err), entryId: entry.id }, "Wake-up replier.startText failed");
    throw err;
  }
}

/**
 * Create a WakeUpFn compatible with the dispatcher's interface.
 */
export function createWakeUpFn(deps: WakeUpDeps): import("./dispatcher.js").WakeUpFn {
  return async (db, tester, entries, now) => {
    const result = await runWakeUp({ ...deps, db }, tester, entries, now);
    if (result.movedTo) return { moved: result.reasoning ?? "moved" };
    if (!result.text) return null;
    return { text: result.text, reasoning: result.reasoning };
  };
}
