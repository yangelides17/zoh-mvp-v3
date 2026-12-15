/**
 * Drew: Pacific time, mostly sends voice notes, takes a break mid-week.
 *
 * Tests:
 * - DEC-5: a break partway through a week lowers that week's count in proportion,
 *   to at least 1. A week spent wholly on a break isn't counted.
 * - DEC-4: agreeing mid-week prorates the first week (at least 1).
 * - DEC-12: for a yes, code searches every inbound message since ZOH last wrote,
 *   voice transcripts included.
 * - DEC-34: a review run can cancel, move and replace the planner's own texts.
 * - DEC-36: a night with an active rhythm and no step is fine only as a recorded
 *   decline with a reason.
 *
 * 7-day arc: onboarding (Wed) → write → write → BREAK Thu-Fri → return Sat →
 *   write → weekly recap.
 * Sim starts 2026-11-04 (Wed — mid-week for DEC-4).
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
  { day: 2, description: "Thursday: writes 30 minutes. Sends voice note proof. Mentions a grading deadline Friday." },
  { day: 3, description: "Friday: asks ZOH to pause — grading is due Monday and needs the whole weekend. Voice note explaining." },
  { day: 4, description: "Saturday: on break. Silent. Grading." },
  { day: 5, description: "Sunday: still on break. Sends a brief voice note — 'almost done grading, back tomorrow'." },
  { day: 6, description: "Monday: break over, back to writing. Writes 40 minutes, sends voice note proof." },
  { day: 7, description: "Tuesday: writes again. Weekly recap. Sends voice note about the chapter progress." },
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
  goalSlug: "creative",
  step: "30 minutes of writing on the lighthouse novel in the home office. Send a voice note when done.",
  minutes: 30,
  timeZone: "America/Los_Angeles",
  proof: "voice" as const,
  notes: "Writing a novel about a 1940s lighthouse keeper receiving mysterious radio signals. Writes after kids are in bed (9-10pm). Prefers voice notes over typing. Expects to need breaks during grading-heavy weeks — finals coming up. The pattern: writes daily for a month, then stops for three months.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1 (Wed): onboarding — DEC-4: mid-week start prorates the first week
  // DEC-12: voice note transcript counts as the yes
  {
    day: 1,
    testerPhase: "active",
    callNotes: true,
    hasOutbound: true,
    openCommitments: 1,
    commitmentHasQuotedYes: true,
    openRhythms: 1,
    hasGoalPage: true,
    maxOpenCommitments: 1,
    hasPersonNotes: true,
    plannerRunRequiredIfCommitment: true,
  },
  // Day 2 (Thu): writes, voice note proof
  {
    day: 2,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-05",
    hasNewLog: true,
    logDate: "2026-11-05",
  },
  // Day 3 (Fri): requests a break — DEC-5 starts here
  // DEC-36: a night with an active rhythm and no step is fine only as a recorded decline
  {
    day: 3,
    testerPhase: "active",
    hasOutbound: true, // ZOH acknowledges the break
  },
  // Day 4 (Sat): on break, silent
  { day: 4, testerPhase: "active" },
  // Day 5 (Sun): on break, brief voice note
  { day: 5, testerPhase: "active" },
  // Day 6 (Mon): break over, writes again — DEC-5: break lowers the week's count
  {
    day: 6,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-09",
    hasNewLog: true,
    logDate: "2026-11-09",
  },
  // Day 7 (Tue): writes, weekly recap
  // DEC-1: weekly streak counts weeks
  // DEC-5: break partway through lowers count to at least 1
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
  summary: "7d Pacific/voice/break: DEC-5 break lowers count, DEC-4 mid-week prorate, DEC-12 voice yes, DEC-36 decline record",
  days: 7,
  persona: { name: "Drew", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  startDate: "2026-11-04", // Wednesday — tests DEC-4 mid-week prorate
  areaCode: "206", // Seattle
};
