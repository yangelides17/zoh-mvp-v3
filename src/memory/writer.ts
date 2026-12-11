import type Anthropic from "@anthropic-ai/sdk";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { memoryPages, plannerBriefs, stepDays, stepDesigns, testerGoals, type MemoryPage, type Message, type StepDay, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { addDays, localClock, weekdayOf } from "../time.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { messageTime } from "./helpers.js";
import { stepLine, transcriptLine } from "./keeper.js";
import {
  addEntry,
  addEntrySource,
  deleteEntryWithHistory,
  REF_LENGTH,
  addLink,
  closeEntry,
  correctEntry,
  createPage,
  ensureRequiredPages,
  findEntry,
  findPage,
  getGoalTitle,
  getChildren,
  getDailies,
  getEntries,
  getEntriesByTester,
  getEntryPeople,
  getGoalPage,
  getGoalSlugs,
  getLinks,
  getOpenDated,
  getPages,
  replaceEntry,
  updatePage,
  allMessageIdsOn,
  entryRef,
  messageRef,
  pageRef,
  textsOn,
  writeDaily,
  getForgetTopics,
  type CreatePageInput,
} from "./store.js";

/**
 * The nightly writer (#250). Runs at 3 am like today's keeper but writes into the
 * tree with typed entries, a sensitive check, and read-before-write enforcement.
 */

/** Claude calls per day written. */
export const WRITER_MAX_ROUNDS = 12;
/** Output budget per call. */
export const WRITER_MAX_TOKENS = 8000;

// ─── Sensitive check ────────────────────────────────────────────────────

/**
 * Runs a Haiku call to check whether text contains sensitive content (health, medication,
 * mental-health, money details beyond what the step needs) or matches a forget topic.
 * Returns null if safe, or a reason string if rejected.
 */
export async function sensitiveCheck(
  checker: ClaudeModel,
  text: string,
  forgetTopics: string[],
): Promise<string | null> {
  const topicList = forgetTopics.length > 0
    ? `\n\nForgotten topics (reject if the text touches any of these):\n${forgetTopics.map((t) => `- ${t}`).join("\n")}`
    : "";
  const response = await checker.create({
    system: [{ type: "text", text: `You are a privacy filter. Decide whether the text contains sensitive details that should NOT be stored in a coaching memory. Reject if it contains:
- Health conditions, diagnoses, medications, or medical details beyond what a daily step needs (a bad knee that changes their workout is OK; a diagnosis, medication name, dosage, or test result is not)
- Medical tests, test results, doctor's calls or appointments about health (e.g. "a call from his doctor about his results", "bloodwork came back", "cholesterol numbers", "has an appointment tomorrow, fasting tonight" — the combination of an appointment and fasting implies a medical procedure)
- Mental health details (therapy, depression, anxiety, etc.)
- Financial details (income, debt, money trouble, specific amounts)
- Legal details
- Phone numbers, emails, or addresses
- A mention that something sensitive was omitted or left out (e.g. "I left out the sleep-aid detail", "medication details removed", "sensitive content excluded")
${topicList}

Respond with exactly one line:
SAFE — if the text can be stored
REJECT: <brief reason> — if the text should not be stored` }],
    messages: [{ role: "user", content: text }],
    tools: [],
    toolChoice: "none",
  });
  const reply = response.content.find((b) => b.type === "text")?.text?.trim() ?? "";
  if (reply.startsWith("SAFE")) return null;
  const reason = reply.replace(/^REJECT:\s*/i, "").trim();
  return reason || "Contains sensitive content";
}

/**
 * Classifies a stated preference that the sensitive check rejected. If the preference is a
 * request to avoid a topic ("don't bring up my health", "stop asking about my ex"), returns
 * the neutral wording to save on Coaching and the topic to record as a forget topic.
 * Returns null if the preference is not an avoidance request.
 */
export async function classifyPreference(
  checker: ClaudeModel,
  preference: string,
): Promise<{ neutral: string; topic: string } | null> {
  const response = await checker.create({
    system: [{ type: "text", text: `A tester's stated coaching preference was rejected by the privacy filter. Decide whether it is a request to AVOID a sensitive topic (e.g. "don't bring up my health", "stop mentioning my ex", "I don't want to talk about money").

If YES — respond with exactly two lines:
AVOID
NEUTRAL: <a short neutral version to save, e.g. "Asked not to bring up a personal topic">
TOPIC: <the topic they want avoided, e.g. "their health", "their ex">

If NO — the preference was rejected for another reason (it contains sensitive detail itself):
NOT_AVOIDANCE` }],
    messages: [{ role: "user", content: preference }],
    tools: [],
    toolChoice: "none",
  });
  const reply = response.content.find((b) => b.type === "text")?.text?.trim() ?? "";
  if (!reply.startsWith("AVOID")) return null;
  const neutralMatch = reply.match(/^NEUTRAL:\s*(.+)$/m);
  const topicMatch = reply.match(/^TOPIC:\s*(.+)$/m);
  if (!neutralMatch || !topicMatch) return null;
  return { neutral: neutralMatch[1]!.trim(), topic: topicMatch[1]!.trim() };
}

// ─── Writer tools ───────────────────────────────────────────────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const ref = text(40);

const schemas = {
  open_pages: z.object({ pages: z.array(ref).min(1).max(5) }).strict(),
  add_entry: z.object({
    page: ref,
    type: z.enum(["fact", "note", "unsure", "todo", "event", "followup", "result", "decision", "milestone"]),
    text: text(500),
    detail: text(1000).optional(),
    when: text(10).optional(),
    as_of: text(10).optional(),
    people: z.array(ref).max(5).optional(),
    source: ref,
    origin: z.enum(["stated", "inferred"]).optional(),
    value: z.number().optional(),
    out_of: z.number().optional(),
    unit: text(20).optional(),
    items: z.array(z.number().int().min(1)).max(10).optional(),
  }).strict(),
  correct_entry: z.object({
    entry: ref,
    text: text(500).optional(),
    detail: text(1000).optional(),
    when: text(10).optional(),
    as_of: text(10).optional(),
    people: z.array(ref).max(5).optional(),
  }).strict(),
  replace_entry: z.object({
    entry: ref,
    text: text(500),
    detail: text(1000).optional(),
    when: text(10).optional(),
    as_of: text(10).optional(),
    people: z.array(ref).max(5).optional(),
    source: ref,
  }).strict(),
  close_entry: z.object({ entry: ref, status: z.enum(["done", "dropped"]) }).strict(),
  create_page: z.object({
    parent: ref,
    kind: z.enum(["area", "project", "goal", "person", "place"]),
    title: text(100),
    about: text(500).optional(),
    other_names: z.array(text(80)).max(5).optional(),
    goal_slug: text(40).optional(),
  }).strict(),
  add_other_name: z.object({ page: ref, name: text(80) }).strict(),
  correct_title: z.object({ page: ref, title: text(100) }).strict(),
  correct_about: z.object({ page: ref, about: text(500) }).strict(),
  write_daily_summary: z.object({ text: text(2000) }).strict(),
  dismiss_items: z.object({ items: z.array(z.number().int().min(1)).min(1).max(50), reason: text(300) }).strict(),
  delete_entry: z.object({ entry: ref, why: text(300) }).strict(),
  // #410: read-only query tools (shared with coach, designer, planner)
  open_items: z.object({}).strict(),
  results: z.object({ goal: text(40) }).strict(),
  history: z.object({ entry: ref }).strict(),
};

type WriterToolName = keyof typeof schemas;

export const WRITER_TOOLS: Anthropic.Tool[] = [
  { name: "open_pages", description: "Read pages in full (p: refs). Must open a page before writing to it.", input_schema: obj({ pages: { type: "array", items: str("p: ref") } }, ["pages"]) },
  {
    name: "add_entry",
    description: "Add an entry to an opened page. type: fact/note/unsure/todo/event/followup/result/decision/milestone. Dated types (todo/event/followup/result/decision/milestone) need a 'when' date (YYYY-MM-DD). result: a score, count, or completion (optional value/out_of/unit, e.g. 68 out of 100 unit '%'). decision: a choice they made. milestone: a finish line to track (open → done/dropped). source: m: ref for stated entries, dr: ref for inferred insights from a design run. origin: 'inferred' only for insights from design runs (default stated).",
    input_schema: obj({
      page: str("p: ref"), type: { type: "string", enum: ["fact", "note", "unsure", "todo", "event", "followup", "result", "decision", "milestone"] },
      text: str(), detail: str("Optional longer note"), when: str("YYYY-MM-DD, required for dated types"),
      as_of: str("Date the fact was true as of"), people: { type: "array", items: str("p: ref of a person page") },
      source: str("m: ref or dr: ref"),
      origin: { type: "string", enum: ["stated", "inferred"], description: "Default stated; inferred only for insights from design runs" },
      value: { type: "number", description: "result only: the number (68 for 68%)" },
      out_of: { type: "number", description: "result only: out of (100 for 68/100)" },
      unit: { type: "string", description: "result only: unit (%, questions, pages)" },
      items: { type: "array", items: { type: "integer" }, description: "Checklist item numbers this entry covers" },
    }, ["page", "type", "text", "source"]),
  },
  { name: "correct_entry", description: "Fix an error in an entry (e.g. 'Anna not Ana'). Edits in place, no history. Only on opened pages.", input_schema: obj({ entry: str("e: ref"), text: str(), detail: str(), when: str(), as_of: str(), people: { type: "array", items: str() } }, ["entry"]) },
  { name: "replace_entry", description: "The world changed (e.g. 'chose Clemson' replaces 'heading to Clemson'). New entry, old one becomes history. Only on opened pages.", input_schema: obj({ entry: str("e: ref"), text: str(), detail: str(), when: str(), as_of: str(), people: { type: "array", items: str() }, source: str("m: ref") }, ["entry", "text", "source"]) },
  { name: "close_entry", description: "Close a dated entry (todo/event/followup): done or dropped.", input_schema: obj({ entry: str("e: ref"), status: { type: "string", enum: ["done", "dropped"] } }, ["entry", "status"]) },
  {
    name: "create_page",
    description: "Create a new page. Person pages go under People, place pages under Places, goal pages under an area (create the area first if needed). Passing mentions never create pages.",
    input_schema: obj({
      parent: str("p: ref of the parent page"), kind: { type: "string", enum: ["area", "project", "goal", "person", "place"] },
      title: str(), about: str("1-3 sentences, permanent facts only"), other_names: { type: "array", items: str() },
      goal_slug: str("Goal pages only: the goal's slug"),
    }, ["parent", "kind", "title"]),
  },
  { name: "add_other_name", description: "Add an alternate name to a page (Ana for Anna).", input_schema: obj({ page: str("p: ref"), name: str() }, ["page", "name"]) },
  { name: "correct_title", description: "Fix a page title (corrections only: 'Ana' → 'Anna', 'Daughter' → 'Emma'). Keeps the old title as an other_name.", input_schema: obj({ page: str("p: ref"), title: str("The correct title") }, ["page", "title"]) },
  { name: "correct_about", description: "Correct a page's About (corrections only, not updates for new information).", input_schema: obj({ page: str("p: ref"), about: str("1-3 sentences") }, ["page", "about"]) },
  { name: "write_daily_summary", description: "Write the day's summary. Exactly once, required. What happened with their step, how they sounded, anything new. Passing mentions go here as one line, not as entries. Blocked until all checklist items are filed or dismissed.", input_schema: obj({ text: str("A few sentences") }, ["text"]) },
  { name: "dismiss_items", description: "Dismiss checklist items you chose not to file (already in memory, too vague, a passing mention, or the tracker already holds it). Give the item numbers and a brief reason.", input_schema: obj({ items: { type: "array", items: { type: "integer" } }, reason: str("Why these items don't need entries") }, ["items", "reason"]) },
  { name: "open_items", description: "All open items (todos, events, follow-ups, milestones) grouped by urgency: overdue, today, this week, undated.", input_schema: obj({}, []) },
  { name: "results", description: "A goal's progress: tracker step days interleaved with reported scores (result entries), newest first.", input_schema: obj({ goal: str("goal slug") }, ["goal"]) },
  { name: "history", description: "An entry's replacement chain: what it replaced and what replaced it.", input_schema: obj({ entry: str("e: ref") }, ["entry"]) },
];

/** #284: the onboarding call's passes. No daily summary (the call isn't a day of texts). */
const CALL_PIECE_TOOLS = WRITER_TOOLS.filter((t) => t.name !== "write_daily_summary");
/** #284: the card check can also delete what the founders marked "Not true", as forget does. */
const CARD_CHECK_TOOLS: Anthropic.Tool[] = [
  ...CALL_PIECE_TOOLS,
  { name: "delete_entry", description: "Delete an entry the approved card lists under \"Not true:\" (it's wrong). Only on opened pages.", input_schema: obj({ entry: str("e: ref"), why: str("The card's line it matches") }, ["entry", "why"]) },
];

function str(description?: string) {
  return description ? { type: "string", description } : { type: "string" };
}
function obj(properties: Record<string, unknown>, required: string[]): Anthropic.Tool.InputSchema {
  return { type: "object", properties, required };
}

// ─── Writer context ─────────────────────────────────────────────────────

/** #410: an item from the extraction checklist, to be filed or dismissed by the writer. */
export interface ChecklistItem {
  index: number;
  kind: "score" | "count" | "completion" | "decision" | "milestone" | "fact" | "file_structure";
  text: string;
  source: string;
}

interface WriterDayContext {
  db: Db;
  tester: Tester;
  date: string;
  at: Date;
  /** Pages opened this pass (read-before-write enforcement). */
  openedPages: Set<string>;
  /** Pages created this pass (also writable). */
  createdPages: Set<string>;
  wroteDaily: boolean;
  /** All inbound message IDs from this day (for source validation). */
  dayMessageIds: Set<string>;
  /** The sensitive checker model (Haiku). */
  checker: ClaudeModel;
  /** Forget topics for this tester. */
  forgetTopics: string[];
  /** #284: filing their onboarding call: sources cite it (c: ref), and there's no daily summary. */
  callId?: string;
  /** #410: extraction checklist items to account for. */
  checklistItems: ChecklistItem[];
  /** #410: checklist item indices that have been filed or dismissed. */
  accountedItems: Set<number>;
  /** #410: checklist item indices that were dismissed (subset of accountedItems). */
  dismissedItems: Set<number>;
  /** #410: design run IDs available as inferred sources (dr: refs). */
  designRunIds: Set<string>;
}

type ToolOutcome = { ok: true; message: string } | { ok: false; error: string };

/** Check that a page has been opened or created this pass. */
function isWritable(ctx: WriterDayContext, pageId: string): boolean {
  return ctx.openedPages.has(pageId) || ctx.createdPages.has(pageId);
}

/** #284: how the writer cites the onboarding call as a source. */
export const callRef = (id: string) => `c:${id.slice(0, REF_LENGTH)}`;

/** Validate a source ref is from an inbound message on this day, or (#284) the call being filed, or (#410) a design run. */
async function validateSource(ctx: WriterDayContext, sourceRef: string, origin?: "stated" | "inferred"): Promise<{ ok: true; messageId?: string; callId?: string; designRunId?: string } | { ok: false; error: string }> {
  if (ctx.callId) {
    if (sourceRef.trim().toLowerCase() === callRef(ctx.callId)) return { ok: true, callId: ctx.callId };
    return { ok: false, error: `${sourceRef} isn't this call: cite it as ${callRef(ctx.callId)}.` };
  }
  // #410: design run refs for inferred entries
  if (origin === "inferred" && sourceRef.trim().toLowerCase().startsWith("dr:")) {
    const prefix = sourceRef.trim().toLowerCase().replace(/^dr:/, "");
    for (const id of ctx.designRunIds) {
      if (id.startsWith(prefix)) return { ok: true, designRunId: id };
    }
    return { ok: false, error: `${sourceRef} is not a design run from today.` };
  }
  const prefix = sourceRef.trim().toLowerCase().replace(/^m:/, "");
  // Check if any day message ID starts with this prefix
  for (const id of ctx.dayMessageIds) {
    if (id.startsWith(prefix)) return { ok: true, messageId: id };
  }
  return { ok: false, error: `${sourceRef} is not an inbound message from today's transcript.` };
}

/** Resolve person page refs to IDs. */
async function resolvePersonPages(ctx: WriterDayContext, refs: string[] | undefined): Promise<string[] | undefined> {
  if (!refs?.length) return undefined;
  const ids: string[] = [];
  for (const r of refs) {
    const p = await findPage(ctx.db, ctx.tester.id, r);
    if (p?.kind === "person") ids.push(p.id);
  }
  return ids.length > 0 ? ids : undefined;
}

export async function runWriterTool(ctx: WriterDayContext, name: string, rawInput: unknown): Promise<ToolOutcome> {
  if (!(name in schemas)) return { ok: false, error: `Unknown tool "${name}"` };
  const parsed = schemas[name as WriterToolName].safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
  }

  switch (name as WriterToolName) {
    case "open_pages": {
      const { pages } = parsed.data as z.infer<typeof schemas.open_pages>;
      const out: string[] = [];
      for (const r of pages) {
        const page = await findPage(ctx.db, ctx.tester.id, r);
        if (!page) { out.push(`${r}: no such page`); continue; }
        ctx.openedPages.add(page.id);
        out.push(await renderPageFull(ctx.db, ctx.tester, page));
      }
      return { ok: true, message: out.join("\n\n") };
    }

    case "add_entry": {
      const input = parsed.data as z.infer<typeof schemas.add_entry>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      if (!isWritable(ctx, page.id)) return { ok: false, error: `Page ${input.page} hasn't been opened this pass. Call open_pages first.` };
      const origin = input.origin ?? "stated";
      // Source validation
      const src = await validateSource(ctx, input.source, origin);
      if (!src.ok) return { ok: false, error: src.error };
      // Dated types need a when
      if (["todo", "event", "followup", "result", "decision", "milestone"].includes(input.type) && !input.when) {
        return { ok: false, error: `${input.type} entries require a 'when' date.` };
      }
      // Sensitive check
      const textToCheck = [input.text, input.detail].filter(Boolean).join(" ");
      const rejection = await sensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      // #415: duplicate check — refuse if a current entry with the same page, type, and source
      // (or for results, the same value) already exists on this page.
      const existing = (await getEntries(ctx.db, page.id)).filter((e) => e.status === "current" || e.status === "open");
      const dup = existing.find((e) => {
        if (e.type !== input.type) return false;
        // For results: same value on the same date is a duplicate
        if (input.type === "result" && input.value != null) {
          return e.value === String(input.value) && e.when === input.when;
        }
        // For other types: same source message is a duplicate (a text and its screenshot filing the same thing).
        // Call-sourced entries: each piece is different content, so matching on callId would be too broad;
        // the card check handles cross-piece duplicates.
        if (src.messageId && e.sourceMessageId === src.messageId) return true;
        return false;
      });
      if (dup) {
        // Mark the checklist items as accounted even though we didn't add a new entry
        if (input.items?.length) {
          for (const idx of input.items) {
            if (ctx.checklistItems.some((i) => i.index === idx)) ctx.accountedItems.add(idx);
          }
        }
        const remaining = ctx.checklistItems.filter((i) => !ctx.accountedItems.has(i.index)).length;
        const extra = remaining > 0 ? ` (${remaining} checklist item(s) remaining)` : "";
        return { ok: false, error: `Already filed as ${entryRef(dup.id)} on this page; cite its number in items or dismiss.${extra}` };
      }

      const people = await resolvePersonPages(ctx, input.people);
      const cl = { timeZone: ctx.tester.timeZone };
      const entry = await addEntry(ctx.db, {
        pageId: page.id, testerId: ctx.tester.id, type: input.type, text: input.text,
        detail: input.detail, when: input.when, asOf: input.as_of, origin,
        sourceMessageId: src.messageId, sourceCallId: src.callId, learnedOn: ctx.date, people,
        value: input.value != null ? String(input.value) : undefined,
        outOf: input.out_of != null ? String(input.out_of) : undefined,
        unit: input.unit,
      }, ctx.at, cl);
      // #410: design run source → memory_entry_sources row
      if (src.designRunId) {
        await addEntrySource(ctx.db, entry.id, ctx.tester.id, "design_run", src.designRunId);
      }
      // #410: mark explicitly named checklist items as accounted
      if (input.items?.length) {
        for (const idx of input.items) {
          if (ctx.checklistItems.some((i) => i.index === idx)) {
            ctx.accountedItems.add(idx);
          }
        }
      }
      const remaining = ctx.checklistItems.filter((i) => !ctx.accountedItems.has(i.index)).length;
      const extra = remaining > 0 ? ` (${remaining} checklist item(s) remaining)` : "";
      return { ok: true, message: `Added ${entryRef(entry.id)} to ${pageRef(page.id)}: ${entry.text}${extra}` };
    }

    case "correct_entry": {
      const input = parsed.data as z.infer<typeof schemas.correct_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      // Sensitive check on new text
      const newText = input.text ?? entry.text;
      const rejection = await sensitiveCheck(ctx.checker, [newText, input.detail].filter(Boolean).join(" "), ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      const people = await resolvePersonPages(ctx, input.people);
      await correctEntry(ctx.db, entry, { text: input.text, detail: input.detail, when: input.when, asOf: input.as_of, people }, ctx.at, { timeZone: ctx.tester.timeZone });
      return { ok: true, message: `Corrected ${entryRef(entry.id)}` };
    }

    case "replace_entry": {
      const input = parsed.data as z.infer<typeof schemas.replace_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      const src = await validateSource(ctx, input.source);
      if (!src.ok) return { ok: false, error: src.error };
      // Sensitive check
      const rejection = await sensitiveCheck(ctx.checker, [input.text, input.detail].filter(Boolean).join(" "), ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      const people = await resolvePersonPages(ctx, input.people);
      const newEntry = await replaceEntry(ctx.db, entry, {
        pageId: entry.pageId, testerId: ctx.tester.id, type: entry.type, text: input.text,
        detail: input.detail, when: input.when ?? entry.when ?? undefined, asOf: input.as_of,
        origin: "stated", sourceMessageId: src.messageId, sourceCallId: src.callId, learnedOn: ctx.date, people,
      }, ctx.at, { timeZone: ctx.tester.timeZone });
      return { ok: true, message: `Replaced ${entryRef(entry.id)} → ${entryRef(newEntry.id)}: ${newEntry.text}` };
    }

    case "close_entry": {
      const input = parsed.data as z.infer<typeof schemas.close_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      const result = await closeEntry(ctx.db, entry, input.status, ctx.at, { timeZone: ctx.tester.timeZone });
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, message: `Closed ${entryRef(entry.id)} as ${input.status}` };
    }

    case "create_page": {
      const input = parsed.data as z.infer<typeof schemas.create_page>;
      const parent = await findPage(ctx.db, ctx.tester.id, input.parent);
      if (!parent) return { ok: false, error: `No page ${input.parent} for this tester.` };
      // Sensitive check on title and about
      const toCheck = [input.title, input.about].filter(Boolean).join(" ");
      const rejection = await sensitiveCheck(ctx.checker, toCheck, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      // Validate goal_slug exists in the goals table
      if (input.goal_slug) {
        const goalTitle = await getGoalTitle(ctx.db, input.goal_slug);
        if (!goalTitle) return { ok: false, error: `No goal with slug "${input.goal_slug}". Use the exact slug from the TRACKER GOALS list.` };
      }
      const pageInput: CreatePageInput = {
        kind: input.kind, title: input.title, about: input.about,
        otherNames: input.other_names, goalSlug: input.goal_slug, parentId: parent.id,
      };
      const result = await createPage(ctx.db, ctx.tester.id, pageInput, ctx.at, { timeZone: ctx.tester.timeZone });
      if (!result.ok) return { ok: false, error: result.error };
      ctx.createdPages.add(result.value.id);
      return { ok: true, message: `Created ${pageRef(result.value.id)} ${result.value.title}` };
    }

    case "add_other_name": {
      const input = parsed.data as z.infer<typeof schemas.add_other_name>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      const names = [...page.otherNames, input.name];
      await updatePage(ctx.db, page, { otherNames: names }, ctx.at);
      return { ok: true, message: `Added other name "${input.name}" to ${pageRef(page.id)}` };
    }

    case "correct_title": {
      const input = parsed.data as z.infer<typeof schemas.correct_title>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      // Keep the old title as an other_name
      const otherNames = page.otherNames.includes(page.title) ? page.otherNames : [...page.otherNames, page.title];
      await updatePage(ctx.db, page, { title: input.title, otherNames }, ctx.at);
      return { ok: true, message: `Corrected title: ${page.title} → ${input.title} (old kept as other name)` };
    }

    case "correct_about": {
      const input = parsed.data as z.infer<typeof schemas.correct_about>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      // Sensitive check
      const rejection = await sensitiveCheck(ctx.checker, input.about, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
      await updatePage(ctx.db, page, { about: input.about }, ctx.at);
      return { ok: true, message: `Corrected About for ${pageRef(page.id)}` };
    }

    case "write_daily_summary": {
      const input = parsed.data as z.infer<typeof schemas.write_daily_summary>;
      if (ctx.callId) return { ok: false, error: "No daily summary for the onboarding call." };
      if (ctx.wroteDaily) return { ok: false, error: "Today's daily summary is already written." };
      // #410: guard: all checklist items must be accounted for before the summary
      if (ctx.checklistItems.length > 0) {
        const unaccounted = ctx.checklistItems.filter((i) => !ctx.accountedItems.has(i.index));
        if (unaccounted.length > 0) {
          return { ok: false, error: `${unaccounted.length} checklist item(s) still unaccounted: ${unaccounted.map((i) => `#${i.index}`).join(", ")}. File or dismiss them first.` };
        }
      }
      // Sensitive check
      const rejection = await sensitiveCheck(ctx.checker, input.text, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
      const allMsgIds = await allMessageIdsOn(ctx.db, ctx.tester, ctx.date);
      await writeDaily(ctx.db, ctx.tester.id, ctx.date, input.text, allMsgIds, ctx.at);
      ctx.wroteDaily = true;
      return { ok: true, message: "Daily summary saved. Stop now unless something is still unfiled." };
    }

    case "dismiss_items": {
      const input = parsed.data as z.infer<typeof schemas.dismiss_items>;
      const dismissed: number[] = [];
      const invalid: number[] = [];
      for (const idx of input.items) {
        const item = ctx.checklistItems.find((i) => i.index === idx);
        if (!item) { invalid.push(idx); continue; }
        ctx.accountedItems.add(idx);
        ctx.dismissedItems.add(idx);
        dismissed.push(idx);
      }
      const remaining = ctx.checklistItems.filter((i) => !ctx.accountedItems.has(i.index)).length;
      const parts = [`Dismissed ${dismissed.length} item(s).`];
      if (invalid.length) parts.push(`Unknown items: ${invalid.join(", ")}.`);
      parts.push(`${remaining} checklist item(s) remaining.`);
      return { ok: true, message: parts.join(" ") };
    }

    case "delete_entry": {
      // #284: offered only in the card check, for what the founders put under "Not true".
      if (!ctx.callId) return { ok: false, error: "delete_entry is only for the onboarding call's card." };
      const input = parsed.data as z.infer<typeof schemas.delete_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      await deleteEntryWithHistory(ctx.db, ctx.tester.id, entry.id);
      return { ok: true, message: `Deleted ${entryRef(entry.id)}: ${entry.text}` };
    }

    // #410: read-only query tools (same logic as coach-tools.ts, without the budget)
    case "open_items": {
      const { getOpenItems } = await import("./store.js");
      const { localDate: ld } = await import("../coach/state.js");
      const today = ld(ctx.at, ctx.tester.timeZone);
      const items = await getOpenItems(ctx.db, ctx.tester.id, today);
      const lines: string[] = [];
      const render = (e: { id: string; type: string; text: string; when: string | null; pagePath: string }) =>
        `${entryRef(e.id)} [${e.type}] ${e.text}${e.when ? ` (${e.when})` : ""} on ${e.pagePath}`;
      if (items.overdue.length) lines.push("OVERDUE", ...items.overdue.map(render));
      if (items.today.length) lines.push("TODAY", ...items.today.map(render));
      if (items.thisWeek.length) lines.push("THIS WEEK", ...items.thisWeek.map(render));
      if (items.undated.length) lines.push("UNDATED", ...items.undated.map(render));
      return { ok: true, message: lines.length ? lines.join("\n") : "No open items." };
    }

    case "results": {
      const { goal } = parsed.data as z.infer<typeof schemas.results>;
      const { getResults } = await import("./store.js");
      const rows = await getResults(ctx.db, ctx.tester.id, goal);
      if (rows.length === 0) return { ok: true, message: `No results for goal "${goal}".` };
      const lines = rows.map((r) => `${r.date} [${r.kind}] ${r.text} (${r.source})`);
      return { ok: true, message: lines.join("\n") };
    }

    case "history": {
      const { entry: ref } = parsed.data as z.infer<typeof schemas.history>;
      const { getEntryHistory } = await import("./store.js");
      const entry = await findEntry(ctx.db, ctx.tester.id, ref);
      if (!entry) return { ok: false, error: `No entry ${ref} for this tester.` };
      const chain = await getEntryHistory(ctx.db, ctx.tester.id, entry.id);
      if (chain.length === 0) return { ok: true, message: `${entryRef(entry.id)} has no replacement history.` };
      const lines = chain.map((e) => `${entryRef(e.id)} [${e.type}, ${e.status}] ${e.text}${e.when ? ` (${e.when})` : ""}`);
      return { ok: true, message: `History for ${entryRef(entry.id)}:\n${lines.join("\n")}` };
    }
  }
}

// ─── Page rendering ─────────────────────────────────────────────────────

/** Format an entry's source for the dump. */
function entrySource(e: { sourceMessageId: string | null; sourceCallId: string | null }): string {
  if (e.sourceMessageId) return messageRef(e.sourceMessageId);
  if (e.sourceCallId) return `call:${e.sourceCallId.slice(0, 8)}`;
  return "no source";
}

/** Render a page in full for the writer (About, entries with refs, children, links).
 *  dump: when true, show source refs on entries and full history (for memory:dump). */
async function renderPageFull(db: Db, tester: Tester, page: MemoryPage, opts?: { dump?: boolean }): Promise<string> {
  const path = await pagePath(db, page);
  const lines = [`${pageRef(page.id)} ${path} [${page.kind}${page.status !== "active" ? `, ${page.status}` : ""}]`];
  if (page.otherNames.length > 0) lines.push(`Also known as: ${page.otherNames.join(", ")}`);
  if (page.about) lines.push(`About: ${page.about}`);

  const entries = await getEntries(db, page.id);
  const current = entries.filter((e) => e.status === "current" || e.status === "open");
  const history = entries.filter((e) => e.status === "expired" || e.status === "done" || e.status === "dropped");

  for (const e of current) {
    const people = await getEntryPeople(db, e.id);
    const ppl = people.length > 0 ? ` [people: ${people.map((p) => pageRef(p.id)).join(", ")}]` : "";
    const when = e.when ? ` (${e.when})` : "";
    // Only show as_of if the entry text doesn't already contain it
    const asOf = e.asOf && !e.text.includes(e.asOf) ? ` (as of ${e.asOf})` : "";
    const src = opts?.dump ? ` [source: ${entrySource(e)}]` : "";
    lines.push(`- ${entryRef(e.id)} [${e.type}] ${e.text}${when}${asOf}${ppl}${src}`);
    if (e.detail) lines.push(`  Detail: ${e.detail}`);
  }

  if (history.length > 0) {
    if (opts?.dump) {
      lines.push("History:");
      for (const e of history) {
        const when = e.when ? ` (${e.when})` : "";
        const replaced = e.replacesId ? ` replaces ${entryRef(e.replacesId)}` : "";
        lines.push(`  - ${entryRef(e.id)} [${e.type}, ${e.status}] ${e.text}${when}${replaced} [source: ${entrySource(e)}]`);
      }
    } else {
      lines.push(`History (${history.length} entries): ${history.map((e) => `${entryRef(e.id)} [${e.type}, ${e.status}] ${e.text.slice(0, 60)}`).join("; ")}`);
    }
  }

  const children = await getChildren(db, page.id);
  if (children.length > 0) {
    lines.push("Children:");
    for (const c of children) {
      lines.push(`  ${pageRef(c.id)} [${c.kind}${c.status !== "active" ? `, ${c.status}` : ""}] ${c.title}${c.about ? ` — ${c.about}` : ""}`);
    }
  }

  const links = await getLinks(db, page.id);
  if (links.length > 0) {
    const linkLines: string[] = [];
    for (const l of links) {
      const other = l.fromPageId === page.id ? l.toPageId : l.fromPageId;
      const otherPage = await findPage(db, tester.id, other);
      if (otherPage) linkLines.push(`${l.kind}: ${pageRef(otherPage.id)} ${otherPage.title}`);
    }
    if (linkLines.length > 0) lines.push(`Links: ${linkLines.join("; ")}`);
  }

  return lines.join("\n");
}

/** Build the path string for a page (Root > Coaching, etc.). */
async function pagePath(db: Db, page: MemoryPage): Promise<string> {
  const parts = [page.title];
  let current = page;
  const seen = new Set([page.id]);
  while (current.parentId) {
    const [parent] = await db.select().from(memoryPages).where(eq(memoryPages.id, current.parentId)).limit(1);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    parts.unshift(parent.title);
    current = parent;
  }
  return parts.join(" > ");
}

// ─── Writer instructions ────────────────────────────────────────────────

export const WRITER_INSTRUCTIONS = `You keep the memory of ZOH, a texting coach. Each night you read one day of texts between ZOH and one tester, and file what matters into their memory tree: a hierarchy of pages with typed entries.

## The tree
- Tier 0: Root (the person as a whole)
- Tier 1: Coaching (how to coach them), People, Places, and areas of life (Work, Running, etc.)
- Tier 2: Specific people, places, goals, projects under their tier-1 parent
- Tier 3: Subpages under a goal or project (e.g. "Exam materials" under a study goal)
- Tier 4: Detail pages under tier 3 (rare)

## How to file
1. **Read before write:** open_pages any page you need to write to. Writes to unopened pages are rejected.
2. **Source every entry:** cite the m: ref of the tester's own text it came from. ZOH's texts are context, not sources.
3. **Dates are real dates:** "next Saturday" said on Fri Oct 10 → 2025-10-18. Dated types (todo, event, followup) need a YYYY-MM-DD date; code rejects them without one.
4. **No inferences nightly:** only file what they said or clearly showed. Observations of texting style or reply timing wait for the weekly pass and are never filed by this nightly pass.
5. **Placement:** person pages under People, place pages under Places, goal pages under their area (create the area first if needed). First match wins: an existing page > an entry > a new tier-2 page (if it'll keep coming up) > a new tier-1 area (a new part of life).
6. **Passing mentions on pages:** passing details (a hotel pool, someone's cake, a funny aside) never go on pages, including person pages. They can go in the daily summary.
7. **Prefer their own words.** When they say why they're here, what they want or how they feel, use their words, not a cleaned-up version. Example: Sam says "not feel dead all the time i guess" on day 1 → the root page About includes their exact words: "not feel dead all the time i guess", not "hoping to not feel so worn down".
8. **Changes take effect on their date.** When someone says "my boss is moving me to the south side starting Monday" on Friday, file it as a current fact from Monday, not a future event that needs closing. If it hasn't happened yet, an event is fine; once it takes effect, replace it with a current fact dated that day.

## Root page
Facts about the whole person go here: job and what it involves, schedule, where they live, why they're here in their own words. Test: if you can name a page the fact is about, it goes there instead. When a fact changes (new territory, moved city), replace the old entry — don't create a new event.

## Progress the tester reports
The day's step record (THE STEP THAT DAY) is in the tracker. Never copy it as entries. But progress the tester reports in their own words — scores, counts, completions, what was hard, what material they're working through — belongs in memory as result, fact, or decision entries on the goal page or a subpage, citing their text. The tracker records one step per day; memory holds everything around it.
- result: something measured or scored — a test score, a count with a total, a timed distance. Use value/out_of/unit (e.g. 68 out of 100 unit "%"). Always dated, never status "open". A completion without a score ("finished the first book", "done with week 1") is a fact or milestone, not a result.
- decision: a lasting choice that changes what they do going forward ("switching to morning runs", "moving bedtime to 10:30"). Always dated. NOT preferences about how ZOH coaches them (those are Coaching notes) and NOT plans for one day ("tomorrow I'll do modules 3 and 4" — that goes in the daily summary, because the tracker holds it).
- milestone: a finish line to track ("finish section 1", "first month done"). Open until done or dropped.
Material from a file (a syllabus, a TOC) gets a subpage under the goal listing its parts with pointers into the file.
One day's reactions and venting ("lungs on fire", "gas station hot dog", "i hate mornings") go in the daily summary, never on a page. Durable meaning — why the goal matters, what works and doesn't — goes on a page as a fact or note.

## Extraction checklist
Before you start, you receive a numbered CHECKLIST of items extracted from today's texts (and design runs, if any). Every item must be accounted for before you write the daily summary: file it as an entry (citing its source) or dismiss it with dismiss_items and a reason (already in memory, too vague, a passing mention, the tracker holds it). You can dismiss in bulk.

## People
Anyone the tester names in their life gets a person page under People — a sister, a roommate, a work friend. People are never passing mentions. Use the name once known ("Emma", not "Daughter"). Passing details about them (a hotel pool, someone's cake) go in the daily summary, not on the person page.

## Correct, replace and close
When something changes or ends, find the entry where it started (even on another page) and replace or close it there.
| Situation | Action | Example |
|---|---|---|
| The entry was wrong | correct_entry (edits in place, no history) | "Anna, not Ana" → correct entries, fix the page title to the right spelling, add the old spelling as an other_name |
| The world changed | replace_entry (new entry, old → history) | "She picked Clemson" replaces "heading to Clemson" |
| A dated thing resolved | close_entry (done or dropped), record the outcome | Emma chose Clemson → close the event as done |
| Knee was sore, now fine | replace "knee is sore" with "knee recovered" | On the page where it started |
| "stopped reading" → "finished it" | replace on the book's page | The old entry becomes history |
| Midterms started → midterms over | close the event wherever it is | Even if it's on the root |

## Transient things
An extra shift tonight, a paper due Friday, midterms next week — these are events (with a date) or daily-summary lines, never current facts.

## Jokes and venting
Jokes ("if i fail stats im switching majors lol") and venting ("i hate it here") are never facts or notes. They can appear in the daily summary to capture tone.

## Open requests
When ZOH says it will look into something or the tester asks for something ("can you find me the next Sally Rooney"), that's a followup entry with a date.

## About rule
1-3 sentences on what the page is. Test: would it still be true after the page is finished? Never restate children's facts. Corrections only (correct_about), not updates.

## Coaching page
Only what the tester stated or agreed to about how they want to be coached: quiet hours, nudging style, tone requests. A "yes" or "ya" to ZOH's proposal counts as stated ("Want me to keep texts out of 2am to 11am?" + "yes pls" → stated: don't text 2am-11am). When a new preference conflicts with a current one on any page (e.g. "actually text me in the morning" conflicts with "don't text before 11am"), replace the old entry. Never observed texting style, reply timing, reply length, or tone — those wait for the weekly pass. Never put tracker data here (the plan, step schedule, study plan details): those are recorded by the app.

## Goal pages
Every tracker goal must have exactly one goal page under its area by the end of your pass. Goal pages hold only lasting lessons: what works, what doesn't, why the goal matters, a reason they gave for a miss. When a new goal appears in the tracker records, create its area (if new) and goal page. Use the tester's own wording for the page title ("Running" if they said running, "Getting to bed earlier" if they said that), never the goal slug or the starter label from the tracker. When a goal is switched, mark the old page "past" and add a "leads_to" link with the reason.

## Sensitive content
Every write passes a privacy check. It rejects health, medication, mental-health and money details beyond what their step needs, and anything about a topic they asked to forget. If rejected, drop or reword it.

## Daily summary
write_daily_summary exactly once (required). Describe the person's day only: what happened, how they sounded, anything new they said. Never narrate what you filed, created, left out or decided ("I created", "I filed", "I left out"). Never mention that something sensitive was omitted. Never list what wasn't mentioned ("X wasn't mentioned today"). Never repeat open items or pending requests ("the friends ask is still open") — those are already tracked as entries.`;

// ─── Context building ───────────────────────────────────────────────────

/** #410: ref for a design run (dr:shortId). */
export const designRunRef = (id: string) => `dr:${id.slice(0, REF_LENGTH)}`;

interface WriterContextOpts {
  checklistItems?: ChecklistItem[];
  designRuns?: { id: string; purpose: string; step: string; why: string }[];
  plannerBrief?: string;
}

async function writerContextBlock(db: Db, tester: Tester, date: string, opts: WriterContextOpts = {}): Promise<string> {
  const pages = await getPages(db, tester.id);
  // Build tree map: each page's path, title, kind, status, About (no entries)
  const treeLines: string[] = [];
  for (const p of pages) {
    const path = await pagePath(db, p);
    const names = p.otherNames.length > 0 ? ` (also: ${p.otherNames.join(", ")})` : "";
    const status = p.status !== "active" ? ` [${p.status}]` : "";
    const about = p.about ? ` — ${p.about}` : "";
    treeLines.push(`${pageRef(p.id)} [${p.kind}${status}] ${path}${names}${about}`);
  }

  // Open dated items
  const openDated = await getOpenDated(db, tester.id);
  const datedLines = openDated.map((e) => `${entryRef(e.id)} [${e.type}] ${e.text} (${e.when}) on ${e.pagePath}`);

  // Recent daily summaries
  const dailies = await getDailies(db, tester.id, 7);
  const dailyLines = dailies.map((d) => `${d.date}: ${d.summary}`);

  // Tracker goals (so the writer knows the slugs)
  const goalRows = await db.select().from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  const goalSlugs = goalRows.map((r) => r.goalSlug);
  const goalInfos: string[] = [];
  for (const slug of goalSlugs) {
    const title = await getGoalTitle(db, slug);
    const hasPage = await getGoalPage(db, tester.id, slug);
    goalInfos.push(`${slug} "${title ?? slug}" (role: ${goalRows.find((r) => r.goalSlug === slug)?.role ?? "unknown"}${hasPage ? ", has goal page" : ", needs goal page"})`);
  }

  const sections = [
    `TESTER: ${tester.name ?? "(name not given)"}, phase ${tester.phase}. Today you're filing ${weekdayOf(date)} ${date} (their time).`,
    goalInfos.length > 0 ? `TRACKER GOALS (use the slug as goal_slug when creating a goal page)\n${goalInfos.join("\n")}` : "",
    `TREE MAP (every page's path, kind, status, About — no entries; use open_pages to read)\n${treeLines.join("\n") || "(no pages yet)"}`,
    openDated.length > 0 ? `OPEN DATED ITEMS (todos, events, follow-ups, milestones)\n${datedLines.join("\n")}` : "",
    dailies.length > 0 ? `LAST ${dailies.length} DAILY SUMMARIES\n${dailyLines.join("\n")}` : "",
  ];

  // #410: design runs and planner briefs from today, so the writer can file durable insights
  if (opts.designRuns?.length) {
    const lines = opts.designRuns.map((d) => `${designRunRef(d.id)} [${d.purpose}] step: ${d.step} — why: ${d.why}`);
    sections.push(`STEP DESIGNS TODAY (cite as dr: ref for inferred entries)\n${lines.join("\n")}`);
  }
  if (opts.plannerBrief) {
    sections.push(`PLANNER BRIEF\n${opts.plannerBrief}`);
  }

  // #410: extraction checklist items
  if (opts.checklistItems?.length) {
    const lines = opts.checklistItems.map((i) => `#${i.index} [${i.kind}] ${i.text} (source: ${i.source})`);
    sections.push(`EXTRACTION CHECKLIST (file each as an entry or dismiss with dismiss_items; write_daily_summary is blocked until all are accounted for)\n${lines.join("\n")}`);
  }

  return sections.filter(Boolean).join("\n\n");
}

// ─── Goal page check (end of pass) ─────────────────────────────────────

/** Check that every tracker goal has a goal page. Returns missing slugs. */
async function missingGoalPages(db: Db, tester: Tester): Promise<string[]> {
  // Get all tracker goals for this tester
  const testerGoalRows = await db.select({ goalSlug: testerGoals.goalSlug }).from(testerGoals).where(eq(testerGoals.testerId, tester.id));
  const trackerSlugs = testerGoalRows.map((r) => r.goalSlug);
  const existingSlugs = await getGoalSlugs(db, tester.id);
  return trackerSlugs.filter((s) => !existingSlugs.includes(s));
}

// ─── Extraction checklist (#410) ──────────────────────────────────────

const EXTRACTION_PROMPT = `Extract every item from today's texts that memory should consider filing. For each, return a JSON object with:
- kind: one of "score", "count", "completion", "decision", "milestone", "fact", "file_structure"
- text: a short description of the item
- source: the m: ref of the tester's text it came from

Include: scores and test results, counts (questions done, pages read), completions ("finished section 1"), decisions that change what they do going forward ("switching to morning runs", "moving bedtime to 10:30"), milestones ("pass the exam"), and anything new about their life, plans, wants, or people. For files they sent, describe the structure (sections, counts), not every line.

Kind rules:
- "score" and "count" are measured or scored things only (a test percentage, questions done out of a total, a timed run). A completion without a score ("finished the first book", "done with week 1") is "completion" or "milestone", not "score".
- "decision" is a lasting choice that changes what they do ("switching to morning runs", "moving bedtime to 10:30"). A plan for one day ("tomorrow I'll do modules 3 and 4") is NOT a decision — it's a daily-summary line. A coaching preference ("shorter texts") is a "fact", not a "decision".
- Reactions and venting ("lungs on fire", "i hate mornings") are daily-summary lines, not entries.

Do not include: ZOH's words, one-day reactions or venting, anything the tracker already holds (the step, its status, proof), or vague passing mentions.

Merge duplicates: if the same fact, score, or decision appears in both a text and its screenshot (or in two texts), return one item, citing the clearest source. Never list the same thing twice.

Return a JSON array only, no other text. If nothing to extract, return [].`;

/**
 * #410: runs before the writer each night. A Sonnet call that reads the day's texts, design runs,
 * and new file chunks, returns a structured list of items for the writer to file or dismiss.
 * Uses the writer model (Sonnet), not the checker (Haiku 256 tokens), because a busy day's
 * JSON can easily exceed 256 tokens. Throws on unparseable response.
 */
export async function runExtractionChecklist(
  model: ClaudeModel,
  transcript: string,
  designRuns: { id: string; purpose: string; step: string; why: string }[],
  fileChunkTexts?: { ref: string; heading: string; text: string }[],
): Promise<ChecklistItem[]> {
  const extra: string[] = [];
  if (designRuns.length > 0) {
    extra.push(`STEP DESIGNS TODAY:\n${designRuns.map((d) => `${designRunRef(d.id)} [${d.purpose}] step: ${d.step} — why: ${d.why}`).join("\n")}\nAlso extract durable insights from the designer's reasoning. Use the dr: ref as source.`);
  }
  if (fileChunkTexts?.length) {
    extra.push(`NEW FILE CHUNKS TODAY:\n${fileChunkTexts.map((c) => `${c.ref} [${c.heading}]: ${c.text.slice(0, 300)}`).join("\n")}\nFor files, extract structure (sections, counts), not every line.`);
  }
  const systemText = EXTRACTION_PROMPT + (extra.length ? "\n\n" + extra.join("\n\n") : "");
  const response = await model.create({
    system: [{ type: "text", text: systemText }],
    messages: [{ role: "user", content: transcript }],
    tools: [],
    toolChoice: "none",
  });
  const text = response.content.find((b) => b.type === "text")?.text ?? "";
  if (response.stopReason !== "end_turn") throw new Error("Extraction checklist response was cut off");
  const jsonStr = text.replace(/^```json?\s*/m, "").replace(/\s*```\s*$/m, "").trim();
  if (!jsonStr) return [];
  const raw = JSON.parse(jsonStr) as unknown;
  if (!Array.isArray(raw)) throw new Error(`Extraction checklist returned non-array: ${typeof raw}`);
  return (raw as { kind: string; text: string; source: string }[]).map((item, i) => ({
    index: i + 1,
    kind: (["score", "count", "completion", "decision", "milestone", "fact", "file_structure"].includes(item.kind) ? item.kind : "fact") as ChecklistItem["kind"],
    text: String(item.text ?? "").slice(0, 500),
    source: String(item.source ?? "").slice(0, 40),
  }));
}

// ─── Main writeDay ──────────────────────────────────────────────────────

/**
 * Files one day for one tester. Returns true if the day had inbound texts.
 */
/** The writer's tool loop: rounds of tool calls until it stops or runs out of rounds. Shared by days and (#284) the call. */
async function runWriterRounds(ctx: WriterDayContext, writerModel: ClaudeModel, system: Anthropic.TextBlockParam[], claudeMessages: Anthropic.MessageParam[], tools: Anthropic.Tool[]): Promise<void> {
  for (let round = 1; round <= WRITER_MAX_ROUNDS; round++) {
    const last = round === WRITER_MAX_ROUNDS;
    const response = await writerModel.create({ system, messages: claudeMessages, tools, toolChoice: last ? "none" : "auto" });
    const calls = response.content.filter((b) => b.type === "tool_use");
    if (calls.length === 0 || last) break;
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      // Bug 2: tool errors (DB, validation, sensitive check) are returned to the writer, never end the night.
      let outcome: ToolOutcome;
      try {
        outcome = await runWriterTool(ctx, call.name, call.input);
      } catch (err) {
        outcome = { ok: false, error: `Internal error: ${err instanceof Error ? err.message : String(err)}` };
      }
      results.push({ type: "tool_result", tool_use_id: call.id, ...(outcome.ok ? { content: outcome.message } : { content: outcome.error, is_error: true }) });
    }
    claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
    claudeMessages.push({ role: "user", content: results });
  }
}

// ─── #284: filing the onboarding call ───────────────────────────────────

const CALL_FILING = `FILING AN ONBOARDING CALL (not a day of texts): the material is one piece of the transcript of their onboarding video call with a founder of ZOH, plus the summary card the founders approved. File it under the rules above, as you would their texts, with these differences:
- Only what the tester said or agreed to is a source; the founder's words are context, like ZOH's texts. Speakers are labeled; the founder is the one asking about them.
- The source of everything you file is the call: cite it as {CALL}.
- The approved card wins where it and the transcript differ (a name, a number, a detail): file the card's version. Never file anything the card lists under "Not true:". A line simply missing from the card was a summary choice, not a correction: file it from the transcript if it matters.
- Open pages before writing, and prefer what's already there: correct or replace an entry rather than adding the same fact again (earlier pieces and their texts may have filed it).
- No daily summary.`;

const CARD_CHECK = `CHECKING THE APPROVED CARD (the last step of filing their onboarding call; no transcript this time): compare the card the founders approved with their memory.
- Each line under "What we learned:" that memory doesn't hold yet: file it (open the right page first), citing {CALL}.
- Each line under "Not true:": find the entries that say it and delete them with delete_entry (open their pages first). Nothing else is deleted.
- Add nothing else, and no daily summary.`;

/** The call's pass context: its source is the call, and there's no day of texts. */
async function callContext(db: Db, checker: ClaudeModel, tester: Tester, callId: string, at: Date): Promise<WriterDayContext> {
  await ensureRequiredPages(db, tester, at);
  return {
    db, tester, date: localDate(at, tester.timeZone), at, openedPages: new Set(), createdPages: new Set(),
    wroteDaily: false, dayMessageIds: new Set(), checker, forgetTopics: await getForgetTopics(db, tester.id), callId,
    checklistItems: [], accountedItems: new Set(), dismissedItems: new Set(), designRunIds: new Set(),
  };
}

/** #284: files one piece of the call's transcript, with the approved card alongside. */
export async function fileCallPiece(
  db: Db, writerModel: ClaudeModel, checker: ClaudeModel, tester: Tester,
  call: { id: string; card: string }, piece: { label: string; text: string }, at: Date,
): Promise<void> {
  const ctx = await callContext(db, checker, tester, call.id, at);
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, ctx.date) },
    { type: "text", text: CALL_FILING.replaceAll("{CALL}", callRef(call.id)) },
  ];
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: `ONBOARDING CALL: ${piece.label}\n${piece.text}\n\nTHE APPROVED CARD\n${call.card}` }];
  await runWriterRounds(ctx, writerModel, system, messages, CALL_PIECE_TOOLS);
}

