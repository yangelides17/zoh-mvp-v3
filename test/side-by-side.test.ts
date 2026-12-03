import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { Replier, ReplyInput } from "../src/claude/replier.js";
import type { Completer } from "../eval/claude.js";
import { REPO_ROOT } from "../eval/features.js";
import { loadCases } from "../eval/load.js";
import { playCases, type Played } from "../eval/play.js";
import { brokenCases, playBothSides, resolveCases } from "../eval/side.js";
import { renderSidePage, verdictMarker, type SidePair } from "../eval/side-page.js";
import type { ConversationResult, TranscriptLine } from "../eval/types.js";

const run = promisify(execFile);
const TSX = join(REPO_ROOT, "node_modules/.bin/tsx");

class EchoReplier implements Replier {
  async reply({ turns }: ReplyInput) {
    return `got: ${turns.at(-1)?.text}`;
  }
  async check() {}
}

/** A result as a side's player writes it, with only what the page reads. */
function result(texts: TranscriptLine[], extra: Partial<ConversationResult> = {}): ConversationResult {
  return {
    plan: { key: "case:x", kind: "case", id: "x", title: "x", persona: "scripted", areaCode: "212", startTime: "18:30", timeZone: "America/New_York" },
    phone: "+12125550100",
    context: [],
    transcript: texts,
    endedBy: "script",
    savedState: {},
    messageCount: texts.length,
    appErrors: [],
    usage: { input: 0, output: 0 },
    ...extra,
  };
}

const at = "2026-12-01T23:30:00.000Z";
const tester = (text: string): TranscriptLine => ({ from: "tester", text, at });
const zoh = (text: string, started = false): TranscriptLine => ({ from: "zoh", text, at, ...(started ? { started } : {}) });
const pair = (id: string, old: Played, nu: Played): SidePair => ({ feature: "reflection", id, title: `Title ${id}`, about: `About ${id}`, old, new: nu });

/** The page's two columns for a case, old then new. */
function columns(html: string, feature: string, id: string): [string, string] {
  const section = html.slice(html.indexOf(`<section id="${feature}-${id}">`));
  const body = section.slice(0, section.indexOf("</section>"));
  const [, old = "", nu = ""] = body.split(/<div class="col"><h3>(?:Old|New)<\/h3>/);
  return [old, nu];
}

describe("side by side: the page (#310)", () => {
  it("puts two cases on one page, each with old and new in two columns, what each saved, and a verdict slot", () => {
    const html = renderSidePage({
      branch: "feature/1-x",
      oldRef: "origin/dev (abc1234)",
      createdAt: new Date(at),
      costUsd: 0.42,
      pairs: [
        pair("a", { feature: "reflection", id: "a", result: result([tester("did it"), zoh("old reply a")], { saved: "old saved a" }) }, { feature: "reflection", id: "a", result: result([tester("did it"), zoh("new reply a")], { saved: "new saved a" }) }),
        pair("b", { feature: "reflection", id: "b", result: result([zoh("old reply b")]) }, { feature: "reflection", id: "b", result: result([zoh("new reply b")]) }),
      ],
    });
    for (const id of ["a", "b"]) {
      const [old, nu] = columns(html, "reflection", id);
      expect(old).toContain(`old reply ${id}`);
      expect(old).not.toContain(`new reply ${id}`);
      expect(nu).toContain(`new reply ${id}`);
      expect(html).toContain(`About ${id}`);
      expect(html).toContain(verdictMarker("reflection", id));
    }
    const [oldA, newA] = columns(html, "reflection", "a");
    expect(oldA).toContain("old saved a");
    expect(newA).toContain("new saved a");
    expect(html).toContain("$0.42");
  });

  it("lists for a rerun every case with a side that couldn't run, errored, sent nothing or never reached a moment", () => {
    const ok = (id: string): Played => ({ feature: "reflection", id, result: result([zoh("hi")]) });
    const missed = result([zoh("hi")], { lines: { exact: 0, adapted: 0, waited: 0, skipped: 0, passed: 0, missed: "never proposed a step", log: [] } });
    const broken = brokenCases([
      pair("fine", ok("fine"), ok("fine")),
      pair("no-run", { feature: "reflection", id: "no-run", error: "stopped" }, ok("no-run")),
      pair("silent", ok("silent"), { feature: "reflection", id: "silent", result: result([tester("hello")]) }),
      pair("missed", ok("missed"), { feature: "reflection", id: "missed", result: missed }),
    ]);
    expect(broken).toEqual(["reflection/no-run", "reflection/silent", "reflection/missed"]);
  });

  it("labels a line that never got its moment, a placeholder text, a side that couldn't run, and an error", () => {
    const html = renderSidePage({
      branch: "b",
      oldRef: "origin/dev",
      createdAt: new Date(at),
      costUsd: 0,
      pairs: [
        pair(
          "flags",
          { feature: "reflection", id: "flags", error: "this side's code has no side-by-side player" },
          {
            feature: "reflection",
            id: "flags",
            result: result([zoh("nudge: morning kickoff", true), zoh("a real reply")], {
              endedBy: "case-problem",
              lines: { exact: 0, adapted: 0, waited: 0, skipped: 0, passed: 0, problem: '"ok yeah" never fit', missed: "ZOH never proposed tomorrow's step", log: [] },
              appErrors: ["Claude call failed"],
            }),
          },
        ),
      ],
    });
    const [old, nu] = columns(html, "reflection", "flags");
    expect(old).toContain("Couldn't run on this side");
    expect(old).toContain("no side-by-side player");
    expect(nu).toContain("A line never got its moment: &quot;ok yeah&quot; never fit");
    expect(nu).toContain("ZOH never got to a moment the case expected");
    expect(nu).toContain("Not written by the coach");
    expect(nu.match(/Not written by the coach/g)).toHaveLength(1); // only the placeholder, not the real reply
    expect(nu).toContain("The app logged an error: Claude call failed");
  });
});

