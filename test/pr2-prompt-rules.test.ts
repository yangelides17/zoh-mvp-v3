/**
 * PR2 prompt rule tests: C1, S1.
 *
 * Part of #465.
 */
import { describe, it, expect } from "vitest";
import { ACCOUNTABILITY_INSTRUCTIONS } from "../src/coach/accountability-prompt.js";

// ── C1: one rule for a yes, in one place ────────────────────────────────

describe("C1 · one yes rule in one place", () => {
  it("the accountability prompt carries the unified yes rule", () => {
    // DEC-14: a specific statement counts as the yes
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("A specific statement is a yes");
    // Item 2: a plain "yeah" to a specific proposal is a yes
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("plain \"yeah\" to a specific proposal is a yes");
    // DEC-15: say back what was saved with an easy undo
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("easy undo");
    // F1: code finds the message automatically — no source_message ref from the coach
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("Code finds the message automatically");
    // N32: tool returns NOT SAVED on failure
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("NOT SAVED");
  });

  it("the accountability prompt does not say 'ask clearly, wait for their yes' (old standard)", () => {
    // C1: the old "ask clearly, wait for their yes" is replaced by the unified rule
    expect(ACCOUNTABILITY_INSTRUCTIONS).not.toContain("ask clearly");
    expect(ACCOUNTABILITY_INSTRUCTIONS).not.toContain("Wait for their yes in their own words");
  });
});

// ── S1: the afterCall section matches the unified rule ──────────────────

describe("S1 · afterCall section matches the unified rule", () => {
  it("the afterCall voice section says back what was agreed and asks once", async () => {
    const { loadVoiceDoc, splitVoicePage } = await import("../src/coach/voice.js");
    const page = loadVoiceDoc();
    const { rules } = splitVoicePage(page);
    const text = rules.afterCall;
    // S1: says back what was agreed and asks once
    expect(text).toContain("Does that sound right?");
    // S1: never says saved in this text
    expect(text).toContain("Never say anything is saved in this text");
    // S1: their reply saves
    expect(text).toContain("their reply is what saves it");
  });
});
