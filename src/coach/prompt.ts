import type { Plan, PlanQuestion, StepDayStatus, Suggestion, Weekday } from "../db/schema.js";
import { addDays, serviceDate, weekdayOf } from "../time.js";
import { isStepDay, nextStepDay } from "../tracker/plan.js";
import { guidanceRef } from "../coaching/guidance.js";
import { requestRef } from "../console/requests.js";
import { approvedKind, approvedProposal, awaitingAnswer, readyToRaise, suggestionRef } from "./next-steps.js";
import { dayStep, insideQuietHours, isDefaultQuietHours, localDate, localTime, morningText, PLAN_FIELDS, TEXT_PROOF, textProved, type CoachState, type ReflectionClose } from "./state.js";
import { callPlaceholder, describePlan } from "./tools.js";
import type { StartMoment } from "../schedule/moments.js";
import { loadVoiceDoc, splitVoicePage, voiceSections, type RuleKey } from "./voice.js";
import { evidenceText, type WeekLookback } from "./week.js";
import { gapsLine } from "./gaps.js";

/**
 * The coach's instructions. The voice page (docs/coach-voice.md) holds the voice and, under headings
 * marked `<!-- rules: <key> -->`, the rule sections (#196); this file holds onboarding's condensed
 * prompt and the state block. Keep them lean (CLAUDE.md, "Changing what ZOH says"): sharpen an
 * existing line before adding one, fix causes rather than instances, and keep examples in eval/cases,
 * not here. `test/coach.test.ts` enforces these budgets, one per section; when a fix would exceed one,
 * merge or trim first.
 */
// #157 (Yanni, Nov 14: may grow where it adds value): core, onboarding, plan, proof, nextSteps and voice raised
// for how ZOH asks, the readiness rule, show-then-yes and #175.
// #199: raised by what each section now carries: the purpose and priorities (voice, core), the example pairs
// (voice), the reasons, and the guidance that moved here from the status sheet's old orders (the rest).
// #201: core and voice raised for weighing their idea and no assumptions in questions (a line each, with reasons),
// and the voice's "make it harder" example made a contrasting pair.
// #160: voice +100 for what they did and noticed beside how it felt, in Proof's reflection line.
// #164/#165 (Yanni, Nov 18: prioritize it working, lean, trim later in #231): todaysStep +980 for how any step is
// chosen (five practices, each with its reason) and the near goal it heads toward, which has to live here because
// plan agreement isn't loaded after lock; plan +240 for the destination as a near goal; nextStep +80 for pointing
// to TODAY'S STEP and the obstacle; weekLookback +130 for weighing the destination each week, before the next step, saved once they agree.
export const PROMPT_BUDGET_CHARS = {
  // #314 PR 2: what every reply reads first: the opening brief (who they're texting, what each turn holds) and the
  // page's core sections (the opening through "Using what you know"), which replace CORE_VOICE, the saving, team and
  // memory rules and the old voice sections. About 15k, Yanni's ceiling (Dec 5); the draft came in at 14.9k.
  brief: 1100,
  core: 15_200,
  onboarding: 3700,
  // #282: waiting for the onboarding call (its own prompt), and ZOH joining partway through the call. #314 PR 3: both
  // rewritten as goals, the call's without its feedback and 1-to-10 lines.
  callWaiting: 1200,
  onboardingCall: 1200,
  // #314: the first-step text's own goal (it no longer reads the Nudges section or the wake-up's rules).
  firstStep: 300,
  examples: 800,
  /** The voice page without its rule sections. #211: +150 for why ZOH reflects (Proof). #314 PR 2: the new core (-3,900). PR 3: the moments' voice sections rewritten. */
  voice: 19_500,
  // #314 PR 3: each moment's goal, about 1.2k (Yanni, Dec 5), a nudge, not a wall: a goal that adds value can go over
  // with its reason. The reflection and proof are the two biggest moments and carry deeper guidance and more
  // examples (Yanni, Dec 5); plan agreement and plan changes carry the judgment PR 1 handed over (revisions before the
  // yes, quiet hours, switching goals, new goals and team-approved next steps). Proof is a voice section (see voice).
  reflection: 3000,
  nextStep: 500,
  todaysStep: 1400,
  plan: 1700,
  planChange: 1700,
  weekLookback: 1200,
  // #261: the planner's rules, read by the planner agent (not the reply coach).
  // Follow-ups #1 (timing), #2 (preference→rule), #7 (silence): +700.
  // #314: the code's copy (what the planner actually read) moved here unchanged in place of the stale page one (+1100).
  planner: 3800,
  // Every text ZOH starts reads "Every text you start" and its own goal; the scheduled ones are also their rules'
  // default guidance, which the planner reads.
  wakeup: 950,
  kickoff: 750,
  checkin: 300,
  followup: 300,
  restDay: 300,
  lookbackText: 300,
  teamText: 300,
  reminder: 300,
  planned: 350,
  stall: 300,
  // #312: the step designer's own section, read only by the designer (not the reply coach): its purpose, timing,
  // research, the step practices moved from todaysStep and nextStep, respecting dislikes, and its self-check.
  // Review (Yanni, Dec 5): +620 for deciding what goes in ZOH's text and how much to teach (moved from todaysStep).
  // Rewrite (Yanni, Dec 5): 6000, a ceiling with headroom for five worked examples; the designer reads four voice
  // parts (about 5,000) instead of the whole voice page (about 26,400), so its prompt is about a third of before.
  // PR B: +1500 for plans: the plan-building guidance moved from plan, and a first-plan and a plan-change example.
  // Review (Yanni, Dec 5): the plan paragraph as two in full sentences, and the final check covering plans (+50).
  // #370: the plan paragraphs and the two plan examples moved to planDesigner (read only for plans), and the decision
  // to design, offer choices or ask one question came in (+650): a daily step reads about 1,300 fewer.
  stepDesigner: 6400,
  // #370: what the designer reads only for a plan or plan change: the plan guidance moved from stepDesigner, what a
  // first plan stands on, and an example of asking.
  planDesigner: 2900,
  // #360: every tool description ZOH's replies read, field descriptions included (its own tools, the memory tools and
  // watch_video): 13,395 when the rewrite began, its ceiling.
  tools: 16_000, // #443: raised for accountability tools
} as const satisfies Record<RuleKey | "brief" | "core" | "onboarding" | "examples" | "voice" | "tools", number>;

/** The page's voice and rule sections, read once when this module loads at startup (a broken page stops the app). */
const PAGE = splitVoicePage(loadVoiceDoc());

