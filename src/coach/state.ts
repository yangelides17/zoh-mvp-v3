import { and, asc, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { arrived } from "../db/messages.js";
import {
  DEFAULT_QUIET_HOURS,
  goals,
  messages,
  scheduleEntries,
  suggestions,
  WEEKDAYS,
  type ConsoleMessage,
  type Goal,
  type Pause,
  type Suggestion,
  type Tester,
  type Weekday,
  type CoachingGuidance,
} from "../db/schema.js";
import { listGuidance } from "../coaching/guidance.js";
import { getCall, holdOn } from "../onboarding/call.js";
import { claimedRequest, listeningQuestions, MORNING_CARRIES, notesForCoach, pendingRequests, REPLY_CARRIES, requestsClaimed } from "../console/requests.js";
import { mediaKind, type MediaKind } from "../media/storage.js";

/** What counts as proof: photos and voice notes, and documents and videos since #163. */
const PROOF_KINDS: MediaKind[] = ["image", "audio", "document", "video"];
import { quietOn, serviceDate } from "../time.js";
import { type ReplyCarry, type StartMoment } from "../schedule/moments.js";
// Loaded lazily to avoid circular import: state.ts → store.ts → store.ts → tools.ts → state.ts
const loadStore = () => import("../memory/store.js");
import { withDaySteps } from "../tracker/quiet.js";
import { activePause } from "../testers/pauses.js";
import { loadWeek, weekStart, type WeekLookback } from "./week.js";
import { newGaps, noteGaps, read, type Gaps } from "./gaps.js";
import { startedTextsSince } from "../schedule/store.js";
import { plannedTexts, textSettings, unkeptTexts, type PlannedText, type TextSetting, type UnkeptText } from "../schedule/planned.js";
import { hasOpenCommitment, loadDaySteps, loadSlips, noteWithHead, reflectionHead, type Slip, type TodayStep } from "./today.js";

/** #211: this long without a text from them after ZOH's last one, a reflection closes (one setting, to extend later). */
export const REFLECTION_QUIET_MINUTES = 30;

/** #211: why a reflection is no longer open. "landed": its note is saved (save_reflection). */
export type ReflectionClose = "landed" | "quiet" | "started";

/**
 * #211, #445: the reflection that follows a kept step: in a reply after one of today's steps was judged kept or partly
 * kept. Open until its note is saved, a text ZOH starts goes out, or they go quiet for a while.
 */
export interface ReflectionNow {
  open: boolean;
  closedBy?: ReflectionClose;
  /** The step it's about. */
  step: TodayStep;
  /** What's saved for it so far (the note on the goal page), if anything. */
  saved?: string;
}

/** Everything the coach knows about one tester right now; rebuilt for every Claude round. */
export interface CoachState {
  tester: Tester;
  /** The goal a founder picked on their onboarding call, until they have a goal page of their own. */
  goal?: Goal;
  /** #445: they have a commitment that's still running (what "their plan" means now). */
  committed: boolean;
  /** Their local day (`serviceDate`): what "today" means for their steps. */
  today: string;
  /** #48: today's quiet hours, stretched around today's step when theirs are the default. */
  quietToday: { start: string; end: string };
  /** #445: today's steps (and this week's, for a weekly rhythm), each with its verdict, logs and proof files. */
  steps: TodayStep[];
  /** #445: commitments whose most recent judged steps were missed, with how many in a row. */
  slips: Slip[];
  /** Sundays with 3+ judged steps behind them (#78): the week the look-back reads. */
  week?: WeekLookback;
  /** Photos, screenshots and voice notes they sent: today, and in their texts since ZOH's last one. */
  proof: ProofSeen;
  /** #211: the reflection on a step kept today; unset outside one (nothing kept today, a text ZOH starts). */
  reflection?: ReflectionNow;
  /** Set when ZOH is starting a text itself rather than replying. */
  nudgeMoment?: StartMoment;
  /** What that text also carries: an approved next step or a team request. */
  carry?: ReplyCarry;
  /** Next steps since their context started, oldest first: the coach only ever sees approved ones. */
  suggestions: Suggestion[];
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
  /** Their latest text. */
  lastTesterText: string;
  /** #157: ZOH's last text before their latest. */
  lastZohText: string;
  /** No first reply has been sent since the tester's context started. */
  isFirstText: boolean;
  /** #253: v2 open dated items (todo/event/followup), for the state block. Empty for v1. */
  openItems: { type: string; text: string; when: string; pagePath: string; ref: string }[];
  /** #282: on while a founder's onboarding call is under way (confirmed, their first commitment not made by text yet). */
  onboardingCall?: { notesReady: boolean; founderNote?: string };
  /** #311: texts planned for the next week (plans that can change), soonest first. */
  planned: PlannedText[];
  /** #311: texts they asked for in the last week that couldn't go out. */
  unkept: UnkeptText[];
  /** #366: their repeating texts, on and off, once they have a commitment running. */
  texts: TextSetting[];
  /** #334: pending founder entries with no exactText, due or past due (ride in reply). */
  pendingFounderEntries: { id: string; purpose: string; dueAt: Date }[];
  /** #434: next steps whose approved words are still queued as their own text: ZOH doesn't raise those in its own words first. */
  approvedTextQueued: string[];
  /** #344: pieces of this sheet that couldn't be loaded (the last try only); what they'd show is unknown, not empty. */
  missing?: string[];
  /** #344: one of them is a piece the saves work from, so `runTool` saves nothing. */
  savesHeld?: boolean;
  now: Date;
}

const TEAM_REQUESTS = "the team's requests";
const PLANNED_TEXTS = "planned texts";
/** #344: what stands in for the proof they sent when it couldn't be counted (saves are held, so nothing is checked against it). */
const NO_PROOF: ProofSeen = { today: 0, latest: 0, zohTextsSince: 0 };

/** #392: the morning text (a kickoff or a rest-day text) carries the team's natural and morning requests, as a reply does. */
export const morningText = (moment: StartMoment | undefined): boolean => moment === "kickoff" || moment === "rest_day";

export async function loadCoachState(
  db: Db,
  tester: Tester,
  opts: {
    now: Date;
    isFirstText: boolean;
    lastTesterText?: string;
    lastZohText?: string;
    nudgeMoment?: StartMoment;
    carry?: ReplyCarry;
    /** #169: requests earlier (dropped) drafts of this reply claimed: this text must still carry them. */
    carrying?: readonly string[];
  },
  /** #344: given on the last try: a read that fails is left out and named on the sheet, instead of failing the text. */
  gaps?: Gaps,
): Promise<CoachState> {
  // #344: what this load missed; the names are the ones ZOH and the founders read. `true`: a piece a save in `runTool`
  // reads and would act wrongly on if it stood empty (every `state.` field tools.ts decides from; one it only looks a
  // ref up in, like the team's requests, turns the call down by itself).
  const missed = gaps && newGaps();
  const piece = <T>(name: string, load: () => Promise<T>, fallback: T, holdsSaves = false) => read(missed, name, load, fallback, holdsSaves);
  // #48: their day (and its quiet hours) fits around the step: 12:30 am after an 11:50 pm step is still that night.
  const clock = await piece("today's steps", () => withDaySteps(db, tester, opts.now), tester, true);
  const today = serviceDate(opts.now, clock);
  const active = tester.phase === "active";
  const since = gte(suggestions.createdAt, tester.contextStartedAt);
  const suggestionRows = await piece(
    "approved next steps",
    () => db.select().from(suggestions).where(and(eq(suggestions.testerId, tester.id), since)).orderBy(asc(suggestions.createdAt)),
    [],
    true,
  );
  const goal = tester.goalSlug ? await piece("their goal", async () => (await db.select().from(goals).where(eq(goals.slug, tester.goalSlug!)))[0], undefined) : undefined;
  const committed = active ? await piece("what they've committed to", () => hasOpenCommitment(db, tester.id), false, true) : false;
  const steps = active ? await piece("today's steps", () => loadDaySteps(db, tester.id, today, weekStart(today)), [], true) : [];
  // #211: the reflection is on the step kept most recently today; ZOH's texts count from its verdict.
  const kept = steps.filter((s) => s.verdict === "kept" || s.verdict === "partly_kept").sort((a, b) => b.judgedAt!.getTime() - a.judgedAt!.getTime())[0];
  const proof = await piece("the proof they sent", () => loadProof(db, clock, today, opts.now, kept?.judgedAt), NO_PROOF, true);
  const state: CoachState = {
    tester,
    goal,
    committed,
    today,
    quietToday: quietOn(today, clock),
    steps,
    slips: active ? await piece("their recent steps", () => loadSlips(db, tester.id), []) : [],
    week: committed ? await piece("the week's look-back", () => loadWeek(db, tester, today, opts.now), undefined, true) : undefined,
    proof,
    reflection: kept && !opts.nudgeMoment ? await piece("today's steps", () => loadReflection(db, tester, kept, proof, opts.now), undefined, true) : undefined,
    nudgeMoment: opts.nudgeMoment,
    carry: opts.carry,
    suggestions: suggestionRows,
    teamNotes: await piece("the team's notes", () => notesForCoach(db, tester, opts.now), []),
    guidance: await piece("the team's coaching guidance", () => listGuidance(db, tester.id), []),
    pause: await piece("their break", () => activePause(db, tester.id), undefined),
    stopped: tester.stoppedAt ? { since: tester.stoppedAt, asked: await piece("their stop", () => repliedSinceStop(db, tester, tester.stoppedAt!), false) } : undefined,
    // A reply carries natural requests and due manual nudges; the morning text natural and morning ones (#392); any
    // other text ZOH starts only the one it was given (the carry).
    // #155: a request a nudge carries is claimed ("sending") while that text is written, so it's loaded by its id.
    // #344: the request a text was started to carry is what the text is for, never a gap: without it, it fails.
    teamRequests:
      opts.carry && "requestId" in opts.carry
        ? await claimedRequest(db, tester.id, opts.carry.requestId)
        : !opts.nudgeMoment
          ? await piece(TEAM_REQUESTS, () => pendingRequests(db, tester.id, opts.now, REPLY_CARRIES), [])
          : morningText(opts.nudgeMoment)
            ? await piece(TEAM_REQUESTS, () => pendingRequests(db, tester.id, opts.now, MORNING_CARRIES), [])
            : [],
    teamRequestsDone:
      opts.nudgeMoment && !morningText(opts.nudgeMoment) ? [] : await piece(TEAM_REQUESTS, () => requestsClaimed(db, tester.id, { at: [opts.now], ids: opts.carrying }), []),
    teamQuestions: opts.nudgeMoment ? [] : await piece(TEAM_REQUESTS, () => listeningQuestions(db, tester, opts.now), []),
    lastTesterText: opts.lastTesterText ?? "",
    lastZohText: opts.lastZohText ?? "",
    isFirstText: opts.isFirstText,
    openItems: await piece(
      "items still open",
      async () => {
        const { getOpenDated, entryRef } = await loadStore();
        return (await getOpenDated(db, tester.id)).map((e) => ({
          type: e.type,
          text: e.text,
          when: e.when!,
          pagePath: e.pagePath,
          ref: entryRef(e.id),
        }));
      },
      [],
    ),
    onboardingCall: await piece(
      "their onboarding call",
      async () => {
        const call = await getCall(db, tester.id);
        // #445: the hold lifts at confirm (planLockedAt set), but the afterCall prompt still needs onboardingCall
        // while the tester is in onboarding phase and the call is confirmed but no commitment made yet.
        const on = holdOn(call) || (tester.phase === "onboarding" && !!call?.confirmedAt);
        return on ? { notesReady: !!call!.notes, ...(call!.box.notes ? { founderNote: call!.box.notes } : {}) } : undefined;
      },
      undefined,
      true,
    ),
    planned: await piece(PLANNED_TEXTS, () => plannedTexts(db, tester, opts.now), []),
    unkept: await piece(PLANNED_TEXTS, () => unkeptTexts(db, tester, opts.now), []),
    texts: active ? await piece(PLANNED_TEXTS, () => textSettings(db, tester), []) : [],
    // #334: pending founder entries with no exactText, due or past due. #392: not a request's own text: the request
    // is already on the sheet (FROM THE TEAM), and one thing listed twice was marked done by neither ZOH nor the app.
    pendingFounderEntries: await piece(
      TEAM_REQUESTS,
      () =>
        db
          .select({ id: scheduleEntries.id, purpose: scheduleEntries.purpose, dueAt: scheduleEntries.dueAt })
          .from(scheduleEntries)
          .where(and(
            eq(scheduleEntries.testerId, tester.id),
            eq(scheduleEntries.createdBy, "founder"),
            sql`${scheduleEntries.exactText} is null`,
            sql`(${scheduleEntries.createdByRef} is null or (${scheduleEntries.createdByRef} not like 'request:%' and ${scheduleEntries.createdByRef} not like 'suggestion:%'))`,
            eq(scheduleEntries.status, "pending"),
            lte(scheduleEntries.dueAt, opts.now),
          )),
      [],
    ),
    approvedTextQueued: (
      await db
        .select({ ref: scheduleEntries.createdByRef })
        .from(scheduleEntries)
        // Claimed too: it's going out this minute.
        .where(and(eq(scheduleEntries.testerId, tester.id), inArray(scheduleEntries.status, ["pending", "claimed"]), sql`${scheduleEntries.exactText} is not null`, sql`${scheduleEntries.createdByRef} like 'suggestion:%'`))
    ).map((e) => e.ref!.slice("suggestion:".length)),
    now: opts.now,
  };
  if (missed?.missing.size) {
    state.missing = [...missed.missing.keys()];
    state.savesHeld = missed.savesHeld;
    noteGaps(gaps, missed);
  }
  return state;
}

/**
 * #109: ZOH replied after their stop (the stop's own confirmation and status texts aside): the restart question was asked.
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
        // #484: a confirmation is recognised by its mark, never by its words: a command's reply, or ZOH's own (#505).
        sql`${messages.timings}->>'command' is null`,
        sql`${messages.timings}->>'opt_out_confirmation' is null`,
        // #505: a status text ("looking that up 🔎") doesn't ask anything.
        sql`${messages.timings}->>'holding' is null`,
        sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** #163: today's steps in a line, for watching a video against them; undefined when they have none today. */
export async function todaysStepLine(db: Db, tester: Tester, now: Date): Promise<string | undefined> {
  const today = serviceDate(now, await withDaySteps(db, tester, now));
  const steps = await loadDaySteps(db, tester.id, today, weekStart(today));
  return steps.length ? steps.map((s) => s.text).join("; ") : undefined;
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
 * #211, #445: whether the reflection on a step kept today is still open. It closes once its note is saved
 * (save_reflection), when a text ZOH starts goes out after the verdict, or after REFLECTION_QUIET_MINUTES without a
 * text from them.
 */
async function loadReflection(db: Db, tester: Tester, step: TodayStep, proof: ProofSeen, now: Date): Promise<ReflectionNow> {
  const note = await noteWithHead(db, step.goalPageId, reflectionHead(step.date, step.ref));
  const last = proof.lastZohAt;
  const quiet = proof.zohTextsSince > 0 && !!last && now.getTime() - last.getTime() >= REFLECTION_QUIET_MINUTES * 60_000;
  const closedBy: ReflectionClose | undefined = note ? "landed" : (await startedSince(db, tester.id, step.judgedAt!)) ? "started" : quiet ? "quiet" : undefined;
  return { open: !closedBy, ...(closedBy ? { closedBy } : {}), step, ...(note ? { saved: note.text } : {}) };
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
    // #163: a "watching it now" holding text isn't one of ZOH's texts since the proof. #494: nor is one they never got.
    .where(and(window, eq(messages.direction, "outbound"), arrived(), sql`${messages.timings}->>'holding' is null`))
    .orderBy(desc(sentTime));
  const proof = inbound.filter((m) => PROOF_KINDS.includes(mediaKind(m.mediaContentType ?? undefined, m.mediaUrl!)));
  const outTimes = outbound.map((o) => new Date(o.at).getTime());
  const lastOutAt = outTimes[0];
  const todays = proof.filter((m) => serviceDate(messageTime(m), tester) === today);
  const firstAt = todays.length ? Math.min(...todays.map((m) => messageTime(m).getTime())) : undefined;
  // #211: once done, from then: an unclear-proof talk or an earlier photo isn't part of the reflection. #314 PR 3: a
  // day proved by their writing has no media, so its done time starts it.
  const from = doneAt?.getTime() ?? firstAt;
  return {
    today: todays.length,
    latest: proof.filter((m) => lastOutAt === undefined || messageTime(m).getTime() > lastOutAt).length,
    zohTextsSince: from === undefined ? 0 : outTimes.filter((t) => t > from).length,
    ...(lastOutAt === undefined ? {} : { lastZohAt: new Date(lastOutAt) }),
  };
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
