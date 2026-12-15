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

const PAGE = splitVoicePage(loadVoiceDoc());

// ---------------------------------------------------------------------------
// Banned terms: phrases from the old plan system that must not appear in what
// a tester reads. Each carries the replacement so the failure message helps.
// ---------------------------------------------------------------------------

/** All text a tester could ever read: the voice page, every prompt builder, tool descriptions. */
const ALL_PROMPT_TEXT = [
  loadVoiceDoc(),
  ACCOUNTABILITY_INSTRUCTIONS,
  ONBOARDING,
  ...TOOL_DEFINITIONS.map((t) => [t.name, t.description, JSON.stringify(t.input_schema)].join(" ")),
  ...MEMORY_TOOL_DEFINITIONS.map((t) => [t.name, t.description, JSON.stringify(t.input_schema)].join(" ")),
  [MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL].map((t) => [t.name, t.description].join(" ")).join("\n"),
].join("\n");

const BANNED: { pattern: RegExp; use: string }[] = [
  { pattern: /\bcheck mark\b/i, use: "verdict or kept" },
  { pattern: /\block a plan\b/i, use: "a clear yes to a commitment" },
  { pattern: /\blocking the plan\b/i, use: "making their first commitment" },
  { pattern: /\bplan change\b/i, use: "commitment or rhythm change" },
  { pattern: /\bchange the plan\b/i, use: "change what they agreed to" },
  { pattern: /\bdestination\b/i, use: "milestone or goal" },
  { pattern: /\brest is part of the plan\b/i, use: "rest is part of what they agreed to" },
];

/** Banned terms for later PRs: land as it.fails now, flipped when that PR fixes them. */
const BANNED_LATER: { pattern: RegExp; text: string; use: string; pr: string }[] = [
  // X8 (PR8): dr: refs in the writer's prompt (not the coach's, so scan the source)
  { pattern: /\bdr: ref\b/, text: readFileSync("src/memory/writer.ts", "utf8"), use: "remove step-design run refs", pr: "PR8" },
];

describe("G3: prompt rules", () => {
  // -------------------------------------------------------------------------
  // Banned terms
  // -------------------------------------------------------------------------
  describe("banned terms in prompts", () => {
    for (const { pattern, use } of BANNED) {
      it(`no "${pattern.source}" in what tester reads (use ${use})`, () => {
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
      // Collect all text from every prompt path a tester or the planner could read.
      const all = [
        fullVoiceInstructions(), // loads every Part's rule via instructionsFor(PARTS)
        FIXED_INSTRUCTIONS, // text onboarding: loads stall
        CALL_WAITING_INSTRUCTIONS, // waiting for a call: loads callWaiting
        GOALS.stepDesigner, // loaded by the planning pass (designer.ts)
      ].join("\n");

      const dead: string[] = [];
      for (const key of RULE_KEYS) {
        // The section's text must appear in at least one prompt builder
        if (!all.includes(PAGE.rules[key])) dead.push(key);
      }
      expect(dead).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Every tool name in code allowlists is a defined tool
  // -------------------------------------------------------------------------
  describe("every tool name in code is a defined tool", () => {
    const DEFINED_TOOLS = new Set([
      ...TOOL_DEFINITIONS.map((t) => t.name),
      ...MEMORY_TOOL_DEFINITIONS.map((t) => t.name),
      MANAGE_SCHEDULE_TOOL.name,
      REQUEST_REPLAN_TOOL.name,
    ]);

    it("START_TEXT_TOOLS contains only defined tools", () => {
      const ghost = START_TEXT_TOOLS.filter((n) => !DEFINED_TOOLS.has(n));
      expect(ghost).toEqual([]);
    });

    it("no retired tool names in coach.ts allowlists", () => {
      // Scan the source for tool name strings in allowlists beyond START_TEXT_TOOLS.
      const src = readFileSync("src/coach/coach.ts", "utf8");
      // Extract all quoted strings that look like tool names (snake_case) on the startTools line
      const startToolsLine = src.split("\n").find((l) => l.includes("startTools") && l.includes("START_TEXT_TOOLS"));
      if (!startToolsLine) return; // No startTools computation found
      const names = [...startToolsLine.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
      const ghost = names.filter((n) => !DEFINED_TOOLS.has(n));
      expect(ghost).toEqual([]);
    });
  });
});