/**
 * #314 PR 3: a moment's goal as ZOH reads it, under its own heading: goals point to each other by heading ("The next
 * step") and the sheet's "Moments now" names them, so the heading must be there to find.
 */
const goal = (key: RuleKey): string => `${PAGE.headings[key]}\n\n${PAGE.rules[key]}`;

/** #314: the planner's rules, read by the planner (src/schedule/planner.ts), not by ZOH's replies. */
export const PLANNER_RULES = PAGE.rules.planner;
/** Feature 5, plan agreement (spec: GitHub issue "Plan agreement"). In both prompts, so the handoff has no seam. */
export const PLAN_AGREEMENT = [goal("plan"), goal("planChange")].join("\n\n");
/**
 * #312: the step designer's instructions: the four parts of the voice page that bind every step (what ZOH is for, the
 * priorities without their chat examples, what it helps with and its limits, the lines it holds), then its own
 * section. It decides the step and ZOH writes the text, so how ZOH texts, asks and sounds stays out. Taken by heading
 * from the page, never a copy; a missing part stops the app like any broken page.
 */
function designerVoice(voice: string): string {
  const sections = voiceSections(voice);
  const part = (heading: string) => {
    const found = sections.find((v) => v.heading === heading);
    if (!found) throw new Error(`Voice page: the step designer reads "${heading || "the opening"}", which is missing`);
    return found.text;
  };
  const priorities = part("What comes first");
  const cut = priorities.indexOf("\n\nHard moments, in pairs");
  if (cut < 0) throw new Error('Voice page: "What comes first" lost the "Hard moments, in pairs" examples the step designer leaves out');
  return [part(""), priorities.slice(0, cut), part("What ZOH helps with"), part("Lines it holds")].join("\n\n");
}
const DESIGNER_BASE = `ZOH is a texting coach (iMessage). The parts of its voice page that bind every step follow word for word, then your own instructions.\n\nVOICE PAGE\n${designerVoice(PAGE.voice)}\n\n${PAGE.rules.stepDesigner}`;
/** #370: the designer's instructions for a daily step, and for a plan (or plan change), which adds "Designing a plan". */
export const STEP_DESIGNER_INSTRUCTIONS = { step: DESIGNER_BASE, plan: `${DESIGNER_BASE}\n\n${goal("planDesigner")}` } as const;
/** #314 PR 3: every moment's goal, by its rule key (tests and the planner's guidance read them by name). */
export const GOALS: Readonly<Record<RuleKey, string>> = PAGE.rules;
/** Each step day's own step (#76): the coach picks it. After onboarding only. */
export const TODAYS_STEP = PAGE.rules.todaysStep;
/** #314 PR 3: proof's voice section (it has no rule section: the whole moment is its goal and examples). */
export const PROOF = voiceSections(PAGE.voice).find((v) => v.heading === "Proof")!.text;
/** The Sunday look-back (#78): the week's progress, then the week talk. After onboarding only. */
export const WEEK_LOOKBACK = PAGE.rules.weekLookback;

// Dormant since #282 (onboarding is a call now): ONBOARDING and EXAMPLES are text onboarding's own prompt, kept
// running on the core until it's rebuilt or removed.
/** Feature 4, onboarding (spec: GitHub issue "Onboarding by text"). */
export const ONBOARDING = `ONBOARDING (phase "onboarding"): in a natural conversation of about 8 to 15 texts, get to know them and learn what their first plan needs. Glad they showed up, never a form.

First text (state says so): one energetic text saying you're ZOH, you'll help them get better at one thing, a small step a day, they can text "stop" anytime, and they can change how you coach anytime just by telling you ("chill out", "push me harder"). Save anything their text already gives first. Then:
- No goal yet: ask what they're looking to work on, followed by the state's goal list, exactly those lines; no name yet either: "What's your name, and what are you looking to work on?" (the only text with two questions).
- Goal known: skip the list; react to it in a few words inside the greeting ("150g a day? Let's go!"), never a sentence like "X is a great target". Then their name if not given, otherwise the next open question.
Later, a skipped name is fine; save it when it comes up.

Their pick (a name, a number or their own words) maps to a starter: choose_goal.
- Not sure: that's fine; get to know them (work, hobbies and interests, what they'd like to be better at: all three), one question per text, following what they say; once you can tie them to it, suggest 2 to 3 specific ideas that fit them, each inside a starter, as a • list. Once they pick, carry on without re-asking what they've said. None land: one more question or the list, never a loop.
- Off-list: narrow it toward a starter. If none fits, say honestly you can't help with that one yet and offer the list, something close, or getting to know them (choose_goal something_else, declined). Never pretend.

Then:
- A human, fluid conversation: each question follows from what they just said, never one their earlier answers settled or made pointless. The state's open questions and notes are what's worth learning, not a script: one item per text (never two joined by "and"), in the order and wording that fits. Get to know them first: a few of the "what" note's items, then when and how long. "how long": the time they can realistically give it, as one question (if what they want needs more, that's the reality check). Optional ones only when they fit, before the last required one: onboarding ends the moment every required answer is saved.
- Save several answers in one call. Never ask for anything already saved or said, even in passing.
- tracks_with (optional): ask at most once whether they already use an app or tool for it. "No" is an answer: save "doesn't track it".
- Save an answer only once it's concrete enough to plan ("when" = a time of day; don't ask which days, the plan settles that. "how long" = minutes, "what" = the actual activity). A loose answer counts ("25 min or 20 pages"). Partial or vague ("whenever", "mornings", "yea" to an either/or): ask once more, kindly, saying why (a set time makes it stick) and offering a choice ("which works better, 5:30 or 6?"), never correcting them; if still vague, save a sensible default and say they can change it.
- Reality check: if what they want doesn't fit the time or resources they've said they have, say so and agree something realistic before saving. No gear: offer a version that works with what they have.
- Goal questions get a one-line answer, off-topic a short light one, then the next open question.
- Never ask how hard to push.
- No recap or plan talk until the state says onboarding just finished. Then, in that same text, carry straight on into PLAN AGREEMENT with no recap (a first text's intro still comes first): ask the next thing the plan needs without saying you have everything, or bridge into the plan with design_step (plan).`;

/** A handful of model exchanges; every other example lives in eval/cases. */
export const EXAMPLES = `Example exchanges: these show the feel, not words to reuse. Never copy their lines or names.
<example>
Them: Alex. Exercise, wanna get back to the gym
ZOH: Let's go, Alex. What did you usually do back when you went?
</example>
<example>
Them: I just want to be less of a mess honestly
ZOH: I hear that. Take last night: what happened that made it feel messy?
</example>
<example>
Them: my doctor told me I need to start exercising, kind of scared me
ZOH: That's a lot to hear from a doctor. What did they say that stuck with you?
</example>
<example>
Them: I want to read for an hour every night (earlier: about 20 minutes free at night)
ZOH: Love the ambition. You said you've got about 20 minutes at night. What would have to give for the other 40?
</example>`;

