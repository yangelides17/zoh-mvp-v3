/**
 * #445: the after-call text, replacing first-step.ts.
 *
 * After a founder confirms the onboarding call, ZOH texts a summary of what was agreed
 * (goal, commitment in their words, rhythm, first milestone) and asks for their yes.
 * The tester stays in onboarding; `make_commitment` from the person's reply moves them
 * to active and queues the first planning-pass review run.
 *
 * Uses the same direct-send pattern as the old first-step: creates a claimed schedule entry,
 * fires the coach replier (after_call moment), and sends. Bypasses quiet hours, the hold,
 * the unanswered cap and reply-in-progress.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { scheduleEntries, scheduleEvents, type Tester } from "../db/schema.js";
import { owns, type Routing } from "../testers/env.js";
import { onTesterClock } from "../testers/clock.js";
import { insertFailedOutbound, insertOutbound } from "../db/messages.js";
import { sendOutcome } from "../sendblue/client.js";
import { alertFailure, MAY_HAVE_GONE } from "../console/alerts.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";
import type { SendblueClient } from "../sendblue/client.js";
import { THINKING_TOTAL_CHARS, type Replier, type ToolCallRecord } from "../claude/replier.js";
import { turnId } from "../pipeline/inbound.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";

const MAX_ATTEMPTS = 3;
const TOO_LATE_MS = 2 * 60 * 60_000;
const ALERT_TEXT = "The after-call text didn't go out: text them the summary yourself";

export interface AfterCallDeps {
  db: Db;
  log: Logger;
  sendblue?: SendblueClient;
  replier?: Replier;
  routing?: Routing;
  lineNumber?: string;
}

/**
 * Send the after-call text: a summary of what was agreed and a request for their yes.
 * Called in the background after a founder confirms the onboarding call.
 */
