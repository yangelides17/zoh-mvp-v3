/**
 * #261: the versioned source of truth for schedule rule defaults.
 * Product-wide changes go through PRs (bump `version` on each change).
 * Upserted at startup; read-only in the console.
 *
 * Each default's `guidance` carries today's moment rules from coach-voice.md,
 * rewritten as guidance for the planner and wake-up agents.
 */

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
    guidance: `The morning text on a step day. Open warm with their name, a detail from memory (a recent day, a person, their why, the streak), then today's step in a sentence or two and one question: are they in? Unlike your last kickoff. When they agreed ahead, remind them, ending with "still in?" in words that show they already said yes. Its time is settled: never ask what time. Ask for proof once a day.
After a miss: name the miss in fresh words, push harder for today's step in full; a smaller version only as fallback.
After 2+ misses in a row: today's one text, a new angle each day — a different reason, a smaller start, or what's getting in the way.
On the third day of misses or silence: the honest day-3 check-in. Go back to their commitment sincerely, give them a real choice: keep going, change the plan, or stop.`,
    days: "step_days",
    window: { from: "wake", to: "step_minus_60" },
    required: true,
    phase: "active",
    version: 1,
  },
  {
    key: "checkin",
    title: "Check-in",
    guidance: `Shortly before the step: get set up. Now and then, a recall of a recent takeaway as its question. 1 to 3 short sentences, one job.`,
    days: "step_days",
    window: { from: "step_minus_10", to: "step" },
    required: false,
    phase: "active",
    version: 1,
  },
  {
    key: "followup",
    title: "Follow-up",
    guidance: `After the step should be finished and no word yet: ask how it went. 1 to 3 short sentences, one job.`,
    days: "step_days",
    window: { from: "step_plus_done_plus_5", to: "day_end" },
    required: false,
    phase: "active",
    version: 1,
  },
  {
    key: "rest_day",
    title: "Rest day",
    guidance: `Short and light: rest day, back at it next step day. No push or question, all day; no lock-in ask for tomorrow.`,
    days: "rest_days",
    window: { from: "wake", to: "wake_plus_180" },
    required: false,
    phase: "active",
    version: 1,
  },
  {
    key: "week_lookback",
    title: "Week look-back",
    guidance: `The Sunday recap as its own text when they weren't talking. Open with their name. The recap: a warm line, then 2 to 4 pieces of progress as a bullet list, each backed by what happened (a learning, a step that grew, days done). Where they stand vs. their destination. Then one question about the week or what to push on next.`,
    days: ["sun"],
    window: { from: "18:00", to: "day_end" },
    required: false,
    phase: "active",
    version: 1,
  },
  {
    key: "onboarding_followup",
    title: "Onboarding follow-up",
    guidance: `Onboarding phase: pick up where you left off, toward finishing onboarding or locking the plan. One nudge after a quiet day.`,
    days: "every_day",
    window: { from: "wake", to: "day_end" },
    required: false,
    phase: "onboarding",
    version: 1,
  },
  {
    key: "setup_reminder",
    title: "Setup reminder",
    guidance: `The evening before a step day whose plan has a setup step: remind them to do the setup tonight so they're ready for tomorrow. A text only helps before the moment it can change — a step with a setup the night before needs its reminder then, not in the morning.`,
    days: "eve_of_step_days",
    window: { from: "18:00", to: "day_end" },
    required: false,
    phase: "active",
    version: 1,
  },
];
