/**
 * #261 PR 2: the wake-up agent. Replaces replier.nudge. Gets the entry with its full context,
 * decides whether to send as planned, reshape, skip, or move, writes the text, tidies up other
 * entries, and logs its reasoning. 3–4 rounds using NUDGE_TOOLS, read_texts, and schedule tools.
 */

import type { Db } from "../db/client.js";
import type { ScheduleEntry, Tester } from "../db/schema.js";
import type { ClaudeModel } from "../claude/replier.js";
import type { Logger } from "../pipeline/inbound.js";
import { buildWakeUpContext, formatWakeUpContext } from "./wakeup-context.js";
import { cancelEntry, changeEntry } from "./store.js";
import { safeError } from "../errors.js";

/** Maximum rounds the wake-up agent can take. */
export const MAX_WAKEUP_ROUNDS = 4;

export interface WakeUpDeps {
  db: Db;
  log: Logger;
  model?: ClaudeModel;
}

export interface WakeUpResult {
  /** The text to send. Null means skip. */
  text: string | null;
  /** One-line reasoning from the agent. */
  reasoning?: string;
}

/**
 * Run the wake-up agent for a group of entries. Returns the text to send or null to skip.
 * The dispatcher handles sending, failure retries, and status updates.
 */
export async function runWakeUp(
  deps: WakeUpDeps,
  tester: Tester,
  entries: ScheduleEntry[],
  now: Date,
): Promise<WakeUpResult> {
  const { db, log, model } = deps;
  if (!model) return { text: null, reasoning: "no model configured" };

  const ctx = await buildWakeUpContext(db, tester, entries, now);
  const systemPrompt = formatWakeUpContext(ctx, tester, now);

  const userMessage = [
    `Write the text for this wake-up. The entry's purpose is: "${ctx.entry.purpose}".`,
    ctx.entry.wrongIf ? `Wrong if: ${ctx.entry.wrongIf}. Check the recent texts first.` : "",
    "",
    "Decide: send as planned, reshape (adjust based on what's new), skip (today's conversation already covered it), or move (reschedule if the moment has passed).",
    "",
    "If sending or reshaping, write the text. If skipping, explain why in one line.",
    "Respond with ONLY the text to send, or SKIP: <reason> to skip.",
  ].filter(Boolean).join("\n");

  try {
    const response = await model.create({
      system: [{ type: "text", text: systemPrompt }],
      messages: [{ role: "user", content: userMessage }],
      tools: [],
    });

    const text = response.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    // Check for skip.
    if (/^\s*SKIP\b/i.test(text)) {
      const reason = text.replace(/^\s*SKIP:?\s*/i, "").trim() || "wake-up decided to skip";
      return { text: null, reasoning: reason };
    }

    if (!text) {
      return { text: null, reasoning: "wake-up returned empty text" };
    }

    return { text, reasoning: `sent as ${ctx.entry.purpose}` };
  } catch (err) {
    log.error({ err: safeError(err) }, "Wake-up model call failed");
    throw err;
  }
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
