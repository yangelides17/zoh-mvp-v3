#!/usr/bin/env tsx
/**
 * #421: Real-model eval for the compare step.
 *
 * Runs `runCompareStep` against the real Sonnet model with synthetic cases across varied goals.
 * Reports duplicates, over-merges, and missed updates per case.
 *
 * Usage: npm run compare-eval
 * Cost: ~$0.10-0.20 (10 cases × ~$0.01-0.02 each).
 */

import { existsSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// .env loading with worktree fallback (same as schedule-eval.ts)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(`${REPO_ROOT}/.env`)) {
  process.loadEnvFile(`${REPO_ROOT}/.env`);
} else {
  try {
    const mainRoot = execSync("git worktree list --porcelain", { encoding: "utf8" })
      .split("\n").find((l) => l.startsWith("worktree ") && !l.includes(".claude/worktrees"))
      ?.slice("worktree ".length);
    const mainEnv = mainRoot ? path.join(mainRoot, ".env") : undefined;
    if (mainEnv && existsSync(mainEnv)) process.loadEnvFile(mainEnv);
  } catch { /* no worktree list available */ }
}

import Anthropic from "@anthropic-ai/sdk";
import { runCompareStep, type Atom } from "../src/memory/writer.js";
import type { ClaudeModel, ModelRequest, ModelResponse } from "../src/claude/replier.js";

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) { console.error("ANTHROPIC_API_KEY required"); process.exit(1); }

const MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";

