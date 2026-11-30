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
import { buildPortrait, readTexts, formatText, trackerHistory, pastEntries, formatNeeds, forgottenMessageIds } from "./portrait.js";
import { SCHEDULE_TOOLS } from "./tools.js";
import { addEntry, changeEntry, cancelEntry, addRule, changeRule, stopRule, activeRules, pendingEntries, entriesInRange, meetNeed, declineNeed, logEvent } from "./store.js";
import { writeBrief } from "./brief.js";
import { sensitiveCheck } from "../memory/v2-keeper.js";
import type { Logger } from "../pipeline/inbound.js";
import { getV2Entries, findV2Page } from "../memory/v2-store.js";
import { v2PageRef, v2EntryRef } from "../memory/v2-store.js";
import { messageRef } from "../memory/store.js";
import { getV2ForgetTopics } from "../memory/v2-store.js";
import { searchV2Memory } from "../memory/v2-keeper.js";
import { needsForDays } from "./needs.js";
import { addDays, localClock, parseLocalDateTime, serviceDate, weekdayOf } from "../time.js";
import { loadCurrentPlan } from "../coach/state.js";
import { localDate } from "../coach/state.js";

export const PLANNER_MAX_ROUNDS = 12;

/** Sonnet 5.5 cost per API response. usage.input already excludes cache reads/writes. */
export function plannerCost(usage: { input: number; cacheRead?: number; cacheWrite?: number; output: number }): number {
  return (
    usage.input * 3 / 1_000_000 +
    (usage.cacheRead ?? 0) * 0.3 / 1_000_000 +
    (usage.cacheWrite ?? 0) * 3.75 / 1_000_000 +
    usage.output * 15 / 1_000_000
  );
}

const PLANNER_INSTRUCTIONS = `You are the schedule planner for ZOH, a texting coach. Your job: understand this person's life and design the texts ZOH will send them over the coming days.

PRECEDENCE (always, in every decision):
**newest texts > tracker > memory > situation brief > the entry's own "why".**

YOUR PROCEDURE:
1. UNDERSTAND: Read what's going on this week. Open what looks important (a deadline, a person who keeps coming up). Use open_pages and search_memory to discover more.
2. WRITE THE SITUATION BRIEF: About 150 words, forward-looking ("This week: … Friday out late; trying to protect 7 am starts; main tension: late nights vs. mornings"). Every claim cites its source (a message ref m:, entry ref e:, or page ref p:). Daily summaries look back; the brief looks forward. Use write_brief.
3. MEET EVERY NEED from the rules: a wake-up entry inside each need's window, or decline_need with a reason for optional ones. Required needs MUST be met with an add_wakeup that includes rule_id and need_date. Read each rule's full guidance when writing its entry.
4. FIND MOMENTS NOBODY ASKED FOR: Scan the next 72 hours for events, transitions, deadlines. Look for clashes between areas (a late night vs. a morning habit, a trip vs. a step day). Name each one's kind: prepare, protect, follow up, connect, celebrate. Test each: would a great friend who knows everything about them text here? It cites a real fact, is well timed, and is useful or caring; never generic encouragement. Write each with purpose, why (citing refs), wrong_if.
5. THE SWEEP: For each pending entry in the next 72 hours, check whether last night's changes affect it. Keep, move, rewrite the purpose of, merge or cancel each, logging a line. Then: does anything in the changelog create a new moment, or clash with an entry that doesn't point at it?
6. ADJUST RULES where outcomes show it (e.g. check-ins answered better 20 min earlier), with a reason.
7. CRITIQUE: Read tomorrow's schedule as they'd receive it, as one sequence of texts. Too much, repetitive, missing something obvious? Fix it before finishing.

GOOD EXAMPLES:
- "Friday you're out late, let's adjust so we don't break morning habits" (protect)
- A debrief before a meeting they mentioned (prepare)

BAD EXAMPLE:
- "3rd day in a row up at 4 am, keep the streak going" — sent after they said they're out tonight. The entry ignored newer texts.

POINTERS: when you create an entry, its why should cite what it draws on: p: refs for memory pages, e: refs for memory entries, m: refs for messages. These are listed throughout the portrait. The pointers array links the entry to the sources it'll read fresh when it wakes up.

ZOH acts, it doesn't ask. Change entries and rules on your own, logging a one-line reason. Never ask the tester for permission.
Every entry needs: purpose (what it's for), why (citing pointers), wrong_if (what would make it wrong).
Every change needs a reason.

FORGOTTEN TOPICS: Never mention, cite, or allude to anything they asked to forget — not in the brief, not in any entry's purpose, why, or wrong_if, not even to say it's off-limits. Treat it as if it was never said.`;