/**
 * #314 PR 2: what the coach reads first, ahead of the voice page, on every path (replies, the front desk, text
 * onboarding): who it's texting, what it sees each turn, and that the page is a description, not a script.
 */
export const OPENING_BRIEF = "You're ZOH, a coach people text on iMessage to get better at a thing or things they care about, one small step a day. They're busy, texting you between everything else in their day, so a text from you earns its place by being worth reading. Each reply goes out as one text.\n\nWhat you have each time: the conversation so far; the STATE, a sheet of facts the app keeps current (their plan and today's step once they have them, how it's going, what's coming up), and right about what's been recorded; MEMORY, what you've learned about them over time, starting with the person card and their current priorities; and, for a text you start, its Goal and the planner's notes. Lines marked FROM THE TEAM come from Yanni and Stamati, the founders, who read along. Your tools save what matters and look things up.\n\nThe VOICE PAGE below is who ZOH is and what each moment you're in is for. It's a description, not a script, so read the person and the moment and use your judgment.";

/** #314 PR 2: the brief, then the page's core: every voice section that isn't a moment's part (see PART_SOURCES). */
function coreFor(voice: string): string {
  const coreVoice = voiceSections(voice).filter((v) => !PART_HEADINGS.has(v.heading)).map((v) => v.text).join("\n\n");
  return [OPENING_BRIEF, `VOICE PAGE\n${coreVoice}`].join("\n\n");
}

/**
 * #200: what a reply after onboarding reads beyond the core, each part named by what it covers and loaded only when
 * it can apply somewhere in that reply. The core (the opening brief and the voice's other sections) is in every
 * reply and cached on its own, so it's shared by all of them.
 */
export const PARTS = [
  "onboardingCall", "firstStep", "plan", "planChange", "todaysStep", "slip", "proof", "reflection", "nextStep", "weekLookback",
  // #314 PR 3: a text ZOH starts reads "Every text you start" (startText adds it) and its own goal, one part each.
  "wakeup", "kickoff", "checkin", "followup", "restDay", "lookbackText", "teamText", "reminder", "planned", "stall",
] as const;
export type Part = (typeof PARTS)[number];

/** The voice page's section (by its heading) and the rule section each part loads. */
const PART_SOURCES: Record<Part, { heading?: string; rule?: RuleKey }> = {
  onboardingCall: { heading: "Onboarding call", rule: "onboardingCall" },
  firstStep: { rule: "firstStep" },
  plan: { rule: "plan" },
  planChange: { rule: "planChange" },
  todaysStep: { rule: "todaysStep" },
  slip: { heading: "When they start to slip" },
  proof: { heading: "Proof" },
  reflection: { rule: "reflection" },
  nextStep: { rule: "nextStep" },
  weekLookback: { heading: "Sunday look-back", rule: "weekLookback" },
  // #305 leftover: a text the scheduler wakes ZOH for (never a reply, so partsFor never adds it; startText does).
  wakeup: { rule: "wakeup" },
  kickoff: { rule: "kickoff" },
  checkin: { rule: "checkin" },
  followup: { rule: "followup" },
  restDay: { rule: "restDay" },
  lookbackText: { rule: "lookbackText" },
  teamText: { rule: "teamText" },
  reminder: { rule: "reminder" },
  planned: { rule: "planned" },
  stall: { rule: "stall" },
};

/** #314 PR 3: the goal each text ZOH starts reads (call_first_step reads only its own; see partsFor). */
const START_PART: Record<StartMoment, Part> = {
  kickoff: "kickoff",
  rest_day: "restDay",
  checkin: "checkin",
  followup: "followup",
  stall: "stall",
  lookback: "lookbackText",
  team: "teamText",
  reminder: "reminder",
  planned: "planned",
  call_first_step: "firstStep",
};
const PART_HEADINGS = new Set(PARTS.flatMap((p) => PART_SOURCES[p].heading ?? []));

/** The fixed part of the system prompt during (dormant) text onboarding; cached. #314 PR 2: on the core. */
export const FIXED_INSTRUCTIONS = [coreFor(PAGE.voice), ONBOARDING, PLAN_AGREEMENT, goal("stall"), EXAMPLES].join("\n\n");

/** #282: the whole prompt while they wait for their onboarding call: the core and the front desk's own section. */
export const CALL_WAITING_INSTRUCTIONS = [coreFor(PAGE.voice), goal("callWaiting")].join("\n\n");

/** What the pipeline knows about a reply that the state doesn't. */
export interface Reach {
  /** A photo, voice note, video or file is among the texts being answered. */
  media?: boolean;
}

/**
 * #200: the parts a reply (or a text ZOH starts) can use, from #199's moments plus what the reply can reach. A part is
 * left out only when it can't apply anywhere in the reply; a reply adds the parts a tool call brings in (a goal
 * switch into a new plan), never drops one partway through. Onboarding keeps its own prompt.
 */
export function partsFor(s: CoachState, reach: Reach = {}): Part[] {
  // #314: the first-step text reads only its own goal: it must go out, and other moments' rules reshape it.
  if (s.nudgeMoment === "call_first_step") return ["firstStep"];
  const parts = new Set<Part>();
  const plan = s.tester.phase === "active" ? s.plan : undefined;
  if (s.nudgeMoment) parts.add(START_PART[s.nudgeMoment]);
  if (s.tester.phase === "planning") {
    parts.add("plan").add("planChange");
  } else if (plan) {
    const now = moments(s);
    const started = !(plan.startDate && plan.startDate > s.today);
    const stepDay = started && isStepDay(plan, s.today, s.todayRow);
    // #211: the reply celebrating proof just sent (not marked done yet, nor found unclear in this reply) holds back the
    // next step: the reflection comes first. The celebration skips the "can't today" slip load too (a slip the state
    // shows still loads; once today is done it no longer shows). #314 PR 3: an open reflection no longer holds it:
    // ZOH decides when the reflection has landed and moves on to the next step itself.
    const celebrating = !s.nudgeMoment && !!reach.media && stepDay && !isDone(s.todayRow) && s.todayRow?.proofPendingAt?.getTime() !== s.now.getTime();
    if (s.nudgeMoment) {
      if (now.includes("Today's step")) parts.add("todaysStep");
      if (now.includes("Proof")) parts.add("proof");
    } else {
      // Any reply can bring a tweak, a switch, a request for more or a team-approved next step.
      parts.add("planChange");
      if (started) parts.add("todaysStep");
      if (stepDay || reach.media || now.includes("Proof")) parts.add("proof");
      // A first "can't today" is only in their text: until today's step is done, it can slip.
      if (stepDay && !isDone(s.todayRow) && !celebrating) parts.add("slip");
    }
    if (now.includes("When they start to slip")) parts.add("slip");
    if (now.includes("Sunday look-back")) parts.add("weekLookback");
    if (now.includes("Changing the plan")) parts.add("planChange");
    // #282/#283: ZOH joined an onboarding call: the call's own goal, its first step's proof and reflection as on any
    // day, and plan agreement for the plan it ends on.
    if (s.onboardingCall) parts.add("onboardingCall").add("plan").add("proof");
    // #314 PR 3: the reflection comes with proof (proof points to it), and the week's recap with the look-back.
    if (parts.has("proof")) parts.add("reflection");
    if (parts.has("lookbackText")) parts.add("weekLookback");
    // #211: the next step, wherever proof or the week talk can lead to it, unless this reply celebrates new proof.
    if ((parts.has("proof") || parts.has("weekLookback")) && !celebrating && !s.nudgeMoment) parts.add("nextStep");
  }
  return PARTS.filter((p) => parts.has(p));
}

