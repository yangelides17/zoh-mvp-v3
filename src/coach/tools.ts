import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, gte, max, sql } from "drizzle-orm";
import { recordRecapInConversation } from "./week.js";
import { z } from "zod";
import type { Db } from "../db/client.js";
import {
  CHANGE_KINDS,
  messages,
  MIN_DAYS_PER_WEEK,
  pauses,
  planInputs,
  PLAN_ADJUST,
  plans,
  PROOF_METHODS,
  scheduleEntries,
  stepDays,
  ANSWER_STATUSES,
  SUGGESTION_KINDS,
  suggestions,
  TAKEAWAY_EVIDENCE,
  takeaways,
  WEEKDAYS,
  type NewStepDay,
  type Plan,
  type PlanChanges,
  type PlanInput,
  type StepDay,
  type Suggestion,
  type Tester,
} from "../db/schema.js";
import { alertFeedback, alertRestart, raiseAlert, saveFlag } from "../console/alerts.js";
import { endPause, startPause } from "../testers/pauses.js";
import { claimRequest, closeRequest, doneLine, findRequest, recordAnswer } from "../console/requests.js";
import { alertAnswer } from "../console/suggestions.js";
import { optOut } from "../testers/commands.js";
import { agreeNextStep, endHold } from "../onboarding/call.js";
import { goalMetrics, setFocusGoal } from "../testers/goals.js";
import {
  approvedKind,
  approvedProposal,
  awaitingAnswer,
  DECLINE_QUIET_DAYS,
  findSuggestion,
  MILESTONES,
  readyToRaise,
  stillOpen,
  suggestionRef,
} from "./next-steps.js";
import { onTesterClock } from "../testers/clock.js";
import { NAME_MAX, updateTester } from "../testers/testers.js";
import { addDays, CHECKIN_LEAD_MS, quietNow, quietOn, serviceDate, weekdayOf, type QuietClock, localClock, zonedTime } from "../time.js";
import { isStepDay, nextStepDay, onItCounts, stepInstant } from "../tracker/plan.js";
import { LOOKBACK_KIND } from "../schedule/moments.js";
import { withDaySteps } from "../tracker/quiet.js";
import { dayStep, describeDays, insideQuietHours, loadDaySummary, localDate, PLAN_FIELDS, PLAN_KEYS, TEXT_PROOF, type CoachState } from "./state.js";
import { DESIGN_STEP_CHARS, DESIGN_WHY_CHARS, hasDesignFor, hasPlanDesignOn, noteSaved } from "./designs.js";
import { needsForDays, ruleMatchesDay, validWindow, loadStepSchedule } from "../schedule/needs.js";
import { plannedLabel } from "../schedule/planned.js";
import { SAVES_HELD } from "./gaps.js";
import { addEntry as addScheduleEntry, addRule as addScheduleRule, cancelEntry as cancelScheduleEntry, changeEntry as changeScheduleEntry, changeRule as changeScheduleRule, startRule as startScheduleRule, stopRule as stopScheduleRule, pendingEntries as schedulePendingEntries, rulesWithKeys } from "../schedule/store.js";

export const OFF_LIST_GOAL_FLAG = "off_list_goal";
export const GOAL_SWITCH_FLAG = "goal_switch";
export const PROOF_PATTERN_FLAG = "proof_pattern";
/** They asked for fewer texts or less pushing (Metrics, #13): counted with pauses as back-off requests. */
export const BACK_OFF_FLAG = "back_off";

const text = (max: number) => z.string().trim().min(1).max(max);
/** #157: an optional line left empty ("") is simply not given, rather than failing the whole save. */
const optionalText = (max: number) => z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), text(max).optional());
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24-hour "HH:MM"');

/** Plan fields; every one optional, merged onto the draft (or the locked plan, for change_plan). */
const planFields = {
  destination: z.string().trim().max(200).optional(),
  setup_step: z.string().trim().max(200).optional(),
  step: text(300).optional(),
  place: z.string().trim().max(120).optional(),
  time: clock.optional(),
  days: z.array(z.enum(WEEKDAYS)).min(1).max(7).optional(),
  proof: z.enum(PROOF_METHODS).optional(),
  proof_note: z.string().trim().max(120).optional(),
  reason: text(200).optional(),
  minutes: z.number().int().min(0).max(600).optional(),
};

/** #314: recall is gone, so a lesson is saved as explained or applied; old "recalled" rows stay as they are. */
const SAVED_EVIDENCE = ["explained", "applied"] as const satisfies readonly (typeof TAKEAWAY_EVIDENCE)[number][];

