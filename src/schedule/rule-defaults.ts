/**
 * #261: the versioned source of truth for schedule rule defaults.
 * Product-wide changes go through PRs (bump `version` on each change).
 * Upserted at startup; read-only in the console.
 *
 * #314 PR 3: each default's `guidance` is its moment's goal on the voice page (one copy: the planner reads the
 * words the coach does). Changing the page's text changes the default; `syncRuleDefaults` counts the version up.
 */

import { loadVoiceDoc, splitVoicePage, type RuleKey } from "../coach/voice.js";

let page: Record<RuleKey, string> | undefined;
/** A scheduled text's goal from the voice page, read on first use (never through prompt.ts: that would be a cycle). */
const goal = (key: RuleKey): string => (page ??= splitVoicePage(loadVoiceDoc()).rules)[key];

export interface RuleDefaultDef {
  /** Stable identifier for upserts (not a UUID — set once, never changed). */
  key: string;
  title: string;
  guidance: string;
  /** "step_days", "rest_days", "every_day", or a Weekday[] like ["sun"]. */
  days: string | string[];
  /** Window relative to the plan. `from` and `to` are either local "HH:MM" or a relative keyword. */
  window: { from: string; to: string };
  required: boolean;
  phase: "onboarding" | "active";
  /** #445: clock (absolute times), relative_rhythm (offset from expected work time). */
  windowType: "clock" | "relative_rhythm" | "relative_milestone";
  /** #445: when the rule applies. null = use the `days` field's old-style values. */
  daySemantics: "rhythm_applies" | "rhythm_doesnt" | "weekdays" | null;
  version: number;
}

/**
 * Window keywords resolved at need-generation time against the plan and quiet hours:
 * - "wake": quiet hours end (dayBounds.start)
 * - "step_minus_60": 60 min before step time
 * - "step": step time
 * - "step_plus_done": step time + step length
 * - "step_plus_done_plus_5": step_plus_done + 5 min (follow-up)
 * - "day_end": quiet hours start (dayBounds.end)
 * - "18:00" etc: local clock time
 */

export const RULE_DEFAULTS: RuleDefaultDef[] = [
  {
    key: "kickoff",
    title: "Kickoff",
    get guidance() {
      return goal("kickoff");
    },
    days: "step_days",
    window: { from: "wake", to: "step_minus_60" },
    required: true,
    phase: "active",
    windowType: "relative_rhythm",
    daySemantics: "rhythm_applies",
    version: 2,
  },
  {
    key: "checkin",
    title: "Check-in",
    get guidance() {
      return goal("checkin");
    },
    days: "step_days",
    window: { from: "step_minus_10", to: "step" },
    required: false,
    phase: "active",
    windowType: "relative_rhythm",
    daySemantics: "rhythm_applies",
    version: 2,
  },
  {
    key: "followup",
    title: "Follow-up",
    get guidance() {
      return goal("followup");
    },
    days: "step_days",
    window: { from: "step_plus_done_plus_5", to: "day_end" },
    required: false,
    phase: "active",
    windowType: "relative_rhythm",
    daySemantics: "rhythm_applies",
    version: 2,
  },
  {
    key: "rest_day",
    title: "Rest day",
    get guidance() {
      return goal("restDay");
    },
    days: "rest_days",
    window: { from: "wake", to: "wake_plus_180" },
    required: false,
    phase: "active",
    windowType: "clock",
    daySemantics: "rhythm_doesnt",
    version: 2,
  },
  {
    key: "week_lookback",
    title: "Week look-back",
    get guidance() {
      return goal("lookbackText");
    },
    days: ["sun"],
    window: { from: "18:00", to: "day_end" },
    required: false,
    phase: "active",
    windowType: "clock",
    daySemantics: "weekdays",
    version: 2,
  },
  {
    key: "onboarding_followup",
    title: "Onboarding follow-up",
    guidance: `Onboarding phase: they haven't confirmed their commitment yet. Pick up where you left off: remind them what was agreed, and nudge them toward saying yes so their plan starts.`,
    days: "every_day",
    window: { from: "wake", to: "day_end" },
    required: true,
    phase: "onboarding",
    windowType: "clock",
    daySemantics: null,
    version: 3,
  },
];
