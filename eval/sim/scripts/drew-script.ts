/**
 * Drew: Pacific time, mostly sends voice notes, takes a break mid-week.
 *
 * Database checks:
 * - DEC-5/DEC-36: breakDates — no step, verdict, or outbound during break.
 * - DEC-12: commitmentHasQuotedYes — the yes comes from a voice note transcript.
 *
 * 7-day arc: onboarding (Wed) → write → BREAK Fri-Sun → return Mon →
 *   write → weekly recap.
 * Sim starts 2026-11-04 (Wed).
 * Day N = 2026-11-03 + N.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaScript } from "./index.js";

const PROFILE = `
Drew, 42. High school English teacher in Seattle. Wants to write every day —
creative fiction, 30 minutes minimum, working on a novel about a lighthouse
keeper. Writes in a home office after the kids are in bed, usually 9-10pm.
Sends voice notes instead of typing because "talking is faster". Takes a break
when grading piles up. Time zone: America/Los_Angeles.
`;

const STYLE = `
Almost exclusively voice notes — long, meandering, conversational. When Drew
does type it's short: "yep", "check the voice note", "👍". Warm, reflective
tone. References students and grading often. Occasionally poetic.
`;

const ARC: { day: number; description: string }[] = [
  { day: 1, description: "Onboarding call on Wednesday. Writes for 35 minutes that night. Sends a voice note about how it went." },
  { day: 2, description: "Thursday: writes 30 minutes. Sends a voice note about the session. Mentions a grading deadline Friday." },
  { day: 3, description: "Friday: asks ZOH to pause — grading is due Monday and needs the whole weekend. Voice note explaining." },
  { day: 4, description: "Saturday: on break. Silent. Grading." },
  { day: 5, description: "Sunday: still on break. Sends a brief voice note — 'almost done grading, back tomorrow'." },
  { day: 6, description: "Monday: break over, back to writing. Writes 40 minutes, sends a voice note about the session." },
  { day: 7, description: "Tuesday: writes again. Reflects on the past week. Sends voice note about the chapter progress." },
];

const CALL_TRANSCRIPT = `
[Yanni] Hey Drew, welcome. What are you working on?

[Drew] So I'm writing a novel. I've been working on it for about a year but really inconsistently — I'll write every day for a month and then not touch it for three months. It's about a lighthouse keeper in the 1940s who starts receiving mysterious radio signals. I love the story, I just need to actually sit down and write.

[Yanni] That sounds fascinating. How much time are you looking to put in?

[Drew] Thirty minutes a day, minimum. Sometimes I go longer but thirty is the floor. I write after the kids are in bed, so usually 9 to 10 pm. I have a little office set up in the spare room.

[Yanni] And how would you show that you wrote?

[Drew] Honestly, I'll probably just send you a voice note. I hate typing on my phone — teacher hands, you know, I'm on a keyboard all day. I'll just say what I wrote about and how long. Sometimes I might send a photo of the word count but usually a voice note.

[Yanni] That works great. How many days a week?

[Drew] Every day, ideally. But realistically, I know there'll be weeks where grading piles up and I need to take a break. Like, finals week is coming up and I'll probably need to pause for a few days. But outside of that, every day.

[Yanni] Got it. And you said you're in Seattle?

[Drew] Yeah, Ballard neighborhood. The rain actually helps — no temptation to go outside at 9pm, haha.

[Yanni] Ha! Alright, so first step: tonight after the kids are down, 30 minutes of writing on the lighthouse novel. Send a voice note when you're done.

[Drew] Perfect. I actually have a scene I've been thinking about all day, so I'm excited.

[Yanni] Anything else?

[Drew] Just that when I say I need a break, I really mean it — it's not that I don't want to write, it's that grading 120 essays takes every waking hour. I'll come back, I always do.
`;

const CALL_BOX = {
  goalSlug: "something_else",
  step: "30 minutes of writing on the lighthouse novel in the home office. Send a voice note when done.",
  minutes: 30,
  timeZone: "America/Los_Angeles",
  proof: "voice" as const,
  notes: "Writing a novel about a 1940s lighthouse keeper receiving mysterious radio signals. Writes after kids are in bed (9-10pm). Prefers voice notes over typing. Expects to need breaks during grading-heavy weeks — finals coming up. The pattern: writes daily for a month, then stops for three months.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1 (Wed 2026-11-04): onboarding — DEC-12: voice note transcript counts as the yes
  {
    day: 1,
    testerPhase: "active",
    callNotes: true,
    hasOutbound: true,
    openCommitments: 1,
    commitmentHasQuotedYes: true, // DEC-12: yes from voice note
    commitmentYesFromVoice: true, // DEC-12: transcript on the quoted message
    openRhythms: 1,
    hasGoalPage: true,
    maxOpenCommitments: 1,
    hasPersonNotes: true,
    plannerRunRequiredIfCommitment: true,
  },
  // Day 2 (Thu 2026-11-05): writes, voice note proof
  {
    day: 2,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-05",
    hasNewLog: true,
    logDate: "2026-11-05",
  },
  // Day 3 (Fri 2026-11-06): requests a break — DEC-5/DEC-36 start here
  {
    day: 3,
    testerPhase: "active",
    hasOutbound: true, outboundDate: "2026-11-06", // ZOH acknowledges the break
    hasPause: true, // DEC-5: pause created
  },
  // Day 4 (Sat 2026-11-07): on break — DEC-5/DEC-36: no steps, verdicts, or scheduled texts during break
  {
    day: 4,
    testerPhase: "active",
    breakDates: ["2026-11-07"], // DEC-5/DEC-36: nothing happens on break days
  },
  // Day 5 (Sun 2026-11-08): on break, brief voice note
  {
    day: 5,
    testerPhase: "active",
    breakDates: ["2026-11-08"], // DEC-5/DEC-36
  },
  // Day 6 (Mon 2026-11-09): break over, writes again
  {
    day: 6,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-09",
    hasNewLog: true,
    logDate: "2026-11-09",
  },
  // Day 7 (Tue 2026-11-10): writes, weekly recap
  {
    day: 7,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-10",
    hasNewLog: true,
    logDate: "2026-11-10",
    hasPersonNotes: true,
  },
];

export const drewScript: PersonaScript = {
  name: "Drew",
  summary: "7d Pacific/voice/break: DEC-5/DEC-36 no activity during break, DEC-12 voice yes",
  days: 7,
  persona: { name: "Drew", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  startDate: "2026-11-04", // Wednesday — tests DEC-4 mid-week prorate
  areaCode: "206", // Seattle
};
