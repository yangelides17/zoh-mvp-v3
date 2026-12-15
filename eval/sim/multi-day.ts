/**
 * G6 multi-day script: a 7-day simulation covering a night (nightly pass),
 * a weekly step, a forget request, and a miss.
 *
 * Usage: npx tsx eval/sim/multi-day.ts [--budget <n>] [--model <m>]
 *
 * NOT meant to be run yet — the onboarding-day failures (no commitment created)
 * block everything downstream. This script is written now so it's ready when
 * the PR2 fixes (F1, S1, F2) land.
 *
 * The arc:
 *   Day 1: Onboarding call + first gym session (should create commitment + rhythm)
 *   Day 2: Rest day — nightly pass runs at 3am, writes daily summary + person notes
 *   Day 3: Gym day — step designed, proof photo, verdict
 *   Day 4: Miss — planned gym but boss drops a deadline, goes silent, misses
 *   Day 5: Morning after the miss — texts excuse, then goes to gym (extra effort)
 *   Day 6: Rest day — sends unrelated brunch photo, light chat
 *   Day 7: Gym day (morning for first time) + weekly step + forget request
 *
 * Database-state checks after each day, not wording.
 */

import { parseArgs } from "node:util";
import { loadEvalEnv, missingKeyMessage } from "../cli.js";
import { runSimulation, type SimResult } from "./engine.js";
import { snapshotDb, runOnboardingDayChecks, runMultiDayChecks, type DbSnapshot, type CheckResult } from "./checks.js";
import { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } from "./emma.js";
import type { SimOptions } from "./engine.js";

const BUDGET = 15; // 7 days is expensive

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      budget: { type: "string" },
      model: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    console.log("Usage: npx tsx eval/sim/multi-day.ts [--budget <n>] [--model <m>]");
    console.log("  Runs a 7-day simulation covering night, weekly step, forget, miss.");
    process.exit(0);
  }

  const budget = Number(parsed.values.budget ?? BUDGET);

  loadEvalEnv(process.cwd() + "/");
  const missing = missingKeyMessage(process.env);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }

  console.log(`G6 multi-day: 7-day simulation, budget $${budget}`);
  console.log("Arc: onboarding → night → gym → miss → recover → rest → weekly+forget\n");

  // The 7-day arc is built into Emma's persona (EMMA_ARC).
  // The engine runs day by day; the persona model decides actions based on the arc.
  const opts: SimOptions = {
    persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc: EMMA_ARC },
    callTranscript: EMMA_CALL_TRANSCRIPT,
    callBox: EMMA_BOX,
    days: 7,
    budget,
    personaModel: parsed.values.model,
    verbose: true,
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
      console.log(`    [${j.status}] ${j.text.slice(0, 80)}`);
    }
    console.log(`  Goal pages: ${s.goalPages.map((g) => g.title).join(", ") || "NONE"}`);
    console.log(`  Messages: ${s.outboundCount} out, ${s.inboundCount} in`);
    console.log(`  Planner runs: ${s.plannerRuns.length} (${s.plannerRuns.map((p) => p.status).join(", ")})`);
    if (s.backgroundErrors.length > 0) {
      console.log(`  Background errors: ${s.backgroundErrors.join("; ")}`);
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

    // Expected outcomes (what should be true when the fixes land)
    console.log("\nExpected outcomes (checked when fixes land):");
    console.log("  Day 1: commitment + rhythm created, tester active");
    console.log("  Day 2: nightly pass wrote person notes + daily summary");
    console.log("  Day 3: step designed, log from proof photo, kept verdict");
    console.log("  Day 4: step designed, no log, missed judgment (basis: 'no word')");
    console.log("  Day 5: late report changes day 4 verdict, new step + log");
    console.log("  Day 6: no step (rest day), nightly pass ran");
    console.log("  Day 7: weekly step, forget request processed, weekly recap");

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
