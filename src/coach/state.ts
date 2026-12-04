import { and, asc, desc, eq, gte, isNotNull, lt, lte, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  DEFAULT_QUIET_HOURS,
  REQUEST_DELIVERIES,
  flags,
  goals,
  messages,
  planInputs,
  plans,
  scheduleEntries,
  stepDays,
  suggestions,
  takeaways,
  WEEKDAYS,
  type ConsoleMessage,
  type Goal,
  type MaintenanceCheckin,
  type Pause,
  type Plan,
  type ScheduleEntry,
  type Suggestion,
  type TesterGoal,
  type PlanInput,
  type PlanQuestion,
  type PlanQuestionKey,
  type StepDay,
  type Takeaway,
  type Tester,
  type Weekday,
  type CoachingGuidance,
} from "../db/schema.js";
import { listGuidance } from "../coaching/guidance.js";
import { getCall, holdOn } from "../onboarding/call.js";
import { claimedRequest, listeningQuestions, notesForCoach, pendingRequests, REPLY_CARRIES, requestsClaimed } from "../console/requests.js";
import { mediaKind, type MediaKind } from "../media/storage.js";

/** What counts as proof: photos and voice notes, and documents and videos since #163. */
const PROOF_KINDS: MediaKind[] = ["image", "audio", "document", "video"];
import { addDays, quietOn, serviceDate } from "../time.js";
import { isStepDay, nextStepDay } from "../tracker/plan.js";
import { type ReplyCarry, type StartMoment } from "../schedule/moments.js";
// Loaded lazily to avoid circular import: state.ts → store.ts → store.ts → tools.ts → state.ts
const loadStore = () => import("../memory/store.js");
import { withDaySteps } from "../tracker/quiet.js";
import { summarizeDays, type DaySummary } from "../tracker/streak.js";
import { activePause } from "../testers/pauses.js";
import { OPT_OUT_CONFIRMATION } from "../testers/commands.js";
import { DEFAULT_GOAL_CAP, goalStreaks, loadCheckins, loadGoalDays, loadTesterGoals, type GoalStreak } from "../testers/goals.js";
import { loadWeek, type WeekLookback } from "./week.js";
import { startedTextsSince } from "../schedule/store.js";
import { plannedTexts, unkeptTexts, type PlannedText, type UnkeptText } from "../schedule/planned.js";

/** #93: past this many texts since their proof, wrap up even if they're still going (a safety net, not a target). */
export const REFLECTION_SAFETY_NET = 8;
/** #131: by this text, two follow-ups have got little back (nothing real on how it went): wrap up warmly. */
export const REFLECTION_LITTLE_BACK = 4;
/** #211: this long without a text from them after ZOH's last one, a reflection closes (one setting, to extend later). */
export const REFLECTION_QUIET_MINUTES = 30;

/** #211: why a reflection is no longer open. */
export type ReflectionClose = "landed" | "quiet" | "started" | "thin" | "long";

/**
 * #211: today's reflection, in a reply after today's step was marked done with proof (a step day). While it's open,
 * the next step stays closed; ZOH lands it, or it closes on its own.
 */
export interface ReflectionNow {
  open: boolean;
  closedBy?: ReflectionClose;
  /** A real answer was saved before ZOH's last text went out: one follow-up has been answered. */
  answered: boolean;
}

/** Plan input columns by question key. */
export const PLAN_FIELDS = {
  what: "what",
  where: "where",
  when: "when",
  how_long: "howLong",
  tracks_with: "tracksWith",
} as const satisfies Record<PlanQuestionKey, keyof PlanInput>;

export const PLAN_KEYS = Object.keys(PLAN_FIELDS) as PlanQuestionKey[];

