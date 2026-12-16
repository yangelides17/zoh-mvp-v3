/**
 * Generates cost.md from calls.jsonl.
 *
 * Covers:
 * - Cost by purpose, by day, by model — split into new input, cache write, cache read, output, web searches
 * - The 20 most expensive calls
 * - Cost per reply, cost per planner run
 * - What fills each prompt: share by instructions, tools, memory, accountability, history, tool results
 * - Simulated person cost separate from ZOH's
 * - A second total estimating real life: cached text expires after 5 minutes of SIM time
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { priceOf } from "../cost.js";
import type { CallRecord } from "./logger.js";

export function generateCostReport(outputDir: string): string {
  const lines = readFileSync(join(outputDir, "calls.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
  const calls: CallRecord[] = lines.map((l) => JSON.parse(l));

  if (calls.length === 0) return "# Cost Report\n\nNo API calls recorded.\n";

  const sections: string[] = ["# Cost Report\n"];

  // ---- Overall totals ----
  const totalCost = calls.reduce((s, c) => s + c.cost, 0);
  const totalTokens = calls.reduce((s, c) => s + c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output, 0);
  const failedCalls = calls.filter((c) => c.failed);
  const unknownCalls = calls.filter((c) => c.purpose === "unknown");

  sections.push(`## Summary\n`);
  sections.push(`- **Total cost:** $${totalCost.toFixed(6)}`);
  sections.push(`- **Total calls:** ${calls.length} (${failedCalls.length} failed, ${unknownCalls.length} unknown purpose)`);
  sections.push(`- **Total tokens:** ${totalTokens.toLocaleString()}`);
  sections.push("");

  // ---- Cost by purpose ----
  sections.push(`## Cost by purpose\n`);
  const byPurpose = groupBy(calls, (c) => c.purpose);
  sections.push("| Purpose | Calls | Input | Cache Read | Cache Write | Output | Web Searches | Total |");
  sections.push("|---------|------:|------:|-----------:|------------:|-------:|-------------:|------:|");
  for (const [purpose, group] of sortedEntries(byPurpose)) {
    const agg = aggregate(group);
    sections.push(`| ${purpose} | ${group.length} | $${agg.inputCost.toFixed(4)} | $${agg.cacheReadCost.toFixed(4)} | $${agg.cacheWriteCost.toFixed(4)} | $${agg.outputCost.toFixed(4)} | $${agg.searchCost.toFixed(4)} | **$${agg.totalCost.toFixed(4)}** |`);
  }
  sections.push("");

  // ---- Simulated person vs ZOH ----
  const personCalls = calls.filter((c) => c.purpose === "simulated_person");
  const zohCalls = calls.filter((c) => c.purpose !== "simulated_person");
  sections.push(`## Simulated person vs ZOH\n`);
  sections.push(`| Side | Calls | Cost |`);
  sections.push(`|------|------:|-----:|`);
  sections.push(`| Simulated person | ${personCalls.length} | $${personCalls.reduce((s, c) => s + c.cost, 0).toFixed(4)} |`);
  sections.push(`| ZOH (all other) | ${zohCalls.length} | $${zohCalls.reduce((s, c) => s + c.cost, 0).toFixed(4)} |`);
  sections.push("");

  // ---- Cost by day ----
  sections.push(`## Cost by day\n`);
  const byDay = groupBy(calls, (c) => c.simTime.slice(0, 10));
  sections.push("| Day | Calls | Input | Cache Read | Cache Write | Output | Total |");
  sections.push("|-----|------:|------:|-----------:|------------:|-------:|------:|");
  for (const [day, group] of sortedEntries(byDay)) {
    const agg = aggregate(group);
    sections.push(`| ${day} | ${group.length} | $${agg.inputCost.toFixed(4)} | $${agg.cacheReadCost.toFixed(4)} | $${agg.cacheWriteCost.toFixed(4)} | $${agg.outputCost.toFixed(4)} | **$${agg.totalCost.toFixed(4)}** |`);
  }
  sections.push("");

  // ---- Cost by model ----
  sections.push(`## Cost by model\n`);
  const byModel = groupBy(calls, (c) => c.model);
  sections.push("| Model | Calls | Input Tokens | Cache Read | Cache Write | Output Tokens | Cost |");
  sections.push("|-------|------:|-------------:|-----------:|------------:|--------------:|-----:|");
  for (const [model, group] of sortedEntries(byModel)) {
    const totals = group.reduce(
      (a, c) => ({ input: a.input + c.tokens.input, cacheRead: a.cacheRead + c.tokens.cacheRead, cacheWrite: a.cacheWrite + c.tokens.cacheWrite, output: a.output + c.tokens.output, cost: a.cost + c.cost }),
      { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 },
    );
    sections.push(`| ${model} | ${group.length} | ${totals.input.toLocaleString()} | ${totals.cacheRead.toLocaleString()} | ${totals.cacheWrite.toLocaleString()} | ${totals.output.toLocaleString()} | **$${totals.cost.toFixed(4)}** |`);
  }
  sections.push("");

  // ---- 20 most expensive calls ----
  sections.push(`## 20 most expensive calls\n`);
  const top20 = [...calls].sort((a, b) => b.cost - a.cost).slice(0, 20);
  sections.push("| # | ID | Purpose | Model | Input | Cache R | Cache W | Output | Cost | Duration |");
  sections.push("|---|-----|---------|-------|------:|--------:|--------:|-------:|-----:|---------:|");
  for (const [i, c] of top20.entries()) {
    sections.push(`| ${i + 1} | ${c.id} | ${c.purpose} | ${c.model} | ${c.tokens.input} | ${c.tokens.cacheRead} | ${c.tokens.cacheWrite} | ${c.tokens.output} | $${c.cost.toFixed(4)} | ${c.durationMs}ms |`);
  }
  sections.push("");

  // ---- Cost per reply / per planner run ----
  const replyCalls = calls.filter((c) => c.purpose === "reply");
  const plannerCalls = calls.filter((c) => c.purpose === "planner_judge" || c.purpose === "planner_designer");
  sections.push(`## Cost per reply and per planner run\n`);
  if (replyCalls.length > 0) {
    const replyCost = replyCalls.reduce((s, c) => s + c.cost, 0);
    sections.push(`- **Replies:** ${replyCalls.length} calls, $${replyCost.toFixed(4)} total, **$${(replyCost / replyCalls.length).toFixed(4)} average**`);
  } else {
    sections.push(`- **Replies:** none`);
  }
  if (plannerCalls.length > 0) {
    const plannerCost = plannerCalls.reduce((s, c) => s + c.cost, 0);
    sections.push(`- **Planner:** ${plannerCalls.length} calls, $${plannerCost.toFixed(4)} total, **$${(plannerCost / plannerCalls.length).toFixed(4)} average**`);
  } else {
    sections.push(`- **Planner:** none`);
  }
  sections.push("");

  // ---- What fills each prompt ----
  sections.push(`## What fills each prompt\n`);
  sections.push(`Average share of input tokens by category (estimated from message structure):\n`);
  const promptBreakdown = estimatePromptShares(calls.filter((c) => c.purpose !== "simulated_person" && !c.failed));
  sections.push("| Category | Avg Tokens | Avg Share |");
  sections.push("|----------|----------:|---------:|");
  for (const [category, { avgTokens, avgShare }] of Object.entries(promptBreakdown)) {
    sections.push(`| ${category} | ${Math.round(avgTokens).toLocaleString()} | ${(avgShare * 100).toFixed(1)}% |`);
  }
  sections.push("");

  // ---- Real-life estimate ----
  sections.push(`## Real-life estimate (5-minute cache expiry)\n`);
  sections.push(`*Cache reads expire after 5 minutes of SIM time. Expired cache reads are counted as cache writes.*\n`);
  const realLifeCost = estimateRealLifeCost(calls);
  sections.push(`- **Billed total (as above):** $${totalCost.toFixed(6)}`);
  sections.push(`- **Real-life estimate:** $${realLifeCost.toFixed(6)}`);
  sections.push(`- **Difference:** $${(realLifeCost - totalCost).toFixed(6)} (${((realLifeCost / totalCost - 1) * 100).toFixed(1)}% more)`);
  sections.push(`\n*This is an estimate. In production, cache behavior depends on traffic patterns.*`);
  sections.push("");

  // ---- Unknown calls ----
  if (unknownCalls.length > 0) {
    sections.push(`## Unknown-purpose calls\n`);
    for (const c of unknownCalls) {
      sections.push(`- ${c.id}: model=${c.model}, cost=$${c.cost.toFixed(4)}, duration=${c.durationMs}ms`);
    }
    sections.push("");
  }

  return sections.join("\n");
}

/** Verify that cost.md totals equal the sum of calls.jsonl. Returns null on match, error string on mismatch. */
export function verifyCostTotals(outputDir: string): string | null {
  const lines = readFileSync(join(outputDir, "calls.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
  const calls: CallRecord[] = lines.map((l) => JSON.parse(l));
  const jsonlTotal = calls.reduce((s, c) => s + c.cost, 0);

  const costMd = readFileSync(join(outputDir, "cost.md"), "utf-8");
  const totalMatch = costMd.match(/\*\*Total cost:\*\* \$([0-9.]+)/);
  if (!totalMatch) return "Could not find total cost in cost.md";

  const mdTotal = parseFloat(totalMatch[1]!);
  const diff = Math.abs(jsonlTotal - mdTotal);
  if (diff > 0.000001) {
    return `Totals mismatch: calls.jsonl=$${jsonlTotal.toFixed(6)}, cost.md=$${mdTotal.toFixed(6)}, diff=$${diff.toFixed(6)}`;
  }
  return null;
}

// ---- Helpers ----

interface AggCost {
  inputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  outputCost: number;
  searchCost: number;
  totalCost: number;
}

function aggregate(calls: CallRecord[]): AggCost {
  let inputCost = 0, cacheReadCost = 0, cacheWriteCost = 0, outputCost = 0, searchCost = 0;
  for (const c of calls) {
    const p = priceOf(c.model);
    inputCost += (c.tokens.input * p.input) / 1_000_000;
    cacheReadCost += (c.tokens.cacheRead * p.cacheRead) / 1_000_000;
    cacheWriteCost += (c.tokens.cacheWrite * 1.25 * p.input) / 1_000_000;
    outputCost += (c.tokens.output * p.output) / 1_000_000;
    searchCost += c.webSearches * 0.01;
  }
  return { inputCost, cacheReadCost, cacheWriteCost, outputCost, searchCost, totalCost: inputCost + cacheReadCost + cacheWriteCost + outputCost + searchCost };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(item);
  }
  return map;
}

function sortedEntries<T>(map: Map<string, T>): [string, T][] {
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/** Rough estimate of how much each category of content fills the prompt. */
function estimatePromptShares(calls: CallRecord[]): Record<string, { avgTokens: number; avgShare: number }> {
  const categories = { instructions: 0, tools: 0, memory: 0, accountability: 0, history: 0, tool_results: 0, other: 0 };
  let totalInput = 0;
  let counted = 0;

  for (const c of calls) {
    if (c.tokens.input === 0) continue;
    counted++;
    const total = c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite;
    totalInput += total;

    // Estimate based on message structure
    const system = JSON.stringify(c.request.system ?? "");
    const tools = JSON.stringify(c.request.tools ?? []);
    const messages = JSON.stringify(c.request.messages ?? []);
    const totalChars = system.length + tools.length + messages.length;
    if (totalChars === 0) continue;

    // System prompt → instructions + memory + accountability
    const systemShare = system.length / totalChars;
    // Rough split: memory/accountability keywords in system
    const memoryKeywords = /memory|page|entry|fact|note|daily|filed/gi;
    const accountKeywords = /commitment|rhythm|step|judgment|verdict|log|proof/gi;
    const memoryHits = (system.match(memoryKeywords) ?? []).length;
    const accountHits = (system.match(accountKeywords) ?? []).length;
    const keywordTotal = memoryHits + accountHits + 1;
    const memoryFraction = memoryHits / keywordTotal;
    const accountFraction = accountHits / keywordTotal;
    const instructionFraction = 1 - memoryFraction - accountFraction;

    categories.instructions += systemShare * instructionFraction * total;
    categories.memory += systemShare * memoryFraction * total;
    categories.accountability += systemShare * accountFraction * total;
    categories.tools += (tools.length / totalChars) * total;

    // Messages → history + tool_results
    const toolResultKeywords = /tool_result|"type":"tool_result"/g;
    const toolResultHits = (messages.match(toolResultKeywords) ?? []).length;
    const msgShare = messages.length / totalChars;
    const toolResultFraction = Math.min(0.5, toolResultHits * 0.1);
    categories.history += msgShare * (1 - toolResultFraction) * total;
    categories.tool_results += msgShare * toolResultFraction * total;
  }

  if (counted === 0) return {};

  const result: Record<string, { avgTokens: number; avgShare: number }> = {};
  for (const [cat, tokens] of Object.entries(categories)) {
    result[cat] = { avgTokens: tokens / counted, avgShare: totalInput > 0 ? tokens / totalInput : 0 };
  }
  return result;
}

/** Re-price calls as if cache reads expired after 5 minutes of SIM time. */
function estimateRealLifeCost(calls: CallRecord[]): number {
  const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes of SIM time
  // Track last call time per model to determine cache expiry
  const lastCallByModel = new Map<string, Date>();
  let total = 0;

  for (const c of calls) {
    const p = priceOf(c.model);
    const simTime = new Date(c.simTime);
    const lastCall = lastCallByModel.get(c.model);
    const cacheExpired = !lastCall || (simTime.getTime() - lastCall.getTime()) > CACHE_TTL_MS;
    lastCallByModel.set(c.model, simTime);

    if (cacheExpired && c.tokens.cacheRead > 0) {
      // Expired cache reads become cache writes (1.25x input price)
      total += (c.tokens.input * p.input + c.tokens.cacheRead * 1.25 * p.input + c.tokens.cacheWrite * 1.25 * p.input + c.tokens.output * p.output) / 1_000_000;
    } else {
      total += c.cost;
    }
    total += c.webSearches * 0.01;
  }

  return total;
}