const schemas = {
  save_name: z.object({ name: text(NAME_MAX) }).strict(),
  choose_goal: z
    .object({
      slug: text(40),
      description: text(200).optional(),
      accepted: z.boolean().optional(),
    })
    .strict(),
  save_plan_inputs: z
    .object(Object.fromEntries(PLAN_KEYS.map((k) => [k, text(300).optional()])) as Record<
      (typeof PLAN_KEYS)[number],
      z.ZodOptional<z.ZodString>
    >)
    .strict(),
  set_time_zone: z.object({ city: text(80), time_zone: text(60) }).strict(),
  set_quiet_hours: z.object({ start: clock, end: clock }).strict(),
  keep_quiet_hours: z.object({}).strict(),
  opt_out: z.object({}).strict(),
  pause_texts: z
    .object({ reason: text(200), back_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use "YYYY-MM-DD"').optional() })
    .strict(),
  resume_texts: z.object({}).strict(),
  restart_coaching: z.object({}).strict(),
  send_feedback: z.object({ feedback: text(1000) }).strict(),
  flag_back_off: z.object({ reason: text(300) }).strict(),
  propose_plan: z.object(planFields).strict(),
  lock_plan: z.object({ commitment: text(200), start: z.enum(["today", "tomorrow"]) }).strict(),
  change_plan: z
    .object({
      ...planFields,
      kind: z.enum(CHANGE_KINDS).optional(),
      until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use "YYYY-MM-DD"').optional(),
      asked: text(300).optional(),
      shown: text(400).optional(),
      suggestion: text(40).optional(),
    })
    .strict(),
  switch_goal: z.object({ slug: text(40), reason: text(300), suggestion: text(40).optional() }).strict(),
  suggest_next_step: z
    .object({
      kind: z.enum(SUGGESTION_KINDS),
      asked_by: z.enum(["coach", "tester"]),
      proposal: text(300),
      reasoning: text(500),
      new_goal: text(40).optional(),
      unsure: text(300).optional(),
    })
    .strict(),
  record_next_step: z.object({ suggestion: text(40), outcome: z.enum(["delivered", "declined"]) }).strict(),
  mark_step_done: z
    .object({
      how: z.enum(["full", "reduced"]),
      proof: z.enum(["clear", "plausible"]),
      seen: text(200),
      note: z.string().trim().max(200).optional(),
      day: z.enum(["today", "yesterday"]).optional(),
      dated: text(60).optional(),
      text_proof: z.boolean().optional(),
    })
    .strict(),
  proof_unclear: z.object({ verdict: z.enum(["unclear", "doesnt_match"]), seen: text(200) }).strict(),
  mark_missed: z.object({ note: z.string().trim().max(200).optional() }).strict(),
  flag_proof_pattern: z.object({ reason: text(300) }).strict(),
  mark_on_it: z.object({}).strict(),
  mark_agreed: z.object({ day: z.enum(["today", "next"]).optional() }).strict(),
  move_today: z.object({ time: clock }).strict(),
  set_today_step: z
    .object({
      // #393: as long as the step designer may write them, so a design is never turned down for its length.
      step: text(DESIGN_STEP_CHARS),
      kind: z.enum(["same", "easier", "harder"]),
      minutes: z.number().int().min(1).max(600).optional(),
      proof: z.string().trim().max(160).optional(),
      day: z.enum(["today", "next"]).optional(),
      agreed: z.boolean().optional(),
      asked: text(300).optional(),
      reason: text(DESIGN_WHY_CHARS).optional(),
    })
    .strict(),
  save_reflection: z
    .object({
      summary: text(300),
      how_it_went: z.boolean(),
      in_the_way: optionalText(200),
      went_well: optionalText(200),
      differently: optionalText(200),
      can_do: optionalText(200),
      gaps: optionalText(200),
      take: text(300),
      day: z.enum(["today", "yesterday"]).optional(),
      landed: optionalText(200),
      exit: optionalText(200),
    })
    .strict(),
  save_takeaway: z.object({ text: text(200), evidence: z.enum(SAVED_EVIDENCE) }).strict(),
  record_week_recap: z.object({}).strict(),
  mark_request_done: z.object({ request: text(40) }).strict(),
  record_team_answer: z.object({ question: text(40), outcome: z.enum(ANSWER_STATUSES), answer: optionalText(500) }).strict(),
  manage_schedule: z.object({
    action: z.enum(["create_reminder", "create_rule", "list", "change", "cancel", "stop_rule", "start_rule"]),
    due_at: z.string().optional(),
    purpose: text(300).optional(),
    why: text(300).optional(),
    title: text(200).optional(),
    guidance: text(500).optional(),
    days: z.any().optional(), // string or string[]
    window: z.object({ from: z.string(), to: z.string() }).optional(),
    entry_id: text(40).optional(),
    rule_id: text(40).optional(),
    new_due_at: z.string().optional(),
    new_purpose: text(300).optional(),
    reason: text(300).optional(),
    // #443: link to a step or commitment so the wake-up counts toward needs
    step_id: text(40).optional(),
    commitment_id: text(40).optional(),
  }).strict(), // #366: a misnamed field is refused back to ZOH, never dropped without a word
  request_replan: z.object({ reason: text(500) }),
  // #443: accountability tools
  make_commitment: z.object({ goal_page_id: text(40), text: text(500), quoted_yes: text(500), source_message: text(40) }).strict(),
  change_commitment: z.object({ commitment_id: text(40), text: text(500), quoted_yes: text(500), source_message: text(40) }).strict(),
  make_rhythm: z.object({
    goal_page_id: text(40), text: text(500), serves_commitments: z.array(text(40)).min(1),
    quoted_yes: text(500), source_message: text(40), until: text(10).optional(), streak_choice: z.enum(["carry", "restart"]).optional(),
  }).strict(),
  change_rhythm: z.object({
    rhythm_id: text(40), text: text(500), serves_commitments: z.array(text(40)).optional(),
    quoted_yes: text(500), source_message: text(40), until: text(10).optional(),
    streak_choice: z.enum(["carry", "restart"]).optional(), streak_reason: text(300).optional(),
  }).strict(),
  pause_accountability: z.object({ target: text(40), source_message: text(40), reason: text(300).optional() }).strict(),
  resume_accountability: z.object({ target: text(40), source_message: text(40) }).strict(),
  add_log: z.object({
    source_message: text(40), step: text(40).optional(), milestone: text(40).optional(),
    amount_value: text(40).optional(), amount_label: text(80).optional(), as_of: text(10).optional(),
    proof_file: text(40).optional(),
  }).strict(),
  judge_step: z.object({
    step: text(40), verdict: z.enum(["kept", "partly_kept", "missed", "excused"]),
    reason: text(500), log_ids: z.array(text(40)).optional(),
    rhythm_quote: text(300).optional(),
    constraint_break_notes: text(300).optional(), source_message: text(40).optional(),
  }).strict(),
  accept_goal_proposal: z.object({ proposal_id: text(40) }).strict(),
  decline_goal_proposal: z.object({ proposal_id: text(40) }).strict(),
};

export type ToolName = keyof typeof schemas;

/** #443: old plan/step tools removed in this layer. The switch cases stay as dead code until layer 5 deletes them. */
const RETIRED_TOOLS = new Set([
  "choose_goal", "save_plan_inputs", "propose_plan", "lock_plan", "change_plan",
  "switch_goal", "suggest_next_step", "record_next_step", "mark_step_done",
  "mark_missed", "mark_on_it", "move_today", "set_today_step",
]);

/** What the model sees. Descriptions are part of the instructions: keep them short. */
export const TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: "save_name",
    description: "Save their first name whenever they mention it, so you can use it.",
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "choose_goal",
    description:
      "Save the goal they picked, by its slug from the state block. An off-list ask you narrowed into a starter is that starter. something_else is for a goal no starter fits: accept it when you can coach it and check it daily; a declined one is saved for the founders and no goal is set.",
    input_schema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        description: { type: "string", description: "something_else only: what they want, in a few words" },
        accepted: { type: "boolean", description: "something_else only: whether you'll coach it" },
      },
      required: ["slug"],
    },
  },
  {
    name: "save_plan_inputs",
    description:
      'Save their answers to what their plan needs, short and in their words. Pass everything they said at once, only keys their goal uses, and only answers concrete enough to plan from: "when" needs a time of day ("7:30", "after dinner"), because "night" or "mornings" can\'t set a step time.',
    input_schema: {
      type: "object",
      properties: {
        what: { type: "string" },
        where: { type: "string" },
        when: { type: "string" },
        how_long: { type: "string" },
        tracks_with: { type: "string", description: 'An app, wearable, journal…, or "doesn\'t track it"' },
      },
    },
  },
  {
    name: "set_time_zone",
    description:
      "Save their city and its IANA time zone (e.g. America/Denver) once they tell you, so texts reach them at the right hour. Only when the state says their time zone is possibly outside Eastern: it's asked before the plan is shown, not asked during onboarding (it comes before their plan), and if they won't say, the guess stands.",
    input_schema: {
      type: "object",
      properties: { city: { type: "string" }, time_zone: { type: "string" } },
      required: ["city", "time_zone"],
    },
  },
  {
    name: "set_quiet_hours",
    description:
      'Set when ZOH doesn\'t start texts, local 24-hour "HH:MM": when they ask for quiet hours ("don\'t text me after 10"), or say yes to moving the ones they chose around their step time. Default quiet hours already fit the step, so this is only for hours they choose.',
    input_schema: {
      type: "object",
      properties: { start: { type: "string" }, end: { type: "string" } },
      required: ["start", "end"],
    },
  },
  {
    name: "keep_quiet_hours",
    description: "They said no to moving the quiet hours they chose around their step time: keeps them, and you won't ask about that time again, since they've answered.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "opt_out",
    description:
      'They want ZOH to stop texting them for good ("leave me alone", "I\'m done with this"); a break with an end ("till Monday") is a pause. It stops them, and the app sends the confirmation. Thank them sincerely and let them go, because stopping is their call.',
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "pause_texts",
    description:
      "A break from your texts, not quitting. First ask what's going on, like a friend. A real reason (sick, travel, family, a crunch week): agree in one line and pause. A weak one (\"just not feeling it\"): push back once, warmly, with a smaller step, since a smaller step often keeps them going; if they still want it, accept gracefully and pause, never a second push or guilt. \"Can't do it today\" is a slip, not a pause. While paused you start no texts and answer as usual.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why, in a few words" },
        back_on: { type: "string", description: 'Their local date they\'ll be back, "YYYY-MM-DD", only if they said' },
      },
      required: ["reason"],
    },
  },
  {
    name: "resume_texts",
    description: 'They\'re back from a pause ("I\'m back", "let\'s go again"): your texts start again.',
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "restart_coaching",
    description:
      'A stop is their call: while stopped (the state says so), a text from them gets an answer and no coaching (no step, proof or check-in asks). Ask once, warmly, if they want to pick their goal back up; once asked, just answer, with no new offer, invite or mention of their goal or step. Call this only on a clear yes to starting again ("yes", "let\'s go", "I want to start again"); never on a hi, a maybe or a question. Your texts start again on the same plan.',
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "send_feedback",
    description:
      'Feedback meant for the team ("feedback: ...", "tell the team ..."): passes it to the founders in their words. Then acknowledge what they said in your own words, thank them and say the team\'s on it, with no promise of a change, since what changes is the team\'s call.',
    input_schema: { type: "object", properties: { feedback: { type: "string" } }, required: ["feedback"] },
  },
  {
    name: "flag_back_off",
    description:
      "A note for the founders, once per ask, when they ask for fewer texts or less pushing (not a pause, a miss or a new quiet-hours time), so the team sees it. It's saved only; nobody is told. Then do what they asked: less pushing is a style request (save_preference); fewer texts you change or stop with manage_schedule, and tell them what changed.",
    input_schema: { type: "object", properties: { reason: { type: "string", description: "What they asked, in a few words" } }, required: ["reason"] },
  },
  {
    name: "propose_plan",
    description:
      "Save the plan you're showing them as the draft. The first time, give every field; for a revision, only the fields that change (an empty setup_step removes it).",
    input_schema: { type: "object", properties: planProperties() },
  },
  {
    name: "lock_plan",
    description: "Lock the draft once they clearly commit: it starts their plan.",
    input_schema: {
      type: "object",
      properties: {
        commitment: { type: "string", description: 'Their words from their latest text, exactly as written ("I\'m in"), so the commitment is theirs' },
        start: { type: "string", enum: ["today", "tomorrow"], description: "Day 1" },
      },
      required: ["commitment", "start"],
    },
  },
  {
    name: "change_plan",
    description:
      "After the plan is locked, save a change they agreed to as a new version. Only the fields that change.",
    input_schema: {
      type: "object",
      properties: {
        ...planProperties(),
        kind: {
          type: "string",
          enum: [...CHANGE_KINDS],
          description: "deepen: same activity, more of it (streak goes on). upgrade: a different or harder activity (a new streak starts). other (default): time, days, proof, lighter",
        },
        until: { type: "string", description: 'Only for a lighter plan for a short stretch (a trip, a rough week): its last day, "YYYY-MM-DD"; then the plan before it comes back' },
        asked: { type: "string", description: "deepen or upgrade they asked for: their words from their latest text, exactly" },
        shown: { type: "string", description: "deepen or upgrade: the new version as your last text gave it, exactly (they've seen it and said yes)" },
        suggestion: { type: "string", description: "An approved next step they just agreed to: its id from the state (its kind applies)" },
      },
    },
  },
  {
    name: "switch_goal",
    description:
      "Switch them to another starting goal, by slug, only for a real reason, since a new goal starts a new streak; reason in their words. With suggestion (an approved new focus they agreed to), it replaces their goal (the old one is dropped, its streak kept as it was).",
    input_schema: {
      type: "object",
      properties: { slug: { type: "string" }, reason: { type: "string" }, suggestion: { type: "string", description: "Its id from the state" } },
      required: ["slug", "reason"],
    },
  },
  {
    name: "suggest_next_step",
    description:
      "A big move on their focus goal, for the team to decide, so it's never said to them. asked_by coach: a new focus goal you think they're ready for (new_focus); a harder step is yours to set (set_today_step). asked_by tester: they asked for a new goal on top (new_focus).",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...SUGGESTION_KINDS], description: "deepen: more of the same; upgrade: a different or harder activity; new_focus: a new goal" },
        asked_by: { type: "string", enum: ["coach", "tester"] },
        proposal: { type: "string", description: "What the step would be, specific (\"15 pages a night\")" },
        reasoning: { type: "string", description: "Why now (coach), or their words (tester)" },
        new_goal: { type: "string", description: "new_focus only: the goal's slug" },
        unsure: { type: "string", description: "What you can't tell (deepen or upgrade, change or add): the team decides" },
      },
      required: ["kind", "asked_by", "proposal", "reasoning"],
    },
  },
  {
    name: "record_next_step",
    description:
      "An approved next step from the state, so the team knows: delivered once you raise it with them; declined when they say no (nothing changes; not raised again for a week). A yes goes through change_plan or switch_goal with its id.",
    input_schema: {
      type: "object",
      properties: { suggestion: { type: "string" }, outcome: { type: "string", enum: ["delivered", "declined"] } },
      required: ["suggestion", "outcome"],
    },
  },

  {
    name: "mark_step_done",
    description:
      "The step is done and the proof shows it, so the day counts: their photo, screenshot, voice note, video or document, or, for a step whose output is writing (an email, a draft, a plan), that writing in their text. Words about doing it aren't proof, because a check mark means it was seen.",
    input_schema: {
      type: "object",
      properties: {
        how: { type: "string", enum: ["full", "reduced"], description: "reduced: a smaller version" },
        proof: { type: "string", enum: ["clear", "plausible"], description: "plausible: fits, can't be 100% sure" },
        seen: { type: "string", description: "What the proof shows, in a line; for their writing, a short quote of it, word for word" },
        note: { type: "string", description: "What they did, in a few words" },
        day: { type: "string", enum: ["today", "yesterday"], description: "yesterday only for proof clearly from yesterday" },
        dated: { type: "string", description: "Yesterday's proof: the date you see on it (their writing needs none)" },
        text_proof: { type: "boolean", description: "Their writing in the text is the proof" },
      },
      required: ["how", "proof", "seen"],
    },
  },
  {
    name: "proof_unclear",
    description:
      "Their proof doesn't show the step yet, so the day stays open: unclear (can't tell, blurry, doesn't mention it) or doesnt_match (shows something else).",
    input_schema: {
      type: "object",
      properties: { verdict: { type: "string", enum: ["unclear", "doesnt_match"] }, seen: { type: "string", description: "What it shows, in a line" } },
      required: ["verdict", "seen"],
    },
  },
  {
    name: "mark_missed",
    description:
      "Today's step won't have proof (\"did it but forgot the pic\" and nothing else they can send): today is a miss. Proof later today still turns it into done.",
    input_schema: { type: "object", properties: { note: { type: "string" } } },
  },
  {
    name: "flag_proof_pattern",
    description:
      "For the founders, rarely: they keep sending unclear or mismatched proof over several days and it looks like gaming the system, which is the team's to handle. Saved only; nobody is told.",
    input_schema: { type: "object", properties: { reason: { type: "string", description: "What keeps happening" } }, required: ["reason"] },
  },
  {
    name: "mark_on_it",
    description:
      'They are starting today\'s step now or within the hour ("heading to the gym now"). A yes or "still in" is mark_agreed, and chatting or a question is neither, since on it means underway.',
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "mark_agreed",
    description:
      'They said yes to today\'s step, even a plain yes to the kickoff ("yes! I\'m in", "yep, 7 tonight"), or to the next step day\'s once shown (day next); a yes to something else isn\'t this. That step is then settled (the state says so), so you needn\'t ask again.',
    input_schema: { type: "object", properties: { day: { type: "string", enum: ["today", "next"] } } },
  },
  {
    name: "move_today",
    description:
      "They'll do today's step at another time, today only (also a one-off day-1 time right after lock_plan). Take the time from their latest texts: a time from an earlier day was for that day.",
    input_schema: { type: "object", properties: { time: { type: "string", description: 'Local 24-hour "HH:MM"' } }, required: ["time"] },
  },
  {
    name: "set_today_step",
    description:
      "Save the day's step once you give it, fully defined and as you said it, so what they're held to is what you told them. A set step holds for the day, because a step that keeps changing is hard to commit to.",
    input_schema: {
      type: "object",
      properties: {
        step: { type: "string", description: "What, where when it matters, when, how long" },
        kind: { type: "string", enum: ["same", "easier", "harder"], description: "Vs. the step before (a multi-day piece too): same (incl. a new angle or a setup milestone), easier (smaller or lighter), harder (more, longer, or a new challenge)" },
        minutes: { type: "integer", description: "That day's length, only if not the plan's" },
        proof: { type: "string", description: 'That day\'s proof, only if not the plan\'s ("a screenshot of the membership")' },
        day: { type: "string", enum: ["today", "next"], description: "next: the next step day's (rest days skipped), proposed once today's reflection has landed" },
        agreed: { type: "boolean", description: "They said yes to it" },
        asked: { type: "string", description: "To replace a set step: their words asking to change it, exactly" },
        reason: { type: "string", description: "Why this step, in a line: what they said that shaped it" },
      },
      required: ["step", "kind"],
    },
  },
  {
    name: "save_reflection",
    description:
      "How the step went, from what they told you, because their next steps are chosen from it. Call again as the talk deepens: it replaces what you saved. Only what has something behind it (a reason, a moment, an example) counts; a label alone (\"fine\", \"it went well\") is your cue to ask what's behind it. An idea for tomorrow fits none of the fields: ask about it.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "How it went, in one line, in their words where you can" },
        how_it_went: { type: "boolean", description: "You know how it went for them (how it felt and why, how hard, effort or time, room for more); a lesson alone isn't that" },
        in_the_way: { type: "string", description: "What got in the way, if they said" },
        went_well: { type: "string", description: "What went well and what made it work" },
        differently: { type: "string", description: "What they'd do differently, in their words" },
        can_do: { type: "string", description: "What this step shows they can now do" },
        gaps: { type: "string", description: "What's still shaky, a later step's next challenge, never a weakness. can_do and gaps only from the proof and their words, never guessed, since next steps build on them" },
        take: { type: "string", description: "Your candid take for the founders in 1 to 2 sentences (\"Did the full step, found it easy, wants more.\"); they never see it" },
        day: { type: "string", enum: ["today", "yesterday"], description: "yesterday: for yesterday's step" },
        landed: { type: "string", description: "Once it has done its job (you could say how it went, why, and what they're taking from it): what you now understand, in a line" },
        exit: { type: "string", description: "Instead of landed, when they're rushed or done: their words wanting to wrap up" },
      },
      required: ["summary", "how_it_went", "take"],
    },
  },
  {
    name: "save_takeaway",
    description: 'A lesson from a step, in one line ("slow enough to talk is the right pace"), once it\'s clear, so later steps build on it.',
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        evidence: { type: "string", enum: [...SAVED_EVIDENCE], description: "explained: they put it in their own words; applied: they used it in a step" },
      },
      required: ["text", "evidence"],
    },
  },
  {
    name: "record_week_recap",
    description: "Sundays: you gave the week's recap (WEEK LOOK-BACK) in this reply, so no recap text goes out later today.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "mark_request_done",
    description: "A FROM THE TEAM request (by its id) that this text carries. Call it in the reply that does it, never before, because marking it tells the team it's done.",
    input_schema: { type: "object", properties: { request: { type: "string" } }, required: ["request"] },
  },
  {
    name: "record_team_answer",
    description:
      "The team is waiting on a FROM THE TEAM question (by its id) you already asked: in the reply to their text about it, answered (answer: theirs, close to their words) or dodged (they talked past it). A team question is asked once, then listened for, never chased, since the answer is something the team wants, not something they owe.",
    input_schema: {
      type: "object",
      properties: { question: { type: "string" }, outcome: { type: "string", enum: [...ANSWER_STATUSES] }, answer: { type: "string" } },
      required: ["question", "outcome"],
    },
  },
  // #443: accountability tools
  { name: "make_commitment", description: "Create a commitment under a goal. Requires the person's quoted yes from a recent message.", input_schema: { type: "object", properties: { goal_page_id: { type: "string", description: "p: ref" }, text: { type: "string" }, quoted_yes: { type: "string", description: "Their exact words agreeing" }, source_message: { type: "string", description: "m: ref of that message" } }, required: ["goal_page_id", "text", "quoted_yes", "source_message"] } },
  { name: "change_commitment", description: "New version of a commitment (new wording, same route). Needs a fresh quoted yes.", input_schema: { type: "object", properties: { commitment_id: { type: "string", description: "e: ref" }, text: { type: "string" }, quoted_yes: { type: "string" }, source_message: { type: "string", description: "m: ref" } }, required: ["commitment_id", "text", "quoted_yes", "source_message"] } },
  { name: "make_rhythm", description: "Create a rhythm (when and how often) serving one or more commitments. Needs quoted yes.", input_schema: { type: "object", properties: { goal_page_id: { type: "string" }, text: { type: "string" }, serves_commitments: { type: "array", items: { type: "string" }, description: "e: refs of commitments" }, quoted_yes: { type: "string" }, source_message: { type: "string" }, until: { type: "string", description: "YYYY-MM-DD for temporary rhythm" }, streak_choice: { type: "string", enum: ["carry", "restart"] } }, required: ["goal_page_id", "text", "serves_commitments", "quoted_yes", "source_message"] } },
  { name: "change_rhythm", description: "New version of a rhythm. Needs a fresh quoted yes. streak_choice: carry (keep streak) or restart.", input_schema: { type: "object", properties: { rhythm_id: { type: "string" }, text: { type: "string" }, serves_commitments: { type: "array", items: { type: "string" } }, quoted_yes: { type: "string" }, source_message: { type: "string" }, until: { type: "string" }, streak_choice: { type: "string", enum: ["carry", "restart"] }, streak_reason: { type: "string" } }, required: ["rhythm_id", "text", "quoted_yes", "source_message"] } },
  { name: "pause_accountability", description: "Pause a commitment or rhythm (the person asked). No steps designed, needs frozen, streak frozen.", input_schema: { type: "object", properties: { target: { type: "string", description: "e: ref" }, source_message: { type: "string", description: "m: ref of their message asking" }, reason: { type: "string" } }, required: ["target", "source_message"] } },
  { name: "resume_accountability", description: "Resume a paused commitment or rhythm. Triggers a review run.", input_schema: { type: "object", properties: { target: { type: "string", description: "e: ref" }, source_message: { type: "string", description: "m: ref" } }, required: ["target", "source_message"] } },
  { name: "add_log", description: "Record what happened (evidence, progress, proof). Link to a step when one exists; milestone inherited from the step. Extras without a link are accepted with a warning.", input_schema: { type: "object", properties: { source_message: { type: "string", description: "m: ref of their message with the evidence" }, step: { type: "string", description: "e: ref of the step" }, milestone: { type: "string", description: "e: ref (inherited from step if linked)" }, amount_value: { type: "string" }, amount_label: { type: "string", description: "e.g. 'modules', 'km', 'minutes'" }, as_of: { type: "string", description: "YYYY-MM-DD for late proof" }, proof_file: { type: "string", description: "f: ref" } }, required: ["source_message"] } },
  { name: "judge_step", description: "Judge a step: kept, partly_kept, missed, or excused. Kept and partly_kept need a log, and excused needs the rhythm's exception text (rhythm_quote) or a message from the person (source_message), because a verdict has to rest on what they agreed or sent.", input_schema: { type: "object", properties: { step: { type: "string", description: "e: ref" }, verdict: { type: "string", enum: ["kept", "partly_kept", "missed", "excused"] }, reason: { type: "string" }, log_ids: { type: "array", items: { type: "string" } }, rhythm_quote: { type: "string", description: "The rhythm's own words the verdict relies on, copied exactly so code can check them" }, constraint_break_notes: { type: "string" }, source_message: { type: "string", description: "m: ref" } }, required: ["step", "verdict", "reason"] } },
  { name: "accept_goal_proposal", description: "Accept a goal proposal from the planning pass. Create the goal page and commitment next.", input_schema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  { name: "decline_goal_proposal", description: "Decline a goal proposal — the signal didn't warrant a goal.", input_schema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
].filter((t) => !RETIRED_TOOLS.has(t.name)) as Anthropic.Tool[];

export function planProperties(): Record<string, unknown> {
  return {
    destination: { type: "string", description: 'Where they\'re headed: a near goal, about 3 to 7 steps out ("jog 5 minutes straight by Sunday"); empty removes it' },
    setup_step: { type: "string", description: "One-time step for day 1, only when it helps" },
    step: { type: "string", description: "Day 1's step: what, how much, where when it matters, specific enough to just do" },
    place: { type: "string" },
    time: { type: "string", description: 'Local 24-hour "HH:MM"' },
    days: { type: "array", items: { type: "string", enum: [...WEEKDAYS] }, description: `At least ${MIN_DAYS_PER_WEEK}` },
    proof: { type: "string", enum: [...PROOF_METHODS] },
    proof_note: { type: "string", description: 'Which one ("Whoop strain screenshot")' },
    reason: { type: "string", description: "One line on why this plan" },
    minutes: { type: "integer", description: "Step length, in minutes" },
  };
}

export type ToolResult = { ok: true; message: string; tester: Tester; optedOut?: boolean } | { ok: false; error: string };

/**
 * Validates and runs one tool call against the current state. Never throws for bad input:
 * the model gets the error back and can fix its call.
 */
export async function runTool(db: Db, state: CoachState, name: string, rawInput: unknown, at: Date, ctx?: { onPlanChange?: (db: Db, testerId: string, now: Date) => Promise<void>; replan?: (tester: Tester, now: Date) => void; designer?: boolean; scheduleHook?: import("../memory/store.js").ScheduleHook; checker?: import("../claude/replier.js").ClaudeModel }): Promise<ToolResult> {
  if (!(name in schemas)) return { ok: false, error: `Unknown tool "${name}"` };
  const parsed = schemas[name as ToolName].safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
  }
  const input = parsed.data;
  const tester = state.tester;
  // #344: the sheet this works from has a hole where their goal, plan, step record or proof should be: a save made
  // from it could overwrite what's really there, so nothing runs and ZOH is told plainly.
  if (state.savesHeld) return { ok: false, error: SAVES_HELD };

  switch (name as ToolName) {
    case "save_name": {
      const { name: first } = input as z.infer<typeof schemas.save_name>;
      return saved(await updateTester(db, tester.id, { name: first }), quietly(`name = ${first}`));
    }

    case "choose_goal": {
      const { slug, description, accepted } = input as z.infer<typeof schemas.choose_goal>;
      if (tester.phase !== "onboarding") return { ok: false, error: "The goal is set; changing it comes with the plan." };
      const goal = state.goals.find((g) => g.slug === slug);
      if (!goal) return { ok: false, error: `Unknown goal "${slug}". Use one of: ${state.goals.map((g) => g.slug).join(", ")}` };
      if (slug === "something_else") {
        if (!description || accepted === undefined) {
          return { ok: false, error: "something_else needs a description and accepted (true or false)" };
        }
        if (!accepted) {
          await saveFlag(db, tester.id, OFF_LIST_GOAL_FLAG, description, onTesterClock(tester, at));
          return saved(tester, `Declined and saved for the founders: ${description}. No goal set.`);
        }
      } else if (description !== undefined || accepted !== undefined) {
        return { ok: false, error: "description and accepted are only for something_else" };
      }
      await upsertPlanInputs(db, tester.id, slug, {}, description ? { goal_description: description } : undefined);
      await setFocusGoal(db, tester.id, slug, at, "remove");
      return saved(await updateTester(db, tester.id, { goalSlug: slug }), quietly(`goal = ${goal.title}`));
    }

    case "save_plan_inputs": {
      const answers = input as z.infer<typeof schemas.save_plan_inputs>;
      const keys = PLAN_KEYS.filter((k) => answers[k] !== undefined);
      if (!state.goal) return { ok: false, error: "Choose a goal first." };
      if (keys.length === 0) return { ok: false, error: "Give at least one answer." };
      const applicable = state.goal.planQuestions.map((q) => q.key);
      const wrong = keys.filter((k) => !applicable.includes(k));
      if (wrong.length) {
        return { ok: false, error: `${wrong.join(", ")} doesn't apply to ${state.goal.title}. It uses: ${applicable.join(", ")}` };
      }
      const values: Partial<PlanInput> = {};
      for (const k of keys) values[PLAN_FIELDS[k]] = answers[k];
      await upsertPlanInputs(db, tester.id, state.goal.slug, values);
      return saved(tester, quietly(keys.map((k) => `${k} = ${answers[k]}`).join("; ")));
    }

    case "set_time_zone": {
      const { city, time_zone } = input as z.infer<typeof schemas.set_time_zone>;
      if (tester.timeZoneStatus !== "needs_city") {
        return { ok: false, error: "Their time zone is already known; don't change it." };
      }
      if (!isTimeZone(time_zone)) return { ok: false, error: `"${time_zone}" isn't an IANA time zone like America/Denver` };
      const updated = await updateTester(db, tester.id, { timeZone: time_zone, timeZoneStatus: "confirmed" });
      return saved(updated, `Time zone saved: ${time_zone} (${city})`);
    }

    case "set_quiet_hours": {
      const { start, end } = input as z.infer<typeof schemas.set_quiet_hours>;
      if (start === end) return { ok: false, error: "start and end can't be the same" };
      // #48: hours they chose stay as set (no stretching around the step), and the step time's question is answered.
      const asked = (state.plan ?? state.draft)?.stepTime ?? tester.quietHoursAskedFor;
      const updated = await updateTester(db, tester.id, { quietHoursStart: start, quietHoursEnd: end, quietHoursChosen: true, quietHoursAskedFor: asked });
      return saved(updated, `Quiet hours: ${start} to ${end}`);
    }

    case "keep_quiet_hours": {
      const time = (state.plan ?? state.draft)?.stepTime;
      if (!time) return { ok: false, error: "No step time to keep them around yet." };
      const updated = await updateTester(db, tester.id, { quietHoursAskedFor: time });
      return saved(updated, quietly(`quiet hours kept at ${tester.quietHoursStart} to ${tester.quietHoursEnd}; no texts from you at ${time}, and you won't ask about it again`));
    }

    case "opt_out": {
      const updated = await optOut(db, tester, at, "asked the coach to stop");
      return { ok: true, message: "Stopped.", tester: updated, optedOut: true };
    }

    case "pause_texts": {
      const { reason, back_on } = input as z.infer<typeof schemas.pause_texts>;
      if (back_on && back_on <= state.today) return { ok: false, error: `back_on must be after today (${state.today}).` };
      const { pause, created } = await startPause(db, tester, { at, until: back_on, reason });
      if (!created) return saved(tester, `They're already paused (since ${localDate(pause.startedAt, tester.timeZone)}): say so in one line. Nothing changed.`);
      const until = back_on ? `until the morning of ${back_on}` : "until they say they're back";
      return saved(tester, `Paused ${until}: you start no texts, and still answer anything they send. Confirm in one line.`);
    }

    case "resume_texts": {
      const ended = await endPause(db, tester.id, { at, by: "tester" });
      if (!ended) return { ok: false, error: "They aren't paused." };
      return saved(tester, "Pause lifted: your texts start again. Pick up where you left off.");
    }

    case "restart_coaching": {
      const stoppedAt = tester.stoppedAt;
      if (!stoppedAt) return { ok: false, error: "They aren't stopped." };
      const restarted = await updateTester(db, tester.id, { stoppedAt: null });
      // #109: the stopped stretch counts as a finished break: no day that ended in it is a miss, and going quiet counts from now.
      await db.insert(pauses).values({ testerId: tester.id, startedAt: stoppedAt, reason: "stopped", endedAt: at, endedBy: "restart" });
      await alertRestart(db, tester.id, stoppedAt, at);
      return saved(restarted, "Restarted: your texts start again on the same plan. In this reply, confirm their next step and its time.");
    }

    case "send_feedback": {
      const { feedback } = input as z.infer<typeof schemas.send_feedback>;
      await alertFeedback(db, tester.id, feedback, at);
      return saved(tester, "Passed to the team word for word. Acknowledge it in your own words, thank them, and say the team's on it; don't promise or offer a change.");
    }

    case "propose_plan": {
      // #283: on the onboarding call, the plan they started on (day 1 was the call's step) is the one being agreed.
      if (state.onboardingCall && state.plan) {
        // #370: what a founder's Confirm made is a placeholder (every day at that minute), never theirs to be shown:
        // with the step designer, the plan they're shown is its design (a failed or capped try counts, as for a first plan).
        if (ctx?.designer && callPlaceholder(state.plan) && !(await hasPlanDesignOn(db, tester.id, state.today))) {
          return { ok: false, error: "Not saved: on the call their plan comes from design_step (plan). Call it, then show what it returns." };
        }
        const merged = mergePlan(state.plan, input as PlanFieldsInput);
        if (typeof merged === "string") return { ok: false, error: merged };
        await db.update(plans).set({ ...merged, updatedAt: at }).where(eq(plans.id, state.plan.id));
        return saved(tester, `Kept (they haven't seen it yet; never just say it's saved): ${describePlan(merged)}. Show it in your text now.${quietNote(tester, merged.stepTime, merged.minutes)}`);
      }
      if (tester.phase === "active") return { ok: false, error: "Their plan is locked: use change_plan." };
      if (tester.phase !== "planning" || !state.goal) return { ok: false, error: "Finish the onboarding questions first." };
      if (state.openRequired.length) {
        return { ok: false, error: `Ask these first: ${state.openRequired.map((q) => q.key).join(", ")}` };
      }
      const draft = state.draft?.goalSlug === state.goal.slug ? state.draft : undefined;
      // #312 PR B: with the step designer, their first plan is its design (a failed or capped try counts: then ZOH
      // builds it from their answers). Revisions to a draft stay ZOH's.
      if (ctx?.designer && !draft && !(await hasPlanDesignOn(db, tester.id, state.today))) {
        return { ok: false, error: "Not saved: their first plan comes from design_step (plan). Call it, then show what it returns." };
      }
      const merged = mergePlan(draft, input as PlanFieldsInput);
      if (typeof merged === "string") return { ok: false, error: merged };
      if (draft) {
        // On the same clock as the texts (#37: a revision counts as shown only once a later text carries it).
        await db.update(plans).set({ ...merged, updatedAt: onTesterClock(tester, at) ?? sql`now()` }).where(eq(plans.id, draft.id));
      } else {
        await db.delete(plans).where(and(eq(plans.testerId, tester.id), eq(plans.status, "draft")));
        await db.insert(plans).values({ testerId: tester.id, goalSlug: state.goal.slug, status: "draft", ...merged, createdAt: onTesterClock(tester, at), updatedAt: onTesterClock(tester, at) });
      }
      return saved(tester, `Kept (they haven't seen it yet; never just say it's saved): ${describePlan(merged)}. Show it in your text now.${quietNote(tester, merged.stepTime, merged.minutes)}`);
    }

    case "lock_plan": {
      const { commitment, start } = input as z.infer<typeof schemas.lock_plan>;
      // #283: on the onboarding call, their clear yes locks the plan they started on and ends the call's hold.
      if (state.onboardingCall && state.plan) {
        if (state.plan.days.length < MIN_DAYS_PER_WEEK) return { ok: false, error: `A plan needs at least ${MIN_DAYS_PER_WEEK} days a week.` };
        if (!saidIt(commitment, state.lastTesterText)) {
          return { ok: false, error: "That isn't in their latest text. Lock only on a clear yes from them, quoting their words exactly." };
        }
        await db.update(plans).set({ commitment, needsReview: true, lockedAt: at, updatedAt: at }).where(eq(plans.id, state.plan.id));
        // #370: their yes is to the plan and its first day together, as day 1 is when a plan locks by text.
        const next = await agreeNextStep(db, state.plan, state.today, at);
        if (next) await noteSaved(db, tester.id, state.today, state.plan.step);
        await alertPlanReview(db, tester, state.plan.id, state.plan.version ?? 1, at);
        await endHold(db, tester.id, at);
        // #334: queue a planner review for plan-pointed entries.
        await ctx?.onPlanChange?.(db, tester.id, at);
        // The plan may have been saved without a step of its own: said here, so ZOH never promises a step nobody saved.
        const nextNote = next ? `Their next step is set for ${next}, agreed.` : "No next step is set yet.";
        return saved(tester, `Locked (version ${state.plan.version ?? 1}). Day 1 was today's step on the call; the plan's schedule runs from here. ${nextNote}`);
      }
      if (tester.phase !== "planning") return { ok: false, error: "Only a plan being agreed can be locked." };
      const draft = state.draft;
      if (!draft || draft.goalSlug !== state.goal?.slug) return { ok: false, error: "No plan to lock: show them one with propose_plan first." };
      if (draft.days.length < MIN_DAYS_PER_WEEK) return { ok: false, error: `A plan needs at least ${MIN_DAYS_PER_WEEK} days a week.` };
      if (!saidIt(commitment, state.lastTesterText)) {
        return { ok: false, error: "That isn't in their latest text. Lock only on a clear yes from them, quoting their words exactly." };
      }
      const version = await nextVersion(db, tester.id);
      const startDate = localDate(at, tester.timeZone, start === "today" ? 0 : 1);
      await db
        .update(plans)
        .set({ status: "locked", version, startDate, commitment, needsReview: true, lockedAt: at, updatedAt: at })
        .where(eq(plans.id, draft.id));
      await alertPlanReview(db, tester, draft.id, version, at);
      // Day 1's step is the plan's (#76); later days get their own with set_today_step.
      // #92: locking is their yes to day 1's step, so a day 1 tomorrow gets a "still in?" kickoff, not a first ask.
      const day1 = { step: draft.step, stepKind: "first" as const, planId: draft.id, agreedAt: at, updatedAt: at };
      await db
        .insert(stepDays)
        .values({ testerId: tester.id, date: startDate, ...day1 })
        .onConflictDoUpdate({ target: [stepDays.testerId, stepDays.date], set: day1 });
      const updated = await updateTester(db, tester.id, { phase: "active" });
      const oneOff = start === "today" ? " For a one-off time today, also call move_today." : "";
      // #334: queue a planner review for plan-pointed entries.
      await ctx?.onPlanChange?.(db, tester.id, at);
      return saved(updated, `Locked (version ${version}). Day 1 is ${start} (${startDate}).${oneOff}`);
    }

    case "change_plan": {
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "No locked plan yet: use propose_plan." };
      const { until, asked, shown, suggestion: ref, ...rest } = input as z.infer<typeof schemas.change_plan>;
      const { kind: given, ...fields } = rest;
      let kind = given ?? "other";
      let approved: Suggestion | undefined;
      if (ref !== undefined) {
        approved = findSuggestion(state.suggestions, ref);
        if (!approved || !(readyToRaise(approved) || awaitingAnswer(approved))) {
          return { ok: false, error: `No approved next step ${ref} waiting on their answer. Never raise or make a next step the team hasn't approved.` };
        }
        const approvedAs = approvedKind(approved);
        // #366: a new thing of the same kind as their goal isn't a goal switch: on their yes it's a different activity
        // on the plan they have (Yanni, Dec 8: fine for now).
        const sameGoal = approvedAs === "new_focus" && approved.newGoalSlug === state.plan.goalSlug;
        if (approvedAs === "new_focus" && !sameGoal) return { ok: false, error: "That's a new focus: use switch_goal with it." };
        if (approvedAs === PLAN_ADJUST) {
          // #155: the founders' change to their plan is made only on their answer, after it was raised.
          if (!awaitingAnswer(approved)) return { ok: false, error: `That plan change isn't raised yet: raise it first (record_next_step delivered), then wait for their answer.` };
          // Raised before this reply began (a reply's rounds share one `at`), and this is a reply to their text.
          if (state.nudgeMoment || !state.lastTesterText || !approved.deliveredAt || approved.deliveredAt >= at) {
            return { ok: false, error: "Wait for their answer to the plan change: only their yes (after you raised it) makes it." };
          }
          if (given !== undefined && given !== "other") return { ok: false, error: "A plan change is kind other." };
          // What the founders proposed, with whatever they changed in their answer on top.
          Object.assign(fields, { ...changeInputs(approved.planChanges ?? {}), ...fields });
          kind = "other";
        } else {
          const as = approvedAs === "new_focus" ? "upgrade" : approvedAs;
          if (given !== undefined && given !== as) return { ok: false, error: `It was approved as ${as}.` };
          kind = as;
        }
      } else {
        const waiting = state.suggestions.find((x) => approvedKind(x) === PLAN_ADJUST && awaitingAnswer(x));
        if (waiting) {
          return {
            ok: false,
            error: `The team's plan change [${suggestionRef(waiting.id)}] is waiting on their answer: if this is it, change_plan with suggestion ${suggestionRef(waiting.id)} (and only what they changed); if they said no, record_next_step declined first.`,
          };
        }
        if (kind !== "other" && (!asked || !saidIt(asked, state.lastTesterText))) {
          return {
            ok: false,
            error:
              "A deepen or upgrade of the plan is made only when they ask for it: asked = their words from their latest text, exactly. A harder step you think of is a day's step: set_today_step.",
          };
        }
      }
      if (until !== undefined && until <= state.today) return { ok: false, error: `until must be after today (${state.today}).` };
      if (until !== undefined && kind !== "other") return { ok: false, error: "A temporary lighter plan is kind other." };
      // #157: their ask is the start, not the change: it's saved only after they've seen the new version and said yes.
      if (!approved && kind !== "other" && !shownBefore(shown, state.lastZohText)) {
        return {
          ok: false,
          error:
            "Not saved yet: a deepen or upgrade is made only once they've seen it. If what they want isn't clear (\"harder\" how?), ask about it first. Then give the new version in full in your text and ask if it works; on their yes, call again with shown = the new version as your last text said it, exactly.",
        };
      }
      const merged = mergePlan(state.plan, fields);
      if (typeof merged === "string") return { ok: false, error: merged };
      const version = await nextVersion(db, tester.id);
      const { startDate, commitment } = state.plan;
      // #155: a change the founders proposed and the tester agreed to needs no founder review.
      const review = approved?.raisedBy !== "founder";
      const [changed] = await db.insert(plans).values({
        testerId: tester.id,
        goalSlug: state.plan.goalSlug,
        status: "locked",
        version,
        ...merged,
        startDate,
        commitment,
        endsOn: until ?? null,
        changeKind: kind,
        needsReview: review,
        lockedAt: at,
      }).returning({ id: plans.id });
      if (review) await alertPlanReview(db, tester, changed!.id, version, at);
      if (approved) {
        const outcomeNote = approved.planChanges ? changedFrom(approved.planChanges, merged) : undefined;
        await db
          .update(suggestions)
          .set({ outcome: "agreed", deliveredAt: approved.deliveredAt ?? at, outcomeAt: at, planId: changed!.id, outcomeNote: outcomeNote ?? null, updatedAt: at })
          .where(eq(suggestions.id, approved.id));
        await alertAnswer(db, { suggestion: approved, name: tester.name, answer: "agreed", note: outcomeNote, at });
      } else if (kind !== "other") {
        // Their own ask, made once they've seen it and said yes (#157): recorded like every next step, for the team.
        await db.insert(suggestions).values({
          testerId: tester.id,
          goalSlug: state.plan.goalSlug,
          kind,
          raisedBy: "tester",
          proposal: describePlan(merged),
          reasoning: asked,
          decision: "approved",
          decidedBy: "zoh",
          decisionReason: "They asked and agreed to it once shown; the new version flagged for review.",
          decidedAt: at,
          outcome: "agreed",
          outcomeAt: at,
          planId: changed!.id,
          createdAt: at,
        });
      }
      const lasts = until ? ` Temporary: through ${until}, then the plan before it comes back.` : "";
      const fresh = kind === "upgrade" ? " A new streak starts with it." : "";
      const quiet = merged.stepTime !== state.plan.stepTime ? quietNote(tester, merged.stepTime, merged.minutes) : "";
      // #155: the founders' plan change they just agreed to is news to confirm, not the plan as it was.
      const agreed = approved && approvedKind(approved) === PLAN_ADJUST ? " New as of their answer: confirm the change to them in a line (what's different, from when), no more questions." : "";
      // #334: queue a planner review for plan-pointed entries.
      await ctx?.onPlanChange?.(db, tester.id, at);
      return saved(tester, `Changed (version ${version}, ${kind}): ${describePlan(merged)}.${lasts}${fresh}${quiet}${agreed}`);
    }

    case "switch_goal": {
      const { slug, reason, suggestion: ref } = input as z.infer<typeof schemas.switch_goal>;
      if (tester.phase === "onboarding") return { ok: false, error: "During onboarding, use choose_goal." };
      const goal = state.goals.find((g) => g.slug === slug && g.slug !== "something_else");
      if (!goal) {
        const listed = state.goals.filter((g) => g.slug !== "something_else").map((g) => g.slug);
        return { ok: false, error: `Switch only to a starting goal: ${listed.join(", ")}` };
      }
      if (slug === tester.goalSlug) return { ok: false, error: "That's already their goal." };
      if (ref !== undefined) {
        // An approved new focus they agreed to: it replaces their goal (#357: no maintenance goals, no cap).
        const approved = findSuggestion(state.suggestions, ref);
        if (!approved || !(readyToRaise(approved) || awaitingAnswer(approved)) || approvedKind(approved) !== "new_focus" || approved.newGoalSlug !== slug) {
          return { ok: false, error: `No approved new focus ${ref} for ${slug}. A new goal on top needs the team's OK first: suggest_next_step.` };
        }
        await db.delete(plans).where(and(eq(plans.testerId, tester.id), eq(plans.status, "draft")));
        await db.insert(planInputs).values({ testerId: tester.id, goalSlug: slug }).onConflictDoNothing();
        await setFocusGoal(db, tester.id, slug, at, "dropped");
        await db
          .update(suggestions)
          .set({ outcome: "agreed", deliveredAt: approved.deliveredAt ?? at, outcomeAt: at, updatedAt: at })
          .where(eq(suggestions.id, approved.id));
        await alertAnswer(db, { suggestion: approved, name: tester.name, answer: "agreed", at });
        const updated = await updateTester(db, tester.id, { goalSlug: slug, phase: "planning" });
        const old = state.goal?.title ?? tester.goalSlug;
        // #334: queue a planner review for plan-pointed entries.
        await ctx?.onPlanChange?.(db, tester.id, at);
        return saved(updated, `${goal.title} is their focus now; in place of ${old}. Now agree its plan.`);
      }
      await saveFlag(db, tester.id, GOAL_SWITCH_FLAG, `${tester.goalSlug} → ${slug}: ${reason}`, onTesterClock(tester, at));
      await db.delete(plans).where(and(eq(plans.testerId, tester.id), eq(plans.status, "draft")));
      await db.insert(planInputs).values({ testerId: tester.id, goalSlug: slug }).onConflictDoNothing();
      await setFocusGoal(db, tester.id, slug, at, "dropped");
      const updated = await updateTester(db, tester.id, { goalSlug: slug, phase: "planning" });
      // #334: queue a planner review for plan-pointed entries.
      await ctx?.onPlanChange?.(db, tester.id, at);
      return saved(updated, `Switched to ${goal.title}, saved for the founders with the reason.`);
    }

    case "suggest_next_step": {
      const { kind, asked_by, proposal, reasoning, new_goal, unsure } = input as z.infer<typeof schemas.suggest_next_step>;
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "Next steps come once their plan is locked." };
      if (kind === "new_focus") {
        // #366: what they bring up can be the same kind as the goal they're on (juggling, on a fun-skill goal): it
        // still goes to the team, in their words. ZOH's own idea of a new focus is a different goal.
        const listed = state.goals.filter((g) => g.slug !== "something_else" && (asked_by === "tester" || g.slug !== tester.goalSlug)).map((g) => g.slug);
        if (!new_goal || !listed.includes(new_goal)) return { ok: false, error: `new_focus needs new_goal, one of: ${listed.join(", ")}` };
      } else if (new_goal !== undefined) {
        return { ok: false, error: "new_goal is only for new_focus" };
      } else if (asked_by === "coach") {
        // #76: day-to-day steps are the coach's call; only a new focus goes to the team.
        return { ok: false, error: "A harder or different step is yours to give: set it as a day's step with set_today_step. Only a new focus goal goes to the team." };
      } else if (asked_by === "tester" && !unsure) {
        return {
          ok: false,
          error: "They asked to deepen or upgrade: ask what they mean if it isn't clear, show the new version and ask if it works; on their yes, change_plan (that kind, asked = their words, shown = your version).",
        };
      }
      const goalSlug = state.plan.goalSlug;
      // Two ideas of the same kind as their goal (whistling, then juggling) are told apart by what they are.
      const same = (s: Suggestion) => s.goalSlug === goalSlug && s.kind === kind && (s.newGoalSlug ?? undefined) === new_goal && (new_goal !== goalSlug || s.proposal === proposal);
      const open = state.suggestions.find((s) => same(s) && stillOpen(s));
      if (open) {
        return saved(tester, `Already with the team since ${localDate(open.createdAt, tester.timeZone)}: nothing new saved. If they ask, you're still thinking on it; promise nothing.`);
      }
      const declined = state.suggestions.findLast((s) => same(s) && s.outcome === "declined");
      const declinedOn = declined?.outcomeAt ? localDate(declined.outcomeAt, tester.timeZone) : undefined;
      if (asked_by === "coach" && declinedOn && addDays(declinedOn, DECLINE_QUIET_DAYS) > state.today) {
        return { ok: false, error: `They declined this on ${declinedOn}: not again before ${addDays(declinedOn, DECLINE_QUIET_DAYS)}.` };
      }
      const [row] = await db
        .insert(suggestions)
        .values({ testerId: tester.id, goalSlug, kind, raisedBy: asked_by, proposal, reasoning, newGoalSlug: new_goal ?? null, createdAt: at })
        .returning();
      const topic = asked_by === "tester" && kind === "new_focus" ? "new_goal_request" : "next_step";
      const who = asked_by === "tester" ? "They asked" : "ZOH suggests";
      await raiseAlert(db, { testerId: tester.id, topic, key: `suggestion:${row!.id}`, body: `${who} (${kind}): ${proposal}`, suggestionId: row!.id, at });
      if (unsure) {
        await raiseAlert(db, { testerId: tester.id, topic: "coach_unsure", key: `unsure:${row!.id}`, body: unsure, suggestionId: row!.id, at });
      }
      // #366: what to say about it is said once, in "Changing the plan"; this states what happened.
      const say = asked_by === "tester" ? "Nothing is decided yet." : "Say nothing about it to them until the team approves it.";
      return saved(tester, `Saved for the team, waiting for their OK. ${say}`);
    }

    case "record_next_step": {
      const { suggestion: ref, outcome } = input as z.infer<typeof schemas.record_next_step>;
      const found = findSuggestion(state.suggestions, ref);
      if (!found || !(readyToRaise(found) || awaitingAnswer(found))) {
        return { ok: false, error: `No approved next step ${ref}. Never raise a next step the team hasn't approved.` };
      }
      if (outcome === "delivered") {
        await db.update(suggestions).set({ outcome: "delivered", deliveredAt: found.deliveredAt ?? at, updatedAt: at }).where(eq(suggestions.id, found.id));
        return saved(tester, "Noted as raised. Their yes: change_plan or switch_goal with it. Their no: record_next_step declined.");
      }
      await db
        .update(suggestions)
        .set({ outcome: "declined", deliveredAt: found.deliveredAt ?? at, outcomeAt: at, updatedAt: at })
        .where(eq(suggestions.id, found.id));
      await alertAnswer(db, { suggestion: found, name: tester.name, answer: "declined", at });
      return saved(tester, "Declined: nothing changes, and it isn't raised again for at least a week. Take it lightly.");
    }

    case "mark_step_done": {
      const { how, proof, seen, note, day, dated, text_proof } = input as z.infer<typeof schemas.mark_step_done>;
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet." };
      const status = how === "full" ? "done" : "done_reduced";
      // #314 PR 3: their writing is the proof when it's the step's own output (ZOH judges that); code checks only that
      // the quote is in their texts from the day, loosely matched.
      const yesterday = addDays(state.today, -1);
      if (text_proof && !(await wroteIt(db, tester, seen, day === "yesterday" ? [yesterday, state.today] : [state.today], at))) {
        return { ok: false, error: "That quote isn't in their texts from the day: seen must quote their writing, word for word." };
      }
      const values: DayValues = text_proof
        ? { status, note: note || null, proofVerdict: "clear", proofSeen: `${TEXT_PROOF}: "${seen}"`, proofPendingAt: null }
        : { status, note: note || null, proofVerdict: proof, proofSeen: seen, proofPendingAt: null };
      const marked = how === "full" ? "done" : "done, reduced";
      if (day === "yesterday") {
        if (text_proof) {
          const [row] = await db.select().from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, yesterday)));
          if (!isStepDay(plan, yesterday)) return { ok: false, error: "Yesterday wasn't a step day." };
          if (row?.status && row.status !== "missed") return { ok: false, error: `Yesterday is already ${row.status}.` };
          await saveDay(db, state, yesterday, values, at);
          await alertMilestone(db, state, yesterday, at);
          return saved(tester, `Yesterday (${yesterday}) marked ${marked}. Today is unchanged. ${await streakNow(db, state)}`);
        }
        if (!dated) return { ok: false, error: "Yesterday needs dated: the date you can see on the proof." };
        if (state.proof.latest === 0) return { ok: false, error: "No photo, screenshot, voice note, video or document in their latest texts: nothing proves yesterday." };
        if (!isStepDay(plan, yesterday)) return { ok: false, error: "Yesterday wasn't a step day." };
        const [row] = await db
          .select()
          .from(stepDays)
          .where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, yesterday)));
        if (row?.status && row.status !== "missed") return { ok: false, error: `Yesterday is already ${row.status}.` };
        await saveDay(db, state, yesterday, { ...values, proofSeen: `${seen} (dated ${dated})` }, at);
        await alertMilestone(db, state, yesterday, at);
        return saved(tester, `Yesterday (${yesterday}) marked ${marked}. Today is unchanged. ${await streakNow(db, state)}`);
      }
      if (state.proof.today === 0 && !text_proof) {
        return { ok: false, error: "No photo, screenshot, voice note, video or document from them today, and no writing of theirs as the proof (text_proof): words about doing it don't mark it done. Ask for the proof." };
      }
      // #211: the reflection's texts count from the first time it's marked done.
      await saveDay(db, state, state.today, { ...values, doneAt: state.todayRow?.doneAt ?? at }, at);
      await alertMilestone(db, state, state.today, at);
      return saved(tester, `Today (${state.today}) marked ${marked}. ${await streakNow(db, state)}`);
    }

    case "proof_unclear": {
      const { verdict, seen } = input as z.infer<typeof schemas.proof_unclear>;
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "No locked plan yet." };
      if (state.todayRow?.status && state.todayRow.status !== "missed") return { ok: false, error: `Today is already ${state.todayRow.status}.` };
      await saveDay(db, state, state.today, { proofVerdict: verdict, proofSeen: seen, proofPendingAt: at }, at);
      return saved(tester, "Noted: their proof is being sorted out.");
    }

    case "mark_missed": {
      const { note } = input as z.infer<typeof schemas.mark_missed>;
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet." };
      if (!isStepDay(plan, state.today, state.todayRow)) return { ok: false, error: "Today isn't a step day: nothing to miss." };
      if (state.todayRow?.status === "done" || state.todayRow?.status === "done_reduced") {
        return { ok: false, error: "Today is already done." };
      }
      await saveDay(db, state, state.today, { status: "missed", note: note || null, proofPendingAt: null }, at);
      await alertSecondMiss(db, tester.id, plan.goalSlug, state.today, at);
      return saved(tester, `Today (${state.today}) marked missed. Proof later today still makes it done.`);
    }

    case "flag_back_off": {
      const { reason } = input as z.infer<typeof schemas.flag_back_off>;
      await saveFlag(db, tester.id, BACK_OFF_FLAG, reason, onTesterClock(tester, at));
      return saved(tester, "Saved for the founders. Still answer what they asked.");
    }

    case "flag_proof_pattern": {
      const { reason } = input as z.infer<typeof schemas.flag_proof_pattern>;
      await saveFlag(db, tester.id, PROOF_PATTERN_FLAG, reason, onTesterClock(tester, at));
      return saved(tester, "Saved for the founders. Say nothing about it to them.");
    }

    case "mark_on_it": {
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet." };
      // #137: hours ahead, "on it" is a yes to today's step: the reminder before it still goes.
      if (isStepDay(plan, state.today, state.todayRow)) {
        const clock = await withDaySteps(db, tester, at);
        const stepAt = stepInstant(state.today, state.todayRow?.movedTime ?? plan.stepTime, clock);
        if (!onItCounts(at, stepAt)) {
          if (!state.todayRow?.agreedAt) await saveToday(db, state, { agreedAt: at }, at);
          return saved(tester, "More than an hour before the step, so it's saved as a yes to today's step, not on it. It's settled: don't re-say it.");
        }
      }
      await saveToday(db, state, { onItAt: at }, at);
      return saved(tester, "Noted they're on it.");
    }

    case "mark_agreed": {
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet." };
      // #366: their yes to the next step day's step is one light call, so "locked in" is said with the yes on record.
      if ((input as z.infer<typeof schemas.mark_agreed>).day === "next") {
        const date = nextStepDay(plan, state.today);
        const row = date ? await loadDay(db, tester.id, date) : undefined;
        // #131: a yes is only to a step they've seen, so it was set in an earlier reply.
        if (!date || !row?.step || row.updatedAt.getTime() >= at.getTime()) {
          return { ok: false, error: "They haven't seen a step for the next step day yet: set it (set_today_step, day next), give it in full in your text and ask if it works; this only after their yes." };
        }
        await saveDay(db, state, date, { agreedAt: at }, at);
        return saved(tester, `Noted: their yes to the step for ${date} is saved. It's settled: don't ask again.`);
      }
      if (!isStepDay(plan, state.today, state.todayRow)) return { ok: false, error: "Today isn't a step day: nothing to agree to." };
      await saveToday(db, state, { agreedAt: at }, at);
      return saved(tester, "Noted: today's step is settled. Don't re-say it or ask if they're still on.");
    }

    case "move_today": {
      const { time } = input as z.infer<typeof schemas.move_today>;
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet." };
      if (!isStepDay(plan, state.today) && plan.startDate !== state.today) {
        return { ok: false, error: "Today isn't a step day: nothing to move." };
      }
      // They picked the new time themselves: that's agreeing to it.
      await saveToday(db, state, { movedTime: time, agreedAt: at }, at);
      const minutes = state.todayRow?.stepMinutes ?? plan.minutes;
      return saved(tester, `Today's step moved to ${time} (today only; the plan keeps ${plan.stepTime}).${quietNote(tester, time, minutes)}`);
    }

    case "set_today_step": {
      const { step, kind, minutes, proof, day, agreed, asked, reason } = input as z.infer<typeof schemas.set_today_step>;
      const plan = state.plan;
      if (tester.phase !== "active" || !plan) return { ok: false, error: "No locked plan yet: the plan's step is day 1's." };
      const date = day === "next" ? nextStepDay(plan, state.today) : state.today;
      if (!date) return { ok: false, error: "No step day in the next week." };
      const row = day === "next" ? await loadDay(db, tester.id, date) : state.todayRow;
      if (!isStepDay(plan, date, row)) return { ok: false, error: "Today isn't a step day." };
      if (row?.status === "done" || row?.status === "done_reduced") return { ok: false, error: `${date} is already done.` };
      // #211: the next step comes out of the reflection, so it waits until the reflection has landed.
      if (day === "next" && state.reflection?.open) {
        return {
          ok: false,
          error: "Not saved: today's reflection is still open, and the next step comes once it has landed (save_reflection landed first). Write this text without it, as a natural reply to what they said.",
        };
      }
      // #312: with the step designer, the next step day's first step is its design: the one decision this exists for.
      // A failed or capped try counts (its fallback is the plan's usual step); a change to a set step stays ZOH's call.
      if (ctx?.designer && day === "next" && !row?.step && !(await hasDesignFor(db, tester.id, date))) {
        return { ok: false, error: `Not saved: the step for ${date} comes from design_step (next_step, or week after the week talk). Call it, then present what it returns.` };
      }
      // #131: a yes is only to a step they've seen, so the next step day's step must come from an earlier reply
      // (this reply's text hasn't gone out yet); what they say about tomorrow before that isn't a yes.
      if (day === "next" && agreed && (!row?.step || row.updatedAt.getTime() >= at.getTime())) {
        return {
          ok: false,
          error: `They haven't seen a step for ${date} yet: save it without agreed, give it in full in your text and ask if it works; agreed only after their yes.`,
        };
      }
      if (row?.step && row.step !== step && (!asked || !saidIt(asked, state.lastTesterText))) {
        return {
          ok: false,
          error: `That day's step is already set ("${row.step}"): it holds unless they ask to change it (asked = their words from their latest text, exactly).`,
        };
      }
      // A day's step is the coach's call (#76): no plan version, no founder review.
      // #77: a yes to the next step day's step, agreed ahead, makes that morning's kickoff a reminder.
      // #96: a smaller version carries its own length and proof on the day, the plan's filled in when none is given.
      const easier = kind === "easier";
      const usual = dayStep(plan);
      const stepMinutes = minutes ?? (easier ? usual.minutes : null);
      const stepProof = proof || (easier ? usual.proof : null);
      // #92: a yes was to the old step; a changed step without a new yes is asked fresh.
      const changed = !!row?.step && row.step !== step;
      const yes = agreed ? { agreedAt: at } : changed ? { agreedAt: null } : {};
      await saveDay(db, state, date, { step, stepKind: kind, stepMinutes, stepProof, ...(reason ? { nextReason: reason } : {}), ...yes }, at);
      // #312: what ZOH made of the day's design, so later designs see what became of it.
      await noteSaved(db, tester.id, date, step);
      const extra = [stepMinutes !== null && `${stepMinutes} min`, stepProof && `proof: ${stepProof}`].filter(Boolean).join("; ");
      const inFull = easier ? " Give the smaller version in full in your text: what, how much, when and proof, never just that it's set." : "";
      // #366: whether their yes is on record, said both ways, so "locked in" is only said when it is. A step kept as
      // it was keeps the yes it had.
      const hasYes = agreed || (!changed && !!row?.agreedAt);
      const yesNote = hasYes ? ", agreed" : `, not agreed yet (their yes: mark_agreed${day === "next" ? ", day next" : ""})`;
      return saved(tester, `Step for ${date} saved${yesNote}: ${step}${extra ? ` (${extra})` : ""}.${inFull}`);
    }

    case "save_reflection": {
      const { summary, how_it_went, in_the_way, went_well, differently, can_do, gaps, take, day, landed, exit } = input as z.infer<typeof schemas.save_reflection>;
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "No locked plan yet." };
      const date = day === "yesterday" ? addDays(state.today, -1) : state.today;
      // #211: a real answer (not a label) is kept as when one came (the console reads it). #314 PR 3: ZOH decides when
      // the reflection has landed, with no follow-up gate; an exit records that their wanting to wrap up landed it.
      const real = how_it_went || !!went_well || !!in_the_way || !!differently;
      const open = day !== "yesterday" && state.reflection?.open;
      const land = open && (landed || exit) ? ({ reason: (landed ?? exit)!, by: landed ? "understood" : "exit" } as const) : undefined;
      // Its own write: saveDay would re-stamp the day's plan, and a reflection never changes how the day went.
      // #93: once they've said how it went it stays said, however the talk goes on; a later call keeps what got in the way unless it has a new one.
      const set = {
        reflection: summary,
        howItWentSaid: how_it_went ? true : sql`coalesce(${stepDays.howItWentSaid}, false)`,
        ...(in_the_way ? { inTheWay: in_the_way } : {}),
        // #157: what went well and what they'd do differently stay once said, for the next step and the console.
        ...(went_well ? { wentWell: went_well } : {}),
        ...(differently ? { differently } : {}),
        // #160: likewise what it shows they can now do, and gaps.
        ...(can_do ? { canDo: can_do } : {}),
        ...(gaps ? { gaps } : {}),
        ...(real ? { answeredAt: sql`coalesce(${stepDays.answeredAt}, ${at.toISOString()}::timestamptz)` } : {}),
        ...(land ? { landedAt: at, landedReason: land.reason, landedBy: land.by } : {}),
        coachTake: take,
        updatedAt: at,
      };
      await db
        .insert(stepDays)
        .values({
          testerId: tester.id,
          date,
          planId: state.plan.id,
          reflection: summary,
          howItWentSaid: how_it_went,
          inTheWay: in_the_way ?? null,
          wentWell: went_well ?? null,
          differently: differently ?? null,
          canDo: can_do ?? null,
          gaps: gaps ?? null,
          coachTake: take,
          updatedAt: at,
        })
        .onConflictDoUpdate({ target: [stepDays.testerId, stepDays.date], set });
      if (land) return saved(tester, `Reflection for ${date} saved, and landed.`);
      return saved(tester, quietly(`reflection for ${date}`));
    }

    case "save_takeaway": {
      const { text: lesson, evidence } = input as z.infer<typeof schemas.save_takeaway>;
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "No locked plan yet." };
      await db.insert(takeaways).values({ testerId: tester.id, goalSlug: state.plan.goalSlug, day: state.today, text: lesson, evidence, createdAt: at });
      // #211: a lesson they offered is a real answer in today's reflection.
      if (state.reflection) {
        await db
          .update(stepDays)
          .set({ answeredAt: sql`coalesce(${stepDays.answeredAt}, ${at.toISOString()}::timestamptz)` })
          .where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, state.today)));
      }
      return saved(tester, quietly(`takeaway (${evidence}): ${lesson}`));
    }

    case "record_week_recap": {
      if (tester.phase !== "active" || !state.plan) return { ok: false, error: "No locked plan yet." };
      if (weekdayOf(state.today) !== "sun") return { ok: false, error: "The week's recap is on Sundays." };
      // Allowed in texts ZOH starts only for the 6 pm recap's own: a stray call in a Sunday kickoff would cancel it.
      if (state.nudgeMoment && state.nudgeMoment !== LOOKBACK_KIND) return { ok: false, error: "Not in this text: the recap is its own text or part of a conversation." };
      // #199: the backstop for "never twice", now that the sheet states only that it was given.
      if (!state.nudgeMoment && state.week?.recapped && !state.week.recappedNow) {
        return { ok: false, error: "The week's recap was already given today. Their replies to it are the week talk: write this text without a recap." };
      }
      // Spec #78: the week comes after the day's reflection, never in the text that celebrates their proof.
      const done = state.todayRow?.status === "done" || state.todayRow?.status === "done_reduced";
      if (!state.nudgeMoment && done && state.proof.today > 0 && state.proof.zohTextsSince === 0) {
        return { ok: false, error: "Not in the text that celebrates their proof: today's reflection first (PROOF); turn to the week at its wrap-up. Write this text without the recap." };
      }
      // #211: the turn to the week is the reflection's wrap-up, so it waits until the reflection has landed.
      if (state.reflection?.open) {
        return { ok: false, error: "Today's reflection is still open: the week comes once it has landed. Write this text without the recap." };
      }
      // The look-back text's own call: the sent text is the record.
      if (state.nudgeMoment) return saved(tester, "Nothing to record: this text is the recap, and the app records it when it goes out.");
      // The 6 pm text's slot, taken: one recap a week, in conversation or as its own text, never both.
      await recordRecapInConversation(db, tester, state.today, at);
      return saved(tester, "Recorded: no recap text goes out later today. Nothing has been sent yet: your text now gives the recap.");
    }

    case "mark_request_done": {
      const { request: ref } = input as z.infer<typeof schemas.mark_request_done>;
      const found = findRequest(state.teamRequests, ref);
      if (!found) return { ok: false, error: `No open team request ${ref}.` };
      // #169: held for this reply ("sending"); it closes once the reply is sent, and goes back if it isn't.
      if (!(await claimRequest(db, found.id, at))) return { ok: false, error: `No open team request ${ref}.` };
      return saved(tester, "Marked done. Nothing has been sent yet: your text to them now answers what they said and carries it.");
    }

    case "record_team_answer": {
      const { question: ref, outcome, answer } = input as z.infer<typeof schemas.record_team_answer>;
      // #392: a question still open was asked without being marked done. Their answer isn't refused for that: it
      // closes here, so the team hears it and it's never asked again.
      const unmarked = findRequest(state.teamRequests.filter((r) => r.question), ref);
      const found = findRequest(state.teamQuestions, ref) ?? unmarked;
      if (!found) return { ok: false, error: `No team question ${ref} waiting for an answer.` };
      if (outcome === "answered" && !answer) return { ok: false, error: "answered needs answer: theirs, close to their words." };
      if (unmarked) {
        await closeRequest(db, { request: unmarked, status: "done", at, line: doneLine(unmarked.body, "in an earlier reply", at) });
        // Its own scheduled text (an own-text request) would ask what they just answered: it closes with the question.
        await db
          .update(scheduleEntries)
          .set({ status: "sent", outcome: "carried in reply", updatedAt: at })
          .where(and(eq(scheduleEntries.createdByRef, `request:${unmarked.id}`), eq(scheduleEntries.status, "pending")));
      }
      if (!(await recordAnswer(db, { question: found, status: outcome, ...(outcome === "answered" ? { answer } : {}), name: tester.name, at }))) {
        return { ok: false, error: `Team question ${ref} is already answered: nothing more to record.` };
      }
      return saved(tester, outcome === "answered" ? "Recorded for the team. Your text answers them as usual." : "Recorded; don't ask it again.");
    }

    case "manage_schedule": {
      const { action, due_at, purpose, why, title, guidance, days, window, entry_id, rule_id, new_due_at, new_purpose, reason, step_id, commitment_id } =
        input as z.infer<typeof schemas.manage_schedule>;

      switch (action) {
        case "create_reminder": {
          if (!due_at) return { ok: false, error: "due_at is required for create_reminder." };
          if (!purpose) return { ok: false, error: "purpose is required for create_reminder." };
          // Parse due_at as local time.
          const dueDate = zonedTime(due_at.slice(0, 10), due_at.slice(11, 16), tester.timeZone);
          // Check quiet hours before writing.
          const clock = quietClock(tester);
          const quiet = quietRefusal(tester, dueDate);
          if (quiet) return { ok: false, error: quiet };
          const result = await addScheduleEntry(db, {
            testerId: tester.id,
            dueAt: dueDate,
            purpose,
            why: why ?? "tester asked",
            testerAsked: true,
            createdBy: "coach",
            reason: reason ?? "tester asked",
            timeZone: tester.timeZone,
            quietClock: clock,
            now: at,
          });
          if ("ok" in result && !result.ok) return { ok: false, error: result.error };
          const entry = "entry" in result ? result.entry : undefined;
          // #443: link to step/commitment so the wake-up counts toward needs
          if (entry && (step_id || commitment_id)) {
            const { schedulePointers } = await import("../db/schema.js");
            const { getAccountabilityDetail } = await import("../memory/store.js");
            if (step_id) {
              const resolvedStep = step_id.replace(/^e:/, "").slice(0, 8);
              await db.insert(schedulePointers).values({ entryId: entry.id, kind: "memory_entry", ref: resolvedStep }).onConflictDoNothing();
              const detail = await getAccountabilityDetail(db, step_id.replace(/^e:/, "").slice(0, 36));
              if (detail?.commitmentId) {
                await db.insert(schedulePointers).values({ entryId: entry.id, kind: "memory_entry", ref: detail.commitmentId.slice(0, 8) }).onConflictDoNothing();
              }
            } else if (commitment_id) {
              const resolvedCommitment = commitment_id.replace(/^e:/, "").slice(0, 8);
              await db.insert(schedulePointers).values({ entryId: entry.id, kind: "memory_entry", ref: resolvedCommitment }).onConflictDoNothing();
            }
          }
          // #386: the whole id, here and in the list: it's what change and cancel look up.
          return saved(tester, `Reminder created${entry ? ` (${entry.id})` : ""} for ${due_at}.`);
        }

        case "create_rule": {
          if (!title) return { ok: false, error: "title is required for create_rule." };
          if (!guidance) return { ok: false, error: "guidance is required for create_rule." };
          if (days === undefined) return { ok: false, error: "days is required for create_rule." };
          if (!window) return { ok: false, error: "window is required for create_rule." };
          const ruleResult = await addScheduleRule(db, {
            testerId: tester.id,
            title,
            guidance,
            days,
            window,
            sourceMessageId: undefined,
            reason: reason ?? "tester asked",
            by: "coach",
            now: at,
          });
          if (!ruleResult.ok) return { ok: false, error: ruleResult.error };
          // Seed the first entry for the rule.
          const dueStr = window.from;
          const tomorrow = addDays(state.today, 1);
          const seedDue = zonedTime(tomorrow, dueStr, tester.timeZone);
          await addScheduleEntry(db, {
            testerId: tester.id,
            dueAt: seedDue,
            purpose: guidance,
            why: `rule: ${title}`,
            testerAsked: true,
            createdBy: "coach",
            ruleId: ruleResult.ruleId,
            needDate: tomorrow,
            reason: "first entry for new rule",
            timeZone: tester.timeZone,
            now: at,
          });
          return saved(tester, `Rule "${title}" created (${ruleResult.ruleId}), first entry seeded for ${tomorrow}.`);
        }

        case "list": {
          // #366: everything, so nothing they ask about is out of reach: every text that's planned, and every
          // repeating text with whether it's on. A built-in text goes by its name, never an id to copy.
          const ruleRows = await testerRules(db, tester);
          const byId = new Map(ruleRows.map((r) => [r.id, r]));
          const lines: string[] = [];
          for (const e of await schedulePendingEntries(db, tester.id)) {
            const rule = e.ruleId ? byId.get(e.ruleId) : undefined;
            const what = e.testerAsked ? e.purpose : plannedLabel(e, rule?.title ?? null);
            const whose = e.createdBy === "founder" ? " | from the team: not yours to change" : e.testerAsked ? " | they asked" : "";
            lines.push(`- ${e.id} | ${localClock(e.dueAt, tester.timeZone)} ${e.dueAt.toISOString().slice(0, 10)} | ${what}${whose}`);
          }
          for (const r of ruleRows) {
            lines.push(`- rule ${r.key ?? r.id} | ${r.title} | ${JSON.stringify(r.days)} ${r.window.from}-${r.window.to} | ${r.active ? "on" : "off"}`);
          }
          lines.push(`- rule ${EXTRAS} | texts the planner adds on its own, beyond these | ${tester.plannerExtras ? "on" : "off"}`);
          return saved(tester, `Planned texts, then repeating texts:\n${lines.join("\n")}`);
        }

        case "change": {
          if (entry_id) {
            const entry = await pendingReminder(db, tester, entry_id);
            if (!entry) return { ok: false, error: NO_REMINDER };
            if (entry.createdBy === "founder") return { ok: false, error: THE_TEAMS };
            const newDue = new_due_at ? zonedTime(new_due_at.slice(0, 10), new_due_at.slice(11, 16), tester.timeZone) : undefined;
            // A move is promised like a new reminder is, so it gets the same quiet-hours check.
            const quiet = newDue && quietRefusal(tester, newDue);
            if (quiet) return { ok: false, error: quiet };
            const changeResult = await changeScheduleEntry(db, {
              entryId: entry_id,
              ...(newDue ? { dueAt: newDue, tooLateAt: new Date(newDue.getTime() + 2 * 60 * 60_000) } : {}),
              ...(new_purpose ? { purpose: new_purpose } : {}),
              reason: reason ?? "tester asked a change",
              by: "coach",
              now: at,
            });
            if (!changeResult.ok) return { ok: false, error: changeResult.error };
            return saved(tester, `Entry ${entry_id} changed.`);
          }
          if (rule_id) {
            const rule = await findRule(db, tester, rule_id);
            if (!rule?.active) return { ok: false, error: NO_RULE };
            const clock = { ...quietClock(tester), phase: tester.phase };
            const changed = { ...rule, ...(days !== undefined ? { days } : {}), ...(window ? { window } : {}) };
            // #366: a new time is checked before it's saved: one that never opens (inside their quiet hours, or not a
            // time at all) would mean no text and no word about it.
            if (window && validWindow(window)) {
              const week = Array.from({ length: 7 }, (_, i) => addDays(state.today, i));
              const stepSchedule = await loadStepSchedule(db, tester.id, week);
              const opens = needsForDays([changed], stepSchedule, clock, week);
              if (!opens.some((n) => !n.windowEmpty)) {
                return { ok: false, error: `Not changed: that time never comes up outside their quiet hours (${tester.quietHoursStart} to ${tester.quietHoursEnd}) on the days this text goes. Offer another time, or changing their quiet hours (set_quiet_hours only after their yes).` };
              }
            }
            const rChange = await changeScheduleRule(db, {
              ruleId: rule.id,
              ...(title ? { title } : {}),
              ...(guidance ? { guidance } : {}),
              ...(days !== undefined ? { days } : {}),
              ...(window ? { window } : {}),
              reason: reason ?? "tester asked a change",
              by: "coach",
              now: at,
            });
            if (!rChange.ok) return { ok: false, error: rChange.error };
            // The texts already planned from it follow the change, so the next one comes when they asked: one on a
            // day that's no longer included is cancelled, the rest move to the new time.
            let stays = "";
            if (window || days !== undefined) {
              for (const e of (await schedulePendingEntries(db, tester.id)).filter((e) => e.ruleId === rule.id)) {
                const date = serviceDate(e.dueAt, clock);
                const entryStepSchedule = await loadStepSchedule(db, tester.id, [date]);
                if (days !== undefined && !ruleMatchesDay({ days, daySemantics: changed.daySemantics }, entryStepSchedule, date)) {
                  await cancelScheduleEntry(db, e.id, "its rule's days changed", "coach", at);
                } else if (window) {
                  // The window's start that day, whether a clock time or relative to the step (#366); one already
                  // past today stays where it was.
                  const [need] = needsForDays([changed], entryStepSchedule, clock, [date]);
                  if (!need || need.windowEmpty || need.windowFrom <= at.getTime()) {
                    if (date === state.today) stays = ` Today's stays at ${localClock(e.dueAt, tester.timeZone)}: the new time has passed for today.`;
                    continue;
                  }
                  const due = new Date(need.windowFrom);
                  const tooLateAt = new Date(due.getTime() + e.tooLateAt.getTime() - e.dueAt.getTime());
                  await changeScheduleEntry(db, { entryId: e.id, dueAt: due, tooLateAt, reason: "its rule's time changed", by: "coach", now: at });
                }
              }
            }
            return saved(tester, stays ? `"${rule.title}" changed.${stays}` : `"${rule.title}" changed, and what's planned from it moved with it.`);
          }
          return { ok: false, error: "change needs entry_id or rule_id." };
        }

        case "cancel": {
          if (!entry_id) return { ok: false, error: "entry_id is required for cancel." };
          const entry = await pendingReminder(db, tester, entry_id);
          if (!entry) return { ok: false, error: NO_REMINDER };
          if (entry.createdBy === "founder") return { ok: false, error: THE_TEAMS };
          const cancelResult = await cancelScheduleEntry(db, entry_id, reason ?? "tester asked", "coach", at);
          if (!cancelResult.ok) return { ok: false, error: cancelResult.error };
          return saved(tester, `Entry ${entry_id} cancelled.`);
        }

        case "stop_rule": {
          if (!rule_id) return { ok: false, error: "rule_id is required for stop_rule." };
          if (rule_id === EXTRAS) {
            const updated = await updateTester(db, tester.id, { plannerExtras: false });
            // The planner's own additions already planned go too: off means off from now.
            for (const e of (await schedulePendingEntries(db, tester.id)).filter((e) => e.createdBy === "planner" && !e.ruleId && !e.testerAsked)) {
              await cancelScheduleEntry(db, e.id, "extra texts turned off", "coach", at);
            }
            return saved(updated, `Extra texts are off, and the ones planned are cancelled. ${await stillOn(db, updated)}`);
          }
          const rule = await findRule(db, tester, rule_id);
          if (!rule) return { ok: false, error: NO_RULE };
          if (!rule.active) return saved(tester, `"${rule.title}" was already off: nothing changed. ${await stillOn(db, tester)}`);
          const stopResult = await stopScheduleRule(db, rule.id, reason ?? "tester asked", "coach", at);
          if (!stopResult.ok) return { ok: false, error: stopResult.error };
          // What the stop left them with, said when it happens: the other text around the step is now the one that stays.
          const other = rule.key === "checkin" ? "followup" : rule.key === "followup" ? "checkin" : undefined;
          const last = other ? ` The ${other} is now their one text around the step: it can't be turned off while this one is off; when it goes is theirs to choose.` : "";
          return saved(tester, `"${rule.title}" is off, and what was planned from it is cancelled. ${await stillOn(db, tester)}${last}`);
        }

        case "start_rule": {
          if (!rule_id) return { ok: false, error: "rule_id is required for start_rule." };
          if (rule_id === EXTRAS) {
            const updated = await updateTester(db, tester.id, { plannerExtras: true });
            return saved(updated, `Extra texts are back on. ${await stillOn(db, updated)}`);
          }
          const rule = await findRule(db, tester, rule_id);
          if (!rule) return { ok: false, error: NO_RULE };
          if (rule.active) return saved(tester, `"${rule.title}" was already on: nothing changed.`);
          const startResult = await startScheduleRule(db, rule.id, reason ?? "tester asked", "coach", at);
          if (!startResult.ok) return { ok: false, error: startResult.error };
          // Today's goes back in place now, where its time is still ahead; the overnight planner plans the days after.
          const todaySchedule = await loadStepSchedule(db, tester.id, [state.today]);
          const [need] = needsForDays([{ ...rule, active: true }], todaySchedule, { ...quietClock(tester), phase: tester.phase }, [state.today]);
          // Said plainly when today's isn't back in place (its time has passed, or it isn't one of its days).
          let today = " Nothing goes from it today; it starts on its next day.";
          if (need && !need.windowEmpty && need.windowTo > at.getTime() + 60_000) {
            const dueAt = new Date(Math.max(need.windowFrom, at.getTime() + 60_000));
            const added = await addScheduleEntry(db, {
              testerId: tester.id, dueAt, purpose: rule.guidance, why: "they asked for it back", createdBy: "coach", ruleId: rule.id, needDate: state.today,
              reason: reason ?? "tester asked", timeZone: tester.timeZone, now: at,
            });
            if ("entry" in added) today = ` Today's goes at ${localClock(dueAt, tester.timeZone)}.`;
          }
          return saved(tester, `"${rule.title}" is back on.${today} ${await stillOn(db, tester)}`);
        }
      }
      return { ok: false, error: `Unknown manage_schedule action.` };
    }

    case "request_replan": {
      const { reason } = input as z.infer<typeof schemas.request_replan>;
      // #443: queues via reviewQueuedAt — never runs the planning pass in the coach's turn.
      ctx?.replan?.(tester, at);
      return saved(tester, `Planner will reshape the schedule in the background. Reason: ${reason}`);
    }

    // #443: accountability tools — each returns { ok, message/error }; wrap with tester on success.
    case "make_commitment":
    case "change_commitment":
    case "make_rhythm":
    case "change_rhythm":
    case "pause_accountability":
    case "resume_accountability":
    case "add_log":
    case "judge_step":
    case "accept_goal_proposal":
    case "decline_goal_proposal": {
      const tools = await import("./accountability-tools.js");
      let result: { ok: true; message: string } | { ok: false; error: string };
      switch (name as ToolName) {
        case "make_commitment": result = await tools.makeCommitment(db, tester, input as z.infer<typeof schemas.make_commitment>, at, ctx?.scheduleHook); break;
        case "change_commitment": result = await tools.changeCommitment(db, tester, input as z.infer<typeof schemas.change_commitment>, at, ctx?.scheduleHook); break;
        case "make_rhythm": result = await tools.makeRhythm(db, tester, input as z.infer<typeof schemas.make_rhythm>, at, ctx?.scheduleHook); break;
        case "change_rhythm": result = await tools.changeRhythm(db, tester, input as z.infer<typeof schemas.change_rhythm>, at, ctx?.scheduleHook); break;
        case "pause_accountability": result = await tools.pauseEntry(db, tester, input as z.infer<typeof schemas.pause_accountability>, at); break;
        case "resume_accountability": result = await tools.resumeEntry(db, tester, input as z.infer<typeof schemas.resume_accountability>, at, ctx?.scheduleHook); break;
        case "add_log": result = await tools.addLog(db, tester, input as z.infer<typeof schemas.add_log>, at); break;
        case "judge_step": result = await tools.judgeStep(db, tester, ctx?.checker, input as z.infer<typeof schemas.judge_step>, at); break;
        case "accept_goal_proposal": result = await tools.acceptGoalProposal(db, tester, input as z.infer<typeof schemas.accept_goal_proposal>, at); break;
        case "decline_goal_proposal": result = await tools.declineGoalProposal(db, tester, input as z.infer<typeof schemas.decline_goal_proposal>, at); break;
        default: return { ok: false, error: `Unknown accountability tool: ${name}` };
      }
      if (!result.ok) return result;
      return saved(tester, result.message);
    }
  }
}

