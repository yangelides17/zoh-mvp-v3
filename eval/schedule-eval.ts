#!/usr/bin/env tsx
/**
 * #261: single planner eval. Seeds a database from Rob's memory fixture
 * (rob-night-28.json) + lab fixture texts and tracker through day 28, seeds
 * rule defaults, then runs the planner once at day 29's 3am.
 * Prints the brief, needs, and every entry.
 *
 * Usage: npm run schedule-eval
 * Cost: ~$0.30 (one planner run).
 * Requires ANTHROPIC_API_KEY in .env or the environment.
 */

import { existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { eq } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./features.js";
import { evalApiKey, missingKeyMessage } from "./cli.js";
import { createReplayDb } from "./memory-lab/replay.js";
import { loadScenarioIncremental, parseFixture, resolveDate, resolveTime, type Fixture } from "../src/synthetic/loader.js";
import { createClaudeModel } from "../src/claude/replier.js";
import { updateTester } from "../src/testers/testers.js";
import { runPlanner } from "../src/schedule/planner.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { activeRules } from "../src/schedule/store.js";
import { currentBrief } from "../src/schedule/brief.js";
import { needsForDays } from "../src/schedule/needs.js";
import { loadCurrentPlan } from "../src/coach/state.js";
import { addDays, localClock, serviceDate, weekdayOf } from "../src/time.js";
import { scheduleNeeds, scheduleEntries, testers } from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { seedMemoryFromFixture } from "./harness-seed.js";

// ---- .env loading (same as eval/run.ts, with worktree fallback) ----

if (existsSync(`${REPO_ROOT}.env`)) {
  process.loadEnvFile(`${REPO_ROOT}.env`);
} else {
  // Worktree: try the main checkout's .env
  try {
    const mainRoot = execSync("git worktree list --porcelain", { encoding: "utf8" })
      .split("\n").find((l) => l.startsWith("worktree ") && !l.includes(".claude/worktrees"))
      ?.slice("worktree ".length);
    const mainEnv = mainRoot ? path.join(mainRoot, ".env") : undefined;
    if (mainEnv && existsSync(mainEnv)) process.loadEnvFile(mainEnv);
  } catch { /* no worktree list available */ }
}

const apiKey = evalApiKey(process.env);
const keyProblem = missingKeyMessage(process.env);
if (keyProblem) {
  console.error(keyProblem);
  process.exit(1);
}

if (process.env.ANTHROPIC_BASE_URL) console.log(`  Base URL override: ${process.env.ANTHROPIC_BASE_URL}`);

// ---- Models (production defaults, not hard-coded) ----

/** The coach's Sonnet model (same as config's CLAUDE_MODEL default). */
const COACH_MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
/** The Haiku model for the sensitive check (same as wiring.ts CHECKER_MODEL). */
const CHECKER_MODEL = "claude-haiku-4-5-20251001";

// ---- Fixtures ----

const FIXTURES_DIR = path.resolve(import.meta.dirname, "memory-lab/fixtures");
const SCENARIO = "rob";
const THROUGH_DAY = 28;
const START_DATE = new Date("2026-10-05T00:00:00Z");

function loadFixtures(): Fixture[] {
  const pattern = new RegExp(`^${SCENARIO}\\.week(\\d+)\\.json$`);
  const files = fs.readdirSync(FIXTURES_DIR).filter((f) => pattern.test(f)).sort((a, b) => {
    const weekA = Number(pattern.exec(a)![1]);
    const weekB = Number(pattern.exec(b)![1]);
    return weekA - weekB;
  });
  return files.map((file) => parseFixture(fs.readFileSync(path.join(FIXTURES_DIR, file), "utf-8"), file));
}

const log: Logger = {
  info: (ctx: unknown, msg?: string) => console.log(msg ?? "", typeof ctx === "object" ? JSON.stringify(ctx) : ctx),
  warn: (ctx: unknown, msg?: string) => console.warn(msg ?? "", typeof ctx === "object" ? JSON.stringify(ctx) : ctx),
  error: (ctx: unknown, msg?: string) => console.error(msg ?? "", typeof ctx === "object" ? JSON.stringify(ctx) : ctx),
  debug: () => {},
} as unknown as Logger;

async function main() {
  console.log("--- Schedule Eval: Rob → planner run ---");
  console.log(`  Planner model: ${COACH_MODEL}`);
  console.log(`  Checker model: ${CHECKER_MODEL}\n`);

  // 1. Create database and load texts + tracker from lab fixtures through day 28
  console.log("Loading fixtures (texts + tracker through day 28)...");
  const { db, client } = await createReplayDb();
  const fixtures = loadFixtures();
  const inc = await loadScenarioIncremental(db, fixtures, START_DATE);
  let tester = inc.tester;

  // Insert all fixture data through day 28's end (day 29's 3am)
  const cutoff = resolveTime(START_DATE, THROUGH_DAY + 1, "03:00", tester.timeZone);
  await inc.insertThrough(cutoff);

  // Reload tester
  const [fresh] = await db.select().from(testers).where(eq(testers.id, tester.id)).limit(1);
  if (fresh) tester = fresh;
  console.log(`  Tester: ${tester.name}, phase ${tester.phase}, goal ${tester.goalSlug}`);

  // 2. Seed memory from the night-28 fixture (no nightly writer needed)
  console.log("Seeding memory from rob-night-28.json...");
  await seedMemoryFromFixture(db, tester, "rob", cutoff);
  tester = await updateTester(db, tester.id, { memoryThrough: resolveDate(START_DATE, THROUGH_DAY) });
  console.log("  Done.");

  // 3. Seed rule defaults and copy to this tester
  await syncRuleDefaults(db);
  await copyRulesForTester(db, tester.id);
  console.log("  Rules seeded.");

  // 4. Run the planner at day 29's 3am
  const plannerNow = resolveTime(START_DATE, THROUGH_DAY + 1, "03:00", tester.timeZone);
  console.log(`\nRunning planner at ${plannerNow.toISOString()} (day ${THROUGH_DAY + 1} 3am)...\n`);

  const plannerModel = createClaudeModel({ apiKey: apiKey!, model: COACH_MODEL, maxTokens: 16000, effort: "high", timeoutMs: 180_000 });
  const checkerModel = createClaudeModel({ apiKey: apiKey!, model: CHECKER_MODEL, maxTokens: 256, timeoutMs: 15_000 });

  const { recordRunStart } = await import("../src/schedule/planner-guard.js");
  const plannerRunId = await recordRunStart(db, tester.id, "console", plannerNow);
  const result = await runPlanner({ db, log, model: plannerModel, checker: checkerModel, now: plannerNow, plannerRunId }, tester);

  // 5. Print results
  console.log("\n========== RESULTS ==========\n");

  // Brief
  const brief = await currentBrief(db, tester.id);
  if (brief) {
    console.log(`SITUATION BRIEF (as of ${brief.at.toISOString()}):`);
    console.log(brief.brief);
    console.log(`\nRefs: ${JSON.stringify(brief.refs, null, 2)}`);
  } else {
    console.log("No brief was written.");
  }

  // Needs
  const date = serviceDate(plannerNow, tester);
  const tz = tester.timeZone;
  const testerRules = await activeRules(db, tester.id);
  const plan = tester.phase === "active" ? await loadCurrentPlan(db, tester, date) : undefined;
  const dates: string[] = [];
  for (let i = 0; i < 3; i++) dates.push(addDays(date, i));
  const needs = needsForDays(testerRules, plan, tester, dates);

  const needRows = await db.select().from(scheduleNeeds).where(eq(scheduleNeeds.testerId, tester.id));
  const needMap = new Map(needRows.map((n) => [`${n.ruleId}:${n.date}`, n]));

  console.log("\n\nNEEDS:");
  for (const n of needs) {
    const key = `${n.ruleId}:${n.date}`;
    const row = needMap.get(key);
    const from = new Date(n.windowFrom);
    const to = new Date(n.windowTo);
    const status = row?.entryId ? `met (${row.entryId.slice(0, 8)})` : row?.declined ? `declined: ${row.declined}` : "UNMET";
    console.log(`  ${n.date} ${weekdayOf(n.date)} "${n.ruleTitle}" (${n.required ? "REQUIRED" : "optional"}) ${localClock(from, tz)}–${localClock(to, tz)}: ${status}`);
  }

  // Entries
  const allEntries = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
  console.log(`\n\nENTRIES (${allEntries.length}):`);
  for (const e of allEntries.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())) {
    const stamp = `${weekdayOf(serviceDate(e.dueAt, tester)).slice(0, 3)} ${serviceDate(e.dueAt, tester)} ${localClock(e.dueAt, tz)}`;
    console.log(`  ${stamp} [${e.status}] ${e.purpose}`);
    console.log(`    why: ${e.why}`);
    if (e.wrongIf) console.log(`    wrong_if: ${e.wrongIf}`);
    console.log(`    id: ${e.id}${e.ruleId ? ` rule: ${e.ruleId.slice(0, 8)}` : ""}`);
  }

  // Rejected moments (#261 follow-up #3)
  if (result.rejected.length > 0) {
    console.log(`\n\nREJECTED MOMENTS (${result.rejected.length}):`);
    for (const r of result.rejected) {
      console.log(`  ${r.moment}: ${r.reason}`);
    }
  } else {
    console.log("\n\nREJECTED MOMENTS: none");
  }

  // #261 follow-up #12: Stamati's quiet hours and Monday's computed need windows
  // (using Rob's tester as a proxy — in production, Stamati's tester would be queried)
  console.log("\n\nQUIET HOURS AND NEED WINDOWS (Rob's tester, as proxy for #12):");
  console.log(`  Quiet hours: ${tester.quietHoursStart}–${tester.quietHoursEnd} (${tester.timeZone})`);
  const monday = dates.find((d) => weekdayOf(d) === "mon") ?? addDays(date, (8 - new Date(date).getDay()) % 7 || 7);
  const mondayNeeds = needs.filter((n) => n.date === monday);
  if (mondayNeeds.length > 0) {
    console.log(`  Monday ${monday} needs:`);
    for (const n of mondayNeeds) {
      const from = new Date(n.windowFrom);
      const to = new Date(n.windowTo);
      console.log(`    "${n.ruleTitle}" (${n.required ? "required" : "optional"}) window ${localClock(from, tz)}–${localClock(to, tz)}${n.windowEmpty ? ` ⚠️ ${n.windowEmpty}` : ""}`);
    }
  } else {
    console.log(`  No Monday needs in the computed range.`);
  }

  console.log(`\n\nSUMMARY: ${result.entriesCreated} entries created, ${result.entriesChanged} changed, ${result.rounds} rounds, $${result.costUsd.toFixed(4)}, brief written: ${result.briefWritten}`);

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