/** Everything the coach knows about one tester right now; rebuilt for every Claude round. */
export interface CoachState {
  tester: Tester;
  goals: Goal[];
  goal?: Goal;
  inputs?: PlanInput;
  /** Description of an accepted "something else" goal. */
  goalDescription?: string;
  /** Off-list goals ZOH declined. */
  declinedGoals: string[];
  /** Applicable questions not answered yet. */
  openRequired: PlanQuestion[];
  openOptional: PlanQuestion[];
  /** The plan ZOH is proposing, not locked yet. */
  draft?: Plan;
  /** #37: a text with the draft's • list has gone out since it was last saved (a revision resets it). */
  draftShown: boolean;
  /** The latest locked plan for their current goal (a temporary one only until its end date). */
  plan?: Plan;
  /** Their local day (`serviceDate`): what "today" means for their step. */
  today: string;
  /** #48: today's quiet hours, stretched around today's step when theirs are the default. */
  quietToday: { start: string; end: string };
  /** What's recorded for today's step: its step (#76), done, a moved time, "on it". */
  todayRow?: StepDay;
  /** The next step day's row, when its step was set ahead (#77: agreed after today's reflection). */
  nextRow?: StepDay;
  /** Closed step days before today, newest first (the last two weeks). */
  recentDays: StepDay[];
  /** Lessons from the last two weeks, newest first (#77). */
  takeaways: Takeaway[];
  /** Sundays with 3+ closed step days (#78): the week the look-back reads. */
  week?: WeekLookback;
  /** Streak and in-a-row counts for the focus goal, today included once it's closed. */
  days: DaySummary;
  /** Photos, screenshots and voice notes they sent: today, and in their texts since ZOH's last one. */
  proof: ProofSeen;
  /** #211: today's reflection; unset outside one (no step done today, a rest day, a text ZOH starts). */
  reflection?: ReflectionNow;
  /** Set when ZOH is starting a text itself rather than replying. */
  nudgeMoment?: StartMoment;
  /** What that text also carries: an approved next step or a maintenance check-in. */
  carry?: ReplyCarry;
  /** Focus plus maintenance goals a tester can have at once (`GOAL_CAP`). */
  goalCap: number;
  /** Every goal they have, with its role (focus, maintenance, dropped). */
  testerGoals: TesterGoal[];
  /** Each live goal's streak (active phase only). */
  streaks: GoalStreak[];
  /** Next steps since their context started, oldest first: the coach only ever sees approved ones. */
  suggestions: Suggestion[];
  /** Maintenance check-ins since their context started, oldest first. */
  checkins: MaintenanceCheckin[];
  /** Each maintenance goal's step, from its last locked plan: what a check-in asks about. */
  maintenanceSteps: Record<string, string>;
  /** Answers saved for goals they switched away from, to reuse where they fit. */
  earlierAnswers: PlanInput[];
  /** The founders' notes from the console: context, never quoted (spec "Founder console", rule 3). */
  teamNotes: ConsoleMessage[];
  /** #158: the team's lasting guidance on how to coach them, oldest first; read on every text. */
  guidance: CoachingGuidance[];
  /** The break they asked for, while it's on (spec "Commands and safety"). */
  pause?: Pause;
  /** #109: they texted stop and haven't said yes to restarting; `asked`: ZOH has replied since, so it asked. */
  stopped?: { since: Date; asked: boolean };
  /** The founders' requests to carry in ZOH's words, due now, oldest first. */
  teamRequests: ConsoleMessage[];
  /** Requests marked done in this reply: this text must still carry them. */
  teamRequestsDone: ConsoleMessage[];
  /** #169: team questions ZOH asked, listening for their answer (replies only). */
  teamQuestions: ConsoleMessage[];
  /** Their latest text: what lock_plan checks the commitment against. */
  lastTesterText: string;
  /** #157: ZOH's last text before their latest: what a deepen or upgrade they agree to must have shown. */
  lastZohText: string;
  /** No first reply has been sent since the tester's context started. */
  isFirstText: boolean;
  /** Onboarding finished during this reply: it must be the recap turn. */
  justFinished: boolean;
  /** #253: v2 open dated items (todo/event/followup), for the state block. Empty for v1. */
  openItems: { type: string; text: string; when: string; pagePath: string; ref: string }[];
  /** #282: on while a founder's onboarding call is under way (confirmed, their plan not locked by text yet). */
  onboardingCall?: { notesReady: boolean; founderNote?: string };
  /** #311: texts planned for the next week (plans that can change), soonest first. */
  planned: PlannedText[];
  /** #311: texts they asked for in the last week that couldn't go out. */
  unkept: UnkeptText[];
  /** #334: missed schedule entries the tester asked for (not yet acknowledged). */
  missedTesterAsked: { id: string; purpose: string; dueAt: Date }[];
  /** #334: pending founder entries with no exactText, due or past due (ride in reply). */
  pendingFounderEntries: { id: string; purpose: string; dueAt: Date }[];
  now: Date;
}