/** The streak after a day was marked, as a number to say as is (spec #46: today counted once). */
async function streakNow(db: Db, state: CoachState): Promise<string> {
  const { streak, streakThrough } = await loadDaySummary(db, state.tester.id, state.plan!.goalSlug, state.today);
  const today = streakThrough === state.today ? ", today included" : "";
  return `Streak now: ${streak} step day${streak === 1 ? "" : "s"}${today}.`;
}

/** A focus streak that just reached a milestone raises one alert per run (rule 9: focus only). */
async function alertMilestone(db: Db, state: CoachState, date: string, at: Date): Promise<void> {
  const goalSlug = state.plan!.goalSlug;
  const { current } = await goalMetrics(db, state.tester.id, goalSlug, date);
  if (!current || current.to !== date || !(MILESTONES as readonly number[]).includes(current.length)) return;
  const title = state.goal?.title ?? goalSlug;
  await raiseAlert(db, {
    testerId: state.tester.id,
    topic: "milestone",
    key: `milestone:${state.tester.id}:${goalSlug}:${current.from}:${current.length}`,
    body: `${current.length} step days in a row on ${title}`,
    at,
  });
}

/** A focus step day closed as missed that makes two in a row: one alert for the founders. */
export async function alertSecondMiss(db: Db, testerId: string, goalSlug: string, date: string, at: Date): Promise<void> {
  const { missesInARow } = await loadDaySummary(db, testerId, goalSlug, date);
  if (missesInARow !== 2) return;
  await raiseAlert(db, { testerId, topic: "second_miss", key: `second_miss:${testerId}:${date}`, body: `Second missed step day in a row (${date})`, at });
}

