/**
 * Generates index.html: an interactive timeline where each text opens to show
 * the prompt, tool calls, database changes and cost behind it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CallRecord, ToolCallRecord, StateRecord, ScheduleRecord } from "./logger.js";

interface TimelineEvent {
  time: string;
  simTime: string;
  type: "persona" | "zoh" | "system" | "schedule" | "state";
  text: string;
  calls: CallRecord[];
  toolCalls: ToolCallRecord[];
  stateChanges: StateRecord[];
  scheduleEvents: ScheduleRecord[];
  cost: number;
}

export function generateIndexHtml(outputDir: string, persona: string): string {
  const callLines = readLines(join(outputDir, "calls.jsonl"));
  const toolLines = readLines(join(outputDir, "tools.jsonl"));
  const stateLines = readLines(join(outputDir, "state.jsonl"));
  const schedLines = readLines(join(outputDir, "schedule.jsonl"));

  const calls: CallRecord[] = callLines.map((l) => JSON.parse(l));
  const toolCalls: ToolCallRecord[] = toolLines.map((l) => JSON.parse(l));
  const stateRecords: StateRecord[] = stateLines.map((l) => JSON.parse(l));
  const schedRecords: ScheduleRecord[] = schedLines.map((l) => JSON.parse(l));

  // Build a map from call ID to its tool calls
  const toolsByCall = new Map<string, ToolCallRecord[]>();
  for (const tc of toolCalls) {
    if (!toolsByCall.has(tc.callId)) toolsByCall.set(tc.callId, []);
    toolsByCall.get(tc.callId)!.push(tc);
  }

  // Group calls by sim time (rounded to nearest second) for timeline events
  const events: TimelineEvent[] = [];

  // Create events from calls
  for (const call of calls) {
    const existing = events.find((e) => e.simTime === call.simTime.slice(0, 19));
    if (existing) {
      existing.calls.push(call);
      existing.toolCalls.push(...(toolsByCall.get(call.id) ?? []));
      existing.cost += call.cost;
    } else {
      events.push({
        time: formatTime(call.simTime),
        simTime: call.simTime.slice(0, 19),
        type: call.purpose === "simulated_person" ? "persona" : call.purpose === "reply" || call.purpose === "scheduled_text" ? "zoh" : "system",
        text: callSummary(call),
        calls: [call],
        toolCalls: toolsByCall.get(call.id) ? [...toolsByCall.get(call.id)!] : [],
        stateChanges: [],
        scheduleEvents: [],
        cost: call.cost,
      });
    }
  }

  // Add state changes to nearest event
  if (events.length > 0) {
    for (const sr of stateRecords) {
      const nearest = events.reduce((best, e) =>
        Math.abs(new Date(e.simTime).getTime() - new Date(sr.simTime).getTime()) <
        Math.abs(new Date(best!.simTime).getTime() - new Date(sr.simTime).getTime()) ? e : best, events[0]!);
      nearest.stateChanges.push(sr);
    }

    // Add schedule events to nearest event
    for (const se of schedRecords) {
      const nearest = events.reduce((best, e) =>
        Math.abs(new Date(e.simTime).getTime() - new Date(se.simTime).getTime()) <
        Math.abs(new Date(best!.simTime).getTime() - new Date(se.simTime).getTime()) ? e : best, events[0]!);
      nearest.scheduleEvents.push(se);
    }
  }

  events.sort((a, b) => a.simTime.localeCompare(b.simTime));

  const totalCost = calls.reduce((s, c) => s + c.cost, 0);

  return renderHtml(persona, events, calls.length, totalCost);
}

function readLines(path: string): string[] {
  try {
    return readFileSync(path, "utf-8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();
  } catch {
    return iso;
  }
}

function callSummary(call: CallRecord): string {
  const purpose = call.purpose.replace(/_/g, " ");
  if (call.failed) return `[FAILED] ${purpose}: ${call.error}`;
  return `${purpose} (${call.model}, ${call.tokens.input + call.tokens.cacheRead + call.tokens.cacheWrite}→${call.tokens.output} tokens, $${call.cost.toFixed(4)})`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderHtml(persona: string, events: TimelineEvent[], totalCalls: number, totalCost: number): string {
  const eventBlocks = events.map((e, i) => {
    const detailId = `detail-${i}`;
    const callDetails = e.calls.map((c) => {
      const reqPreview = JSON.stringify(c.request, null, 2);
      const resPreview = JSON.stringify(c.response, null, 2);
      return `
        <div class="call-detail">
          <div class="call-header">${escapeHtml(c.id)} · ${escapeHtml(c.purpose)} · ${escapeHtml(c.model)} · ${c.durationMs}ms · $${c.cost.toFixed(4)}${c.failed ? " · FAILED" : ""}</div>
          <div class="call-tokens">Input: ${c.tokens.input} | Cache Read: ${c.tokens.cacheRead} | Cache Write: ${c.tokens.cacheWrite} | Output: ${c.tokens.output}${c.webSearches ? ` | Searches: ${c.webSearches}` : ""}</div>
          <details class="nested"><summary>Request (system, tools, messages)</summary><pre>${escapeHtml(reqPreview.slice(0, 50000))}</pre></details>
          <details class="nested"><summary>Response</summary><pre>${escapeHtml(resPreview.slice(0, 50000))}</pre></details>
        </div>`;
    }).join("");

    const toolDetails = e.toolCalls.length > 0 ? `
      <div class="tool-section">
        <h4>Tool calls (${e.toolCalls.length})</h4>
        ${e.toolCalls.map((tc) => `
          <div class="tool-call">
            <span class="tool-name">${escapeHtml(tc.toolName)}</span>
            ${tc.refused ? `<span class="refused">REFUSED: ${escapeHtml(tc.refusalReason ?? "")}</span>` : ""}
            <details class="nested"><summary>Input</summary><pre>${escapeHtml(JSON.stringify(tc.input, null, 2).slice(0, 10000))}</pre></details>
            ${tc.result ? `<details class="nested"><summary>Result</summary><pre>${escapeHtml(JSON.stringify(tc.result, null, 2).slice(0, 10000))}</pre></details>` : ""}
          </div>`).join("")}
      </div>` : "";

    const stateDetails = e.stateChanges.length > 0 ? `
      <div class="state-section">
        <h4>Database changes</h4>
        ${e.stateChanges.map((sr) => `
          <div class="state-change">
            <span class="event-type">${escapeHtml(sr.event)}</span> ${sr.eventDetail ? `— ${escapeHtml(sr.eventDetail)}` : ""}
            ${sr.changes.map((ch) => `<div class="change">${escapeHtml(ch.action)} ${escapeHtml(ch.table)}${ch.rowId ? ` (${escapeHtml(ch.rowId.slice(0, 8))})` : ""}</div>`).join("")}
          </div>`).join("")}
      </div>` : "";

    const schedDetails = e.scheduleEvents.length > 0 ? `
      <div class="sched-section">
        <h4>Schedule</h4>
        ${e.scheduleEvents.map((se) => `<div class="sched-event">${escapeHtml(se.outcome)}: ${escapeHtml(se.purpose)} (${escapeHtml(se.createdBy)})${se.outcomeReason ? ` — ${escapeHtml(se.outcomeReason)}` : ""}</div>`).join("")}
      </div>` : "";

    return `
      <div class="event ${e.type}" onclick="toggle('${detailId}')">
        <div class="event-header">
          <span class="event-time">${e.time}</span>
          <span class="event-text">${escapeHtml(e.text)}</span>
          <span class="event-cost">$${e.cost.toFixed(4)}</span>
        </div>
        <div id="${detailId}" class="event-details" style="display:none">
          ${callDetails}
          ${toolDetails}
          ${stateDetails}
          ${schedDetails}
        </div>
      </div>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sim Log: ${escapeHtml(persona)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f0f23; color: #e8e8e8; padding: 20px; max-width: 1000px; margin: 0 auto; }
    h1 { color: #4ecca3; margin-bottom: 4px; }
    .summary { color: #8b8b9e; margin-bottom: 24px; font-size: 14px; }
    .event { margin-bottom: 4px; padding: 8px 12px; border-radius: 8px; cursor: pointer; transition: background 0.15s; }
    .event:hover { filter: brightness(1.15); }
    .event.persona { background: #1a3a5c; border-left: 3px solid #4a9eff; }
    .event.zoh { background: #1a2e1a; border-left: 3px solid #4ecca3; }
    .event.system { background: #2a2a1e; border-left: 3px solid #c8c8a0; }
    .event.schedule { background: #2e1a2e; border-left: 3px solid #c8a0c8; }
    .event-header { display: flex; gap: 12px; align-items: baseline; font-size: 13px; }
    .event-time { color: #8b8b9e; min-width: 70px; }
    .event-text { flex: 1; }
    .event-cost { color: #4ecca3; font-family: monospace; font-size: 12px; }
    .event-details { margin-top: 10px; padding-top: 10px; border-top: 1px solid #333; }
    .call-detail { margin-bottom: 10px; padding: 8px; background: rgba(0,0,0,0.3); border-radius: 6px; }
    .call-header { font-size: 12px; color: #4ecca3; margin-bottom: 4px; }
    .call-tokens { font-size: 11px; color: #8b8b9e; margin-bottom: 6px; }
    .nested { margin: 4px 0; }
    .nested summary { font-size: 12px; color: #8b8b9e; cursor: pointer; }
    .nested pre { font-size: 11px; color: #aaa; overflow-x: auto; max-height: 400px; overflow-y: auto; padding: 8px; background: rgba(0,0,0,0.3); border-radius: 4px; margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
    .tool-section, .state-section, .sched-section { margin-top: 8px; }
    .tool-section h4, .state-section h4, .sched-section h4 { font-size: 12px; color: #c8a0c8; margin-bottom: 4px; }
    .tool-call { margin: 4px 0; padding: 4px 8px; background: rgba(0,0,0,0.2); border-radius: 4px; font-size: 12px; }
    .tool-name { color: #ffb347; }
    .refused { color: #ff6b6b; margin-left: 8px; }
    .state-change, .sched-event { font-size: 12px; padding: 2px 0; }
    .event-type { color: #4a9eff; }
    .change { margin-left: 16px; color: #8b8b9e; font-size: 11px; }
    .total { margin-top: 24px; padding: 12px; background: #1a1a2e; border-radius: 10px; text-align: center; }
    .total .amount { font-size: 22px; color: #4ecca3; font-weight: bold; }
  </style>
  <script>
    function toggle(id) {
      const el = document.getElementById(id);
      if (el) el.style.display = el.style.display === 'none' ? 'block' : 'none';
    }
  </script>
</head>
<body>
  <h1>Sim Log: ${escapeHtml(persona)}</h1>
  <div class="summary">${totalCalls} API calls · ${events.length} events · click any event to expand</div>
  ${eventBlocks}
  <div class="total">
    <div>Total cost</div>
    <div class="amount">$${totalCost.toFixed(4)}</div>
  </div>
</body>
</html>`;
}