export interface PlannerDeps {
  db: Db;
  log: Logger;
  model: ClaudeModel;
  checker: ClaudeModel;
  now: Date;
  trigger?: import("../db/schema.js").PlannerTrigger;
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
  const { db, log, model, checker, now, trigger } = deps;
  const runId = randomUUID().slice(0, 8);
  const date = serviceDate(now, tester);
  const tz = tester.timeZone;
  let totalCost = 0;
  let entriesCreated = 0;
  let entriesChanged = 0;

  // Build the portrait (cached across rounds)
  const portrait = await buildPortrait(db, tester, now);

  // Privacy: load forget topics and forgotten message IDs
  const forgetTopics = await getV2ForgetTopics(db, tester.id);
  const forgotten = await forgottenMessageIds(db, tester.id);

  // Note if memory is stale
  const memoryNote = tester.memoryV2Through && tester.memoryV2Through < addDays(date, -1)
    ? `\n\nNOTE: Memory is as of ${tester.memoryV2Through} (the last good night's pass). Texts and tracker are current.`
    : "";

  // Compute needs from rules for the next 3 days (the portrait shows the 7-day schedule)
  const testerRules = await activeRules(db, tester.id);
  const plan = tester.phase === "active" ? await loadCurrentPlan(db, tester, date) : undefined;
  const dates: string[] = [];
  for (let i = 0; i < 3; i++) dates.push(addDays(date, i));
  const needs = needsForDays(testerRules, plan, tester, dates);
  const needsText = formatNeeds(needs, tz);
  // Window lookup for the store's rule-window check
  const needWindowMap = new Map<string, { from: number; to: number }>();
  for (const n of needs) needWindowMap.set(`${n.ruleId}:${n.date}`, { from: n.windowFrom, to: n.windowTo });

  // Full guidance per rule for the user message
  const guidanceText = testerRules.length > 0
    ? `\nRULE GUIDANCE (use when writing entries for each rule):\n${testerRules.map((r) => `${r.id} "${r.title}":\n${r.guidance}`).join("\n\n")}`
    : "";

