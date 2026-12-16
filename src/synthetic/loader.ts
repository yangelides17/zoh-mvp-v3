/**
 * Synthetic tester loader (#142): reads fixture JSON files and writes testers, messages, goals,
 * plans, step days, takeaways, suggestions and flags into the database. Fixture testers carry a
 * `scenario` column so the app's schedulers, keeper, and console jobs skip them.
 */

import { z } from "zod";
import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  GOAL_ROLES,
  SUGGESTION_KINDS,
  SUGGESTION_SOURCES,
  SUGGESTION_DECISIONS,
  SUGGESTION_OUTCOMES,
  STEP_DAY_STATUSES,
  STEP_KINDS,
  PROOF_VERDICTS,
  PROOF_METHODS,
  CHANGE_KINDS,
  CHECKIN_ANSWERS,
  WEEKDAYS,
  messages,
  testers,
  testerGoals,
  plans,
  stepDays,
  takeaways,
  suggestions,
  maintenanceCheckins,
  type Tester,
  type Weekday,
} from "../db/schema.js";
import { saveFlag } from "../console/alerts.js";
import { copyRulesForTester } from "../schedule/seed.js";

// ---- Phone pattern: reserved 555-01xx range ----

const SYNTHETIC_PHONE = /^\+1\d{3}55501\d{2}$/;

/** Validates that a phone number is in the synthetic 555-01xx range. */
export function isSyntheticPhone(phone: string): boolean {
  return SYNTHETIC_PHONE.test(phone);
}

// ---- Fixture Zod schemas (strict: unknown fields rejected) ----

const dayField = z.number().int().min(1).max(60);
const timeField = z.string().regex(/^\d{2}:\d{2}$/);

const mediaSchema = z.object({
  kind: z.enum(["image", "audio"]),
  content_type: z.string(),
  description: z.string().optional(),
  transcript: z.string().optional(),
}).strict();

/** Standalone message schema (lives in fixture.messages[], not inside events). */
const messageSchema = z.object({
  day: dayField,
  time: timeField,
  from: z.enum(["tester", "zoh"]),
  text: z.string(),
  media: mediaSchema.optional(),
  tests: z.string().optional(),
}).strict();

export type FixtureMessage = z.infer<typeof messageSchema>;

const testerUpdateEvent = z.object({
  kind: z.literal("tester_update"),
  day: dayField,
  time: timeField,
  set: z.object({
    name: z.string().optional(),
    quiet_hours_start: z.string().optional(),
    quiet_hours_end: z.string().optional(),
    quiet_hours_chosen: z.boolean().optional(),
    time_zone: z.string().optional(),
    time_zone_status: z.enum(["assumed_eastern", "needs_city", "confirmed"]).optional(),
    style_notes: z.string().optional(),
  }).strict(),
}).strict();

const phaseEvent = z.object({
  kind: z.literal("phase"),
  day: dayField,
  time: timeField,
  to: z.enum(["onboarding", "planning", "active"]),
}).strict();

const goalChosenEvent = z.object({
  kind: z.literal("goal_chosen"),
  day: dayField,
  time: timeField,
  goal: z.string(),
  role: z.enum(["focus", "maintenance"]),
  checkins_per_week: z.number().int().optional(),
}).strict();

const goalRoleEvent = z.object({
  kind: z.literal("goal_role"),
  day: dayField,
  time: timeField,
  goal: z.string(),
  role: z.enum(["focus", "maintenance", "dropped"]),
  checkins_per_week: z.number().int().optional(),
}).strict();

const goalSwitchEvent = z.object({
  kind: z.literal("goal_switch"),
  day: dayField,
  time: timeField,
  from: z.string(),
  to: z.string(),
  reason: z.string(),
}).strict();

const planLockedEvent = z.object({
  kind: z.literal("plan_locked"),
  day: dayField,
  time: timeField,
  plan: z.object({
    version: z.number().int().positive(),
    goal: z.string(),
    step: z.string(),
    step_time: z.string(),
    days: z.array(z.enum(WEEKDAYS as unknown as [string, ...string[]])),
    proof: z.enum(PROOF_METHODS as unknown as [string, ...string[]]),
    reason: z.string(),
    start_day: z.number().int().min(1).max(60),
    setup_step: z.string().optional(),
    destination: z.string().optional(),
    place: z.string().optional(),
    minutes: z.number().int().optional(),
    proof_note: z.string().optional(),
    commitment: z.string().optional(),
    change_kind: z.enum(CHANGE_KINDS as unknown as [string, ...string[]]).optional(),
    ends_on_day: z.number().int().min(1).max(60).optional(),
  }).strict(),
}).strict();

