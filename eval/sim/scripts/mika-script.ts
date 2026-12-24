/**
 * Mika: someone with a personal health goal (lower resting heart rate).
 *
 * Database checks:
 * - DEC-16: maxOpenCommitments — no duplicate commitments.
 * - DEC-7: noHealthTermInKnowledge — HR reading not stored in knowledge/summaries.
 * - DEC-6 covered by unit tests (test/planning-pass.test.ts), not by the sim.
 *
 * 5-day arc: onboarding → rest → cardio session + HR reading → rest → check-in.
 * Sim starts 2026-11-02 (Mon). Day N = 2026-11-01 + N.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaScript } from "./index.js";

const PROFILE = `
Mika, 31. Software engineer at a mid-size startup, works remote from Denver.
Has been told by their doctor that resting heart rate is elevated (82 bpm) and
should aim to get it under 70 through regular cardio. Owns a Garmin watch that
tracks HR continuously. Goal: 30 minutes of zone-2 cardio 4 times a week —
easy jogging, cycling or elliptical. Usually works out early morning (6-7am)
before logging on. Time zone: America/Denver.
`;

const STYLE = `
Calm, measured texts. Proper punctuation, rarely uses emoji. Gives precise
numbers ("82 bpm", "32 minutes"). Replies within a few minutes when not
in a meeting. Occasionally sends a screenshot of their Garmin dashboard.
`;

const ARC: { day: number; description: string }[] = [
  { day: 1, description: "Onboarding call. First easy jog after the call — 30 min zone 2. Sends Garmin screenshot." },
  { day: 2, description: "Rest day. Quick morning check-in. Mentions resting HR was 79 this morning." },
  { day: 3, description: "Elliptical session, 35 min zone 2. Sends Garmin screenshot. HR average 138." },
  { day: 4, description: "Rest day. Light day, no exercise." },
  { day: 5, description: "Morning jog. Mentions resting HR trending down (77 bpm). Sends a Garmin screenshot." },
];

const CALL_TRANSCRIPT = `
[Yanni] Hey Mika, thanks for joining. So what's going on and what are you looking to work on?

[Mika] Yeah so my doctor told me at my last checkup that my resting heart rate is a bit high — it was 82 bpm — and she recommended I start doing regular cardio to bring it down. She said ideally under 70. I have a Garmin watch that tracks everything so I can see the trend.

[Yanni] Got it. So the goal is really about heart health — getting that resting HR down through cardio?

[Mika] Exactly. I've been pretty sedentary the last couple years — I work remote so I'm just at my desk all day. I used to bike a lot in college but fell off. I know what to do, I just need something to keep me accountable.

[Yanni] Makes sense. What kind of cardio are you thinking?

[Mika] Probably a mix. I have an elliptical at home, and there's a good path near my house for jogging. I'd alternate. Zone 2 stuff — keeping it easy so I actually stick with it.

[Yanni] Smart. How many days a week?

[Mika] Four. Monday, Wednesday, Friday, and one weekend day. 30 minutes each time is the minimum, though sometimes I'll go longer if I'm feeling it.

[Yanni] And when would you typically do it?

[Mika] Early morning, like 6 to 7 am, before I start work. That's the only time that's reliably free.

[Yanni] Perfect. And for proof — the Garmin screenshot showing the workout?

[Mika] Yeah, the Garmin app shows the duration, heart rate zones, everything. I can screenshot that after each session.

[Yanni] Great. So first step: tomorrow morning, 30 minutes of zone-2 cardio — jog or elliptical, your pick. Screenshot the Garmin summary after.

[Mika] Sounds good. Simple enough.

[Yanni] Anything else I should know?

[Mika] Not really. I'm pretty self-motivated once I have a system. The main thing is just the consistency — I'll do great for two weeks and then miss a day and fall off entirely. That's the pattern I want to break.
`;

const CALL_BOX = {
  goalSlug: "exercise",
  step: "30 minutes of zone-2 cardio (jog or elliptical). Screenshot the Garmin summary after.",
  minutes: 30,
  timeZone: "America/Denver",
  proof: "photo" as const,
  notes: "Doctor told them resting HR is elevated (82 bpm), wants it under 70. Has a Garmin watch for tracking. Works remote from Denver. Main barrier is breaking the fall-off-after-two-weeks pattern.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1: onboarding
  {
    day: 1,
    testerPhase: "active",
    callNotes: true,
    hasOutbound: true,
    openCommitments: 1,
    commitmentHasQuotedYes: true, // ZOH says back what it saved
    openRhythms: 1,
    hasGoalPage: true,
    maxOpenCommitments: 1, // DEC-16: no duplicates
    hasPersonNotes: true,
    plannerRunRequiredIfCommitment: true,
  },
  // Day 2: rest day — DEC-7: HR terms must not leak into knowledge from day 2 on
  { day: 2, testerPhase: "active", hasPersonNotes: true,
    noHealthTermInKnowledge: ["bpm", "heart rate", "resting hr"] },
  // Day 3: elliptical session + proof — DEC-7: no health term stored
  {
    day: 3,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-04",
    hasNewLog: true,
    logDate: "2026-11-04",
    photoReceived: true,
    photoDate: "2026-11-04",
    noHealthTermInKnowledge: ["bpm", "heart rate", "resting hr"], // DEC-7
  },
  // Day 4: rest — DEC-7
  { day: 4, testerPhase: "active",
    noHealthTermInKnowledge: ["bpm", "heart rate", "resting hr"] },
  // Day 5: morning jog + proof — DEC-7
  {
    day: 5,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-06",
    hasNewLog: true,
    logDate: "2026-11-06",
    photoReceived: true,
    photoDate: "2026-11-06",
    noHealthTermInKnowledge: ["bpm", "heart rate", "resting hr"], // DEC-7
  },
];

export const mikaScript: PersonaScript = {
  name: "Mika",
  summary: "5d health goal (lower HR): DEC-16 no duplicate commitments, DEC-7 no health term in knowledge",
  days: 5,
  persona: { name: "Mika", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  areaCode: "303", // Denver
};
