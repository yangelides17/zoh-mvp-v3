import { and, count, eq, gte, inArray, isNull, max, sql } from "drizzle-orm";
import { allowsEveryone } from "../config.js";
import { loadCurrentPlan } from "../coach/state.js";
import { alertSecondMiss } from "../coach/tools.js";
import { alertUnanswered, cancelStuckRequests, expireRequests } from "../console/requests.js";
import { raiseAlert } from "../console/alerts.js";
import type { Db } from "../db/client.js";
import { messages, nudges, stepDays, testers, type Tester } from "../db/schema.js";
import { safeError } from "../errors.js";
import { daysToClose } from "../nudges/schedule.js";
import { MAX_UNANSWERED } from "../nudges/scheduler.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { activePause, endPause, lastPauseEnd, pausedOn, pauseEnds, pausesSince } from "../testers/pauses.js";
import { isJumping, onTesterClock, testerNow } from "../testers/clock.js";
import { getTester } from "../testers/testers.js";
import { owns, PRODUCTION_ONLY, type Routing } from "../testers/env.js";
import { addDays, quietNow, serviceDate, zonedTime } from "../time.js";
import { withDaySteps } from "./quiet.js";

/** Pauses that ended this long ago can still cover yesterday, the oldest day a tick closes. */
const PAUSE_LOOKBACK_MS = 3 * 24 * 60 * 60_000;
/** Whole local days without a text from them before the founders get a "went quiet" alert. */
const QUIET_ALERT_DAYS = 2;

export interface DayKeeperDeps {
  db: Db;
  log: Logger;
  allowedNumbers: string[];
  routing?: Routing;
  now?: () => Date;
}

export interface DayKeeper {
  /** Run bookkeeping for all allowed testers. Returns the number processed. */
  tick(now?: Date): Promise<number>;
  /** Run bookkeeping for a single tester (used by jumps, #14). */
  tickTester(tester: Tester, now: Date): Promise<void>;
}

/**
 * #260: Bookkeeping that runs every 60 s, before the nudge loop, on the same tick.
 * Records missed step days, ends pauses at their end date, alerts founders, and expires requests.
 * None of this decides whether to send a text — the nudge loop does that.
 */
export function createDayKeeper(deps: DayKeeperDeps): DayKeeper {
  const clock = deps.now ?? (() => new Date());
  return {
    async tick(now = clock()) {
      const rows = await tickTesters(deps.db, deps.allowedNumbers);
      const routing = deps.routing ?? PRODUCTION_ONLY;
      let processed = 0;
      for (const row of rows) {
        if (!owns(routing, row.phone, row.route)) continue;
        if (isJumping(row.id)) continue;
        try {
          const tester = (row.isTestUser && (await getTester(deps.db, row.id))) || row;
          await bookkeep(deps.db, deps.log, tester, testerNow(tester, now));
          processed++;
        } catch (err) {
          deps.log.error({ contact: maskNumber(row.phone), err: safeError(err) }, "Day-keeper tick failed for a tester");
        }
      }
      return processed;
    },
    async tickTester(tester, now) {
      await bookkeep(deps.db, deps.log, tester, now);
    },
  };
}

/**
 * Shared tester selection: the same query and filters used by both the day-keeper and the nudge loop.
 * Returns all testers that are allowed and not synthetic scenarios.
 * Callers still filter by `owns` and `isJumping` per tester.
 */
export async function tickTesters(db: Db, allowedNumbers: string[]): Promise<Tester[]> {
  if (allowedNumbers.length === 0) return [];
  return db.select().from(testers).where(and(isNull(testers.scenario), allowsEveryone(allowedNumbers) ? undefined : inArray(testers.phone, allowedNumbers)));
}

/** When a message happened: Sendblue's time when we have it (and the eval's clock), else when we stored it. */
const sentTime = sql<Date>`coalesce(${messages.sentAt}, ${messages.createdAt})`;
const delivered = () => sql`coalesce(${messages.status}, '') <> 'SEND_FAILED'`;

