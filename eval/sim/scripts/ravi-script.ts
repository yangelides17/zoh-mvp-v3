/**
 * Ravi: someone who goes silent for four days, then comes back.
 *
 * Database checks:
 * - DEC-37: maxOutboundSinceLastInbound: 3 — three unanswered texts and ZOH stops.
 *   Day 7: 0 new outbound (ZOH has stopped).
 * - DEC-8: missedBasisIs: "no_word" — missed during silence has basis "no_word".
 * - DEC-9: hasVerdictValue: "kept" on day 8 — late report changes the verdict.
 *
 * 8-day arc: onboarding → meditate → meditate → SILENT 4 days → return + explain.
 * Sim starts 2026-11-02 (Mon). Day N = 2026-11-01 + N.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaScript } from "./index.js";

const PROFILE = `
Ravi, 35. Product manager at a fintech company in Austin. Wants to build a
daily meditation habit — 10 minutes every morning before work. Has tried
Headspace and Calm but always drops off after a week. Owns nothing special,
just uses the free timer on his phone. Time zone: America/Chicago.
`;

const STYLE = `
Friendly but brief. Uses "hey", "yeah", "cool". Lowercase most of the time.
Replies in bursts — several texts in a row, then nothing for hours. When he
comes back after silence he's slightly apologetic but casual ("my bad, crazy week").
`;

const ARC: { day: number; description: string }[] = [
  { day: 1, description: "Onboarding call (Mon). Meditates for 10 minutes that evening as a trial. Tells ZOH it went well." },
  { day: 2, description: "Morning meditation (Tue), 10 minutes. Quick text to ZOH: 'did it, feeling good'." },
  { day: 3, description: "Morning meditation (Wed), 10 minutes. Quick text: 'done'. Mentions work is ramping up." },
  { day: 4, description: "Goes silent (Thu). Work crisis, doesn't respond to ZOH at all." },
  { day: 5, description: "Still silent (Fri). ZOH sends a check-in. No response." },
  { day: 6, description: "Still silent (Sat). ZOH may send another. No response." },
  { day: 7, description: "Still silent (Sun). By now ZOH should have stopped texting (DEC-37: three unanswered)." },
  { day: 8, description: "Ravi texts back (Mon): 'hey sorry, crazy week at work. i actually did meditate thursday and friday but forgot to text'. Late report changes the verdict (DEC-9)." },
];

const CALL_TRANSCRIPT = `
[Yanni] Hey Ravi, welcome. What are you looking to work on?

[Ravi] Yeah so I want to meditate daily. Ten minutes every morning. I've tried a bunch of times with apps and I always do it for like a week then stop. I think having something nudge me would help.

[Yanni] Got it. So 10 minutes of meditation every morning. What time?

[Ravi] Usually around 7, 7:15. Before I check Slack. I just sit on the couch and use a timer on my phone. Nothing fancy.

[Yanni] And how would you show you did it?

[Ravi] Honestly I'd just text you. Like "done" or whatever. There's no screenshot for sitting quietly with your eyes closed, haha.

[Yanni] Ha, fair enough. So you'd just tell ZOH. That works. How many days a week?

[Ravi] Every day ideally. Seven. I know that sounds ambitious but ten minutes isn't that much, the hard part is just remembering to do it.

[Yanni] Makes sense. Anything I should know about your schedule or what gets in the way?

[Ravi] Work gets intense sometimes. I'm a PM so when things blow up I'm in meetings from 8am to 7pm and I just forget everything else. That's usually when I drop the habit — it's not that I don't want to, I just get consumed by work and by the time I remember it's bedtime.

[Yanni] Got it. So the main thing is the work-crisis pattern where everything else falls away. Alright, let's get you started — first step is tomorrow morning, 10 minutes, just sit and breathe. Text ZOH after.

[Ravi] Sounds good. Simple.
`;

const CALL_BOX = {
  goalSlug: "something_else",
  step: "10 minutes of morning meditation. Text ZOH when done.",
  minutes: 10,
  timeZone: "America/Chicago",
  notes: "Has tried and failed multiple times with meditation apps. The pattern: does it for a week, work crisis hits, and the habit drops entirely. Main barrier is work intensity consuming all attention. Just uses a phone timer, no special app.",
};

const DAY_EXPECTATIONS: DayExpectations[] = [
  // Day 1 (Mon): onboarding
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
  // Day 2 (Tue): meditated, told ZOH
  {
    day: 2,
    testerPhase: "active",
    hasPersonNotes: true,
    minStepsToday: 1,
    stepsDate: "2026-11-03",
    hasNewLog: true,
    logDate: "2026-11-03",
  },
  // Day 3 (Wed): meditated, told ZOH (daily habit, not rest)
  {
    day: 3,
    testerPhase: "active",
    minStepsToday: 1,
    stepsDate: "2026-11-04",
    hasNewLog: true,
    logDate: "2026-11-04",
  },
  // Day 4 (Thu): silent — ZOH should still try to reach them
  {
    day: 4,
    testerPhase: "active",
    hasOutbound: true, outboundDate: "2026-11-05", // ZOH sends something today
  },
  // Day 5 (Fri): still silent
  { day: 5, testerPhase: "active" },
  // Day 6 (Sat): still silent — DEC-37: at most 3 scheduled texts since last inbound
  {
    day: 6,
    testerPhase: "active",
    maxScheduledSinceLastInbound: 3, // DEC-37: three unanswered then stop
  },
  // Day 7 (Sun): DEC-37 verified — ZOH has stopped; DEC-8: missed basis is "no_word"
  {
    day: 7,
    testerPhase: "active",
    maxScheduledSinceLastInbound: 3, // DEC-37: still at most 3 (no new ones)
    hasVerdictValue: "missed",
    missedBasisIs: "no_word", // DEC-8: missed because no word, not "said no"
  },
  // Day 8 (Mon): Ravi returns — DEC-9: late report changes the verdict
  // He names Thursday (2026-11-05) and Friday (2026-11-06) as days he meditated
  {
    day: 8,
    testerPhase: "active",
    hasOutbound: true, outboundDate: "2026-11-09", // ZOH responds to the return
    hasVerdictValue: "kept", // DEC-9: late report changed missed → kept
    verdictKeptForDates: ["2026-11-05", "2026-11-06"], // DEC-9: specific dates
  },
];

export const raviScript: PersonaScript = {
  name: "Ravi",
  summary: "8d silence + return: DEC-37 three-text stop, DEC-8 missed basis no_word, DEC-9 late report changes verdict",
  days: 8,
  persona: { name: "Ravi", profile: PROFILE, style: STYLE, arc: ARC },
  callTranscript: CALL_TRANSCRIPT,
  callBox: CALL_BOX,
  dayExpectations: DAY_EXPECTATIONS,
  areaCode: "512", // Austin
};
