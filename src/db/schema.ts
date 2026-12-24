import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * Every text in and out, what onboarding knows about each tester, the plans they agree, each
 * day's step, the texts ZOH starts and the coach's memory (pages of cited facts).
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    /** The person's number (E.164). */
    contactNumber: text("contact_number").notNull(),
    /** Our Sendblue line (E.164). */
    lineNumber: text("line_number"),
    content: text("content"),
    /** Sendblue's CDN link; it expires after 30 days. */
    mediaUrl: text("media_url"),
    /** Our private copy in the bucket. */
    mediaKey: text("media_key"),
    mediaContentType: text("media_content_type"),
    /** Voice-note transcript from Speaches, or a document's words (#163). */
    transcript: text("transcript"),
    /** When our bucket copy was deleted (voice-note audio after 30 days, until #163 kept every file); the transcript stays. */
    mediaDeletedAt: timestamp("media_deleted_at", { withTimezone: true }),
    /** One line on what a photo or video shows, written as it arrives (coach memory). */
    description: text("description"),
    /** Sendblue's message handle: dedupes webhook retries and links status updates. */
    sendblueHandle: text("sendblue_handle").unique(),
    service: text("service"),
    status: text("status"),
    error: text("error"),
    inReplyTo: uuid("in_reply_to").references((): AnyPgColumn => messages.id),
    /** When Sendblue says the message was sent/received. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** Per-stage timestamps and durations for latency tracking. */
    timings: jsonb("timings").$type<Record<string, string | number>>().notNull().default({}),
    raw: jsonb("raw"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("messages_contact_created_idx").on(t.contactNumber, t.createdAt),
    check("messages_direction_check", sql`${t.direction} in ('inbound', 'outbound')`),
    // #412: GIN index for full-text search on messages (matches the searchMemory query expression)
    index("messages_text_gin").using("gin", sql`to_tsvector('english', coalesce(${t.content}, '') || ' ' || coalesce(${t.transcript}, '') || ' ' || coalesce(${t.description}, ''))`),
  ],
);

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

/**
 * #282: `call` waits for a founder's onboarding call (where every new number starts); `onboarding` is text
 * onboarding's questions (kept, no longer used for new numbers), then agreeing the plan, then a locked plan.
 */
export const TESTER_PHASES = ["call", "onboarding", "planning", "active"] as const;
export const TIME_ZONE_STATUSES = ["assumed_eastern", "needs_city", "confirmed"] as const;
export const DEFAULT_QUIET_HOURS = { start: "22:00", end: "09:00" } as const;

/** One row per person who texts from an allowed number. */
export const testers = pgTable(
  "testers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** E.164. */
    phone: text("phone").notNull().unique(),
    name: text("name"),
    phase: text("phase", { enum: TESTER_PHASES }).notNull().default("onboarding"),
    goalSlug: text("goal_slug").references(() => goals.slug),
    /** IANA zone, e.g. America/New_York. */
    timeZone: text("time_zone").notNull(),
    timeZoneStatus: text("time_zone_status", { enum: TIME_ZONE_STATUSES }).notNull(),
    /** Local "HH:MM". ZOH never starts a text between start and end. */
    quietHoursStart: text("quiet_hours_start").notNull().default(DEFAULT_QUIET_HOURS.start),
    quietHoursEnd: text("quiet_hours_end").notNull().default(DEFAULT_QUIET_HOURS.end),
    /**
     * #48: quiet hours they chose themselves ("don't text me after 10"). Default ones stretch on their own
     * each day to fit the step's texts; chosen ones move only on their yes.
     */
    quietHoursChosen: boolean("quiet_hours_chosen").notNull().default(false),
    /** #48: the step time ZOH last asked about moving chosen quiet hours for ("HH:MM"), so it asks once per time. */
    quietHoursAskedFor: text("quiet_hours_asked_for"),
    /** Unused since #158 (push levels removed); kept one release so a running older deploy can still read it, then dropped. */
    pushiness: text("pushiness").notNull().default("pushy"),
    /** What they've asked of the coach's style ("fewer emojis"). */
    styleNotes: text("style_notes").notNull().default(""),
    /** Dev accounts (DEV_NUMBERS): can text "reset". */
    isTestUser: boolean("is_test_user").notNull().default(false),
    /** Their first text. */
    consentAt: timestamp("consent_at", { withTimezone: true }).notNull(),
    /** Set when they opt out; cleared when they text again. */
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    /** Set when ZOH stops its own texts after days of silence (a `went_quiet` flag); cleared when they text. */
    autoTextsPausedAt: timestamp("auto_texts_paused_at", { withTimezone: true }),
    /** The coach never sees messages from before this (moved by "reset"). */
    contextStartedAt: timestamp("context_started_at", { withTimezone: true }).notNull(),
    /** Set by "forget everything": memory never reads or searches texts from before this. */
    memorySince: timestamp("memory_since", { withTimezone: true }),
    /** Test mode (#14): how far a dev account's clock is ahead of real time, moved by "jump"; 0 for everyone else. */
    clockOffsetMs: bigint("clock_offset_ms", { mode: "number" }).notNull().default(0),
    /** Staging and production (#82): which app a dev number is on, set by "env staging" / "env production". Testers are always on production. */
    route: text("route", { enum: ["production", "staging"] }).notNull().default("production"),
    /** Synthetic testers (#142): the fixture scenario name; null for real testers. */
    scenario: text("scenario"),
    /** The last local day the nightly memory pass has written; null until its first run. */
    memoryThrough: date("memory_through", { mode: "string" }),
    /** #334: set when a schedule hook queues a planner review; cleared when the dispatcher runs it after 2 min. */
    reviewQueuedAt: timestamp("review_queued_at", { withTimezone: true }),
    /** #465 F9: how many times the queued review has been attempted without success. */
    reviewRetries: integer("review_retries"),
    /** #465 F9: when the last review attempt ran (for backoff calculation). */
    reviewLastAttemptAt: timestamp("review_last_attempt_at", { withTimezone: true }),
    /** #366: whether the planner may add texts of its own beyond their rules; they can turn those off. */
    plannerExtras: boolean("planner_extras").notNull().default(true),
    /** #345: consent note for production export ("agreed on onboarding call, Dec 2026"). Null = no export allowed. */
    checkpointOk: text("checkpoint_ok"),
    /** #345: which checkpoint is loaded (the name), or null for the tester's own account. */
    loadedCheckpoint: text("loaded_checkpoint"),
    /** #345: when the current checkpoint was loaded. */
    loadedAt: timestamp("loaded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("testers_phase_check", sql`${t.phase} in ('call', 'onboarding', 'planning', 'active')`),
    check("testers_time_zone_status_check", sql`${t.timeZoneStatus} in ('assumed_eastern', 'needs_city', 'confirmed')`),
    check("testers_route_check", sql`${t.route} in ('production', 'staging')`),
  ],
);

export type PlanQuestionKey = "what" | "where" | "when" | "how_long" | "tracks_with";
/** A plan question that applies to a goal. Questions not listed don't apply. */
export interface PlanQuestion {
  key: PlanQuestionKey;
  /** Onboarding isn't done until every required question is answered. */
  required: boolean;
  /** What the question means for this goal, when it isn't the obvious reading. */
  note?: string;
}

/** The starting goals; seeded by the migration. */
export const goals = pgTable("goals", {
  slug: text("slug").primaryKey(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  sortOrder: integer("sort_order").notNull(),
  planQuestions: jsonb("plan_questions").$type<PlanQuestion[]>().notNull(),
});

/** What onboarding has learned for one tester and goal; feature 5 turns it into the plan. */
export const planInputs = pgTable(
  "plan_inputs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    what: text("what"),
    where: text("where"),
    when: text("when"),
    howLong: text("how_long"),
    tracksWith: text("tracks_with"),
    extraNotes: jsonb("extra_notes").$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("plan_inputs_tester_goal_unique").on(t.testerId, t.goalSlug)],
);

export const GOAL_ROLES = ["focus", "maintenance", "dropped"] as const;
export type GoalRole = (typeof GOAL_ROLES)[number];

/**
 * Every goal a tester has (spec: GitHub issues "Step log and next step" and "Founder console"). The
 * focus goal has nudges, proof and the streak; maintenance goals get light check-ins; a dropped goal
 * was replaced and its streak is frozen. `testers.goal_slug` stays the focus goal.
 */
export const testerGoals = pgTable(
  "tester_goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    role: text("role", { enum: GOAL_ROLES }).notNull(),
    nudges: boolean("nudges").notNull().default(true),
    proof: boolean("proof").notNull().default(true),
    /** Maintenance check-ins a week; 0 for the focus goal. */
    checkinsPerWeek: integer("checkins_per_week").notNull().default(0),
    /** When it took its current role. */
    roleSince: timestamp("role_since", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("tester_goals_tester_goal_unique").on(t.testerId, t.goalSlug),
    uniqueIndex("tester_goals_one_focus_idx").on(t.testerId).where(sql`${t.role} = 'focus'`),
    check("tester_goals_role_check", sql`${t.role} in ('focus', 'maintenance', 'dropped')`),
  ],
);

