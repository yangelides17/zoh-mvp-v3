/**
 * #261 PR 2, follow-up #13: the first-step text from an onboarding call.
 * Confirm creates the entry already claimed, checks owns(), and immediately runs the
 * wake-up with the onboardingCall rules — skipping the hold, quiet hours, the unanswered
 * cap and reply-in-progress. Alerts "text them the first step yourself" on any failure.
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
import type { ClaudeModel, Replier, HeldNudge } from "../claude/replier.js";
import { coachHistory } from "../memory/context.js";
import { COACH_HISTORY_CAP } from "../coach/coach.js";
import { toTurns } from "../pipeline/inbound.js";
import { buildWakeUpContext, formatWakeUpContext } from "./wakeup-context.js";
import { getCall } from "../onboarding/call.js";

const MAX_ATTEMPTS = 3;
const FIRST_STEP_TOO_LATE_MS = 2 * 60 * 60_000;
const ALERT_TEXT = "The first-step text didn't go out: text them the first step yourself";

export interface FirstStepDeps {
  db: Db;
  log: Logger;
  sendblue?: SendblueClient;
  /** The model that writes the first-step text (used if replier is unavailable). */
  model?: ClaudeModel;
  /** The coach replier — writes through the full voice + status sheet path. */
  replier?: Replier;
  routing?: Routing;
  lineNumber?: string;
  /** The <!-- rules: onboardingCall --> section from the voice page. */
  callRules: string;
}

/**
 * Run the first-step text immediately after a founder confirms the onboarding call.
 * Creates a claimed entry (the tick never touches it), checks owns(), runs the wake-up
 * with the onboardingCall rules, and sends. Alerts on any failure.
 */
export async function runFirstStep(
  deps: FirstStepDeps,
  tester: Tester,
  now: Date,
): Promise<void> {
  const { db, log } = deps;

  // 1. Check owns() — wrong-app number can't send.
  if (deps.routing && !owns(deps.routing, tester.phone, tester.route)) {
    const [entry] = await db.insert(scheduleEntries).values({
      testerId: tester.id,
      dueAt: new Date(now.getTime() + 1000),
      tooLateAt: new Date(now.getTime() + FIRST_STEP_TOO_LATE_MS),
      purpose: "First step from onboarding call",
      why: "Founder confirmed the call",
      createdBy: "founder",
      status: "failed",
      outcome: "wrong app",
      createdAt: now,
      updatedAt: now,
    }).returning();
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "failed", by: "firstStep",
      note: "wrong app: this app doesn't own the number",
    });
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    log.warn({ contact: maskNumber(tester.phone) }, "firstStep: wrong app");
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

  if ((!deps.replier?.nudge && !deps.model) || !deps.sendblue) {
    await markFailed(db, entry!.id, "no replier/model or sendblue configured", now);
    await alertFailure(db, tester.id, ALERT_TEXT, now);
    return;
  }

  // 3. Write the first-step text through the coach's replier.nudge path.
  //    The call_first_step moment loads the onboardingCall rules.
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await db.insert(scheduleEvents).values({
      entryId: entry!.id, at: now, kind: "woke", by: "firstStep", note: `attempt ${attempt}`,
    });

    try {
      let text: string | undefined;

      if (deps.replier?.nudge) {
        // Write through the coach's full voice + status sheet path.
        const history = await coachHistory(db, tester, now, COACH_HISTORY_CAP);
        const turns = toTurns(history, new Map());
        const result = await deps.replier.nudge({
          tester,
          turns,
          now,
          moment: "call_first_step",
        });
        if (result === null || (typeof result === "object" && "held" in result)) {
          text = undefined; // coach declined
        } else {
          text = result as string;
        }
      } else if (deps.model) {
        // Fallback: bare model call (kept for tests without a full replier).
        const systemPrompt = await buildFirstStepPrompt(deps, tester, entry!, now);
        const response = await deps.model.create({
          system: [{ type: "text", text: systemPrompt }],
          messages: [{ role: "user", content: "Write the first-step text for this onboarding call. 2 to 4 short sentences: their name, welcome, their first step as confirmed, tied to something from the call. Respond with ONLY the text to send." }],
          tools: [],
        });
        text = response.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n").trim() || undefined;
      }

      if (!text) {
        log.warn({ contact: maskNumber(tester.phone), attempt }, "firstStep: empty answer");
        if (attempt >= MAX_ATTEMPTS) {
          await markFailed(db, entry!.id, "empty answer after 3 attempts", now);
          await alertFailure(db, tester.id, ALERT_TEXT, now);
          return;
        }
        continue;
      }

      // 4. Send via sendblue.
      const sent = await deps.sendblue.sendMessage({ number: tester.phone, content: text });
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
      });
      await db.update(scheduleEntries)
        .set({ status: "sent", messageId: message.id, outcome: "sent as first step", updatedAt: now })
        .where(eq(scheduleEntries.id, entry!.id));
      await db.insert(scheduleEvents).values({
        entryId: entry!.id, at: now, kind: "sent", by: "firstStep", note: "first step sent",
      });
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

/** Build the system prompt: standard wake-up context + onboarding call rules + call state. */
async function buildFirstStepPrompt(
  deps: FirstStepDeps,
  tester: Tester,
  entry: typeof scheduleEntries.$inferSelect,
  now: Date,
): Promise<string> {
  const ctx = await buildWakeUpContext(deps.db, tester, [entry], now);
  const basePrompt = formatWakeUpContext(ctx, tester, now);

  // Load onboarding call state (notes, founder note).
  const call = await getCall(deps.db, tester.id);
  const callState = [
    "## Onboarding call state",
    "Onboarding call: on (a founder is on a video call with them right now; their plan is confirmed but not locked by text yet)",
    ...(call?.box.notes ? [`Founder's note for you: ${call.box.notes}`] : []),
    `Notes from the call: ${call?.notes ? "in memory, FROM THEIR ONBOARDING CALL" : "not in yet"}`,
  ].join("\n");

  return `${basePrompt}\n\n${callState}\n\n## Voice rules: onboarding call\n${deps.callRules}`;
}