  // Build the system prompt with caching on the portrait
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: PLANNER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: portrait + memoryNote, cache_control: { type: "ephemeral" } },
  ];

  const claudeMessages: Anthropic.MessageParam[] = [
    { role: "user", content: `Today is ${weekdayOf(date)} ${date}. Plan the schedule for ${tester.name ?? "this person"}.\n\n${needsText}\n${guidanceText}\n\nFollow your 7-step procedure. Use tools to read more context, write the situation brief (use write_brief), then create schedule entries with add_wakeup. For each required need, include rule_id and need_date. For optional needs you skip, use decline_need.` },
  ];

  // Collect tools: schedule tools + discovery tools + decline_need + write_brief
  const discoveryTools: Anthropic.Tool[] = [
    { name: "open_pages", description: "Read memory pages in full (p: refs). Shows every entry with its e: ref.", input_schema: { type: "object", properties: { pages: { type: "array", items: { type: "string" } } }, required: ["pages"] } },
    { name: "search_memory", description: "Search the person's memory.", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
    { name: "read_texts", description: "Read texts between two dates in the tester's local time (YYYY-MM-DDTHH:MM). Shows m: refs and local timestamps.", input_schema: { type: "object", properties: { from: { type: "string", description: "Start in tester's local time: YYYY-MM-DDTHH:MM" }, to: { type: "string", description: "End in tester's local time: YYYY-MM-DDTHH:MM" } }, required: ["from", "to"] } },
    { name: "tracker_history", description: "Step day history for the last N days.", input_schema: { type: "object", properties: { days: { type: "number" } }, required: ["days"] } },
    { name: "past_entries", description: "Past schedule entries for the last N days.", input_schema: { type: "object", properties: { days: { type: "number" } }, required: ["days"] } },
    { name: "write_brief", description: "Write the situation brief. About 150 words, forward-looking, every claim citing its source ref. This is step 2 of your procedure.", input_schema: { type: "object", properties: { brief: { type: "string", description: "The brief text (~150 words)" }, refs: { type: "object", description: "What each claim cites: { 'claim summary': 'source ref (m:/e:/p:)' }" } }, required: ["brief", "refs"] } },
    { name: "decline_need", description: "Decline one or more optional needs. Pass a single need's fields, or an `items` array for a batch.", input_schema: { type: "object", properties: { items: { type: "array", description: "Batch: array of {rule_id, date, reason}.", items: { type: "object", properties: { rule_id: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" }, reason: { type: "string" } }, required: ["rule_id", "date", "reason"] } }, rule_id: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" }, reason: { type: "string" } } } },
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

    // Track cost (Sonnet 5.5: $3/M input, $0.30/M cache read, $3.75/M cache write, $15/M output)
    // usage.input already excludes cache reads and writes.
    if (response.usage) {
      totalCost += plannerCost(response.usage);
    }

    const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (calls.length === 0 || last) break;

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const result = await handlePlannerTool(db, tester, call.name, call.input as Record<string, unknown>, now, checker, runId, needWindowMap, forgetTopics, forgotten, trigger);
      if (call.name === "write_brief") briefText = (call.input as Record<string, string>).brief ?? "";
      if (call.name === "add_wakeup" && typeof result === "string") entriesCreated += (result.match(/^Created /gm) ?? []).length;
      if (call.name === "change_wakeup" || call.name === "cancel_wakeup") entriesChanged++;
      results.push({ type: "tool_result", tool_use_id: call.id, content: typeof result === "string" ? result : JSON.stringify(result) });
    }
    claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
    claudeMessages.push({ role: "user", content: results });
  }

  // Save cost on the brief
  if (briefText) {
    // Update the latest brief with the cost
    const { plannerBriefs } = await import("../db/schema.js");
    const { desc, eq } = await import("drizzle-orm");
    await db.update(plannerBriefs)
      .set({ costUsd: totalCost.toFixed(4) })
      .where(eq(plannerBriefs.runId, runId));
  }

  log.info({ tester: tester.id, runId, rounds: Math.floor(claudeMessages.length / 2), entriesCreated, entriesChanged, costUsd: totalCost.toFixed(4) }, "Planner run complete");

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
  needWindowMap: Map<string, { from: number; to: number }>,
  forgetTopics: string[],
  forgotten: string[],
  trigger?: import("../db/schema.js").PlannerTrigger,
): Promise<string> {
  const tz = tester.timeZone;
  switch (name) {
    case "open_pages": {
      const pages = input.pages as string[] | undefined;
      if (!pages?.length) return "No pages specified.";
      const out: string[] = [];
      for (const ref of pages) {
        const page = await findV2Page(db, tester.id, ref);
        if (!page) { out.push(`${ref}: no such page`); continue; }
        const entries = await getV2Entries(db, page.id);
        const header = `${v2PageRef(page.id)} ${page.title} (${page.kind})${page.about ? `\n${page.about}` : ""}`;
        const entryLines = entries.map((e) => `  ${v2EntryRef(e.id)} [${e.type}/${e.status}] ${e.text}${e.when ? ` (${e.when})` : ""}`);
        out.push(`${header}\n${entryLines.join("\n")}`);
      }
      return out.join("\n\n");
    }
    case "search_memory": {
      const query = input.query as string;
      if (!query) return "No query specified.";
      const results = await searchV2Memory(db, tester, query, 10);
      if (results.length === 0) return "No results.";
      return results.map((r) => `${r.ref} ${r.text} (on ${r.where})`).join("\n");
    }
    case "read_texts": {
      const from = parseLocalDateTime(input.from as string, tz);
      const to = parseLocalDateTime(input.to as string, tz);
      const texts = await readTexts(db, tester, from, to, now, forgotten);
      if (texts.length === 0) return "No texts in that range.";
      return texts.map((t) => formatText(t, tester)).join("\n");
    }
    case "tracker_history": {
      const days = (input.days as number) ?? 14;
      const rows = await trackerHistory(db, tester, days, now);
      if (rows.length === 0) return "No step days in that range.";
      return rows.map((r) => `${r.date} ${weekdayOf(r.date)}: ${r.status ?? "open"}${r.step ? ` "${r.step}"` : ""}${r.reflection ? ` — ${r.reflection}` : ""}`).join("\n");
    }
    case "past_entries": {
      const days = (input.days as number) ?? 14;
      const rows = await pastEntries(db, tester, days, now);
      if (rows.length === 0) return "No past entries in that range.";
      return rows.map((e) => `${e.id} ${localStamp(e.dueAt, tz)} [${e.status}] ${e.purpose}${e.outcome ? ` → ${e.outcome}` : ""}`).join("\n");
    }
    case "write_brief": {
      const brief = input.brief as string;
      const refs = (input.refs as Record<string, string>) ?? {};
      // Sensitive check with forget topics
      const rejection = await sensitiveCheck(checker, brief, forgetTopics);
      if (rejection) return `Brief rejected by sensitive check: ${rejection}. Rewrite without sensitive details.`;
      await writeBrief(db, { testerId: tester.id, brief, refs, runId, trigger, at: now });
      return `Brief saved (${brief.split(/\s+/).length} words).`;
    }
    case "decline_need": {
      const items = (input.items as { rule_id: string; date: string; reason: string }[]) ?? [{ rule_id: input.rule_id as string, date: input.date as string, reason: input.reason as string }];
      const out: string[] = [];
      for (const item of items) {
        if (!item.reason?.trim()) { out.push(`Error: a reason is required for ${item.date}`); continue; }
        await declineNeed(db, item.rule_id, tester.id, item.date, item.reason);
        out.push(`Declined ${item.date}: ${item.reason}`);
      }
      return out.join("\n");
    }
    case "list_schedule": {
      const days = (input.days as number) ?? 7;
      const until = new Date(now.getTime() + days * 24 * 60 * 60_000);
      const entries = await entriesInRange(db, tester.id, now, until);
      if (entries.length === 0) return "No entries in that range.";
      return entries.map((e) => `${e.id} ${localStamp(e.dueAt, tz)} [${e.status}] ${e.purpose} (why: ${e.why}${e.wrongIf ? `; wrong_if: ${e.wrongIf}` : ""})`).join("\n");
    }
    case "add_wakeup": {
      type WakeupInput = Record<string, unknown>;
      const items: WakeupInput[] = (input.entries as WakeupInput[]) ?? [input];
      const out: string[] = [];
      for (const item of items) {
        // Sensitive check on purpose/why/wrong_if before saving
        const entryText = [item.purpose, item.why, item.wrong_if].filter(Boolean).join(" ");
        const entryRejection = await sensitiveCheck(checker, entryText, forgetTopics);
        if (entryRejection) { out.push(`Error: entry rejected by sensitive check: ${entryRejection}. Rewrite without sensitive details.`); continue; }
        const ruleId = item.rule_id as string | undefined;
        const needDate = item.need_date as string | undefined;
        const ruleWindow = ruleId && needDate ? needWindowMap.get(`${ruleId}:${needDate}`) : undefined;
        const result = await addEntry(db, {
          testerId: tester.id,
          dueAt: parseLocalDateTime(item.due_at as string, tz),
          tooLateAt: item.too_late_at ? parseLocalDateTime(item.too_late_at as string, tz) : undefined,
          purpose: item.purpose as string,
          why: item.why as string,
          wrongIf: item.wrong_if as string | undefined,
          ruleId,
          needDate,
          ruleWindow,
          createdBy: "planner",
          pointers: item.pointers as { kind: "memory_entry" | "memory_page" | "message" | "plan" | "goal"; ref: string }[] | undefined,
          reason: (item.reason as string) ?? "planner run",
          timeZone: tz,
          now,
        });
        if ("ok" in result && !result.ok) { out.push(`Error: ${result.error}`); continue; }
        const r = result as { entry: { id: string }; warnings: string[] };
        const warn = r.warnings.length ? ` (${r.warnings.join("; ")})` : "";
        out.push(`Created ${r.entry.id}${warn}`);
      }
      return out.join("\n");
    }
    case "change_wakeup": {
      const entryId = input.entry_id as string;
      const result = await changeEntry(db, {
        entryId,
        dueAt: input.due_at ? parseLocalDateTime(input.due_at as string, tz) : undefined,
        tooLateAt: input.too_late_at ? parseLocalDateTime(input.too_late_at as string, tz) : undefined,
        purpose: input.purpose as string | undefined,
        why: input.why as string | undefined,
        wrongIf: input.wrong_if as string | undefined,
        reason: input.reason as string,
        by: "planner",
        now,
      });
      if (!result.ok) return `Error: ${result.error}`;
      return `Changed entry ${entryId}.`;
    }
    case "cancel_wakeup": {
      const entryId = input.entry_id as string;
      const result = await cancelEntry(db, entryId, input.reason as string, "planner", now);
      if (!result.ok) return `Error: ${result.error}`;
      return `Cancelled entry ${entryId}.`;
    }
    case "list_rules": {
      const r = await activeRules(db, tester.id);
      if (r.length === 0) return "No active rules.";
      return r.map((rule) => {
        const days = typeof rule.days === "string" ? rule.days : (rule.days as string[]).join("/");
        const win = rule.window as { from: string; to: string };
        return `${rule.id} "${rule.title}" (${rule.required ? "required" : "optional"}, ${days}, window ${win.from}→${win.to}, customized: ${rule.customized})\n  ${rule.guidance}`;
      }).join("\n");
    }
    case "add_rule": {
      const result = await addRule(db, {
        testerId: tester.id,
        title: input.title as string,
        guidance: input.guidance as string,
        days: input.days as string | string[],
        window: input.window as { from: string; to: string },
        required: (input.required as boolean) ?? false,
        sourceMessageId: input.source_message_id as string | undefined,
        reason: input.reason as string,
        by: "planner",
        now,
      });
      if (!result.ok) return `Error: ${result.error}`;
      return `Rule created: ${result.ruleId}`;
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

function localStamp(at: Date, tz: string): string {
  const d = localDate(at, tz);
  const dow = weekdayOf(d).slice(0, 3);
  const time = localClock(at, tz);
  return `${dow} ${d} ${time}`;
}
