#!/usr/bin/env tsx
/**
 * #261: single planner eval. Seeds a database from Rob's lab fixtures through day 27,
 * runs the v2 memory writer for all days, seeds rule defaults, then runs the planner
 * once at day 28's 3am. Prints the brief, needs, and every entry.
 *
 * Usage: npx tsx eval/schedule-eval.ts
 * Cost: ~$0.30 (one planner run on Sonnet 5.5).
 */

import { eq } from "drizzle-orm";
import { createReplayDb } from "./memory-lab/replay.js";
import { loadScenarioIncremental, parseFixture, resolveDate, resolveTime, type Fixture } from "../src/synthetic/loader.js";
import { createClaudeModel } from "../src/claude/replier.js";
import { writeV2Day } from "../src/memory/v2-keeper.js";
import { updateTester } from "../src/testers/testers.js";
import { runPlanner } from "../src/schedule/planner.js";
import { syncRuleDefaults, copyRulesForTester } from "../src/schedule/seed.js";
import { activeRules, pendingEntries, entriesInRange } from "../src/schedule/store.js";
import { currentBrief } from "../src/schedule/brief.js";
import { needsForDays, type Need } from "../src/schedule/needs.js";
import { loadCurrentPlan } from "../src/coach/state.js";
import { addDays, localClock, serviceDate, weekdayOf } from "../src/time.js";
import { scheduleNeeds, testers } from "../src/db/schema.js";
import { scheduleEntries } from "../src/db/schema.js";
import type { Db } from "../src/db/client.js";
import type { Logger } from "../src/pipeline/inbound.js";
import fs from "node:fs";
import path from "node:path";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "memory-lab/fixtures");
const SCENARIO = "rob";
const THROUGH_DAY = 27;
// Rob's start date in the lab (a Monday)
const START_DATE = new Date("2026-10-05T00:00:00Z");

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("Set ANTHROPIC_API_KEY in .env or the environment");
  process.exit(1);
}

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
  console.log("--- Schedule Eval: Rob day 27 → planner run ---\n");

  // 1. Create database and load fixtures
  console.log("Loading fixtures...");
  const { db, client } = await createReplayDb();
  const fixtures = loadFixtures();
  const inc = await loadScenarioIncremental(db, fixtures, START_DATE);
  let tester = inc.tester;

  // Set to v2
  tester = await updateTester(db, tester.id, { memoryVersion: "v2" });

  // 2. Seed rule defaults and copy to this tester
  await syncRuleDefaults(db);
  await copyRulesForTester(db, tester.id);

  // 3. Insert all fixture data through day 27's 3am and run v2 writer for each day
  console.log(`Running v2 memory writer for ${THROUGH_DAY} days...`);

  const keeperModel = createClaudeModel({ apiKey: apiKey!, model: "claude-sonnet-4-5-20250514", maxTokens: 8000, effort: "medium", timeoutMs: 120_000 });
  const checkerModel = createClaudeModel({ apiKey: apiKey!, model: "claude-haiku-4-5-20251001", maxTokens: 256, timeoutMs: 15_000 });

  for (let day = 1; day <= THROUGH_DAY; day++) {
    const dateStr = resolveDate(START_DATE, day);
    const at3am = resolveTime(START_DATE, day + 1, "03:00", tester.timeZone);
    await inc.insertThrough(at3am);

    // Reload tester
    const [fresh] = await db.select().from(testers).where(eq(testers.id, tester.id)).limit(1);
    if (fresh) tester = fresh;
    try {
      await writeV2Day(db, keeperModel, checkerModel, tester, dateStr, at3am, log);
      await updateTester(db, tester.id, { memoryV2Through: dateStr });
      tester.memoryV2Through = dateStr;
      process.stdout.write(`  Day ${day} (${dateStr}) ✓\n`);
    } catch (err) {
      process.stdout.write(`  Day ${day} (${dateStr}) ✗ ${err instanceof Error ? err.message.slice(0, 60) : err}\n`);
    }
  }

  // 4. Run the planner at day 28's 3am
  const plannerNow = resolveTime(START_DATE, THROUGH_DAY + 1, "03:00", tester.timeZone);
  console.log(`\nRunning planner at ${plannerNow.toISOString()}...`);

  const plannerModel = createClaudeModel({ apiKey: apiKey!, model: "claude-sonnet-4-5-20250514", maxTokens: 16000, effort: "high", timeoutMs: 180_000 });

  const result = await runPlanner({ db, log, model: plannerModel, checker: checkerModel, now: plannerNow }, tester);

  // 5. Print results
  console.log("\n========== RESULTS ==========\n");

  // Brief
  const brief = await currentBrief(db, tester.id);
  if (brief) {
    console.log(`SITUATION BRIEF (as of ${brief.at.toISOString()}):`);
    console.log(brief.brief);
    console.log(`\nRefs: ${JSON.stringify(brief.refs, null, 2)}`);
    console.log(`Cost: $${brief.costUsd ?? result.costUsd.toFixed(4)}`);
  } else {
    console.log("No brief was written.");
  }

  // Needs
  const date = serviceDate(plannerNow, tester);
  const tz = tester.timeZone;
  const testerRules = await activeRules(db, tester.id);
  const plan = tester.phase === "active" ? await loadCurrentPlan(db, tester, date) : undefined;
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) dates.push(addDays(date, i));
  const needs = needsForDays(testerRules, plan, tester, dates);

  // Load schedule_needs to see which are met/declined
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

  console.log(`\n\nSUMMARY: ${result.entriesCreated} entries created, ${result.entriesChanged} changed, ${result.rounds} rounds, $${result.costUsd.toFixed(4)}`);

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
