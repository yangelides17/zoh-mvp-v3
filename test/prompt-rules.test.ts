/**
 * G3 · Prompt rules (#465).
 *
 * Root cause RC3: old prompt text beside new. Each rule lives in one place. Banned terms are
 * scanned across built prompts, tool descriptions, rule text and tool names. Every voice section
 * loads in some moment. The model-based contradiction check is in scripts/prompt-contradictions.ts
 * and only advises.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadVoiceDoc, splitVoicePage, RULE_KEYS } from "../src/coach/voice.js";
import {
  FIXED_INSTRUCTIONS,
  CALL_WAITING_INSTRUCTIONS,
  fullVoiceInstructions,
  GOALS,
  ONBOARDING,
} from "../src/coach/prompt.js";
import { ACCOUNTABILITY_INSTRUCTIONS } from "../src/coach/accountability-prompt.js";
import { TOOL_DEFINITIONS } from "../src/coach/tools.js";
import { MEMORY_TOOL_DEFINITIONS } from "../src/memory/coach-tools.js";
import { MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL } from "../src/schedule/tools.js";
import { START_TEXT_TOOLS } from "../src/coach/coach.js";
import { DESIGNER_TOOLS, JUDGE_TOOLS } from "../src/planning/tools.js";
import { WRITER_TOOLS, WRITER_INSTRUCTIONS, COMPARE_PROMPT } from "../src/memory/writer.js";
import { RULE_DEFAULTS } from "../src/schedule/rule-defaults.js";

const PAGE = splitVoicePage(loadVoiceDoc());

// ---------------------------------------------------------------------------
// All text any model in the app ever reads: the coach, the planner, the
// designer, the judge and the nightly writer. Banned terms are scanned here.
// ---------------------------------------------------------------------------

const toolText = (t: { name: string; description?: string; input_schema: unknown }) =>
  [t.name, t.description ?? "", JSON.stringify(t.input_schema)].join(" ");

const ALL_TOOLS = [...TOOL_DEFINITIONS, ...MEMORY_TOOL_DEFINITIONS, MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL, ...DESIGNER_TOOLS, ...JUDGE_TOOLS, ...WRITER_TOOLS];

/** Every prompt and tool description any model in the app reads. */
const ALL_PROMPT_TEXT = [
  // Coach prompts
  loadVoiceDoc(),
  ACCOUNTABILITY_INSTRUCTIONS,
  ONBOARDING,
  FIXED_INSTRUCTIONS,
  CALL_WAITING_INSTRUCTIONS,
  // Planning pass (designer) — GOALS.stepDesigner is in the voice doc; the hardcoded part is here
  readFileSync("src/planning/designer.ts", "utf8"),
  // Judge — inline system string
  readFileSync("src/planning/judge.ts", "utf8"),
  // Writer
  WRITER_INSTRUCTIONS,
  COMPARE_PROMPT,
  // Rule-defaults guidance (same as GOALS but loaded through their own path)
  ...RULE_DEFAULTS.map((r) => r.guidance),
  // All tool descriptions
  ...ALL_TOOLS.map(toolText),
].join("\n");

// ---------------------------------------------------------------------------
// Banned terms
// ---------------------------------------------------------------------------

const BANNED: { pattern: RegExp; use: string }[] = [
  { pattern: /\bcheck mark\b/i, use: "verdict or kept step" },
  { pattern: /\block a plan\b/i, use: "a clear yes to a commitment" },
  { pattern: /\blocking the plan\b/i, use: "making their first commitment" },
  { pattern: /\bplan change\b/i, use: "commitment or rhythm change" },
  { pattern: /\bchange the plan\b/i, use: "change what they agreed to" },
  { pattern: /\bdestination\b/i, use: "milestone or goal" },
  { pattern: /\brest is part of the plan\b/i, use: "rest is part of what they agreed to" },
];

/** Banned terms for later PRs: land as it.fails now, flipped when that PR fixes them. */
const BANNED_LATER: { pattern: RegExp; text: string; use: string; pr: string }[] = [
  // X8 (PR8): dr: refs in the writer's prompt
  { pattern: /\bdr: ref\b/, text: readFileSync("src/memory/writer.ts", "utf8"), use: "remove step-design run refs", pr: "PR8" },
];

