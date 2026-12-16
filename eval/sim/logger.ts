/**
 * Full-run logging for simulations. Each run gets its own timestamped folder
 * under eval/sim/output/ (gitignored). Every file is flushed on each write,
 * so a crash or budget stop loses nothing already written.
 *
 * Never logs API keys or auth headers.
 */

import { mkdirSync, appendFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import type { BilledUsage } from "../cost.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---- Purpose classification ----

/** What a Claude API call is for. The engine sets this before each operation. */
export type CallPurpose =
  | "reply"
  | "scheduled_text"
  | "planner_judge"
  | "planner_designer"
  | "checker"
  | "memory_writer"
  | "call_notes"
  | "photo"
  | "simulated_person"
  | "unknown";

/** Global purpose context. The engine sets this; guardFetch reads it. */
let _currentPurpose: CallPurpose = "unknown";
let _currentRound = 0;

export function setPurpose(purpose: CallPurpose, round = 0): void {
  _currentPurpose = purpose;
  _currentRound = round;
}

export function clearPurpose(): void {
  _currentPurpose = "unknown";
  _currentRound = 0;
}

export function currentPurpose(): { purpose: CallPurpose; round: number } {
  return { purpose: _currentPurpose, round: _currentRound };
}

// ---- Record types ----

export interface CallRecord {
  id: string;
  simTime: string;
  realTime: string;
  durationMs: number;
  purpose: CallPurpose;
  round: number;
  model: string;
  settings: {
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    stream?: boolean;
    [key: string]: unknown;
  };
  request: {
    system: unknown;
    tools: unknown;
    messages: unknown;
  };
  response: unknown;
  stopReason: string | null;
  tokens: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
  webSearches: number;
  cost: number;
  error?: string;
  failed: boolean;
}

export interface ToolCallRecord {
  callId: string;
  toolName: string;
  toolId: string;
  input: unknown;
  result: unknown;
  refused: boolean;
  refusalReason?: string;
}

export interface StateRecord {
  simTime: string;
  realTime: string;
  event: "inbound_text" | "scheduler_tick" | "planner_run" | "nightly_run" | "day_snapshot" | "other";
  eventDetail?: string;
  changes: TableChange[];
}

export interface TableChange {
  table: string;
  action: "insert" | "update" | "delete";
  rowId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface ScheduleRecord {
  simTime: string;
  realTime: string;
  entryId: string;
  purpose: string;
  why: string;
  createdBy: string;
  dueAt: string;
  tooLateAt?: string;
  outcome: "sent" | "blocked" | "moved" | "cancelled" | "missed" | "pending";
  outcomeReason?: string;
}

export interface RunMeta {
  commit: string;
  branch: string;
  persona: string;
  days: number;
  daysCompleted: number;
  models: { coach: string; persona: string };
  settings: { tickMs: number; maxExchangesPerHour: number; replyGraceMs?: number };
  cost: number;
  durationSeconds: number;
  endedBy: "completed" | "budget" | "error";
  leakHits: number;
  command: string;
  fake: boolean;
}

// ---- Logger ----

export class SimLogger {
  readonly outputDir: string;
  private _callCounter = 0;

  constructor(persona: string, label?: string) {
    // Use real wall-clock time + unique ID so two runs never share a folder.
    const realNow = (globalThis as { _realDateNow?: () => number })._realDateNow?.() ?? Date.now();
    const dateStr = new Date(realNow).toISOString().slice(0, 10); // YYYY-MM-DD
    const uid = Math.random().toString(36).slice(2, 8);
    const folderName = `${dateStr}-${persona}-${uid}${label ? `-${label}` : ""}`;
    // Save to ~/zoh-sims/ so runs survive worktree cleanup and are readable from any session.
    const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? ".";
    this.outputDir = join(homeDir, "zoh-sims", folderName);
    mkdirSync(this.outputDir, { recursive: true });
  }

  /** Unique ID for each API call. */
  nextCallId(): string {
    return `call-${++this._callCounter}`;
  }

  logCall(record: CallRecord): void {
    this._appendJsonl("calls.jsonl", record);
  }

  logToolCall(record: ToolCallRecord): void {
    this._appendJsonl("tools.jsonl", record);
  }

  logState(record: StateRecord): void {
    this._appendJsonl("state.jsonl", record);
  }

  logSchedule(record: ScheduleRecord): void {
    this._appendJsonl("schedule.jsonl", record);
  }

  logApp(level: string, timestamp: string, msg: string, data?: unknown): void {
    const line = data !== undefined
      ? `[${timestamp}] ${level.toUpperCase().padEnd(5)} ${msg} ${JSON.stringify(data)}\n`
      : `[${timestamp}] ${level.toUpperCase().padEnd(5)} ${msg}\n`;
    appendFileSync(join(this.outputDir, "app.log"), line);
  }

  /** Write a file (cost.md, index.html, run.json, etc.) to the output directory. */
  writeFile(name: string, content: string): void {
    writeFileSync(join(this.outputDir, name), content, "utf-8");
  }

  /** Write run.json with metadata about this run. */
  writeRunJson(meta: RunMeta): void {
    this.writeFile("run.json", JSON.stringify(meta, null, 2));
  }

  /** Ensure ~/zoh-sims/README.md exists with documentation. */
  static ensureReadme(): void {
    const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? ".";
    const readmePath = join(homeDir, "zoh-sims", "README.md");
    if (existsSync(readmePath)) return;
    mkdirSync(join(homeDir, "zoh-sims"), { recursive: true });
    writeFileSync(readmePath, README_CONTENT, "utf-8");
  }

  /** Zip the output folder. Returns the path to the zip file. */
  zip(): string {
    const zipPath = `${this.outputDir}.zip`;
    // Zip from the parent directory so the archive contains just the folder name
    const parent = dirname(this.outputDir);
    const folderName = this.outputDir.slice(parent.length + 1);
    execSync(`cd ${JSON.stringify(parent)} && zip -r ${JSON.stringify(folderName + ".zip")} ${JSON.stringify(folderName)}`, {
      stdio: "ignore",
    });
    return zipPath;
  }

  private _appendJsonl(filename: string, record: unknown): void {
    appendFileSync(join(this.outputDir, filename), JSON.stringify(record) + "\n");
  }
}

// ---- Helpers ----

/** Strip auth headers and API keys from a headers-like object. */
export function scrubHeaders(headers: Record<string, string>): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key" || lower === "anthropic-api-key") {
      scrubbed[k] = "[REDACTED]";
    } else {
      scrubbed[k] = v;
    }
  }
  return scrubbed;
}