function makeModel(client: Anthropic): ClaudeModel {
  return {
    async create(req: ModelRequest): Promise<ModelResponse> {
      const response = await client.messages.create({
        model: MODEL,
        max_tokens: 4096,
        system: req.system,
        messages: req.messages,
        tools: [],
        tool_choice: { type: "none" as const },
      });
      const content: import("../src/claude/replier.js").ModelBlock[] = [];
      for (const b of response.content) {
        if (b.type === "text") content.push({ type: "text", text: b.text });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Anthropic SDK cache fields
      const rawUsage = response.usage as any;
      return {
        content,
        stopReason: response.stop_reason ?? "end_turn",
        usage: {
          input: response.usage.input_tokens,
          cacheRead: rawUsage.cache_read_input_tokens ?? 0,
          cacheWrite: rawUsage.cache_creation_input_tokens ?? 0,
          output: response.usage.output_tokens,
        },
      };
    },
    async check() {},
  };
}

interface Case {
  name: string;
  goal: string;
  transcript: string;
  currentEntries: string;
  /** Expected dispositions per atom text (substring match). */
  expect: { text: string; disposition: "new" | "partial" | "update" | "held" | "skipped"; citedContains?: string; targetContains?: string; targetNotContains?: string }[];
}

const cases: Case[] = [
  {
    name: "Compound split (study)",
    goal: "study",
    transcript: `m:aaa1 [inbound 2025-10-07 20:15] Tester: got 68% on section 3 and finished section 1`,
    currentEntries: `p:root "Dana" [root]\np:goal1 "CPA exam" [goal]\n  e:exist1 [fact] Studies for CPA section 2`,
    expect: [
      { text: "68%", disposition: "new" },
      { text: "section 1", disposition: "new" },
    ],
  },
  {
    name: "Text + screenshot merge (sleep)",
    goal: "sleep",
    transcript: `m:bbb1 [inbound 2025-10-07 22:00] Tester: slept 7.5 hours last night\nm:bbb2 [inbound 2025-10-07 22:01] Tester: [photo of sleep tracker showing 7.5 hours]`,
    currentEntries: `p:root "Sam" [root]\np:area1 "Sleep" [area]\np:goal1 "Bedtime routine" [goal]`,
    expect: [
      { text: "7.5", disposition: "new" },
      // Should NOT produce two atoms for the same score
    ],
  },
  {
    name: "Held — entry already says it (running)",
    goal: "running",
    transcript: `m:ccc1 [inbound 2025-10-07 19:00] Tester: I run three times a week`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\n  e:exist1 [fact] Runs three times a week\np:goal1 "5K race" [goal]`,
    expect: [
      { text: "three times", disposition: "held", citedContains: "three times" },
    ],
  },
  {
    name: "Update — frequency changed (running)",
    goal: "running",
    transcript: `m:ddd1 [inbound 2025-10-07 19:00] Tester: bumped it up to four times a week now`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\n  e:exist1 [fact] Runs three times a week\np:goal1 "5K race" [goal]`,
    expect: [
      { text: "four times", disposition: "update", citedContains: "three times" },
    ],
  },
  {
    name: "Partial — new detail about known person (reading)",
    goal: "reading",
    transcript: `m:eee1 [inbound 2025-10-07 20:00] Tester: Anna's getting married in June by the way`,
    currentEntries: `p:root "Rob" [root]\np:people "People" [people]\n  e:exist1 [fact] Sister Anna, lives in Boston\np:area1 "Reading" [area]`,
    expect: [
      { text: "married", disposition: "partial", citedContains: "Anna" },
    ],
  },
  {
    name: "Same-night correction (study)",
    goal: "study",
    transcript: `m:fff1 [inbound 2025-10-07 20:00] Tester: exam is Thursday\nm:fff2 [inbound 2025-10-07 20:05] Tester: wait actually it's Friday not Thursday`,
    currentEntries: `p:root "Sam" [root]\np:goal1 "CPA exam" [goal]`,
    expect: [
      { text: "Friday", disposition: "new" },
      // Should NOT produce a Thursday atom
    ],
  },
  {
    name: "Multi-goal routing (running + sleep)",
    goal: "running,sleep",
    transcript: `m:ggg1 [inbound 2025-10-07 21:00] Tester: ran 5K this morning in 28 minutes and went to bed at 10:30 last night`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\np:goal1 "5K race" [goal]\np:area2 "Sleep" [area]\np:goal2 "Bedtime routine" [goal]`,
    expect: [
      { text: "5K", disposition: "new" },
      { text: "10:30", disposition: "new" },
    ],
  },
  {
    name: "Nothing new — all held (running)",
    goal: "running",
    transcript: `m:hhh1 [inbound 2025-10-07 19:00] Tester: done`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\np:goal1 "5K race" [goal]\n  e:exist1 [fact] Runs three times a week`,
    expect: [],
  },
  {
    name: "File chunk source (study)",
    goal: "study",
    transcript: `m:iii1 [inbound 2025-10-07 20:00] Tester: here's my study guide\nf:file1 [Chapter 1]: Introduction to auditing\nf:file2 [Chapter 2]: Risk assessment`,
    currentEntries: `p:root "Sam" [root]\np:goal1 "CPA exam" [goal]`,
    expect: [
      { text: "study guide", disposition: "new" },
    ],
  },
  {
    name: "Over-merge check — held must actually contain detail (sleep)",
    goal: "sleep",
    transcript: `m:jjj1 [inbound 2025-10-07 22:00] Tester: started using the weighted blanket Anna gave me`,
    currentEntries: `p:root "Rob" [root]\np:people "People" [people]\n  e:exist1 [fact] Sister Anna, lives in Boston\np:area1 "Sleep" [area]\np:goal1 "Bedtime routine" [goal]\n  e:exist2 [fact] Uses white noise machine`,
    expect: [
      { text: "weighted blanket", disposition: "new" },
      // Must NOT be "held" citing the Anna entry — Anna's entry doesn't mention a blanket
    ],
  },
  // #422 review: harder cases — near-miss, busy night, held atoms ≠ 0
  {
    name: "Near-miss — similar but different runs (running)",
    goal: "running",
    transcript: `m:kkk1 [inbound 2025-10-07 19:30] Tester: did 3 miles this morning in the park, felt great\nm:kkk2 [inbound 2025-10-07 19:31] Tester: different route than Tuesday though`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\n  e:exist1 [result] Ran 2.5 miles on Tuesday (2025-10-05)\np:goal1 "5K race" [goal]`,
    expect: [
      { text: "3 miles", disposition: "new" },
      // Different run, different day — must be new, not update/held
    ],
  },
  {
    name: "Busy night — mixed root, area, goal facts (running,study)",
    goal: "running,study",
    transcript: `m:lll1 [inbound 2025-10-07 20:00] Tester: got a new job at the hospital starting next month\nm:lll2 [inbound 2025-10-07 20:02] Tester: also my knee's been fine since last week so I'm back to full distance\nm:lll3 [inbound 2025-10-07 20:05] Tester: scored 82% on the practice quiz today`,
    currentEntries: `p:root "Sam" [root]\n  e:exist1 [fact] Works as a nurse\np:area1 "Running" [area]\n  e:exist2 [fact] Knee was sore last week\np:goal1 "5K race" [goal]\np:goal2 "CPA exam" [goal]`,
    expect: [
      { text: "hospital", disposition: "update", citedContains: "nurse" }, // updates existing job fact
      { text: "knee", disposition: "update", citedContains: "sore" }, // area update
      { text: "82%", disposition: "new" },             // goal-specific result
    ],
  },
  {
    name: "Mixed held and new — some facts known, some fresh (sleep)",
    goal: "sleep",
    transcript: `m:mmm1 [inbound 2025-10-07 22:00] Tester: bedtime's still 10:30 and the white noise is working, but I tried melatonin last night and it helped`,
    currentEntries: `p:root "Rob" [root]\np:area1 "Sleep" [area]\np:goal1 "Bedtime routine" [goal]\n  e:exist1 [fact] Bedtime at 10:30\n  e:exist2 [fact] Uses white noise machine`,
    expect: [
      { text: "10:30", disposition: "held", citedContains: "10:30" },
      { text: "white noise", disposition: "held", citedContains: "white noise" },
      { text: "melatonin", disposition: "new" },
    ],
  },
  // ─── File pointer and placement eval cases ───────────────────
  {
    name: "File + text: file content → f: source, text → m: source (study)",
    goal: "study",
    transcript: `m:ppp1 [inbound 2025-10-07 20:00] Tester: here's my study guide, quiz me at 10, 2 and 5\nNEW FILE CHUNKS TODAY:\nf:file1 [Chapter 1]: Introduction to auditing — 15 pages, covers risk assessment\nf:file1 [Chapter 2]: Internal controls — 20 pages, segregation of duties`,
    currentEntries: `p:root "Sam" [root]\np:goal1 "CPA exam" [goal]`,
    expect: [
      { text: "quiz", disposition: "new" },
      // File content should produce at least one atom sourced to f:
    ],
  },
  {
    name: "Selfie — skipped, not noteworthy (running)",
    goal: "running",
    transcript: `m:qqq1 [inbound 2025-10-07 18:00] Tester: post-run selfie\nNEW FILE CHUNKS TODAY:\nf:file1 [photo]: selfie in running clothes, smiling, park in background`,
    currentEntries: `p:root "Maya" [root]\np:area1 "Running" [area]\np:goal1 "5K race" [goal]`,
    expect: [
      { text: "not noteworthy", disposition: "skipped" },
    ],
  },
  {
    name: "Call — life facts on root/area, coaching prefs on Coaching",
    goal: "running",
    transcript: `c:call1 [onboarding call]\nFounder: Tell me about yourself.\nTester: I'm a nurse at Memorial Hospital, work three 12-hour shifts a week. I want to start running.\nFounder: How do you want ZOH to coach you?\nTester: Keep it short, I'm usually exhausted after shifts. Don't push too hard on rest days.`,
    currentEntries: `p:root "Sam" [root]\np:coaching "Coaching" [coaching]\np:area1 "Running" [area]\np:goal1 "5K race" [goal]`,
    expect: [
      { text: "nurse", disposition: "new", targetNotContains: "coaching" },
      { text: "12-hour", disposition: "new", targetNotContains: "coaching" },
      { text: "short", disposition: "new", targetContains: "coaching" },
      { text: "push", disposition: "new", targetContains: "coaching" },
    ],
  },
];

async function runCase(model: ClaudeModel, c: Case): Promise<{ pass: boolean; details: string[] }> {
  const details: string[] = [];
  let atoms: Atom[];
  try {
    atoms = await runCompareStep(model, c.transcript, [], undefined, c.currentEntries);
  } catch (err) {
    return { pass: false, details: [`CRASH: ${err instanceof Error ? err.message : String(err)}`] };
  }

  details.push(`  Atoms: ${atoms.length}`);
  for (const a of atoms) {
    const cited = a.citedText ? ` (cited: "${a.citedText.slice(0, 60)}")` : "";
    details.push(`    #${a.index} [${a.disposition}] "${a.text}"${a.existingRef ? ` → ${a.existingRef}` : ""}${cited}${a.targetPage ? ` → ${a.targetPage}` : ""}`);
  }

  let pass = true;

  // Check expected dispositions
  for (const exp of c.expect) {
    const matching = atoms.filter((a) => a.text.toLowerCase().includes(exp.text.toLowerCase()));
    if (matching.length === 0) {
      details.push(`  MISS: expected atom containing "${exp.text}" [${exp.disposition}], found none`);
      pass = false;
      continue;
    }
    const withDisp = matching.filter((a) => a.disposition === exp.disposition);
    if (withDisp.length === 0) {
      details.push(`  WRONG DISPOSITION: "${exp.text}" expected [${exp.disposition}], got [${matching.map((a) => a.disposition).join(", ")}]`);
      pass = false;
      continue;
    }
    if (exp.citedContains) {
      const withCite = withDisp.filter((a) => a.citedText?.toLowerCase().includes(exp.citedContains!.toLowerCase()));
      if (withCite.length === 0) {
        details.push(`  MISSING CITE: "${exp.text}" [${exp.disposition}] should cite something containing "${exp.citedContains}", cited: "${withDisp[0]?.citedText ?? "(none)"}"`);
        pass = false;
      }
    }
    if (exp.targetContains) {
      const withTarget = withDisp.filter((a) => a.targetPage?.toLowerCase().includes(exp.targetContains!.toLowerCase()));
      if (withTarget.length === 0) {
        details.push(`  WRONG TARGET: "${exp.text}" [${exp.disposition}] should target something containing "${exp.targetContains}", got: "${withDisp[0]?.targetPage ?? "(none)"}"`);
        pass = false;
      }
    }
    if (exp.targetNotContains) {
      const wrongTarget = withDisp.filter((a) => a.targetPage?.toLowerCase().includes(exp.targetNotContains!.toLowerCase()));
      if (wrongTarget.length > 0) {
        details.push(`  WRONG TARGET: "${exp.text}" [${exp.disposition}] should NOT target "${exp.targetNotContains}", but does: "${wrongTarget[0]?.targetPage}"`);
        pass = false;
      }
    }
  }

  // Check for duplicates: two atoms with the same core fact
  const texts = atoms.map((a) => a.text.toLowerCase());
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      // Simple overlap check: if one contains the other
      if (texts[i]!.includes(texts[j]!) || texts[j]!.includes(texts[i]!)) {
        details.push(`  DUPLICATE: #${atoms[i]!.index} "${atoms[i]!.text}" overlaps #${atoms[j]!.index} "${atoms[j]!.text}"`);
        pass = false;
      }
    }
  }

  // Check for over-merges: a "held" whose cited entry doesn't contain the atom's key detail
  for (const a of atoms) {
    if (a.disposition === "held" && a.citedText) {
      // The atom's text should be substantively contained in the cited entry
      const atomWords = a.text.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
      const citedLower = a.citedText.toLowerCase();
      const covered = atomWords.filter((w) => citedLower.includes(w));
      if (covered.length < atomWords.length * 0.3) {
        details.push(`  OVER-MERGE: #${a.index} "${a.text}" held by "${a.citedText}" — cited entry lacks the detail`);
        pass = false;
      }
    }
  }

  // "Nothing new" case: should have zero atoms or all held
  if (c.expect.length === 0 && atoms.some((a) => a.disposition === "new" || a.disposition === "update")) {
    // Not necessarily a failure — the model might find something we didn't expect
    details.push(`  NOTE: expected nothing new, but got ${atoms.filter((a) => a.disposition === "new" || a.disposition === "update").length} new/update atom(s)`);
  }

  return { pass, details };
}