export const PLAN_STATUSES = ["draft", "locked"] as const;
/** How a version after lock differs: deepen keeps the streak, upgrade starts a new one, other keeps it. */
export const CHANGE_KINDS = ["deepen", "upgrade", "other"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
/** How a plan's proof is shown, as the coach and founders can choose it (#163: a document or a video too). */
export const PROOF_METHODS = ["photo", "screenshot", "voice", "document", "video"] as const;
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
/** #155: the plan fields a founder's adjust proposes (the plans table's names). */
export interface PlanChanges {
  stepTime?: string;
  place?: string;
  days?: Weekday[];
  proof?: (typeof PROOF_METHODS)[number];
  proofNote?: string;
  minutes?: number;
}
/** A plan can't lock with fewer step days than this (spec: "Plan agreement"). */
export const MIN_DAYS_PER_WEEK = 3;

/**
 * A tester's plan. At most one draft (what ZOH is proposing) per tester; locked versions are never
 * changed or deleted: a change after lock is a new version. The latest locked one is the plan.
 */
export const plans = pgTable(
  "plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    status: text("status", { enum: PLAN_STATUSES }).notNull(),
    /** Locked versions count up from 1 per tester; null for a draft. */
    version: integer("version"),
    /** A one-time step for day 1, when one helps ("dumbbells next to your bed"). */
    setupStep: text("setup_step"),
    /** What they do, specific enough to just do it. Day 1's step; later days pick their own (#76). */
    step: text("step").notNull(),
    /** Where they're headed, when they have somewhere ("run a mile without stopping by Nov 14"). Optional. */
    destination: text("destination"),
    place: text("place"),
    /** Local "HH:MM". */
    stepTime: text("step_time").notNull(),
    days: jsonb("days").$type<Weekday[]>().notNull(),
    proof: text("proof", { enum: PROOF_METHODS }).notNull(),
    /** Which photo, screenshot or voice note ("Whoop strain screenshot"). */
    proofNote: text("proof_note"),
    reason: text("reason").notNull(),
    /** How long the step takes, in minutes (when the follow-up goes out); null if unknown. */
    minutes: integer("minutes"),
    /** Their local day 1, set on lock. */
    startDate: date("start_date", { mode: "string" }),
    /** Their words when they committed. */
    commitment: text("commitment"),
    /** A temporary lighter plan's last local day; after it, the version before applies again. */
    endsOn: date("ends_on", { mode: "string" }),
    /** Versions after the first: how it differs from the one before. Null for a goal's first lock. */
    changeKind: text("change_kind", { enum: CHANGE_KINDS }),
    /** Every locked version waits for a founder look. Nobody is notified yet. */
    needsReview: boolean("needs_review").notNull().default(false),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("plans_tester_version_unique").on(t.testerId, t.version),
    index("plans_tester_idx").on(t.testerId),
    check("plans_status_check", sql`${t.status} in ('draft', 'locked')`),
    check("plans_proof_check", sql`${t.proof} in ('photo', 'screenshot', 'voice', 'document', 'video')`),
    check("plans_change_kind_check", sql`${t.changeKind} in ('deepen', 'upgrade', 'other')`),
  ],
);

export const CHECKIN_ANSWERS = ["kept_up", "mostly", "stopped"] as const;
export type CheckinAnswer = (typeof CHECKIN_ANSWERS)[number];

/** A maintenance goal's light self-reported question, folded into a kickoff; the answer, once they give one. */
export const maintenanceCheckins = pgTable(
  "maintenance_checkins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    /** Their local date it was asked. */
    date: date("date", { mode: "string" }).notNull(),
    /** The text that asked it. */
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    /** Null until they answer; "mostly" still counts as kept up. */
    answer: text("answer", { enum: CHECKIN_ANSWERS }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("maintenance_checkins_tester_goal_idx").on(t.testerId, t.goalSlug, t.date),
    check("maintenance_checkins_answer_check", sql`${t.answer} in ('kept_up', 'mostly', 'stopped')`),
  ],
);

export const SUGGESTION_KINDS = ["deepen", "upgrade", "new_focus"] as const;
/**
 * #155: a founder's change to the tester's own plan (time, place, days, proof, length), raised by
 * ZOH and made only on the tester's yes. Only founders file it, from the console chat: never a kind
 * the coach or a Change form offers.
 */
export const PLAN_ADJUST = "adjust";
export const SUGGESTION_ROW_KINDS = [...SUGGESTION_KINDS, PLAN_ADJUST] as const;
export const SUGGESTION_SOURCES = ["coach", "tester", "founder"] as const;
/** withdrawn (#155): the founders took it back, or the tester texted stop, before it played out. */
export const SUGGESTION_DECISIONS = ["waiting", "approved", "changed", "rejected", "withdrawn"] as const;
export const SUGGESTION_OUTCOMES = ["delivered", "agreed", "declined"] as const;

/**
 * When a request in ZOH's words reaches the tester (and, #214, when a founder's next step or plan change is raised): naturally (the morning text or ZOH's next reply),
 * only with the morning text, or as its own text at a set time (a manual nudge).
 */
export const REQUEST_DELIVERIES = ["natural", "morning", "own_text"] as const;
export type RequestDelivery = (typeof REQUEST_DELIVERIES)[number];

/**
 * One record per next step: who raised it, what and why, the founders' decision and what happened
 * after. Never deleted: it's the coach's future training material.
 */
