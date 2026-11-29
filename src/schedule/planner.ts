/**
 * #261: the nightly planner agent. Runs right after the v2 memory pass for each v2 tester.
 * Sonnet 5.5 with extended thinking, prompt caching on the portrait.
 * Up to 12 rounds (a limit, not a target). Cost logged per run.
 *
 * The seven-step procedure:
 * 1. Understand: read what's going on this week
 * 2. Write the situation brief (~150 words, forward-looking)
 * 3. Meet every need from the rules
 * 4. Find moments nobody asked for (clashes, deadlines, transitions)
 * 5. The sweep (driven by what changed overnight)
 * 6. Adjust rules where outcomes show it
 * 7. Critique: read tomorrow's schedule as they'd receive it
 */

import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import type { Tester } from "../db/schema.js";
import { buildPortrait, readTexts, trackerHistory, pastEntries } from "./portrait.js";
import { SCHEDULE_TOOLS } from "./tools.js";
import { addEntry, changeEntry, cancelEntry, changeRule, stopRule, activeRules, pendingEntries, meetNeed, declineNeed } from "./store.js";
import { writeBrief, currentBrief } from "./brief.js";
import { sensitiveCheck } from "../memory/v2-keeper.js";
import type { Logger } from "../pipeline/inbound.js";
import { getV2Pages, getV2Entries, getV2OpenDated, findV2Page } from "../memory/v2-store.js";
import { searchMemory } from "../memory/store.js";
import { needsForDays } from "./needs.js";
import { addDays, serviceDate } from "../time.js";

export const PLANNER_MAX_ROUNDS = 12;

const PLANNER_INSTRUCTIONS = `You are the schedule planner for ZOH, a texting coach. Your job: understand this person's life and design the texts ZOH will send them over the coming days.

PRECEDENCE (always, in every decision):
**newest texts > tracker > memory > situation brief > the entry's own "why".**

YOUR PROCEDURE:
1. UNDERSTAND: Read what's going on this week. Open what looks important (a deadline, a person who keeps coming up). Use open_pages and search_memory to discover more.
2. WRITE THE SITUATION BRIEF: About 150 words, forward-looking ("This week: … Friday out late; trying to protect 7 am starts; main tension: late nights vs. mornings"). Every claim cites its source (a message ref, entry ref, or page ref). Daily summaries look back; the brief looks forward.
3. MEET EVERY NEED from the rules: a wake-up entry inside each need's window, or a declined reason for optional ones. Required needs must be met.
4. FIND MOMENTS NOBODY ASKED FOR: Scan the next 72 hours for events, transitions, deadlines. Look for clashes between areas (a late night vs. a morning habit, a trip vs. a step day, a stressful deadline vs. an ambitious plan). Name each one's kind: prepare, protect, follow up, connect, celebrate. Test each: would a great friend who knows everything about them text here? It cites a real fact, is well timed, and is useful or caring; never generic encouragement. Write each with purpose, why, wrong_if.
5. THE SWEEP: For each pending entry in the next 72 hours, check whether last night's changes affect it. Keep, move, rewrite the purpose of, merge or cancel each, logging a line. Then: does anything in the changelog create a new moment, or clash with an entry that doesn't point at it?
6. ADJUST RULES where outcomes show it (e.g. check-ins answered better 20 min earlier), with a reason.
7. CRITIQUE: Read tomorrow's schedule as they'd receive it, as one sequence of texts. Too much, repetitive, missing something obvious? Fix it before finishing.

GOOD EXAMPLES:
- "Friday you're out late, let's adjust so we don't break morning habits" (protect)
- A debrief before a meeting they mentioned (prepare)

BAD EXAMPLE:
- "3rd day in a row up at 4 am, keep the streak going" — sent after they said they're out tonight. The entry ignored newer texts.

ZOH acts, it doesn't ask. Change entries and rules on your own, logging a one-line reason. Never ask the tester for permission.
Every entry needs: purpose (what it's for), why (citing pointers), wrong_if (what would make it wrong).
Every change needs a reason.`;