/** Every locked version waits for a founder look: one console alert each. */
async function alertPlanReview(db: Db, tester: Tester, planId: string, version: number, at: Date): Promise<void> {
  await raiseAlert(db, { testerId: tester.id, topic: "plan_review", key: `plan_review:${planId}`, body: `Plan version ${version} to review`, planId, at });
}

type DayValues = Partial<
  Pick<NewStepDay, "status" | "note" | "movedTime" | "onItAt" | "agreedAt" | "proofVerdict" | "proofSeen" | "proofPendingAt" | "step" | "stepKind" | "stepMinutes" | "stepProof" | "doneAt">
>;

async function loadDay(db: Db, testerId: string, date: string): Promise<StepDay | undefined> {
  const [row] = await db
    .select()
    .from(stepDays)
    .where(and(eq(stepDays.testerId, testerId), eq(stepDays.date, date)));
  return row;
}

/** Creates or updates the tester's row for today's step. */
function saveToday(db: Db, state: CoachState, values: DayValues, at: Date): Promise<void> {
  return saveDay(db, state, state.today, values, at);
}

/** Creates or updates the tester's row for one local day (today, or yesterday with dated proof). */
async function saveDay(db: Db, state: CoachState, date: string, values: DayValues, at: Date): Promise<void> {
  const set = { ...values, planId: state.plan?.id ?? null, updatedAt: at };
  await db
    .insert(stepDays)
    .values({ testerId: state.tester.id, date, ...set })
    .onConflictDoUpdate({ target: [stepDays.testerId, stepDays.date], set });
}

