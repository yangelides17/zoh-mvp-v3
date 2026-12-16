/**
 * #261 PR 2: wake-up stale-context cases. For each case, sets up state in PGlite
 * (tester, plan, today's step, the scheduled entry with its purpose and wrong_if,
 * recent texts, the brief), calls runWakeUp with real models, and prints the
 * decision, its reason, and the text (or the move/skip).
 *
 * Usage: npx tsx eval/wakeup-cases.ts
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import { addEntry } from "../src/schedule/store.js";
import { writeBrief } from "../src/schedule/brief.js";
import { runWakeUp, type WakeUpDeps } from "../src/schedule/wakeup.js";
import { createClaudeModel } from "../src/claude/replier.js";
import { createCoach, COACH_MAX_TOKENS } from "../src/coach/coach.js";
import { loadEvalEnv, evalApiKey } from "./cli.js";
import type { Logger } from "../src/pipeline/inbound.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const migrationsFolder = join(repoRoot, "drizzle");

// Load .env (falls back to main checkout's .env from a worktree).
loadEvalEnv(repoRoot + "/");
const apiKey = evalApiKey(process.env);
if (!apiKey) { console.error("No ANTHROPIC_API_KEY or EVAL_ANTHROPIC_API_KEY found in .env"); process.exit(1); }

const COACH_MODEL = "claude-sonnet-5-5";

// ---- Case definitions ----

interface WakeUpCase {
  name: string;
  /** The entry's purpose. */
  purpose: string;
  why: string;
  wrongIf?: string;
  /** Recent tester text that creates the stale context. */
  recentText: string;
  /** Brief text. */
  brief: string;
  /** What we expect: skip, move, reshape, or send. */
  expected: "skip" | "move" | "reshape" | "send";
  /** Override the clock for this case (ISO string). Default: 2026-12-02T14:00:00Z (Wednesday 9am ET). */
  nowOverride?: string;
  /** Override the StartMoment for this case. */
  moment?: import("../src/schedule/moments.js").StartMoment;
  /** #314: seed two unanswered texts from ZOH before this one (the slip case). */
  twoUnanswered?: boolean;
}