export async function loadCoachState(
  db: Db,
  tester: Tester,
  opts: {
    now: Date;
    isFirstText: boolean;
    justFinished?: boolean;
    lastTesterText?: string;
    lastZohText?: string;
    nudgeMoment?: StartMoment;
    carry?: ReplyCarry;
    goalCap?: number;
    /** #169: requests earlier (dropped) drafts of this reply claimed: this text must still carry them. */
    carrying?: readonly string[];
  },
): Promise<CoachState> {
  // #48: their day (and its quiet hours) fits around the step: 12:30 am after an 11:50 pm step is still that night.
  const clock = await withDaySteps(db, tester, opts.now);
  const today = serviceDate(opts.now, clock);
  const testerGoalRows = await loadTesterGoals(db, tester.id);
  const since = gte(suggestions.createdAt, tester.contextStartedAt);
  const suggestionRows = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, tester.id), since))
    .orderBy(asc(suggestions.createdAt));
  const allGoals = await db.select().from(goals).orderBy(asc(goals.sortOrder));
  const goal = allGoals.find((g) => g.slug === tester.goalSlug);
  const inputs = goal
    ? (
        await db
          .select()
          .from(planInputs)
          .where(and(eq(planInputs.testerId, tester.id), eq(planInputs.goalSlug, goal.slug)))
          .limit(1)
      )[0]
    : undefined;
  const declined = await db
    .select()
    .from(flags)
    .where(and(eq(flags.testerId, tester.id), eq(flags.kind, "off_list_goal")))
    .orderBy(asc(flags.createdAt));
  const testerPlans = await db.select().from(plans).where(eq(plans.testerId, tester.id)).orderBy(desc(plans.version));
  const earlierAnswers = goal
    ? await db
        .select()
        .from(planInputs)
        .where(and(eq(planInputs.testerId, tester.id), ne(planInputs.goalSlug, goal.slug)))
    : [];
  const [todayRow] = await db
    .select()
    .from(stepDays)
    .where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, today)))
    .limit(1);
  const plan = goal ? currentPlan(testerPlans, goal.slug, today) : undefined;
  const nextDay = plan ? nextStepDay(plan, today) : undefined;
  const [nextRow] = nextDay
    ? await db
        .select()
        .from(stepDays)
        .where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, nextDay)))
        .limit(1)
    : [];
  const recentTakeaways = await db
    .select()
    .from(takeaways)
    .where(and(eq(takeaways.testerId, tester.id), gte(takeaways.day, addDays(today, -14)), gte(takeaways.createdAt, tester.contextStartedAt)))
    .orderBy(desc(takeaways.day), desc(takeaways.createdAt));
  const recentDays = await loadRecentDays(db, tester, today);
  const proof = await loadProof(db, clock, today, opts.now, todayRow?.doneAt ?? undefined);
  const open = goal ? openQuestions(goal, inputs) : [];
  const draft = testerPlans.find((p) => p.status === "draft");
  const description = inputs?.extraNotes.goal_description;
  return {
    tester,
    goals: allGoals,
    goal,
    inputs,
    goalDescription: typeof description === "string" ? description : undefined,
    // Flags outlive a reset; only this context's requests matter here.
    declinedGoals: declined.filter((f) => f.createdAt >= tester.contextStartedAt).map((f) => f.detail ?? ""),
    openRequired: open.filter((q) => q.required),
    openOptional: open.filter((q) => !q.required),
    draft,
    draftShown: draft ? await planSentSince(db, tester, draft.id) : false,
    plan,
    today,
    quietToday: quietOn(today, clock),
    todayRow: forCoach(todayRow),
    nextRow: forCoach(nextRow),
    recentDays: recentDays.map((d) => forCoach(d)!),
    takeaways: recentTakeaways,
    week: plan && tester.phase === "active" ? await loadWeek(db, tester, today, recentTakeaways, opts.now) : undefined,
    days: goal ? await loadDaySummary(db, tester.id, goal.slug, today) : summarizeDays([], []),
    proof,
    reflection: plan && todayRow && !opts.nudgeMoment ? await loadReflection(db, tester, plan, todayRow, proof, opts.now) : undefined,
    nudgeMoment: opts.nudgeMoment,
    carry: opts.carry,
    goalCap: opts.goalCap ?? DEFAULT_GOAL_CAP,
    testerGoals: testerGoalRows,
    streaks: tester.phase === "active" ? await goalStreaks(db, tester, testerGoalRows, today) : [],
    suggestions: suggestionRows,
    checkins: await loadCheckins(db, tester.id),
    maintenanceSteps: Object.fromEntries(
      testerGoalRows.flatMap((g) => {
        // testerPlans is newest version first.
        const last = g.role === "maintenance" ? testerPlans.find((p) => p.status === "locked" && p.goalSlug === g.goalSlug) : undefined;
        return last ? [[g.goalSlug, last.step]] : [];
      }),
    ),
    earlierAnswers,
    teamNotes: await notesForCoach(db, tester, opts.now),
    guidance: await listGuidance(db, tester.id),
    pause: await activePause(db, tester.id),
    stopped: tester.stoppedAt ? { since: tester.stoppedAt, asked: await repliedSinceStop(db, tester, tester.stoppedAt) } : undefined,
    // A reply carries natural requests and due manual nudges; a text ZOH starts only the one it was given (the carry).
    // #155: a request a nudge carries is claimed ("sending") while that text is written, so it's loaded by its id.
    teamRequests:
      opts.carry && "requestId" in opts.carry
        ? await claimedRequest(db, tester.id, opts.carry.requestId)
        : await pendingRequests(db, tester.id, opts.now, opts.nudgeMoment ? REQUEST_DELIVERIES : REPLY_CARRIES),
    teamRequestsDone: opts.nudgeMoment ? [] : await requestsClaimed(db, tester.id, { at: [opts.now], ids: opts.carrying }),
    teamQuestions: opts.nudgeMoment ? [] : await listeningQuestions(db, tester, opts.now),
    lastTesterText: opts.lastTesterText ?? "",
    lastZohText: opts.lastZohText ?? "",
    isFirstText: opts.isFirstText,
    justFinished: opts.justFinished ?? false,
    openItems: await (async () => {
          const { getOpenDated, entryRef } = await loadStore();
          return (await getOpenDated(db, tester.id)).map((e) => ({
            type: e.type,
            text: e.text,
            when: e.when!,
            pagePath: e.pagePath,
            ref: entryRef(e.id),
          }));
        })(),
    onboardingCall: await (async () => {
      const call = await getCall(db, tester.id);
      return holdOn(call) ? { notesReady: !!call!.notes, ...(call!.box.notes ? { founderNote: call!.box.notes } : {}) } : undefined;
    })(),
    planned: await plannedTexts(db, tester, opts.now),
    unkept: await unkeptTexts(db, tester, opts.now),
    // #334: missed tester-asked entries.
    missedTesterAsked: await db
      .select({ id: scheduleEntries.id, purpose: scheduleEntries.purpose, dueAt: scheduleEntries.dueAt })
      .from(scheduleEntries)
      .where(and(eq(scheduleEntries.testerId, tester.id), eq(scheduleEntries.testerAsked, true), eq(scheduleEntries.status, "missed"))),
    // #334: pending founder entries with no exactText, due or past due.
    pendingFounderEntries: await db
      .select({ id: scheduleEntries.id, purpose: scheduleEntries.purpose, dueAt: scheduleEntries.dueAt })
      .from(scheduleEntries)
      .where(and(
        eq(scheduleEntries.testerId, tester.id),
        eq(scheduleEntries.createdBy, "founder"),
        sql`${scheduleEntries.exactText} is null`,
        eq(scheduleEntries.status, "pending"),
        lte(scheduleEntries.dueAt, opts.now),
      )),
    now: opts.now,
  };
}

