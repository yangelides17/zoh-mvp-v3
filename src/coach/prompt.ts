import type { Suggestion, Verdict, Weekday } from "../db/schema.js";
import { weekdayOf } from "../time.js";
import { guidanceRef } from "../coaching/guidance.js";
import { requestRef } from "../console/requests.js";
import { approvedKind, approvedProposal, awaitingAnswer, readyToRaise, suggestionRef } from "./next-steps.js";
import { isDefaultQuietHours, localDate, localTime, morningText, type CoachState, type ReflectionClose } from "./state.js";
import type { StartMoment } from "../schedule/moments.js";
import { loadVoiceDoc, splitVoicePage, voiceSections, type RuleKey } from "./voice.js";
import type { WeekLookback } from "./week.js";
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
  // #445: "Designing steps", read only by the planning pass (never a reply): what makes a step worth taking, fitting
  // it to the rhythm and the milestone they're on, and three worked examples. Rewritten from the reply's step designer
  // section (6,400) and "Designing a plan" (2,900), both cut with the plan.
  stepDesigner: 4800,
  // #360: every tool description ZOH's replies read, field descriptions included (its own tools, the memory tools and
  // watch_video): 13,395 when the rewrite began, its ceiling.
  tools: 16_000, // #443: raised for accountability tools
  afterCall: 900, // #445: after-call summary, and what their reply to it becomes
} as const satisfies Record<RuleKey | "brief" | "core" | "onboarding" | "examples" | "voice" | "tools", number>;

/** The page's voice and rule sections, read once when this module loads at startup (a broken page stops the app). */
const PAGE = splitVoicePage(loadVoiceDoc());

/**
 * #314 PR 3: a moment's goal as ZOH reads it, under its own heading: goals point to each other by heading ("The next
 * step") and the sheet's "Moments now" names them, so the heading must be there to find.
 */
const goal = (key: RuleKey): string => `${PAGE.headings[key]}\n\n${PAGE.rules[key]}`;

/** #314 PR 3: every moment's goal, by its rule key (tests and the planner's guidance read them by name). */
export const GOALS: Readonly<Record<RuleKey, string>> = PAGE.rules;
/** The Sunday look-back (#78): the week's progress, then the week talk. After onboarding only. */
export const WEEK_LOOKBACK = PAGE.rules.weekLookback;

// #445: text onboarding's own prompt (people who start by text, not by a call), rewritten for the new flow: where
// they're headed, what they'll do and when, then their yes makes the goal, the commitment and the rhythm.
// <!-- people only -->Rewritten 2026-12-14 (#445) · patches since: 0<!-- /people only -->
/** Feature 4, onboarding (spec: GitHub issue "Onboarding by text"). */
export const ONBOARDING = `ONBOARDING (phase "onboarding"): they've just found ZOH and nothing is agreed yet. In a natural conversation of about 8 to 15 texts, get to know them and arrive at the first thing they'll commit to, in their own words. A great outcome: they feel someone was curious about them, and they've said yes to something small enough to start tomorrow. Glad they showed up, never a form.

First text (state says so): one energetic text saying you're ZOH, you'll help them get better at something they care about, a small step at a time, they can text "stop" anytime, and they can change how you coach anytime just by telling you ("chill out", "push me harder"). Save anything their text already gives first. Then ask what they're looking to work on; with no name yet, "What's your name, and what are you looking to work on?" (the only text with two questions, because a first hello carries both naturally). A skipped name is fine later; save it when it comes up.

Then one question per text, each following from what they just said, because with two only one gets answered:
- Where they're headed. Ask until you can say the outcome they want in a line ("run a 5K in March", "read more than I scroll"). When they name a method ("gym 3 times a week"), ask what it's for, because the goal is the outcome and the method is how they get there. Not sure what they want: get to know them (work, interests, what they'd like to be better at), then offer 2 or 3 ideas that fit them as a • list.
- What they'll do, and when. The actual activity, how much, and when in their day or week it fits. A loose answer counts ("25 minutes or 20 pages"); a vague one ("whenever", "mornings") gets one kind follow-up offering a choice ("which works better, 5:30 or 6?"), because a set time is what makes it stick.
- A reality check. When what they want doesn't fit the time or gear they've said they have, say so and agree something realistic, since a first promise they can keep matters more than an ambitious one.

When you can say it back, do: what they're going for, what they'll do and when, in one short text, and ask if that's right. Their yes, in their own words, is what makes it real:
- make_commitment with goal_title (the outcome) and goal_area (the part of their life it sits in), the commitment in their words, and their quoted yes. That creates their goal and ends onboarding.
- make_rhythm for when and how often, on the same yes when it covered both.
A yes to something else, or a "maybe", isn't it yet: ask again plainly. Ask only for what's still missing; something they've already said, even in passing, is known. Goal questions get a one-line answer, off-topic a short light one, then back to where you were. How hard to push is theirs to bring up.`;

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
  // #443: firstStep, plan, planChange, todaysStep, nextStep retired — the new system uses accountability tools.
  "onboardingCall", "afterCall", "slip", "proof", "reflection", "weekLookback",
  // #314 PR 3: a text ZOH starts reads "Every text you start" (startText adds it) and its own goal, one part each.
  "wakeup", "kickoff", "checkin", "followup", "restDay", "lookbackText", "teamText", "reminder", "planned", "stall",
] as const;
export type Part = (typeof PARTS)[number];

