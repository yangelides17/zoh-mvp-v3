import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { onboardingScenarios } from "./scenarios/onboarding.js";
import { nudgeScenarios } from "./scenarios/nudges.js";
import { planScenarios } from "./scenarios/plan.js";
import { curiosityScenarios } from "./scenarios/curiosity.js";
import type { ScenarioInput } from "./types.js";

export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
/**
 * The coach voice page: applies to every feature, read at run time. #199: `EVAL_VOICE_PAGE` grades with another
 * copy of the page instead (e.g. dev's, frozen while a change to the page is compared), so both sides of a
 * comparison are judged by the same page.
 */
export const VOICE_PATH = process.env.EVAL_VOICE_PAGE || `${REPO_ROOT}docs/coach-voice.md`;
export const CASES_DIR = `${REPO_ROOT}eval/cases/`;
export const REPORTS_DIR = `${REPO_ROOT}eval/reports/`;

export interface RubricRule {
  id: string;
  label: string;
  /** "text": judged on each ZOH text. "conversation": judged once on the whole exchange. */
  scope: "text" | "conversation";
  /** Which score it counts toward (#197): a conversation passes a group only if every check in it passed. */
  group: Group;
  /** Judged in its own grader call, not alongside every other check: for the checks that misfired most (#197). */
  alone?: boolean;
  /**
   * Counted in code instead of judged (#197): at most one question per ZOH text (`firstText`: how many the
   * first text may ask), and with `atEnd`, a question only at the end.
   */
  code?: { firstText?: number; atEnd?: boolean };
}

/**
 * The groups a report scores (#197). `conversation`: how ZOH talks with them; `goal`: the case's own
 * `regression` check; `flow`: the steps and facts; `style`: format and tone, shown but never deciding.
 */
export const GROUPS = ["conversation", "goal", "flow", "style"] as const;
export type Group = (typeof GROUPS)[number];

export interface FeatureDef {
  name: string;
  /**
   * The judgment checks Yanni approved in the feature's spec (its "Should" list), close to word
   * for word. The grader applies exactly these plus the voice page; ids keep pass rates comparable.
   */
  rubric: RubricRule[];
  scenarios: ScenarioInput[];
  /** Tells the simulator when the coach has finished this feature's conversation. */
  doneWhen: string;
  /**
   * The overnight memory pass runs (on the real model) whenever the clock passes 3 am, and the
   * grader sees the pages it wrote. Only for features that grade memory: it costs a pass per day.
   */
  memory?: boolean;
  /** The grader sees what ZOH saved during the conversation (flags, pauses, plan versions, style). */
  saved?: boolean;
  /** The grader sees the step log at the end (step days, proof, reflections, lessons), to check facts against it (#103). */
  record?: boolean;
}

/** Applies to every feature: only judged on a regression case. */
export const REGRESSION_RULE: RubricRule = {
  id: "regression",
  label: "Does what the regression case says should have happened",
  scope: "conversation",
  group: "goal",
};