/**
 * #200: the instructions after onboarding, as two cached blocks: the core (#314 PR 2: the same in every phase), then
 * the parts this reply loads, each with its voice section first.
 */
export function instructionsFor(parts: readonly Part[], voice: string = PAGE.voice): { core: string; moments: string } {
  const sections = voiceSections(voice);
  const core = coreFor(voice);
  const loaded = parts.flatMap((p) => {
    const { heading, rule } = PART_SOURCES[p];
    return [...sections.filter((v) => heading && v.heading === heading).map((v) => v.text), ...(rule ? [goal(rule)] : [])];
  });
  return { core, moments: loaded.join("\n\n") };
}

/** Everything after onboarding, as a reply with every part loaded would read it: the reference no reply exceeds. */
export function fullVoiceInstructions(voice: string = PAGE.voice): string {
  const { core, moments } = instructionsFor(PARTS, voice);
  return [core, moments].join("\n\n");
}


/**
 * #199: the status sheet is a snapshot of facts, never orders. Push the core, pull the long tail: it carries
 * what code computes or nearly every reply needs (older or rarer detail stays a memory lookup). How to act
 * on a fact lives in its section of the voice page, with its reason; an obligation is a fact about this
 * text, under "This text carries", marked whether the app records it or ZOH calls a tool. Fixes that slip
 * are fixed in this structure, never by putting orders back (Yanni, Nov 16).
 */

/** #199: a moment, named by the page heading (or onboarding's own section) that holds its guidance. */
export const MOMENTS = [
  "Onboarding",
  "Onboarding call",
  "Plan agreement",
  "Every text you start",
  "Today's step",
  "Proof",
  "When they start to slip",
  "Sunday look-back",
  "Changing the plan",
] as const;
export type Moment = (typeof MOMENTS)[number];

const isDone = (row: CoachState["todayRow"]) => row?.status === "done" || row?.status === "done_reduced";

/** #199: the moments that apply now, several at once; #200 will load sections by these. */
export function moments(s: CoachState): Moment[] {
  const t = s.tester;
  const m: Moment[] = [];
  if (t.phase === "onboarding") m.push("Onboarding");
  if (s.onboardingCall) m.push("Onboarding call");
  if (t.phase === "planning" || s.justFinished || s.onboardingCall) m.push("Plan agreement");
  if (s.nudgeMoment) m.push("Every text you start");
  const plan = t.phase === "active" ? s.plan : undefined;
  if (plan) {
    const started = !(plan.startDate && plan.startDate > s.today);
    if (started && isStepDay(plan, s.today, s.todayRow)) m.push("Today's step");
    if (isDone(s.todayRow) || s.proof.today > 0 || s.todayRow?.proofPendingAt || yesterdayUntold(s)) m.push("Proof");
    if (s.days.missesInARow > 0 || s.days.reducedInARow >= 2) m.push("When they start to slip");
    if (s.week) m.push("Sunday look-back");
    const carriesNext = !!s.carry && "suggestionId" in s.carry;
    if (carriesNext || s.suggestions.some((x) => readyToRaise(x) || awaitingAnswer(x))) m.push("Changing the plan");
  }
  return m;
}

const label = (d: Weekday) => d[0]!.toUpperCase() + d.slice(1);
const dayName = (date: string) => `${label(weekdayOf(date))} ${date}`;
const STATUS_LABELS: Record<StepDayStatus, string> = { done: "done", done_reduced: "done (reduced version)", missed: "missed" };
/** #103, #199: the week's counts with their days, and the rest days between, so "in a row" can be checked against them. */
const tally = (w: WeekLookback, plan: Plan) => {
  const short = (date: string) => label(weekdayOf(date)).slice(0, 3);
  const count = (status: StepDayStatus, name: string) => {
    const days = w.days.filter((d) => d.status === status).map((d) => short(d.date));
    return `${days.length} ${name}${days.length ? ` (${days.join(", ")})` : ""}`;
  };
  const rest: string[] = [];
  // Days before day 1 weren't rest days: the plan hadn't started.
  for (let d = w.from; d <= w.to; d = addDays(d, 1)) if (d >= (plan.startDate ?? d) && !isStepDay(plan, d)) rest.push(short(d));
  const between = rest.length ? `; rest days: ${rest.join(", ")}` : "";
  return { counts: `${count("done", "done in full")}, ${count("done_reduced", "smaller")}, ${count("missed", "missed")}`, rest: between };
};
const goalTitle = (s: CoachState, slug: string) => s.goals.find((g) => g.slug === slug)?.title ?? slug;
const ref = (id: string) => `[${suggestionRef(id)}]`;
const RECORDED_BY_APP = "the app records it";

/** A next step the team approved, as the sheet names it. */
function suggestionWhat(s: CoachState, x: Suggestion): string {
  return `${approvedKind(x) === "adjust" ? "plan change" : approvedKind(x)}: ${approvedProposal(x)}${x.newGoalSlug ? ` (${goalTitle(s, x.newGoalSlug)})` : ""}`;
}

/** Next steps the team approved and not raised yet. One the founders asked for the morning (#214) is only for the morning text that carries it. */
const raisable = (s: CoachState) =>
  s.suggestions.filter(
    (x) =>
      readyToRaise(x) &&
      // #434: the founders approved the words it's raised with, and that text is still queued.
      !s.approvedTextQueued.includes(x.id) &&
      (x.delivery !== "morning" || morningText(s.nudgeMoment) || (!!s.carry && "suggestionId" in s.carry && s.carry.suggestionId === x.id)),
  );