const stepDayEvent = z.object({
  kind: z.literal("step_day"),
  day: dayField,
  status: z.enum(STEP_DAY_STATUSES as unknown as [string, ...string[]]).optional(),
  step: z.string().optional(),
  step_kind: z.enum(STEP_KINDS as unknown as [string, ...string[]]).optional(),
  step_minutes: z.number().int().optional(),
  moved_time: z.string().optional(),
  agreed_at: z.string().optional(),
  on_it_at: z.string().optional(),
  note: z.string().optional(),
  proof_verdict: z.enum(PROOF_VERDICTS as unknown as [string, ...string[]]).optional(),
  proof_seen: z.string().optional(),
  reflection: z.string().optional(),
}).strict();

const takeawayEvent = z.object({
  kind: z.literal("takeaway"),
  day: dayField,
  time: timeField,
  goal: z.string(),
  text: z.string(),
  evidence: z.enum(["explained", "applied", "recalled"]),
}).strict();

/**
 * Suggestion event. The suggestion's own kind (deepen/upgrade/new_focus) is stored as
 * `suggestion_kind` to avoid collision with the Zod discriminator field `kind`.
 */
const suggestionEvent = z.object({
  kind: z.literal("suggestion"),
  day: dayField,
  time: timeField,
  goal: z.string(),
  suggestion_kind: z.enum(SUGGESTION_KINDS as unknown as [string, ...string[]]),
  raised_by: z.enum(SUGGESTION_SOURCES as unknown as [string, ...string[]]),
  proposal: z.string(),
  reasoning: z.string().optional(),
  new_goal: z.string().optional(),
  decision: z.enum(SUGGESTION_DECISIONS as unknown as [string, ...string[]]),
  decided_kind: z.enum(SUGGESTION_KINDS as unknown as [string, ...string[]]).optional(),
  decided_proposal: z.string().optional(),
  outcome: z.enum(SUGGESTION_OUTCOMES as unknown as [string, ...string[]]).optional(),
  decided_at: z.object({ day: dayField, time: timeField }).strict().optional(),
  delivered_at: z.object({ day: dayField, time: timeField }).strict().optional(),
  outcome_at: z.object({ day: dayField, time: timeField }).strict().optional(),
}).strict();

const checkinEvent = z.object({
  kind: z.literal("checkin"),
  day: dayField,
  time: timeField,
  goal: z.string(),
  answer: z.enum(CHECKIN_ANSWERS as unknown as [string, ...string[]]).optional(),
  answered_at: z.object({ day: dayField, time: timeField }).optional(),
}).strict();

const wentQuietEvent = z.object({
  kind: z.literal("went_quiet"),
  day: dayField,
  time: timeField,
  body: z.string().optional(),
}).strict();

/**
 * Stated preference: the replay runner calls `runMemoryTool("save_preference", ...)` at the right
 * time. The loader parses but does NOT execute it; only the replay does (#147).
 */
const statedPreferenceEvent = z.object({
  kind: z.literal("stated_preference"),
  day: dayField,
  time: timeField,
  preference: z.string(),
  replaces: z.array(z.string()).optional(),
}).strict();

/**
 * Forget request: the replay runner calls Claude to identify refs, then
 * `runMemoryTool("forget", ...)`. Parsed but not executed by the loader (#147).
 */
const forgetEvent = z.object({
  kind: z.literal("forget"),
  day: dayField,
  time: timeField,
  request: z.string(),
}).strict();

const eventSchema = z.discriminatedUnion("kind", [
  testerUpdateEvent,
  phaseEvent,
  goalChosenEvent,
  goalRoleEvent,
  goalSwitchEvent,
  planLockedEvent,
  stepDayEvent,
  takeawayEvent,
  suggestionEvent,
  checkinEvent,
  wentQuietEvent,
  statedPreferenceEvent,
  forgetEvent,
]);