describe("side by side: playing cases (#310)", () => {
  it("plays a case through the real app with no grader call, and reads back what ZOH saved", async () => {
    const calls: unknown[] = [];
    const counting: Completer = async (req) => {
      calls.push(req);
      return { text: "", usage: { input: 0, output: 0 }, stopReason: "end_turn" };
    };
    const plain = { id: "plain", title: "Plain", origin: "test", testerLines: ["Start", "Alex. Reading more"], whatWentWrong: "w", shouldHaveHappened: "s" };
    const [played] = await playCases([{ feature: "onboarding", case: plain }], { env: {}, simulate: counting, caseSimulate: counting, concurrency: 1, replier: new EchoReplier() });
    expect(played!.error).toBeUndefined();
    expect(played!.result!.transcript.filter((l) => l.from === "zoh").map((l) => l.text)).toEqual(["got: Start", "got: Alex. Reading more"]);
    expect(played!.result!.saved).toBeDefined();
    expect(calls).toEqual([]); // a plain script needs no simulator, and nothing grades
  });

  it("a case this side's code can't read, or a feature it doesn't have, is reported instead of played", async () => {
    const never: Completer = async () => {
      throw new Error("no call expected");
    };
    const played = await playCases(
      [
        { feature: "onboarding", case: { id: "bad", title: "Bad" } },
        { feature: "no-such-feature", case: { id: "x" } },
      ],
      { env: {}, simulate: never, caseSimulate: never, concurrency: 1 },
    );
    expect(played[0]!.error).toMatch(/can't read the case/);
    expect(played[1]!.error).toMatch(/No feature "no-such-feature"/);
  });

  it("runs each side's own code: a change only in the new checkout shows only in the right column", async () => {
    const dir = await mkdtemp(join(tmpdir(), "side-test-"));
    try {
      // Two checkouts whose players differ: each writes which code it is.
      const fakePlayer = (who: string) => `import { readFileSync, writeFileSync } from "node:fs";
const arg = (n: string) => process.argv[process.argv.indexOf(n) + 1]!;
const inputs = JSON.parse(readFileSync(arg("--input"), "utf8")) as { feature: string; case: { id: string } }[];
const at = "2026-12-01T23:30:00.000Z";
const played = inputs.map((i) => ({ feature: i.feature, id: i.case.id, result: {
  plan: { key: "case:" + i.case.id, kind: "case", id: i.case.id, title: "t", persona: "scripted", areaCode: "212", startTime: "18:30", timeZone: "America/New_York" },
  phone: "x", context: [], transcript: [{ from: "zoh", text: "${who} code says hi", at }], endedBy: "script", savedState: {}, messageCount: 1, appErrors: [], usage: { input: 0, output: 0 } } }));
writeFileSync(arg("--out"), JSON.stringify({ costUsd: ${who === "old" ? 0.1 : 0.2}, byModel: {}, played }));
`;
      for (const who of ["old", "new"]) {
        await mkdir(join(dir, who, "eval"), { recursive: true });
        await writeFile(join(dir, who, "eval/play.ts"), fakePlayer(who));
      }
      await mkdir(join(dir, "before-310"), { recursive: true });
      const cases = await resolveCases(["reflection/rushed"]);

      const both = await playBothSides({ oldRoot: join(dir, "old"), newRoot: join(dir, "new"), cases, env: process.env });
      expect(both.costUsd).toBeCloseTo(0.3);
      const html = renderSidePage({ branch: "b", oldRef: "origin/dev", createdAt: new Date(), costUsd: both.costUsd, pairs: both.pairs });
      const [old, nu] = columns(html, "reflection", "rushed");
      expect(old).toContain("old code says hi");
      expect(old).not.toContain("new code says hi");
      expect(nu).toContain("new code says hi");
      expect(both.pairs[0]!.about).toBe(cases[0]!.case.shouldHaveHappened);

      // An old checkout from before #310 has no player: its column says so.
      const early = await playBothSides({ oldRoot: join(dir, "before-310"), newRoot: join(dir, "new"), cases, env: process.env });
      expect(early.pairs[0]!.old.error).toMatch(/no side-by-side player/);
      expect(early.pairs[0]!.new.result).toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("shows the estimate and refuses to start a run that would go over the budget", async () => {
    const env = { ...process.env, EVAL_BUDGET_USD: "0.0001", ANTHROPIC_API_KEY: "unused" };
    const over = await run(TSX, ["eval/side.ts", "reflection/rushed", "--dry-run"], { cwd: REPO_ROOT, env }).then(
      () => ({ code: 0, stderr: "", stdout: "" }),
      (err: { code: number; stderr: string; stdout: string }) => err,
    );
    expect(over.code).toBe(1);
    expect(over.stdout).toMatch(/About \$\d+\.\d\d–\$\d+\.\d\d/);
    expect(over.stderr).toMatch(/budget/i);

    const fits = await run(TSX, ["eval/side.ts", "reflection/rushed", "--dry-run"], { cwd: REPO_ROOT, env: { ...env, EVAL_BUDGET_USD: "100" } });
    expect(fits.stdout).toContain("reflection/rushed");
  }, 30_000);
});

describe("side by side: the short list and the workflow (#310)", () => {
  const shortList = readFileSync(join(REPO_ROOT, "eval/short-list.md"), "utf8");
  const listed = [...shortList.matchAll(/^- `([\w-]+\/[\w-]+)`/gm)].map((m) => m[1]!);

  it("names only real cases, and the four removed ones are gone", async () => {
    expect(listed.length).toBeGreaterThanOrEqual(30);
    await expect(resolveCases(listed)).resolves.toHaveLength(listed.length);
    const all = await Promise.all(["nudges", "onboarding", "memory-v2"].map((f) => loadCases(f)));
    const ids = all.flat().map((c) => c.id);
    for (const gone of ["checkin-ten-minute-step", "after-miss-wording", "thinking-ate-the-reply", "recall-sister-v2"]) expect(ids).not.toContain(gone);
  });

  it("no command asks for the paused graded eval, and the budget is still stated", async () => {
    const commands = join(REPO_ROOT, ".claude/commands");
    for (const file of await readdir(commands)) expect(readFileSync(join(commands, file), "utf8"), file).not.toMatch(/npm run (eval|grader-check) --/);
    const claude = readFileSync(join(REPO_ROOT, "CLAUDE.md"), "utf8");
    expect(claude).toContain("$1 per issue on the branch, up to $3");
    expect(claude).toMatch(/graded eval .*is \*\*paused\*\*/);
    expect(readFileSync(join(REPO_ROOT, ".claude/commands/release.md"), "utf8")).toContain("$4.50");
    expect(existsSync(join(REPO_ROOT, "eval/side-by-side"))).toBe(true);
  });
});