describe("G3: prompt rules", () => {
  // -------------------------------------------------------------------------
  // Banned terms
  // -------------------------------------------------------------------------
  describe("banned terms in prompts", () => {
    for (const { pattern, use } of BANNED) {
      it(`no "${pattern.source}" in any prompt (use ${use})`, () => {
        const match = ALL_PROMPT_TEXT.match(pattern);
        expect(match, `Found "${match?.[0]}" — use ${use} instead`).toBeNull();
      });
    }

    for (const { pattern, text, use, pr } of BANNED_LATER) {
      it.fails(`no "${pattern.source}" in prompts (${pr}: use ${use})`, () => {
        expect(text.match(pattern)).toBeNull();
      });
    }
  });

  // -------------------------------------------------------------------------
  // Every voice section loads in some moment
  // -------------------------------------------------------------------------
  describe("every voice section loads in some moment", () => {
    it("every rule section in RULE_KEYS appears in some built prompt", () => {
      const all = [
        fullVoiceInstructions(), // loads every Part's rule via instructionsFor(PARTS)
        FIXED_INSTRUCTIONS, // text onboarding: loads stall
        CALL_WAITING_INSTRUCTIONS, // waiting for a call: loads callWaiting
        GOALS.stepDesigner, // loaded by the planning pass (designer.ts)
      ].join("\n");

      const dead: string[] = [];
      for (const key of RULE_KEYS) {
        if (!all.includes(PAGE.rules[key])) dead.push(key);
      }
      expect(dead).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Every tool name in code allowlists is a defined tool, and every tool
  // name a prompt mentions exists.
  // -------------------------------------------------------------------------
  describe("every tool name in code is a defined tool", () => {
    const DEFINED_TOOLS = new Set(ALL_TOOLS.map((t) => t.name));

    it("START_TEXT_TOOLS contains only defined tools", () => {
      const ghost = START_TEXT_TOOLS.filter((n) => !DEFINED_TOOLS.has(n));
      expect(ghost).toEqual([]);
    });

    it("no retired tool names in coach.ts allowlists", () => {
      const src = readFileSync("src/coach/coach.ts", "utf8");
      const startToolsLine = src.split("\n").find((l) => l.includes("startTools") && l.includes("START_TEXT_TOOLS"));
      if (!startToolsLine) return;
      const names = [...startToolsLine.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
      const ghost = names.filter((n) => !DEFINED_TOOLS.has(n));
      expect(ghost).toEqual([]);
    });

    it("every tool name the voice page mentions is a defined tool", () => {
      // Tool names appear as snake_case words the page tells the coach to call
      const voicePage = loadVoiceDoc();
      const mentioned = [...voicePage.matchAll(/\b([a-z]+_[a-z_]+)\b/g)]
        .map((m) => m[1]!)
        // Filter to things that look like tool calls (at least two segments, each a word)
        .filter((n) => n.split("_").every((s) => /^[a-z]+$/.test(s)));
      // Known non-tool snake_case terms that appear in prose
      const NOT_TOOLS = new Set([
        "cache_control", "tool_use", "tool_result", "tool_removal", "tool_reference",
        "pause_turn", "web_search", "web_fetch", "input_schema",
        "quiet_hours", "step_days", "rest_days", "every_day",
        "goal_title", "goal_area", "quoted_yes", "source_message", "quoted_words", "confirmed_with",
        "rule_id", "need_date", "step_id", "todo_id",
        "wrong_if", "as_of",
        "fun_skill", "area_code", "time_zone",
        "people_only", "max_tokens", "stop_reason",
        "commitment_id", "rhythm_quote", "changed_because",
        "new_time",
      ]);
      const ghost = [...new Set(mentioned)].filter((n) => !DEFINED_TOOLS.has(n) && !NOT_TOOLS.has(n));
      expect(ghost).toEqual([]);
    });
  });
});
