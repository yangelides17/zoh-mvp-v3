import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, sql } from "drizzle-orm";
import { recordRecapInConversation } from "./week.js";
import { noteWithHead, recapHead, reflectionHead, takeawayHead } from "./today.js";
import { z } from "zod";
import type { Db } from "../db/client.js";
import {
  pauses,
  scheduleEntries,
  ANSWER_STATUSES,
  TAKEAWAY_EVIDENCE,
  type Tester,
} from "../db/schema.js";
import { alertFeedback, alertRestart, saveFlag } from "../console/alerts.js";
import { endPause, startPause } from "../testers/pauses.js";
import { claimRequest, closeRequest, doneLine, findRequest, recordAnswer } from "../console/requests.js";
import { optOut } from "../testers/commands.js";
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
import { getTester, NAME_MAX, updateTester } from "../testers/testers.js";
import { addDays, quietNow, serviceDate, weekdayOf, type QuietClock, localClock, zonedTime } from "../time.js";
import { isStepDay, nextStepDay } from "../tracker/plan.js";
import { LOOKBACK_KIND } from "../schedule/moments.js";
import { localDate, type CoachState } from "./state.js";
import { needsForDays, ruleMatchesDay, validWindow, loadStepSchedule } from "../schedule/needs.js";
import { CONSOLE_SCHEDULE_REF, plannedLabel, teamsOwn } from "../schedule/planned.js";
import { SAVES_HELD } from "./gaps.js";
import { addEntry as addScheduleEntry, addRule as addScheduleRule, cancelEntry as cancelScheduleEntry, declineNeed, changeEntry as changeScheduleEntry, changeRule as changeScheduleRule, startRule as startScheduleRule, stopRule as stopScheduleRule, pendingEntries as schedulePendingEntries, rulesWithKeys } from "../schedule/store.js";

export const GOAL_SWITCH_FLAG = "goal_switch";
export const PROOF_PATTERN_FLAG = "proof_pattern";
/** They asked for fewer texts or less pushing (Metrics, #13): counted with pauses as back-off requests. */
export const BACK_OFF_FLAG = "back_off";

const text = (max: number) => z.string().trim().min(1).max(max);
/** #157: an optional line left empty ("") is simply not given, rather than failing the whole save. */
const optionalText = (max: number) => z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), text(max).optional());
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24-hour "HH:MM"');

/** #314: recall is gone, so a lesson is saved as explained or applied; old "recalled" rows stay as they are. */
const SAVED_EVIDENCE = ["explained", "applied"] as const satisfies readonly (typeof TAKEAWAY_EVIDENCE)[number][];

