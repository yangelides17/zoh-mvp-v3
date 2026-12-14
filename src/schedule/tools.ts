/**
 * #261: schedule tool definitions for the planner, wake-up, live replies and console.
 * Every write goes through the store (store.ts). Every write takes a reason.
 */

import type Anthropic from "@anthropic-ai/sdk";

function str(description?: string): { type: "string"; description?: string } {
  return description ? { type: "string", description } : { type: "string" };
}
function obj(properties: Record<string, unknown>, required: string[]): Anthropic.Tool.InputSchema {
  return { type: "object" as const, properties, required };
}

/** #334: single tool for the coach to manage reminders, rules and the schedule. */
export const MANAGE_SCHEDULE_TOOL: Anthropic.Tool = {
  name: "manage_schedule",
  description:
    "Their texts are theirs to shape: set a reminder they ask for, or stop, restart or retime any text you start (list shows each). When their ask could mean several things, say what's on and let them choose, because a guess drops a text they wanted or keeps the one that bothers them. Confirm only what this confirms.",
  input_schema: obj(
    {
      action: {
        type: "string",
        enum: ["create_reminder", "create_rule", "list", "change", "cancel", "stop_rule", "start_rule"],
        description: "What to do",
      },
      // create_reminder
      due_at: str("Tester's local time: YYYY-MM-DDTHH:MM"),
      purpose: str("What the reminder is for"),
      why: str("Why, in a line"),
      // create_rule
      title: str("Short name"),
      guidance: str("What the text is for"),
      days: { description: 'step_days, rest_days, every_day, or a weekday list like ["mon","wed","fri"]' },
      window: obj({ from: str("HH:MM, or following the step: step_minus_30, step_plus_done_plus_15"), to: str("Same") }, ["from", "to"]),
      // change
      entry_id: str("The entry id to change or cancel"),
      rule_id: str("The repeating text's name or id, as shown"),
      new_due_at: str("New time (change)"),
      new_purpose: str("New purpose (change)"),
      // shared
      reason: str("One-line reason"),
    },
    ["action"],
  ),
};

/** #334: trigger a full planner replan when something big changed. */
export const REQUEST_REPLAN_TOOL: Anthropic.Tool = {
  name: "request_replan",
  description:
    "Something big changed in their life (a trip, an injury, a schedule shift). Answers naturally first, then triggers a full planner run in the background to reshape their schedule.",
  input_schema: obj(
    {
      reason: str("What changed and why the schedule needs replanning"),
    },
    ["reason"],
  ),
};
