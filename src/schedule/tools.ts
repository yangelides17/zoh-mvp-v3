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

export const SCHEDULE_TOOLS: Anthropic.Tool[] = [
  {
    name: "list_schedule",
    description: "List schedule entries for the next N days (default 7). Shows id, due_at, status, purpose, why, wrong_if.",
    input_schema: obj({ days: { type: "number", description: "How many days ahead to list (default 7)" } }, []),
  },
  {
    name: "add_wakeup",
    description: "Add one or more wake-up entries. Pass a single entry's fields at the top level, or an `entries` array for a batch (e.g. a whole day's entries in one call).",
    input_schema: obj({
      entries: { type: "array", description: "Batch: an array of entry objects (same fields as below). When present, the top-level fields are ignored.", items: obj({
        due_at: str("Tester's local time: YYYY-MM-DDTHH:MM"),
        too_late_at: str("Missed after this (default: due_at + 2h)"),
        purpose: str("What this wake-up is for"),
        why: str("Why, citing pointers (e:/p:/m: refs)"),
        wrong_if: str("What would make this text wrong"),
        rule_id: str("The rule this entry meets, if any"),
        need_date: str("YYYY-MM-DD: the date this meets (required with rule_id)"),
        pointers: { type: "array", items: obj({ kind: str(), ref: str() }, ["kind", "ref"]) },
        reason: str("One-line reason"),
      }, ["due_at", "purpose", "why", "reason"]) },
      due_at: str("Tester's local time: YYYY-MM-DDTHH:MM"),
      too_late_at: str("Missed after this (default: due_at + 2h)"),
      purpose: str("What this wake-up is for"),
      why: str("Why, citing pointers (e:/p:/m: refs)"),
      wrong_if: str("What would make this text wrong"),
      rule_id: str("The rule this entry meets, if any"),
      need_date: str("YYYY-MM-DD: the date this meets (required with rule_id)"),
      pointers: { type: "array", items: obj({ kind: str(), ref: str() }, ["kind", "ref"]), description: "What this entry points at" },
      reason: str("One-line reason"),
    }, []),
  },
  {
    name: "change_wakeup",
    description: "Change a pending wake-up entry. Provide the entry id and what to change. A reason is required. You can link an entry to a rule and need with rule_id + need_date instead of cancelling and re-adding.",
    input_schema: obj({
      entry_id: str("The entry id to change"),
      due_at: str("New time in the tester's local time: YYYY-MM-DDTHH:MM"),
      too_late_at: str("New too_late_at, same format"),
      purpose: str("New purpose"),
      why: str("New why"),
      wrong_if: str("New wrong_if"),
      rule_id: str("Link this entry to a rule (use with need_date)"),
      need_date: str("YYYY-MM-DD: the date this entry meets (use with rule_id)"),
      reason: str("One-line reason for this change"),
    }, ["entry_id", "reason"]),
  },
  {
    name: "cancel_wakeup",
    description: "Cancel a pending wake-up entry. A reason is required.",
    input_schema: obj({
      entry_id: str("The entry id to cancel"),
      reason: str("One-line reason for cancelling"),
    }, ["entry_id", "reason"]),
  },
  {
    name: "list_rules",
    description: "List this tester's scheduling rules (title, days, window, required, active, customized).",
    input_schema: obj({}, []),
  },
  {
    name: "add_rule",
    description: "Add a new scheduling rule for this tester. A reason is required.",
    input_schema: obj({
      title: str("Short name for the rule"),
      guidance: str("What the text is for and how to write it well"),
      days: { description: "step_days, rest_days, every_day, or a weekday list like [\"mon\",\"wed\",\"fri\"]" },
      window: obj({ from: str("Window start (keyword or HH:MM)"), to: str("Window end (keyword or HH:MM)") }, ["from", "to"]),
      required: { type: "boolean", description: "Whether this rule must be met (default false)" },
      source_message_id: str("The tester's text that asked for this rule"),
      reason: str("One-line reason for adding this rule"),
    }, ["title", "guidance", "days", "window", "reason"]),
  },
  {
    name: "change_rule",
    description: "Change an existing rule for this tester. A reason is required.",
    input_schema: obj({
      rule_id: str("The rule id to change"),
      title: str("New title"),
      guidance: str("New guidance"),
      days: { description: "New days" },
      window: obj({ from: str(), to: str() }, ["from", "to"]),
      required: { type: "boolean" },
      reason: str("One-line reason for this change"),
    }, ["rule_id", "reason"]),
  },
  {
    name: "stop_rule",
    description: "Stop (deactivate) a rule. A reason is required.",
    input_schema: obj({
      rule_id: str("The rule id to stop"),
      reason: str("One-line reason for stopping"),
    }, ["rule_id", "reason"]),
  },
];

/** #334: single tool for the coach to manage reminders, rules and the schedule. */
export const MANAGE_SCHEDULE_TOOL: Anthropic.Tool = {
  name: "manage_schedule",
  description:
    "Their texts are theirs to shape: set a reminder they ask for, or stop, restart or retime any text you start (list shows each one, and what's on). When their ask could mean several things, say what's on and let them choose, because a guess drops a text they wanted or keeps the one that bothers them. Confirm only what this confirms. Quiet hours are checked first: on a refusal, offer another time or changing them (set_quiet_hours only after their yes).",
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
      window: obj({ from: str("HH:MM, or relative to the step so it follows a step that moves: step_minus_30, step_plus_done_plus_15"), to: str("Same forms") }, ["from", "to"]),
      // change
      entry_id: str("The entry id to change or cancel"),
      rule_id: str("A built-in text's name (kickoff, checkin, followup, rest_day, week_lookback, setup_reminder, extras), or the id of one they asked for"),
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