/** A text shows a plan when it carries it as a • list: two or more • lines (the plan format the prompt requires). */
export function showsPlan(text: string | null): boolean {
  return (text ?? "").split("\n").filter((line) => line.trim().startsWith("•")).length >= 2;
}

/**
 * #109: ZOH replied after their stop (the stop's own confirmation aside): the restart question was asked.
 * A failed send doesn't count: they never saw it, so the question is still to ask.
 */
async function repliedSinceStop(db: Db, tester: Tester, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        eq(messages.direction, "outbound"),
        gte(messages.createdAt, since),
        ne(messages.content, OPT_OUT_CONFIRMATION),
        sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * #37: whether ZOH sent a text showing the plan after the draft was last saved. Compared in the
 * database, where both sit on the same clock (`onTesterClock`); a failed send doesn't count.
 */
export async function planSentSince(db: Db, tester: Tester, draftId: string): Promise<boolean> {
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        eq(messages.direction, "outbound"),
        gte(messages.createdAt, tester.contextStartedAt),
        // At or after: a reply is always sent after its own save (the test database's clock is millisecond-grained).
        sql`${messages.createdAt} >= (select ${plans.updatedAt} from ${plans} where ${plans.id} = ${draftId})`,
        sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`,
        sql`${messages.content} like '%•%'`,
      ),
    );
  return rows.some((r) => showsPlan(r.content));
}

/** #93: ZOH's take on a day is for the founders only, so it never reaches the coach's state (or its texts). */
function forCoach(row: StepDay | undefined): StepDay | undefined {
  return row && { ...row, coachTake: null };
}


/** Their closed step days before `date`, newest first: the last two weeks. */
export async function loadRecentDays(db: Db, tester: Tester, date: string): Promise<StepDay[]> {
  const rows = await db
    .select()
    .from(stepDays)
    .where(and(eq(stepDays.testerId, tester.id), lt(stepDays.date, date), isNotNull(stepDays.status)))
    .orderBy(desc(stepDays.date))
    .limit(14);
  return rows;
}

/** #163: today's step in a line, for watching a video against it; undefined before a plan. */
export async function todaysStepLine(db: Db, tester: Tester, now: Date): Promise<string | undefined> {
  const today = serviceDate(now, await withDaySteps(db, tester, now));
  const plan = await loadCurrentPlan(db, tester, today);
  if (!plan) return undefined;
  const [row] = await db.select().from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, today))).limit(1);
  const { step, minutes, proof } = dayStep(plan, row);
  return `${step}${minutes ? ` (${minutes} min)` : ""}; proof: ${proof}`;
}

/** A day's step (#76): its own when the coach set one, otherwise the plan's step, length and proof. */
export function dayStep(
  plan: Pick<Plan, "step" | "minutes" | "proof" | "proofNote">,
  row?: Pick<StepDay, "step" | "stepMinutes" | "stepProof">,
): { step: string; minutes: number | null; proof: string; own: boolean } {
  return {
    step: row?.step ?? plan.step,
    minutes: row?.stepMinutes ?? plan.minutes,
    proof: row?.stepProof ?? `${plan.proof}${plan.proofNote ? ` (${plan.proofNote})` : ""}`,
    own: Boolean(row?.step),
  };
}

/** The streak and in-a-row counts for one goal, from all its closed step days through `date`. */
export async function loadDaySummary(db: Db, testerId: string, goalSlug: string, date: string): Promise<DaySummary> {
  const { days, plans: goalPlans } = await loadGoalDays(db, testerId, goalSlug, date);
  return summarizeDays(days.reverse(), goalPlans);
}

export interface ProofSeen {
  /** Sent during their local day today. */
  today: number;
  /** Sent since ZOH's last text: where proof for yesterday has to be. */
  latest: number;
  /**
   * ZOH's texts since today's step was marked done (#211), or since their first proof today before then (#77);
   * 0 before any.
   */
  zohTextsSince: number;
  /** #211: when ZOH's latest text went out (a holding text aside). */
  lastZohAt?: Date;
}

/**
 * #211: whether today's reflection is still open. It closes once ZOH lands it, when a text ZOH starts goes out after
 * the step was done, after REFLECTION_QUIET_MINUTES without a text from them, on a thin talk (no real answer by
 * ZOH's REFLECTION_LITTLE_BACK-th text) or at the safety net. Days marked done before #211 have no done time: no hold.
 */
async function loadReflection(db: Db, tester: Tester, plan: Plan, row: StepDay, proof: ProofSeen, now: Date): Promise<ReflectionNow | undefined> {
  const done = row.status === "done" || row.status === "done_reduced";
  if (!done || !row.doneAt || proof.today === 0 || !isStepDay(plan, row.date, row)) return undefined;
  const last = proof.lastZohAt;
  const answered = !!row.answeredAt && !!last && row.answeredAt.getTime() < last.getTime();
  const n = proof.zohTextsSince + 1;
  const quiet = proof.zohTextsSince > 0 && !!last && now.getTime() - last.getTime() >= REFLECTION_QUIET_MINUTES * 60_000;
  const closedBy: ReflectionClose | undefined = row.landedAt
    ? "landed"
    : (await startedSince(db, tester.id, row.doneAt))
      ? "started"
      : quiet
        ? "quiet"
        : n >= REFLECTION_SAFETY_NET
          ? "long"
          : n >= REFLECTION_LITTLE_BACK && !row.answeredAt
            ? "thin"
            : undefined;
  return closedBy ? { open: false, closedBy, answered } : { open: true, answered };
}

/** #211: a text ZOH started (a check-in, the Sunday recap) went out after `since`. */
async function startedSince(db: Db, testerId: string, since: Date): Promise<boolean> {
  return (await startedTextsSince(db, testerId, since)) > 0;
}

/**
 * Counts the photos, screenshots and voice notes they sent in the last two days that fall on their
 * local day today, and those since ZOH's last text. Videos and files don't count: ZOH can't see them.
 */
export async function loadProof(db: Db, tester: Tester, today: string, now: Date, doneAt?: Date): Promise<ProofSeen> {
  // When a text happened: Sendblue's sent time, else when it was stored (as memory's `sentTime`; not
  // imported from there, since memory's store imports the coach's tools, which import this file).
  const sentTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
  const messageTime = (m: { sentAt: Date | null; createdAt: Date }) => m.sentAt ?? m.createdAt;
  const window = and(
    eq(messages.contactNumber, tester.phone),
    gte(messages.createdAt, tester.contextStartedAt),
    gte(sentTime, new Date(now.getTime() - 2 * 86_400_000)),
    // A few minutes' slack: Sendblue's clock can run a little ahead of ours, and the photo they just sent must count.
    lte(sentTime, new Date(now.getTime() + 5 * 60_000)),
  );
  const inbound = await db
    .select({ sentAt: messages.sentAt, createdAt: messages.createdAt, mediaUrl: messages.mediaUrl, mediaContentType: messages.mediaContentType })
    .from(messages)
    .where(and(window, eq(messages.direction, "inbound"), isNotNull(messages.mediaUrl)));
  const outbound = await db
    .select({ at: sentTime })
    .from(messages)
    // #163: a "watching it now" holding text isn't one of ZOH's texts since the proof.
    .where(and(window, eq(messages.direction, "outbound"), sql`${messages.timings}->>'holding' is null`))
    .orderBy(desc(sentTime));
  const proof = inbound.filter((m) => PROOF_KINDS.includes(mediaKind(m.mediaContentType ?? undefined, m.mediaUrl!)));
  const outTimes = outbound.map((o) => new Date(o.at).getTime());
  const lastOutAt = outTimes[0];
  const todays = proof.filter((m) => serviceDate(messageTime(m), tester) === today);
  const firstAt = todays.length ? Math.min(...todays.map((m) => messageTime(m).getTime())) : undefined;
  // #211: once done, from then: an unclear-proof talk or an earlier photo isn't part of the reflection.
  const from = firstAt === undefined ? undefined : (doneAt?.getTime() ?? firstAt);
  return {
    today: todays.length,
    latest: proof.filter((m) => lastOutAt === undefined || messageTime(m).getTime() > lastOutAt).length,
    zohTextsSince: from === undefined ? 0 : outTimes.filter((t) => t > from).length,
    ...(lastOutAt === undefined ? {} : { lastZohAt: new Date(lastOutAt) }),
  };
}

/**
 * The plan that applies on a local date: the newest locked version for the goal, skipping a
 * temporary lighter one whose end date has passed (the version before it applies again).
 */
export function currentPlan(testerPlans: Plan[], goalSlug: string, date: string): Plan | undefined {
  return testerPlans
    .filter((p) => p.status === "locked" && p.goalSlug === goalSlug)
    .sort((a, b) => (b.version ?? 0) - (a.version ?? 0))
    .find((p) => !p.endsOn || p.endsOn >= date);
}

/** The latest locked plan for the tester's current goal on a local date (see `currentPlan`). */
export async function loadCurrentPlan(db: Db, tester: Tester, date: string): Promise<Plan | undefined> {
  if (!tester.goalSlug) return undefined;
  const rows = await db
    .select()
    .from(plans)
    .where(and(eq(plans.testerId, tester.id), eq(plans.goalSlug, tester.goalSlug), eq(plans.status, "locked")))
    .orderBy(desc(plans.version));
  return currentPlan(rows, tester.goalSlug, date);
}

/** The goal's questions that have no saved answer yet. Questions a goal doesn't list never apply. */
export function openQuestions(goal: Goal, inputs: PlanInput | undefined): PlanQuestion[] {
  return goal.planQuestions.filter((q) => !answered(inputs, q.key));
}

export function answered(inputs: PlanInput | undefined, key: PlanQuestionKey): boolean {
  const value = inputs?.[PLAN_FIELDS[key]];
  return typeof value === "string" && value.trim().length > 0;
}

/** Onboarding is done when a goal is chosen and every required question for it is answered. */
export function onboardingComplete(state: Pick<CoachState, "goal" | "openRequired">): boolean {
  return state.goal !== undefined && state.openRequired.length === 0;
}

/** "Tue 11:04 PM" in the tester's zone. */
export function localTime(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(now);
}

export function isDefaultQuietHours(t: Tester): boolean {
  return t.quietHoursStart === DEFAULT_QUIET_HOURS.start && t.quietHoursEnd === DEFAULT_QUIET_HOURS.end;
}

/** "HH:MM" as minutes after midnight. */
function minutes(clock: string): number {
  const [h, m] = clock.split(":").map(Number);
  return h! * 60 + m!;
}

/** Whether a local "HH:MM" falls inside the tester's quiet hours, which may run past midnight. */
export function insideQuietHours(time: string, t: Pick<Tester, "quietHoursStart" | "quietHoursEnd">): boolean {
  const at = minutes(time);
  const start = minutes(t.quietHoursStart);
  const end = minutes(t.quietHoursEnd);
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/** The tester's local calendar date ("YYYY-MM-DD"), plus a number of days. */
export function localDate(now: Date, timeZone: string, addDays = 0): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + addDays);
  return date.toISOString().slice(0, 10);
}

/** "every day", or "Mon, Wed, Fri" in week order. */
export function describeDays(days: readonly Weekday[]): string {
  if (days.length === WEEKDAYS.length) return "every day";
  return WEEKDAYS.filter((d) => days.includes(d))
    .map((d) => d[0]!.toUpperCase() + d.slice(1))
    .join(", ");
}
