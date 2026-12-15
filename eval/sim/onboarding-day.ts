/**
 * G6 onboarding-day runner: runs the onboarding day (day 1) three times
 * and reports the end-of-day database state for each run, including every
 * coach tool call with its input and error.
 *
 * Usage: npx tsx eval/sim/onboarding-day.ts [--runs <n>] [--budget <n>]
 *
 * Expected to fail today because the bugs in #465 aren't fixed yet.
 * This script reports HOW it fails so the fixes can be verified later.
 */

import { parseArgs } from "node:util";
import { loadEvalEnv, missingKeyMessage } from "../cli.js";
import { runSimulation, type SimResult } from "./engine.js";
import { ONBOARDING_DAY, type DbSnapshot, type CheckResult, type ToolCall } from "./checks.js";
import { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } from "./emma.js";
import type { SimOptions } from "./engine.js";

const DEFAULT_RUNS = 3;
const BUDGET_PER_RUN = 5;

interface RunReport {
  run: number;
  snapshot: DbSnapshot;
  checks: CheckResult[];
  conversation: { from: string; text: string }[];
  error?: string;
  cost: number;
}

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      runs: { type: "string" },
      budget: { type: "string" },
      model: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    console.log("Usage: npx tsx eval/sim/onboarding-day.ts [--runs <n>] [--budget <n>] [--model <m>]");
    console.log("  Runs the onboarding day N times and reports end-of-day DB state.");
    process.exit(0);
  }

  const numRuns = Number(parsed.values.runs ?? DEFAULT_RUNS);
  const budgetPerRun = Number(parsed.values.budget ?? BUDGET_PER_RUN);

  loadEvalEnv(process.cwd() + "/");
  const missing = missingKeyMessage(process.env);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }

  console.log(`G6 onboarding-day: ${numRuns} run(s), $${budgetPerRun} budget each\n`);

  const reports: RunReport[] = [];

  for (let i = 1; i <= numRuns; i++) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`RUN ${i} of ${numRuns}`);
    console.log(`${"=".repeat(60)}`);

    const opts: SimOptions = {
      persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc: EMMA_ARC },
      callTranscript: EMMA_CALL_TRANSCRIPT,
      callBox: EMMA_BOX,
      days: 1,
      budget: budgetPerRun,
      personaModel: parsed.values.model,
      verbose: true,
      dayExpectations: [ONBOARDING_DAY],
    };

    let result: SimResult | undefined;
    let error: string | undefined;

    try {
      result = await runSimulation(opts);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      console.error(`  Run ${i} threw: ${error}`);
    }

    const entries = result?.daySummaries[0]?.entries ?? [];
    const conversation = entries
      .filter((e) => e.from === "persona" || e.from === "zoh")
      .map((e) => ({ from: e.from, text: e.text }));

    const report: RunReport = {
      run: i,
      snapshot: result?.finalSnapshot ?? emptySnapshot(error),
      checks: result?.daySummaries[0]?.checks ?? [],
      conversation,
      error,
      cost: result?.totalCost ?? 0,
    };

    reports.push(report);
  }

  // ---- Final report ----
  console.log(`\n\n${"=".repeat(60)}`);
  console.log("G6 ONBOARDING-DAY REPORT");
  console.log(`${"=".repeat(60)}\n`);

  for (const r of reports) {
    console.log(`--- Run ${r.run} (cost: $${r.cost.toFixed(4)}) ---`);
    if (r.error) console.log(`  ERROR: ${r.error}`);

    // DB state
    const s = r.snapshot;
    console.log(`  Tester phase: ${s.testerPhase ?? "MISSING"}`);
    console.log(`  Commitments: ${s.commitments.length} (open: ${s.commitments.filter((c) => c.status === "open").length})`);
    for (const c of s.commitments) {
      console.log(`    [${c.status}] ${c.text.slice(0, 80)} | quotedYes: ${c.quotedYes ? "yes" : "NONE"}`);
    }
    console.log(`  Rhythms: ${s.rhythms.length} (open: ${s.rhythms.filter((r) => r.status === "open").length})`);
    for (const rh of s.rhythms) {
      console.log(`    [${rh.status}] ${rh.text.slice(0, 80)}`);
    }
    console.log(`  Steps: ${s.steps.length}`);
    console.log(`  Logs: ${s.logs.length}`);
    console.log(`  Judgments: ${s.judgments.length}`);
    for (const j of s.judgments) {
      console.log(`    [${j.status}] verdict=${j.verdict ?? "null"} ${j.text.slice(0, 60)}`);
    }
    console.log(`  Goal pages: ${s.goalPages.map((g) => g.title).join(", ") || "NONE"}`);
    console.log(`  Person notes: ${s.personNotes.length}`);
    console.log(`  Call notes: ${s.callNotes ? "yes" : "NO"}`);
    console.log(`  Messages: ${s.outboundCount} out, ${s.inboundCount} in`);
    console.log(`  Planner runs: ${s.plannerRuns.map((p) => p.status).join(", ") || "none"}`);
    if (s.backgroundErrors.length > 0) {
      console.log(`  Background errors: ${s.backgroundErrors.join("; ")}`);
    }

    // Tool calls — every call with input and error
    if (s.toolCalls.length > 0) {
      console.log(`  Tool calls (${s.toolCalls.length}):`);
      for (const tc of s.toolCalls) {
        const status = tc.error ? `ERROR: ${tc.error.slice(0, 120)}` : `OK: ${(tc.result ?? "").slice(0, 80)}`;
        console.log(`    ${tc.name}(${tc.input.slice(0, 100)}) → ${status}`);
      }
    } else {
      console.log(`  Tool calls: none`);
    }

    // Conversation (coach replies and persona texts)
    if (r.conversation.length > 0) {
      console.log(`  Conversation:`);
      for (const msg of r.conversation) {
        const label = msg.from === "zoh" ? "ZOH" : "Emma";
        console.log(`    ${label}: ${msg.text.slice(0, 200)}`);
      }
    }

    // Checks
    const passed = r.checks.filter((c) => c.passed).length;
    const failed = r.checks.filter((c) => !c.passed).length;
    console.log(`  Checks: ${passed} passed, ${failed} failed`);
    for (const c of r.checks) {
      const icon = c.passed ? "PASS" : "FAIL";
      console.log(`    [${icon}] ${c.check}${c.detail ? ` — ${c.detail}` : ""}`);
    }
    console.log();
  }

  // Summary
  const allPassed = reports.every((r) => !r.error && r.checks.every((c) => c.passed));
  const totalCost = reports.reduce((s, r) => s + r.cost, 0);

  console.log(`Total cost: $${totalCost.toFixed(4)}`);
  console.log(`Result: ${allPassed ? "ALL PASSED" : "FAILURES DETECTED"}`);

  if (!allPassed) {
    console.log("\nFailure summary:");
    for (const r of reports) {
      const failures = r.checks.filter((c) => !c.passed);
      if (r.error || failures.length > 0) {
        console.log(`  Run ${r.run}:`);
        if (r.error) console.log(`    Threw: ${r.error}`);
        for (const f of failures) {
          console.log(`    ${f.check}: ${f.detail ?? "no detail"}`);
        }
      }
    }
  }

  process.exit(allPassed ? 0 : 1);
}

function emptySnapshot(error?: string): DbSnapshot {
  return {
    testerPhase: null,
    commitments: [],
    rhythms: [],
    steps: [],
    logs: [],
    judgments: [],
    goalPages: [],
    personNotes: [],
    callNotes: false,
    outboundCount: 0,
    inboundCount: 0,
    inboundMediaCount: 0,
    inboundMediaDates: [],
    outboundDates: [],
    outboundSinceLastInbound: 0,
    scheduledTextsSinceLastInbound: 0,
    scheduledTextDates: [],
    pauses: [],
    milestones: [],
    plannerRuns: [],
    backgroundErrors: error ? [error] : [],
    toolCalls: [],
    knowledgeTexts: [],
    dailySummaryTexts: [],
  };
}

main();
