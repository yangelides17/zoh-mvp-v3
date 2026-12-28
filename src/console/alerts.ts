import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { consoleMessages, flags, type ConsoleMessage, type Flag } from "../db/schema.js";

/**
 * Alerts for the founder console (spec: GitHub issue "Founder console"). Each event has a key, so it
 * fires once however often its trigger runs. The console shows them; a founder marks each one seen.
 */

/** #494: what the founders read about a text whose outcome isn't known: saying it didn't send would have them send it twice. */
export const MAY_HAVE_GONE = "This may have gone out. Check their messages before sending it again.";

export const PLAN_REVIEW_TOPIC = "plan_review";
export interface AlertInput {
  testerId: string;
  /** What kind of event: a flag kind, plan_review, milestone… */
  topic: string;
  /** One per event, e.g. `flag:<id>` or `plan_review:<plan id>`. */
  key: string;
  body: string;
  planId?: string;
  suggestionId?: string;
  at?: Date;
}

/** Stores the alert unless its event already raised one; true when it's new. */
export async function raiseAlert(db: Db, alert: AlertInput): Promise<boolean> {
  const rows = await db
    .insert(consoleMessages)
    .values({
      testerId: alert.testerId,
      kind: "alert",
      topic: alert.topic,
      eventKey: alert.key,
      body: alert.body,
      planId: alert.planId,
      suggestionId: alert.suggestionId,
      createdAt: alert.at,
    })
    .onConflictDoNothing({ target: consoleMessages.eventKey })
    .returning({ id: consoleMessages.id });
  return rows.length > 0;
}

/**
 * Marks an alert seen (the first founder to see it is kept). Seeing a plan-to-review alert is the
 * review: it clears that plan version's needs-review flag.
 */
export async function markAlertSeen(db: Db, opts: { testerId: string; alertId: string; by: string; at: Date }): Promise<ConsoleMessage | undefined> {
  const [alert] = await db
    .select()
    .from(consoleMessages)
    .where(and(eq(consoleMessages.id, opts.alertId), eq(consoleMessages.testerId, opts.testerId), eq(consoleMessages.kind, "alert")));
  if (!alert) return undefined;
  if (!alert.seenAt) {
    await db
      .update(consoleMessages)
      .set({ seenAt: opts.at, seenBy: opts.by })
      .where(and(eq(consoleMessages.id, alert.id), isNull(consoleMessages.seenAt)));
  }
  return alert;
}

/** Saves a flag for the founders and raises its alert. */
export async function saveFlag(db: Db, testerId: string, kind: string, detail: string, at?: Date): Promise<Flag> {
  const [flag] = await db.insert(flags).values({ testerId, kind, detail, createdAt: at }).returning();
  await raiseAlert(db, { testerId, topic: kind, key: `flag:${flag!.id}`, body: detail, at: flag!.createdAt });
  return flag!;
}

/**
 * Commands and safety (spec: GitHub issue "Commands and safety", rules 7 and 8): a stop, a stopped
 * tester texting again, feedback and failures each reach the console as an alert.
 */
export async function alertStop(db: Db, testerId: string, stoppedAt: Date, how: string): Promise<void> {
  await raiseAlert(db, { testerId, topic: "stop", key: `stop:${testerId}:${stoppedAt.getTime()}`, body: `Opted out (${how})`, at: stoppedAt });
}

/** #109: their first text after a stop (one per stop). They stay stopped until they say yes to restarting. */
export async function alertTextedAfterStop(db: Db, testerId: string, stoppedAt: Date, at: Date): Promise<void> {
  await raiseAlert(db, {
    testerId,
    topic: "unstop",
    key: `unstop:${testerId}:${stoppedAt.getTime()}`,
    body: "Texted again after stopping: still stopped until they say yes to restarting",
    at,
  });
}

/** #109: they said yes to restarting after a stop (one per stop). */
export async function alertRestart(db: Db, testerId: string, stoppedAt: Date, at: Date): Promise<void> {
  await raiseAlert(db, { testerId, topic: "restart", key: `restart:${testerId}:${stoppedAt.getTime()}`, body: "Restarted after stopping: ZOH's texts start again", at });
}

/** #282: someone new texted and waits for an onboarding call (once per fresh start: a dev reset raises it again). */
export async function alertWaitingForCall(db: Db, testerId: string, contextStartedAt: Date, at: Date): Promise<void> {
  await raiseAlert(db, { testerId, topic: "call_waiting", key: `call_waiting:${testerId}:${contextStartedAt.getTime()}`, body: "New: texted ZOH and waits for an onboarding call", at });
}

/** Word for word; the same feedback twice (a retried reply) is one alert. */
export async function alertFeedback(db: Db, testerId: string, feedback: string, at: Date): Promise<void> {
  const digest = createHash("sha1").update(feedback.trim().toLowerCase()).digest("hex").slice(0, 16);
  await raiseAlert(db, { testerId, topic: "feedback", key: `feedback:${testerId}:${digest}`, body: feedback.trim(), at });
}

/**
 * Something failed for this tester (the system-down reply, a text that never sent): at most one alert
 * per tester per clock hour (UTC). Never throws: the database may be what's failing.
 */
export async function alertFailure(db: Db, testerId: string, what: string, at: Date): Promise<boolean> {
  try {
    return await raiseAlert(db, { testerId, topic: "failure", key: `failure:${testerId}:${at.toISOString().slice(0, 13)}`, body: what, at });
  } catch {
    return false;
  }
}

/**
 * #506: our copy of a file couldn't be stored, so nothing can open it again once Sendblue's link expires. One
 * alert per tester and day, under its own key: `alertFailure`'s hourly one would then hide a reply that didn't send.
 * Best effort: the reply goes on without it.
 */
export async function alertNoCopy(db: Db, testerId: string, error: string, at: Date): Promise<void> {
  try {
    // utc-ok: server-side alert dedup key
    await raiseAlert(db, { testerId, topic: "failure", key: `no_copy:${testerId}:${at.toISOString().slice(0, 10)}`, body: `A file they sent couldn't be saved to our storage, so it can't be opened again once Sendblue's link expires (30 days). Check the storage (${error.slice(0, 120)})`, at });
  } catch {
    // The file's record and the log say it too.
  }
}

/**
 * #344: pieces of ZOH's context that couldn't be loaded, so a text was written without them. One alert per tester,
 * piece and day, however many texts it touches (`alertFailure`'s hourly key would swallow a second piece).
 */
export async function alertGaps(db: Db, testerId: string, missing: Map<string, string>, what: string, at: Date): Promise<void> {
  for (const [piece, error] of missing) {
    try {
      // utc-ok: server-side alert dedup key
      await raiseAlert(db, { testerId, topic: "failure", key: `gap:${testerId}:${piece}:${at.toISOString().slice(0, 10)}`, body: `Couldn't load ${piece}; ${what} (${error.slice(0, 120)})`, at });
    } catch {
      // The alert is best effort: the text it's about still goes out.
    }
  }
}
