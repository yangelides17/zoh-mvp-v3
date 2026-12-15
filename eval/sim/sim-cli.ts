/**
 * CLI entry point for the simulation harness.
 * Usage: npm run sim -- --persona emma --days 7 --budget 15
 */

import { parseArgs } from "node:util";
import { loadEvalEnv, missingKeyMessage } from "../cli.js";
import { runSimulation, type SimOptions } from "./engine.js";
import { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } from "./emma.js";
import type { PersonaProfile } from "./persona.js";

const USAGE = [
  "Usage: npm run sim -- --persona <name> [--days <n>] [--budget <n>] [--model <model>] [--verbose]",
  "",
  "  --persona    which persona to run (currently: emma)",
  "  --days       how many days to simulate (default: 1)",
  "  --budget     max spend in dollars (default: 5)",
  "  --model      persona model override (default: claude-sonnet-4-20250514)",
  "  --verbose    print detailed logs (default: true)",
  "",
  "Examples:",
  "  npm run sim -- --persona emma --days 1 --budget 5     # smoke test",
  "  npm run sim -- --persona emma --days 7 --budget 15    # full week",
].join("\n");

const PERSONAS: Record<string, { profile: PersonaProfile; callTranscript: string; callBox: Parameters<typeof runSimulation>[0]["callBox"] }> = {
  emma: {
    profile: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc: EMMA_ARC },
    callTranscript: EMMA_CALL_TRANSCRIPT,
    callBox: EMMA_BOX,
  },
};

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        persona: { type: "string" },
        days: { type: "string" },
        budget: { type: "string" },
        model: { type: "string" },
        verbose: { type: "boolean", default: true },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    console.error((err as Error).message);
    console.error(USAGE);
    process.exit(1);
  }

  if (parsed.values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const personaName = parsed.values.persona;
  if (!personaName) {
    console.error("--persona is required");
    console.error(USAGE);
    process.exit(1);
  }

  const personaData = PERSONAS[personaName.toLowerCase()];
  if (!personaData) {
    console.error(`Unknown persona "${personaName}". Available: ${Object.keys(PERSONAS).join(", ")}`);
    process.exit(1);
  }

  const days = Number(parsed.values.days ?? 1);
  const budget = Number(parsed.values.budget ?? 5);
  if (!Number.isFinite(days) || days < 1) {
    console.error("--days must be a positive number");
    process.exit(1);
  }
  if (!Number.isFinite(budget) || budget <= 0) {
    console.error("--budget must be a positive number");
    process.exit(1);
  }

  // Load env
  loadEvalEnv(process.cwd() + "/");
  const missing = missingKeyMessage(process.env);
  if (missing) {
    console.error(missing);
    process.exit(1);
  }

  console.log(`Sim: ${personaData.profile.name}, ${days} day(s), budget $${budget}`);
  console.log("---");

  const opts: SimOptions = {
    persona: personaData.profile,
    callTranscript: personaData.callTranscript,
    callBox: personaData.callBox,
    days,
    budget,
    personaModel: parsed.values.model,
    verbose: parsed.values.verbose,
  };

  try {
    const result = await runSimulation(opts);
    console.log("\n=== DONE ===");
    console.log(`Days completed: ${result.daysCompleted}`);
    console.log(`Total cost: $${result.totalCost.toFixed(4)}`);
    console.log(`Transcript: ${result.transcript}`);
  } catch (err) {
    console.error("Simulation failed:", err);
    process.exit(1);
  }
}

main();