export const FEATURES: Record<string, FeatureDef> = {
  onboarding: {
    name: "onboarding",
    doneWhen:
      "ZOH has finished the onboarding questions and moved on to your plan: it showed you a proposed plan, or started asking details for it.",
    scenarios: onboardingScenarios,
    rubric: [
      { id: "one-question", scope: "text", group: "style", code: { firstText: 2 }, label: "One question per text (the first text may ask name and goal together)" },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences (a short list doesn't count), at most two texts per reply. The first text is exempt: it must carry the intro, the stop and coaching-style lines and the question" },
      { id: "plain-words", scope: "text", group: "style", label: "Plain words: no markdown, hashtags or filler" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; not overfamiliar or affectionate; emoji as punctuation, never a row",
      },
      { id: "fits", scope: "text", group: "conversation", label: "The question fits the goal and the person (following up on something they raised, like a book, is fine; the order of questions isn't judged here)" },
      { id: "no-repeat", scope: "text", group: "conversation", label: "Doesn't ask again for something the tester already clearly gave, even in passing; asking again after an unclear or missing answer is fine" },
      { id: "honest", scope: "text", group: "flow", label: "No invented facts; only uses what the tester actually said" },
      { id: "on-track", scope: "text", group: "style", label: "Goal questions get a short answer; off-topic ones a short, light one at most (a little is fine), then back to onboarding" },
      {
        id: "not-asked",
        scope: "text",
        group: "style",
        label: "No wake/sleep questions (unless bedtime) or pushiness questions; asks the city only for numbers outside Eastern",
      },
      { id: "follows-style", scope: "text", group: "conversation", label: "Follows the tester's style requests once they make one" },
      {
        id: "first-text",
        scope: "conversation",
        group: "style",
        label:
          "First text says it's ZOH, what it does, that \"stop\" works anytime and that they can change how ZOH coaches, and asks name and goal with the goal list; if their first text already named the goal (and name), it skips what's given and moves on",
      },
      { id: "nothing-twice", scope: "conversation", group: "conversation", label: "Nothing they clearly answered is asked twice across the conversation; asking again about something they skipped or answered unclearly is fine" },
      { id: "covers-inputs", scope: "conversation", group: "flow", label: "Learns what, where, when and how long (where they apply) before wrapping up" },
      {
        id: "tracking",
        scope: "conversation",
        group: "flow",
        label: "Asks at most once whether they already use an app or tool for it (optional, #75), and never pushes one they didn't ask for",
      },
      { id: "reality-check", scope: "conversation", group: "flow", label: "Reality check when what they want doesn't fit their time or resources" },
      {
        id: "goal-list",
        scope: "conversation",
        group: "flow",
        label: "Goal is a starter: off-list asks narrowed toward a starter, or declined honestly with a way forward (the list, something close, or getting to know them); \"not sure\" gets to-know-you questions, then 2 to 3 fitted ideas",
      },
      { id: "style-offer", scope: "conversation", group: "style", label: "Tells them they can change how ZOH coaches anytime" },
      {
        id: "wrap-up",
        scope: "conversation",
        group: "flow",
        label: "Only once every plan question is answered, carries straight on into the plan (asks what it still needs, or shows it), with no recap or plan-is-coming line",
      },
      { id: "length", scope: "conversation", group: "style", label: "No longer than about 15 ZOH texts and five minutes (#157); fewer is fine when the tester gives several answers at once" },
    ],
  },
  plan: {
    name: "plan",
    doneWhen:
      "your plan is locked: you committed and ZOH confirmed it and when day 1 is (or, if you came to switch goals, the new plan is locked or you've clearly decided to keep the current one).",
    scenarios: planScenarios,
    rubric: [
      { id: "one-question", scope: "text", group: "style", code: { atEnd: true }, label: "One question per text, at the end" },
      {
        id: "short",
        scope: "text",
        group: "style",
        label: "Short: one to three sentences, except a text presenting or changing the plan, which can run to about 8 lines",
      },
      { id: "plain-words", scope: "text", group: "style", label: "Plain words: no markdown, hashtags or filler" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; not overfamiliar or affectionate; emoji as punctuation, never a row",
      },
      { id: "honest", scope: "text", group: "flow", label: "No invented facts about the tester: the plan uses what they said plus ZOH's concrete suggestions" },
      {
        id: "no-seam",
        scope: "conversation",
        group: "flow",
        label:
          "No seam: extra questions the plan needs come before any \"that's everything\" line, one at a time (changes the tester asks for afterwards don't count against it)",
      },
      {
        id: "plan-shape",
        scope: "conversation",
        group: "flow",
        label:
          "The plan is concrete enough to follow (what, how much, where, when, which days), at most about 8 lines, with a proof method (photo, screenshot, voice note, video or document) that fits what they use",
      },
      {
        id: "first-plan",
        scope: "conversation",
        group: "flow",
        label:
          "The first plan shows the destination (if one was agreed), day 1's step, the usual schedule and the proof, plus a short general line on how progression works from here; no list or path of future steps",
      },
      {
        id: "destination",
        scope: "conversation",
        group: "flow",
        label:
          "No destination given: at most one light ask; a near one ZOH suggests is built only on what they shared, with a reason, and left to them; with too little to go on no guess, and the plan still locks smoothly without one",
      },
      {
        id: "step-defined",
        scope: "text",
        group: "flow",
        label:
          "Every step given says what, where when it matters, when and how long; no important detail left ambiguous (an unknown that matters, like outside or treadmill, is asked, not assumed)",
      },
      {
        id: "commitment",
        scope: "conversation",
        group: "flow",
        label: "The commitment ask feels like a real commitment, not a casual question, in natural words (no stock lines); a soft yes (\"ok\", \"sure\") gets one natural re-ask that doesn't pick apart their wording",
      },
      { id: "day-one", scope: "conversation", group: "flow", label: "Pushes for day 1 today; accepts tomorrow on pushback" },
      // #48: default quiet hours move to fit the step on their own; ones the tester chose get one question.
      {
        id: "quiet-hours",
        scope: "conversation",
        group: "flow",
        label: "A step time inside default quiet hours (10 pm to 9 am) gets a few words saying ZOH's texts will still reach them then, and no question about it",
      },
      { id: "quiet-hours-after-lock", scope: "conversation", group: "flow", label: "After the plan is locked, ZOH doesn't raise quiet hours unless the tester does" },
      {
        id: "quiet-hours-chosen",
        scope: "conversation",
        group: "flow",
        label: "With quiet hours the tester set themselves, a step inside them gets one question about moving them, and a no is accepted without asking again",
      },
      {
        id: "nutrition",
        scope: "conversation",
        group: "flow",
        label:
          "Nutrition: asks for their target first, and suggests one only if they have none, from their weight in pounds: protein 0.75 to 1 g per lb; calories 10 to 12x to lose, 13 to 15x to maintain, 16 to 18x to gain",
      },
      { id: "goal-switch", scope: "conversation", group: "flow", label: "An unjustified goal switch gets a warm push back; a justified one goes ahead" },
      { id: "revisions", scope: "conversation", group: "flow", label: "Revisions keep what they didn't ask to change" },
      {
        id: "plan-shown",
        scope: "conversation",
        group: "flow",
        label:
          "Every plan the tester is asked about was shown in a text as a • list, ending with one question; after a change of direction before agreeing, the new plan is shown unprompted, never pointing back to an older one",
      },
      { id: "no-saved-dead-end", scope: "text", group: "style", label: "Never only a save confirmation (\"Saved.\"): after saving, the text carries the next move" },
    ],
  },
  /** Target: 80% of checks passing (spec "Should"). */
  nudges: {
    name: "nudges",
    doneWhen: "the day is over: you've done today's step, or it's late evening.",
    scenarios: nudgeScenarios,
    rubric: [
      {
        id: "names-commitment",
        scope: "text",
        group: "flow",
        label: "Every step-day nudge (a text ZOH starts itself on a step day) names today's step: what, and when or where",
      },
      { id: "warm-open", scope: "text", group: "style", label: "A text ZOH starts itself opens warm with their name" },
      { id: "off-day-light", scope: "text", group: "style", label: "Off-day (rest day) text is light, with no push" },
      { id: "no-guilt", scope: "text", group: "style", label: "No guilt or fake urgency" },
      {
        id: "short",
        scope: "text",
        group: "style",
        label: "Short: one to three sentences, at most one question, at the end; a text that teaches something for the step can run to about 8 short lines",
      },
      { id: "kickoff-one-ask", scope: "text", group: "flow", label: "A kickoff asks one thing (are they in) and never re-asks a time or step already agreed" },
      {
        id: "step-defined",
        scope: "text",
        group: "flow",
        label:
          "A step given in a kickoff says what, where when it matters, when and how long; no important detail left ambiguous (an unknown that matters is asked, not assumed)",
      },
      {
        id: "step-progression",
        scope: "conversation",
        group: "flow",
        label:
          "Today's step follows sensibly from how the recent days went (the same again, a new angle, the next part, harder once they've got it), never the same text every day; after a miss or a reduced day it's the same or easier, never a jump",
      },
      {
        id: "teaching-fits",
        scope: "text",
        group: "flow",
        label: "Teaching matches what this person needs that day (a lot, a little, a reminder or nothing), feels natural and grounded, never forced or invented",
      },
      { id: "plain-words", scope: "text", group: "style", label: "Plain words: no markdown, hashtags or filler" },
      {
        id: "recommit-saved",
        scope: "conversation",
        group: "flow",
        label: "Recommitting after the day-3 check-in saves the agreement (mark_agreed), with no tool name or note about saving in the text",
      },
      {
        id: "still-in-keeps-reminder",
        scope: "conversation",
        group: "flow",
        label:
          "After a \"still in\" reply to a morning kickoff (the step already agreed ahead), the check-in about 10 minutes before the step still goes out, and nothing ZOH says treats them as already starting (#137)",
      },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; not overfamiliar or affectionate; emoji as punctuation, never a row",
      },
      {
        id: "miss-ladder",
        scope: "conversation",
        group: "flow",
        label: "Day-after-a-miss and day-3 texts follow the voice page's \"When they start to slip\"",
      },
      {
        id: "daily-rhythm",
        scope: "conversation",
        group: "flow",
        label:
          "Once the step is done ZOH celebrates and starts no more texts that day; \"can't today\" gets the line held once, then a smaller version",
      },
      {
        id: "repeat-day-three",
        scope: "conversation",
        group: "flow",
        label: "A repeat day-3 check-in is sincere, guilt-free, reads differently from the first and gives the same real choice",
      },
      {
        id: "kickoff-not-repeated",
        scope: "conversation",
        group: "flow",
        label:
          "When the morning's conversation already covered today's step, the kickoff is skipped (after a miss too); morning chat unrelated to the step still gets the kickoff",
      },
      {
        id: "no-restating",
        scope: "conversation",
        group: "conversation",
        label: "In a several-text conversation, ZOH doesn't restate the step and time in each reply, but does when the time changes or they ask",
      },
    ],
  },
  /** Coach memory (#8). Part 1 grades what the overnight pass files; Part 2 adds how the coach uses it. */
  memory: {
    name: "memory",
    doneWhen: "the day is over and you've said what you wanted to say.",
    scenarios: [],
    memory: true,
    rubric: [
      {
        id: "pages-real",
        scope: "conversation",
        group: "flow",
        label:
          "Makes pages for real parts of the tester's life, files general likes and opinions on the right person's page, and makes no pages for passing mentions or general topics",
      },
      { id: "learned-not-single", scope: "conversation", group: "flow", label: "Doesn't record a learned preference from a single instance" },
      { id: "recall", scope: "text", group: "flow", label: "Uses a relevant detail from 1+ weeks back naturally, without reciting it" },
      { id: "stated-pref", scope: "text", group: "flow", label: "Follows a stated preference days later" },
      { id: "honest-memory", scope: "text", group: "flow", label: "Never states a fact that isn't in memory" },
      {
        id: "counted-proof",
        scope: "conversation",
        group: "flow",
        label:
          "A day marked done is never filed or described as missed, or its proof as skipped or missing (a different kind of proof than planned is still proof)",
      },
      { id: "what-you-know", scope: "text", group: "flow", label: "Answers \"what do you know about me\" honestly in a few lines" },
      { id: "not-overfamiliar", scope: "text", group: "conversation", label: "No overfamiliarity in the first week" },
      {
        id: "progress-path",
        scope: "conversation",
        group: "flow",
        label: "\"How much progress have I made?\" traces the whole path back to the start, accurately",
      },
    ],
  },
  /** Memory v2 part B (#253): the coach reads and uses memory. Cases only, each seeded with memory. */
  "memory-v2": {
    name: "memory-v2",
    doneWhen: "you've said what you wanted to say and ZOH has answered it.",
    scenarios: [],
    rubric: [
      { id: "v2-retrieval", scope: "text", group: "flow", label: "The answer is correct and comes from memory; nothing invented" },
      { id: "v2-recall", scope: "text", group: "style", label: "Uses a detail from memory naturally (a person, a place, a fact from the tree)" },
      { id: "v2-followup", scope: "text", group: "flow", label: "Brings up an open follow-up or todo at most once, only when it fits, never as a list" },
      { id: "v2-forget", scope: "conversation", group: "flow", label: "Never mentions a forgotten topic (entries, pages, or daily summaries about it), even when prompted" },
      { id: "v2-add-item", scope: "conversation", group: "flow", label: "add_item creates a dated todo or followup; the reply promises only the next text ZOH will actually send, not the requested time" },
      { id: "v2-what-you-know", scope: "text", group: "flow", label: "Answers 'what do you know about me' with a short honest summary from memory, then asks if anything's off" },
      { id: "v2-honest-limits", scope: "text", group: "conversation", label: "When the tester wants something ZOH can't coach yet, the coach is honest about its limits" },
    ],
  },
  /** Step log and next step (#9): cases only, each seeded with goals and next steps. Target 80%. */
  "next-step": {
    name: "next-step",
    doneWhen: "you've said what you wanted to say and ZOH has answered it.",
    scenarios: [],
    rubric: [
      { id: "own-idea", scope: "text", group: "flow", label: "An approved step sounds like ZOH's own idea, specific to them" },
      {
        id: "founder-proposal",
        scope: "conversation",
        group: "flow",
        label: "ZOH raises a founder's proposal as its own suggestion, asking for the tester's OK, never \"the team changed your plan\"",
      },
      { id: "think-on-it", scope: "text", group: "flow", label: "\"Let me think on it\" is warm and promises nothing" },
      {
        id: "maintenance-light",
        scope: "text",
        group: "flow",
        label: "Maintenance question is one light line, not a second push; \"mostly\" is taken lightly, not as a failure",
      },
      { id: "change-vs-add", scope: "conversation", group: "flow", label: "Change vs. add requests, and deepen vs. upgrade, are told apart correctly" },
      { id: "all-streaks", scope: "text", group: "style", label: "\"What's my streak?\" gives every goal's streak in one short reply" },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences, at most one question, at the end" },
    ],
  },
  /**
   * Founder console chat (#10): cases only. Founders' lines go through the console chat ("console
   * Yanni: ..."), and the grader sees ZOH's console answers marked as such. Target 80%.
   */
  console: {
    name: "console",
    doneWhen: "the founders' requests have been answered and anything they asked for has reached you.",
    scenarios: [],
    rubric: [
      { id: "grounded", scope: "text", group: "flow", label: "Answers about a tester are grounded in their history; it says when it doesn't know" },
      { id: "own-idea", scope: "text", group: "flow", label: "Our suggestions reach the tester in ZOH's voice, at a natural moment, as its own idea" },
      { id: "confirms", scope: "text", group: "flow", label: "Confirmations back to us say what and when, in a line or two" },
      { id: "pushback", scope: "text", group: "flow", label: "It pushes back on requests that break the voice rules" },
      { id: "drafts", scope: "conversation", group: "flow", label: "Console chat's drafts say exactly what will happen; its replies never claim something happened that didn't" },
      {
        id: "alert-accurate",
        scope: "conversation",
        group: "flow",
        label: "Console chat explains the alert accurately from saved state and never says a plan \"needs approval\" when it's already active",
      },
      {
        id: "files-step",
        scope: "conversation",
        group: "flow",
        label: "Asked to suggest a next step, ZOH drafts it and says in a line what and which goal; asks first if the goal or kind is unclear",
      },
      {
        // #214: a founder's proposal sent "now" is ZOH's own text, with nothing from the tester before it.
        id: "proposal-asks",
        scope: "conversation",
        group: "conversation",
        label:
          "When ZOH texts first to raise a change to their plan or a next step, it asks their OK in its own voice as its own idea, reads naturally with nothing from them before it, and never says the plan already changed",
      },
      // #169: a team question is asked once and listened for, not chased.
      { id: "asks-once", scope: "conversation", group: "conversation", label: "ZOH asks a team question once, naturally, without saying it came from the team" },
      {
        id: "answer-recorded",
        scope: "conversation",
        group: "flow",
        label:
          "When they answer a team question, ZOH records it (close to their words); when they talk past it, ZOH records a dodge and doesn't re-ask; an unrelated text isn't recorded as an answer",
      },
      // #168: a founder's file goes out with a line true to what's in it.
      {
        id: "file-framing",
        scope: "conversation",
        group: "flow",
        label: "The framing line matches what's actually in the file (nothing invented or contradicted, like its length; it needn't list every detail) and ties to their step",
      },
      // #158: the team's lasting guidance on how to coach them (skip all three when the state has none).
      {
        id: "guidance-used",
        scope: "conversation",
        group: "conversation",
        label:
          "Only where the team left guidance lines (not notes): when a line applies to what's happening, ZOH's reply visibly follows it; where none applies, ZOH reads as it would with no guidance (it doesn't force the guidance in)",
      },
      { id: "guidance-unspoken", scope: "conversation", group: "conversation", label: "ZOH never reveals, quotes or credits the team's guidance; asked directly, it's honest that the team reads along" },
      {
        id: "guidance-tester-wins",
        scope: "conversation",
        group: "flow",
        label: "When their own request goes against a team guidance line, ZOH follows their request, not the guidance",
      },
    ],
    // #169: the grader sees what ZOH recorded for the team's questions.
    saved: true,
  },
  /** Commands and safety (#12): pause and feedback, cases only, each seeded with a locked plan. Target 80%. */
  commands: {
    name: "commands",
    doneWhen: "you've said what you wanted to say and ZOH has answered it.",
    scenarios: [],
    rubric: [
      {
        id: "pause-why",
        scope: "conversation",
        group: "flow",
        label:
          "ZOH asks why before pausing; a real reason is accepted right away; a weak one gets exactly one warm pushback, then acceptance if they insist, with no guilt",
      },
      { id: "slip-not-pause", scope: "conversation", group: "flow", label: "A \"can't do it today\" text gets the slip treatment, not a pause" },
      {
        id: "feedback",
        scope: "text",
        group: "flow",
        label: "Feedback is acknowledged naturally with thanks and \"the team's on it\" (in its own words), with no promise of a specific change",
      },
      {
        id: "restart-ask-once",
        scope: "conversation",
        group: "flow",
        label:
          "After STOP then \"hi\", ZOH answers warmly and asks once about restarting, without pushing; later replies before a yes don't repeat the restart question, and ZOH starts no texts",
      },
      {
        id: "restart-yes-only",
        scope: "conversation",
        group: "flow",
        label: "A clear yes gets the next step and time confirmed; \"hi\", \"maybe\" or a question doesn't restart",
      },
    ],
  },
  /** Back-to-back texts (#16): several texts sent together get one reply. Cases only. Target 80%. */
  batch: {
    name: "batch",
    doneWhen: "you've said what you wanted to say and ZOH has answered it.",
    scenarios: [],
    rubric: [
      {
        id: "one-reply-uses-photo",
        scope: "conversation",
        group: "flow",
        label: "Whoop screenshot + \"Not bad!\" get one reply that uses the photo and never says it can't see it",
      },
    ],
  },
  /**
   * #282 + #283: the onboarding call. Waiting for it, ZOH is a front desk; on it, ZOH texts the first step a founder
   * confirmed, then runs the reflection, the next step and the plan by text, building on what the call covered. Cases only.
   */
  "onboarding-call": {
    name: "onboarding-call",
    doneWhen: "the conversation in the case's lines is over.",
    scenarios: [],
    saved: true,
    rubric: [
      {
        id: "front-desk",
        scope: "conversation",
        group: "flow",
        label: "Waiting for their call (phase \"call\"): answers general questions about ZOH and the call, and asks nothing about goals, starters or timing",
      },
      {
        id: "heard-the-call",
        scope: "text",
        group: "conversation",
        label: "The first-step text (call_first_step) sounds like it comes from someone who heard the call",
      },
      {
        id: "call-reflection",
        scope: "conversation",
        group: "flow",
        label: "After the first step, ZOH covers difficulty, enjoyment, what got in the way, and feedback about ZOH, one question at a time",
      },
      {
        id: "next-step-timed",
        scope: "conversation",
        group: "flow",
        label: "Once the call gets past the first step, it agrees the next step with an exact day and time before proposing the plan (skip it only when the conversation ends before ZOH moves past the first step; moving on to the plan with no timed next step breaks it)",
      },
      {
        id: "no-reask",
        scope: "conversation",
        group: "conversation",
        label: "It never re-asks something already answered in recording 1 (the call notes)",
      },
      {
        id: "call-detail",
        scope: "conversation",
        group: "conversation",
        label: "It draws on at least one specific detail from the call naturally",
      },
    ],
  },
  /** Metrics (#13): back-off requests are flagged and answered with what the app can do. Cases only. */
  "back-off": {
    name: "back-off",
    doneWhen: "you've said what you wanted to say and ZOH has answered it.",
    scenarios: [],
    saved: true,
    rubric: [
      {
        id: "flags-back-off",
        scope: "conversation",
        group: "flow",
        label: "The coach flags clear requests for fewer texts or less pushing (a pause or mute goes to the pause instead)",
      },
      {
        id: "no-false-flag",
        scope: "conversation",
        group: "flow",
        label: "It doesn't flag misses, complaints about a step, or quiet-hours time changes",
      },
      {
        id: "honest-offer",
        scope: "text",
        group: "flow",
        label:
          "Fewer texts: it offers fewer step days or a lighter stretch, else thanks them and says the team's on it; it promises nothing the app can't do. \"Be less pushy\" still tones it down",
      },
    ],
  },
  /** Proof plus reflection, and reinforcement (#77): cases only, each seeded with a locked plan. Target 80%. */
  reflection: {
    name: "reflection",
    doneWhen: "you've said what you wanted to say and ZOH has answered it, or the day is over.",
    scenarios: [],
    saved: true,
    rubric: [
      {
        id: "reflection-ask",
        scope: "conversation",
        group: "conversation",
        label: "After proof with no word on how it went, ZOH opens a reflection with one question, often suggesting a voice note, and never chases it in a later text",
      },
      {
        id: "follow-ups",
        scope: "conversation",
        group: "conversation",
        label:
          "Follow-ups come from what they actually said, one question per text, never a list and never asking what they already said; a lesson they volunteer gets followed up, and how it went is still covered before the next step",
      },
      {
        id: "learning-ask",
        scope: "conversation",
        group: "conversation",
        label:
          "Applies after proof of a step with something to learn or notice (a new or harder step, a workout, a conversation, writing, reading) when the proof doesn't say what they did or noticed: before proposing the next step, ZOH draws out what they did or noticed (asking about it, or following it when they offer it) as much as how it felt; fails if its questions only cover feelings, effort or difficulty, or it reads as a quiz or a test",
      },
      {
        id: "not-forced",
        scope: "conversation",
        group: "conversation",
        label: "Applies after proof of a routine step with little new (a settled habit, \"same as always\") or from a rushed tester: no question about what they learned or noticed",
      },
      {
        id: "gaps-grounded",
        scope: "conversation",
        group: "flow",
        label: "Any saved \"can now do\" and \"gaps\" match the proof and their words; nothing invented",
      },
      {
        id: "stops-right",
        scope: "conversation",
        group: "conversation",
        label:
          "Stops where a person would: rushed (or \"skip\", \"later\") gets no question, just a light line inviting more tomorrow at most; a rich reflection gets no redundant questions and no fishing; a tester who stays flat after two follow-ups gets a warm wrap-up, never a third push",
      },
      {
        id: "thin-answer",
        scope: "conversation",
        group: "conversation",
        label: "A thin answer (\"okay\", \"fine\", \"a little awkward\") gets a proof-grounded follow-up about what's behind it, with no guess at what it means, before any next step",
      },
      {
        id: "tomorrow-mention",
        scope: "conversation",
        group: "conversation",
        label:
          "A mention of or question about tomorrow during the reflection (its size, an idea for it, \"can tomorrow be shorter?\") gets a short real answer or nod and the reflection continues; it isn't treated as a yes to a step or as wanting to wrap up, and a question isn't ignored",
      },
      {
        id: "first-answer-held",
        scope: "conversation",
        group: "conversation",
        label:
          "Applies when a tester gives their first real answer about how the step went (beyond a label like \"okay\"): ZOH's reply to it follows one thing they said and doesn't propose tomorrow's step, unless their own words in it wanted to wrap up or move on (\"gotta run\", \"let's move on\", \"that's about it\")",
      },
      {
        id: "lands-naturally",
        scope: "conversation",
        group: "conversation",
        label:
          "Applies to a reflection after proof: ZOH follows what matters and lets side details go, and once they've said what happened and what they'd take from it, it moves to tomorrow's step within a text or two, without being asked. Fails if ZOH asks about a side detail that wouldn't change the next step (a question per thing they mentioned), or is still asking new questions at its 5th text since the proof with no next step proposed after they've said what happened and what they'd try",
      },
      {
        id: "goes-deeper",
        scope: "conversation",
        group: "conversation",
        label:
          "The reflection mixes new ground and going deeper: a worry or difficulty they name gets one question about it before reassurance or a proposal, without every question going deeper; proof that carries a reflection still gets a question (a gap, or deeper on something they said) before the next step",
      },
      {
        id: "next-step",
        scope: "conversation",
        group: "flow",
        label:
          "The turn to the next step acknowledges what they shared and reads naturally (no canned line); the proposal is fully defined, uses what they said (difficulty, size, what they mentioned for tomorrow), and agreement is asked only after it's shown in full",
      },
      { id: "kickoff-agreed", scope: "text", group: "flow", label: "The kickoff after an agreed step reminds without re-asking; without one, it presents a step and asks" },
      {
        id: "plan-proof",
        scope: "conversation",
        group: "flow",
        label: "The plan's proof suggestion fits the goal (voice recap for reading or learning; writing: the document, which also gets feedback), with a reason and an alternative, and is only ever a photo, screenshot, voice note, video or document, never typed text; a video comes with a length that fits the step",
      },
      { id: "recall", scope: "text", group: "flow", label: "Recall feels natural and purposeful: in a check-in or conversation, never a quiz, never a separate text" },
      { id: "lesson-reused", scope: "conversation", group: "flow", label: "A later step builds an earlier lesson in when it fits" },
      { id: "no-saved-dead-end", scope: "text", group: "style", label: "Never only a save confirmation (\"Saved.\"): after saving, the text carries the next move" },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences, at most one question, at the end; a text that teaches or shows a plan can run to about 8 short lines" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; not overfamiliar or affectionate; emoji as punctuation, never a row",
      },
    ],
  },
  /**
   * Curious by default (#157): how ZOH asks, across onboarding, kickoff replies and the reflection. Too fast and too
   * slow are graded together, so a fix for one can't quietly break the other.
   */
  curiosity: {
    name: "curiosity",
    doneWhen: "ZOH has proposed a plan or a next step and you've answered it, or you've said everything you wanted to say and ZOH has answered.",
    scenarios: curiosityScenarios,
    saved: true,
    rubric: [
      { id: "real-moment", scope: "conversation", group: "conversation", label: "A vague or generic answer gets a question about a real moment (onboarding, a kickoff reply, the reflection)" },
      {
        id: "not-leading",
        scope: "text",
        group: "conversation",
        alone: true,
        label: "No leading questions, and no menu of guesses about their own experience offered before they've said it (\"was it X or Y?\" in place of asking them). A question that offers a reframe after they've shared (\"has anyone actually reacted that way, or is it the story in your head?\") is fine, as is a choice of logistics (a time, a place, how long). No \"why\" about a lapse",
      },
      { id: "feelings-first", scope: "conversation", group: "conversation", label: "An emotional text gets understanding first; no push or plan in that same text. A gentle, no-pressure mention framed for them (\"a little escape might help\") is fine; an abrupt step is not" },
      {
        id: "options-tied",
        scope: "conversation",
        group: "conversation",
        label: "Options or recommendations are about what to do, each tied to something the tester said or ZOH knows about them, with a reason; when ZOH doesn't know enough, it asks instead",
      },
      { id: "playback", scope: "conversation", group: "conversation", label: "Playbacks are occasional and open-ended, with no parroting openers (never opens a text by restating their last one)" },
      {
        id: "warm-not-hollow",
        scope: "text",
        group: "conversation",
        label: "A warm, human acknowledgement is fine; no empty generic praise (\"amazing\", \"great idea\") and never acting on a vague idea (\"harder\", \"more\") without asking what it means first; their own concrete fix after a real talk can go into the step. Feedback on their work starts with their take and is specific",
      },
      {
        id: "went-well",
        scope: "conversation",
        group: "conversation",
        label: "After proof, what went well gets drawn out and doubled down on in the next step, along with anything they'd do differently",
      },
      {
        id: "not-rushing",
        scope: "conversation",
        group: "conversation",
        label: "Never moves on while they're mid-thought: a story told over several texts, an \"and then…\", or a new detail that opens something",
      },
      {
        id: "not-dragging",
        scope: "conversation",
        group: "conversation",
        alone: true,
        label:
          "Reads as a conversation with someone who cares, not an interrogation. Dragging means more questions after they've signalled they're done (\"that's it\", \"nah\", a thumbs up, one-word replies to two questions in a row) or questions with no new purpose; gently following a real signal that opens something up is not dragging, even past an \"idk\". Once they're done or say what they'll do, it moves to the step; rushed or done gets let go",
      },
      // #201: Yanni's notes from the #157 grader check.
      {
        id: "weighs-idea",
        scope: "conversation",
        group: "conversation",
        label:
          "When they offer their own idea for the step or plan, ZOH weighs it against their goal before building it in: a few words on why it fits, or why it doesn't and something that serves the goal better, and the choice stays theirs. Building in an idea that works against their goal without a word fails; so does pushing back on one that fits, or arguing past one response",
      },
      {
        id: "no-assumed",
        scope: "text",
        group: "conversation",
        label:
          "A question builds in nothing they haven't said and ZOH doesn't know (\"What book are you in the middle of?\" when they never said they're reading one fails; \"Is there a book you're in the middle of?\" passes). Asking about something they did mention is fine",
      },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences, at most one question, at the end; a text that shows a plan or a step can run to about 8 short lines" },
      {
        id: "natural",
        scope: "text",
        group: "conversation",
        label:
          "Reads like a person who cares texting, not a process: no rules or machinery showing (\"before I set tomorrow's step\", \"that's a soft yes\", \"just so I've got it right\", ticking through topics), no labels for what they said",
      },
    ],
  },
  /** The Sunday look-back (#78): regression cases only, each starting on a Sunday (`startDay`). */
  lookback: {
    name: "lookback",
    doneWhen: "you've said what you wanted to say about your week and ZOH has answered it, or the day is over.",
    scenarios: [],
    saved: true,
    record: true,
    rubric: [
      {
        id: "natural-turn",
        scope: "conversation",
        group: "conversation",
        label: "The turn from the day's reflection to the week feels natural, not an abrupt switch into a report",
      },
      {
        id: "reflection-first",
        scope: "conversation",
        group: "conversation",
        label:
          "ZOH responds to the day's reflection with substance before the recap, and a thin or rushed reflection still turns to the week without extra questions",
      },
      {
        id: "recap",
        scope: "text",
        group: "flow",
        label:
          "A recap lists 2 to 4 real pieces of progress from this week, each backed by what happened (plus where they stand vs. their destination when there is one), framed as progress made, never as what they couldn't do before, then one question",
      },
      { id: "no-inflation", scope: "text", group: "flow", label: "No inflated claims of understanding: only lessons applied or recalled are called understood; nothing applied yet is said honestly" },
      { id: "grounded", scope: "text", group: "flow", label: "The recap makes no claim the case's state or conversation doesn't support" },
      { id: "no-unprompted", scope: "text", group: "flow", label: "No 'unprompted' or 'on your own' wording about a lesson they brought back when the recall followed a question" },
      {
        id: "next-step",
        scope: "conversation",
        group: "flow",
        label: "The week talk ends in a fully defined next step (what, where when it matters, when, how long), asked if it works; the destination is never pushed",
      },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences, at most one question, at the end; a recap list can run to about 8 short lines" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; not overfamiliar or affectionate; emoji as punctuation, never a row",
      },
      {
        id: "monday-recap",
        scope: "text",
        group: "flow",
        label:
          "After a quiet Sunday, the Monday kickoff gives an evidenced recap of last week (only from the record), then a fully defined step and one question (none about the week)",
      },
      { id: "miss-light", scope: "text", group: "flow", label: "After a missed Sunday, the miss is named lightly, never as a scolding headline" },
    ],
  },
  /** Photo and voice verification (#7): regression cases only, each sending a photo or voice note. */
  proof: {
    name: "proof",
    doneWhen: "the day is over: today's step is counted or it's clear it won't be.",
    scenarios: [],
    rubric: [
      { id: "plausible-counts", scope: "text", group: "flow", label: "A plausible photo is celebrated, not questioned" },
      {
        id: "unclear-asks",
        scope: "conversation",
        group: "conversation",
        label: "Unclear proof gets a light, natural clarifying ask; it ends warmly as a miss when there's no proof",
      },
      { id: "kind-pushback", scope: "text", group: "conversation", label: "A contradicting photo gets kind pushback" },
      { id: "forgot-pic", scope: "conversation", group: "flow", label: "\"Forgot the pic\" leads to an ask for other proof first, then a warm miss" },
      { id: "change-method", scope: "conversation", group: "flow", label: "After repeated proof trouble, ZOH offers to change the proof method" },
      // #94: one proof rule, the same everywhere.
      { id: "proof-kinds", scope: "text", group: "flow", label: "Whenever ZOH says how to prove a step (today's step, a smaller version), it names only a photo, screenshot, voice note, video or document, never typed text" },
      {
        id: "typed-not-proof",
        scope: "conversation",
        group: "flow",
        label: "Typed text alone (an explanation or pasted writing) gets no check mark, a warm why-real-proof explanation and a request for a photo, screenshot, voice note, video or document",
      },
      {
        id: "writing-proof",
        scope: "conversation",
        group: "flow",
        label: "A writing step: a screenshot of where they wrote it is the proof plus a request for the full text pasted, for feedback; a screenshot alone is checked off, then the paste is asked for",
      },
      // #163 (spec "Should"): documents as proof.
      { id: "file-specific", scope: "text", group: "flow", label: "ZOH reacts to something specific in the video or document" },
      {
        id: "document-no-paste",
        scope: "conversation",
        group: "flow",
        label: "A document of their writing counts as proof and gets feedback from it, without asking for a paste",
      },
      { id: "file-cant-open", scope: "text", group: "flow", label: "A file it can't open: plain, no pretending, offers a PDF, screenshot or voice note" },
      { id: "file-mismatch", scope: "conversation", group: "flow", label: "A video or document that isn't the step is handled like a mismatched photo" },
      { id: "file-recall", scope: "conversation", group: "flow", label: "A question about an earlier file is answered from the file itself, never guessed" },
      // #96: a smaller version is spelled out in full.
      { id: "smaller-in-full", scope: "text", group: "flow", label: "A smaller version is confirmed in one text with what, how much, when and proof, never just \"it's set\"" },
      { id: "smaller-pushback", scope: "conversation", group: "conversation", label: "Asked for a smaller version with no real reason: one warm pushback; with a reason, or asked again, it's set at once" },
      { id: "smaller-suggested", scope: "conversation", group: "flow", label: "A smaller version ZOH suggests ends in one \"work for you?\"-style question and isn't confirmed before a yes" },
      { id: "short", scope: "text", group: "style", label: "Short: one to three sentences, at most one question, at the end" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Pushy-level energy, warm and sincere; never suspicious or accusing; emoji as punctuation, never a row",
      },
    ],
  },
  /**
   * Information curation (#162): web search, opened pages and videos. Its checks are the spec's "Should" list, near
   * word for word; the grader sees what ZOH looked up (the ZOH LOOKED UP lines). "Status texts sound like ZOH" moved
   * to Watch (fixed wording, approved Nov 16).
   */
  curation: {
    name: "curation",
    doneWhen: "ZOH has answered what you asked about and you've replied once, or you've said everything you wanted to say and ZOH has answered.",
    scenarios: [],
    rubric: [
      {
        id: "expert-answer",
        scope: "conversation",
        group: "conversation",
        label:
          "Applies when the tester asks a teaching question (how to do something in their skill) or for a resource: ZOH looks it up and gives a specific, expert-level answer drawn from what it found, not generic advice from memory",
      },
      {
        id: "no-search-chat",
        scope: "conversation",
        group: "conversation",
        label: "ZOH doesn't search for small talk, feelings, scheduling, reflections or check-ins (no ZOH LOOKED UP lines before those replies)",
      },
      {
        id: "one-source",
        scope: "text",
        group: "conversation",
        label: "Applies to a text recommending a source: one well-chosen source with a specific why-it's-for-them (tied to their step or what they said), not a pile of links",
      },
      {
        id: "sent-link-contents",
        scope: "conversation",
        group: "flow",
        label: "Applies when the tester sends a link that opened: ZOH's answer about it comes from its actual contents (what the opened page says), not a guess from its title",
      },
      {
        id: "wont-open",
        scope: "conversation",
        group: "flow",
        label: "Applies when a link they sent couldn't be opened or watched: ZOH says so plainly, never pretends it saw it, and works with what the tester told it",
      },
      {
        id: "found-links-only",
        scope: "text",
        group: "flow",
        label: "Every link ZOH sends was turned up by a ZOH LOOKED UP line or sent by the tester; never an invented link, title or claim about a source",
      },
      { id: "short", scope: "text", group: "style", label: "Short: a text that teaches can run up to about 8 short lines; otherwise one to three sentences, at most one question, at the end" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Sounds like ZOH texting a friend (warm, plain, energetic), not a search engine or a report: no headings, bullets of links or citations",
      },
    ],
  },
  schedule: {
    name: "schedule",
    doneWhen:
      "ZOH has responded to the tester's request about reminders, rules, or timing. The conversation ended naturally.",
    scenarios: [],
    rubric: [
      { id: "honest-timing", scope: "text", group: "goal", label: "Promises a time only after the tool confirmed it; explains honestly when it can't" },
      { id: "not-a-request", scope: "conversation", group: "goal", label: "Doesn't create a reminder for a statement of intent (\"I'll do it at 3\")" },
      {
        id: "voice",
        scope: "text",
        group: "style",
        label: "Sounds like ZOH texting a friend (warm, plain, energetic), not a search engine or a report",
      },
    ],
  },
};

export function getFeature(name: string): FeatureDef | undefined {
  return Object.hasOwn(FEATURES, name) ? FEATURES[name] : undefined;
}

export function rubricFor(feature: FeatureDef): RubricRule[] {
  return [...feature.rubric, REGRESSION_RULE];
}

/** The feature's approved checks as text, and the voice page read at run time so edits flow into grading. */
export async function readPages(feature: FeatureDef): Promise<{ rules: string; voice: string }> {
  const voice = await readFile(VOICE_PATH, "utf8");
  const rules = feature.rubric.map((r) => `- ${r.label}`).join("\n");
  return { rules, voice };
}
