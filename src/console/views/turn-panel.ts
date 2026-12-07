/**
 * #301: the turn panel — what happened when ZOH wrote this text.
 * Reads timings from the inbound message (for a reply) or the outbound (for a scheduled text).
 */

import type { ToolCallRecord } from "../../claude/replier.js";
import type { Message } from "../../db/schema.js";
import { esc } from "./shared.js";

/** Render the turn panel HTML from the message whose timings hold the turn data. */
export function turnPanelHtml(outbound: Message, turnMessage: Message, inbounds: Message[]): string {
  const t = (turnMessage.timings ?? {}) as Record<string, unknown>;
  const ot = (outbound.timings ?? {}) as Record<string, unknown>;
  const sections: string[] = [];

  // ---- Trigger ----
  const trigger = parseTrigger(t);
  if (trigger) sections.push(`<h3>Trigger</h3><div class="turn-trigger">${trigger}</div>`);

  // ---- What it did ----
  const did: string[] = [];
  // Claude calls
  const efforts = String(t.claude_effort ?? "").split(",").filter(Boolean);
  const stops = String(t.claude_stop ?? "").split(",").filter(Boolean);
  for (let i = 0; i < efforts.length; i++) {
    did.push(`<div class="turn-call">Call ${i + 1}: effort <b>${esc(efforts[i] ?? "?")}</b>, stop: ${esc(stops[i] ?? "?")}</div>`);
  }
  // Thinking
  const thinking = String(t.thinking ?? "");
  if (thinking) {
    const preview = esc(thinking.slice(0, 500));
    const full = thinking.length > 500 ? `<details><summary>Thinking (${thinking.length} chars)</summary><pre class="turn-thinking">${esc(thinking)}</pre></details>` : `<pre class="turn-thinking">${preview}</pre>`;
    did.push(full);
  }
  // Tool calls
  const toolCalls = parseToolCalls(t);
  for (const tc of toolCalls) {
    const status = tc.error ? `<span class="warn">error: ${esc(tc.error)}</span>` : esc(tc.result ?? "ok");
    did.push(`<div class="turn-tool"><b>${esc(tc.name)}</b>(${esc(tc.input)}) → ${status}</div>`);
  }
  // Legacy tools string (old messages before #301)
  if (toolCalls.length === 0 && t.tools) {
    did.push(`<pre class="turn-tools">${esc(String(t.tools))}</pre>`);
  }
  // Dropped drafts
  const dropped = Number(t.drafts_dropped ?? 0);
  if (dropped) did.push(`<div class="muted">${dropped} draft${dropped > 1 ? "s" : ""} dropped before this one sent.</div>`);
  if (did.length) sections.push(`<h3>What it did</h3>${did.join("\n")}`);

  // ---- What it read ----
  const read: string[] = [];
  if (t.coach_sections) read.push(`<div><b>Sections:</b> ${esc(String(t.coach_sections))}</div>`);
  const sheet = String(t.state_sheet ?? "");
  if (sheet) {
    const changed = t.state_sheet_changed ? " <span class='warn'>(changed during reply)</span>" : "";
    read.push(`<details><summary><b>State sheet</b> (${sheet.length} chars)${changed}</summary><pre class="turn-sheet">${esc(sheet)}</pre></details>`);
  }
  const memChars = Number(t.memory_chars ?? 0);
  const memPages = String(t.memory_pages ?? "");
  if (memChars || memPages) read.push(`<div><b>Memory:</b> ${memChars} chars${memPages ? ` · pages: ${esc(memPages)}` : ""}</div>`);
  const commit = String(ot.commit_sha ?? "");
  if (commit) read.push(`<div><b>Commit:</b> <code>${esc(commit)}</code></div>`);
  if (read.length) sections.push(`<h3>What it read</h3>${read.join("\n")}`);

  // ---- What changed ----
  const writes = toolCalls.filter((tc) => isWriteTool(tc.name) && !tc.error);
  if (writes.length) {
    const items = writes.map((tc) => `<div>${esc(tc.name)}(${esc(tc.input.slice(0, 80))}) → ${esc((tc.result ?? "").slice(0, 80))}</div>`);
    sections.push(`<h3>What changed</h3>${items.join("\n")}`);
  }

  // ---- Cost line ----
  const cost: string[] = [];
  const inp = Number(t.claude_input_tokens ?? 0);
  const cr = Number(t.claude_cache_read_tokens ?? 0);
  const cw = Number(t.claude_cache_write_tokens ?? 0);
  const out = Number(t.claude_output_tokens ?? 0);
  if (inp || out) cost.push(`tokens: ${inp} in / ${cr} cache-r / ${cw} cache-w / ${out} out`);
  const ms = Number(t.claude_ms ?? 0);
  if (ms) cost.push(`${Math.round(ms / 1000)}s`);
  const tid = String(t.turn_id ?? "");
  if (tid) cost.push(`turn ${esc(tid)}`);
  if (cost.length) sections.push(`<div class="turn-cost muted">${esc(cost.join(" · "))}</div>`);

  const closeBtn = `<button class="small turn-close" onclick="document.getElementById('turn-panel').remove(); document.getElementById('side')?.removeAttribute('hidden')">✕ Close</button>`;
  return `<div id="turn-panel">${closeBtn}<h2>Turn details</h2>${sections.join("\n")}</div>`;
}

function parseTrigger(t: Record<string, unknown>): string {
  const raw = String(t.trigger ?? "");
  if (!raw) return "Unknown (before tracing)";
  try {
    const obj = JSON.parse(raw) as { kind: string; inboundIds?: string[]; entryId?: string; rule?: string; purpose?: string; dueAt?: string; createdBy?: string; requestId?: string; text?: string };
    switch (obj.kind) {
      case "reply": return `Replied to ${(obj.inboundIds ?? []).length} inbound text${(obj.inboundIds ?? []).length !== 1 ? "s" : ""}`;
      case "schedule": return `Scheduled: ${esc(obj.rule ?? "")} — ${esc(obj.purpose ?? "")} (due ${esc(obj.dueAt ?? "")}, by ${esc(obj.createdBy ?? "")})`;
      case "founder_request": return `Founder request`;
      case "first_step": return "First step after onboarding call";
      case "command": return `Command: ${esc(obj.text ?? "")}`;
      default: return esc(raw);
    }
  } catch {
    return esc(raw);
  }
}

function parseToolCalls(t: Record<string, unknown>): ToolCallRecord[] {
  const raw = t.tool_calls;
  if (!raw) return [];
  try {
    return JSON.parse(String(raw)) as ToolCallRecord[];
  } catch {
    return [];
  }
}

const WRITE_TOOLS = new Set([
  "set_today_step", "save_name", "save_goal", "save_plan_answer", "save_preference",
  "save_reflection", "mark_agreed", "record_week_recap", "manage_schedule",
  "request_replan", "forget_topic", "replace_fact", "close_link", "switch_goal",
  "opt_out", "send_feedback",
]);

function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name);
}
