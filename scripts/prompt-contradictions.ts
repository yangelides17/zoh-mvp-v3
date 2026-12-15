#!/usr/bin/env npx tsx
/**
 * G3 advisory: model-based contradiction check for prompt text (#465).
 *
 * Gathers every prompt section and asks Claude to find contradictions between them.
 * Advisory only — not in CI, and not a gate. Run it when prompt text changes:
 *
 *   npx tsx scripts/prompt-contradictions.ts
 *
 * Requires ANTHROPIC_API_KEY in the environment (or .env).
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { loadEvalEnv, evalApiKey } from "../eval/cli.js";
import { loadVoiceDoc, splitVoicePage, RULE_KEYS } from "../src/coach/voice.js";
import { FIXED_INSTRUCTIONS, CALL_WAITING_INSTRUCTIONS, ONBOARDING } from "../src/coach/prompt.js";
import { ACCOUNTABILITY_INSTRUCTIONS } from "../src/coach/accountability-prompt.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
loadEvalEnv(REPO_ROOT);

const model = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";

const PAGE = splitVoicePage(loadVoiceDoc());

// Gather all prompt sections with labels
const sections: { label: string; text: string }[] = [
  { label: "Voice (core)", text: PAGE.voice },
  ...RULE_KEYS.map((k) => ({ label: `Rule section: ${k}`, text: PAGE.rules[k] })),
  { label: "Accountability instructions", text: ACCOUNTABILITY_INSTRUCTIONS },
  { label: "Onboarding prompt", text: ONBOARDING },
  { label: "Fixed instructions (text onboarding)", text: FIXED_INSTRUCTIONS },
  { label: "Call waiting instructions", text: CALL_WAITING_INSTRUCTIONS },
];

const prompt = `You are auditing a coaching app's prompt text for internal contradictions.

Below are the prompt sections. Each section is labeled. Find cases where two sections
contradict each other: one says to do something the other says not to, or they give
conflicting rules for the same situation.

Report each contradiction as:
- Section A (label) says: <quote>
- Section B (label) says: <quote>
- Why they conflict: <explanation>

If no contradictions are found, say "No contradictions found."

Only report real contradictions — not differences in emphasis or scope. A section that
adds detail to another is not a contradiction.

${sections.map((s) => `### ${s.label}\n\n${s.text}`).join("\n\n---\n\n")}`;

async function main() {
  const key = evalApiKey(process.env);
  if (!key) {
    console.error("ANTHROPIC_API_KEY not set. This script calls Claude to check for contradictions.");
    process.exit(1);
  }

  const client = new Anthropic({ apiKey: key });
  console.log(`Checking ${sections.length} prompt sections for contradictions (model: ${model})...\n`);

  const response = await client.messages.create({
    model,
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  });

  for (const block of response.content) {
    if (block.type === "text") console.log(block.text);
  }
  console.log("\n(Advisory only — not a CI gate.)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