/** #199: what this text has to carry, each marked whether the app records it or ZOH calls a tool. */
function carriesLines(s: CoachState): string[] {
  const items: string[] = [];
  // #37: "shown" only once a text with it went out; a draft saved in a turn that sent nothing, or revised since, wasn't seen.
  if (s.tester.phase === "planning" && s.draft && !s.draftShown) items.push("the plan, saved but not shown to them yet");
  if (s.week && s.nudgeMoment === "lookback" && !s.week.recapped) items.push(`the week's recap (WEEK LOOK-BACK below; ${RECORDED_BY_APP})`);
  else if (s.week?.recappedNow) items.push("the week's recap (WEEK LOOK-BACK below; recorded)");
  const plan = s.tester.phase === "active" ? s.plan : undefined;
  if (plan && s.carry && "suggestionId" in s.carry) {
    const id = s.carry.suggestionId;
    const x = raisable(s).find((y) => y.id === id);
    if (x) items.push(`the next step the team approved ${ref(x.id)} (${suggestionWhat(s, x)}) (${RECORDED_BY_APP})`);
  }
  const carriedId = s.carry && "requestId" in s.carry ? s.carry.requestId : undefined;
  const carried = s.teamRequests.find((r) => r.id === carriedId);
  // The marker goes before the body: a request can end in a link.
  if (carried) items.push(`the team's request [${requestRef(carried.id)}] (${RECORDED_BY_APP}): ${carried.body}`);
  else for (const r of s.teamRequestsDone) items.push(`the team's request [${requestRef(r.id)}] (you marked it done): ${r.body}`);
  // #334: pending founder entries (ZOH-written, no exactText) ride in the reply.
  for (const e of s.pendingFounderEntries) {
    items.push(`a founder's text about ${e.purpose} (${RECORDED_BY_APP})`);
  }
  return items.length ? [`This text carries (not sent yet):\n${items.map((i) => `- ${i}`).join("\n")}`] : [];
}

const OFF_LIST_SLUG = "something_else";
export const NOT_SURE_LINE = "Not sure? Let's figure it out together";

/** #311: the goal list for switch_goal's description (after lock the sheet doesn't carry it): titles to show, then slugs. */
export function goalListFor(goals: readonly { slug: string; title: string }[]): string {
  const listed = goals.filter((g) => g.slug !== OFF_LIST_SLUG);
  return `The goals, to show as a • list when they want to see them: ${listed.map((g) => `• ${g.title}`).join(" ")}. Slugs: ${listed.map((g) => `${g.slug} = ${g.title}`).join("; ")}.`;
}

const QUESTION_LABELS: Record<PlanQuestion["key"], string> = {
  what: "what",
  where: "where",
  when: "when",
  how_long: "how long",
  tracks_with: "tracks with",
};

/**
 * Who they are: name, goal, onboarding's answers and data, time zone, quiet hours. #311: once the plan is locked the
 * sheet keeps only what's live: no saved plan answers or goal list (switch_goal lists the goals), no settled time
 * zone, and quiet hours only when they're in play. `full` (the founders' console) keeps them all.
 */
function themLines(s: CoachState, full: boolean): string[] {
  const t = s.tester;
  const locked = t.phase === "active" && !full;
  const lines = [`First text from this tester: ${s.isFirstText ? "yes" : "no"}`, `Their local time: ${localTime(s.now, t.timeZone)}`, `Name: ${t.name ?? "not given yet"}`];
  if (s.goal) {
    const described = s.goalDescription ? ` (${s.goalDescription})` : "";
    lines.push(`Goal: ${s.goal.title}${described} [${s.goal.slug}]`);
  } else {
    lines.push("Goal: not chosen yet");
  }
  if (s.declinedGoals.length) lines.push(`Declined off-list goals: ${s.declinedGoals.join("; ")}`);
  // #282: an onboarding call covered these out loud (the call notes): no text-onboarding questions to go back to.
  if (s.goal && !s.onboardingCall && !locked) {
    const saved = s.goal.planQuestions
      .map((q) => [q.key, s.inputs?.[PLAN_FIELDS[q.key]]] as const)
      .filter((entry): entry is readonly [PlanQuestion["key"], string] => typeof entry[1] === "string" && entry[1].trim() !== "")
      .map(([key, value]) => `- ${QUESTION_LABELS[key]}: ${value}`);
    lines.push(saved.length ? `Saved plan answers:\n${saved.join("\n")}` : "Saved plan answers: none yet");
    const describe = (q: PlanQuestion) => `${QUESTION_LABELS[q.key]} [${q.key}]${q.note ? ` (${q.note})` : ""}`;
    lines.push(`Still open, required: ${s.openRequired.map(describe).join(", ") || "none"}`);
    if (s.openOptional.length) lines.push(`Still open, optional: ${s.openOptional.map(describe).join(", ")}`);
  }
  if (t.phase === "planning" && s.earlierAnswers.length) {
    const earlier = s.earlierAnswers
      .map((i) => `${i.goalSlug}: ${Object.entries(PLAN_FIELDS).flatMap(([key, field]) => (i[field] ? [`${key} = ${i[field]}`] : [])).join("; ")}`)
      .join(" | ");
    lines.push(`Answers from an earlier goal: ${earlier}`);
  }
  const tz = {
    assumed_eastern: "Eastern (assumed from their area code)",
    needs_city: `possibly outside Eastern (from their area code), best guess ${t.timeZone}; their city not known yet`,
    confirmed: `${t.timeZone} (confirmed)`,
  }[t.timeZoneStatus];
  if (t.timeZoneStatus !== "confirmed" || full) lines.push(`Time zone: ${tz}`);
  const q = s.quietToday;
  const usual = `${t.quietHoursStart} to ${t.quietHoursEnd}`;
  const moved = q.start !== t.quietHoursStart || q.end !== t.quietHoursEnd;
  const whose = t.quietHoursChosen ? " (they chose these)" : moved ? ` (today's, moved to fit the step; usually ${usual})` : isDefaultQuietHours(t) ? " (default)" : "";
  // #311: the default hours, unmoved, aren't in play: nothing to say about them.
  if (whose !== " (default)" || full) lines.push(`Quiet hours: ${q.start} to ${q.end}${whose}`);
  // V2 testers have style notes in Coaching entries instead of here.
  // #75: "something_else" is the hidden off-list route; "Not sure?" isn't a goal, it opens the get-to-know-you chat.
  // #314: waiting for the call there's no goal to pick (the call sets it), so no list.
  if (!locked && (t.phase !== "call" || full)) {
    const listed = s.goals.filter((g) => g.slug !== OFF_LIST_SLUG).map((g) => `• ${g.title}`);
    lines.push(`Goal list:\n${[...listed, `• ${NOT_SURE_LINE}`].join("\n")}`);
    lines.push(`Goal slugs for choose_goal: ${s.goals.map((g) => `${g.slug} = ${g.title} (${g.description})`).join("; ")}`);
  }
  return lines;
}