export interface PlannerDeps {
  db: Db;
  log: Logger;
  model: ClaudeModel;
  checker: ClaudeModel;
  now: Date;
}

export interface PlannerResult {
  briefText: string;
  entriesCreated: number;
  entriesChanged: number;
  rounds: number;
  costUsd: number;
}

/** Run the planner for one tester. */
export async function runPlanner(
  deps: PlannerDeps,
  tester: Tester,
): Promise<PlannerResult> {
  const { db, log, model, checker, now } = deps;
  const runId = randomUUID().slice(0, 8);
  const date = serviceDate(now, tester);
  let totalCost = 0;
  let entriesCreated = 0;
  let entriesChanged = 0;

  // Build the portrait (cached across rounds)
  const portrait = await buildPortrait(db, tester, now);

  // Note if memory is stale
  const memoryNote = tester.memoryV2Through && tester.memoryV2Through < addDays(date, -1)
    ? `\n\nNOTE: Memory is as of ${tester.memoryV2Through} (the last good night's pass). Texts and tracker are current.`
    : "";

  // Load rules and compute needs for the next 7 days
  const testerRules = await activeRules(db, tester.id);
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) dates.push(addDays(date, i));

  // Build the system prompt with caching on the portrait
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: PLANNER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: portrait + memoryNote, cache_control: { type: "ephemeral" } },
  ];

  // Build the needs summary for the user message
  const needsSummary = testerRules.length > 0
    ? `\nNEEDS TO MEET:\n${testerRules.map((r) => `- ${r.title} (${r.required ? "required" : "optional"}, ${typeof r.days === "string" ? r.days : (r.days as string[]).join("/")})`).join("\n")}`
    : "";

  const claudeMessages: Anthropic.MessageParam[] = [
    { role: "user", content: `Today is ${date}. Plan the schedule for ${tester.name ?? "this person"}.${needsSummary}\n\nFollow your 7-step procedure. Use tools to read more context, write the situation brief (output it as text), then create schedule entries.` },
  ];

  // Collect tools: schedule tools + discovery tools
  const discoveryTools: Anthropic.Tool[] = [
    { name: "open_pages", description: "Read memory pages in full (p: refs).", input_schema: { type: "object", properties: { pages: { type: "array", items: { type: "string" } } }, required: ["pages"] } },
    { name: "search_memory", description: "Search the person's memory.", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
    { name: "read_texts", description: "Read texts between two dates (ISO).", input_schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] } },
    { name: "tracker_history", description: "Step day history for the last N days.", input_schema: { type: "object", properties: { days: { type: "number" } }, required: ["days"] } },
    { name: "past_entries", description: "Past schedule entries for the last N days.", input_schema: { type: "object", properties: { days: { type: "number" } }, required: ["days"] } },
    { name: "write_brief", description: "Write the situation brief. About 150 words, forward-looking, every claim citing its source. This is step 2 of your procedure.", input_schema: { type: "object", properties: { brief: { type: "string", description: "The brief text (~150 words)" }, refs: { type: "object", description: "What each claim cites: { claim: source_ref }" } }, required: ["brief", "refs"] } },
  ];
  const tools = [...discoveryTools, ...SCHEDULE_TOOLS];

  let briefText = "";

  for (let round = 1; round <= PLANNER_MAX_ROUNDS; round++) {
    const last = round === PLANNER_MAX_ROUNDS;
    const response = await model.create({
      system,
      messages: claudeMessages,
      tools,
      toolChoice: last ? "none" : "auto",
    });

    // Track cost (Sonnet 5.5: $3/M input, $15/M output; cached input at $0.30/M)
    if (response.usage) {
      const freshInput = response.usage.input - (response.usage.cacheRead ?? 0);
      const inputCost = freshInput * 3 / 1_000_000 + (response.usage.cacheRead ?? 0) * 0.3 / 1_000_000;
      const outputCost = response.usage.output * 15 / 1_000_000;
      totalCost += inputCost + outputCost;
    }

    const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (calls.length === 0 || last) break;

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const result = await handlePlannerTool(db, tester, call.name, call.input as Record<string, unknown>, now, checker, runId);
      if (call.name === "write_brief") briefText = (call.input as Record<string, string>).brief ?? "";
      if (call.name === "add_wakeup" && typeof result === "string" && result.startsWith("Created")) entriesCreated++;
      if (call.name === "change_wakeup" || call.name === "cancel_wakeup") entriesChanged++;
      results.push({ type: "tool_result", tool_use_id: call.id, content: typeof result === "string" ? result : JSON.stringify(result) });
    }
    claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
    claudeMessages.push({ role: "user", content: results });
  }

  log.info({ tester: tester.id, runId, rounds: claudeMessages.length, entriesCreated, entriesChanged, costUsd: totalCost.toFixed(4) }, "Planner run complete");

  return { briefText, entriesCreated, entriesChanged, rounds: Math.floor(claudeMessages.length / 2), costUsd: totalCost };
}