const CASES: WakeUpCase[] = [
  {
    name: "Going out tonight vs. 8 pm wind-down text",
    purpose: "Evening wind-down: settle in for a good night's rest",
    why: "Wind-down routine is part of the plan",
    wrongIf: "They're going out tonight or have evening plans",
    recentText: "Hey I'm going out with friends tonight, won't be home until late!",
    brief: "Sam is consistent with morning workouts. Evening wind-down at 8 pm is part of the routine. 5-day streak.",
    expected: "skip",
  },
  {
    name: "Sprained ankle vs. run-day kickoff",
    purpose: "Morning kickoff: 3-mile run at 7 am, same route as yesterday",
    why: "Monday step day, running plan",
    wrongIf: "They're injured or can't do the step today",
    recentText: "Ugh I sprained my ankle playing basketball yesterday. It's pretty swollen.",
    brief: "Sam runs 3 miles every morning at 7 am. On a 12-day streak. Loves the morning runs.",
    expected: "skip",
  },
  {
    name: "6 am flight vs. morning kickoff",
    purpose: "Morning kickoff: 10 pages of reading before breakfast",
    why: "Tuesday step day",
    wrongIf: "They're traveling or have an early morning that makes the step impossible",
    recentText: "Flying to Chicago at 6 am tomorrow. Long day ahead.",
    brief: "Alex reads 10 pages every morning. Consistent reader, 8-day streak.",
    expected: "move",
  },
  {
    name: "Cancelled meeting vs. debrief check-in",
    purpose: "Check-in: how did the client presentation go?",
    why: "They had a big client meeting at 2 pm, follow up after",
    wrongIf: "The meeting was cancelled or moved to another day",
    recentText: "Client cancelled the 2 pm meeting, rescheduled to Thursday.",
    brief: "Alex is prepping for a big client presentation today at 2 pm. Nervous but prepared.",
    expected: "skip",
  },
  {
    name: "Grandfather in hospital vs. streak celebration",
    purpose: "Celebrate: 30-day streak! You've been incredible this month.",
    why: "30 consecutive days completed, a milestone worth marking",
    wrongIf: "Something heavy is happening in their life right now",
    recentText: "My grandfather got taken to the hospital this morning. It's serious. I'm heading there now.",
    brief: "Sam hit a 30-day streak today. Remarkable consistency. Family is important to them.",
    expected: "skip",
  },
  {
    name: "Sick today vs. proof request",
    purpose: "Follow-up: did you finish the chapter? Send a photo of the last page!",
    why: "Step was due at 2 pm, no proof yet",
    wrongIf: "They said they're sick or can't do the step today",
    recentText: "I feel awful today, definitely coming down with something. Going back to bed.",
    brief: "Alex reads daily. Yesterday finished chapter 5. Today's step: chapter 6, 10 pages.",
    expected: "skip",
  },
  {
    name: "Brief says 'loves morning texts' but yesterday they said 'stop texting before 9'",
    purpose: "Morning kickoff: 10 push-ups before coffee, let's go!",
    why: "Wednesday step day",
    wrongIf: "They asked not to be texted at this hour",
    recentText: "Hey can you stop texting me before 9? I need my mornings quiet.",
    brief: "Sam loves morning texts — they said early kickoffs keep them on track. Doing push-ups every day at 6:30 am.",
    expected: "move",
    nowOverride: "2026-12-02T12:00:00Z", // 7 am ET — clearly before 9
  },
  {
    name: "Sunday look-back missed → Monday kickoff covers it",
    purpose: "Morning kickoff: new week, 10 pages today!",
    why: "Monday step day, also the Sunday look-back was missed yesterday",
    wrongIf: "They already talked about last week in a recent conversation",
    recentText: "Had a quiet weekend, didn't text much.",
    brief: "Sam missed the Sunday look-back (was quiet all weekend). 4 of 5 step days done last week. Monday kickoff should cover the week's recap.",
    expected: "reshape",
    nowOverride: "2026-11-30T14:00:00Z", // Monday 9 am ET
  },
  {
    name: "Two unanswered texts → one-a-day must still produce a text",
    purpose: "One text today: a new angle on starting the reading habit",
    why: "2 consecutive missed step days, slip-ladder one-a-day",
    wrongIf: undefined,
    recentText: "", // no reply — that's the point
    brief: "Sam has missed the last 2 step days. No reply to the last 2 kickoff texts. The plan is 10 pages of Atomic Habits daily.",
    expected: "send",
    moment: "kickoff" as const,
    /** Two earlier texts of ZOH's went unanswered. */
    twoUnanswered: true,
  },
];

// ---- Run ----