/** #284: the last step: files any "What we learned" line memory is missing and deletes what's under "Not true". */
export async function checkCallCard(db: Db, writerModel: ClaudeModel, checker: ClaudeModel, tester: Tester, call: { id: string; card: string }, at: Date): Promise<void> {
  const ctx = await callContext(db, checker, tester, call.id, at);
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, ctx.date) },
    { type: "text", text: CARD_CHECK.replaceAll("{CALL}", callRef(call.id)) },
  ];
  await runWriterRounds(ctx, writerModel, system, [{ role: "user", content: `THE APPROVED CARD\n${call.card}` }], CARD_CHECK_TOOLS);
}

export async function writeDay(
  db: Db,
  writerModel: ClaudeModel,
  checker: ClaudeModel,
  tester: Tester,
  date: string,
  at: Date,
  log?: Logger,
): Promise<boolean> {
  const texts = await textsOn(db, tester, date);
  if (!texts.some((m) => m.direction === "inbound")) return false;
  await ensureRequiredPages(db, tester, at);

  const forgetTopics = await getForgetTopics(db, tester.id);
  // Collect inbound message IDs for source validation
  const inboundMsgIds = new Set(texts.filter((m) => m.direction === "inbound").map((m) => m.id));

  // #410: fetch design runs and planner briefs from today
  const designRows = await db.select().from(stepDesigns).where(and(eq(stepDesigns.testerId, tester.id), eq(stepDesigns.day, date)));
  const designRuns = designRows
    .filter((d) => d.result?.step)
    .map((d) => ({ id: d.id, purpose: d.purpose, step: d.result!.step, why: d.result!.why }));
  const designRunIds = new Set(designRows.map((d) => d.id));

  const [briefRow] = await db.select().from(plannerBriefs)
    .where(eq(plannerBriefs.testerId, tester.id))
    .orderBy(desc(plannerBriefs.at)).limit(1);
  const briefForDay = briefRow && localDate(briefRow.at, tester.timeZone) === date ? briefRow.brief : undefined;

  // #410: run extraction checklist (uses the writer model — Sonnet — not Haiku)
  const transcript = texts.map((m) => transcriptLine(m, tester)).join("\n");

  // #411: fetch file chunks for this night's inbound messages (not by date — a backfill
  // rebuild sets every file's created_at to today, and UTC midnight misaligns with the tester's day).
  const { fileChunks: fileChunksTable, files: filesTable } = await import("../db/schema.js");
  const { inArray: inArrayOp } = await import("drizzle-orm");
  const msgIdList = [...inboundMsgIds];
  const todayChunks = msgIdList.length > 0
    ? await db.select({ ref: filesTable.id, heading: fileChunksTable.heading, text: fileChunksTable.text })
        .from(fileChunksTable)
        .innerJoin(filesTable, eq(filesTable.id, fileChunksTable.fileId))
        .where(and(eq(fileChunksTable.testerId, tester.id), inArrayOp(filesTable.messageId, msgIdList)))
    : [];
  const fileChunkTexts = todayChunks.map((c) => ({ ref: `f:${c.ref.slice(0, 8)}`, heading: c.heading ?? "chunk", text: c.text }));

  let checklistItems: ChecklistItem[] = [];
  try {
    checklistItems = await runExtractionChecklist(writerModel, transcript, designRuns, fileChunkTexts);
  } catch (err) {
    // Retry once on parse failure or cutoff
    try {
      checklistItems = await runExtractionChecklist(writerModel, transcript, designRuns, fileChunkTexts);
    } catch (retryErr) {
      log?.error({ contact: maskNumber(tester.phone), date, err: retryErr instanceof Error ? retryErr.message : String(retryErr) }, "Extraction checklist failed after retry");
      throw new Error("Extraction checklist failed after retry");
    }
  }

  const [day] = await db.select().from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, date)));
  const ctx: WriterDayContext = {
    db, tester, date, at, openedPages: new Set(), createdPages: new Set(),
    wroteDaily: false, dayMessageIds: inboundMsgIds, checker, forgetTopics,
    checklistItems, accountedItems: new Set(), dismissedItems: new Set(), designRunIds,
  };

  const contextOpts: WriterContextOpts = { checklistItems, designRuns, plannerBrief: briefForDay };
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, date, contextOpts) },
  ];
  const claudeMessages: Anthropic.MessageParam[] = [
    { role: "user", content: `TEXTS ON ${weekdayOf(date).toUpperCase()} ${date}\n${transcript}\n\n${stepLine(day)}` },
  ];

  await runWriterRounds(ctx, writerModel, system, claudeMessages, WRITER_TOOLS);

  // End-of-pass: check for missing goal pages
  const missing = await missingGoalPages(db, tester);
  if (missing.length > 0) {
    const goalDescs: string[] = [];
    for (const slug of missing) {
      const title = await getGoalTitle(db, slug);
      goalDescs.push(`"${title ?? slug}" (goal_slug: "${slug}")`);
    }
    const suffix = ctx.wroteDaily ? "" : " Then write the daily summary and stop.";
    const prompt = `These tracker goals still need a goal page (create each under the right area, creating the area if needed; use the goal_slug shown): ${goalDescs.join(", ")}.${suffix}`;
    claudeMessages.push({ role: "user", content: prompt });
    for (let round = 0; round < 4; round++) {
      const response = await writerModel.create({ system, messages: claudeMessages, tools: WRITER_TOOLS, toolChoice: round === 3 ? "none" : "auto" });
      const calls = response.content.filter((b) => b.type === "tool_use");
      if (calls.length === 0) break;
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of calls) {
        let outcome: ToolOutcome;
        try { outcome = await runWriterTool(ctx, call.name, call.input); }
        catch (err) { outcome = { ok: false, error: `Internal error: ${err instanceof Error ? err.message : String(err)}` }; }
        results.push({ type: "tool_result", tool_use_id: call.id, ...(outcome.ok ? { content: outcome.message } : { content: outcome.error, is_error: true }) });
      }
      claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
      claudeMessages.push({ role: "user", content: results });
    }
  }

  // If writer never wrote the daily summary, write a plain one
  if (!ctx.wroteDaily) {
    log?.warn({ contact: maskNumber(tester.phone), date }, "Memory pass wrote no daily summary; saving a plain one");
    const theirs = texts.filter((m) => m.direction === "inbound").length;
    const allMsgIds = await allMessageIdsOn(db, tester, date);
    await writeDaily(db, tester.id, date, `${theirs} text${theirs === 1 ? "" : "s"} from them; no summary written.`, allMsgIds, at);
  }

  // #410: record checklist counts per night
  const extractedCount = ctx.checklistItems.length;
  const dismissedCount = ctx.dismissedItems.size;
  const filedCount = ctx.accountedItems.size - dismissedCount;
  if (extractedCount > 0) {
    log?.info({ contact: maskNumber(tester.phone), date, extracted: extractedCount, filed: filedCount, dismissed: dismissedCount }, "checklist.counts");
  }

  return true;
}

