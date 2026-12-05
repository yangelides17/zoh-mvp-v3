/**
 * Old ZOH and new ZOH side by side on the same simulated cases (#310), for a person to read: no grading, no score.
 *
 *   npm run side -- reflection/rushed plan/ambiguous-step       old = dev, new = this checkout
 *   npm run side -- --release <cases...>                         old = the last release (main), the release budget
 *   npm run side -- <cases...> --old <ref> | --dry-run | --over-budget | --no-open
 *
 * The old side runs from its own clean checkout (.claude/worktrees/side-old, refreshed every run), so each side runs
 * its own code; both play this checkout's case files. Spend goes in the eval ledger, under the same budget.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { budgetFor, currentBranch, overBudgetMessage, readLedger, recordSpend, RELEASE_BUDGET_USD } from "./budget.js";
import { CASE_SIM_MODEL, HAIKU, loadEvalEnv, mainCheckout, missingKeyMessage } from "./cli.js";
import { billedDollars, estimateCost } from "./cost.js";
import { getFeature, REPO_ROOT, REPORTS_DIR } from "./features.js";
import type { Meter } from "./harness.js";
import { loadCases, planConversations } from "./load.js";
import type { Played, PlayInput, PlayOutput } from "./play.js";
import { flags, renderSidePage, type SidePair } from "./side-page.js";
import type { RegressionCase } from "./types.js";

export const PAGES_DIR = `${REPO_ROOT}eval/side-by-side/`;
const USAGE = 'Usage: npm run side -- <feature>/<case id>... [--release | --old <ref>] [--also "<label> KEY=value..."] [--dry-run] [--over-budget] [--no-open]';

/** #312: an extra column: the branch's code again, with these variables set (e.g. another model for one agent). */
export interface AlsoSide {
  label: string;
  env: Record<string, string>;
}

/** Reads `--also "Opus medium STEP_DESIGNER_MODEL=claude-opus-5-5 STEP_DESIGNER_EFFORT=medium"`: words, then KEY=value. */
export function parseAlso(spec: string): AlsoSide {
  const words = spec.trim().split(/\s+/);
  const env: Record<string, string> = {};
  const label: string[] = [];
  for (const w of words) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(w);
    if (m) env[m[1]!] = m[2]!;
    else label.push(w);
  }
  if (!Object.keys(env).length) throw new Error(`--also "${spec}" sets no KEY=value`);
  return { label: label.join(" ") || Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" "), env };
}

/** Each `<feature>/<case id>` as its case, from this checkout's files; unknown ones throw. */
export async function resolveCases(refs: string[]): Promise<{ feature: string; case: RegressionCase }[]> {
  const out: { feature: string; case: RegressionCase }[] = [];
  for (const ref of refs) {
    const [feature, id] = ref.split("/");
    if (!feature || !id || !getFeature(feature)) throw new Error(`"${ref}" isn't <feature>/<case id>`);
    const c = (await loadCases(feature)).find((x) => x.id === id);
    if (!c) throw new Error(`No case ${id} in eval/cases/${feature}/`);
    out.push({ feature, case: c });
  }
  return out;
}

/**
 * Runs one side's own player (`eval/play.ts` in `root`, with `root`'s code) and reads what it wrote. A side with no
 * player (code from before #310), or whose player fails, gets every case marked as not run, with the reason.
 */
