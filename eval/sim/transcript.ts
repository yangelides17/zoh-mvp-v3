/**
 * HTML transcript output for simulation runs.
 * Writes a timestamped conversation with the persona's journal entries,
 * daily checks, and cost tracking.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckResult } from "./checks.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface TranscriptEntry {
  time: string;
  from: "persona" | "zoh" | "system" | "journal" | "check";
  text: string;
  imageData?: string; // base64 PNG for inline display
}

export interface DaySummary {
  day: number;
  date: string;
  entries: TranscriptEntry[];
  checks: CheckResult[];
  costSoFar: number;
}

export function writeTranscript(
  persona: string,
  days: DaySummary[],
  totalCost: number,
  outputDir?: string,
): string {
  const dir = outputDir ?? join(__dirname, "output");
  mkdirSync(dir, { recursive: true });

  const dayCount = days.length;
  const filename = `${persona}-${dayCount}d.html`;
  const filepath = join(dir, filename);

  const html = renderHtml(persona, days, totalCost);
  writeFileSync(filepath, html, "utf-8");
  return filepath;
}

function renderHtml(persona: string, days: DaySummary[], totalCost: number): string {
  const dayBlocks = days
    .map(
      (day) => `
    <div class="day">
      <h2>Day ${day.day} — ${day.date}</h2>
      <div class="entries">
        ${day.entries.map(renderEntry).join("\n")}
      </div>
      <div class="checks">
        <h3>Mechanical checks</h3>
        ${day.checks.map(renderCheck).join("\n")}
      </div>
      <div class="cost">Cost so far: $${day.costSoFar.toFixed(4)}</div>
    </div>
  `,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sim: ${persona}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0f0f23;
      color: #e8e8e8;
      padding: 20px;
      max-width: 800px;
      margin: 0 auto;
    }
    h1 { color: #4ecca3; margin-bottom: 8px; }
    .summary { color: #8b8b9e; margin-bottom: 30px; font-size: 14px; }
    .day {
      margin-bottom: 40px;
      border-left: 3px solid #4ecca3;
      padding-left: 20px;
    }
    .day h2 {
      color: #4ecca3;
      margin-bottom: 15px;
      font-size: 18px;
    }
    .entry {
      margin-bottom: 12px;
      padding: 10px 14px;
      border-radius: 12px;
      max-width: 85%;
      font-size: 14px;
      line-height: 1.5;
    }
    .entry .time {
      font-size: 11px;
      color: #8b8b9e;
      margin-bottom: 4px;
    }
    .entry.persona {
      background: #1a3a5c;
      margin-left: 0;
      border-bottom-left-radius: 4px;
    }
    .entry.zoh {
      background: #1a1a2e;
      margin-left: auto;
      border-bottom-right-radius: 4px;
      border: 1px solid #2a2a4e;
    }
    .entry.system {
      background: #2a2a1e;
      border: 1px dashed #8b8b4e;
      max-width: 100%;
      font-size: 12px;
      color: #c8c8a0;
    }
    .entry.journal {
      background: #2e1a2e;
      border: 1px solid #5a3a5a;
      max-width: 100%;
      font-size: 13px;
      color: #c8a0c8;
    }
    .entry.check {
      background: transparent;
      padding: 2px 14px;
      max-width: 100%;
      font-size: 12px;
    }
    .entry img {
      max-width: 200px;
      border-radius: 8px;
      margin-top: 6px;
      display: block;
    }
    .checks { margin-top: 20px; }
    .checks h3 { font-size: 13px; color: #8b8b9e; margin-bottom: 8px; }
    .check-line {
      font-size: 12px;
      padding: 3px 0;
    }
    .check-pass { color: #4ecca3; }
    .check-fail { color: #ff6b6b; }
    .cost {
      margin-top: 10px;
      font-size: 12px;
      color: #8b8b9e;
    }
    .total {
      margin-top: 30px;
      padding: 15px;
      background: #1a1a2e;
      border-radius: 12px;
      text-align: center;
    }
    .total .amount {
      font-size: 24px;
      color: #4ecca3;
      font-weight: bold;
    }
  </style>
</head>
<body>
  <h1>Simulation: ${persona}</h1>
  <div class="summary">${days.length} day${days.length !== 1 ? "s" : ""} simulated</div>

  ${dayBlocks}

  <div class="total">
    <div>Total cost</div>
    <div class="amount">$${totalCost.toFixed(4)}</div>
  </div>
</body>
</html>`;
}

function renderEntry(entry: TranscriptEntry): string {
  const image = entry.imageData
    ? `<img src="data:image/png;base64,${entry.imageData}" alt="sim photo"/>`
    : "";
  const textHtml = escapeHtml(entry.text).replace(/\n/g, "<br>");
  return `
    <div class="entry ${entry.from}">
      <div class="time">${entry.time} · ${entry.from}</div>
      <div>${textHtml}</div>
      ${image}
    </div>`;
}

function renderCheck(check: CheckResult): string {
  const cls = check.passed ? "check-pass" : "check-fail";
  const icon = check.passed ? "✓" : "✗";
  const detail = check.detail ? ` — ${escapeHtml(check.detail)}` : "";
  return `<div class="check-line ${cls}">${icon} ${escapeHtml(check.check)}${detail}</div>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