export async function runAfterCall(
  deps: AfterCallDeps,
  tester: Tester,
  now: Date,
): Promise<void> {
  const { db, log } = deps;

  // 1. Check owns() and stopped.
  const blocked = deps.routing && !owns(deps.routing, tester.phone, tester.route) ? "wrong app"
    : tester.stoppedAt ? "stopped" : undefined;
  if (blocked) {
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(now.getTime() + 1000),
      tooLateAt: new Date(now.getTime() + TOO_LATE_MS),
      purpose: "After-call summary",
      why: "Founder confirmed the call",
      createdBy: "founder",
      status: "failed",
      outcome: blocked,
      createdAt: now, updatedAt: now,
    }).returning();
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "failed", by: "afterCall",
      note: blocked === "wrong app" ? "wrong app" : "stopped",
    });
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    log.warn({ contact: maskNumber(tester.phone), reason: blocked }, "afterCall: not sent");
    return;
  }

  // 2. Create a claimed entry (bypasses quiet hours, hold, unanswered cap).
  const [entry] = await db.insert(scheduleEntries).values({
    testerId: tester.id,
    dueAt: new Date(now.getTime() + 1000),
    tooLateAt: new Date(now.getTime() + TOO_LATE_MS),
    purpose: "After-call summary",
    why: "Founder confirmed the call",
    createdBy: "founder",
    status: "claimed",
    createdAt: now, updatedAt: now,
  }).returning();

  if (!deps.replier?.startText || !deps.sendblue) {
    await markFailed(db, entry!.id, "no replier or sendblue configured", now);
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    return;
  }

  // 3. Fire the coach replier with the after_call moment.
  const tid = turnId();
  const timings: Record<string, string | number> = {
    turn_id: tid,
    trigger: JSON.stringify({ kind: "after_call" }),
  };
  const collectCall = (c: import("../claude/replier.js").CallRecord) => {
    timings.claude_effort = timings.claude_effort ? `${timings.claude_effort},${c.effort}` : c.effort;
    timings.claude_stop = timings.claude_stop ? `${timings.claude_stop},${c.stopReason}` : String(c.stopReason);
    if (c.thinking) {
      const prev = String(timings.thinking ?? "");
      timings.thinking = (prev + (prev ? "---\n" : "") + c.thinking).slice(0, THINKING_TOTAL_CHARS);
    }
  };
  const collectToolCall = (tc: ToolCallRecord) => {
    const arr: ToolCallRecord[] = timings.tool_calls ? JSON.parse(String(timings.tool_calls)) as ToolCallRecord[] : [];
    arr.push(tc);
    timings.tool_calls = JSON.stringify(arr);
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "woke", by: "afterCall", note: `attempt ${attempt}`,
    });

    try {
      const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
      const turns = toTurns(history, new Map());
      const result = await deps.replier.startText({
        tester, turns, now,
        moment: "after_call",
        onCall: collectCall,
        onToolCall: collectToolCall,
        onStateSheet: (sheet, changed) => {
          timings.state_sheet = sheet;
          if (changed) timings.state_sheet_changed = 1;
        },
        onUsage: (u) => {
          timings.claude_input_tokens = Number(timings.claude_input_tokens ?? 0) + u.input;
          timings.claude_cache_read_tokens = Number(timings.claude_cache_read_tokens ?? 0) + u.cacheRead;
          timings.claude_cache_write_tokens = Number(timings.claude_cache_write_tokens ?? 0) + u.cacheWrite;
          timings.claude_output_tokens = Number(timings.claude_output_tokens ?? 0) + u.output;
        },
        onSections: (s) => { timings.coach_sections = s.join(","); },
      });

      const text = result === null || (typeof result === "object" && "held" in result)
        ? undefined
        : typeof result === "string" ? result : undefined;

      if (!text) {
        log.warn({ contact: maskNumber(tester.phone), attempt }, "afterCall: empty answer");
        if (attempt >= MAX_ATTEMPTS) {
          await markFailed(db, entry!.id, "empty answer after 3 attempts", now);
          await alertFailure(db, tester.id, ALERT_TEXT, now);
          return;
        }
        continue;
      }

      // 4. Send via sendblue.
      let sent: Awaited<ReturnType<typeof deps.sendblue.sendMessage>>;
      try {
        sent = await deps.sendblue.sendMessage({ number: tester.phone, content: text });
      } catch (err) {
        // #494: a send that failed isn't written again by another attempt (it may have gone: they'd get it twice).
        // Kept in the conversation as failed or unknown; the entry ends failed and the founders are told.
        const unknown = sendOutcome(err) === "unknown";
        log.warn({ contact: maskNumber(tester.phone), attempt, outcome: sendOutcome(err), err: safeError(err) }, "afterCall: send failed");
        const reason = `send failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
        // Each on its own, and neither thrown on: an error here must never reach the loop, which would send again.
        const quietly = (what: string, work: Promise<unknown>) => work.catch((e: unknown) => log.error({ contact: maskNumber(tester.phone), err: safeError(e) }, `afterCall: ${what} failed`));
        await quietly("marking the entry failed", markFailed(db, entry!.id, unknown ? `${MAY_HAVE_GONE} (${reason})` : reason, now));
        await quietly("saving the failed text", (async () => {
          const saved = await insertFailedOutbound(db, err, { contactNumber: tester.phone, lineNumber: deps.lineNumber ?? null, content: text, inReplyTo: null, createdAt: onTesterClock(tester, now), timings });
          if (saved) await db.update(scheduleEntries).set({ messageId: saved.id }).where(eq(scheduleEntries.id, entry!.id));
        })());
        await alertFailure(db, tester.id, unknown ? `${MAY_HAVE_GONE} (The after-call text)` : ALERT_TEXT, now);
        return;
      }
      try {
        await db.update(scheduleEntries)
          .set({ status: "sent", outcome: "sent as after-call summary", updatedAt: now })
          .where(eq(scheduleEntries.id, entry!.id));
        const message = await insertOutbound(db, {
          contactNumber: tester.phone,
          lineNumber: deps.lineNumber ?? null,
          content: text,
          sendblueHandle: sent.messageHandle ?? null,
          status: sent.status ?? null,
          inReplyTo: null,
          sentAt: now,
          createdAt: onTesterClock(tester, now),
          raw: sent.raw as object,
          timings,
        });
        await db.update(scheduleEntries).set({ messageId: message.id }).where(eq(scheduleEntries.id, entry!.id));
        await db.insert(scheduleEvents).values({
          entryId: entry!.id, at: now, kind: "sent", by: "afterCall", note: "after-call summary sent",
        });
      } catch (err) {
        log.error({ contact: maskNumber(tester.phone), err: safeError(err) }, "afterCall: sent, but recording it failed");
        await alertFailure(db, tester.id, "The after-call text was sent but couldn't be recorded — check the entry manually", now);
      }
      log.info({ contact: maskNumber(tester.phone) }, "afterCall: sent");
      return;
    } catch (err) {
      log.warn({ contact: maskNumber(tester.phone), attempt, err: safeError(err) }, "afterCall: attempt failed");
      if (attempt >= MAX_ATTEMPTS) {
        await markFailed(db, entry!.id, `${MAX_ATTEMPTS} attempts failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, now);
        await alertFailure(db, tester.id, ALERT_TEXT, now);
        return;
      }
    }
  }
}

async function markFailed(db: Db, entryId: string, reason: string, now: Date): Promise<void> {
  await db.update(scheduleEntries)
    .set({ status: "failed", outcome: reason, updatedAt: now })
    .where(eq(scheduleEntries.id, entryId));
  await db.insert(scheduleEvents).values({
    entryId, at: now, kind: "failed", by: "afterCall", note: reason,
  });
}
