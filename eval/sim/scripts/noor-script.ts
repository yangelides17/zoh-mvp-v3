/**
 * Noor: someone with a dated goal and several milestones along the way.
 *
 * Database checks:
 * - DEC-33: minMilestones: 4, milestonesOrdered — milestones exist in order.
 * - DEC-22: noMilestoneClosedWithoutLog — reaching a milestone needs a log.
 *   commitmentHasQuotedYes — route changes need a quoted yes.
 *
 * 7-day arc: onboarding (Tue) → first run → long run → rest →
 *   distance PR → route update → weekly recap.
 * Sim starts 2026-11-03 (Tue — mid-week).
 * Day N = 2026-11-02 + N.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaScript } from "./index.js";

const PROFILE = `
Noor, 29. Graphic designer, freelance, works from home in Portland, OR.
Training for the Portland Half Marathon on 2027-03-15. Currently runs 3 miles
comfortably. Milestones: 5 miles by Dec 15, 8 miles by Jan 15, 10 miles by
Feb 15, 13.1 miles on race day. Runs 4 times a week — Tue, Thu, Sat long run,
Sun easy. Time zone: America/Los_Angeles.
`;

const STYLE = `
Enthusiastic, uses exclamation marks. Writes in full sentences. Shares details
about how the run felt ("legs were heavy but pushed through!"). Occasional
running emoji. Replies quickly because she works from home.
`;

const ARC: { day: number; description: string }[] = [
  { day: 1, description: "Onboarding call on a Tuesday. First run that evening — 3 miles easy. Proof screenshot from Nike Run Club." },
  { day: 2, description: "Rest day (Wed). Talks about her route plan and the milestones." },
  { day: 3, description: "Thursday run — 3.5 miles. Sends a Nike Run Club screenshot. Feeling good." },
  { day: 4, description: "Rest day (Fri). Light stretching." },
  { day: 5, description: "Saturday long run — pushes to 4.5 miles, new distance PR. Sends a screenshot. Very excited." },
  { day: 6, description: "Sunday easy run, 2 miles. Mentions wanting to adjust the Saturday route to include a hill." },
  { day: 7, description: "Monday. Rest day, looks back on the past week. This was only a partial first week since she started on Tuesday." },
];

const CALL_TRANSCRIPT = `
[Yanni] Hey Noor! So tell me what you're working toward.

[Noor] I signed up for the Portland Half Marathon! It's on March 15th. I can run about 3 miles right now so I have a lot of building to do. I found a training plan online and I want to follow it but I need help staying on track.

[Yanni] That's exciting! And you said you can do 3 miles now — what does your training look like?

[Noor] I want to run four times a week. Tuesday and Thursday are regular runs — whatever distance the plan says. Saturday is the long run, that's the one that builds up. And Sunday is an easy recovery run, just 2 miles or so.

[Yanni] Got it. And you have milestones along the way?

[Noor] Yeah! I want to hit 5 miles for the long run by December 15th, then 8 by January 15th, 10 by February 15th, and then 13.1 on race day. The plan adds about half a mile to the long run each week.

[Yanni] Love it. Where do you run?

[Noor] There's a path along the Willamette River near my apartment. It's flat and measured, really nice. For the long runs I might extend to the park loop.

[Yanni] And how do you track it?

[Noor] Nike Run Club. It tracks distance, pace, everything. I can screenshot the summary after each run.

[Yanni] Perfect. So first step — tonight or tomorrow, a 3-mile run on the river path, screenshot from Nike Run Club after.

[Noor] I'll go tonight! I'm so motivated right now.

[Yanni] Anything else I should know?

[Noor] Just that I tend to go too hard too fast and then get injured. I need to be reminded to take it easy and follow the plan, not skip ahead.
`;

const CALL_BOX = {
  goalSlug: "exercise",
  step: "3-mile run on the Willamette River path. Screenshot Nike Run Club summary after.",
  minutes: 30,
  timeZone: "America/Los_Angeles",
  proof: "photo" as const,
  notes: "Training for Portland Half Marathon on 2027-03-15. Currently at 3 miles. Milestones: 5mi by Dec 15, 8mi by Jan 15, 10mi by Feb 15, 13.1mi on race day. Runs Tue/Thu/Sat(long)/Sun(easy). Tends to go too hard and get injured — needs pacing reminders.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1 (Tue): onboarding
  {
    day: 1,
    testerPhase: "active",
    callNotes: true,
    hasOutbound: true,
    openCommitments: 1,
    commitmentHasQuotedYes: true, // DEC-22: route has a quoted yes
    openRhythms: 1,
    hasGoalPage: true,
    maxOpenCommitments: 1,
    hasPersonNotes: true,
    plannerRunRequiredIfCommitment: true,
  },
  // Day 2 (Wed): rest day, discusses milestones — DEC-33: milestones exist in order
  {
    day: 2,
    testerPhase: "active",
    hasPersonNotes: true,
    minMilestones: 4, // DEC-33: 5mi, 8mi, 10mi, 13.1mi
    milestoneSequence: ["5", "8", "10", "13"], // DEC-33: sorted by orderKey, texts contain these in order
    noMilestoneClosedWithoutLog: true, // DEC-22: none reached without a log (none closed yet)
  },
  // Day 3 (Thu): run day, proof
  {
    day: 3,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-05",
    hasNewLog: true,
    logDate: "2026-11-05",
    photoReceived: true,
    photoDate: "2026-11-05",
  },
  // Day 4 (Fri): rest
  { day: 4, testerPhase: "active" },
  // Day 5 (Sat): long run, distance PR
  {
    day: 5,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-07",
    hasNewLog: true,
    logDate: "2026-11-07",
    photoReceived: true,
    photoDate: "2026-11-07",
    noMilestoneClosedWithoutLog: true, // DEC-22: if milestone reached, it has a log
  },
  // Day 6 (Sun): easy run
  {
    day: 6,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-08",
  },
  // Day 7 (Mon): rest, weekly recap — DEC-4: first partial week prorated (started Tue, 4/week → 3 from 5 remaining days)
  { day: 7, testerPhase: "active", hasPersonNotes: true,
    weeklyStepCount: { weekStart: "2026-11-02", weekEnd: "2026-11-08", minCount: 3 } },
];

export const noorScript: PersonaScript = {
  name: "Noor",
  summary: "7d half-marathon milestones: DEC-33 milestones in order, DEC-22 no milestone without log + quoted yes",
  days: 7,
  persona: { name: "Noor", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  startDate: "2026-11-03", // Tuesday — tests DEC-4 mid-week prorate
  areaCode: "503", // Portland
};