/** Extract headers from a RequestInit into a plain object, scrubbing auth. */
export function extractHeaders(init?: RequestInit): Record<string, string> {
  if (!init?.headers) return {};
  const raw: Record<string, string> = {};
  if (init.headers instanceof Headers) {
    init.headers.forEach((v, k) => { raw[k] = v; });
  } else if (Array.isArray(init.headers)) {
    for (const [k, v] of init.headers) raw[k as string] = v as string;
  } else {
    Object.assign(raw, init.headers);
  }
  return scrubHeaders(raw);
}

const README_CONTENT = `# zoh-sims

Simulation runs for the ZOH coaching app. Each run folder contains the full
log of a 1–7 day simulated conversation between a Claude-powered persona and
the real ZOH pipeline on a local PGlite database.

## Rules

**Invented people only.** No real users' names, phone numbers or messages.
No database backups. No API keys. Bugs to fix go in the main repo's issues.

## Reading a run

Each folder is named \`<date>-<persona>-<id>\` and contains:

| File | Contents |
|------|----------|
| \`run.json\` | Commit, branch, persona, days, models, cost, duration, how it ended, the exact command |
| \`findings.md\` | Every problem noticed, with the exchange or log line, likely cause, and status |
| \`<persona>-<date>-<id>.zip\` | The full log: calls.jsonl, tools.jsonl, state.jsonl, app.log, schedule.jsonl, cost.md, index.html |

### Inside the zip

| File | What to look for |
|------|-----------------|
| \`calls.jsonl\` | One line per AI call: simTime, purpose, model, tokens, cost, full request and response |
| \`tools.jsonl\` | Every tool call with input, result, and refusal reason |
| \`state.jsonl\` | DB changes (insert/update/delete with before and after) after each event |
| \`app.log\` | All app log levels: INFO, WARN, ERROR, DEBUG |
| \`schedule.jsonl\` | Every planned text: when, why, who created it, outcome |
| \`cost.md\` | Cost by purpose, day, model; top 20 calls; prompt breakdown; real-life estimate |
| \`index.html\` | Interactive timeline — click any event to see the prompt, tools, DB changes, cost |

## Runs

| Date | Persona | Days | Version | Cost | Findings |
|------|---------|------|---------|------|----------|
`;