/** The voice page's section (by its heading) and the rule section each part loads. */
const PART_SOURCES: Record<Part, { heading?: string; rule?: RuleKey }> = {
  onboardingCall: { heading: "Onboarding call", rule: "onboardingCall" },
  afterCall: { rule: "afterCall" },
  slip: { heading: "When they start to slip" },
  proof: { heading: "Proof" },
  reflection: { rule: "reflection" },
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

/** #314 PR 3: the goal each text ZOH starts reads (#445: after_call reads only its own; see partsFor). */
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
  // #445: after the onboarding call, ZOH texts the summary and asks for their yes.
  after_call: "afterCall",
};
const PART_HEADINGS = new Set(PARTS.flatMap((p) => PART_SOURCES[p].heading ?? []));

/** The fixed part of the system prompt during (dormant) text onboarding; cached. #314 PR 2: on the core. */
// #443: PLAN_AGREEMENT removed — the accountability instructions teach the new model.
export const FIXED_INSTRUCTIONS = [coreFor(PAGE.voice), ONBOARDING, goal("stall"), EXAMPLES].join("\n\n");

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
  // #443: plan/planChange/todaysStep/nextStep/firstStep retired. The accountability instructions
  // are always in the system prompt; here we load only the moments and their voice sections.
  const parts = new Set<Part>();
  if (s.nudgeMoment) parts.add(START_PART[s.nudgeMoment]);
  // #445: between a founder's Confirm and their yes they're still in onboarding, with the call behind them: the
  // after-call instructions apply, never text onboarding's.
  if (s.tester.phase === "onboarding" && s.onboardingCall) parts.add("afterCall");
  if (s.tester.phase === "active") {
    const now = moments(s);
    if (s.nudgeMoment) {
      if (now.includes("Proof")) parts.add("proof");
    } else {
      if (reach.media || now.includes("Proof")) parts.add("proof");
      // Slip detection stays (it's about behaviour, not plan structure)
      if (now.includes("When they start to slip")) parts.add("slip");
    }
    if (now.includes("Sunday look-back")) parts.add("weekLookback");
    if (s.onboardingCall) parts.add("onboardingCall").add("proof");
    if (parts.has("proof")) parts.add("reflection");
    if (parts.has("lookbackText")) parts.add("weekLookback");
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
  // #443: Plan agreement, Today's step, Changing the plan retired.
  "Every text you start",
  "Proof",
  "When they start to slip",
  "Sunday look-back",
] as const;
export type Moment = (typeof MOMENTS)[number];

/** #199: the moments that apply now, several at once; #200 will load sections by these. */
export function moments(s: CoachState): Moment[] {
  const t = s.tester;
  const m: Moment[] = [];
  if (t.phase === "onboarding" && !s.onboardingCall) m.push("Onboarding");
  if (s.onboardingCall) m.push("Onboarding call");
  if (s.nudgeMoment) m.push("Every text you start");
  if (t.phase === "active") {
    // #445: proof is in play when they sent a file today, or one of today's steps has a log or a verdict.
    if (s.proof.today > 0 || s.steps.some((st) => st.logs.length > 0 || st.verdict)) m.push("Proof");
    // #445: from their recent judgments, per commitment.
    if (s.slips.length > 0) m.push("When they start to slip");
    if (s.week) m.push("Sunday look-back");
  }
  return m;
}

const label = (d: Weekday) => d[0]!.toUpperCase() + d.slice(1);
const dayName = (date: string) => `${label(weekdayOf(date))} ${date}`;
const VERDICT_LABELS: Record<Verdict, string> = { kept: "kept", partly_kept: "partly kept", missed: "missed", excused: "excused" };
/** #103, #199, #445: the week's counts with their days, from the week's verdicts: these numbers are the only count. */
const tally = (w: WeekLookback): string => {
  const short = (date: string) => label(weekdayOf(date)).slice(0, 3);
  return (Object.keys(VERDICT_LABELS) as Verdict[])
    .map((v) => {
      const days = w.judged.filter((j) => j.verdict === v).map((j) => short(j.date));
      return `${days.length} ${VERDICT_LABELS[v]}${days.length ? ` (${days.join(", ")})` : ""}`;
    })
    .join(", ");
};
const ref = (id: string) => `[${suggestionRef(id)}]`;
const RECORDED_BY_APP = "the app records it";