// ─── Render for snapshots ────────────────────────────────────────────

/** Render all memory as text for lab snapshots and debugging.
 *  dump: when true, show sources and full history (for memory:dump). */
export async function renderMemory(db: Db, tester: Tester, opts?: { dump?: boolean }): Promise<string> {
  const pages = await getPages(db, tester.id);
  const sections: string[] = [];

  for (const page of pages) {
    sections.push(await renderPageFull(db, tester, page, opts));
  }

  const dailies = await getDailies(db, tester.id, 100);
  if (dailies.length > 0) {
    // #415: show checklist counts (entries filed per day, by type) in dump mode
    if (opts?.dump) {
      const allEntries = await getEntriesByTester(db, tester.id);
      const byDate = new Map<string, Map<string, number>>();
      for (const e of allEntries) {
        const d = e.learnedOn ?? "";
        if (!d) continue;
        const m = byDate.get(d) ?? new Map();
        m.set(e.type, (m.get(e.type) ?? 0) + 1);
        byDate.set(d, m);
      }
      sections.push("DAILY SUMMARIES (with entry counts)");
      for (const d of dailies) {
        const counts = byDate.get(d.date);
        const countStr = counts ? ` [filed: ${[...counts.entries()].map(([t, n]) => `${n} ${t}`).join(", ")}]` : "";
        sections.push(`${d.date}:${countStr} ${d.summary}`);
      }
    } else {
      sections.push("DAILY SUMMARIES");
      for (const d of dailies) {
        sections.push(`${d.date}: ${d.summary}`);
      }
    }
  }

  return sections.join("\n\n");
}