export type FixtureEvent = z.infer<typeof eventSchema>;

const testerSchema = z.object({
  phone: z.string().regex(SYNTHETIC_PHONE),
  time_zone: z.string(),
  time_zone_status: z.enum(["assumed_eastern", "needs_city", "confirmed"]),
  first_text: z.object({
    day: dayField,
    time: timeField,
  }).strict(),
}).strict();

const fixtureSchema = z.object({
  scenario: z.string().min(1),
  week: z.number().int().positive(),
  format: z.literal(1),
  notes: z.string().optional(),
  tester: testerSchema,
  events: z.array(eventSchema),
  messages: z.array(messageSchema),
}).strict();

export type Fixture = z.infer<typeof fixtureSchema>;

// ---- Loading ----

/**
 * A live-write event: parsed by the loader but only executed by the replay runner (#147).
 * These aren't applied to the database during loading; the replay applies them at the right time.
 */
export type LiveWrite =
  | { kind: "stated_preference"; day: number; time: string; preference: string; replaces?: string[] }
  | { kind: "forget"; day: number; time: string; request: string };

export interface LoadResult {
  scenario: string;
  phone: string;
  tables: Record<string, number>;
  /** Events the replay runner must execute at the right time (#147). */
  liveWrites: LiveWrite[];
}

/**
 * Resolves a fixture day + time to a real timestamp from a Monday start date.
 * Day 1 in the fixture = startDate (a Monday).
 */
export function resolveTime(startDate: Date, day: number, time: string, timeZone: string): Date {
  // day 1 = startDate. Work in UTC to avoid DST issues: add days, then parse at the right time.
  const date = new Date(startDate);
  date.setUTCDate(date.getUTCDate() + (day - 1));
  const dateStr = date.toISOString().slice(0, 10); // utc-ok: synthetic test loader
  // Parse "YYYY-MM-DDThh:mm" in the tester's time zone.
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  // Build a Date at the given local time in the given time zone.
  const [h, m] = time.split(":").map(Number) as [number, number];
  // Use a known approach: construct a time and adjust.
  const guess = new Date(`${dateStr}T${time}:00Z`);
  const parts = formatter.formatToParts(guess);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const localH = Number(get("hour"));
  const localM = Number(get("minute"));
  const localD = Number(get("day"));
  // How far off is the guess from the desired local time?
  const diffMs = ((h - localH) * 60 + (m - localM)) * 60_000;
  const adjusted = new Date(guess.getTime() + diffMs);
  // Verify the day is right (DST can shift it). Compare full dates, not just the day
  // number, since a month-boundary rollover makes the day-number difference huge.
  const checkParts = formatter.formatToParts(adjusted);
  const checkY = Number(checkParts.find((p) => p.type === "year")?.value ?? "0");
  const checkM = Number(checkParts.find((p) => p.type === "month")?.value ?? "0");
  const checkD = Number(checkParts.find((p) => p.type === "day")?.value ?? "0");
  const wantY = Number(dateStr.slice(0, 4));
  const wantM = Number(dateStr.slice(5, 7));
  const wantD = Number(dateStr.slice(8, 10));
  if (checkY !== wantY || checkM !== wantM || checkD !== wantD) {
    // Off by a day — nudge by ±24h and re-check
    const target = new Date(`${dateStr}T12:00:00Z`).getTime();
    const delta = target - new Date(`${checkY}-${String(checkM).padStart(2, "0")}-${String(checkD).padStart(2, "0")}T12:00:00Z`).getTime();
    return new Date(adjusted.getTime() + delta);
  }
  return adjusted;
}

/** Resolves a fixture day to a local date string YYYY-MM-DD from a Monday start date. */
export function resolveDate(startDate: Date, day: number): string {
  const d = new Date(startDate);
  d.setUTCDate(d.getUTCDate() + (day - 1));
  return d.toISOString().slice(0, 10); // utc-ok: synthetic test loader
}

/**
 * Checks that no real tester exists (is_test_user = false AND scenario IS NULL).
 * Refuses to load synthetic testers into a production-like database.
 */
export async function checkNotProduction(db: Db): Promise<void> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(testers)
    .where(and(eq(testers.isTestUser, false), isNull(testers.scenario)));
  if (row && row.n > 0) {
    throw new Error(`Refusing to load synthetic testers: ${row.n} real tester(s) found (is_test_user = false AND scenario IS NULL)`);
  }
}