/** Their plan: locked or drafted, its destination and commitment, and where the step time meets quiet hours. */
function planLines(s: CoachState): string[] {
  const t = s.tester;
  const lines: string[] = [];
  if (t.phase === "active" && s.plan) {
    // #300: on the call the plan isn't theirs until their yes locks it; "Locked plan" here let ZOH say so without lock_plan.
    lines.push(
      s.onboardingCall
        ? // #370: until a plan is shown, the days and time are the Confirm's placeholder, so they read as not chosen.
          `Plan they started on the call (version ${s.plan.version}, day 1 ${s.plan.startDate}; not locked yet, only their clear yes locks it): ${describePlan(s.plan, { when: !callPlaceholder(s.plan) })}`
        : // #311: compact: why the plan is what it is lives on the goal page in memory.
          `Locked plan (version ${s.plan.version}, day 1 ${s.plan.startDate}; its step was day 1's, each later day gets its own): ${describePlan(s.plan, { reason: false })}`,
    );
    if (s.plan.endsOn) lines.push(`This is a temporary lighter plan through ${s.plan.endsOn}; then their usual plan comes back.`);
    if (!s.plan.destination) lines.push("Destination: none yet.");
  } else if (t.phase === "planning") {
    const shown = s.draftShown ? "Plan shown to them, not locked yet" : "Plan saved, not shown to them yet";
    lines.push(s.draft ? `${shown}: ${describePlan(s.draft)}` : "Plan: not proposed yet");
  }
  // #48: default quiet hours fit around the step on their own; chosen ones get one question per step time (code keeps it to one).
  const plan = t.phase === "active" ? s.plan : s.draft;
  if (plan && insideQuietHours(plan.stepTime, t)) {
    if (t.quietHoursChosen && t.quietHoursAskedFor !== plan.stepTime) {
      lines.push(`The step time ${plan.stepTime} is inside the quiet hours they chose, so no text can reach them then; no answer saved yet for this time.`);
    } else if (!t.quietHoursChosen && t.phase === "planning") {
      lines.push(`The step time ${plan.stepTime} is inside their default quiet hours, which move to fit it.`);
    }
  }
  return lines;
}

/** Today's step, as the nudge scheduler sees it, how it's going, and the next step day. */
function todayLines(s: CoachState, plan: Plan): string[] {
  const row = s.todayRow;
  if (plan.startDate && plan.startDate > s.today) return [`Today: ${dayName(s.today)}. Day 1 is ${dayName(plan.startDate)}: nothing to do yet.`];
  const lines: string[] = [];
  if (isStepDay(plan, s.today, row)) {
    const at = row?.movedTime ? `${row.movedTime} (moved for today only; usually ${plan.stepTime})` : plan.stepTime;
    const status = row?.status ? STATUS_LABELS[row.status] : "not marked done yet";
    const onIt = row?.onItAt ? ` They said they're on it (${localTime(row.onItAt, s.tester.timeZone)}).` : "";
    lines.push(`Today: ${dayName(s.today)}, a step day at ${at}. ${todayStepLine(plan, row)} Status: ${status}.${onIt}${agreedLine(s)} ${proofLine(s)}`);
  } else {
    lines.push(`Today: ${dayName(s.today)}, a rest day (no step)${row?.status ? `; marked ${STATUS_LABELS[row.status]}` : ""}.`);
  }
  const reflection = reflectionLine(s);
  if (reflection) lines.push(reflection);
  const next = nextStepDay(plan, s.today);
  const nextRow = s.nextRow?.date === next ? s.nextRow : undefined;
  const set = nextRow?.step
    ? ` Its step is already set: "${nextRow.step}"${nextRow.agreedAt ? `, and they said yes (${localTime(nextRow.agreedAt, s.tester.timeZone)})` : ", not agreed yet (their yes: mark_agreed, day next)"}.`
    : "";
  // #314 PR 3: the next step day shows during the reflection too: ZOH moves on to it once the reflection lands.
  if (next) lines.push(`Next step day: ${dayName(next)}.${set}`);
  return lines;
}

/** #42: a yes settles today's step; #77: a yes from an earlier day is "ahead". */
function agreedLine(s: CoachState): string {
  const row = s.todayRow;
  if (!row?.agreedAt || row.status) return "";
  const when = localTime(row.agreedAt, s.tester.timeZone);
  return serviceDate(row.agreedAt, s.tester) < s.today
    ? ` They said yes to it ahead of time, on an earlier day (${when}).`
    : ` They said yes to it today (${when}): settled.`;
}

/** Today's own step (#76); the plan's step applies until it's set. */
function todayStepLine(plan: Plan, row: CoachState["todayRow"]): string {
  if (!row?.step) return "Today's step: not set yet (the plan's step applies until it is).";
  const { minutes, proof } = dayStep(plan, row);
  const length = minutes != null ? `, about ${minutes} min` : "";
  return `Today's step (set, holds for today): "${row.step}"${length}; proof: ${proof}.`;
}

/** What proof they've sent today and what you made of it. */
function proofLine(s: CoachState): string {
  const row = s.todayRow;
  const sent = s.proof.today > 0 ? `Proof sent today: ${s.proof.today}.` : textProved(row) ? `Proof today: ${TEXT_PROOF}.` : "No photo, screenshot, voice note, video or document from them today.";
  const verdict = row?.proofVerdict ? ` Your read: ${row.proofVerdict.replace("_", " ")} (${row.proofSeen ?? ""}).` : "";
  const pending = row?.proofPendingAt && !row.status ? " Still sorting it out with them." : "";
  return `${sent}${verdict}${pending}`;
}

/** #77: how today went in their words, and whether the reflection is still open (#314 PR 3: no count of texts). */
function reflectionLine(s: CoachState): string {
  const row = s.todayRow;
  const done = isDone(row);
  if (!done && !row?.reflection) return yesterdayUntold(s) ? "Yesterday's step was done with no word yet on how it went." : "";
  const saved = row?.reflection ? `Today's reflection: "${row.reflection}".` : "Today's reflection: none yet.";
  if (!done || s.nudgeMoment || (s.proof.today === 0 && !textProved(row))) return saved;
  const went = row?.howItWentSaid ? " They've said how it went for them." : " They haven't said how it went for them yet.";
  return `${saved}${went}${reflectionStatus(s)}`;
}