type PlanFieldsInput = z.infer<typeof schemas.propose_plan>;
type PlanValues = Pick<Plan, "destination" | "setupStep" | "step" | "place" | "stepTime" | "days" | "proof" | "proofNote" | "reason" | "minutes">;

/** The input merged onto a base plan, or what's still missing or wrong. */
function mergePlan(base: Plan | undefined, input: PlanFieldsInput): PlanValues | string {
  // An empty string clears an optional field; leaving it out keeps the base's.
  const optional = (value: string | undefined, fallback: string | null | undefined) =>
    value === undefined ? (fallback ?? null) : value || null;
  const merged = {
    destination: optional(input.destination, base?.destination),
    setupStep: optional(input.setup_step, base?.setupStep),
    step: input.step ?? base?.step,
    place: optional(input.place, base?.place),
    stepTime: input.time ?? base?.stepTime,
    days: input.days ? WEEKDAYS.filter((d) => input.days!.includes(d)) : base?.days,
    proof: input.proof ?? base?.proof,
    proofNote: optional(input.proof_note, base?.proofNote),
    reason: input.reason ?? base?.reason,
    minutes: input.minutes ?? base?.minutes ?? null,
  };
  const missing = (["step", "stepTime", "days", "proof", "reason"] as const).filter((k) => merged[k] === undefined);
  if (missing.length) return `Missing: ${missing.map((k) => (k === "stepTime" ? "time" : k)).join(", ")}`;
  if (merged.days!.length < MIN_DAYS_PER_WEEK) {
    return `A plan needs at least ${MIN_DAYS_PER_WEEK} days a week; tell them, and agree on ${MIN_DAYS_PER_WEEK} or more.`;
  }
  return merged as PlanValues;
}

