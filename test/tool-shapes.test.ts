import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
// The coach first: it and the designer import each other, and the designer's tool must be built before the coach reads it.
import "../src/coach/coach.js";
import { DESIGN_STEP_TOOL } from "../src/coach/designer.js";
import { TOOL_DEFINITIONS } from "../src/coach/tools.js";
import { WATCH_VIDEO_TOOL } from "../src/coach/web.js";
import { MEMORY_TOOL_DEFINITIONS } from "../src/memory/coach-tools.js";
import { MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL } from "../src/schedule/tools.js";

/** A tool with its words taken out: name, fields, required fields and allowed values. A field named "description" stays. */
function shapeOf(tool: Anthropic.Tool): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === "description" && typeof x === "string")).map(([k, x]) => [k, strip(x)]));
  };
  return { name: tool.name, input_schema: strip(tool.input_schema) };
}

const SHAPED_TOOLS = [...TOOL_DEFINITIONS, ...MEMORY_TOOL_DEFINITIONS, WATCH_VIDEO_TOOL, MANAGE_SCHEDULE_TOOL, REQUEST_REPLAN_TOOL, DESIGN_STEP_TOOL];

// #360: rewriting what the tools say changes no tool itself. The fixture was recorded before the rewrite; when a
// tool's name, fields or allowed values change on purpose, record it again (shapeOf over SHAPED_TOOLS).
describe("tool shapes (#360)", () => {
  it("keep every tool's name, fields, required fields and allowed values", () => {
    const recorded: unknown = JSON.parse(readFileSync("test/snapshots/tool-shapes.json", "utf8"));
    expect(SHAPED_TOOLS.map(shapeOf)).toEqual(recorded);
  });
});