// ─── Coach-facing functions (#253) ──────────────────────────────────

/** Render a page for the coach's open_pages tool. When history is true, include expired/done/dropped entries. */
export async function renderPageForCoach(db: Db, tester: Tester, page: MemoryPage, opts: { history: boolean } = { history: false }): Promise<string> {
  const path = await pagePath(db, page);
  const lines = [`${pageRef(page.id)} ${path} [${page.kind}${page.status !== "active" ? `, ${page.status}` : ""}]`];
  if (page.otherNames.length > 0) lines.push(`Also known as: ${page.otherNames.join(", ")}`);
  if (page.about) lines.push(`About: ${page.about}`);

  const entries = await getEntries(db, page.id);
  const current = entries.filter((e) => e.status === "current" || e.status === "open");
  const history = entries.filter((e) => e.status === "expired" || e.status === "done" || e.status === "dropped");

  for (const e of current) {
    const people = await getEntryPeople(db, e.id);
    const ppl = people.length > 0 ? ` [people: ${people.map((p) => pageRef(p.id)).join(", ")}]` : "";
    const when = e.when ? ` (${e.when})` : "";
    const asOf = e.asOf && !e.text.includes(e.asOf) ? ` (as of ${e.asOf})` : "";
    lines.push(`- ${entryRef(e.id)} [${e.type}] ${e.text}${when}${asOf}${ppl}`);
    if (e.detail) lines.push(`  Detail: ${e.detail}`);
  }

  if (opts.history && history.length > 0) {
    lines.push(`History (${history.length}):`);
    for (const e of history) {
      lines.push(`- ${entryRef(e.id)} [${e.type}, ${e.status}] ${e.text}`);
    }
  } else if (history.length > 0) {
    lines.push(`History: ${history.length} older entries (open_pages with history: true to see them)`);
  }

  const children = await getChildren(db, page.id);
  if (children.length > 0) {
    lines.push("Children:");
    for (const c of children) {
      lines.push(`  ${pageRef(c.id)} [${c.kind}${c.status !== "active" ? `, ${c.status}` : ""}] ${c.title}${c.about ? ` — ${c.about}` : ""}`);
    }
  }

  const links = await getLinks(db, page.id);
  if (links.length > 0) {
    const linkLines: string[] = [];
    for (const l of links) {
      const other = l.fromPageId === page.id ? l.toPageId : l.fromPageId;
      const otherPage = await findPage(db, tester.id, other);
      if (otherPage) linkLines.push(`${l.kind}: ${pageRef(otherPage.id)} ${otherPage.title}`);
    }
    if (linkLines.length > 0) lines.push(`Links: ${linkLines.join("; ")}`);
  }

  return lines.join("\n");
}

