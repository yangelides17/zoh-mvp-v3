/**
 * G6 multi-day script: runs a persona's full arc through the real ZOH pipeline
 * on a local PGlite database with real Claude models.
 *
 * Usage: npx tsx eval/sim/multi-day.ts --force [--persona <name>] [--budget <n>] [--model <m>]
 *
 * Refuses to run without --force. The onboarding-day failures (no commitment
 * created) block everything downstream.
 *
 * Personas: emma (default), mika, jules, ravi, noor, drew.
 * Run `--persona list` to see all available personas and their summaries.
 *
 * ## Former known gaps (fixed)
 *
 * 1. minStepsToday now checks both `when` and `plannedDay` (from
 *    memoryEntryAccountability, not rhythm_needs) so weekly steps match.
 * 2. photoReceived is scoped to `photoDate` per day, not every day.
 * 3. Judgments now use `judgmentStepId` (not `stepId`, which is for logs),
 *    and `verdictForStepDate` ties the verdict to the right step.
 * 4. `hasWeeklyStep` asserts a step with period = "week" on day 7.
 */

import { parseArgs } from "node:util";
import { loadEvalEnv, missingKeyMessage } from "../cli.js";
import { runSimulation, type SimResult } from "./engine.js";
import { ALL_SCRIPTS, findScript, type PersonaScript } from "./scripts/index.js";
import type { SimOptions } from "./engine.js";

const DEFAULT_BUDGET = 15;

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      budget: { type: "string" },
      model: { type: "string" },
      persona: { type: "string" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    console.log("Usage: npx tsx eval/sim/multi-day.ts --force [--persona <name>] [--budget <n>] [--model <m>]");
    console.log("  Runs a persona's multi-day simulation through the real ZOH pipeline.");
    console.log("  --force is required (onboarding bugs block downstream checks).");
    console.log(`\nPersonas (default: emma):`);
    for (const s of ALL_SCRIPTS) {
      console.log(`  ${s.name.padEnd(8)} ${s.days}d  ${s.summary}`);
    }
    process.exit(0);
  }

  // List mode
  if (parsed.values.persona === "list") {
    console.log("Available personas:\n");
    for (const s of ALL_SCRIPTS) {
      console.log(`  ${s.name.padEnd(8)} ${s.days} days  ${s.summary}`);
    }
    process.exit(0);
  }

  if (!parsed.values.force) {
    console.error("Refused: pass --force to run (onboarding bugs block downstream checks).");
    process.exit(1);
  }

  const personaName = parsed.values.persona ?? "emma";
  const script = findScript(personaName);
  if (!script) {
    console.error(`Unknown persona "${personaName}". Available: ${ALL_SCRIPTS.map((s) => s.name.toLowerCase()).join(", ")}`);
    process.exit(1);
  }

  const budget = Number(parsed.values.budget ?? DEFAULT_BUDGET);

  loadEvalEnv(process.cwd() + "/");
  const missing = missingKeyMessage(process.env);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }

  console.log(`G6 multi-day: ${script.name}, ${script.days}-day simulation, budget $${budget}`);
  console.log(`  ${script.summary}\n`);

  const opts: SimOptions = {
    persona: script.persona,
    callTranscript: script.callTranscript,
    callBox: script.callBox,
    days: script.days,
    budget,
    personaModel: parsed.values.model,
    verbose: true,
    dayExpectations: script.dayExpectations,
    startDate: script.startDate,
    areaCode: script.areaCode,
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
  console.log(`G6 MULTI-DAY REPORT: ${script.name}`);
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

    if (s.toolCalls.length > 0) {
      console.log(`  Tool calls (${s.toolCalls.length}):`);
      for (const tc of s.toolCalls) {
        const status = tc.error ? `ERROR: ${tc.error.slice(0, 120)}` : `OK: ${(tc.result ?? "").slice(0, 80)}`;
        console.log(`    ${tc.name}(${tc.input.slice(0, 100)}) → ${status}`);
      }
    }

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
