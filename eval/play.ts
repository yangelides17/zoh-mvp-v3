/**
 * Plays cases through the real app with no grading (#310): the side-by-side runs this once in an old checkout and
 * once in the branch, each on its own code, with the same case files. `eval/run.ts` plays its cases the same way.
 *
 *   tsx eval/play.ts --input <cases.json> --out <results.json>
 *
 * The input is `[{ feature, case }]` (a case as its JSON file holds it), so both sides play the branch's scripts.
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Completer } from "./claude.js";
import { createCompleter } from "./claude.js";
import { CASE_SIM_MODEL, HAIKU, evalApiKey, loadEvalEnv, missingKeyMessage } from "./cli.js";
import { getFeature, REPO_ROOT, type FeatureDef } from "./features.js";
import { mapLimit } from "./grader.js";
import { createMeter, guardFetch, runConversation, scriptedTester, type Meter, type RunOptions } from "./harness.js";
import { planConversations } from "./load.js";
import { caseTester, simulatedTester, WAITS_PER_CASE, WAITS_PER_LINE } from "./simulator.js";
import { caseSchema, type ConversationPlan, type ConversationResult } from "./types.js";

/** One conversation: the case tester for lines that wait, the script for plain ones, the simulator for scenarios. */
export async function playPlan(
  plan: ConversationPlan,
  feature: FeatureDef,
  opts: { index: number; env: NodeJS.ProcessEnv; maxTurns: number; simulate: Completer; caseSimulate: Completer } & Pick<RunOptions, "replier" | "saved">,
): Promise<ConversationResult> {
  const c = plan.regression;
  // #230: a case whose lines wait for their moment gets the case tester; plain cases replay as before.
  const waits = c?.testerLines.some((l) => typeof l !== "string") ?? false;
  const tester = c ? (waits ? caseTester(c, opts.caseSimulate) : scriptedTester(c.testerLines)) : simulatedTester(plan.scenario!, opts.simulate, feature.doneWhen);
  // A case gets one turn past its script (and any extra replies a waiting line may take) so it ends "by script", not by the cap.
  // Optional lines' extra replies come on top of the case's (a dropped one's are given back).
  const optional = c?.testerLines.filter((l) => typeof l !== "string" && l.optional).length ?? 0;
  const maxTurns = c ? c.testerLines.length + (waits ? WAITS_PER_CASE + WAITS_PER_LINE * optional : 0) + 1 : (plan.scenario!.maxTurns ?? opts.maxTurns);
  return runConversation(plan, tester, {
    maxTurns,
    index: opts.index,
    env: opts.env,
    replier: opts.replier,
    memory: feature.memory,
    saved: opts.saved ?? feature.saved,
    record: feature.record,
  });
}

export interface PlayInput {
  feature: string;
  /** The case as its file holds it; validated here, by this checkout's own schema. */
  case: unknown;
}

/** One side's result for a case: the conversation, or why it couldn't be played on this side's code. */
export interface Played {
  feature: string;
  id: string;
  result?: ConversationResult;
  error?: string;
}

export interface PlayOutput {
  costUsd: number;
  byModel: Meter["byModel"];
  played: Played[];
}

/** Plays each case once, with what ZOH saved always read back (the page shows it), and never grades. */
export async function playCases(
  inputs: PlayInput[],
  deps: { env: NodeJS.ProcessEnv; simulate: Completer; caseSimulate: Completer; concurrency: number } & Pick<RunOptions, "replier">,
): Promise<Played[]> {
  return mapLimit(inputs, deps.concurrency, async (input, index): Promise<Played> => {
    const raw = input.case as { id?: string } | undefined;
    const id = raw?.id ?? "?";
    const feature = getFeature(input.feature);
    if (!feature) return { feature: input.feature, id, error: `No feature "${input.feature}" on this side's code` };
    const parsed = caseSchema.safeParse(input.case);
    if (!parsed.success) return { feature: input.feature, id, error: `This side's code can't read the case: ${parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}` };
    const plan = planConversations([], [parsed.data], { runs: 1 })[0]!;
    try {
      const result = await playPlan(plan, feature, { index, env: deps.env, maxTurns: 20, simulate: deps.simulate, caseSimulate: deps.caseSimulate, replier: deps.replier, saved: true });
      console.log(`  ${input.feature}/${id}: ${result.transcript.filter((l) => l.from === "zoh").length} ZOH texts, ended by ${result.endedBy}${result.error ? ` (${result.error})` : ""}`);
      return { feature: input.feature, id, result };
    } catch (err) {
      return { feature: input.feature, id, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { input: { type: "string" }, out: { type: "string" }, concurrency: { type: "string" } } });
  if (!values.input || !values.out) {
    console.error("Usage: tsx eval/play.ts --input <cases.json> --out <results.json> [--concurrency <n>]");
    return 1;
  }
  loadEvalEnv(REPO_ROOT);
  const env = process.env;
  const keyProblem = missingKeyMessage(env);
  if (keyProblem) {
    console.error(keyProblem);
    return 1;
  }
  const inputs = JSON.parse(await readFile(values.input, "utf8")) as PlayInput[];
  const meter = createMeter();
  const restoreFetch = guardFetch(meter);
  const simulate = createCompleter({ apiKey: evalApiKey(env)!, model: env.EVAL_SIM_MODEL?.trim() || HAIKU });
  const caseSimulate = createCompleter({ apiKey: evalApiKey(env)!, model: env.EVAL_CASE_SIM_MODEL?.trim() || CASE_SIM_MODEL });
  const played = await playCases(inputs, { env, simulate, caseSimulate, concurrency: Number(values.concurrency) || 3 });
  restoreFetch();
  const out: PlayOutput = { costUsd: meter.dollars, byModel: meter.byModel, played };
  await writeFile(values.out, JSON.stringify(out));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`Play failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
