/**
 * Onboarding call simulation. Instead of uploading a real recording, we:
 * 1. Write a transcript directly into the onboarding_calls row
 * 2. Run writeNotes on it (the real Claude call)
 * 3. Apply suggestions to the box
 * 4. Confirm via the console route
 * 5. Wait for ZOH's after-call text
 */

import { eq, asc } from "drizzle-orm";
import type { EvalApp } from "../harness.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../../src/console/auth.js";
import * as schema from "../../src/db/schema.js";
import type { CallBox } from "../../src/db/schema.js";

const CONSOLE_SECRET = "eval-console-secret";
const FOUNDER_NAME = "Yanni";

/**
 * Run the full onboarding call simulation:
 * 1. Create the tester in "call" phase (if not already created)
 * 2. Insert transcript + mark ready
 * 3. Run writeNotes to get notes + suggestions
 * 4. Save the box with the persona's details
 * 5. Confirm (which fires runAfterCall in the background)
 * 6. Wait for ZOH's after-call text
 */
export async function simulateCall(
  app: EvalApp,
  transcript: string,
  box: CallBox & { goalSlug: string },
): Promise<{ notes: string; textsAfter: string[] }> {
  const { db, phone, clock } = app;
  const now = clock.now();

  // Find the tester
  const [tester] = await db
    .select()
    .from(schema.testers)
    .where(eq(schema.testers.phone, phone));
  if (!tester) throw new Error("simulateCall: tester not found (create one in 'call' phase first)");

  // 1. Insert the transcript directly into onboarding_calls (skip audio upload + transcription)
  await db
    .insert(schema.onboardingCalls)
    .values({
      testerId: tester.id,
      transcript,
      recordingStatus: "ready",
      recordingKey: "sim/call.m4a",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.onboardingCalls.testerId,
      set: {
        transcript,
        recordingStatus: "ready",
        recordingKey: "sim/call.m4a",
        updatedAt: now,
      },
    });

  // 2. Run writeNotes on the transcript (the real Claude call)
  const { writeNotes } = await import("../../src/onboarding/call.js");
  const goalRows = await db.select().from(schema.goals).orderBy(asc(schema.goals.sortOrder));
  const { notes, suggested } = await writeNotes(
    // Use the app's replier model — we need a ClaudeModel, which the app builds from config.
    // The simplest path: build a model from the same API key the app uses.
    await getModel(app),
    transcript,
    goalRows,
    tester.name ?? undefined,
  );

  // 3. Update the call with notes and suggestions
  await db
    .update(schema.onboardingCalls)
    .set({ notes, suggested, updatedAt: clock.now() })
    .where(eq(schema.onboardingCalls.testerId, tester.id));

  // 4. Save the box via the console route (POST /console/testers/:id/onboarding/box with confirm)
  const session = newSession(clock.now(), FOUNDER_NAME);
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(session, CONSOLE_SECRET))}`;

  // Build the form body — the route reads flat form fields
  const formFields: Record<string, string> = {
    goalSlug: box.goalSlug,
    step: box.step ?? "",
    confirm: "1",
  };
  if (box.minutes) formFields.minutes = String(box.minutes);
  if (box.timeZone) formFields.timeZone = box.timeZone;
  if (box.proof) formFields.proof = box.proof;
  if (box.notes) formFields.notes = box.notes;

  const before = app.sendblue.sent.length;

  const res = await app.built.app.inject({
    method: "POST",
    url: `/console/testers/${tester.id}/onboarding/box`,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie,
    },
    payload: new URLSearchParams(formFields).toString(),
  });

  if (res.statusCode !== 303 && res.statusCode !== 200) {
    throw new Error(`Console confirm answered ${res.statusCode}: ${res.body.slice(0, 300)}`);
  }

  // 5. Wait for the background after-call text to go out
  await app.built.queue.idle();

  // Give the clock a small advance so replies sort after
  clock.advance(5_000);

  const textsAfter = app.sendblue.sent.slice(before).map((s) => s.content);

  return { notes, textsAfter };
}

/** Build a ClaudeModel from the app's environment for writeNotes. */
async function getModel(app: EvalApp) {
  const { createClaudeModel } = await import("../../src/claude/replier.js");
  const { evalApiKey } = await import("../cli.js");
  const apiKey = evalApiKey(process.env);
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is needed for the sim");
  return createClaudeModel({ apiKey, model: process.env.CLAUDE_MODEL ?? "claude-sonnet-4-20250514", maxTokens: 12_000, effort: "medium" as const, timeoutMs: 180_000 });
}