export async function runSide(label: string, root: string, inputs: PlayInput[], env: NodeJS.ProcessEnv, workDir: string): Promise<PlayOutput> {
  const failed = (why: string): PlayOutput => ({ costUsd: 0, byModel: {}, played: inputs.map((i) => ({ feature: i.feature, id: (i.case as { id: string }).id, error: why })) });
  if (!existsSync(join(root, "eval/play.ts"))) return failed("this side's code has no side-by-side player (it's from before #310)");
  const input = join(workDir, `${label}-in.json`);
  const output = join(workDir, `${label}-out.json`);
  await writeFile(input, JSON.stringify(inputs));
  const tsx = join(REPO_ROOT, "node_modules/.bin/tsx");
  const code = await new Promise<number>((resolve) => {
    const child = spawn(tsx, ["eval/play.ts", "--input", input, "--out", output], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const prefix = (chunk: Buffer) => chunk.toString().split("\n").filter(Boolean).map((l) => `  [${label}] ${l}\n`).join("");
    child.stdout.on("data", (c: Buffer) => process.stdout.write(prefix(c)));
    child.stderr.on("data", (c: Buffer) => process.stderr.write(prefix(c)));
    child.on("close", (c) => resolve(c ?? 1));
    child.on("error", () => resolve(1));
  });
  if (code !== 0 || !existsSync(output)) return failed(`this side's player stopped (exit ${code}); its output is above`);
  return JSON.parse(await readFile(output, "utf8")) as PlayOutput;
}

/** Both sides at once; the pairs in the order the cases were asked for. */
export async function playBothSides(opts: { oldRoot: string; newRoot: string; cases: { feature: string; case: RegressionCase }[]; env: NodeJS.ProcessEnv; also?: AlsoSide[] }): Promise<{ pairs: SidePair[]; costUsd: number; byModel: Meter["byModel"] }> {
  const workDir = await mkdtemp(join(tmpdir(), "zoh-side-"));
  try {
    const inputs: PlayInput[] = opts.cases.map((c) => ({ feature: c.feature, case: c.case }));
    const also = opts.also ?? [];
    const [oldOut, newOut, ...alsoOuts] = await Promise.all([
      runSide("old", opts.oldRoot, inputs, opts.env, workDir),
      runSide("new", opts.newRoot, inputs, opts.env, workDir),
      ...also.map((a, i) => runSide(`also${i + 1}`, opts.newRoot, inputs, { ...opts.env, ...a.env }, workDir)),
    ]);
    const find = (out: PlayOutput, feature: string, id: string): Played => out.played.find((p) => p.feature === feature && p.id === id) ?? { feature, id, error: "not played" };
    const pairs = opts.cases.map(({ feature, case: c }) => ({
      feature,
      id: c.id,
      title: c.title,
      about: c.shouldHaveHappened,
      old: find(oldOut!, feature, c.id),
      new: find(newOut!, feature, c.id),
      ...(also.length ? { also: also.map((a, i) => ({ label: a.label, played: find(alsoOuts[i]!, feature, c.id) })) } : {}),
    }));
    const byModel: Meter["byModel"] = {};
    const outs = [oldOut!, newOut!, ...alsoOuts];
    for (const out of outs) {
      for (const [model, u] of Object.entries(out.byModel)) {
        const m = (byModel[model] ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
        for (const k of ["input", "cacheRead", "cacheWrite", "output"] as const) m[k] += u[k];
      }
    }
    return { pairs, costUsd: outs.reduce((sum, o) => sum + o.costUsd, 0), byModel };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Cases the build reruns: a side that couldn't run, or anything the page flags (an error, ZOH silent, a moment never reached). */
export function brokenCases(pairs: SidePair[]): string[] {
  return pairs.filter((p) => [p.old, p.new, ...(p.also ?? []).map((a) => a.played)].some((s) => !s.result || flags(s.result).length > 0)).map((p) => `${p.feature}/${p.id}`);
}

/** The old side's own checkout at `ref`, clean, with packages: the main folder's when the lockfiles match. */
function prepareOldCheckout(mainRoot: string, ref: string): string {
  const root = join(mainRoot, ".claude/worktrees/side-old");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: mainRoot, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  git("fetch", "origin", "--quiet");
  if (!existsSync(root)) git("worktree", "add", "--detach", root, ref);
  else {
    git("-C", root, "checkout", "--detach", "--force", ref);
    git("-C", root, "clean", "-fd");
  }
  return root;
}

async function preparePackages(mainRoot: string, root: string): Promise<void> {
  const modules = join(root, "node_modules");
  const lockOf = (dir: string) => (existsSync(join(dir, "package-lock.json")) ? readFileSync(join(dir, "package-lock.json"), "utf8") : "");
  const linked = await lstat(modules).then((s) => s.isSymbolicLink(), () => undefined);
  if (lockOf(root) === lockOf(mainRoot)) {
    if (linked === undefined) await symlink(join(mainRoot, "node_modules"), modules);
    return;
  }
  // The old side's packages differ from the main folder's: install its own.
  if (linked) await unlink(modules);
  execFileSync("npm", ["ci", "--silent"], { cwd: root, stdio: "inherit" });
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { release: { type: "boolean" }, old: { type: "string" }, also: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, "over-budget": { type: "boolean" }, "no-open": { type: "boolean" } },
  });
  if (positionals.length === 0) {
    console.error(USAGE);
    return 1;
  }
  loadEvalEnv(REPO_ROOT);
  const env = process.env;
  let cases: { feature: string; case: RegressionCase }[];
  try {
    cases = await resolveCases(positionals);
  } catch (err) {
    console.error((err as Error).message, `\n${USAGE}`);
    return 1;
  }
  const oldRef = values.old ?? (values.release ? "origin/main" : "origin/dev");
  let also: AlsoSide[];
  try {
    also = (values.also ?? []).map(parseAlso);
  } catch (err) {
    console.error((err as Error).message, `\n${USAGE}`);
    return 1;
  }
  const sides = 2 + also.length;

  // Both sides play every case once; no grader (graderCalls 0).
  const coachModel = loadConfig({ DATABASE_URL: "unused", CLAUDE_MODEL: env.CLAUDE_MODEL }).claude.model;
  const total = { low: 0, high: 0 };
  for (const { feature, case: c } of cases) {
    const est = estimateCost(planConversations([], [c], { runs: 1 }), {
      maxTurns: 20,
      pagesChars: 0,
      coachModel,
      evalModel: HAIKU,
      simModel: env.EVAL_SIM_MODEL?.trim() || HAIKU,
      caseSimModel: env.EVAL_CASE_SIM_MODEL?.trim() || CASE_SIM_MODEL,
      memory: getFeature(feature)!.memory,
      graderCalls: 0,
    });
    total.low += sides * est.dollars.low;
    total.high += sides * est.dollars.high;
  }
  const branch = currentBranch(REPO_ROOT);
  const ledgerPath = `${REPORTS_DIR}spend.json`;
  const budgetUsd = values.release && !Number(env.EVAL_BUDGET_USD) ? RELEASE_BUDGET_USD : budgetFor(env, branch);
  const spentUsd = (await readLedger(ledgerPath))[branch]?.spentUsd ?? 0;
  console.log(`${cases.length} case(s), each once on old (${oldRef}) and once on new (${branch})${also.map((a) => `, once as "${a.label}"`).join("")}. About $${total.low.toFixed(2)}–$${total.high.toFixed(2)}.`);
  console.log(`Budget: $${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)} spent on ${branch}${values.release ? " (the release's cap)" : ""}.`);
  const tooMuch = overBudgetMessage({ spentUsd, estimateUsd: total, budgetUsd, branch });
  if (tooMuch && !values["over-budget"]) {
    console.error(tooMuch);
    return 1;
  }
  if (values["dry-run"]) {
    for (const { feature, case: c } of cases) console.log(`  - ${feature}/${c.id}: ${c.title}`);
    return 0;
  }
  const keyProblem = missingKeyMessage(env);
  if (keyProblem) {
    console.error(keyProblem);
    return 1;
  }

  const mainRoot = mainCheckout();
  if (!mainRoot) {
    console.error("Can't find the main folder (git worktree list failed).");
    return 1;
  }
  const oldRoot = prepareOldCheckout(mainRoot, oldRef);
  await preparePackages(mainRoot, oldRoot);
  const oldCommit = execFileSync("git", ["-C", oldRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();

  const { pairs, costUsd, byModel } = await playBothSides({ oldRoot, newRoot: REPO_ROOT, cases, env, also });
  const ledger = await recordSpend(ledgerPath, branch, costUsd);

  await mkdir(PAGES_DIR, { recursive: true });
  const stem = `${new Date().toISOString().slice(0, 10)}-${branch.replace(/^feature\//, "").replace(/[^\w.-]+/g, "-")}`;
  let page = `${PAGES_DIR}${stem}.html`;
  for (let n = 2; existsSync(page); n++) page = `${PAGES_DIR}${stem}-${n}.html`;
  await writeFile(page, renderSidePage({ branch, also: also.map((a) => `${a.label}: ${Object.entries(a.env).map(([k, v]) => `${k}=${v}`).join(" ")}`), oldRef: `${oldRef} (${oldCommit})`, createdAt: new Date(), costUsd, pairs }));

  for (const [model, u] of Object.entries(byModel)) console.log(`  ${model}: $${billedDollars(u, model).toFixed(2)}`);
  console.log(`Cost $${costUsd.toFixed(2)} as billed (estimated $${total.low.toFixed(2)}–$${total.high.toFixed(2)}); $${ledger[branch]!.spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)} spent on ${branch}.`);
  const broken = brokenCases(pairs);
  if (broken.length) console.log(`Broken runs (fix and rerun just these): ${broken.join(" ")}`);
  console.log(`Page: ${page.slice(REPO_ROOT.length)} (commit it with the branch)`);
  if (!values["no-open"] && process.platform === "darwin") spawn("open", [page], { stdio: "ignore", detached: true }).unref();
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`Side by side failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