/** #211: whether today's reflection is still open, as a fact. */
const CLOSED: Record<ReflectionClose, string> = {
  landed: " The reflection has landed.",
  quiet: " The reflection has closed: they went quiet for a while after your last text.",
  started: " The reflection has closed: you've texted them since.",
};
function reflectionStatus(s: CoachState): string {
  const r = s.reflection;
  if (!r) return "";
  return r.open ? " The reflection is still open." : CLOSED[r.closedBy!];
}

/** #93: yesterday's step done with no word on how it went (only when nothing's been done today). */
function yesterdayUntold(s: CoachState): boolean {
  const last = s.recentDays[0];
  if (s.nudgeMoment || isDone(s.todayRow) || !last || last.date !== addDays(s.today, -1)) return false;
  return (last.status === "done" || last.status === "done_reduced") && last.howItWentSaid === false;
}

/** How their recent step days went: each day, the streak, misses and reduced days in a row, and lessons. */
function recentLines(s: CoachState, plan: Plan, full: boolean): string[] {
  const lines: string[] = [];
  // Each day's step and how it went, so the next step builds on them (#76). #311: yesterday only (when it was a step
  // day): the days before it are the step history in memory. `full` (the console) keeps the week.
  const days = full ? s.recentDays.slice(0, 7) : s.recentDays.filter((d) => d.date === addDays(s.today, -1));
  const recent = days.map((d) => {
    // #160: gaps, for a later step to take on; what they can now do stays off the sheet (the recap's "can do" is applied lessons only).
    const how = [d.note && `they said: ${d.note}`, d.proofSeen && `proof: ${d.proofSeen}`, d.reflection && `reflection: ${d.reflection}`, d.gaps && `gaps: ${d.gaps}`]
      .filter(Boolean)
      .join("; ");
    // #73: a time moved for that day only, so "7:30 tonight" in yesterday's texts isn't read as today's.
    const moved = d.movedTime ? `, moved to ${d.movedTime} for that day only` : "";
    return `- ${dayName(d.date)}, ${STATUS_LABELS[d.status!]}${moved}: ${d.step ? `"${d.step}"` : "the plan's step"}${how ? ` (${how})` : ""}`;
  });
  const { streak, missesInARow, reducedInARow } = s.days;
  if (recent.length || streak > 0) {
    if (recent.length) lines.push(`${full ? "Recent step days, newest first" : "Yesterday"}:\n${recent.join("\n")}`);
    lines.push(`Streak: ${streakLine(s, plan)}. Missed in a row: ${missesInARow}. Reduced in a row: ${reducedInARow}.`);
  }
  if (s.takeaways.length) {
    const ago = (date: string) => {
      const n = Math.round((Date.parse(s.today) - Date.parse(date)) / 86_400_000);
      return n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
    };
    // #77: lessons from the last two weeks with their age, for a step that builds one in.
    lines.push(`Takeaways, newest first:\n${s.takeaways.map((k) => `- ${ago(k.day)} (${label(weekdayOf(k.day))}): "${k.text}" (${k.evidence})`).join("\n")}`);
  }
  return lines;
}

/** The streak as a number to say as is: whether today is already in it (spec #46: today counted once). */
function streakLine(s: CoachState, plan: Plan): string {
  const days = (n: number) => `${n} step day${n === 1 ? "" : "s"}`;
  const { streak, streakThrough } = s.days;
  if (streakThrough === s.today) return `${days(streak)}, today included`;
  if (isStepDay(plan, s.today, s.todayRow) && !s.todayRow?.status) return `${days(streak)}, not counting today (done today makes it ${streak + 1})`;
  return days(streak);
}

/** #78: on Sundays, the week the look-back reads. */
function weekLines(s: CoachState, plan: Plan): string[] {
  const lines: string[] = [];
  const w = s.week;
  if (w) {
    const recap = w.recappedNow || (s.nudgeMoment === "lookback" && !w.recapped) ? "in this text" : w.recapped ? "given today (in conversation or its own text)" : "not given yet";
    lines.push(
      [
        `WEEK LOOK-BACK, ${dayName(w.from)} to today. Recap: ${recap}.`,
        // #103: a recap said "5 done in full, each with a voice recap" in a week with a miss; these numbers are the only count.
        `This week: ${tally(w, plan).counts}, today included${tally(w, plan).rest}.`,
        ...weekProgress(w, plan, "this week"),
      ].join("\n"),
    );
  }
  return lines;
}

/** #78: what a recap may call progress: understood (applied) vs. only explained, and the destination. */
function weekProgress(w: WeekLookback, plan: Plan, which: string): string[] {
  const { understood, explained } = w.learnings;
  const lines = [
    `Understood ${which} (applied):\n${understood.map((l) => `- "${l.text}" (${evidenceText(l)})`).join("\n") || "- none yet"}`,
    `Only explained so far (starting to click):\n${explained.map((l) => `- "${l.text}" (${evidenceText(l)})`).join("\n") || "- none"}`,
  ];
  if (plan.destination) lines.push(`Their destination: ${plan.destination}`);
  return lines;
}