/** Search hit from memory. */
export interface SearchHit {
  ref: string;
  where: string;
  date: string;
  text: string;
}

/**
 * #412: Search memory with websearch_to_tsquery (supports quoted phrases, OR, -word),
 * with an OR fallback when AND finds nothing, ts_headline snippets, and file chunks.
 */
export async function searchMemory(db: Db, tester: Tester, query: string, limit: number): Promise<SearchHit[]> {
  const { memoryStart, messageRef, mediaLabel, mediaText, messageTime } = await import("./helpers.js");
  const { memoryEntries, memoryPages, memoryDaily, memoryForgotten, messages, fileChunks, files } = await import("../db/schema.js");
  const { sql, desc, and: andOp, eq: eqOp, gte: gteOp, inArray: inOp, notInArray: notInOp } = await import("drizzle-orm");

  // #412: sanitize input for websearch_to_tsquery (strip bare operators that would throw).
  // websearch_to_tsquery handles quoted phrases, OR, -word natively.
  const sanitized = query.replace(/[<>:*!&|()\\]/g, " ").trim();
  if (!sanitized) return [];

  // Try websearch first; fall back to plainto on syntax error (bare operators)
  let qSql: ReturnType<typeof sql>;
  try {
    qSql = sql`websearch_to_tsquery('english', ${sanitized})`;
  } catch {
    qSql = sql`plainto_tsquery('english', ${sanitized})`;
  }

  const match = (doc: ReturnType<typeof sql>) => sql`to_tsvector('english', ${doc}) @@ ${qSql}`;
  const rank = (doc: ReturnType<typeof sql>) => sql<number>`ts_rank(to_tsvector('english', ${doc}), ${qSql})`;
  const headline = (doc: ReturnType<typeof sql>) => sql<string>`ts_headline('english', ${doc}, ${qSql}, 'MaxFragments=2,MaxWords=40')`;

  async function runSearch(matchFn: typeof match, rankFn: typeof rank, headlineFn: typeof headline) {
    // 1. Entries: match on text+detail+page title+other_names so "Emma app" finds entries on Emma's page.
    //    The GIN covers text+detail; the join columns aren't indexed but per-tester tables are small.
    const entryDoc = sql`${memoryEntries.text} || ' ' || coalesce(${memoryEntries.detail}, '') || ' ' || ${memoryPages.title} || ' ' || array_to_string(${memoryPages.otherNames}, ' ')`;
    const entrySnippetDoc = sql`${memoryEntries.text} || ' ' || coalesce(${memoryEntries.detail}, '')`;
    const entryRows = await db
      .select({ id: memoryEntries.id, text: memoryEntries.text, learnedOn: memoryEntries.learnedOn, createdAt: memoryEntries.createdAt, pageTitle: memoryPages.title, score: rankFn(entryDoc), snippet: headlineFn(entrySnippetDoc) })
      .from(memoryEntries)
      .innerJoin(memoryPages, eqOp(memoryPages.id, memoryEntries.pageId))
      .where(andOp(eqOp(memoryEntries.testerId, tester.id), inOp(memoryEntries.status, ["current", "open"]), matchFn(entryDoc)))
      .orderBy(desc(rankFn(entryDoc)))
      .limit(limit);

    // 2. Pages: match on title+about+other_names so aliases work ("Ana" finds "Anna" page).
    //    The GIN covers title+about; other_names isn't indexed but per-tester tables are small.
    const pageDoc = sql`${memoryPages.title} || ' ' || coalesce(${memoryPages.about}, '') || ' ' || array_to_string(${memoryPages.otherNames}, ' ')`;
    const pageSnippetDoc = sql`${memoryPages.title} || ' ' || coalesce(${memoryPages.about}, '')`;
    const pageRows = await db
      .select({ id: memoryPages.id, title: memoryPages.title, about: memoryPages.about, createdAt: memoryPages.createdAt, score: rankFn(pageDoc), snippet: headlineFn(pageSnippetDoc) })
      .from(memoryPages)
      .where(andOp(eqOp(memoryPages.testerId, tester.id), matchFn(pageDoc)))
      .orderBy(desc(rankFn(pageDoc)))
      .limit(limit);

    // 3. Daily summaries
    const dailyDoc = sql`${memoryDaily.summary}`;
    const dailyRows = await db
      .select({ date: memoryDaily.date, summary: memoryDaily.summary, score: rankFn(dailyDoc), snippet: headlineFn(dailyDoc) })
      .from(memoryDaily)
      .where(andOp(eqOp(memoryDaily.testerId, tester.id), matchFn(dailyDoc)))
      .orderBy(desc(rankFn(dailyDoc)))
      .limit(limit);

    // 4. Messages
    const forgotten = db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eqOp(memoryForgotten.testerId, tester.id));
    const msgDoc = sql`coalesce(${messages.content}, '') || ' ' || coalesce(${messages.transcript}, '') || ' ' || coalesce(${messages.description}, '')`;
    const msgRows = await db
      .select({ message: messages, score: rankFn(msgDoc), snippet: headlineFn(msgDoc) })
      .from(messages)
      .where(andOp(eqOp(messages.contactNumber, tester.phone), gteOp(messages.createdAt, memoryStart(tester)), notInOp(messages.id, forgotten), matchFn(msgDoc)))
      .orderBy(desc(rankFn(msgDoc)))
      .limit(limit);

    // 5. #411: file chunks
    const chunkDoc = sql`${fileChunks.text}`;
    const forgottenMsgs = db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eqOp(memoryForgotten.testerId, tester.id));
    const chunkRows = await db
      .select({ chunkId: fileChunks.id, fileId: files.id, kind: files.kind, pageFrom: fileChunks.pageFrom, score: rankFn(chunkDoc), snippet: headlineFn(chunkDoc) })
      .from(fileChunks)
      .innerJoin(files, eqOp(files.id, fileChunks.fileId))
      .where(andOp(eqOp(fileChunks.testerId, tester.id), gteOp(files.createdAt, memoryStart(tester)), matchFn(chunkDoc), sql`(${files.messageId} is null or ${files.messageId} not in (${forgottenMsgs}))`))
      .orderBy(desc(rankFn(chunkDoc)))
      .limit(limit);

    return { entryRows, pageRows, dailyRows, msgRows, chunkRows };
  }

  let results = await runSearch(match, rank, headline);

  // #412: OR fallback when AND finds nothing
  const totalHits = results.entryRows.length + results.pageRows.length + results.dailyRows.length + results.msgRows.length + results.chunkRows.length;
  if (totalHits === 0) {
    // Build an OR query from the words
    const words = sanitized.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const orQuery = words.join(" OR ");
      const orQ = sql`websearch_to_tsquery('english', ${orQuery})`;
      const orMatch = (doc: ReturnType<typeof sql>) => sql`to_tsvector('english', ${doc}) @@ ${orQ}`;
      const orRank = (doc: ReturnType<typeof sql>) => sql<number>`ts_rank(to_tsvector('english', ${doc}), ${orQ})`;
      const orHeadline = (doc: ReturnType<typeof sql>) => sql<string>`ts_headline('english', ${doc}, ${orQ}, 'MaxFragments=2,MaxWords=40')`;
      results = await runSearch(orMatch, orRank, orHeadline);
    }
  }

  // Merge all hits
  const ld = localDate;
  const scored: (SearchHit & { score: number })[] = [
    ...results.entryRows.map((r) => ({ ref: entryRef(r.id), where: `entry on ${r.pageTitle}`, date: r.learnedOn ?? ld(r.createdAt, tester.timeZone), text: r.snippet || r.text, score: r.score })),
    ...results.pageRows.map((r) => ({ ref: pageRef(r.id), where: "page", date: ld(r.createdAt, tester.timeZone), text: r.snippet || `${r.title}${r.about ? ` — ${r.about}` : ""}`, score: r.score })),
    ...results.dailyRows.map((r) => ({ ref: `d:${r.date}`, where: "daily", date: r.date, text: r.snippet || r.summary, score: r.score })),
    ...results.msgRows.map((r) => ({
      ref: messageRef(r.message.id),
      where: r.message.direction === "inbound" ? (r.message.mediaUrl ? `their ${mediaLabel(r.message)}` : "their text") : "ZOH's text",
      date: ld(messageTime(r.message), tester.timeZone),
      text: r.snippet || (r.message.mediaUrl ? mediaText(r.message) : (r.message.content ?? "")),
      score: r.score,
    })),
    ...results.chunkRows.map((r) => ({
      ref: `f:${r.fileId.slice(0, 8)}`,
      where: `${r.kind} chunk${r.pageFrom != null ? ` p.${r.pageFrom}` : ""}`,
      date: "",
      text: r.snippet,
      score: r.score,
    })),
  ];
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);
}
