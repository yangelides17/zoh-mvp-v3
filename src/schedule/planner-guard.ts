/**
 * #261/#268: guards against runaway planner runs.
 * - Per-tester lock: two runs never overlap.
 * - Each run attempt is recorded in planner_runs (started/succeeded/failed).
 * - Nightly dedup counts attempts (not briefs) since the tester's local 3 am.
 * - Failed nightly attempts retry at most once an hour, at most 3 per local day.
 * - Alert when daily attempts are exhausted.
 */

import { and, count, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, plannerRuns, type PlannerTrigger, type Tester } from "../db/schema.js";
import { localClock, serviceDate, zonedTime } from "../time.js";
import { MEMORY_RUN_AT } from "../memory/keeper.js";
import { raiseAlert } from "../console/alerts.js";
import type { Logger } from "../pipeline/inbound.js";
import { localDate } from "../coach/state.js";

/** Max nightly attempts per local day (3 am to 3 am). */
const MAX_NIGHTLY_ATTEMPTS = 3;
/** Minimum gap between failed nightly attempts. */
const RETRY_AFTER_MS = 60 * 60_000; // 1 hour
/** Testers who haven't texted in this many days are skipped by the planner. */
const INACTIVE_DAYS = 14;

/** In-memory lock: testerId → true while a run is in progress. */
const running = new Set<string>();

/**
 * The UTC instant of "today's 3 am" in the tester's zone.
 * If it's before 3 am local, "today's 3 am" is the previous calendar day's 3 am.
 */
export function todayNightlyBoundary(now: Date, timeZone: string): Date {
  const local = localClock(now, timeZone);
  const date = localDate(now, timeZone);
  if (local < MEMORY_RUN_AT) {
    const yesterday = localDate(new Date(now.getTime() - 24 * 60 * 60_000), timeZone);
    return zonedTime(yesterday, MEMORY_RUN_AT, timeZone);
  }
  return zonedTime(date, MEMORY_RUN_AT, timeZone);
}

/** Record a planner run attempt. Returns the row id for later update. */
export async function recordRunStart(db: Db, testerId: string, trigger: PlannerTrigger, now: Date): Promise<string> {
  const [row] = await db.insert(plannerRuns).values({ testerId, trigger, status: "started", startedAt: now }).returning();
  return row!.id;
}

/** Mark a run as succeeded or failed. */
export async function recordRunEnd(db: Db, runId: string, status: "succeeded" | "failed", now: Date, costUsd?: number, error?: string): Promise<void> {
  await db.update(plannerRuns).set({
    status,
    finishedAt: now,
    ...(costUsd !== undefined ? { costUsd: costUsd.toFixed(4) } : {}),
    ...(error ? { error: error.slice(0, 500) } : {}),
  }).where(eq(plannerRuns.id, runId));
}

/**
 * Should the nightly planner run now for this tester?
 * Returns { allowed: true } or { allowed: false, reason }.
 * Console, rebuild, replan runs are unaffected — they don't check this.
 */
export async function nightlyAllowed(db: Db, testerId: string, now: Date, timeZone: string): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const boundary = todayNightlyBoundary(now, timeZone);
  const attempts = await db
    .select({ status: plannerRuns.status, startedAt: plannerRuns.startedAt })
    .from(plannerRuns)
    .where(and(eq(plannerRuns.testerId, testerId), eq(plannerRuns.trigger, "nightly"), gte(plannerRuns.startedAt, boundary)))
    .orderBy(desc(plannerRuns.startedAt));

  // Any success today → done for this day
  if (attempts.some((a) => a.status === "succeeded")) return { allowed: false, reason: "already succeeded today" };

  // Max attempts reached
  if (attempts.length >= MAX_NIGHTLY_ATTEMPTS) return { allowed: false, reason: `${MAX_NIGHTLY_ATTEMPTS} attempts exhausted` };

  // Last failed attempt too recent (1 hour cooldown)
  const lastFailed = attempts.find((a) => a.status === "failed");
  if (lastFailed && now.getTime() - lastFailed.startedAt.getTime() < RETRY_AFTER_MS) {
    return { allowed: false, reason: "retry cooldown (1 hour)" };
  }

  return { allowed: true };
}

/** Alert the founders if nightly attempts are exhausted for today. */
export async function alertIfExhausted(db: Db, testerId: string, now: Date, timeZone: string, log: Logger): Promise<void> {
  const boundary = todayNightlyBoundary(now, timeZone);
  const date = serviceDate(now, { timeZone, quietHoursStart: "22:00", quietHoursEnd: "09:00" });
  const [row] = await db
    .select({ n: count() })
    .from(plannerRuns)
    .where(and(eq(plannerRuns.testerId, testerId), eq(plannerRuns.trigger, "nightly"), gte(plannerRuns.startedAt, boundary)));
  const n = row?.n ?? 0;
  if (n >= MAX_NIGHTLY_ATTEMPTS) {
    const key = `planner_exhausted:${testerId}:${date}`;
    log.warn({ testerId, attempts: n }, `Nightly planner exhausted ${MAX_NIGHTLY_ATTEMPTS} attempts`);
    await raiseAlert(db, { testerId, topic: "planner_exhausted", key, body: `Nightly planner failed ${MAX_NIGHTLY_ATTEMPTS} times today; stopped until next 3 am`, at: now });
  }
}

/** Acquire the per-tester lock. Returns false if already running. */
export function acquireLock(testerId: string): boolean {
  if (running.has(testerId)) return false;
  running.add(testerId);
  return true;
}

/** Release the per-tester lock. */
export function releaseLock(testerId: string): void {
  running.delete(testerId);
}

/**
 * A tester is "active" for the planner if they're not stopped, not in the call
 * phase, not on hold (#261 follow-up #13), and have texted within the last 14 days.
 */
export async function isTesterActiveForPlanner(db: Db, tester: Tester, now: Date): Promise<boolean> {
  if (tester.stoppedAt) return false;
  // #261 follow-up #13: call phase and hold — planner doesn't plan texts.
  if (tester.phase === "call") return false;
  const { callHold } = await import("../onboarding/call.js");
  if (await callHold(db, tester.id)) return false;
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60_000);
  const [row] = await db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, cutoff)))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row !== undefined;
}

/** Is it past the tester's local 3 am right now? */
export function isPastMemoryRunAt(now: Date, timeZone: string): boolean {
  return localClock(now, timeZone) >= MEMORY_RUN_AT;
}

export { MAX_NIGHTLY_ATTEMPTS, RETRY_AFTER_MS, INACTIVE_DAYS };

/** Sonnet 5.5 cost per API response. usage.input already excludes cache reads/writes. */
export function plannerCost(usage: { input: number; cacheRead?: number; cacheWrite?: number; output: number }): number {
  return (
    usage.input * 3 / 1_000_000 +
    (usage.cacheRead ?? 0) * 0.3 / 1_000_000 +
    (usage.cacheWrite ?? 0) * 3.75 / 1_000_000 +
    usage.output * 15 / 1_000_000
  );
}