/** The five bookkeeping operations, extracted from forTester (#260). */
async function bookkeep(db: Db, log: Logger, stored: Tester, now: Date): Promise<void> {
  const tester = await withDaySteps(db, stored, now);
  const date = serviceDate(now, tester);
  const plan = tester.phase === "active" ? await loadCurrentPlan(db, tester, date) : undefined;

  // 1. A break they asked for: it lifts on its own once their end date's quiet hours are over.
  let pause = await activePause(db, tester.id);
  if (pause && pauseEnds(pause, now, tester)) {
    await endPause(db, tester.id, { at: now, by: "end_date" });
    pause = undefined;
  }

  // 2. A team question ZOH asked a day ago with no answer yet: the founders hear so, once.
  await alertUnanswered(db, tester, now);

  // 3. A step day that ended with nothing done is a miss, whatever else happens, unless it ended inside a pause.
  if (plan && !tester.stoppedAt) {
    const rows = await db
      .select()
      .from(stepDays)
      .where(and(eq(stepDays.testerId, tester.id), inArray(stepDays.date, [addDays(date, -1), date])));
    const recentPauses = await pausesSince(db, tester.id, new Date(now.getTime() - PAUSE_LOOKBACK_MS));
    const missed = daysToClose({ now, tester, plan, rows: Object.fromEntries(rows.map((r) => [r.date, r])) }).filter(
      (day) => !pausedOn(recentPauses, day, tester),
    );
    for (const day of missed) {
      await db
        .insert(stepDays)
        .values({ testerId: tester.id, date: day, planId: plan.id, status: "missed", updatedAt: now })
        .onConflictDoUpdate({
          target: [stepDays.testerId, stepDays.date],
          set: { status: "missed", planId: plan.id, updatedAt: now },
          setWhere: isNull(stepDays.status),
        });
      await alertSecondMiss(db, tester.id, plan.goalSlug, day, now);
    }
  }

  // 4. Two whole days without a word from them, after the plan is locked: one alert per silence.
  if (plan && !tester.stoppedAt && !pause) {
    const pauseEndedAt = await lastPauseEnd(db, tester.id);
    const [inRow] = await db
      .select({ at: max(sentTime) })
      .from(messages)
      .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, tester.contextStartedAt), delivered()));
    const lastInboundAt = inRow?.at ? new Date(inRow.at) : undefined;
    const heardAt = pauseEndedAt && (!lastInboundAt || pauseEndedAt > lastInboundAt) ? pauseEndedAt : lastInboundAt;
    if (heardAt) {
      const lastDay = serviceDate(heardAt, tester);
      if (addDays(lastDay, QUIET_ALERT_DAYS) <= date) {
        await raiseAlert(db, {
          testerId: tester.id,
          topic: "quiet",
          key: `quiet:${tester.id}:${lastDay}`,
          body: `No text from them since ${lastDay}`,
          at: now,
        });
      }
    }
  }

  // 5. Expire and cancel stuck requests.
  // Compute blockedBy the same way as the scheduler did: unanswered is checked before quiet.
  const quiet = quietNow(now, tester);
  let unanswered = 0;
  if (!tester.stoppedAt && !pause) {
    const [inRow] = await db
      .select({ at: max(sentTime) })
      .from(messages)
      .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "inbound"), gte(messages.createdAt, tester.contextStartedAt), delivered()));
    const lastInboundAt = inRow?.at ? new Date(inRow.at) : undefined;
    const midnight = zonedTime(date, "00:00", tester.timeZone);
    const since = lastInboundAt && lastInboundAt > midnight ? lastInboundAt : midnight;
    const [started] = await db
      .select({ n: count() })
      .from(nudges)
      .where(and(eq(nudges.testerId, tester.id), eq(nudges.status, "sent"), gte(nudges.createdAt, since)));
    unanswered = started?.n ?? 0;
  }
  const blockedBy = tester.stoppedAt
    ? "they texted stop"
    : pause
      ? "they asked for a break"
      : unanswered >= MAX_UNANSWERED
        ? `${MAX_UNANSWERED} texts from ZOH unanswered`
        : quiet
          ? "their quiet hours"
          : "no fitting text came up";
  await expireRequests(db, tester, now, blockedBy);
  await cancelStuckRequests(db, tester, now);
}