const runs = Number(process.argv.find((_, i) => process.argv[i - 1] === "--runs") ?? "1");

const client = new Anthropic({ apiKey });
const model = makeModel(client);
let passed = 0;
let failed = 0;

console.log(`Compare step eval: ${cases.length} cases × ${runs} run(s) against ${MODEL}\n`);

for (const c of cases) {
  let runPassed = 0;
  const allDetails: string[][] = [];
  const start = Date.now();

  for (let r = 0; r < runs; r++) {
    const result = await runCase(model, c);
    if (result.pass) runPassed++;
    allDetails.push(result.details);
  }
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);

  const icon = runPassed === runs ? "✓" : runPassed > 0 ? "~" : "✗";
  const runsLabel = runs > 1 ? ` (${runPassed}/${runs})` : "";
  console.log(`${icon} ${c.name} (${c.goal})${runsLabel} — ${elapsed}s`);
  // Show details of the last run (or first failed run)
  const showIdx = runs === 1 ? 0 : allDetails.findIndex((d) => d.some((l) => l.includes("WRONG") || l.includes("MISS") || l.includes("DUPLICATE") || l.includes("OVER-MERGE")));
  for (const d of allDetails[showIdx >= 0 ? showIdx : allDetails.length - 1]!) console.log(d);
  console.log();

  if (runPassed === runs) passed++;
  else failed++;
}

console.log(`\n${passed} passed, ${failed} failed out of ${cases.length} cases${runs > 1 ? ` (${runs} runs each, all must pass)` : ""}.`);
if (failed > 0) process.exitCode = 1;