/**
 * #370: the plan a founder's Confirm creates on an onboarding call is a placeholder: its days and time are every day
 * at the minute of confirming, which nobody chose. It stays one until a plan is saved over it (propose_plan).
 */
export const callPlaceholder = (p: Pick<Plan, "createdAt" | "updatedAt">): boolean => p.createdAt.getTime() === p.updatedAt.getTime();

/** One line for tool results and the state block. `when: false` (#370) leaves the days and time out, as not chosen yet. */
export function describePlan(p: PlanValues, opts: { reason?: boolean; when?: boolean } = {}): string {
  return [
    p.destination && `headed for: ${p.destination}`,
    p.setupStep && `setup: ${p.setupStep}`,
    `step: ${p.step}`,
    p.place && `where: ${p.place}`,
    opts.when === false ? "days and time: not chosen yet" : `at ${p.stepTime}, ${describeDays(p.days)}`,
    p.minutes != null && `takes ${p.minutes} min`,
    `proof: ${p.proof}${p.proofNote ? ` (${p.proofNote})` : ""}`,
    opts.reason !== false && `reason: ${p.reason}`,
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * #314 PR 3: whether a quote of their writing is in one of their texts from these local dates, matched loosely: case,
 * quote styles, punctuation and spacing ignored, and a "…" in the quote skipping words of the same text.
 */
async function wroteIt(db: Db, tester: Tester, quote: string, dates: string[], now: Date): Promise<boolean> {
  const pieces = quote.split(/…|\.\.\./).map(norm).filter(Boolean);
  if (!pieces.length) return false;
  const sent = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
  const texts = await db
    .select({ content: messages.content, sentAt: messages.sentAt, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, tester.contextStartedAt), gte(sent, new Date(now.getTime() - 3 * 86_400_000))));
  return texts.some((m) => {
    if (!m.content || !dates.includes(serviceDate(m.sentAt ?? m.createdAt, tester))) return false;
    const said = norm(m.content);
    return pieces.every((p) => said.includes(p));
  });
}

/** Lowercase, plain apostrophes, no punctuation, single spaces: how quoted words are compared. */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether their words appear in their latest text, ignoring case, punctuation and spacing. */
function saidIt(words: string, latest: string): boolean {
  const said = norm(words);
  return said.length > 0 && norm(latest).includes(said);
}

/** #157: the new version was in ZOH's last text (a few words at least, so a bare "harder" doesn't count). */
function shownBefore(shown: string | undefined, lastZohText: string): boolean {
  return !!shown && shown.trim().split(/\s+/).length >= 3 && saidIt(shown, lastZohText);
}

async function nextVersion(db: Db, testerId: string): Promise<number> {
  const [row] = await db.select({ v: max(plans.version) }).from(plans).where(eq(plans.testerId, testerId));
  return (row?.v ?? 0) + 1;
}

/**
 * #48: what a step time inside quiet hours means for the text that sets it. Default hours fit around it on
 * their own, so a few words and no question; hours they chose get one question, once per step time.
 */
export function quietNote(tester: Tester, time: string, minutes: number | null): string {
  if (!insideQuietHours(time, tester)) return "";
  if (tester.quietHoursChosen) {
    if (tester.quietHoursAskedFor === time) return "";
    return ` ${time} is inside the quiet hours they chose (${tester.quietHoursStart} to ${tester.quietHoursEnd}), so you can't text them then: ask once whether to move them (set_quiet_hours on a yes, keep_quiet_hours on a no).`;
  }
  const day = "2000-01-01";
  const q = quietOn(day, { ...tester, steps: { [day]: { time, minutes } } });
  const headsUp = new Date(Date.UTC(2000, 0, 1, ...time.split(":").map(Number) as [number, number]) - CHECKIN_LEAD_MS).toISOString().slice(11, 16);
  return ` ${time} is inside their default quiet hours, which move to fit it (${q.start} to ${q.end} that day), so your heads-up at ${headsUp} and any follow-up still reach them: say in a few words that you'll reach them then (the heads-up time, not "quiet hours"), with no question about it.`;
}

// #386: an id is looked up among this tester's own rows before anything is written, so one that matches nothing
// (mistyped, already sent, someone else's) is an answer the coach can use, never a database error or a false "done".
const NO_REMINDER = `No pending reminder with that id: it may have already gone out or been cancelled. "list" shows what's pending.`;
const NO_RULE = `No repeating text with that id: it may have been stopped already. "list" shows what's set.`;

async function pendingReminder(db: Db, tester: Tester, id: string) {
  return (await schedulePendingEntries(db, tester.id)).find((e) => e.id === id);
}

/** #366: what ZOH calls the planner's own additions, in the slot a rule's name or id goes. */
const EXTRAS = "extras";
const THE_TEAMS = "That text is from the team: it isn't yours to change or cancel.";

/** Their repeating texts for the phase they're in, built-in ones with their name. */
async function testerRules(db: Db, tester: Tester) {
  return (await rulesWithKeys(db, tester.id)).filter((r) => r.phase === tester.phase);
}

/** #366: a repeating text by what ZOH was shown for it: a built-in one's name, or the id of one they asked for. */
async function findRule(db: Db, tester: Tester, ref: string) {
  return (await testerRules(db, tester)).find((r) => r.key === ref || r.id === ref);
}

/** What still goes out, so ZOH's confirmation can name what's left and not only what stopped. */
async function stillOn(db: Db, tester: Tester): Promise<string> {
  const on = (await testerRules(db, tester)).filter((r) => r.active).map((r) => r.title);
  return `Still on: ${[...on, ...(tester.plannerExtras ? ["extra texts"] : [])].join(", ") || "nothing"}.`;
}

const quietClock = (tester: Tester): QuietClock => ({ timeZone: tester.timeZone, quietHoursStart: tester.quietHoursStart, quietHoursEnd: tester.quietHoursEnd, quietHoursChosen: tester.quietHoursChosen });

/** Why a reminder can't be set or moved to this time: it's inside their quiet hours. Undefined when it can. */
function quietRefusal(tester: Tester, due: Date): string | undefined {
  if (!quietNow(due, quietClock(tester))) return undefined;
  return `That time (${localClock(due, tester.timeZone)}) is in your quiet hours (${tester.quietHoursStart} to ${tester.quietHoursEnd}). Offer another time, or changing their quiet hours (set_quiet_hours only after their yes).`;
}

function saved(tester: Tester, message: string): ToolResult {
  return { ok: true, message, tester };
}

/**
 * #37: a save the tester never hears about. Worded so there's no "Saved: …" line to echo back
 * (testers got just "Saved." as a whole reply): the text still needs its next move.
 */
function quietly(what: string): string {
  return `Kept quietly (never mention saving it): ${what}. Your text still needs to answer them.`;
}

async function upsertPlanInputs(
  db: Db,
  testerId: string,
  goalSlug: string,
  values: Partial<PlanInput>,
  extraNotes?: Record<string, unknown>,
): Promise<void> {
  const set = { ...values, ...(extraNotes ? { extraNotes } : {}), updatedAt: new Date() };
  await db
    .insert(planInputs)
    .values({ testerId, goalSlug, ...set })
    .onConflictDoUpdate({ target: [planInputs.testerId, planInputs.goalSlug], set });
}

function isTimeZone(zone: string): boolean {
  if (!zone.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** #155: a founder's proposed plan fields, as change_plan's inputs. */
function changeInputs(c: PlanChanges): Record<string, unknown> {
  const { stepTime, proofNote, ...same } = c;
  return { ...same, ...(stepTime !== undefined ? { time: stepTime } : {}), ...(proofNote !== undefined ? { proof_note: proofNote } : {}) };
}

const CHANGE_LABELS: Record<keyof PlanChanges, string> = { stepTime: "time", place: "place", days: "days", proof: "proof", proofNote: "proof note", minutes: "minutes" };

/** #155: what the tester changed from the founders' proposal, in plain words; undefined when they took it as is. */
function changedFrom(proposed: PlanChanges, saved: PlanValues): string | undefined {
  const show = (v: unknown) => (Array.isArray(v) ? v.join(", ") : String(v));
  const diffs = (Object.keys(proposed) as (keyof PlanChanges)[])
    .filter((k) => JSON.stringify(proposed[k]) !== JSON.stringify(saved[k]))
    .map((k) => `${CHANGE_LABELS[k]} ${show(saved[k])}, not ${show(proposed[k])}`);
  return diffs.length ? diffs.join("; ") : undefined;
}
