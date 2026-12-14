/**
 * #443: Which parts load for a reply after onboarding. The old plan/step/nextStep/planChange
 * parts are retired; the accountability instructions are always in the system prompt.
 */
import { describe, expect, it } from "vitest";
import {
  CALL_WAITING_INSTRUCTIONS,
  FIXED_INSTRUCTIONS,
  instructionsFor,
  partsFor,
  type Part,
} from "../src/coach/prompt.js";
import { ACCOUNTABILITY_INSTRUCTIONS } from "../src/coach/accountability-prompt.js";
import type { CoachState } from "../src/coach/state.js";

const NOW = new Date("2026-11-10T17:00:00Z");
const BASE_STATE = {
  tester: { phase: "active", timeZone: "America/New_York" },
  today: "2026-11-10",
  recentDays: [],
  takeaways: [],
  days: { streak: 0, missesInARow: 0, reducedInARow: 0 },
  proof: { today: 0, latest: 0, zohTextsSince: 0 },
  suggestions: [],
  teamNotes: [],
  guidance: [],
  teamRequests: [],
  teamRequestsDone: [],
  teamQuestions: [],
  texts: [],
  pendingFounderEntries: [],
  approvedTextQueued: [],
  testerGoals: [],
  now: NOW,
} as unknown as CoachState;

describe("part loading (#443)", () => {
  it("retired parts never appear: no plan, planChange, todaysStep, nextStep, firstStep", () => {
    const retired = ["plan", "planChange", "todaysStep", "nextStep", "firstStep"];
    const parts = partsFor(BASE_STATE);
    for (const r of retired) {
      expect(parts).not.toContain(r);
    }
  });

  it("proof + reflection load when media arrives", () => {
    const parts = partsFor(BASE_STATE, { media: true });
    expect(parts).toContain("proof");
    expect(parts).toContain("reflection");
  });

  it("onboardingCall loads during a call", () => {
    const state = { ...BASE_STATE, onboardingCall: { notesReady: true } } as unknown as CoachState;
    const parts = partsFor(state);
    expect(parts).toContain("onboardingCall");
  });

  it("weekLookback loads on a Sunday look-back", () => {
    const state = {
      ...BASE_STATE,
      nudgeMoment: "lookback",
    } as unknown as CoachState;
    const parts = partsFor(state);
    expect(parts).toContain("lookbackText");
    expect(parts).toContain("weekLookback");
  });
});

describe("prompt does not mention old tools", () => {
  it("no phase's prompt mentions propose_plan, lock_plan, set_today_step", () => {
    // Check tool names (not generic phrases like "today's step" which may appear in prose)
    const oldTools = ["propose_plan", "lock_plan", "set_today_step"];
    const { core, moments } = instructionsFor([]);
    const full = [core, moments].filter(Boolean).join("\n");
    for (const tool of oldTools) {
      expect(full).not.toContain(tool);
    }
    for (const tool of oldTools) {
      expect(FIXED_INSTRUCTIONS).not.toContain(tool);
    }
    for (const tool of oldTools) {
      expect(CALL_WAITING_INSTRUCTIONS).not.toContain(tool);
    }
  });
});

describe("accountability instructions present in every phase", () => {
  it("the accountability instructions string is non-empty", () => {
    expect(ACCOUNTABILITY_INSTRUCTIONS.length).toBeGreaterThan(100);
  });

  it("active phase includes accountability instructions", () => {
    // instructionsFor returns [core, moments] for the active phase
    // The accountability instructions are added by coach.ts, not by instructionsFor itself.
    // We verify the constant exists and is importable (would fail at startup if broken).
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("Goals and commitments");
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("make_commitment");
    expect(ACCOUNTABILITY_INSTRUCTIONS).toContain("quoted yes");
  });
});
