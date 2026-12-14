/**
 * #261 PR 2, follow-up #13: the first-step text from an onboarding call.
 * Confirm creates the entry already claimed, checks owns(), and immediately writes through
 * the coach's replier (call_first_step moment, onboardingCall rules) — skipping the hold,
 * quiet hours, the unanswered cap and reply-in-progress. Alerts on any failure.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { scheduleEntries, scheduleEvents, type Tester } from "../db/schema.js";
import { owns, type Routing } from "../testers/env.js";
import { onTesterClock } from "../testers/clock.js";
import { insertOutbound } from "../db/messages.js";
import { alertFailure } from "../console/alerts.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { safeError } from "../errors.js";
import type { SendblueClient } from "../sendblue/client.js";
import { THINKING_TOTAL_CHARS, type Replier, type ToolCallRecord } from "../claude/replier.js";
import { turnId } from "../pipeline/inbound.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";

const MAX_ATTEMPTS = 3;
const FIRST_STEP_TOO_LATE_MS = 2 * 60 * 60_000;
const ALERT_TEXT = "The first-step text didn't go out: text them the first step yourself";

export interface FirstStepDeps {
  db: Db;
  log: Logger;
  sendblue?: SendblueClient;
  /** The coach replier — writes through the full voice + status sheet path. */
  replier?: Replier;
  routing?: Routing;
  lineNumber?: string;
}

/**
 * Run the first-step text immediately after a founder confirms the onboarding call.
 * Creates a claimed entry (the tick never touches it), checks owns(), writes through
 * the coach's replier, and sends. Alerts on any failure.
 */
export async function runFirstStep(
  deps: FirstStepDeps,
  tester: Tester,
  now: Date,
): Promise<void> {
  const { db, log } = deps;

  // 1. Check owns() — wrong-app number can't send — and that they haven't said stop.
  const blocked = deps.routing && !owns(deps.routing, tester.phone, tester.route) ? "wrong app"
    : tester.stoppedAt ? "stopped" : undefined;
  if (blocked) {
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(now.getTime() + 1000),
      tooLateAt: new Date(now.getTime() + FIRST_STEP_TOO_LATE_MS),
      purpose: "First step from onboarding call",
      why: "Founder confirmed the call",
      createdBy: "founder",
      status: "failed",
      outcome: blocked,
      createdAt: now,
      updatedAt: now,
    }).returning();
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "failed", by: "firstStep",
      note: blocked === "wrong app" ? "wrong app: this app doesn't own the number" : "stopped: they asked ZOH to stop",
    });
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    log.warn({ contact: maskNumber(tester.phone), reason: blocked }, "firstStep: not sent");
    return;
  }

  // 2. Create the entry as 'claimed' — bypasses the store's quiet-hours check,
  //    the hold, the unanswered cap and reply-in-progress. The tick never touches it.
  const [entry] = await db.insert(scheduleEntries).values({
    testerId: tester.id,
    dueAt: new Date(now.getTime() + 1000),
    tooLateAt: new Date(now.getTime() + FIRST_STEP_TOO_LATE_MS),
    purpose: "First step from onboarding call",
    why: "Founder confirmed the call",
    createdBy: "founder",
    status: "claimed",
    createdAt: now,
    updatedAt: now,
  }).returning();

  if (!deps.replier?.startText || !deps.sendblue) {
    await markFailed(db, entry!.id, "no replier or sendblue configured", now);
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    return;
  }

  // 3. Write through the coach's replier (call_first_step moment).
  // #301: collect timings from the coach call for the turn panel.
  const tid = turnId();
  const timings: Record<string, string | number> = {
    turn_id: tid,
    trigger: JSON.stringify({ kind: "first_step" }),
  };
  const collectCall = (c: import("../claude/replier.js").CallRecord) => {
    timings.claude_effort = timings.claude_effort ? `${timings.claude_effort},${c.effort}` : c.effort;
    timings.claude_stop = timings.claude_stop ? `${timings.claude_stop},${c.stopReason}` : String(c.stopReason);
    if (c.thinking) {
      const prev = String(timings.thinking ?? "");
      const sep = prev ? "---\n" : "";
      timings.thinking = (prev + sep + c.thinking).slice(0, THINKING_TOTAL_CHARS);
    }
  };
  const collectToolCall = (tc: ToolCallRecord) => {
    const arr: ToolCallRecord[] = timings.tool_calls ? JSON.parse(String(timings.tool_calls)) as ToolCallRecord[] : [];
    arr.push(tc);
    timings.tool_calls = JSON.stringify(arr);
  };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "woke", by: "firstStep", note: `attempt ${attempt}`,
    });

    try {
      const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
      const turns = toTurns(history, new Map());
      const result = await deps.replier.startText({
        tester,
        turns,
        now,
        moment: "after_call", // #445: was call_first_step; file is deleted in the same commit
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
        log.warn({ contact: maskNumber(tester.phone), attempt }, "firstStep: empty answer");
        if (attempt >= MAX_ATTEMPTS) {
          await markFailed(db, entry!.id, "empty answer after 3 attempts", now);
          await alertFailure(db, tester.id, ALERT_TEXT, now);
          return;
        }
        continue;
      }

      // 4. Send via sendblue. Once it has taken the text, it's sent: a recording error after that is
      //    logged, never another attempt (that would text them the first step twice).
      const sent = await deps.sendblue.sendMessage({ number: tester.phone, content: text });
      try {
        await db.update(scheduleEntries)
          .set({ status: "sent", outcome: "sent as first step", updatedAt: now })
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
          entryId: entry!.id, at: now, kind: "sent", by: "firstStep", note: "first step sent",
        });
      } catch (err) {
        log.error({ contact: maskNumber(tester.phone), err: safeError(err) }, "firstStep: sent, but recording it failed");
      }
      log.info({ contact: maskNumber(tester.phone) }, "firstStep: sent");
      return;
    } catch (err) {
      log.warn({ contact: maskNumber(tester.phone), attempt, err: safeError(err) }, "firstStep: attempt failed");
      if (attempt >= MAX_ATTEMPTS) {
        await markFailed(db, entry!.id, `${MAX_ATTEMPTS} attempts failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, now);
        await alertFailure(db, tester.id, ALERT_TEXT, now);
        return;
      }
    }
  }
}

// ---- Helpers ----

async function markFailed(db: Db, entryId: string, reason: string, now: Date): Promise<void> {
  await db.update(scheduleEntries)
    .set({ status: "failed", outcome: reason, updatedAt: now })
    .where(eq(scheduleEntries.id, entryId));
  await db.insert(scheduleEvents).values({
    entryId, at: now, kind: "failed", by: "firstStep", note: reason,
  });
}
