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
    description: "Add a wake-up entry to the schedule. Provide purpose (what it's for), why (citing pointers), wrong_if, due_at (ISO), and pointers to memory/messages/plans. A reason is required.",
    input_schema: obj({
      due_at: str("When this text should go out, in the tester's local time: YYYY-MM-DDTHH:MM (no Z or offset needed)"),
      too_late_at: str("After this it's missed, not sent late (default: due_at + 2h). Same format as due_at"),
      purpose: str("What this wake-up is for"),
      why: str("Why it was created, citing pointers (e: or p: or m: refs)"),
      wrong_if: str("What would make this text wrong"),
      rule_id: str("The rule this entry meets, if any"),
      need_date: str("YYYY-MM-DD: the date this entry meets (required when rule_id is set, auto-marks the need)"),
      pointers: { type: "array", items: obj({ kind: str(), ref: str() }, ["kind", "ref"]), description: "What this entry points at (memory_entry, memory_page, message, plan, goal)" },
      reason: str("One-line reason for creating this entry"),
    }, ["due_at", "purpose", "why", "reason"]),
  },
  {
    name: "change_wakeup",
    description: "Change a pending wake-up entry. Provide the entry id and what to change. A reason is required.",
    input_schema: obj({
      entry_id: str("The entry id to change"),
      due_at: str("New time in the tester's local time: YYYY-MM-DDTHH:MM"),
      too_late_at: str("New too_late_at, same format"),
      purpose: str("New purpose"),
      why: str("New why"),
      wrong_if: str("New wrong_if"),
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
      active: { type: "boolean" },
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