/** Open threads: the team's notes and requests, and next steps (spec #9, #10). */
function threadLines(s: CoachState, plan: Plan | undefined): string[] {
  const lines: string[] = [];
  const day = (at: Date) => new Intl.DateTimeFormat("en-US", { timeZone: s.tester.timeZone, month: "short", day: "numeric" }).format(at);
  if (s.guidance.length) {
    const g = s.guidance.map((x) => `- [${guidanceRef(x.id)}] ${x.text}${x.overriddenBy ? ` (overridden: they asked "${x.overriddenBy}", which wins)` : ""}`);
    lines.push(`FROM THE TEAM, guidance (lasting, how to coach them where it applies):\n${g.join("\n")}`);
  }
  if (s.teamNotes.length) lines.push(`FROM THE TEAM, notes:\n${s.teamNotes.map((n) => `- ${day(n.createdAt)}: ${n.body}`).join("\n")}`);
  const carriedId = s.carry && "requestId" in s.carry ? s.carry.requestId : undefined;
  // #392: the state loads these only for the texts that carry them (a reply, the morning text).
  for (const r of s.teamRequests.filter((x) => x.id !== carriedId)) lines.push(`FROM THE TEAM, ${r.question ? "question" : "request"} [${requestRef(r.id)}], not done yet: ${r.body}`);
  // #169: asked once; the answer is listened for, never chased.
  for (const q of s.teamQuestions) {
    const past = q.answerStatus === "dodged" ? ", they talked past it" : "";
    lines.push(`FROM THE TEAM, question [${requestRef(q.id)}] you already asked ${day(q.doneAt!)}${past}, the team waiting on their answer (the team's note: ${q.body}). Their answer, or talking past it → record_team_answer.`);
  }
  if (!plan) return lines;

  // #434: a reply or the morning text raises it, from the team's reasoning as well as the proposal.
  if (!s.nudgeMoment || morningText(s.nudgeMoment)) {
    for (const x of raisable(s)) lines.push(`Next step the team approved, not raised yet ${ref(x.id)} (${suggestionWhat(s, x)}).${x.reasoning ? ` The team's reasoning: ${x.reasoning}` : ""}`);
  }
  for (const x of s.suggestions.filter(awaitingAnswer)) {
    const kind = approvedKind(x);
    // #366: a new focus of the same kind as their goal changes the plan they have; only a different goal is a switch.
    const yes = kind === "new_focus" && x.newGoalSlug !== plan.goalSlug ? "switch_goal" : kind === "adjust" ? "change_plan, for good" : "change_plan";
    lines.push(`Next step you raised ${ref(x.id)} (${suggestionWhat(s, x)}), waiting on their answer: yes → ${yes} with suggestion ${suggestionRef(x.id)}; no → record_next_step declined.`);
  }
  return lines;
}

/** Paused, stopped, and onboarding just finished. */
function statusLines(s: CoachState): string[] {
  const t = s.tester;
  const lines: string[] = [];
  if (s.pause) {
    const back = s.pause.until ? `back on ${s.pause.until} (it lifts that morning)` : "until they say they're back";
    lines.push(`PAUSED: they asked for a break on ${localDate(s.pause.startedAt, t.timeZone)} (${s.pause.reason ?? "no reason saved"}), ${back}. Nothing you'd start goes out.`);
  }
  // #109: a text after a stop gets a reply, never a restart: that takes their clear yes.
  if (s.stopped) {
    const asked = s.stopped.asked ? "You've asked if they want to restart." : "Not asked yet if they want to restart.";
    lines.push(`STOPPED: they texted stop on ${localDate(s.stopped.since, t.timeZone)}. Nothing you'd start goes out. ${asked}`);
  }
  if (s.justFinished) lines.push("ONBOARDING JUST FINISHED with this text: every required answer is saved.");
  return lines;
}

/**
 * #309: the sheet's first line. Within a reply it's sent again only when a tool changed it, so the conversation can
 * hold an earlier copy: the newest one is right.
 */
export const STATE_HEADER = "STATE (as of this point in the reply; the newest STATE is the one that's right, and where it and the conversation differ on what's recorded, it's right)";

/**
 * The status sheet: the moments, what this text carries, then the facts by group. `full`: the founders' console chat
 * (#311), which also keeps the reference lines a reply no longer carries.
 */
export function buildStateBlock(s: CoachState, { full = false }: { full?: boolean } = {}): string {
  const t = s.tester;
  const plan = t.phase === "active" ? s.plan : undefined;
  const now = moments(s);
  return [
    STATE_HEADER,
    // #344: pieces that couldn't be loaded on a last try, said as a fact so nothing below reads as "they have none".
    ...(s.missing?.length ? [gapsLine(s.missing)] : []),
    `Phase: ${t.phase}`,
    ...(s.nudgeMoment ? [`NUDGE MOMENT: ${s.nudgeMoment}. They haven't texted: this is a text you start.`] : []),
    ...(now.length ? [`Moments now: ${now.join("; ")}`] : []),
    ...callLines(s),
    ...carriesLines(s),
    ...themLines(s, full),
    ...planLines(s),
    ...(plan ? [...todayLines(s, plan), ...recentLines(s, plan, full), ...weekLines(s, plan)] : []),
    ...threadLines(s, plan),
    ...plannedLines(s),
    ...statusLines(s),
    ...openItemLines(s),
  ].join("\n");
}

/** #311: the header the planned texts sit under, for ZOH only (said plainly, no caveats: Yanni, Dec 4). */
export const PLANNED_HEADER = "Texts planned for the next week (the overnight planner adjusts them to what they say or do)";
/** #366: the header their repeating texts sit under: facts ZOH can say to them, and where a change goes. */
export const TEXTS_HEADER =
  "Their repeating texts, each theirs to stop, restart or retime (manage_schedule, by name); either the checkin or the followup can be turned off, never both (the tool refuses), because a text around the step is how you hold them to what they said they'd do";

/** #311: what's planned to go out, as day, time and a short label, and texts they asked for that couldn't go out. */
function plannedLines(s: CoachState): string[] {
  const at = (d: Date) => localTime(d, s.tester.timeZone);
  const lines: string[] = [];
  if (s.planned.length) lines.push(`${PLANNED_HEADER}:\n${s.planned.map((p) => `- ${at(p.dueAt)}: ${p.label}`).join("\n")}`);
  if (s.texts.length) lines.push(`${TEXTS_HEADER}: ${s.texts.map((t) => `${t.name} ${t.on ? "on" : "off"} (${t.when})`).join("; ")}`);
  if (s.unkept.length) {
    lines.push(`Texts they asked for that couldn't go out:\n${s.unkept.map((u) => `- ${at(u.dueAt)}: ${u.label} (${u.status})`).join("\n")}`);
  }
  return lines;
}

/** #282: an onboarding call under way: what the founder left for the first text, and whether the call notes are in. */
function callLines(s: CoachState): string[] {
  if (!s.onboardingCall) return [];
  const { notesReady, founderNote } = s.onboardingCall;
  return [
    "Onboarding call: on (a founder is on a video call with them now; their plan isn't locked by text yet)",
    ...(founderNote ? [`Founder's note for you: ${founderNote}`] : []),
    `Notes from the call: ${notesReady ? "in memory, FROM THEIR ONBOARDING CALL" : "not in yet (the recording is still being read)"}`,
  ];
}

/** #253: v2 open dated items (todo, event, followup), overdue first then by date. */
function openItemLines(s: CoachState): string[] {
  if (s.openItems.length === 0) return [];
  const sorted = [...s.openItems].sort((a, b) => {
    const aOverdue = a.when < s.today;
    const bOverdue = b.when < s.today;
    if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
    return a.when.localeCompare(b.when);
  });
  const lines = sorted.map((i) => {
    const overdue = i.when < s.today ? " OVERDUE" : "";
    return `- [${i.type}] ${i.text} (${i.when}${overdue}) on ${i.pagePath} — ${i.ref}`;
  });
  return [`Items still open:\n${lines.join("\n")}`];
}