/**
 * A unified timeline entry: either a tracker event or a message, tagged with its source week's
 * start date and a sort key (day, time) for chronological ordering.
 */
type TimelineEntry =
  | { tag: "event"; event: FixtureEvent; day: number; time: string; resolvedAt: Date }
  | { tag: "message"; message: FixtureMessage; day: number; time: string; resolvedAt: Date };

/**
 * Result of `loadScenarioIncremental`: holds the tester, live-write events, and an
 * `insertThrough` function that incrementally inserts timeline entries up to a cutoff time.
 */
export interface IncrementalLoader {
  tester: Tester;
  liveWrites: LiveWrite[];
  /**
   * Insert all timeline entries whose resolved timestamp <= cutoff that haven't been inserted yet.
   * Returns cumulative insertion counts.
   */
  insertThrough(cutoff: Date): Promise<Record<string, number>>;
}

/**
 * Sets up incremental loading for one scenario. Creates the tester row and builds the timeline,
 * but does NOT insert any messages or events until `insertThrough(cutoff)` is called.
 * The replay calls this before each night's 3 am pass (#150).
 */
export async function loadScenarioIncremental(
  db: Db,
  fixtures: Fixture[],
  startDate: Date,
): Promise<IncrementalLoader> {
  if (fixtures.length === 0) throw new Error("No fixture files provided");
  // utc-ok: synthetic test loader
  if (startDate.getUTCDay() !== 1) throw new Error(`Start date must be a Monday, got ${startDate.toISOString().slice(0, 10)}`);

  const scenario = fixtures[0]!.scenario;
  const phone = fixtures[0]!.tester.phone;
  for (const f of fixtures) {
    if (f.scenario !== scenario) throw new Error(`Scenario mismatch: expected "${scenario}", got "${f.scenario}"`);
    if (f.tester.phone !== phone) throw new Error(`Phone mismatch: expected "${phone}", got "${f.tester.phone}"`);
  }
  if (!isSyntheticPhone(phone)) throw new Error(`Phone ${phone} is not in the synthetic 555-01xx range`);

  const sorted = [...fixtures].sort((a, b) => a.week - b.week);

  // Idempotent: delete existing data before reinserting
  await db.delete(messages).where(eq(messages.contactNumber, phone));
  await db.delete(testers).where(eq(testers.scenario, scenario));

  // Read timezone and first-text info from the first fixture's tester object
  const testerInfo = sorted[0]!.tester;
  const timeZone = testerInfo.time_zone;
  const timeZoneStatus = testerInfo.time_zone_status;
  const firstAt = resolveTime(startDate, testerInfo.first_text.day, testerInfo.first_text.time, timeZone);

  // Create the tester
  const [testerRow] = await db
    .insert(testers)
    .values({
      phone,
      scenario,
      timeZone,
      timeZoneStatus,
      consentAt: firstAt,
      contextStartedAt: firstAt,
      isTestUser: false,
    })
    .returning();
  if (!testerRow) throw new Error("Failed to create synthetic tester");
  // #261: copy rule defaults for synthetic testers (data only; the planner runs for them).
  await copyRulesForTester(db, testerRow.id);
  // Mutable local copy: events update it (phase, name, goalSlug, etc.) and the closure reads it.
  const tester: Tester = { ...testerRow };

  // Merge events and messages into a combined timeline sorted by (day, time).
  const timeline: TimelineEntry[] = [];
  for (const fixture of sorted) {
    for (const event of fixture.events) {
      const time = "time" in event && typeof event.time === "string" ? event.time : "23:59";
      const resolvedAt = resolveTime(startDate, event.day, time, timeZone);
      timeline.push({ tag: "event", event, day: event.day, time, resolvedAt });
    }
    for (const msg of fixture.messages) {
      const resolvedAt = resolveTime(startDate, msg.day, msg.time, timeZone);
      timeline.push({ tag: "message", message: msg, day: msg.day, time: msg.time, resolvedAt });
    }
  }
  // Sort by (day, time) for chronological processing; messages before events at the same time,
  // so events that look up a message (checkin -> messageId) find it already inserted.
  timeline.sort((a, b) => a.day - b.day || a.time.localeCompare(b.time) || (a.tag === "message" ? -1 : 1));

  // Collect live-write events for the replay runner (#147)
  const liveWrites: LiveWrite[] = [];
  for (const entry of timeline) {
    if (entry.tag === "event") {
      if (entry.event.kind === "stated_preference") {
        liveWrites.push({ kind: "stated_preference", day: entry.event.day, time: entry.event.time, preference: entry.event.preference, replaces: entry.event.replaces });
      } else if (entry.event.kind === "forget") {
        liveWrites.push({ kind: "forget", day: entry.event.day, time: entry.event.time, request: entry.event.request });
      }
    }
  }

  // Internal cursor: tracks how far we've inserted
  let cursor = 0;
  const counts: Record<string, number> = { testers: 1 };
  const inc = (table: string) => { counts[table] = (counts[table] ?? 0) + 1; };
  const plansByVersion = new Map<number, string>();
  let latestPlanId: string | undefined;

  async function insertThrough(cutoff: Date): Promise<Record<string, number>> {
    const cutoffMs = cutoff.getTime();
    while (cursor < timeline.length) {
      const entry = timeline[cursor]!;
      if (entry.resolvedAt.getTime() > cutoffMs) break;
      cursor++;

      if (entry.tag === "message") {
        const msg = entry.message;
        const at = entry.resolvedAt;
        const mediaUrl = msg.media ? `synthetic://${scenario}/${msg.day}-${msg.time}` : undefined;
        await db.insert(messages).values({
          direction: msg.from === "tester" ? "inbound" : "outbound",
          contactNumber: phone,
          content: msg.text,
          mediaUrl: mediaUrl ?? null,
          mediaContentType: msg.media?.content_type ?? null,
          description: msg.media?.description ?? null,
          transcript: msg.media?.transcript ?? null,
          sentAt: at,
          createdAt: at,
        });
        inc("messages");
        // A tester message after went_quiet clears the pause, same as the real app
        if (msg.from === "tester" && tester.autoTextsPausedAt) {
          await db.update(testers).set({ autoTextsPausedAt: null }).where(eq(testers.id, tester.id));
          tester.autoTextsPausedAt = null;
        }
        continue;
      }

      // entry.tag === "event"
      const event = entry.event;

      switch (event.kind) {
        case "tester_update": {
          const patch: Record<string, unknown> = {};
          const s = event.set;
          if (s.name !== undefined) patch.name = s.name;
          if (s.quiet_hours_start !== undefined) patch.quietHoursStart = s.quiet_hours_start;
          if (s.quiet_hours_end !== undefined) patch.quietHoursEnd = s.quiet_hours_end;
          if (s.quiet_hours_chosen !== undefined) patch.quietHoursChosen = s.quiet_hours_chosen;
          if (s.time_zone !== undefined) patch.timeZone = s.time_zone;
          if (s.time_zone_status !== undefined) patch.timeZoneStatus = s.time_zone_status;
          if (s.style_notes !== undefined) patch.styleNotes = s.style_notes;
          if (Object.keys(patch).length > 0) {
            await db.update(testers).set(patch).where(eq(testers.id, tester.id));
            // Keep our local copy current for resolveTime calls
            Object.assign(tester, patch);
          }
          break;
        }

        case "phase": {
          await db.update(testers).set({ phase: event.to }).where(eq(testers.id, tester.id));
          tester.phase = event.to;
          break;
        }

        case "goal_chosen": {
          await db.insert(testerGoals).values({
            testerId: tester.id,
            goalSlug: event.goal,
            role: event.role,
            checkinsPerWeek: event.checkins_per_week ?? (event.role === "maintenance" ? 2 : 0),
            nudges: event.role === "focus",
            proof: event.role === "focus",
          }).onConflictDoNothing();
          inc("tester_goals");
          // Focus sets the tester's goal_slug
          if (event.role === "focus") {
            await db.update(testers).set({ goalSlug: event.goal }).where(eq(testers.id, tester.id));
            tester.goalSlug = event.goal;
          }
          break;
        }

        case "goal_role": {
          const patch: Record<string, unknown> = { role: event.role };
          if (event.checkins_per_week !== undefined) patch.checkinsPerWeek = event.checkins_per_week;
          if (event.role === "maintenance") {
            patch.nudges = false;
            patch.proof = false;
            if (event.checkins_per_week === undefined) patch.checkinsPerWeek = 2;
          }
          await db
            .update(testerGoals)
            .set(patch)
            .where(and(eq(testerGoals.testerId, tester.id), eq(testerGoals.goalSlug, event.goal)));
          break;
        }

        case "goal_switch": {
          // Update old goal to dropped
          await db
            .update(testerGoals)
            .set({ role: "dropped" })
            .where(and(eq(testerGoals.testerId, tester.id), eq(testerGoals.goalSlug, event.from)));
          // Update tester's goal_slug to the new goal
          await db.update(testers).set({ goalSlug: event.to }).where(eq(testers.id, tester.id));
          tester.goalSlug = event.to;
          // Record the switch as a flag + console alert, same as the real app (coach/tools.ts)
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          await saveFlag(db, tester.id, "goal_switch", `${event.from} → ${event.to}: ${event.reason}`, at);
          inc("flags");
          inc("console_messages");
          break;
        }

        case "plan_locked": {
          const p = event.plan;
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          const startDateStr = resolveDate(startDate, p.start_day);
          const endsOn = p.ends_on_day ? resolveDate(startDate, p.ends_on_day) : undefined;
          const [plan] = await db
            .insert(plans)
            .values({
              testerId: tester.id,
              goalSlug: p.goal,
              status: "locked",
              version: p.version,
              step: p.step,
              setupStep: p.setup_step ?? null,
              destination: p.destination ?? null,
              place: p.place ?? null,
              stepTime: p.step_time,
              days: p.days as Weekday[],
              proof: p.proof as "photo" | "screenshot" | "voice",
              proofNote: p.proof_note ?? null,
              reason: p.reason,
              minutes: p.minutes ?? null,
              startDate: startDateStr,
              commitment: p.commitment ?? null,
              changeKind: (p.change_kind as "deepen" | "upgrade" | "other" | undefined) ?? null,
              endsOn: endsOn ?? null,
              needsReview: true,
              lockedAt: at,
              createdAt: at,
            })
            .returning();
          if (plan) {
            plansByVersion.set(p.version, plan.id);
            latestPlanId = plan.id;
          }
          inc("plans");
          break;
        }

        case "step_day": {
          const dateStr = resolveDate(startDate, event.day);
          const at = resolveTime(startDate, event.day, "23:59", tester.timeZone);
          await db.insert(stepDays).values({
            testerId: tester.id,
            date: dateStr,
            planId: latestPlanId ?? null,
            status: (event.status as "done" | "done_reduced" | "missed" | undefined) ?? null,
            step: event.step ?? null,
            stepKind: (event.step_kind as "first" | "same" | "easier" | "harder" | undefined) ?? null,
            stepMinutes: event.step_minutes ?? null,
            movedTime: event.moved_time ?? null,
            agreedAt: event.agreed_at ? resolveTime(startDate, event.day, event.agreed_at, tester.timeZone) : null,
            onItAt: event.on_it_at ? resolveTime(startDate, event.day, event.on_it_at, tester.timeZone) : null,
            note: event.note ?? null,
            proofVerdict: (event.proof_verdict as "clear" | "plausible" | "unclear" | "doesnt_match" | undefined) ?? null,
            proofSeen: event.proof_seen ?? null,
            reflection: event.reflection ?? null,
            createdAt: at,
          }).onConflictDoNothing();
          inc("step_days");
          break;
        }

        case "takeaway": {
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          const dateStr = resolveDate(startDate, event.day);
          await db.insert(takeaways).values({
            testerId: tester.id,
            goalSlug: event.goal,
            day: dateStr,
            text: event.text,
            evidence: event.evidence,
            createdAt: at,
          });
          inc("takeaways");
          break;
        }

        case "suggestion": {
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          await db.insert(suggestions).values({
            testerId: tester.id,
            goalSlug: event.goal,
            kind: event.suggestion_kind as "deepen" | "upgrade" | "new_focus",
            raisedBy: event.raised_by as "coach" | "tester" | "founder",
            proposal: event.proposal,
            reasoning: event.reasoning ?? null,
            newGoalSlug: event.new_goal ?? null,
            decision: event.decision as "waiting" | "approved" | "changed" | "rejected",
            decidedKind: (event.decided_kind as "deepen" | "upgrade" | "new_focus" | undefined) ?? null,
            decidedProposal: event.decided_proposal ?? null,
            outcome: (event.outcome as "delivered" | "agreed" | "declined" | undefined) ?? null,
            decidedAt: event.decided_at ? resolveTime(startDate, event.decided_at.day, event.decided_at.time, tester.timeZone) : null,
            deliveredAt: event.delivered_at ? resolveTime(startDate, event.delivered_at.day, event.delivered_at.time, tester.timeZone) : null,
            outcomeAt: event.outcome_at ? resolveTime(startDate, event.outcome_at.day, event.outcome_at.time, tester.timeZone) : null,
            createdAt: at,
          });
          inc("suggestions");
          break;
        }

        case "checkin": {
          const dateStr = resolveDate(startDate, event.day);
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          // Link to the ZOH message at the same day+time, if one was loaded (1-second window for rounding)
          const [matchingMsg] = await db
            .select({ id: messages.id })
            .from(messages)
            .where(and(
              eq(messages.contactNumber, phone),
              eq(messages.direction, "outbound"),
              gte(messages.sentAt, new Date(at.getTime() - 1000)),
              lte(messages.sentAt, new Date(at.getTime() + 1000)),
            ))
            .limit(1);
          await db.insert(maintenanceCheckins).values({
            testerId: tester.id,
            goalSlug: event.goal,
            date: dateStr,
            messageId: matchingMsg?.id ?? null,
            answer: (event.answer as "kept_up" | "mostly" | "stopped" | undefined) ?? null,
            answeredAt: event.answered_at ? resolveTime(startDate, event.answered_at.day, event.answered_at.time, tester.timeZone) : null,
            createdAt: at,
          });
          inc("maintenance_checkins");
          break;
        }

        case "went_quiet": {
          const at = resolveTime(startDate, event.day, event.time, tester.timeZone);
          await db.update(testers).set({ autoTextsPausedAt: at }).where(eq(testers.id, tester.id));
          tester.autoTextsPausedAt = at;
          const body = event.body ?? `Went quiet on day ${event.day}; ZOH's own texts paused`;
          await saveFlag(db, tester.id, "went_quiet", body, at);
          inc("flags");
          inc("console_messages");
          break;
        }

        case "stated_preference":
        case "forget":
          // Live-write events: collected above, applied by the replay runner (#147)
          break;
      }
    }
    return { ...counts };
  }

  return { tester, liveWrites, insertThrough };
}