/** A next step the team approved, as the sheet names it. */
function suggestionWhat(x: Suggestion): string {
  return `${approvedKind(x) === "adjust" ? "plan change" : approvedKind(x)}: ${approvedProposal(x)}${x.newGoalSlug ? ` (${x.newGoalSlug})` : ""}`;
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
  if (s.week && s.nudgeMoment === "lookback" && !s.week.recapped) items.push(`the week's recap (WEEK LOOK-BACK below; ${RECORDED_BY_APP})`);
  else if (s.week?.recappedNow) items.push("the week's recap (WEEK LOOK-BACK below; recorded)");
  if (s.committed && s.carry && "suggestionId" in s.carry) {
    const id = s.carry.suggestionId;
    const x = raisable(s).find((y) => y.id === id);
    if (x) items.push(`the next step the team approved ${ref(x.id)} (${suggestionWhat(x)}) (${RECORDED_BY_APP})`);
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

/**
 * Who they are: name, the goal from their call (until they have a goal page), time zone, quiet hours. #311: once
 * they've committed the sheet keeps only what's live: no settled time zone, and quiet hours only when they're in
 * play. `full` (the founders' console) keeps them all.
 */
function themLines(s: CoachState, full: boolean): string[] {
  const t = s.tester;
  const lines = [`First text from this tester: ${s.isFirstText ? "yes" : "no"}`, `Their local time: ${localTime(s.now, t.timeZone)}`, `Name: ${t.name ?? "not given yet"}`];
  // #445: what they've agreed to is the accountability state; before that, the goal a founder picked on their call.
  if (t.phase !== "active" && s.goal) lines.push(`Goal picked on their call: ${s.goal.title}`);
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
  return lines;
}

/** #445: today, its steps with their verdicts, logs and proof files, the proof they sent, and the reflection on a kept step. */
function todayLines(s: CoachState): string[] {
  const lines = [`Today: ${dayName(s.today)}.`];
  for (const st of s.steps) {
    const logs = st.logs.length
      ? st.logs.map((l) => `${l.ref} "${l.text}"${l.amount ? ` (${l.amount})` : ""}${l.proofFile ? `, proof file ${l.proofFile}` : ""}`).join("; ")
      : "none yet";
    lines.push(`${st.date === s.today ? "Today's step" : "This week's step"} [${st.ref}]: "${st.text}". Verdict: ${st.verdict ? VERDICT_LABELS[st.verdict] : "not judged yet"}. Logs: ${logs}.`);
  }
  if (s.committed) lines.push(s.proof.today > 0 ? `Proof sent today: ${s.proof.today}.` : "No photo, screenshot, voice note, video or document from them today.");
  const r = s.reflection;
  if (r) lines.push(`Reflection on [${r.step.ref}]: ${r.saved ? `"${r.saved}"` : "none saved yet"}.${r.open ? " The reflection is still open." : CLOSED[r.closedBy!]}`);
  for (const slip of s.slips) lines.push(`Missed in a row: ${slip.missesInARow} on "${slip.commitment}" [${slip.commitmentRef}].`);
  return lines;
}

/** #211: why a reflection is no longer open, as a fact. */
const CLOSED: Record<ReflectionClose, string> = {
  landed: " The reflection has landed.",
  quiet: " The reflection has closed: they went quiet for a while after your last text.",
  started: " The reflection has closed: you've texted them since.",
};

/** #78, #445: on Sundays, the week the look-back reads: its verdicts, what they logged, and the lessons saved. */
function weekLines(s: CoachState): string[] {
  const w = s.week;
  if (!w) return [];
  const recap = w.recappedNow || (s.nudgeMoment === "lookback" && !w.recapped) ? "in this text" : w.recapped ? "given today (in conversation or its own text)" : "not given yet";
  const logged = w.logs.map((l) => `- ${label(weekdayOf(l.date)).slice(0, 3)}: ${l.text}${l.amount ? ` (${l.amount})` : ""}`);
  return [
    [
      `WEEK LOOK-BACK, ${dayName(w.from)} to today. Recap: ${recap}.`,
      // #103: a recap said "5 done in full, each with a voice recap" in a week with a miss; these numbers are the only count.
      `This week's steps: ${tally(w)}, today included.`,
      `Logged this week:\n${logged.join("\n") || "- nothing yet"}`,
      `Lessons saved this week:\n${w.takeaways.map((t) => `- ${t}`).join("\n") || "- none yet"}`,
    ].join("\n"),
  ];
}

/** Open threads: the team's notes and requests, and next steps (spec #9, #10). */
function threadLines(s: CoachState): string[] {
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
  if (!s.committed) return lines;

  // #434: a reply or the morning text raises it, from the team's reasoning as well as the proposal.
  if (!s.nudgeMoment || morningText(s.nudgeMoment)) {
    for (const x of raisable(s)) lines.push(`Next step the team approved, not raised yet ${ref(x.id)} (${suggestionWhat(x)}).${x.reasoning ? ` The team's reasoning: ${x.reasoning}` : ""}`);
  }
  // #445: a yes that changes what they agreed to goes through the commitment and rhythm tools, with their quoted yes.
  for (const x of s.suggestions.filter(awaitingAnswer)) lines.push(`Next step you raised ${ref(x.id)} (${suggestionWhat(x)}), waiting on their answer.`);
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
    ...(t.phase === "active" ? [...todayLines(s), ...weekLines(s)] : []),
    ...threadLines(s),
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
    "Onboarding call: on (a founder has confirmed their call; nothing is agreed by text yet, so their yes to your summary is what starts it)",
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