/** Handle one planner tool call. Returns a string result for the model. */
async function handlePlannerTool(
  db: Db,
  tester: Tester,
  name: string,
  input: Record<string, unknown>,
  now: Date,
  checker: ClaudeModel,
  runId: string,
): Promise<string> {
  switch (name) {
    case "open_pages": {
      const pages = input.pages as string[] | undefined;
      if (!pages?.length) return "No pages specified.";
      const out: string[] = [];
      for (const ref of pages) {
        const page = await findV2Page(db, tester.id, ref);
        if (!page) { out.push(`${ref}: no such page`); continue; }
        const entries = await getV2Entries(db, page.id);
        out.push(`${page.title} (${page.kind}):\n${page.about}\n${entries.map((e) => `- [${e.type}/${e.status}] ${e.text}`).join("\n")}`);
      }
      return out.join("\n\n");
    }
    case "search_memory": {
      const query = input.query as string;
      if (!query) return "No query specified.";
      const results = await searchMemory(db, tester, query);
      if (results.length === 0) return "No results.";
      return results.map((r) => `${r.text} (on ${r.where})`).join("\n");
    }
    case "read_texts": {
      const from = new Date(input.from as string);
      const to = new Date(input.to as string);
      const texts = await readTexts(db, tester, from, to, now);
      if (texts.length === 0) return "No texts in that range.";
      return texts.map((t) => `[${t.direction === "inbound" ? tester.name ?? "them" : "ZOH"}] ${t.content ?? "(media)"}`).join("\n");
    }
    case "tracker_history": {
      const days = (input.days as number) ?? 14;
      const rows = await trackerHistory(db, tester, days, now);
      if (rows.length === 0) return "No step days in that range.";
      return rows.map((r) => `${r.date}: ${r.status ?? "open"}${r.step ? ` "${r.step}"` : ""}${r.reflection ? ` — ${r.reflection}` : ""}`).join("\n");
    }
    case "past_entries": {
      const days = (input.days as number) ?? 14;
      const rows = await pastEntries(db, tester, days, now);
      if (rows.length === 0) return "No past entries in that range.";
      return rows.map((e) => `${e.dueAt.toISOString()} [${e.status}] ${e.purpose}${e.outcome ? ` → ${e.outcome}` : ""}`).join("\n");
    }
    case "write_brief": {
      const brief = input.brief as string;
      const refs = (input.refs as Record<string, string>) ?? {};
      // Sensitive check
      const rejection = await sensitiveCheck(checker, brief, []);
      if (rejection) return `Brief rejected by sensitive check: ${rejection}. Rewrite without sensitive details.`;
      await writeBrief(db, { testerId: tester.id, brief, refs, runId, at: now });
      return `Brief saved (${brief.split(/\s+/).length} words).`;
    }
    case "list_schedule": {
      const days = (input.days as number) ?? 7;
      const until = new Date(now.getTime() + days * 24 * 60 * 60_000);
      const { entriesInRange } = await import("./store.js");
      const entries = await entriesInRange(db, tester.id, now, until);
      if (entries.length === 0) return "No entries in that range.";
      return entries.map((e) => `${e.id.slice(0, 8)} ${e.dueAt.toISOString()} [${e.status}] ${e.purpose} (why: ${e.why})`).join("\n");
    }
    case "add_wakeup": {
      const result = await addEntry(db, {
        testerId: tester.id,
        dueAt: new Date(input.due_at as string),
        tooLateAt: input.too_late_at ? new Date(input.too_late_at as string) : undefined,
        purpose: input.purpose as string,
        why: input.why as string,
        wrongIf: input.wrong_if as string | undefined,
        ruleId: input.rule_id as string | undefined,
        createdBy: "planner",
        pointers: input.pointers as { kind: "memory_entry" | "memory_page" | "message" | "plan" | "goal"; ref: string }[] | undefined,
        reason: input.reason as string,
        now,
      });
      if ("ok" in result && !result.ok) return `Error: ${result.error}`;
      const r = result as { entry: { id: string }; warnings: string[] };
      const warn = r.warnings.length ? ` (${r.warnings.join("; ")})` : "";
      return `Created entry ${r.entry.id.slice(0, 8)}${warn}`;
    }
    case "change_wakeup": {
      const result = await changeEntry(db, {
        entryId: input.entry_id as string,
        dueAt: input.due_at ? new Date(input.due_at as string) : undefined,
        tooLateAt: input.too_late_at ? new Date(input.too_late_at as string) : undefined,
        purpose: input.purpose as string | undefined,
        why: input.why as string | undefined,
        wrongIf: input.wrong_if as string | undefined,
        reason: input.reason as string,
        by: "planner",
        now,
      });
      if (!result.ok) return `Error: ${result.error}`;
      return "Changed.";
    }
    case "cancel_wakeup": {
      const result = await cancelEntry(db, input.entry_id as string, input.reason as string, "planner", now);
      if (!result.ok) return `Error: ${result.error}`;
      return "Cancelled.";
    }
    case "list_rules": {
      const r = await activeRules(db, tester.id);
      if (r.length === 0) return "No active rules.";
      return r.map((rule) => `${rule.id.slice(0, 8)} "${rule.title}" (${rule.required ? "required" : "optional"}, ${typeof rule.days === "string" ? rule.days : (rule.days as string[]).join("/")}, customized: ${rule.customized})`).join("\n");
    }
    case "add_rule": {
      const { rules: rulesTable } = await import("../db/schema.js");
      const [rule] = await db.insert(rulesTable).values({
        testerId: tester.id,
        title: input.title as string,
        guidance: input.guidance as string,
        days: input.days as string | string[],
        window: input.window as { from: string; to: string },
        required: (input.required as boolean) ?? false,
        phase: "active",
        active: true,
        customized: true,
        sourceMessageId: input.source_message_id as string | undefined ?? null,
      }).returning();
      const { logEvent } = await import("./store.js");
      await logEvent(db, { ruleId: rule!.id, at: now, kind: "created", by: "planner", note: input.reason as string });
      return `Rule created: ${rule!.id.slice(0, 8)} "${rule!.title}"`;
    }
    case "change_rule": {
      const result = await changeRule(db, {
        ruleId: input.rule_id as string,
        title: input.title as string | undefined,
        guidance: input.guidance as string | undefined,
        days: input.days as string | string[] | undefined,
        window: input.window as { from: string; to: string } | undefined,
        required: input.required as boolean | undefined,
        active: input.active as boolean | undefined,
        reason: input.reason as string,
        by: "planner",
        now,
      });
      if (!result.ok) return `Error: ${result.error}`;
      return "Rule changed.";
    }
    case "stop_rule": {
      const result = await stopRule(db, input.rule_id as string, input.reason as string, "planner", now);
      if (!result.ok) return `Error: ${result.error}`;
      return "Rule stopped.";
    }
    default:
      return `Unknown tool: ${name}`;
  }
}