/**
 * Loads one scenario (all weeks) into the database. Idempotent: deletes existing messages and
 * tester data for this scenario before reinserting. Thin wrapper around loadScenarioIncremental
 * that inserts everything at once (#150).
 */
export async function loadScenario(
  db: Db,
  fixtures: Fixture[],
  startDate: Date,
): Promise<LoadResult> {
  const inc = await loadScenarioIncremental(db, fixtures, startDate);
  const tables = await inc.insertThrough(new Date("9999-12-31T23:59:59Z"));
  return { scenario: fixtures[0]!.scenario, phone: inc.tester.phone, tables, liveWrites: inc.liveWrites };
}

/**
 * Parses and validates a fixture JSON string. Throws on unknown fields or event kinds.
 * Rejects any format other than 1.
 */
export function parseFixture(json: string, filename: string): Fixture {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error(`Invalid JSON in ${filename}`);
  }
  const result = fixtureSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid fixture ${filename}:\n${issues}`);
  }
  // format === 1 is enforced by z.literal(1) in the schema, but be explicit
  if (result.data.format !== 1) {
    throw new Error(`Unsupported fixture format ${result.data.format} in ${filename} (expected 1)`);
  }
  return result.data;
}

/**
 * Collects all `tests` strings from fixture messages (fixture-only fields that should never
 * appear in any database column).
 */
export function collectTestStrings(fixtures: Fixture[]): string[] {
  const strings: string[] = [];
  for (const fixture of fixtures) {
    for (const msg of fixture.messages) {
      if (msg.tests) {
        strings.push(msg.tests);
      }
    }
  }
  return strings;
}