const schemas = {
  save_name: z.object({ name: text(NAME_MAX) }).strict(),
  set_time_zone: z.object({ city: text(80), time_zone: text(60) }).strict(),
  set_quiet_hours: z.object({ start: clock, end: clock }).strict(),
  opt_out: z.object({}).strict(),
  pause_texts: z
    .object({ reason: text(200), back_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use "YYYY-MM-DD"').optional() })
    .strict(),
  resume_texts: z.object({}).strict(),
  restart_coaching: z.object({}).strict(),
  send_feedback: z.object({ feedback: text(1000) }).strict(),
  flag_back_off: z.object({ reason: text(300) }).strict(),
  flag_proof_pattern: z.object({ reason: text(300) }).strict(),
  save_reflection: z
    .object({
      summary: text(300),
      step: optionalText(40),
      in_the_way: optionalText(200),
      went_well: optionalText(200),
      differently: optionalText(200),
      can_do: optionalText(200),
      gaps: optionalText(200),
    })
    .strict(),
  save_takeaway: z.object({ text: text(200), evidence: z.enum(SAVED_EVIDENCE), goal_page_id: optionalText(40) }).strict(),
  record_week_recap: z.object({ summary: text(300) }).strict(),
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
  // #465 F1: source_message is optional — code finds the message automatically (DEC-12).
  make_commitment: z.object({ goal_page_id: text(40).optional(), goal_title: text(120).optional(), goal_area: text(60).optional(), text: text(500), quoted_yes: text(500), source_message: text(40).optional() }).strict(),
  change_commitment: z.object({ commitment_id: text(40), text: text(500), quoted_yes: text(500), source_message: text(40).optional() }).strict(),
  make_rhythm: z.object({
    goal_page_id: text(40), text: text(500), serves_commitments: z.array(text(40)).min(1),
    quoted_yes: text(500), source_message: text(40).optional(), until: text(10).optional(), streak_choice: z.enum(["carry", "restart"]).optional(),
  }).strict(),
  change_rhythm: z.object({
    rhythm_id: text(40), text: text(500), serves_commitments: z.array(text(40)).optional(),
    quoted_yes: text(500), source_message: text(40).optional(), until: text(10).optional(),
    streak_choice: z.enum(["carry", "restart"]).optional(), streak_reason: text(300).optional(),
  }).strict(),
  pause_accountability: z.object({ target: text(40), source_message: text(40).optional(), reason: text(300).optional() }).strict(),
  resume_accountability: z.object({ target: text(40), source_message: text(40).optional() }).strict(),
  add_log: z.object({
    source_message: text(40).optional(), step: text(40).optional(), milestone: text(40).optional(),
    amount_value: text(40).optional(), amount_label: text(80).optional(), as_of: text(10).optional(),
    proof_file: text(40).optional(),
  }).strict(),
  judge_step: z.object({
    step: text(40), verdict: z.enum(["kept", "partly_kept", "missed", "excused"]),
    reason: text(500), log_ids: z.array(text(40)).optional(),
    rhythm_quote: text(300).optional(),
    constraint_break_notes: text(300).optional(), source_message: text(40).optional(),
    // #465 N25: required for missed — 'said_no' (cite log/message) or 'no_word'
    missed_basis: z.enum(["said_no", "no_word"]).optional(),
  }).strict(),
  accept_goal_proposal: z.object({ proposal_id: text(40) }).strict(),
  decline_goal_proposal: z.object({ proposal_id: text(40) }).strict(),
  // #465 F8, DEC-21, DEC-22, DEC-33: milestone tools for the coach
  set_route: z.object({
    commitment_id: text(40),
    quoted_yes: text(500),
    source_message: text(40).optional(),
    seen_version: z.number().int().nonnegative(),
    milestones: z.array(z.object({
      label: text(10).optional(),
      text: text(500),
      measure_type: z.enum(["total", "threshold"]).optional(),
      measure_label: text(80).optional(),
      measure_amount: z.number().optional(),
      measure_direction: z.enum(["higher", "lower"]).optional(),
      by: text(10).optional(),
      from: text(10).optional(),
      to: text(10).optional(),
      is_final: z.boolean().optional(),
    })).min(1),
  }).strict(),
  close_milestone: z.object({
    commitment_id: text(40),
    milestone_label: text(10),
    log_entry_id: text(40),
    seen_version: z.number().int().nonnegative(),
  }).strict(),
  drop_milestone: z.object({
    commitment_id: text(40),
    milestone_label: text(10),
    reason: text(300),
    quoted_yes: text(500),
    source_message: text(40).optional(),
    seen_version: z.number().int().nonnegative(),
  }).strict(),
};

export type ToolName = keyof typeof schemas;

/** What the model sees. Descriptions are part of the instructions: keep them short. */
export const TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: "save_name",
    description: "Save their first name whenever they mention it, so you can use it.",
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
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
    name: "flag_proof_pattern",
    description:
      "For the founders, rarely: they keep sending unclear or mismatched proof over several days and it looks like gaming the system, which is the team's to handle. Saved only; nobody is told.",
    input_schema: { type: "object", properties: { reason: { type: "string", description: "What keeps happening" } }, required: ["reason"] },
  },
  {
    name: "save_reflection",
    description:
      "How a step went, from what they told you, saved as a note on its goal page, because their next steps are designed from it. Call again as the talk deepens: it replaces what you saved for that step. Only what has something behind it (a reason, a moment, an example) counts; a label alone (\"fine\", \"it went well\") is your cue to ask what's behind it. Saving it is what lands the reflection, so save once you could say how it went and why.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "How it went, in one line, in their words where you can" },
        step: { type: "string", description: "e: ref of the step it's about; leave out for the step kept today" },
        in_the_way: { type: "string", description: "What got in the way, if they said" },
        went_well: { type: "string", description: "What went well and what made it work" },
        differently: { type: "string", description: "What they'd do differently, in their words" },
        can_do: { type: "string", description: "What this step shows they can now do" },
        gaps: { type: "string", description: "What's still shaky, a later step's next challenge, never a weakness. can_do and gaps only from the proof and their words, never guessed, since next steps build on them" },
      },
      required: ["summary"],
    },
  },
  {
    name: "save_takeaway",
    description: 'A lesson from a step, in one line ("slow enough to talk is the right pace"), once it\'s clear, saved as a note on the goal page so later steps build on it.',
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        evidence: { type: "string", enum: [...SAVED_EVIDENCE], description: "explained: they put it in their own words; applied: they used it in a step" },
        goal_page_id: { type: "string", description: "p: ref of the goal it belongs to, when they have more than one" },
      },
      required: ["text", "evidence"],
    },
  },
  {
    name: "record_week_recap",
    description: "Sundays: you gave the week's recap (WEEK LOOK-BACK) in this reply, so no recap text goes out later today. The summary is kept as a note, so next week's recap can build on this one.",
    input_schema: { type: "object", properties: { summary: { type: "string", description: "The week in a line or two, as you told it" } }, required: ["summary"] },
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
  // #443, #465 F1: accountability tools. source_message is optional on make_commitment and make_rhythm: code finds the message automatically (DEC-12).
  { name: "make_commitment", description: "Create a commitment under a goal, on their quoted yes from a recent message. Code finds the message containing the quote automatically — you give only the quote. For a goal they already have, give goal_page_id. For a new goal (their first, after onboarding or their call, or another one), give goal_title and goal_area instead and its page is made with the commitment, because a goal only exists once they've agreed to something toward it.", input_schema: { type: "object", properties: { goal_page_id: { type: "string", description: "p: ref of the goal page, when it exists" }, goal_title: { type: "string", description: "For a new goal: the outcome, as its title (\"Pass the AUD exam\")" }, goal_area: { type: "string", description: "For a new goal: the part of their life it belongs to, as a short page title (\"Career\", \"Health\")" }, text: { type: "string" }, quoted_yes: { type: "string", description: "Their exact words of agreement" }, source_message: { type: "string", description: "m: ref — optional, code finds it automatically" } }, required: ["text", "quoted_yes"] } },
  { name: "change_commitment", description: "New version of a commitment (new wording, same route). Needs a fresh quoted yes. Code finds the source message automatically.", input_schema: { type: "object", properties: { commitment_id: { type: "string", description: "e: ref" }, text: { type: "string" }, quoted_yes: { type: "string" }, source_message: { type: "string", description: "m: ref — optional" } }, required: ["commitment_id", "text", "quoted_yes"] } },
  { name: "make_rhythm", description: "Create a rhythm (when and how often) serving one or more commitments. Needs quoted yes. Code finds the source message automatically.", input_schema: { type: "object", properties: { goal_page_id: { type: "string" }, text: { type: "string" }, serves_commitments: { type: "array", items: { type: "string" }, description: "e: refs of commitments" }, quoted_yes: { type: "string" }, source_message: { type: "string", description: "m: ref — optional, code finds it automatically" }, until: { type: "string", description: "YYYY-MM-DD for temporary rhythm" }, streak_choice: { type: "string", enum: ["carry", "restart"] } }, required: ["goal_page_id", "text", "serves_commitments", "quoted_yes"] } },
  { name: "change_rhythm", description: "New version of a rhythm. Needs a fresh quoted yes. Code finds the source message automatically. streak_choice: carry (keep streak) or restart.", input_schema: { type: "object", properties: { rhythm_id: { type: "string" }, text: { type: "string" }, serves_commitments: { type: "array", items: { type: "string" } }, quoted_yes: { type: "string" }, source_message: { type: "string", description: "m: ref — optional" }, until: { type: "string" }, streak_choice: { type: "string", enum: ["carry", "restart"] }, streak_reason: { type: "string" } }, required: ["rhythm_id", "text", "quoted_yes"] } },
  { name: "pause_accountability", description: "Pause a commitment or rhythm (the person asked). No steps designed, needs frozen, streak frozen. Code uses their latest message.", input_schema: { type: "object", properties: { target: { type: "string", description: "e: ref" }, source_message: { type: "string", description: "m: ref — optional" }, reason: { type: "string" } }, required: ["target"] } },
  { name: "resume_accountability", description: "Resume a paused commitment or rhythm. Triggers a review run. Code uses their latest message.", input_schema: { type: "object", properties: { target: { type: "string", description: "e: ref" }, source_message: { type: "string", description: "m: ref — optional" } }, required: ["target"] } },
  { name: "add_log", description: "Record what happened (evidence, progress, proof). Link to a step when one exists; milestone inherited from the step. Extras without a link are accepted with a warning. Code uses their latest message.", input_schema: { type: "object", properties: { source_message: { type: "string", description: "m: ref — optional, uses latest message" }, step: { type: "string", description: "e: ref of the step" }, milestone: { type: "string", description: "e: ref (inherited from step if linked)" }, amount_value: { type: "string" }, amount_label: { type: "string", description: "e.g. 'modules', 'km', 'minutes'" }, as_of: { type: "string", description: "YYYY-MM-DD for late proof" }, proof_file: { type: "string", description: "f: ref" } }, required: [] } },
  { name: "judge_step", description: "Judge a step: kept, partly_kept, missed, or excused. Kept and partly_kept need a log, and excused needs the rhythm's exception text (rhythm_quote) or a message from the person (source_message), because a verdict has to rest on what they agreed or sent. Missed needs missed_basis: 'said_no' (cite the log or message) or 'no_word'.", input_schema: { type: "object", properties: { step: { type: "string", description: "e: ref" }, verdict: { type: "string", enum: ["kept", "partly_kept", "missed", "excused"] }, reason: { type: "string" }, log_ids: { type: "array", items: { type: "string" } }, rhythm_quote: { type: "string", description: "The rhythm's own words the verdict relies on, copied exactly so code can check them" }, constraint_break_notes: { type: "string" }, source_message: { type: "string", description: "m: ref" }, missed_basis: { type: "string", enum: ["said_no", "no_word"], description: "For missed: 'said_no' (they reported not doing it — cite log_ids or source_message) or 'no_word' (no report)" } }, required: ["step", "verdict", "reason"] } },
  { name: "accept_goal_proposal", description: "Accept a goal proposal from the planning pass. Create the goal page and commitment next.", input_schema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  { name: "decline_goal_proposal", description: "Decline a goal proposal — the signal didn't warrant a goal.", input_schema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  // #465 F8, DEC-21, DEC-22, DEC-33: milestone tools
  { name: "set_route", description: "Set the entire milestone route for a commitment in one call. Each milestone is new (no label) or existing (label like M1). Existing milestones not in the list are dropped. Needs a quoted yes for any change — code verifies it appears in a recent message.", input_schema: { type: "object", properties: { commitment_id: { type: "string", description: "e: ref" }, quoted_yes: { type: "string", description: "Their exact words agreeing to the route change" }, source_message: { type: "string", description: "m: ref — optional, code finds it" }, seen_version: { type: "integer", description: "The route_version shown in the data block" }, milestones: { type: "array", description: "The full route in order", items: { type: "object", properties: { label: { type: "string", description: "M1, M2… to keep an existing milestone" }, text: { type: "string" }, measure_type: { type: "string", enum: ["total", "threshold"] }, measure_label: { type: "string" }, measure_amount: { type: "number" }, measure_direction: { type: "string", enum: ["higher", "lower"] }, by: { type: "string", description: "YYYY-MM-DD" }, from: { type: "string" }, to: { type: "string" }, is_final: { type: "boolean" } }, required: ["text"] } } }, required: ["commitment_id", "quoted_yes", "seen_version", "milestones"] } },
  { name: "close_milestone", description: "Mark a milestone as reached by citing the log that proves it. The log must already exist (use add_log first).", input_schema: { type: "object", properties: { commitment_id: { type: "string", description: "e: ref" }, milestone_label: { type: "string", description: "M1, M2…" }, log_entry_id: { type: "string", description: "e: ref of the log" }, seen_version: { type: "integer" } }, required: ["commitment_id", "milestone_label", "log_entry_id", "seen_version"] } },
  { name: "drop_milestone", description: "Drop a milestone with a reason (kept as history). Needs their quoted yes because dropping changes the route.", input_schema: { type: "object", properties: { commitment_id: { type: "string", description: "e: ref" }, milestone_label: { type: "string" }, reason: { type: "string" }, quoted_yes: { type: "string", description: "Their exact words agreeing to drop it" }, source_message: { type: "string", description: "m: ref — optional" }, seen_version: { type: "integer" } }, required: ["commitment_id", "milestone_label", "reason", "quoted_yes", "seen_version"] } },
];

export type ToolResult = { ok: true; message: string; tester: Tester; optedOut?: boolean } | { ok: false; error: string };

/**
 * Validates and runs one tool call against the current state. Never throws for bad input:
 * the model gets the error back and can fix its call.
 */
export async function runTool(db: Db, state: CoachState, name: string, rawInput: unknown, at: Date, ctx?: { onPlanChange?: (db: Db, testerId: string, now: Date) => Promise<void>; replan?: (tester: Tester, now: Date) => void; designer?: boolean; scheduleHook?: import("../memory/store.js").ScheduleHook; checker: import("../claude/replier.js").ClaudeModel; /** #433: a founder changing the schedule from the console (manage_schedule only). */ founder?: string }): Promise<ToolResult> {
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
      // #48: hours they chose stay as set (no stretching around the step).
      const updated = await updateTester(db, tester.id, { quietHoursStart: start, quietHoursEnd: end, quietHoursChosen: true });
      return saved(updated, `Quiet hours: ${start} to ${end}`);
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

    case "save_reflection": {
      const { summary, step: stepRef, in_the_way, went_well, differently, can_do, gaps } = input as z.infer<typeof schemas.save_reflection>;
      if (!state.committed) return { ok: false, error: NOTHING_AGREED };
      // The step it's about: the one named, or the one kept today.
      const step = stepRef ? await stepByRef(db, tester.id, stepRef) : state.reflection?.step;
      if (!step) return { ok: false, error: stepRef ? `No step ${stepRef} of theirs.` : "No step kept today to reflect on: name the step (step, its e: ref)." };
      const parts = [
        summary,
        went_well && `Went well: ${went_well}`,
        in_the_way && `In the way: ${in_the_way}`,
        differently && `Differently: ${differently}`,
        can_do && `Can now: ${can_do}`,
        gaps && `Still shaky: ${gaps}`,
      ].filter(Boolean);
      const stepId = stepRef ?? state.reflection?.step.ref;
      const head = reflectionHead(step.date, stepId);
      const note = await saveNote(db, tester, step.goalPageId, head, `${head} ("${step.text}"): ${parts.join(". ")}`, step.date, at, ctx!.checker);
      if (!note.ok) return note;
      return saved(tester, `Reflection for ${step.date} saved, and landed.`);
    }

    case "save_takeaway": {
      const { text: lesson, evidence, goal_page_id } = input as z.infer<typeof schemas.save_takeaway>;
      if (!state.committed) return { ok: false, error: NOTHING_AGREED };
      const pageId = await goalPageFor(db, state, goal_page_id);
      if (!pageId) return { ok: false, error: goal_page_id ? `No goal page ${goal_page_id} of theirs.` : "Say which goal it belongs to (goal_page_id): they have more than one." };
      const note = await saveNote(db, tester, pageId, undefined, `${takeawayHead(evidence)}${lesson}`, state.today, at, ctx!.checker);
      if (!note.ok) return note;
      return saved(tester, quietly(`takeaway (${evidence}): ${lesson}`));
    }

    case "record_week_recap": {
      const { summary } = input as z.infer<typeof schemas.record_week_recap>;
      if (!state.committed) return { ok: false, error: NOTHING_AGREED };
      if (weekdayOf(state.today) !== "sun") return { ok: false, error: "The week's recap is on Sundays." };
      // Allowed in texts ZOH starts only for the 6 pm recap's own: a stray call in a Sunday kickoff would cancel it.
      if (state.nudgeMoment && state.nudgeMoment !== LOOKBACK_KIND) return { ok: false, error: "Not in this text: the recap is its own text or part of a conversation." };
      // #199: the backstop for "never twice", now that the sheet states only that it was given.
      if (!state.nudgeMoment && state.week?.recapped && !state.week.recappedNow) {
        return { ok: false, error: "The week's recap was already given today. Their replies to it are the week talk: write this text without a recap." };
      }
      // #211: the turn to the week is the reflection's wrap-up, so it waits until the reflection has landed.
      if (state.reflection?.open) {
        return { ok: false, error: "Today's reflection is still open: the week comes once it has landed. Write this text without the recap." };
      }
      // #445: the recap as a note on their goal page (the first, when they have several), replaced if said again.
      const pageId = (await goalPageFor(db, state)) ?? (await firstGoalPage(db, tester.id, state.today));
      if (pageId) {
        const head = recapHead(state.today);
        const note = await saveNote(db, tester, pageId, head, `${head}: ${summary}`, state.today, at, ctx!.checker);
        if (!note.ok) return note;
      }
      // The look-back text's own call: the sent text is the record.
      if (state.nudgeMoment) return saved(tester, "Noted: this text is the recap, and the app records it when it goes out.");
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
      // #433: a founder changing the schedule from the console runs this same code, under their own name: every
      // text is theirs to change, and one they add is the tester's to move or cancel like their own.
      // The console tries each change here first and rolls it back (`undone` in src/console/chat.ts), which only
      // undoes database writes. Everything this case does must stay a database write: if it ever sends a text,
      // starts a planner run or calls an outside service directly, the dry run would do that too, for a change
      // nobody approved. Change the console's dry run first (skip the effect when trying, or check on Approve only).
      const founder = ctx?.founder;
      const by = founder ?? "coach";
      const asked = founder ? `${founder} asked` : "tester asked";

      switch (action) {
        case "create_reminder": {
          if (!due_at) return { ok: false, error: "due_at is required for create_reminder." };
          if (!purpose) return { ok: false, error: "purpose is required for create_reminder." };
          // Parse due_at as local time.
          const dueDate = zonedTime(due_at.slice(0, 10), due_at.slice(11, 16), tester.timeZone);
          // Check quiet hours with fresh step data so a recently-designed step adjusts the window.
          const { withDaySteps } = await import("../tracker/quiet.js");
          const clock = await withDaySteps(db, tester, at);
          const quiet = quietRefusal(tester, dueDate, clock);
          if (quiet) return { ok: false, error: quiet };
          const result = await addScheduleEntry(db, {
            testerId: tester.id,
            dueAt: dueDate,
            purpose,
            why: why ?? asked,
            testerAsked: !founder,
            createdBy: founder ? "founder" : "coach",
            ...(founder ? { createdByRef: CONSOLE_SCHEDULE_REF } : {}),
            reason: reason ?? asked,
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
            reason: reason ?? asked,
            by,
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
            testerAsked: !founder,
            createdBy: "coach",
            ruleId: ruleResult.ruleId,
            needDate: tomorrow,
            reason: "first entry for new rule",
            timeZone: tester.timeZone,
            now: at,
          });
          return saved(tester, `Rule "${title}" created (${ruleResult.ruleId}), first entry seeded for ${tomorrow}.`);
        }

        case "list":
          return saved(tester, await scheduleList(db, tester));

        case "change": {
          if (entry_id) {
            const entry = await pendingReminder(db, tester, entry_id);
            if (!entry) return { ok: false, error: NO_REMINDER };
            if (!founder && teamsOwn(entry)) return { ok: false, error: THE_TEAMS };
            const newDue = new_due_at ? zonedTime(new_due_at.slice(0, 10), new_due_at.slice(11, 16), tester.timeZone) : undefined;
            // A move is promised like a new reminder is, so it gets the same quiet-hours check (fresh step data).
            const { withDaySteps: wds2 } = await import("../tracker/quiet.js");
            const moveClock = await wds2(db, tester, at);
            const quiet = newDue && quietRefusal(tester, newDue, moveClock);
            if (quiet) return { ok: false, error: quiet };
            const changeResult = await changeScheduleEntry(db, {
              entryId: entry_id,
              ...(newDue ? { dueAt: newDue, tooLateAt: new Date(newDue.getTime() + 2 * 60 * 60_000) } : {}),
              ...(new_purpose ? { purpose: new_purpose } : {}),
              // #433: a founder's reason rides on the text itself, where the planner and the wake-up read it.
              ...(founder && why ? { why } : {}),
              reason: reason ?? `${asked} a change`,
              by,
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
              reason: reason ?? `${asked} a change`,
              by,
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
                  await cancelScheduleEntry(db, e.id, "its rule's days changed", by, at);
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
                  await changeScheduleEntry(db, { entryId: e.id, dueAt: due, tooLateAt, reason: "its rule's time changed", by, now: at });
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
          if (!founder && teamsOwn(entry)) return { ok: false, error: THE_TEAMS };
          const cancelResult = await cancelScheduleEntry(db, entry_id, reason ?? asked, by, at);
          if (!cancelResult.ok) return { ok: false, error: cancelResult.error };
          // #445: one of their repeating texts, cancelled for the day at their word: the day's need is passed on, so
          // the planner doesn't put it back.
          if (entry.ruleId) await declineNeed(db, entry.ruleId, tester.id, serviceDate(entry.dueAt, quietClock(tester)), reason ?? "tester asked");
          return saved(tester, `Entry ${entry_id} cancelled.`);
        }

        case "stop_rule": {
          if (!rule_id) return { ok: false, error: "rule_id is required for stop_rule." };
          if (rule_id === EXTRAS) {
            const updated = await updateTester(db, tester.id, { plannerExtras: false });
            // The planner's own additions already planned go too: off means off from now.
            for (const e of (await schedulePendingEntries(db, tester.id)).filter((e) => e.createdBy === "planner" && !e.ruleId && !e.testerAsked)) {
              await cancelScheduleEntry(db, e.id, "extra texts turned off", by, at);
            }
            return saved(updated, `Extra texts are off, and the ones planned are cancelled. ${await stillOn(db, updated)}`);
          }
          const rule = await findRule(db, tester, rule_id);
          if (!rule) return { ok: false, error: NO_RULE };
          if (!rule.active) return saved(tester, `"${rule.title}" was already off: nothing changed. ${await stillOn(db, tester)}`);
          const stopResult = await stopScheduleRule(db, rule.id, reason ?? asked, by, at);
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
          const startResult = await startScheduleRule(db, rule.id, reason ?? asked, by, at);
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
              reason: reason ?? asked, timeZone: tester.timeZone, now: at,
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
    case "decline_goal_proposal":
    case "set_route":
    case "close_milestone":
    case "drop_milestone": {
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
        case "judge_step": result = await tools.judgeStep(db, tester, ctx!.checker, input as z.infer<typeof schemas.judge_step>, at); break;
        case "accept_goal_proposal": result = await tools.acceptGoalProposal(db, tester, input as z.infer<typeof schemas.accept_goal_proposal>, at); break;
        case "decline_goal_proposal": result = await tools.declineGoalProposal(db, tester, input as z.infer<typeof schemas.decline_goal_proposal>, at); break;
        case "set_route": {
          const inp = input as z.infer<typeof schemas.set_route>;
          const { setRoute } = await import("../memory/milestone-tools.js");
          const { findQuotedYes, verifyQuotedYes } = await import("../planning/verify.js");
          const yesCheck = inp.source_message
            ? await verifyQuotedYes(db, tester, inp.quoted_yes, inp.source_message, at)
            : await findQuotedYes(db, tester, inp.quoted_yes, at);
          if (!yesCheck.ok) { result = { ok: false, error: yesCheck.error }; break; }
          const { memoryEntries: meRef } = await import("../db/schema.js");
          const resolveRef = async (ref: string) => {
            const prefix = ref.replace(/^e:/, "").slice(0, 8).toLowerCase();
            const rows = await db.select({ id: meRef.id }).from(meRef)
              .where(and(eq(meRef.testerId, tester.id), sql`${meRef.id}::text LIKE ${prefix + "%"}`)).limit(1);
            return rows[0]?.id;
          };
          const commitmentId = await resolveRef(inp.commitment_id);
          if (!commitmentId) { result = { ok: false, error: `Commitment not found: ${inp.commitment_id}` }; break; }
          // Find the goal page from the commitment and verify it's open
          const { memoryEntries: meTable } = await import("../db/schema.js");
          const [cEntry] = await db.select({ pageId: meTable.pageId, status: meTable.status, type: meTable.type }).from(meTable).where(eq(meTable.id, commitmentId)).limit(1);
          if (!cEntry) { result = { ok: false, error: "Commitment entry not found" }; break; }
          if (cEntry.type !== "commitment") { result = { ok: false, error: `That entry is a ${cEntry.type}, not a commitment.` }; break; }
          if (cEntry.status !== "open") { result = { ok: false, error: `That commitment is ${cEntry.status}, not open.` }; break; }
          // Validate dates and measures before passing to setRoute
          const dateRe = /^\d{4}-\d{2}-\d{2}$/;
          const realDate = (s: string) => { const d = new Date(`${s}T12:00:00Z`); return d.toISOString().slice(0, 10) === s; }; // utc-ok: date validation round-trip, not a person's local date
          let validationErr: string | null = null;
          for (const m of inp.milestones) {
            for (const [field, val] of [["by", m.by], ["from", m.from], ["to", m.to]] as const) {
              if (val && (!dateRe.test(val) || !realDate(val))) {
                validationErr = `"${val}" is not a real date. Use YYYY-MM-DD.`; break;
              }
            }
            if (validationErr) break;
            if (m.measure_type && (!m.measure_label || m.measure_amount == null)) {
              validationErr = `Milestone "${m.text}" has a measure_type but no measure_label or measure_amount.`; break;
            }
          }
          if (validationErr) { result = { ok: false, error: validationErr }; break; }
          const milestones = inp.milestones.map((m) => ({
            label: m.label,
            text: m.text,
            measure: m.measure_type ? { type: m.measure_type, label: m.measure_label ?? "", amount: m.measure_amount ?? 0, direction: m.measure_direction } as import("../memory/milestone-tools.js").MeasureInput : undefined,
            date: (m.by || m.from || m.to) ? { by: m.by, from: m.from, to: m.to } : undefined,
            isFinal: m.is_final,
          }));
          const sr = await setRoute(db, {
            commitmentId, goalPageId: cEntry.pageId, testerId: tester.id,
            milestones, seenVersion: inp.seen_version, sourceMessageId: yesCheck.messageId,
            scheduleHook: ctx?.scheduleHook,
          });
          result = sr.ok
            ? { ok: true, message: `Route set: ${sr.milestones.length} milestones (route_version: ${sr.newVersion}). ${sr.milestones.map((m) => `${m.label}: ${m.entry.text}`).join("; ")}` }
            : { ok: false, error: sr.error };
          break;
        }
        case "close_milestone": {
          const inp = input as z.infer<typeof schemas.close_milestone>;
          const { closeMilestone } = await import("../memory/milestone-tools.js");
          const resolveRef2 = async (ref: string) => {
            const { memoryEntries: me } = await import("../db/schema.js");
            const prefix = ref.replace(/^e:/, "").slice(0, 8).toLowerCase();
            const rows = await db.select({ id: me.id }).from(me)
              .where(and(eq(me.testerId, tester.id), sql`${me.id}::text LIKE ${prefix + "%"}` )).limit(1);
            return rows[0]?.id;
          };
          const cId = await resolveRef2(inp.commitment_id);
          if (!cId) { result = { ok: false, error: `Commitment not found: ${inp.commitment_id}` }; break; }
          const logId = await resolveRef2(inp.log_entry_id);
          if (!logId) { result = { ok: false, error: `Log not found: ${inp.log_entry_id}` }; break; }
          // All log validation (type, linked, not reused, measure met) is inside closeMilestone
          const cm = await closeMilestone(db, { commitmentId: cId, milestoneLabel: inp.milestone_label, logEntryId: logId, seenVersion: inp.seen_version, now: at, timeZone: tester.timeZone, scheduleHook: ctx?.scheduleHook });
          result = cm.ok
            ? { ok: true, message: `Milestone ${inp.milestone_label} reached. (route_version: ${cm.newVersion})` }
            : { ok: false, error: cm.error };
          break;
        }
        case "drop_milestone": {
          const inp = input as z.infer<typeof schemas.drop_milestone>;
          const { dropMilestone } = await import("../memory/milestone-tools.js");
          const { findQuotedYes: fqy3, verifyQuotedYes: vqy3 } = await import("../planning/verify.js");
          const yesCheck3 = inp.source_message
            ? await vqy3(db, tester, inp.quoted_yes, inp.source_message, at)
            : await fqy3(db, tester, inp.quoted_yes, at);
          if (!yesCheck3.ok) { result = { ok: false, error: yesCheck3.error }; break; }
          const resolveRef3 = async (ref: string) => {
            const { memoryEntries: me } = await import("../db/schema.js");
            const prefix = ref.replace(/^e:/, "").slice(0, 8).toLowerCase();
            const rows = await db.select({ id: me.id }).from(me)
              .where(and(eq(me.testerId, tester.id), sql`${me.id}::text LIKE ${prefix + "%"}` )).limit(1);
            return rows[0]?.id;
          };
          const cId2 = await resolveRef3(inp.commitment_id);
          if (!cId2) { result = { ok: false, error: `Commitment not found: ${inp.commitment_id}` }; break; }
          const dm = await dropMilestone(db, { commitmentId: cId2, milestoneLabel: inp.milestone_label, reason: inp.reason, seenVersion: inp.seen_version, scheduleHook: ctx?.scheduleHook });
          result = dm.ok
            ? { ok: true, message: `Milestone ${inp.milestone_label} dropped: ${inp.reason} (route_version: ${dm.newVersion})` }
            : { ok: false, error: dm.error };
          break;
        }
        default: return { ok: false, error: `Unknown accountability tool: ${name}` };
      }
      // #465: every refusal from accountability tools starts with NOT SAVED, in one place.
      if (!result.ok) {
        const prefix = "NOT SAVED";
        return { ok: false, error: result.error.startsWith(prefix) ? result.error : `${prefix} — ${result.error}` };
      }
      // A first commitment moves them to active: the reply goes on with them as they are now.
      return saved((await getTester(db, tester.id)) ?? tester, result.message);
    }
  }
}

const NOTHING_AGREED = "They haven't committed to anything yet.";

/** One of their steps by its e: ref, as the reflection needs it. */
async function stepByRef(db: Db, testerId: string, ref: string): Promise<{ date: string; text: string; goalPageId: string } | undefined> {
  const { findEntry } = await import("../memory/store.js");
  const entry = await findEntry(db, testerId, ref);
  return entry?.type === "step" && entry.when ? { date: entry.when, text: entry.text, goalPageId: entry.pageId } : undefined;
}

/** Their active goal pages' ids, in the coach's order. */
async function activeGoalPageIds(db: Db, testerId: string, date: string): Promise<string[]> {
  const { getActiveGoalPages } = await import("../memory/views.js");
  return (await getActiveGoalPages(db, testerId, date, 10)).map((p) => p.id);
}
const firstGoalPage = async (db: Db, testerId: string, date: string) => (await activeGoalPageIds(db, testerId, date))[0];

/** The goal page a note belongs on: the one named, the reflection's, or their only one. Undefined when it can't be told. */
async function goalPageFor(db: Db, state: CoachState, ref?: string): Promise<string | undefined> {
  if (ref) {
    const { findPage } = await import("../memory/store.js");
    const page = await findPage(db, state.tester.id, ref);
    return page?.kind === "goal" ? page.id : undefined;
  }
  if (state.reflection) return state.reflection.step.goalPageId;
  const pages = await activeGoalPageIds(db, state.tester.id, state.today);
  return pages.length === 1 ? pages[0] : undefined;
}

/**
 * #445: a note ZOH writes on a goal page in conversation (a reflection, a takeaway, the week's recap), in place of the
 * old step-day columns. With `head`, the note that opens with it is replaced, so a later save is the one that stands.
 * Checked like any knowledge entry (other people's sensitive details stay out).
 */
async function saveNote(
  db: Db, tester: Tester, pageId: string, head: string | undefined, noteText: string, when: string, at: Date, checker: import("../claude/replier.js").ClaudeModel,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { addEntry, findMessageForSource, getForgetTopics, replaceEntry } = await import("../memory/store.js");
  const { sensitiveCheck } = await import("../memory/writer.js");
  const rejection = await sensitiveCheck(checker, noteText, await getForgetTopics(db, tester.id));
  if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
  const sourceMessageId = await findMessageForSource(db, tester);
  if (!sourceMessageId) return { ok: false, error: "No text of theirs to cite for it yet." };
  const entry = { pageId, testerId: tester.id, type: "note" as const, text: noteText, when, sourceMessageId, learnedOn: localDate(at, tester.timeZone) };
  const old = head ? await noteWithHead(db, pageId, head) : undefined;
  if (old) await replaceEntry(db, old, entry, at, { timeZone: tester.timeZone });
  else await addEntry(db, entry, at, { timeZone: tester.timeZone });
  return { ok: true };
}

const NO_REMINDER = `No pending reminder with that id: it may have already gone out or been cancelled. "list" shows what's pending.`;
const NO_RULE = `No repeating text with that id: it may have been stopped already. "list" shows what's set.`;

/**
 * #366: everything, so nothing they ask about is out of reach: every text that's planned, and every repeating text
 * with whether it's on. A built-in text goes by its name, never an id to copy. #433: the founders' console reads the
 * same list, where nothing is off limits.
 */
export async function scheduleList(db: Db, tester: Tester, opts: { forFounders?: boolean } = {}): Promise<string> {
  const ruleRows = await testerRules(db, tester);
  const byId = new Map(ruleRows.map((r) => [r.id, r]));
  const lines: string[] = [];
  for (const e of await schedulePendingEntries(db, tester.id)) {
    const rule = e.ruleId ? byId.get(e.ruleId) : undefined;
    const what = opts.forFounders ? (rule ? `${rule.title}: ${e.purpose}` : e.purpose) : e.testerAsked ? e.purpose : plannedLabel(e, rule?.title ?? null);
    const whose = teamsOwn(e) ? (opts.forFounders ? " | from the team" : " | from the team: not yours to change") : e.testerAsked ? " | they asked" : "";
    // utc-ok: display alongside localClock (the date labels a schedule row, not a person-facing day)
    lines.push(`- ${e.id} | ${localClock(e.dueAt, tester.timeZone)} ${e.dueAt.toISOString().slice(0, 10)} | ${what}${whose}`);
  }
  for (const r of ruleRows) {
    lines.push(`- rule ${r.key ?? r.id} | ${r.title} | ${JSON.stringify(r.days)} ${r.window.from}-${r.window.to} | ${r.active ? "on" : "off"}`);
  }
  lines.push(`- rule ${EXTRAS} | texts the planner adds on its own, beyond these | ${tester.plannerExtras ? "on" : "off"}`);
  return `Planned texts, then repeating texts:\n${lines.join("\n")}`;
}

async function pendingReminder(db: Db, tester: Tester, id: string) {
  return (await schedulePendingEntries(db, tester.id)).find((e) => e.id === id);
}

/** #366: what ZOH calls the planner's own additions, in the slot a rule's name or id goes. */
export const EXTRAS = "extras";
const THE_TEAMS = "That text is from the team: it isn't yours to change or cancel.";

/** Their repeating texts for the phase they're in, built-in ones with their name. */
async function testerRules(db: Db, tester: Tester) {
  return (await rulesWithKeys(db, tester.id)).filter((r) => r.phase === tester.phase);
}

/** #366: a repeating text by what ZOH was shown for it: a built-in one's name, or the id of one they asked for. */
export async function findRule(db: Db, tester: Tester, ref: string) {
  return (await testerRules(db, tester)).find((r) => r.key === ref || r.id === ref);
}

/** What still goes out, so ZOH's confirmation can name what's left and not only what stopped. */
async function stillOn(db: Db, tester: Tester): Promise<string> {
  const on = (await testerRules(db, tester)).filter((r) => r.active).map((r) => r.title);
  return `Still on: ${[...on, ...(tester.plannerExtras ? ["extra texts"] : [])].join(", ") || "nothing"}.`;
}

const quietClock = (tester: Tester): QuietClock => ({ timeZone: tester.timeZone, quietHoursStart: tester.quietHoursStart, quietHoursEnd: tester.quietHoursEnd, quietHoursChosen: tester.quietHoursChosen });

/** Why a reminder can't be set or moved to this time: it's inside their quiet hours. Undefined when it can. */
function quietRefusal(tester: Tester, due: Date, clock?: QuietClock): string | undefined {
  if (!quietNow(due, clock ?? quietClock(tester))) return undefined;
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

function isTimeZone(zone: string): boolean {
  if (!zone.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
