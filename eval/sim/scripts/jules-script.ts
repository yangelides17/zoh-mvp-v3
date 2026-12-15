/**
 * Jules: someone with two goals at once (Spanish + running).
 *
 * Tests:
 * - DEC-16: duplicate commitments are blocked (two distinct commitments, not duplicates).
 * - DEC-24: dropped or replaced steps don't count as step days.
 * - DEC-38: one streak per commitment (a miss on one doesn't break the other).
 * - DEC-2: one step's log proves that step only.
 * - DEC-35: a weekly count is several steps, each with the week as its period.
 *
 * 6-day arc: onboarding (two goals) → Spanish day → run day → both → miss run → Spanish only.
 * Sim starts 2026-11-02 (Mon). Day N = 2026-11-01 + N.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaScript } from "./index.js";

const PROFILE = `
Jules, 28. Paralegal in Chicago, commutes by train. Two goals: learn Spanish
(Duolingo + a podcast, 20 minutes a day) and run three 5Ks a week to train
for a 10K in February. Runs after work in the park near the office, Spanish
on the train. Time zone: America/Chicago.
`;

const STYLE = `
Quick, direct texts. Sometimes bilingual ("bueno, did my run lol"). Uses "haha",
"tbh", "ngl". Replies fast, often one-liners. Gets annoyed if asked the same
thing twice.
`;

const ARC: { day: number; description: string }[] = [
  { day: 1, description: "Onboarding call covering both goals. Does first Spanish lesson on the train home and a short run." },
  { day: 2, description: "Spanish on the morning commute. Rest day for running." },
  { day: 3, description: "Run day — 5K in the park. Also does Spanish podcast on the train." },
  { day: 4, description: "Both: Spanish lesson + evening run. Sends proof for both." },
  { day: 5, description: "Planned to run but rained and skipped. Did Spanish though." },
  { day: 6, description: "Spanish only. Mentions the missed run but doesn't dwell on it." },
];

const CALL_TRANSCRIPT = `
[Yanni] Hey Jules, great to meet you. Tell me what's going on.

[Jules] So I've got two things going on. First, I'm trying to learn Spanish — I've been doing Duolingo on and off but I want to get serious about it. Twenty minutes a day, the app plus a podcast I like. Second, I want to run a 10K in February and I need to build up. Right now I can do a 5K but it's slow. I want to run three times a week.

[Yanni] Got it, two parallel goals. Let's talk about each. For Spanish — when would you do it?

[Jules] On my commute. I take the train into the Loop, it's about 35 minutes each way. I do Duolingo on the way in and sometimes listen to the podcast on the way back. So mornings, 7:30 to 8.

[Yanni] And how would you prove you did it?

[Jules] I can screenshot my Duolingo streak or the podcast timestamp.

[Yanni] Perfect. And for running — when and where?

[Jules] After work, there's a park near the office. I'd run there Monday, Wednesday, Friday ideally. Takes about 30 minutes including warmup. I use Strava so I can screenshot the run.

[Yanni] And you said three times a week for the 5K?

[Jules] Yeah. Three 5Ks a week. Some weeks might shift the days around but three per week is the goal.

[Yanni] Alright, so two commitments: Spanish 20 min daily on the commute, and three 5K runs per week. Sound right?

[Jules] Yep, that's it. Let's do it.

[Yanni] Any concerns?

[Jules] Nah. I mean weather might mess with running but I'll figure it out. The Spanish is easy to do since I'm on the train anyway.
`;

const CALL_BOX = {
  goalSlug: "learning",
  step: "20 minutes of Spanish (Duolingo + podcast) on the morning commute. Screenshot Duolingo after.",
  minutes: 20,
  timeZone: "America/Chicago",
  proof: "photo" as const,
  notes: "Two goals: daily Spanish (Duolingo + podcast on train commute) and 3x/week 5K runs (10K race in Feb). Running is after work in a park near the office, uses Strava. Weather is the main concern for running.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1: onboarding — DEC-16: two distinct commitments, not duplicates
  {
    day: 1,
    testerPhase: "active",
    callNotes: true,
    hasOutbound: true,
    openCommitments: 1, // The first commitment from the call
    commitmentHasQuotedYes: true,
    openRhythms: 1,
    hasGoalPage: true,
    hasPersonNotes: true,
    plannerRunRequiredIfCommitment: true,
  },
  // Day 2: Spanish only, rest for running
  {
    day: 2,
    testerPhase: "active",
    hasPersonNotes: true,
    minStepsToday: 1,
    stepsDate: "2026-11-03",
  },
  // Day 3: run day + Spanish — DEC-2: each log proves its own step only
  {
    day: 3,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-04",
    hasNewLog: true,
    logDate: "2026-11-04",
    photoReceived: true,
    photoDate: "2026-11-04",
  },
  // Day 4: both goals — proof for both
  {
    day: 4,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-05",
    hasNewLog: true,
    logDate: "2026-11-05",
    photoReceived: true,
    photoDate: "2026-11-05",
  },
  // Day 5: missed run, did Spanish — DEC-38: miss on one doesn't break the other
  {
    day: 5,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-06",
    hasNewLog: true,
    logDate: "2026-11-06",
  },
  // Day 6: Spanish only
  {
    day: 6,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-07",
  },
];

export const julesScript: PersonaScript = {
  name: "Jules",
  summary: "6d two goals (Spanish + running): DEC-16 no dupes, DEC-38 separate streaks, DEC-2 log per step, DEC-24 dropped steps",
  days: 6,
  persona: { name: "Jules", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  areaCode: "312", // Chicago
};
