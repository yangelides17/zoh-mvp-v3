/**
 * G6 multi-day script: a 7-day simulation covering a night (nightly pass),
 * a weekly step, a forget request, and a miss.
 *
 * Usage: npx tsx eval/sim/multi-day.ts --force [--budget <n>] [--model <m>]
 *
 * Refuses to run without --force. The onboarding-day failures (no commitment
 * created) block everything downstream, and the checks below have known gaps.
 *
 * ## Known gaps — fix before running
 *
 * 1. minStepsToday checks `when` against the day's date, but weekly steps are
 *    dated by their week, not the individual day. It needs `planned_day` from
 *    the rhythm_needs table once that column exists.
 * 2. photoReceived counts inbound media from every day, not just that day.
 *    It needs a date-scoped query on messages.sentAt.
 * 3. The missed verdict (day 5) isn't tied to day 4's step. And stepId on
 *    judgments reads memoryEntryAccountability.stepId, which is the step
 *    field on rhythms/steps — judgments use a separate judgmentStepId column.
 * 4. No check for a weekly step (period = "week"). Day 7 should assert one.
 */

import { parseArgs } from "node:util";
import { loadEvalEnv, missingKeyMessage } from "../cli.js";
import { runSimulation, type SimResult } from "./engine.js";
import { EMMA_MULTI_DAY, type DbSnapshot } from "./checks.js";
import { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } from "./emma.js";
import type { SimOptions } from "./engine.js";

const BUDGET = 15; // 7 days is expensive

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      budget: { type: "string" },
      model: { type: "string" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    console.log("Usage: npx tsx eval/sim/multi-day.ts --force [--budget <n>] [--model <m>]");
    console.log("  Runs a 7-day simulation covering night, weekly step, forget, miss.");
    console.log("  --force is required (see known gaps at the top of this file).");
    process.exit(0);
  }

  if (!parsed.values.force) {
    console.error("Refused: the multi-day checks have known gaps (see the top of eval/sim/multi-day.ts).");
    console.error("Pass --force to run anyway.");
    process.exit(1);
  }

  const budget = Number(parsed.values.budget ?? BUDGET);

  loadEvalEnv(process.cwd() + "/");
  const missing = missingKeyMessage(process.env);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }

  console.log(`G6 multi-day: 7-day simulation, budget $${budget}`);
  console.log("Arc: onboarding → night → gym(+ex mention) → miss → recover → rest → weekly+forget\n");

  const opts: SimOptions = {
    persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc: EMMA_ARC },
    callTranscript: EMMA_CALL_TRANSCRIPT,
    callBox: EMMA_BOX,
    days: 7,
    budget,
    personaModel: parsed.values.model,
    verbose: true,
    dayExpectations: EMMA_MULTI_DAY,
  };

  let result: SimResult | undefined;
  let error: string | undefined;

  try {
    result = await runSimulation(opts);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    console.error(`Simulation threw: ${error}`);
  }

  // ---- Report ----
  console.log(`\n${"=".repeat(60)}`);
  console.log("G6 MULTI-DAY REPORT");
  console.log(`${"=".repeat(60)}\n`);

  if (error) {
    console.log(`ERROR: ${error}\n`);
  }

  if (result) {
    const s = result.finalSnapshot;
    console.log("Final DB state:");
    console.log(`  Tester phase: ${s.testerPhase ?? "MISSING"}`);
    console.log(`  Commitments: ${s.commitments.length} (open: ${s.commitments.filter((c) => c.status === "open").length})`);
    for (const c of s.commitments) {
      console.log(`    [${c.status}] ${c.text.slice(0, 80)} | quotedYes: ${c.quotedYes ? "yes" : "NONE"}`);
    }
    console.log(`  Rhythms: ${s.rhythms.length}`);
    console.log(`  Steps: ${s.steps.length}`);
    for (const st of s.steps) {
      console.log(`    [${st.status}] ${st.text.slice(0, 80)} | period: ${st.period ?? "?"}`);
    }
    console.log(`  Logs: ${s.logs.length}`);
    console.log(`  Judgments: ${s.judgments.length}`);
    for (const j of s.judgments) {
      console.log(`    [${j.status}] verdict=${j.verdict ?? "null"} ${j.text.slice(0, 60)}`);
    }
    console.log(`  Goal pages: ${s.goalPages.map((g) => g.title).join(", ") || "NONE"}`);
    console.log(`  Person notes: ${s.personNotes.length}`);
    console.log(`  Messages: ${s.outboundCount} out, ${s.inboundCount} in`);
    console.log(`  Planner runs: ${s.plannerRuns.length} (${s.plannerRuns.map((p) => p.status).join(", ")})`);
    if (s.backgroundErrors.length > 0) {
      console.log(`  Background errors: ${s.backgroundErrors.join("; ")}`);
    }

    // Tool calls
    if (s.toolCalls.length > 0) {
      console.log(`  Tool calls (${s.toolCalls.length}):`);
      for (const tc of s.toolCalls) {
        const status = tc.error ? `ERROR: ${tc.error.slice(0, 120)}` : `OK: ${(tc.result ?? "").slice(0, 80)}`;
        console.log(`    ${tc.name}(${tc.input.slice(0, 100)}) → ${status}`);
      }
    }

    // Per-day check summaries
    console.log("\nPer-day checks:");
    for (const day of result.daySummaries) {
      const passed = day.checks.filter((c) => c.passed).length;
      const failed = day.checks.filter((c) => !c.passed).length;
      console.log(`  Day ${day.day}: ${passed} passed, ${failed} failed`);
      for (const c of day.checks.filter((c) => !c.passed)) {
        console.log(`    [FAIL] ${c.check}: ${c.detail ?? ""}`);
      }
    }

    console.log(`\nDays completed: ${result.daysCompleted}`);
    console.log(`Total cost: $${result.totalCost.toFixed(4)}`);
    console.log(`Transcript: ${result.transcript}`);
  }

  const allPassed = result
    ? result.daySummaries.every((d) => d.checks.every((c) => c.passed))
    : false;
  console.log(`\nResult: ${allPassed ? "ALL PASSED" : "FAILURES DETECTED"}`);
  process.exit(allPassed ? 0 : 1);
}

main();