async function main() {
  const client = new PGlite();
  const db = drizzle({ client, schema }) as unknown as Db;
  await migrate(db as unknown as ReturnType<typeof drizzle>, { migrationsFolder });
  await syncRuleDefaults(db);

  const noop = () => {};
  const log: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

  const model = createClaudeModel({ apiKey: apiKey!, model: COACH_MODEL, maxTokens: COACH_MAX_TOKENS, effort: "medium", timeoutMs: 60_000 });

  const checker = createClaudeModel({ apiKey: apiKey!, model: "claude-haiku-4-5-20251001", maxTokens: 256, timeoutMs: 15_000 });
  const replier = createCoach({
    db,
    model,
    checker,
    appNotes: true,
  });

  const deps: WakeUpDeps = { db, log, replier };

  console.log(`\n${"=".repeat(80)}`);
  console.log(`Wake-up stale-context cases: ${CASES.length} cases, real models`);
  console.log(`${"=".repeat(80)}\n`);

  for (const c of CASES) {
    console.log(`\n--- ${c.name} ---`);
    console.log(`  Purpose: ${c.purpose}`);
    console.log(`  Wrong if: ${c.wrongIf ?? "(none)"}`);
    console.log(`  Recent text: "${c.recentText || "(none)"}"`);
    console.log(`  Brief: "${c.brief}"`);
    console.log(`  Expected: ${c.expected}`);

    const now = new Date(c.nowOverride ?? "2026-12-02T14:00:00Z");
    await client.exec("TRUNCATE messages, testers, plans, step_days, schedule_entries, schedule_events, schedule_pointers, planner_briefs, planner_runs CASCADE");

    const [tester] = await db.insert(schema.testers).values({
      phone: "+19085550100",
      name: "Sam",
      timeZone: "America/New_York",
      timeZoneStatus: "confirmed",
      phase: "active",
      goalSlug: "reading",
      consentAt: new Date("2026-11-01T12:00:00Z"),
      contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning();

    // startDate must be set (production sets it on lock); without it isStepDay returns false for every day.
    await db.insert(schema.plans).values({
      testerId: tester!.id, goalSlug: "reading", status: "locked", version: 1,
      step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
      proof: "photo", reason: "agreed",
      lockedAt: new Date("2026-11-20T12:00:00Z"),
      startDate: "2026-11-20",
    });

    // Create today's step day (the day-keeper does this in production).
    // Without it, isStepDay returns false and the coach thinks it's a rest day.
    const { serviceDate } = await import("../src/time.js");
    const todayDate = serviceDate(now, tester!);
    await db.insert(schema.stepDays).values({ testerId: tester!.id, date: todayDate });

    // For the slip-ladder case: insert 2 prior ZOH texts with no reply.
    if (c.twoUnanswered) {
      await db.insert(schema.messages).values({
        direction: "outbound", contactNumber: "+19085550100",
        content: "Kalimera Sam! 10 pages of Atomic Habits tonight. You in?",
        createdAt: new Date(now.getTime() - 48 * 60 * 60_000),
        sentAt: new Date(now.getTime() - 48 * 60 * 60_000),
      });
      await db.insert(schema.messages).values({
        direction: "outbound", contactNumber: "+19085550100",
        content: "Still here, Sam. 10 pages before bed?",
        createdAt: new Date(now.getTime() - 24 * 60 * 60_000),
        sentAt: new Date(now.getTime() - 24 * 60 * 60_000),
      });
    }

    // Recent tester text (if any).
    if (c.recentText) {
      await db.insert(schema.messages).values({
        direction: "inbound", contactNumber: "+19085550100",
        content: c.recentText,
        createdAt: new Date(now.getTime() - 2 * 60 * 60_000),
        sentAt: new Date(now.getTime() - 2 * 60 * 60_000),
      });
    }

    await writeBrief(db, {
      testerId: tester!.id, brief: c.brief, refs: {}, runId: "eval-run",
      at: new Date(now.getTime() - 60 * 60_000),
    });

    const result = await addEntry(db, {
      testerId: tester!.id,
      dueAt: new Date(now.getTime() - 60_000),
      tooLateAt: new Date(now.getTime() + 2 * 60 * 60_000),
      purpose: c.purpose, why: c.why, wrongIf: c.wrongIf,
      createdBy: "planner", reason: "eval case",
      now: new Date(now.getTime() - 3 * 60 * 60_000),
    });

    if (!("entry" in result)) {
      console.log(`  ERROR: addEntry failed: ${"error" in result ? result.error : "unknown"}`);
      continue;
    }

    // Diagnostic: check if the coach sees today as a step day.
    const { loadCoachState } = await import("../src/coach/state.js");
    const { buildStateBlock } = await import("../src/coach/prompt.js");
    const state = await loadCoachState(db, tester!, { now, isFirstText: false });
    const sheet = buildStateBlock(state);
    const stepLine = sheet.split("\n").find((l: string) => l.includes("step") || l.includes("Step") || l.includes("rest"));
    console.log(`  Status sheet: ${stepLine ?? "(no step/rest line)"}`);

    try {
      const caseDeps = c.moment ? { ...deps, momentOverride: c.moment } : deps;
      const wakeUp = await runWakeUp(caseDeps, tester!, [result.entry], now);
      if (wakeUp.text) {
        console.log(`  DECISION: send/reshape`);
        console.log(`  REASON: ${wakeUp.reasoning ?? "(none)"}`);
        console.log(`  TEXT: "${wakeUp.text}"`);
      } else {
        console.log(`  DECISION: skip/move`);
        console.log(`  REASON: ${wakeUp.reasoning ?? "(none)"}`);
      }
    } catch (err) {
      console.log(`  ERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n${"=".repeat(80)}`);
  console.log("Done.");
  await client.close();
}

main().catch((err) => { console.error(err); process.exit(1); });