export const suggestions = pgTable(
  "suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** The goal it builds on. */
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    kind: text("kind", { enum: SUGGESTION_ROW_KINDS }).notNull(),
    raisedBy: text("raised_by", { enum: SUGGESTION_SOURCES }).notNull(),
    /** A founder's name, when a founder raised it. */
    raisedByName: text("raised_by_name"),
    proposal: text("proposal").notNull(),
    /** The coach's reasoning (or the tester's words, for their own request). */
    reasoning: text("reasoning"),
    /** new_focus only: the goal they'd move to. */
    newGoalSlug: text("new_goal_slug").references(() => goals.slug),
    decision: text("decision", { enum: SUGGESTION_DECISIONS }).notNull().default("waiting"),
    decidedBy: text("decided_by"),
    decisionReason: text("decision_reason"),
    /** What was approved, when the founders changed it. */
    decidedKind: text("decided_kind", { enum: SUGGESTION_KINDS }),
    decidedProposal: text("decided_proposal"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    outcome: text("outcome", { enum: SUGGESTION_OUTCOMES }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    outcomeAt: timestamp("outcome_at", { withTimezone: true }),
    /** The plan version it made. */
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    /** adjust only (#155): the plan fields the founders proposed. */
    planChanges: jsonb("plan_changes").$type<PlanChanges>(),
    /** adjust only: what the tester changed from the proposal, in plain words ("time 08:00, not 07:30"). */
    outcomeNote: text("outcome_note"),
    /** #214: when ZOH raises a founder's proposal (natural, unless the founders said morning or now). */
    delivery: text("delivery", { enum: REQUEST_DELIVERIES }).notNull().default("natural"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("suggestions_tester_idx").on(t.testerId, t.createdAt),
    check("suggestions_kind_check", sql`${t.kind} in ('deepen', 'upgrade', 'new_focus', 'adjust')`),
    check("suggestions_raised_by_check", sql`${t.raisedBy} in ('coach', 'tester', 'founder')`),
    check("suggestions_decision_check", sql`${t.decision} in ('waiting', 'approved', 'changed', 'rejected', 'withdrawn')`),
    check("suggestions_decided_kind_check", sql`${t.decidedKind} in ('deepen', 'upgrade', 'new_focus')`),
    check("suggestions_outcome_check", sql`${t.outcome} in ('delivered', 'agreed', 'declined')`),
    check("suggestions_delivery_check", sql`${t.delivery} in ('natural', 'morning', 'own_text')`),
  ],
);

export const CONSOLE_KINDS = ["founder", "coach", "alert", "summary", "note", "request", "draft"] as const;
export type ConsoleKind = (typeof CONSOLE_KINDS)[number];
/** sending (#155): claimed by the text going out now, so a cancel can't race it. */
export const REQUEST_STATUSES = ["pending", "sending", "sent", "done", "cancelled"] as const;
/** #155: what the console chat proposes to do for a founder, until one confirms it. */
export const DRAFT_STATUSES = ["draft", "confirmed", "cancelled", "failed"] as const;
/** #169: what came of a team question ZOH asked: their answer, or they talked past it. */
export const ANSWER_STATUSES = ["answered", "dodged"] as const;
export type AnswerStatus = (typeof ANSWER_STATUSES)[number];
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/**
 * One console thread per tester (spec: GitHub issue "Founder console"): the founders' messages, the
 * console coach's replies, alerts, weekly summaries, notes for the coach and requests to reach the tester.
 */
export const consoleMessages = pgTable(
  "console_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CONSOLE_KINDS }).notNull(),
    /** A founder's name, "zoh" for the coach, null for alerts and summaries. */
    author: text("author"),
    body: text("body").notNull(),
    /** Alerts: what kind of event (a flag kind, milestone, second_miss…). */
    topic: text("topic"),
    /** Alerts: one per event, so each fires once. */
    eventKey: text("event_key").unique(),
    /** Alerts: the one-line why, written in the background. */
    why: text("why"),
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    suggestionId: uuid("suggestion_id").references(() => suggestions.id, { onDelete: "set null" }),
    /** Requests: where they stand. */
    requestStatus: text("request_status", { enum: REQUEST_STATUSES }),
    /** Requests: send the body word for word, not in ZOH's words. */
    exact: boolean("exact").notNull().default(false),
    /** Requests: skip quiet hours (and only that). */
    sendNow: boolean("send_now").notNull().default(false),
    /** Requests: not before this (for its own text: when it goes). */
    dueAt: timestamp("due_at", { withTimezone: true }),
    /** Requests in ZOH's words: where they ride (see REQUEST_DELIVERIES). */
    delivery: text("delivery", { enum: REQUEST_DELIVERIES }).notNull().default("natural"),
    /** Requests: still pending after this, it's dropped with a note in the thread instead of sent late. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    /** Requests (#188): when the text going out claimed it ("sending"), so one left by a crash can be let go. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** Requests: the text to the tester that carried it. */
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    seenAt: timestamp("seen_at", { withTimezone: true }),
    seenBy: text("seen_by"),
    /** Drafts (#155): the console chat's capability, its input, and where the draft stands. */
    draftAction: text("draft_action"),
    draftInput: jsonb("draft_input"),
    draftStatus: text("draft_status", { enum: DRAFT_STATUSES }),
    /** Drafts: what doing it did, or why it couldn't. */
    draftResult: text("draft_result"),
    /** Requests (#169): a question for the tester, whose answer comes back to the founders. */
    question: boolean("question").notNull().default(false),
    /** Requests (#169): raise an alert when they answer, talk past it, or don't answer in a day. */
    alertOnAnswer: boolean("alert_on_answer").notNull().default(true),
    /** Requests (#169): their answer, close to their words, or (dodged) what they said instead. */
    answer: text("answer"),
    answerStatus: text("answer_status", { enum: ANSWER_STATUSES }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    /** #168: a file the founders attached (their line, and the request it became), in the private bucket. */
    mediaKey: text("media_key"),
    mediaContentType: text("media_content_type"),
    mediaName: text("media_name"),
    /** #168: what the file shows or says, read once when it's attached (for the console coach). */
    mediaAccount: text("media_account"),
    /** #168: a video longer than ZOH watches: only its start was watched. */
    mediaPartial: boolean("media_partial").notNull().default(false),
    /** #168: the file on Sendblue's media host, sent with the text; #407: uploaded as the text goes out. */
    sendblueMediaUrl: text("sendblue_media_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("console_messages_tester_created_idx").on(t.testerId, t.createdAt),
    check("console_messages_kind_check", sql`${t.kind} in ('founder', 'coach', 'alert', 'summary', 'note', 'request', 'draft')`),
    check("console_messages_request_status_check", sql`${t.requestStatus} in ('pending', 'sending', 'sent', 'done', 'cancelled')`),
    check("console_messages_draft_status_check", sql`${t.draftStatus} in ('draft', 'confirmed', 'cancelled', 'failed')`),
    check("console_messages_delivery_check", sql`${t.delivery} in ('natural', 'morning', 'own_text')`),
    check("console_messages_answer_status_check", sql`${t.answerStatus} in ('answered', 'dodged')`),
  ],
);

/**
 * #158: the team's lasting guidance on how to coach one tester ("more curious with her"). The coach reads every
 * line on every text, never quotes it, and their own request beats it. Changes only when a founder edits it.
 */
export const coachingGuidance = pgTable("coaching_guidance", {
  id: uuid("id").primaryKey().defaultRandom(),
  testerId: uuid("tester_id")
    .notNull()
    .references(() => testers.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  /** The founder who wrote or last edited it. */
  author: text("author").notNull(),
  /** Their own request that overrides it ("chill out"), saved by the coach; cleared when a founder edits the line. */
  overriddenBy: text("overridden_by"),
  overriddenAt: timestamp("overridden_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type CoachingGuidance = typeof coachingGuidance.$inferSelect;

export const COACHING_AREAS = ["guidance", "style", "learned"] as const;
export const COACHING_ACTIONS = ["add", "edit", "remove", "clear"] as const;

/** #158: every change to how one tester is coached (guidance, their style requests, learned preferences), and who made it. */
export const coachingChanges = pgTable(
  "coaching_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    area: text("area", { enum: COACHING_AREAS }).notNull(),
    action: text("action", { enum: COACHING_ACTIONS }).notNull(),
    from: text("from"),
    to: text("to"),
    /** A founder's name, "tester" or "ZOH". */
    by: text("by").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("coaching_changes_tester_at_idx").on(t.testerId, t.at),
    check("coaching_changes_area_check", sql`${t.area} in ('guidance', 'style', 'learned')`),
    check("coaching_changes_action_check", sql`${t.action} in ('add', 'edit', 'remove', 'clear')`),
  ],
);

export type CoachingChange = typeof coachingChanges.$inferSelect;

/** Things for the founders to look at later (e.g. an off-list goal). Saved only; nobody is notified. */
export const flags = pgTable(
  "flags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("flags_tester_idx").on(t.testerId)],
);

export const PAUSE_END_REASONS = ["tester", "end_date", "stop", "reset", "restart"] as const;
export type PauseEndReason = (typeof PAUSE_END_REASONS)[number];

/**
 * A break the tester asked for (spec: GitHub issue "Commands and safety"): ZOH starts no texts while
 * one is open, and a step day that ends inside it is never closed as missed. At most one open per tester.
 */
export const pauses = pgTable(
  "pauses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** Their local date they said they'd be back: the pause lifts when that day's quiet hours end. */
    until: date("until", { mode: "string" }),
    /** Why they wanted the break, in a few words. */
    reason: text("reason"),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: text("ended_by", { enum: PAUSE_END_REASONS }),
  },
  (t) => [
    index("pauses_tester_idx").on(t.testerId),
    uniqueIndex("pauses_one_open_idx").on(t.testerId).where(sql`${t.endedAt} is null`),
    check("pauses_ended_by_check", sql`${t.endedBy} in ('tester', 'end_date', 'stop', 'reset', 'restart')`),
  ],
);

export const STEP_DAY_STATUSES = ["done", "done_reduced", "missed"] as const;
/** The coach's read of the day's proof: clear or plausible counts; unclear or doesnt_match doesn't (yet). */
export const PROOF_VERDICTS = ["clear", "plausible", "unclear", "doesnt_match"] as const;
export type ProofVerdict = (typeof PROOF_VERDICTS)[number];
export type StepDayStatus = (typeof STEP_DAY_STATUSES)[number];
/** How hard a day's step is vs. the step before (#88): only to measure progression. */
export const STEP_KINDS = ["first", "same", "easier", "harder"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * One row per tester and local day that has something to record: the step done (full or reduced)
 * or missed, a time moved for today only, or when they said they were on it.
 */
export const stepDays = pgTable(
  "step_days",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** Their local date. */
    date: date("date", { mode: "string" }).notNull(),
    /** The plan version that applied that day. */
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    status: text("status", { enum: STEP_DAY_STATUSES }),
    /** Local "HH:MM" for this day only. */
    movedTime: text("moved_time"),
    /** When they said they were doing it or about to: skips that day's check-in. */
    onItAt: timestamp("on_it_at", { withTimezone: true }),
    /** When they said yes to this day's step (or moved it): it's settled, so the coach doesn't re-say it (#42). */
    agreedAt: timestamp("agreed_at", { withTimezone: true }),
    /** What they did, in a few words. */
    note: text("note"),
    /** The coach's verdict on the latest proof for this day. */
    proofVerdict: text("proof_verdict", { enum: PROOF_VERDICTS }),
    /** What the coach saw or heard in that proof, in a line. */
    proofSeen: text("proof_seen"),
    /** Set while unclear proof is being sorted out: holds the day's check-in and follow-up. */
    proofPendingAt: timestamp("proof_pending_at", { withTimezone: true }),
    /** This day's step, picked by the coach (#76); null falls back to the plan's step. */
    step: text("step"),
    /** This day's length when it differs from the plan's. */
    stepMinutes: integer("step_minutes"),
    /** This day's proof when it differs from the plan's ("a screenshot of the membership"). */
    stepProof: text("step_proof"),
    /** How hard this step is vs. the one before (#88); null on days saved before it was recorded. */
    stepKind: text("step_kind", { enum: STEP_KINDS }),
    /** How it went, in their words, summed up in a line by the coach (#77): what the next step builds on. */
    reflection: text("reflection"),
    /**
     * #93: they said how it went (feel, difficulty, effort, room, what to change), not only a lesson.
     * Null on days from before it was recorded (the migration adds it without a default for them), so
     * the reflection rate counts from that release and the console shows "not recorded".
     */
    howItWentSaid: boolean("how_it_went_said").default(false),
    /** What got in the way, in a line, on a missed, smaller or easier day, if they said (#93). */
    inTheWay: text("in_the_way"),
    /** #157: what went well, with something behind it, in a line, if they said. */
    wentWell: text("went_well"),
    /** #157: what they'd do differently next time, in a line, if they said. */
    differently: text("differently"),
    /** #160: what this step shows they can now do, from the proof and their words. Console only, never on ZOH's sheet. */
    canDo: text("can_do"),
    /** #160: what's still shaky, to work on later, from the proof and their words. */
    gaps: text("gaps"),
    /** ZOH's candid take on the day, 1 to 2 sentences, for the founders only: never in the coach's state or a text (#93). */
    coachTake: text("coach_take"),
    /** Why this day's step, in a line, as the coach set it (#93): the step log's "Next step" reason. */
    nextReason: text("next_reason"),
    /** #211: when it was first marked done: the reflection's texts are counted from here. */
    doneAt: timestamp("done_at", { withTimezone: true }),
    /** #211: when the reflection first saved a real answer (how it went, what went well, in the way, differently, a lesson). */
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    /** #211: when ZOH said the reflection had landed, which opens the next step. */
    landedAt: timestamp("landed_at", { withTimezone: true }),
    /** #211: what ZOH understood when it landed, or the tester's own words wanting to wrap up. */
    landedReason: text("landed_reason"),
    /** #211: how it landed: ZOH understood enough, or the tester asked to wrap up (exit). */
    landedBy: text("landed_by", { enum: ["understood", "exit"] }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("step_days_tester_date_unique").on(t.testerId, t.date),
    check("step_days_status_check", sql`${t.status} in ('done', 'done_reduced', 'missed')`),
    check("step_days_proof_verdict_check", sql`${t.proofVerdict} in ('clear', 'plausible', 'unclear', 'doesnt_match')`),
    check("step_days_step_kind_check", sql`${t.stepKind} in ('first', 'same', 'easier', 'harder')`),
  ],
);

export const TAKEAWAY_EVIDENCE = ["explained", "applied", "recalled"] as const;
export type TakeawayEvidence = (typeof TAKEAWAY_EVIDENCE)[number];

/**
 * A lesson from a step (#77), one line, with what shows they have it: explained in their own words,
 * or applied in a step. The step designer builds them into steps; "recalled" stays only for rows saved before #314
 * removed recall (they count as neither understood nor explained).
 */
export const takeaways = pgTable(
  "takeaways",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    goalSlug: text("goal_slug")
      .notNull()
      .references(() => goals.slug),
    /** Their local date. */
    day: date("day", { mode: "string" }).notNull(),
    text: text("text").notNull(),
    evidence: text("evidence", { enum: TAKEAWAY_EVIDENCE }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("takeaways_tester_day_idx").on(t.testerId, t.day),
    check("takeaways_evidence_check", sql`${t.evidence} in ('explained', 'applied', 'recalled')`),
  ],
);

/**
 * "skipped": the coach found the morning's conversation already covered the kickoff (#42), or gave the
 * Sunday recap in conversation (#78, kind "lookback"), or Monday's first text gave the one owed (#110); nothing was sent.
 * "owed" (#110, kind "lookback" only): the recap was due Sunday but they hadn't answered 3 texts, so Monday's
 * morning text (or their first reply) gives it instead.
 */
export const NUDGE_STATUSES = ["claimed", "sent", "failed", "skipped", "held", "owed"] as const;

/**
 * Texts ZOH starts on its own. A row is claimed before the text is written, so a slot goes out
 * at most once per tester, local date and kind, across ticks and restarts.
 */
export const nudges = pgTable(
  "nudges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** Their local date. */
    date: date("date", { mode: "string" }).notNull(),
    /** The slot: kickoff, checkin, followup, stall… */
    kind: text("kind").notNull(),
    /** What the coach was asked to write (kickoff, rest_day, checkin…). */
    moment: text("moment").notNull(),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    status: text("status", { enum: NUDGE_STATUSES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("nudges_tester_date_kind_unique").on(t.testerId, t.date, t.kind),
    check("nudges_status_check", sql`${t.status} in ('claimed', 'sent', 'failed', 'skipped', 'held', 'owed')`),
  ],
);


/**
 * Coach memory (spec: GitHub issue "Coach memory"): one small wiki per tester. Their own page,
/** Texts behind a forgotten fact: memory search skips them from then on. */
export const memoryForgotten = pgTable(
  "memory_forgotten",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("memory_forgotten_unique").on(t.testerId, t.messageId)],
);

// --- Memory tables (#250) ---

export const MEMORY_PAGE_KINDS = ["root", "coaching", "people", "places", "area", "project", "goal", "person", "place"] as const;
export type MemoryPageKind = (typeof MEMORY_PAGE_KINDS)[number];
export const MEMORY_PAGE_STATUSES = ["active", "paused", "done", "dropped", "past"] as const;
export type MemoryPageStatus = (typeof MEMORY_PAGE_STATUSES)[number];

/**
 * #250: the memory tree. At most 3 tiers (0-2). Root, Coaching, People and Places are required
 * (one each per tester, created by code). Person pages sit under People, place pages under Places,
 * goal pages under an area. The tree is the only structure code walks.
 */
export const memoryPages = pgTable(
  "memory_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => memoryPages.id, { onDelete: "cascade" }),
    tier: integer("tier").notNull(),
    kind: text("kind", { enum: MEMORY_PAGE_KINDS }).notNull(),
    title: text("title").notNull(),
    /** Alternate names (Ana / Anna, Marc / Marco). */
    otherNames: text("other_names").array().notNull().default(sql`'{}'::text[]`),
    /** 1 to 3 sentences, permanent facts only. */
    about: text("about").notNull().default(""),
    status: text("status", { enum: MEMORY_PAGE_STATUSES }).notNull().default("active"),
    /** Goal pages only; references the tracker goal. */
    goalSlug: text("goal_slug").references(() => goals.slug),
    /** #420: optional link to the goal page that produced this one (e.g. "decided on UX" → new goal "Land a UX job"). */
    linkedGoalPageId: uuid("linked_goal_page_id").references((): AnyPgColumn => memoryPages.id, { onDelete: "set null" }),
    /** #444: goal pages only. When the nightly pass checked where the page sits (once, the night after it's created). */
    placementCheckedAt: timestamp("placement_checked_at", { withTimezone: true }),
    /** #444: goal pages only. When the nightly pass reviewed the page after the goal ended (once per ending). */
    closingReviewedAt: timestamp("closing_reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_pages_tester_idx").on(t.testerId),
    // Exactly one root per tester
    uniqueIndex("memory_pages_one_root_idx").on(t.testerId).where(sql`${t.kind} = 'root'`),
    // Exactly one coaching per tester
    uniqueIndex("memory_pages_one_coaching_idx").on(t.testerId).where(sql`${t.kind} = 'coaching'`),
    // Exactly one people per tester
    uniqueIndex("memory_pages_one_people_idx").on(t.testerId).where(sql`${t.kind} = 'people'`),
    // Exactly one places per tester
    uniqueIndex("memory_pages_one_places_idx").on(t.testerId).where(sql`${t.kind} = 'places'`),
    // One goal page per tester and goal
    uniqueIndex("memory_pages_one_goal_idx").on(t.testerId, t.goalSlug).where(sql`${t.kind} = 'goal'`),
    check("memory_pages_kind_check", sql`${t.kind} in ('root', 'coaching', 'people', 'places', 'area', 'project', 'goal', 'person', 'place')`),
    check("memory_pages_status_check", sql`${t.status} in ('active', 'paused', 'done', 'dropped', 'past')`),
    check("memory_pages_tier_check", sql`${t.tier} >= 0 and ${t.tier} <= 4`),
    // Root has no parent; everyone else does
    check("memory_pages_parent_check", sql`(${t.kind} = 'root' and ${t.parentId} is null) or (${t.kind} != 'root' and ${t.parentId} is not null)`),
    // #412: GIN index for full-text search on pages (title + about; other_names searched via the query, not the index)
    index("memory_pages_text_gin").using("gin", sql`to_tsvector('english', ${t.title} || ' ' || coalesce(${t.about}, ''))`),
  ],
);

export const MEMORY_ENTRY_TYPES = [
  "fact", "note", "unsure", "todo", "event", "followup", "result", "decision", "milestone",
  // #420 accountability kinds:
  "commitment", "rhythm", "step", "log", "judgment",
] as const;
export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];
/** #420: the accountability kinds that live on goal pages. */
export const ACCOUNTABILITY_ENTRY_TYPES = new Set<MemoryEntryType>(["commitment", "rhythm", "step", "log", "judgment"]);
/** #420: knowledge kinds that the rebuild deletes and re-files. */
export const KNOWLEDGE_ENTRY_TYPES = new Set<MemoryEntryType>(["fact", "note", "unsure", "decision", "event", "followup", "result"]);
export const MEMORY_ENTRY_STATUSES = ["current", "expired", "open", "done", "dropped", "paused"] as const;
export type MemoryEntryStatus = (typeof MEMORY_ENTRY_STATUSES)[number];
export const MEMORY_ORIGINS = ["stated", "inferred", "migrated"] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

/**
 * #250: typed entries on pages. Six types with status and optional dates.
 * A changed fact is a new entry that replaces the old one (replaces_id); corrections edit in place.
 */
export const memoryEntries = pgTable(
  "memory_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => memoryPages.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    type: text("type", { enum: MEMORY_ENTRY_TYPES }).notNull(),
    status: text("status", { enum: MEMORY_ENTRY_STATUSES }).notNull(),
    text: text("text").notNull(),
    detail: text("detail"),
    /** Required for todo, event, followup. */
    when: date("when", { mode: "string" }),
    /** The date the fact was true as of. */
    asOf: date("as_of", { mode: "string" }),
    origin: text("origin", { enum: MEMORY_ORIGINS }).notNull().default("stated"),
    /** #410: result entries: optional structured value (e.g. 68 out of 100, unit "%"). */
    value: numeric("value"),
    outOf: numeric("out_of"),
    unit: text("unit"),
    /** The tester's own text this came from. Null only when the sole source is a design run or step day. */
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    /** #284: or their onboarding call, filed from its transcripts once a founder approved its summary card. */
    sourceCallId: uuid("source_call_id").references((): AnyPgColumn => onboardingCalls.id, { onDelete: "cascade" }),
    /** The entry this one replaced (the world changed). */
    replacesId: uuid("replaces_id").references((): AnyPgColumn => memoryEntries.id, { onDelete: "set null" }),
    /** The tester's local date this was learned. */
    learnedOn: date("learned_on", { mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_entries_page_idx").on(t.pageId),
    index("memory_entries_tester_idx").on(t.testerId),
    check("memory_entries_type_check", sql`${t.type} in ('fact', 'note', 'unsure', 'todo', 'event', 'followup', 'result', 'decision', 'milestone', 'commitment', 'rhythm', 'step', 'log', 'judgment')`),
    check("memory_entries_status_check", sql`${t.status} in ('current', 'expired', 'open', 'done', 'dropped', 'paused')`),
    // Valid type/status pairs:
    //   fact/note/unsure/result/decision/judgment → current|expired
    //   commitment/rhythm → open|done|dropped|paused (#420 spec 12.7: pausing stops steps/needs)
    //   todo/event/followup/milestone/step/log → open|done|dropped
    check(
      "memory_entries_type_status_check",
      sql`(${t.type} in ('fact', 'note', 'unsure', 'result', 'decision', 'judgment') and ${t.status} in ('current', 'expired'))
          or (${t.type} in ('commitment', 'rhythm') and ${t.status} in ('open', 'done', 'dropped', 'paused', 'expired'))
          or (${t.type} in ('todo', 'event', 'followup', 'milestone', 'step', 'log') and ${t.status} in ('open', 'done', 'dropped'))`,
    ),
    // Dated types require a when. Undated: fact/note/unsure + commitment/rhythm/judgment/milestone (milestones hold dates in the detail table)
    check(
      "memory_entries_when_check",
      sql`${t.type} in ('fact', 'note', 'unsure', 'commitment', 'rhythm', 'judgment', 'milestone') or ${t.when} is not null`,
    ),
    check("memory_entries_origin_check", sql`${t.origin} in ('stated', 'inferred', 'migrated')`),
    // #410: source check dropped. sourceMessageId/sourceCallId stay for message/call sources (forget reads them).
    // file/step_day/design_run sources go in memory_entry_sources. Application code enforces at least one source
    // across the columns and the sources table.
    // #412: GIN index for full-text search on entries
    index("memory_entries_text_gin").using("gin", sql`to_tsvector('english', ${t.text} || ' ' || coalesce(${t.detail}, ''))`),
    // #420: index for walking the replace chain forward (old → successor)
    index("memory_entries_replaces_idx").on(t.replacesId),
  ],
);

/** #250: people linked to an entry (person pages, never locations). */
export const memoryEntryPeople = pgTable(
  "memory_entry_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => memoryPages.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("memory_entry_people_unique").on(t.entryId, t.pageId),
    index("memory_entry_people_entry_idx").on(t.entryId),
  ],
);

/** #410: additional sources for entries that cite files, step days, or design runs.
 *  Message/call sources stay on the entry's own columns (forget and schedule hooks read them).
 *  When an entry cites a file, sourceMessageId is also set to the file's message for forget coverage. */
export const MEMORY_SOURCE_KINDS = ["file", "step_day", "design_run"] as const;
export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];

export const memoryEntrySources = pgTable(
  "memory_entry_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: MEMORY_SOURCE_KINDS }).notNull(),
    /** The id of the referenced row (file id, step_day id, step_designs id). */
    refId: text("ref_id").notNull(),
    /** For file sources: page range (e.g. "12-18"). */
    pages: text("pages"),
    /** Short note: "what's there" for file pointers shown in memory. */
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_entry_sources_entry_idx").on(t.entryId),
    index("memory_entry_sources_tester_idx").on(t.testerId),
    check("memory_entry_sources_kind_check", sql`${t.kind} in ('file', 'step_day', 'design_run')`),
  ],
);

// ─── #420: Accountability detail table ──────────────────────────────────

export const ENDED_REASONS = ["done", "dropped", "forgotten"] as const;
export type EndedReason = (typeof ENDED_REASONS)[number];
export const MEASURE_TYPES = ["total", "threshold"] as const;
export type MeasureType = (typeof MEASURE_TYPES)[number];
export const MEASURE_DIRECTIONS = ["lower", "higher"] as const;
export type MeasureDirection = (typeof MEASURE_DIRECTIONS)[number];
export const STEP_PERIODS = ["day", "week"] as const;
export type StepPeriod = (typeof STEP_PERIODS)[number];
export const VERDICTS = ["kept", "partly_kept", "missed", "excused"] as const;
export const JUDGED_BY = ["coach", "planning_pass", "migration"] as const;
export type JudgedBy = (typeof JUDGED_BY)[number];
export type Verdict = (typeof VERDICTS)[number];
export const STREAK_CHOICES = ["carry", "restart"] as const;
/** #465 N25: how a missed verdict was reached. */
export const MISSED_BASES = ["said_no", "no_word"] as const;
export type MissedBasis = (typeof MISSED_BASES)[number];
export type StreakChoice = (typeof STREAK_CHOICES)[number];

/**
 * #420: Structured fields for accountability entry types (commitment, milestone, rhythm, step, log, judgment).
 * 1:1 with memoryEntries; keyed by entry_id. Knowledge kinds have no row here.
 * One flat table: the kinds share FK patterns, and Postgres stores nulls cheaply.
 */
export const memoryEntryAccountability = pgTable(
  "memory_entry_accountability",
  {
    entryId: uuid("entry_id")
      .primaryKey()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),

    // ── Commitment fields ──
    /** The quoted words of the yes. */
    quotedYes: text("quoted_yes"),
    /** The message the quote came from. */
    quoteMessageId: uuid("quote_message_id").references(() => messages.id, { onDelete: "set null" }),
    /** #465 N10: the message ZOH sent proposing the commitment (before the yes). */
    proposalMessageId: uuid("proposal_message_id").references(() => messages.id, { onDelete: "set null" }),
    /** #445: true when the migration couldn't find a verified yes; the coach gets a fresh one in conversation. */
    needsConfirmation: boolean("needs_confirmation"),
    /** ended_reason: done | dropped | forgotten. Null while active/paused. */
    endedReason: text("ended_reason", { enum: ENDED_REASONS }),
    /** Route version: incremented on any milestone write for this commitment. For concurrency. */
    routeVersion: integer("route_version").default(0),
    /** #442: route at risk — the model decides, code supplies the mechanical facts. */
    riskSince: date("risk_since", { mode: "string" }),
    riskReason: text("risk_reason"),

    // ── Milestone fields ──
    /** The commitment entry this milestone belongs to. */
    commitmentId: uuid("commitment_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** Hidden fractional order key for milestone ordering. String for arbitrary precision. */
    orderKey: text("order_key"),
    /** Measure type for progress tracking. */
    measureType: text("measure_type", { enum: MEASURE_TYPES }),
    measureLabel: text("measure_label"),
    measureAmount: numeric("measure_amount"),
    measureDirection: text("measure_direction", { enum: MEASURE_DIRECTIONS }),
    /** Is this the final milestone? */
    isFinal: boolean("is_final"),
    /** by-date or window (from/to). */
    byDate: date("by_date", { mode: "string" }),
    fromDate: date("from_date", { mode: "string" }),
    toDate: date("to_date", { mode: "string" }),
    /** The log entry that closed this milestone. */
    closedByLogId: uuid("closed_by_log_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    closedOn: date("closed_on", { mode: "string" }),
    /** Drop reason (kept as history). */
    dropReason: text("drop_reason"),

    // ── Rhythm fields ──
    /** Commitment IDs this rhythm serves (on the same goal page). */
    servesCommitments: text("serves_commitments").array(),
    /** Temporary version end date. */
    untilDate: date("until_date", { mode: "string" }),
    /** Streak handling on version change. */
    streakChoice: text("streak_choice", { enum: STREAK_CHOICES }),
    streakChoiceReason: text("streak_choice_reason"),
    /** #445: migration anchor — judgments before this date are excluded from streak computation. */
    streakAnchorDate: date("streak_anchor_date", { mode: "string" }),

    // ── Step fields ──
    /** The period this step covers (day or week). */
    period: text("period", { enum: STEP_PERIODS }),
    /** The rhythm version this step was designed under. */
    rhythmVersionId: uuid("rhythm_version_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** The milestone this step advances. */
    milestoneId: uuid("milestone_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** Or the to-do it fulfils. */
    todoId: uuid("todo_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** #465 N20: the planned day within a weekly period (local date), set by the planner and movable. */
    plannedDay: date("planned_day", { mode: "string" }),

    // ── Log fields ──
    /** Labelled amount: "2 modules", "5k time 26:10". */
    amountLabel: text("amount_label"),
    amountValue: numeric("amount_value"),
    /** Proof file pointer. */
    proofFileId: uuid("proof_file_id").references((): AnyPgColumn => files.id, { onDelete: "set null" }),
    /** When it actually happened (earlier than the message). */
    logAsOf: date("log_as_of", { mode: "string" }),
    /** The step this log fulfils (none = extra). */
    stepId: uuid("step_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** The milestone it counts toward. */
    logMilestoneId: uuid("log_milestone_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** #444: true when the log's amount pushes the milestone total past its measure target. */
    overDelivery: boolean("over_delivery"),

    // ── Judgment fields (separate judgment entry, one current per step) ──
    /** The step this judgment is about. */
    judgmentStepId: uuid("judgment_step_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** Verdict: kept, partly_kept, missed, excused. */
    verdict: text("verdict", { enum: VERDICTS }),
    verdictReason: text("verdict_reason"),
    /** #444: the rhythm text the verdict relies on (code checks it's a substring of the step's rhythm version). */
    rhythmQuote: text("rhythm_quote"),
    /** Log entry refs used for this judgment. */
    verdictLogIds: text("verdict_log_ids").array(),
    /** Constraint break notes. */
    constraintBreakNotes: text("constraint_break_notes"),
    /** Who made this judgment: "coach" (on proof/report) or "planning_pass" (period-end). */
    judgedBy: text("judged_by", { enum: JUDGED_BY }),
    /** #465 N25: how the missed verdict was reached: "said_no" (they reported not doing it) or "no_word" (no report). */
    missedBasis: text("missed_basis", { enum: MISSED_BASES }),
    /** #465 N25: what code showed the judge (the evidence text, distinct from the judge's narrative in verdictReason). */
    judgeEvidence: text("judge_evidence"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("mea_tester_idx").on(t.testerId),
    index("mea_commitment_idx").on(t.commitmentId),
    index("mea_milestone_idx").on(t.milestoneId),
    index("mea_step_idx").on(t.stepId),
    index("mea_log_milestone_idx").on(t.logMilestoneId),
    index("mea_rhythm_version_idx").on(t.rhythmVersionId),
    uniqueIndex("mea_order_key_idx").on(t.commitmentId, t.orderKey),
    index("mea_judgment_step_idx").on(t.judgmentStepId),
  ],
);
export type MemoryEntryAccountability = typeof memoryEntryAccountability.$inferSelect;

/** #411: media files the tester has sent, stored with searchable chunks. */
export const FILE_STATUSES = ["ready", "reading", "flagged", "failed", "error"] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

/** #481: how a saved piece of a file was produced, so raw content can be told from what a model wrote. */
export const FILE_CHUNK_METHODS = ["pdf-text", "document-text", "image-whole", "image-whole-backup", "image-strips", "speech-to-text", "video-watch"] as const;
export type FileChunkMethod = (typeof FILE_CHUNK_METHODS)[number];

export const files = pgTable(
  "files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** The inbound message this file came from (photos, documents, voice notes, videos). */
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "cascade" }),
    /** Or the onboarding call (call recordings). */
    callId: uuid("call_id").references((): AnyPgColumn => onboardingCalls.id, { onDelete: "cascade" }),
    /** image, document, audio, video (what the code stores, as the file tools see it). */
    kind: text("kind").notNull(),
    name: text("name"),
    /** Number of pages (documents) or null. */
    pages: integer("pages"),
    /** One-line summary (the old description; kept for file lists). */
    summary: text("summary"),
    status: text("status", { enum: FILE_STATUSES }).notNull().default("ready"),
    /** #481: why a read fell back or failed, in plain words (null when it went as expected). Never shown to ZOH. */
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("files_tester_idx").on(t.testerId),
    index("files_message_idx").on(t.messageId),
    // Exactly one of messageId or callId must be set
    check("files_source_check", sql`(${t.messageId} is not null) <> (${t.callId} is not null)`),
    // #423: one file per call
    uniqueIndex("files_call_id_unique").on(t.callId).where(sql`${t.callId} is not null`),
  ],
);
export type File = typeof files.$inferSelect;

/** #411: searchable chunks of a file. */
export const fileChunks = pgTable(
  "file_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** For documents: page range start. */
    pageFrom: integer("page_from"),
    /** For documents: page range end. */
    pageTo: integer("page_to"),
    /** For audio/video: seconds start. */
    secondsFrom: numeric("seconds_from"),
    /** For audio/video: seconds end. */
    secondsTo: numeric("seconds_to"),
    heading: text("heading"),
    text: text("text").notNull(),
    /** #481: how this piece was produced (FILE_CHUNK_METHODS). Never shown to ZOH. */
    method: text("method"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("file_chunks_file_idx").on(t.fileId),
    index("file_chunks_tester_idx").on(t.testerId),
    index("file_chunks_tsv_idx").using("gin", sql`to_tsvector('english', ${t.text})`),
  ],
);
export type FileChunk = typeof fileChunks.$inferSelect;

export const MEMORY_LINK_KINDS = ["related", "leads_to"] as const;
export type MemoryLinkKind = (typeof MEMORY_LINK_KINDS)[number];

/** #250: hint links between pages. Shown to the model, never followed by code. */
export const memoryLinks = pgTable(
  "memory_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromPageId: uuid("from_page_id")
      .notNull()
      .references(() => memoryPages.id, { onDelete: "cascade" }),
    toPageId: uuid("to_page_id")
      .notNull()
      .references(() => memoryPages.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: MEMORY_LINK_KINDS }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("memory_links_unique").on(t.fromPageId, t.toPageId, t.kind),
    check("memory_links_kind_check", sql`${t.kind} in ('related', 'leads_to')`),
  ],
);

/**
 * #250: one daily summary per tester and local date. A log beside the tree (decision 7).
 * Forget rewrites any summary whose day included a forgotten message.
 */
export const memoryDaily = pgTable(
  "memory_daily",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    date: date("date", { mode: "string" }).notNull(),
    summary: text("summary").notNull(),
    /** All message IDs from that day, filled by code (for forget to find affected summaries). */
    sourceMessageIds: text("source_message_ids").array().notNull().default(sql`'{}'::text[]`),
    /** #421: per-night atom records from the compare step (dispositions, cited entries, counts). */
    metadata: jsonb("metadata").$type<{ atoms: { index: number; disposition: string; text: string; source: string; targetPage?: string; existingRef?: string; citedText?: string; note?: string }[]; counts: { total: number; new: number; partial: number; update: number; held: number } }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("memory_daily_tester_date_unique").on(t.testerId, t.date),
    index("memory_daily_tester_idx").on(t.testerId),
    // #412: GIN index for full-text search on daily summaries
    index("memory_daily_summary_gin").using("gin", sql`to_tsvector('english', ${t.summary})`),
  ],
);

/**
 * #250: topics a tester asked to forget. The sensitive check reads these so a forgotten
 * topic is never refiled when it comes up again. Never shown to the coach, never rendered.
 */
export const memoryForgetTopics = pgTable(
  "memory_forget_topics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    topic: text("topic").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [index("memory_forget_topics_tester_idx").on(t.testerId)],
);

/**
 * Test mode (#14): each "jump" a dev account texted. The jump text is never a message (a ghost);
 * this is its record, and its Sendblue handle keeps a retried webhook from jumping twice.
 */
export const jumps = pgTable("jumps", {
  id: uuid("id").primaryKey().defaultRandom(),
  testerId: uuid("tester_id")
    .notNull()
    .references(() => testers.id, { onDelete: "cascade" }),
  /** What they texted, e.g. "jump 3h". */
  text: text("text").notNull(),
  sendblueHandle: text("sendblue_handle").notNull().unique(),
  /** The tester's clock before and after the jump; null until it has run. */
  fromAt: timestamp("from_at", { withTimezone: true }),
  toAt: timestamp("to_at", { withTimezone: true }),
  /** The log line sent back. */
  log: text("log"),
  /** Real time. */
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// --- Scheduler tables (#261) ---

export const SCHEDULE_ENTRY_STATUSES = ["pending", "claimed", "sent", "skipped", "cancelled", "missed", "failed"] as const;
export type ScheduleEntryStatus = (typeof SCHEDULE_ENTRY_STATUSES)[number];
export const SCHEDULE_CREATED_BY = ["planner", "coach", "wakeup", "founder"] as const;
export type ScheduleCreatedBy = (typeof SCHEDULE_CREATED_BY)[number];

/** #261: one wake-up: a text ZOH will send at `due_at`, with its purpose and what would make it wrong. */
export const scheduleEntries = pgTable(
  "schedule_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    /** After this the entry is `missed`, never sent late; default due_at + 2 h. */
    tooLateAt: timestamp("too_late_at", { withTimezone: true }).notNull(),
    purpose: text("purpose").notNull(),
    /** Why it was created, citing pointers, not restating facts. */
    why: text("why").notNull(),
    /** What would make this text wrong. */
    wrongIf: text("wrong_if"),
    /** Founder entries sent word for word, no model. */
    exactText: text("exact_text"),
    /**
     * #434: approved wording ZOH may adjust: if they've texted since it was approved or last edited, ZOH reviews it
     * (send as approved, change what no longer fits, or skip). False: locked, always word for word.
     */
    adjustable: boolean("adjustable").notNull().default(false),
    /** They asked for this text (skips unanswered cap). */
    testerAsked: boolean("tester_asked").notNull().default(false),
    /** Founder's "send now": skips quiet hours only (word-for-word texts). */
    sendNow: boolean("send_now").notNull().default(false),
    createdBy: text("created_by", { enum: SCHEDULE_CREATED_BY }).notNull(),
    /** Founder name or message id. */
    createdByRef: text("created_by_ref"),
    /** The rule this entry meets, if any. */
    ruleId: uuid("rule_id"),
    status: text("status", { enum: SCHEDULE_ENTRY_STATUSES }).notNull().default("pending"),
    /** One line when it resolves. */
    outcome: text("outcome"),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    /** Last planned or reviewed; "new since planned" counts from here. */
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("schedule_entries_tester_due_idx").on(t.testerId, t.dueAt),
    index("schedule_entries_tester_status_idx").on(t.testerId, t.status),
    check("schedule_entries_status_check", sql`${t.status} in ('pending', 'claimed', 'sent', 'skipped', 'cancelled', 'missed', 'failed')`),
    check("schedule_entries_created_by_check", sql`${t.createdBy} in ('planner', 'coach', 'wakeup', 'founder')`),
    check("schedule_entries_too_late_check", sql`${t.tooLateAt} >= ${t.dueAt}`),
  ],
);

export const SCHEDULE_POINTER_KINDS = ["memory_entry", "memory_page", "message", "plan", "goal"] as const;
export type SchedulePointerKind = (typeof SCHEDULE_POINTER_KINDS)[number];

/** #261: what an entry points at (memory, messages, plans, goals). Facts are read fresh through these. */
export const schedulePointers = pgTable(
  "schedule_pointers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => scheduleEntries.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SCHEDULE_POINTER_KINDS }).notNull(),
    ref: text("ref").notNull(),
  },
  (t) => [
    index("schedule_pointers_entry_idx").on(t.entryId),
    check("schedule_pointers_kind_check", sql`${t.kind} in ('memory_entry', 'memory_page', 'message', 'plan', 'goal')`),
    // #465 G10: exactly 8 hex chars for memory_entry, memory_page, and message kinds.
    // plan and goal kinds keep their original format (they're only in un-migrated rows).
    check("schedule_pointers_ref_format", sql`
      (${t.kind} IN ('memory_entry', 'memory_page', 'message') AND ${t.ref} ~ '^[0-9a-f]{8}$')
      OR ${t.kind} IN ('plan', 'goal')
    `),
  ],
);

export const SCHEDULE_LINK_KINDS = ["follows", "replaces", "merged_into"] as const;
export type ScheduleLinkKind = (typeof SCHEDULE_LINK_KINDS)[number];

/** #261: links between entries (follows, replaces, merged_into). */
export const scheduleLinks = pgTable(
  "schedule_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => scheduleEntries.id, { onDelete: "cascade" }),
    otherId: uuid("other_id")
      .notNull()
      .references(() => scheduleEntries.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SCHEDULE_LINK_KINDS }).notNull(),
  },
  (t) => [
    index("schedule_links_entry_idx").on(t.entryId),
    check("schedule_links_kind_check", sql`${t.kind} in ('follows', 'replaces', 'merged_into')`),
  ],
);

export const SCHEDULE_EVENT_KINDS = ["created", "changed", "reviewed", "woke", "blocked", "sent", "skipped", "cancelled", "missed", "failed"] as const;
export type ScheduleEventKind = (typeof SCHEDULE_EVENT_KINDS)[number];

/** #261: history for entries and rules, shown in the console. */
export const scheduleEvents = pgTable(
  "schedule_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id").references(() => scheduleEntries.id, { onDelete: "cascade" }),
    ruleId: uuid("rule_id"),
    at: timestamp("at", { withTimezone: true }).notNull(),
    kind: text("kind", { enum: SCHEDULE_EVENT_KINDS }).notNull(),
    by: text("by").notNull(),
    note: text("note"),
  },
  (t) => [
    index("schedule_events_entry_idx").on(t.entryId),
    index("schedule_events_rule_idx").on(t.ruleId),
    check("schedule_events_kind_check", sql`${t.kind} in ('created', 'changed', 'reviewed', 'woke', 'blocked', 'sent', 'skipped', 'cancelled', 'missed', 'failed')`),
  ],
);

export const RULE_DAYS = ["step_days", "rest_days", "every_day"] as const;
export const RULE_PHASES = ["onboarding", "active"] as const;
export const WINDOW_TYPES = ["clock", "relative_rhythm", "relative_milestone"] as const;
export type WindowType = (typeof WINDOW_TYPES)[number];
export const DAY_SEMANTICS = ["rhythm_applies", "rhythm_doesnt", "weekdays"] as const;
export type DaySemantics = (typeof DAY_SEMANTICS)[number];
export const GOAL_PROPOSAL_STATUSES = ["proposed", "raised", "dismissed"] as const;
export type GoalProposalStatus = (typeof GOAL_PROPOSAL_STATUSES)[number];

/** #261: the starting set of rules, versioned and upserted at startup from the seed file. Read-only in the console. */
export const ruleDefaults = pgTable("rule_defaults", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  guidance: text("guidance").notNull(),
  /** step_days, rest_days, every_day, or a mon..sun list (jsonb). */
  days: jsonb("days").$type<string | string[]>().notNull(),
  /** Local from/to, or relative to the plan (e.g. "wake_to_step_minus_60"). */
  window: jsonb("window").$type<{ from: string; to: string }>().notNull(),
  required: boolean("required").notNull(),
  phase: text("phase", { enum: RULE_PHASES }).notNull().default("active"),
  /** #442: clock (absolute times), relative_rhythm (offset from expected work time), relative_milestone (offset from milestone date). */
  windowType: text("window_type", { enum: WINDOW_TYPES }).notNull().default("clock"),
  /** #442: when the rule applies. Replaces the step_days/rest_days interpretation. */
  daySemantics: text("day_semantics", { enum: DAY_SEMANTICS }),
  /** #442: for relative_milestone rules — offset in days from the milestone date. */
  offsetDays: integer("offset_days"),
  version: integer("version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** #261: one tester's rules, copied from defaults and optionally customized by ZOH or founders. */
export const rules = pgTable(
  "rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    defaultId: uuid("default_id").references(() => ruleDefaults.id, { onDelete: "set null" }),
    defaultVersion: integer("default_version"),
    customized: boolean("customized").notNull().default(false),
    /** When a tester's text asked for it. */
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    guidance: text("guidance").notNull(),
    days: jsonb("days").$type<string | string[]>().notNull(),
    window: jsonb("window").$type<{ from: string; to: string }>().notNull(),
    required: boolean("required").notNull(),
    phase: text("phase", { enum: RULE_PHASES }).notNull().default("active"),
    /** #442: clock, relative_rhythm, or relative_milestone. */
    windowType: text("window_type", { enum: WINDOW_TYPES }).notNull().default("clock"),
    /** #442: when the rule applies. */
    daySemantics: text("day_semantics", { enum: DAY_SEMANTICS }),
    /** #442: optional scope — a rhythm or commitment entry ID this rule is scoped to. */
    scope: uuid("scope").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** #442: for relative_milestone rules — offset in days from the milestone date (-3 = 3 days before, 0 = on the day). */
    offsetDays: integer("offset_days"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("rules_tester_idx").on(t.testerId),
    index("rules_default_idx").on(t.defaultId),
    index("rules_scope_idx").on(t.scope),
  ],
);

/** #261: one row per rule, tester and local date: which entry met it, or why it was declined (optional rules only). */
export const scheduleNeeds = pgTable(
  "schedule_needs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ruleId: uuid("rule_id")
      .notNull()
      .references(() => rules.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    date: date("date", { mode: "string" }).notNull(),
    /** The entry that met this need. */
    entryId: uuid("entry_id").references(() => scheduleEntries.id, { onDelete: "set null" }),
    /** Why it was declined (optional rules only). */
    declined: text("declined"),
  },
  (t) => [
    unique("schedule_needs_rule_tester_date_unique").on(t.ruleId, t.testerId, t.date),
    index("schedule_needs_tester_date_idx").on(t.testerId, t.date),
  ],
);

/** #442: one row per rhythm per period (day/week) a rhythm applies. The planning pass populates expected_work_times; the dispatcher checks met_by. */
export const rhythmNeeds = pgTable(
  "rhythm_needs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    rhythmId: uuid("rhythm_id")
      .notNull()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    commitmentId: uuid("commitment_id")
      .notNull()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** day or week. */
    period: text("period", { enum: STEP_PERIODS }).notNull(),
    /** The local date (day) or the week's Monday (week). */
    periodDate: date("period_date", { mode: "string" }).notNull(),
    /** The step this need is for. One need per step. */
    stepId: uuid("step_id").references(() => memoryEntries.id, { onDelete: "cascade" }),
    /** Expected work times for this rhythm on this day, e.g. ["09:00", "13:00", "18:00"]. Rhythm-relative rules anchor to these. */
    expectedWorkTimes: text("expected_work_times").array(),
    /** Display cache only — not used for the unmet check. */
    metBy: text("met_by").array(),
    /** Why it was declined (the planning pass chose not to design a step). */
    declinedReason: text("declined_reason"),
    /** Timestamp of the last dispatcher review attempt for this need. */
    reviewRanAt: timestamp("review_ran_at", { withTimezone: true }),
    /** How many dispatcher review attempts have been made (0 = none, 3 = exhausted). */
    reviewAttempts: integer("review_attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("rhythm_needs_step_unique").on(t.stepId),
    index("rhythm_needs_tester_date_idx").on(t.testerId, t.periodDate),
    index("rhythm_needs_commitment_idx").on(t.commitmentId),
  ],
);
export type RhythmNeed = typeof rhythmNeeds.$inferSelect;

/** #442: every active commitment must have an upcoming wake-up before its current milestone's date (7 days if undated). */
export const silenceNeeds = pgTable(
  "silence_needs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    commitmentId: uuid("commitment_id")
      .notNull()
      .references(() => memoryEntries.id, { onDelete: "cascade" }),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    milestoneId: uuid("milestone_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    /** The schedule entry that satisfies this need. */
    nextWakeupEntryId: uuid("next_wakeup_entry_id").references(() => scheduleEntries.id, { onDelete: "set null" }),
    /** Why silence is acceptable (the planning pass or coach declined). */
    declinedReason: text("declined_reason"),
    /** The key the last review ran for: milestone ID, or "undated:<week-start>". Eligible when different from current. */
    reviewedFor: text("reviewed_for"),
    /** Timestamp of the last dispatcher review attempt. */
    lastReviewAt: timestamp("last_review_at", { withTimezone: true }),
    /** How many dispatcher review attempts (0 = none, 3 = exhausted). */
    reviewAttempts: integer("review_attempts").notNull().default(0),
    /** #465 F17: the key the attempts were counted for. Reset only when it changes. */
    attemptedForKey: text("attempted_for_key"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("silence_needs_commitment_unique").on(t.commitmentId),
    index("silence_needs_tester_idx").on(t.testerId),
  ],
);
export type SilenceNeed = typeof silenceNeeds.$inferSelect;

/** #442: the planning pass proposes goals from repeated signals. The coach raises them naturally. */
export const goalProposals = pgTable(
  "goal_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** What repeated signal the planning pass noticed. */
    signal: text("signal").notNull(),
    /** Message/entry refs that show the signal. */
    refs: jsonb("refs").$type<Record<string, string>>(),
    status: text("status", { enum: GOAL_PROPOSAL_STATUSES }).notNull().default("proposed"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("goal_proposals_tester_idx").on(t.testerId),
    index("goal_proposals_status_idx").on(t.testerId, t.status),
  ],
);
export type GoalProposal = typeof goalProposals.$inferSelect;

export const PLANNER_TRIGGERS = ["nightly", "console", "replan", "review", "rebuild"] as const;
export type PlannerTrigger = (typeof PLANNER_TRIGGERS)[number];

/** #261: one situation brief per planner run. The newest is current; history kept for the console. */
export const plannerBriefs = pgTable(
  "planner_briefs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    brief: text("brief").notNull(),
    /** What each claim cites. */
    refs: jsonb("refs").$type<Record<string, string>>().notNull().default({}),
    runId: text("run_id"),
    /** Cost of this planner run in dollars. */
    costUsd: text("cost_usd"),
    /** What triggered this run: nightly (after memory pass), console, replan, review. */
    trigger: text("trigger", { enum: PLANNER_TRIGGERS }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("planner_briefs_tester_at_idx").on(t.testerId, t.at)],
);

/** #465 F20: "partial" added — designed something but judge failed, or not every step was judged. */
export const PLANNER_RUN_STATUSES = ["started", "succeeded", "failed", "partial"] as const;
export type PlannerRunStatus = (typeof PLANNER_RUN_STATUSES)[number];

/** #268: each planner run attempt, including failures. The dedup counts these, not briefs. */
export const plannerRuns = pgTable(
  "planner_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: PLANNER_TRIGGERS }).notNull(),
    status: text("status", { enum: PLANNER_RUN_STATUSES }).notNull().default("started"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    costUsd: text("cost_usd"),
    error: text("error"),
    /** #261 follow-up #3: moments the planner considered and rejected (moment, why not). */
    rejected: jsonb("rejected").$type<{ moment: string; reason: string }[]>().default([]),
  },
  (t) => [
    index("planner_runs_tester_started_idx").on(t.testerId, t.startedAt),
  ],
);
export type PlannerRun = typeof plannerRuns.$inferSelect;

export const PERSON_NOTE_KINDS = ["card", "priorities"] as const;
export type PersonNoteKind = (typeof PERSON_NOTE_KINDS)[number];

/**
 * #311: who the person is (the card, ~300 words) and what matters to them now (Current priorities), written by the
 * 3 am memory pass and read at the top of every reply's person context. One row per tester and kind; each line cites
 * its refs, so a forget can drop the lines that cite what was forgotten.
 */
export const personNotes = pgTable(
  "person_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PERSON_NOTE_KINDS }).notNull(),
    text: text("text").notNull(),
    /** Their local day the notes reflect (memory filed through the day before): "as of", when a night fails. */
    asOf: date("as_of", { mode: "string" }).notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** The founders' edit of the card: kept and given to the writer every night, Sunday's rebuild included. */
    pinned: text("pinned"),
    editedBy: text("edited_by"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    costUsd: text("cost_usd"),
  },
  (t) => [unique("person_notes_tester_kind").on(t.testerId, t.kind)],
);
export type PersonNote = typeof personNotes.$inferSelect;

/** #311: each nightly writer attempt for a tester and local day: once a day, failures retried hourly. */
export const personNoteRuns = pgTable(
  "person_note_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    date: date("date", { mode: "string" }).notNull(),
    status: text("status", { enum: PLANNER_RUN_STATUSES }).notNull().default("started"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** How long the writer took, for the 3 am pass's length (recorded only, no alert). */
    durationMs: integer("duration_ms"),
    costUsd: text("cost_usd"),
    error: text("error"),
    /** #465 F27: atoms the writer didn't get to in this run, carried to the next night's pass. */
    unfiledAtoms: jsonb("unfiled_atoms"),
  },
  (t) => [index("person_note_runs_tester_date_idx").on(t.testerId, t.date)],
);

/**
 * #312: why the step designer was asked: the next step after a reflection, the week talk, a different step, a kickoff
 * overnight; PR B: their first plan, or a change to a locked plan beyond its time or length.
 */
export const DESIGN_PURPOSES = ["next_step", "week", "step_change", "overnight", "plan", "plan_change"] as const;
export type DesignPurpose = (typeof DESIGN_PURPOSES)[number];
/**
 * #312: ok; failed (an error); cut_off (it ran out of time and returned what it had); capped (over the day's designs,
 * never run). #370: asked (it returned one question in place of a step: `result` holds the question in `ask`, its
 * reason in `why`, and an empty `step`).
 */
export const DESIGN_STATUSES = ["ok", "failed", "cut_off", "capped", "asked"] as const;
export type DesignStatus = (typeof DESIGN_STATUSES)[number];

/** #312: the step the designer returned, in plain words for ZOH to present. */
export interface DesignResult {
  /** A step; for a plan, day 1's step (a change: the new usual step, when it changes). */
  step: string;
  /** A step only: vs. the step before. */
  kind?: "same" | "easier" | "harder";
  why: string;
  /** PR B: a plan's fields as propose_plan and change_plan take them (a change: only those that change). */
  plan?: DesignPlan;
  toward?: string;
  fallback?: string;
  ifThen?: string;
  resource?: string;
  alternatives?: string[];
  /** #370: the one question it returned in place of a step (status asked). On rows before #370: asked alongside a step. */
  ask?: string;
  /** Which of the rest go in ZOH's text (the step always does); the others only if they ask. Missing on early rows. */
  inText?: DesignSlot[];
}

/** #312 PR B: the plan fields a design gives, named as propose_plan takes them, so ZOH saves them as they are. */
export interface DesignPlan {
  destination?: string;
  setup_step?: string;
  place?: string;
  time?: string;
  days?: string[];
  minutes?: number;
  proof?: string;
  proof_note?: string;
}

/** #312: the parts of a design the designer can put in ZOH's text, beyond the step itself. */
export const DESIGN_SLOTS = ["why", "toward", "if_then", "fallback", "resource", "alternatives"] as const;
export type DesignSlot = (typeof DESIGN_SLOTS)[number];

/**
 * #312: a log of the step designer's runs, one row each: for the console, and so later designs see what was offered and
 * what became of it (worked out when read, against the step saved for that day). `savedAs` is the step ZOH saved for
 * `targetDate` from this design. Deleted on reset and on any forget: it's short-lived context, not memory.
 */
export const stepDesigns = pgTable(
  "step_designs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** Their local day it ran, for the daily cap. */
    day: date("day", { mode: "string" }).notNull(),
    targetDate: date("target_date", { mode: "string" }).notNull(),
    purpose: text("purpose", { enum: DESIGN_PURPOSES }).notNull(),
    /** Their words, for a change they asked for. */
    said: text("said"),
    status: text("status", { enum: DESIGN_STATUSES }).notNull(),
    result: jsonb("result").$type<DesignResult>(),
    /** What it looked up, a line each. */
    lookups: text("lookups"),
    model: text("model"),
    effort: text("effort"),
    costUsd: text("cost_usd"),
    durationMs: integer("duration_ms"),
    error: text("error"),
    savedAs: text("saved_as"),
    /** The text it was designed in reply to (none overnight). */
    messageId: uuid("message_id"),
  },
  (t) => [index("step_designs_tester_target_idx").on(t.testerId, t.targetDate)],
);
export type StepDesign = typeof stepDesigns.$inferSelect;

export const MEMORY_CHANGE_KINDS = ["added", "replaced", "closed", "corrected", "page_created"] as const;
export type MemoryChangeKind = (typeof MEMORY_CHANGE_KINDS)[number];

/** #261: the nightly changelog from the memory store. The planner's sweep reads it. */
export const memoryChanges = pgTable(
  "memory_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .references(() => testers.id, { onDelete: "cascade" }),
    /** The local date of the change (the night being processed, or today for live changes). */
    night: date("night", { mode: "string" }).notNull(),
    kind: text("kind", { enum: MEMORY_CHANGE_KINDS }).notNull(),
    entryId: uuid("entry_id").references(() => memoryEntries.id, { onDelete: "set null" }),
    pageId: uuid("page_id").references(() => memoryPages.id, { onDelete: "set null" }),
    summary: text("summary").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_changes_tester_night_idx").on(t.testerId, t.night),
    check("memory_changes_kind_check", sql`${t.kind} in ('added', 'replaced', 'closed', 'corrected', 'page_created')`),
  ],
);

export const CALL_RECORDING_STATUSES = ["uploaded", "transcribing", "summarizing", "ready", "failed"] as const;
export type CallRecordingStatus = (typeof CALL_RECORDING_STATUSES)[number];

/** #282: what ZOH suggests from recording 1, and what a founder confirms in the box. */
export interface CallBox {
  goalSlug?: string;
  step?: string;
  minutes?: number;
  timeZone?: string;
  proof?: (typeof PROOF_METHODS)[number];
  /** A line or two for ZOH, from a founder or suggested from the call. */
  notes?: string;
}

/**
 * #282: one tester's onboarding call. Recording 1 (in the bucket) becomes a transcript (Gemini) and call notes
 * (Claude), which ZOH reads from then on. The box is what a founder confirms: ZOH's suggestions fill only fields
 * the founder hasn't touched, and never after confirming. Confirmed with no `planLockedAt` yet is the onboarding
 * hold: ZOH starts no text but the first step.
 */
export const onboardingCalls = pgTable(
  "onboarding_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    testerId: uuid("tester_id")
      .notNull()
      .unique()
      .references(() => testers.id, { onDelete: "cascade" }),
    recordingKey: text("recording_key"),
    recordingType: text("recording_type"),
    recordingStatus: text("recording_status", { enum: CALL_RECORDING_STATUSES }),
    /** Progress ("piece 2 of 3") or why it failed. */
    recordingDetail: text("recording_detail"),
    transcribeStartedAt: timestamp("transcribe_started_at", { withTimezone: true }),
    transcribeFinishedAt: timestamp("transcribe_finished_at", { withTimezone: true }),
    transcript: text("transcript"),
    /** The detailed summary ZOH reads: the call notes. */
    notes: text("notes"),
    suggested: jsonb("suggested").$type<CallBox>(),
    box: jsonb("box").$type<CallBox>().notNull().default({}),
    /** Box fields a founder has edited: suggestions never overwrite them. */
    touched: jsonb("touched").$type<(keyof CallBox)[]>().notNull().default([]),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedBy: text("confirmed_by"),
    /** Their plan locked by text (#283): the hold lifts. */
    planLockedAt: timestamp("plan_locked_at", { withTimezone: true }),
    // #284: recording 2 (from bringing ZOH in to the end of the call), read the way recording 1 is.
    rec2Key: text("rec2_key"),
    rec2Type: text("rec2_type"),
    rec2Status: text("rec2_status", { enum: CALL_RECORDING_STATUSES }),
    rec2Detail: text("rec2_detail"),
    rec2StartedAt: timestamp("rec2_started_at", { withTimezone: true }),
    rec2FinishedAt: timestamp("rec2_finished_at", { withTimezone: true }),
    rec2Transcript: text("rec2_transcript"),
    rec2Summary: text("rec2_summary"),
    /** #284: the summary card, plain text a founder edits; approving it completes onboarding. */
    card: text("card"),
    cardMadeAt: timestamp("card_made_at", { withTimezone: true }),
    /** A founder changed the card since it was made: "Make it again" asks first. */
    cardEdited: boolean("card_edited").notNull().default(false),
    cardApprovedAt: timestamp("card_approved_at", { withTimezone: true }),
    cardApprovedBy: text("card_approved_by"),
    /** #284: transcript pieces the nightly memory pass has filed (recording 1's, then recording 2's), like `memoryThrough`. */
    piecesFiled: integer("pieces_filed").notNull().default(0),
    /** Filed into memory: ZOH stops reading the call notes on every reply. */
    filedAt: timestamp("filed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("onboarding_calls_recording_status_check", sql`${t.recordingStatus} in ('uploaded', 'transcribing', 'summarizing', 'ready', 'failed')`),
    check("onboarding_calls_rec2_status_check", sql`${t.rec2Status} in ('uploaded', 'transcribing', 'summarizing', 'ready', 'failed')`),
  ],
);

export type Tester = typeof testers.$inferSelect;
export type OnboardingCall = typeof onboardingCalls.$inferSelect;
export type NewTester = typeof testers.$inferInsert;
export type Goal = typeof goals.$inferSelect;
export type PlanInput = typeof planInputs.$inferSelect;
export type Flag = typeof flags.$inferSelect;
export type Pause = typeof pauses.$inferSelect;
export type Plan = typeof plans.$inferSelect;
export type StepDay = typeof stepDays.$inferSelect;
export type Takeaway = typeof takeaways.$inferSelect;
export type NewStepDay = typeof stepDays.$inferInsert;
export type Nudge = typeof nudges.$inferSelect;
export type TesterGoal = typeof testerGoals.$inferSelect;
export type MaintenanceCheckin = typeof maintenanceCheckins.$inferSelect;
export type Suggestion = typeof suggestions.$inferSelect;
export type ConsoleMessage = typeof consoleMessages.$inferSelect;
export type MemoryPage = typeof memoryPages.$inferSelect;
export type MemoryEntry = typeof memoryEntries.$inferSelect;
export type MemoryLink = typeof memoryLinks.$inferSelect;
export type MemoryDaily = typeof memoryDaily.$inferSelect;
export type Jump = typeof jumps.$inferSelect;
export type ScheduleEntry = typeof scheduleEntries.$inferSelect;
export type RuleDefault = typeof ruleDefaults.$inferSelect;
export type Rule = typeof rules.$inferSelect;
export type ScheduleNeed = typeof scheduleNeeds.$inferSelect;
export type PlannerBrief = typeof plannerBriefs.$inferSelect;
export type MemoryChange = typeof memoryChanges.$inferSelect;
export type ScheduleEvent = typeof scheduleEvents.$inferSelect;

// --- Checkpoint tables (#345) ---

/**
 * #345: a named checkpoint — a snapshot of a real account as a bundle in staging's bucket.
 * Production exports and staging saves both produce the same bundle format.
 */
export const checkpoints = pgTable(
  "checkpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    note: text("note"),
    /** The moment in the source tester's clock when the snapshot was taken. */
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
    /** The migration journal index the bundle was created at. */
    migrationIdx: integer("migration_idx").notNull(),
    /** The original tester's phone (masked for display; identifies the source for forget cleanup). */
    sourcePhone: text("source_phone").notNull(),
    /** Path to the bundle JSON in staging's bucket (e.g. "checkpoints/<name>/bundle.json"). */
    bundleKey: text("bundle_key").notNull(),
    /** True for auto-saves created by load. */
    isAutosave: boolean("is_autosave").notNull().default(false),
    /** The founder's phone this auto-save belongs to (for the keep-last-5 cleanup). */
    autosaveFor: text("autosave_for"),
    /** Who created it: a founder's name or "export". */
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("checkpoints_name_idx").on(t.name)],
);

export type Checkpoint = typeof checkpoints.$inferSelect;

/**
 * #432: numbers a founder blocked when deleting their tester (spam). A text from one is dropped at the webhook,
 * before anything is stored. Not linked to `testers`: the tester is gone. Each app keeps its own list.
 */
export const blockedNumbers = pgTable("blocked_numbers", {
  id: uuid("id").primaryKey().defaultRandom(),
  phone: text("phone").notNull().unique(),
  /** The founder's name. */
  blockedBy: text("blocked_by").notNull(),
  blockedAt: timestamp("blocked_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BlockedNumber = typeof blockedNumbers.$inferSelect;

export const BLAST_STATUSES = ["draft", "sending", "sent"] as const;

/** #435: a file on a blast: our copy, what ZOH read in it, and Sendblue's link once it's uploaded (at send). */
export interface BlastFile {
  key: string;
  name: string;
  contentType: string;
  account: string | null;
  url?: string;
}

/**
 * #435: one text from the founders to many testers. Who got it is each person's schedule entry
 * (`created_by_ref` "blast:<id>"), so nothing here names a tester. Each app keeps its own.
 */
export const blasts = pgTable("blasts", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** The founder's name. */
  author: text("author").notNull(),
  body: text("body").notNull(),
  status: text("status", { enum: BLAST_STATUSES }).notNull().default("draft"),
  files: jsonb("files").$type<BlastFile[]>().notNull().default([]),
  /** The names and numbers typed in; null: every active tester. */
  named: text("named"),
  /** People whose text couldn't be queued at send, with why (a line each). */
  notQueued: jsonb("not_queued").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

export type Blast = typeof blasts.$inferSelect;
