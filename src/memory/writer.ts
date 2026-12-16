import type Anthropic from "@anthropic-ai/sdk";
import { and, desc, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { ACCOUNTABILITY_ENTRY_TYPES, KNOWLEDGE_ENTRY_TYPES, memoryDaily, memoryPages, plannerBriefs, type MemoryEntryType, type MemoryPage, type Message, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { weekdayOf } from "../time.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { stepLine, transcriptLine } from "./keeper.js";
import {
  addEntry,
  addEntrySource,
  deleteEntryWithHistory,
  getEntrySourcesBatch,
  REF_LENGTH,
  closeEntry,
  getPage,
  moveEntry,
  movePage,
  correctEntry,
  createPage,
  ensureRequiredPages,
  findEntry,
  findMessage,
  findPage,
  getGoalTitle,
  getChildren,
  getDailies,
  getEntries,
  getEntriesByTester,
  getEntryPeople,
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
 * #420: Narrower sensitive check for accountability kinds (milestones, steps, logs, judgments).
 * Allows the person's own health, recovery and mental-health content they're tracking,
 * but still blocks other people's sensitive details.
 */
export async function accountabilitySensitiveCheck(
  checker: ClaudeModel,
  text: string,
  forgetTopics: string[],
): Promise<string | null> {
  const topicList = forgetTopics.length > 0
    ? `\n\nForgotten topics (reject if the text touches any of these):\n${forgetTopics.map((t) => `- ${t}`).join("\n")}`
    : "";
  const response = await checker.create({
    system: [{ type: "text", text: `You are a privacy filter for a coaching app. The person has explicitly agreed to track the goal or commitment this text belongs to. Decide whether the text should be stored.

ALLOW the person's own:
- Health conditions, recovery goals, therapy attendance, medication adherence they chose to track
- Mental health details about themselves (their depression, their anxiety, their sobriety)
- Exercise, diet, sleep, and wellness details
- Any detail about their own body, health, or recovery

REJECT:
- Other people's sensitive details (e.g. "my sister relapsed", "my dad's diagnosis", "my friend's therapy")
- Financial details about other people
- Phone numbers, emails, or addresses
- Legal details about other people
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
  return reason || "Contains sensitive content about another person";
}

/** Entry types that skip the sensitive check entirely (they carry a quoted yes). */
export const SENSITIVE_CHECK_SKIP_TYPES = new Set(["commitment", "rhythm"]);
/** Entry types that use the narrower accountability check (person's own health OK). */
export const SENSITIVE_CHECK_NARROW_TYPES = new Set(["milestone", "step", "log", "judgment"]);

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
    /** #422: optional file pointer — f: ref + optional pages + a "what's there" note. */
    file: z.object({ ref: ref, pages: text(30).optional(), note: text(200).optional() }).strict().optional(),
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
    items: z.array(z.number().int()).max(50).optional(),
    /** #422: optional file pointer, same as add_entry. */
    file: z.object({ ref: ref, pages: text(30).optional(), note: text(200).optional() }).strict().optional(),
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
  // #444: the goal reviews only
  move_entry: z.object({ entry: ref, to: ref }).strict(),
  move_page: z.object({ page: ref, parent: ref }).strict(),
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
      items: { type: "array", items: { type: "integer" }, description: "Atom numbers this entry covers" },
      file: { type: "object", description: "File pointer: when the entry summarises what a file holds, point to it so the coach can read_file later", properties: { ref: str("f: ref of the file"), pages: str("Optional page range, e.g. '1-2'"), note: str("What's there, e.g. '4 chapters, 24 topics'") }, required: ["ref"] },
    }, ["page", "type", "text", "source"]),
  },
  { name: "correct_entry", description: "Fix an error in an entry (e.g. 'Anna not Ana'). Edits in place, no history. Only on opened pages.", input_schema: obj({ entry: str("e: ref"), text: str(), detail: str(), when: str(), as_of: str(), people: { type: "array", items: str() } }, ["entry"]) },
  { name: "replace_entry", description: "The world changed (e.g. 'chose Clemson' replaces 'heading to Clemson'). New entry, old one becomes history. Only on opened pages.", input_schema: obj({ entry: str("e: ref"), text: str(), detail: str(), when: str(), as_of: str(), people: { type: "array", items: str() }, source: str("m: ref"), items: { type: "array", items: { type: "integer" }, description: "Atom numbers this replacement covers" }, file: { type: "object", description: "File pointer (same as add_entry)", properties: { ref: str("f: ref"), pages: str(), note: str() }, required: ["ref"] } }, ["entry", "text", "source"]) },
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
  { name: "write_daily_summary", description: "Write the day's summary. Exactly once, required. What happened with their step, how they sounded, anything new. Passing mentions go here as one line, not as entries. Blocked until all atoms are filed or dismissed.", input_schema: obj({ text: str("A few sentences") }, ["text"]) },
  { name: "dismiss_items", description: "Dismiss atoms you chose not to file (already in memory, too vague, a passing mention, or the tracker already holds it). Give the item numbers and a brief reason.", input_schema: obj({ items: { type: "array", items: { type: "integer" } }, reason: str("Why these items don't need entries") }, ["items", "reason"]) },
  { name: "open_items", description: "All open items (todos, events, follow-ups, milestones) grouped by urgency: overdue, today, this week, undated.", input_schema: obj({}, []) },
  { name: "results", description: "A goal's progress: what they've logged toward it, with amounts, and reported scores (result entries), newest first.", input_schema: obj({ goal: str("the goal page's p: ref, or the goal slug") }, ["goal"]) },
  { name: "history", description: "An entry's replacement chain: what it replaced and what replaced it.", input_schema: obj({ entry: str("e: ref") }, ["entry"]) },
];

/** #423: the call's single-pass tools: everything except daily summary, plus delete_entry for "Not true" lines. */
const CALL_TOOLS: Anthropic.Tool[] = [
  ...WRITER_TOOLS.filter((t) => t.name !== "write_daily_summary"),
  { name: "delete_entry", description: "Delete an entry the approved card lists under \"Not true:\" (it's wrong). Only on opened pages.", input_schema: obj({ entry: str("e: ref"), why: str("The card's line it matches") }, ["entry", "why"]) },
];

/** #444: the goal reviews' tools: read, make a page when none fits, and move. Nothing is added, replaced or deleted. */
const GOAL_REVIEW_TOOLS: Anthropic.Tool[] = [
  ...WRITER_TOOLS.filter((t) => t.name === "open_pages" || t.name === "create_page"),
  { name: "move_entry", description: "Move a knowledge entry (fact, note, unsure, decision, event, followup, result) to another page, with its history. Both pages must be opened or created this pass. The goal's own record (commitments, milestones, rhythms, steps, logs, judgments, to-dos) can't move.", input_schema: obj({ entry: str("e: ref"), to: str("p: ref of the page it belongs on") }, ["entry", "to"]) },
  { name: "move_page", description: "Move a goal page under another area. Everything on the page moves with it.", input_schema: obj({ page: str("p: ref of the goal page"), parent: str("p: ref of the area it belongs under") }, ["page", "parent"]) },
];

function str(description?: string) {
  return description ? { type: "string", description } : { type: "string" };
}
function obj(properties: Record<string, unknown>, required: string[]): Anthropic.Tool.InputSchema {
  return { type: "object", properties, required };
}

// ─── Writer context ─────────────────────────────────────────────────────

/** #421: an atom from the compare step — one self-contained fact compared against existing memory. */
export interface Atom {
  index: number;
  disposition: "new" | "partial" | "update" | "held" | "skipped";
  text: string;
  source: string;        // m: ref, dr: ref, or f: ref
  targetPage?: string;   // for new: p: ref or page name
  existingRef?: string;  // for partial/update/held: e: ref
  citedText?: string;    // for partial/update/held: the existing entry's text
  note?: string;         // for partial: what's new + "add" or "update"; for update: what changed; for skipped: why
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
  /** #421: atoms from the compare step to account for. */
  atoms: Atom[];
  /** #421: atom indices that have been filed or dismissed. */
  accountedItems: Set<number>;
  /** #421: atom indices that were dismissed (subset of accountedItems). */
  dismissedItems: Set<number>;
  /** #410: design run IDs available as inferred sources (dr: refs). */
  designRunIds: Set<string>;
  /** #422: file IDs available on this day (for file pointer validation). Maps file ID → message ID or call ID. */
  fileIndex: Map<string, { messageId?: string; callId?: string }>;
  /** Media-only message IDs: messages with a file AND content null/empty/≤30 chars. */
  mediaOnlyMessageIds: Set<string>;
  /** Today's file refs (f:prefix → fileId) for unjudged-file tracking. */
  todayFileRefs: Set<string>;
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
  // File refs: resolve via fileIndex, but only if the file belongs to today's messages or the call
  if (sourceRef.trim().toLowerCase().startsWith("f:")) {
    const resolved = resolveFileRef(ctx, sourceRef);
    if (!resolved) return { ok: false, error: `${sourceRef} is not a known file for this tester.` };
    // Scope check: the file must belong to one of today's inbound messages or to the call being filed
    const fileMsg = resolved.messageId;
    const fileCall = resolved.callId;
    if (fileMsg && ctx.dayMessageIds.has(fileMsg)) return { ok: true, messageId: fileMsg };
    if (fileCall && ctx.callId && fileCall === ctx.callId) return { ok: true, callId: fileCall };
    return { ok: false, error: `${sourceRef} is not from today's messages or this call.` };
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

/** #422: resolve an f: ref to a file ID and its originating message/call. */
function resolveFileRef(ctx: WriterDayContext, fileRef: string): { fileId: string; messageId?: string; callId?: string } | undefined {
  const prefix = fileRef.trim().toLowerCase().replace(/^f:/, "");
  for (const [id, source] of ctx.fileIndex) {
    if (id.startsWith(prefix)) return { fileId: id, ...source };
  }
  return undefined;
}

/**
 * Auto-attach a file source row when accounted atoms have f: sources, or when the
 * source message is media-only. Never attaches to text-sourced entries.
 */
async function autoAttachFile(ctx: WriterDayContext, entryId: string, items: number[] | undefined, sourceMessageId: string | undefined): Promise<void> {
  // 1. Atom-sourced: if any accounted atom has an f: source, attach that file
  if (items?.length) {
    for (const idx of items) {
      const atom = ctx.atoms.find((a) => a.index === idx);
      if (atom && atom.source.trim().toLowerCase().startsWith("f:")) {
        const resolved = resolveFileRef(ctx, atom.source);
        if (resolved) {
          await addEntrySource(ctx.db, entryId, ctx.tester.id, "file", resolved.fileId);
          return; // one file per auto-attach
        }
      }
    }
  }
  // 2. Media-only message: if the source message has a file and no meaningful text
  if (sourceMessageId && ctx.mediaOnlyMessageIds.has(sourceMessageId)) {
    const best = pickFileForMessage(ctx, sourceMessageId);
    if (best) {
      await addEntrySource(ctx.db, entryId, ctx.tester.id, "file", best);
    }
  }
}

/** Pick the best file row for a message: prefer one with chunks and a summary. */
function pickFileForMessage(ctx: WriterDayContext, messageId: string): string | undefined {
  let bestId: string | undefined;
  let bestScore = -1;
  for (const [fileId, src] of ctx.fileIndex) {
    if (src.messageId !== messageId) continue;
    // Score: 1 for existing, +1 if in todayFileRefs (has chunks)
    let score = 0;
    if (ctx.todayFileRefs.has(`f:${fileId.slice(0, 8)}`)) score += 1;
    if (score > bestScore || bestId === undefined) { bestScore = score; bestId = fileId; }
  }
  return bestId;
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
      // #443: call filing never creates accountability kinds — the coach does that in conversation
      const CALL_FILING_BLOCKED_TYPES = new Set(["commitment", "rhythm", "milestone", "step"]);
      if (ctx.callId && CALL_FILING_BLOCKED_TYPES.has(input.type)) {
        return { ok: false, error: `${input.type} entries are created by the coach in conversation, not from the call filing.` };
      }
      // Sensitive check: tiered by entry type (#420)
      const textToCheck = [input.text, input.detail].filter(Boolean).join(" ");
      let rejection: string | null = null;
      if (SENSITIVE_CHECK_SKIP_TYPES.has(input.type)) {
        // Commitments and rhythms carry a quoted yes — skip the check
        rejection = null;
      } else if (SENSITIVE_CHECK_NARROW_TYPES.has(input.type)) {
        // Accountability kinds: allow the person's own health content
        rejection = await accountabilitySensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      } else {
        rejection = await sensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      }
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      // #421: exact-duplicate backstop — refuse only if a current entry has the same type,
      // same source, AND same text. Two different facts from one text are both filed.
      // Never mark a refused entry's atoms as accounted (the writer must know it wasn't filed).
      const existing = (await getEntries(ctx.db, page.id)).filter((e) => e.status === "current" || e.status === "open");
      const dup = existing.find((e) => {
        if (e.type !== input.type) return false;
        // For results: same value AND same date AND same subject (text match).
        // "68% on section 3" and "68% on section 1" on the same day are different results.
        if (input.type === "result" && input.value != null) {
          return e.value === String(input.value) && e.when === input.when && e.text.trim().toLowerCase() === input.text.trim().toLowerCase();
        }
        // For other types: same text AND same source — two different facts from one text pass through
        if (src.messageId && e.sourceMessageId === src.messageId && e.text.trim().toLowerCase() === input.text.trim().toLowerCase()) return true;
        return false;
      });
      if (dup) {
        return { ok: false, error: `Already filed as ${entryRef(dup.id)} on this page (same text).` };
      }

      // #422: validate file pointer if present
      let fileResolved: { fileId: string; messageId?: string; callId?: string } | undefined;
      if (input.file) {
        fileResolved = resolveFileRef(ctx, input.file.ref);
        if (!fileResolved) return { ok: false, error: `${input.file.ref} is not a known file for this tester.` };
      }

      const people = await resolvePersonPages(ctx, input.people);
      const cl = { timeZone: ctx.tester.timeZone };
      // #422: a file pointer also sets sourceMessageId/sourceCallId from the file's originating message/call
      const sourceMessageId = src.messageId ?? fileResolved?.messageId;
      const sourceCallId = src.callId ?? fileResolved?.callId;
      const entry = await addEntry(ctx.db, {
        pageId: page.id, testerId: ctx.tester.id, type: input.type, text: input.text,
        detail: input.detail, when: input.when, asOf: input.as_of, origin,
        sourceMessageId, sourceCallId, learnedOn: ctx.date, people,
        value: input.value != null ? String(input.value) : undefined,
        outOf: input.out_of != null ? String(input.out_of) : undefined,
        unit: input.unit,
      }, ctx.at, cl);
      // #410: design run source → memory_entry_sources row
      if (src.designRunId) {
        await addEntrySource(ctx.db, entry.id, ctx.tester.id, "design_run", src.designRunId);
      }
      // #422: file pointer → memory_entry_sources row
      if (fileResolved) {
        await addEntrySource(ctx.db, entry.id, ctx.tester.id, "file", fileResolved.fileId, { pages: input.file!.pages, note: input.file!.note });
      }
      // #421: mark explicitly named atom indices as accounted
      if (input.items?.length) {
        for (const idx of input.items) {
          if (ctx.atoms.some((i) => i.index === idx)) {
            ctx.accountedItems.add(idx);
          }
        }
      }
      // Auto-attach file source when accounted atoms have f: sources and no explicit file was passed
      if (!fileResolved) {
        await autoAttachFile(ctx, entry.id, input.items, src.messageId);
      }
      const remaining = ctx.atoms.filter((i) => !ctx.accountedItems.has(i.index)).length;
      const extra = remaining > 0 ? ` (${remaining} atom(s) remaining)` : "";
      return { ok: true, message: `Added ${entryRef(entry.id)} to ${pageRef(page.id)}: ${entry.text}${extra}` };
    }

    case "correct_entry": {
      const input = parsed.data as z.infer<typeof schemas.correct_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      // #465 G9: accountability kinds need their own tools
      if (ACCOUNTABILITY_ENTRY_TYPES.has(entry.type as MemoryEntryType)) return { ok: false, error: `Cannot correct an accountability entry (${entry.type}) through a generic tool.` };
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      // #443: tiered sensitive check on correct — same tiers as add_entry and replace_entry
      const newText = input.text ?? entry.text;
      const textToCheck = [newText, input.detail].filter(Boolean).join(" ");
      let rejection: string | null;
      if (SENSITIVE_CHECK_SKIP_TYPES.has(entry.type)) {
        rejection = null;
      } else if (SENSITIVE_CHECK_NARROW_TYPES.has(entry.type)) {
        rejection = await accountabilitySensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      } else {
        rejection = await sensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      }
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      const people = await resolvePersonPages(ctx, input.people);
      await correctEntry(ctx.db, entry, { text: input.text, detail: input.detail, when: input.when, asOf: input.as_of, people }, ctx.at, { timeZone: ctx.tester.timeZone });
      return { ok: true, message: `Corrected ${entryRef(entry.id)}` };
    }

    case "replace_entry": {
      const input = parsed.data as z.infer<typeof schemas.replace_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      // #465 G9: accountability kinds need their own tools
      if (ACCOUNTABILITY_ENTRY_TYPES.has(entry.type as MemoryEntryType)) return { ok: false, error: `Cannot replace an accountability entry (${entry.type}) through a generic tool.` };
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      const src = await validateSource(ctx, input.source);
      if (!src.ok) return { ok: false, error: src.error };
      // #443: tiered sensitive check on replace — same tiers as add_entry
      const textToCheck = [input.text, input.detail].filter(Boolean).join(" ");
      let rejection: string | null;
      if (SENSITIVE_CHECK_SKIP_TYPES.has(entry.type)) {
        rejection = null; // commitments, rhythms: skip (quoted yes)
      } else if (SENSITIVE_CHECK_NARROW_TYPES.has(entry.type)) {
        rejection = await accountabilitySensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      } else {
        rejection = await sensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      }
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      // #422: validate file pointer if present
      let fileResolved: { fileId: string; messageId?: string; callId?: string } | undefined;
      if (input.file) {
        fileResolved = resolveFileRef(ctx, input.file.ref);
        if (!fileResolved) return { ok: false, error: `${input.file.ref} is not a known file for this tester.` };
      }

      const people = await resolvePersonPages(ctx, input.people);
      const sourceMessageId = src.messageId ?? fileResolved?.messageId;
      const sourceCallId = src.callId ?? fileResolved?.callId;
      const newEntry = await replaceEntry(ctx.db, entry, {
        pageId: entry.pageId, testerId: ctx.tester.id, type: entry.type, text: input.text,
        detail: input.detail, when: input.when ?? entry.when ?? undefined, asOf: input.as_of,
        origin: "stated", sourceMessageId, sourceCallId, learnedOn: ctx.date, people,
        // #420 fix: preserve the old entry's value/out_of/unit when the replacement doesn't specify them
        value: entry.value ?? undefined, outOf: entry.outOf ?? undefined, unit: entry.unit ?? undefined,
      }, ctx.at, { timeZone: ctx.tester.timeZone });
      // #422: file pointer → memory_entry_sources row
      if (fileResolved) {
        await addEntrySource(ctx.db, newEntry.id, ctx.tester.id, "file", fileResolved.fileId, { pages: input.file!.pages, note: input.file!.note });
      }
      // #421: mark explicitly named atom indices as accounted
      if (input.items?.length) {
        for (const idx of input.items) {
          if (ctx.atoms.some((i) => i.index === idx)) {
            ctx.accountedItems.add(idx);
          }
        }
      }
      // Auto-attach file source when accounted atoms have f: sources and no explicit file was passed
      if (!fileResolved) {
        await autoAttachFile(ctx, newEntry.id, input.items, src.messageId);
      }
      const remaining = ctx.atoms.filter((i) => !ctx.accountedItems.has(i.index)).length;
      const extra = remaining > 0 ? ` (${remaining} atom(s) remaining)` : "";
      return { ok: true, message: `Replaced ${entryRef(entry.id)} → ${entryRef(newEntry.id)}: ${newEntry.text}${extra}` };
    }

    case "close_entry": {
      const input = parsed.data as z.infer<typeof schemas.close_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      // #465 G9: accountability kinds need their own tools
      if (ACCOUNTABILITY_ENTRY_TYPES.has(entry.type as MemoryEntryType)) return { ok: false, error: `Cannot close an accountability entry (${entry.type}) through a generic tool.` };
      // #420 fix: read-before-write enforcement
      if (!isWritable(ctx, entry.pageId)) return { ok: false, error: `The page for ${input.entry} hasn't been opened this pass.` };
      const result = await closeEntry(ctx.db, entry, input.status, ctx.at, { timeZone: ctx.tester.timeZone });
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, message: `Closed ${entryRef(entry.id)} as ${input.status}` };
    }

    case "create_page": {
      const input = parsed.data as z.infer<typeof schemas.create_page>;
      const parent = await findPage(ctx.db, ctx.tester.id, input.parent);
      if (!parent) return { ok: false, error: `No page ${input.parent} for this tester.` };
      // Sensitive check on title and about: skip for goal pages (#420)
      const toCheck = [input.title, input.about].filter(Boolean).join(" ");
      const rejection = input.kind === "goal"
        ? null // Goal page titles state the person's own goal — skip the check
        : await sensitiveCheck(ctx.checker, toCheck, ctx.forgetTopics);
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
      // #420 fix: sensitive check on the name
      const rejection = await sensitiveCheck(ctx.checker, input.name, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
      const names = [...page.otherNames, input.name];
      await updatePage(ctx.db, page, { otherNames: names }, ctx.at);
      return { ok: true, message: `Added other name "${input.name}" to ${pageRef(page.id)}` };
    }

    case "correct_title": {
      const input = parsed.data as z.infer<typeof schemas.correct_title>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      // #420 fix: sensitive check on the new title
      const rejection = await sensitiveCheck(ctx.checker, input.title, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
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
      // #421: guard: all atoms must be accounted for before the summary
      if (ctx.atoms.length > 0) {
        const unaccounted = ctx.atoms.filter((i) => !ctx.accountedItems.has(i.index));
        if (unaccounted.length > 0) {
          return { ok: false, error: `${unaccounted.length} atom(s) still unaccounted: ${unaccounted.map((i) => `#${i.index}`).join(", ")}. File or dismiss them first.` };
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
        const item = ctx.atoms.find((i) => i.index === idx);
        if (!item) { invalid.push(idx); continue; }
        ctx.accountedItems.add(idx);
        ctx.dismissedItems.add(idx);
        dismissed.push(idx);
      }
      const remaining = ctx.atoms.filter((i) => !ctx.accountedItems.has(i.index)).length;
      const parts = [`Dismissed ${dismissed.length} item(s).`];
      if (invalid.length) parts.push(`Unknown items: ${invalid.join(", ")}.`);
      parts.push(`${remaining} atom(s) remaining.`);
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

    case "move_entry": {
      const input = parsed.data as z.infer<typeof schemas.move_entry>;
      const entry = await findEntry(ctx.db, ctx.tester.id, input.entry);
      if (!entry) return { ok: false, error: `No entry ${input.entry} for this tester.` };
      if (!KNOWLEDGE_ENTRY_TYPES.has(entry.type)) return { ok: false, error: `A ${entry.type} is part of the goal's record and stays on its page.` };
      const target = await findPage(ctx.db, ctx.tester.id, input.to);
      if (!target) return { ok: false, error: `No page ${input.to} for this tester.` };
      if (target.id === entry.pageId) return { ok: false, error: `${input.entry} is already on that page.` };
      if (!isWritable(ctx, entry.pageId) || !isWritable(ctx, target.id)) return { ok: false, error: "Open both pages before moving an entry between them." };
      await moveEntry(ctx.db, entry, target, ctx.at, { timeZone: ctx.tester.timeZone });
      return { ok: true, message: `Moved ${entryRef(entry.id)} to ${pageRef(target.id)} ${target.title}` };
    }

    case "move_page": {
      const input = parsed.data as z.infer<typeof schemas.move_page>;
      const page = await findPage(ctx.db, ctx.tester.id, input.page);
      if (!page) return { ok: false, error: `No page ${input.page} for this tester.` };
      if (page.kind !== "goal") return { ok: false, error: "Only goal pages move." };
      const parent = await findPage(ctx.db, ctx.tester.id, input.parent);
      if (!parent) return { ok: false, error: `No page ${input.parent} for this tester.` };
      const result = await movePage(ctx.db, page, parent, ctx.at, { timeZone: ctx.tester.timeZone });
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, message: `Moved ${pageRef(page.id)} ${page.title} under ${pageRef(parent.id)} ${parent.title}` };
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

  // #422 fix: batch-load sources for all current entries (one query)
  const sourcesMap = await getEntrySourcesBatch(db, current.map((e) => e.id));
  for (const e of current) {
    const people = await getEntryPeople(db, e.id);
    const ppl = people.length > 0 ? ` [people: ${people.map((p) => pageRef(p.id)).join(", ")}]` : "";
    const when = e.when ? ` (${e.when})` : "";
    // Only show as_of if the entry text doesn't already contain it
    const asOf = e.asOf && !e.text.includes(e.asOf) ? ` (as of ${e.asOf})` : "";
    const src = opts?.dump ? ` [source: ${entrySource(e)}]` : "";
    lines.push(`- ${entryRef(e.id)} [${e.type}] ${e.text}${when}${asOf}${ppl}${src}`);
    if (e.detail) lines.push(`  Detail: ${e.detail}`);
    // #422: show file pointers from batch-loaded sources
    for (const s of sourcesMap.get(e.id) ?? []) {
      if (s.kind === "file") {
        const pagesStr = s.pages ? ` pp. ${s.pages}` : "";
        lines.push(`  → full text: f:${s.refId.slice(0, 8)}${pagesStr} (read_file)`);
      }
    }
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
5. **Placement:** file each atom on the most specific page it is truly about.
  - **Root (tier 0):** who they are across their whole life (name, job, where they live, why they're here).
  - **Area (tier 1):** what's true across that whole part of life (for a runner: running history, injuries, other races planned; for sleep: sleep patterns, general observations).
  - **Goal (tier 2):** this goal specifically: why it matters, the agreement, milestones, decisions about it.
  - **Subpage (tier 3):** create one when a subject under a goal will gather ~3+ entries or comes with a file: material, progress/results, a section or phase.
  - When a goal page passes ~15 current entries, new material and results go to subpages rather than the goal page.
  - Person pages under People, place pages under Places, goal pages under their area (create the area first if needed). Use the tester's own wording for page titles, never starter labels or slugs.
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

## File pointers
When an entry summarises what a file holds (material, a list, a score screen, a page of notes), attach a file pointer with add_entry's file field: { ref: "f:...", pages: "1-2", note: "4 chapters, 24 topics" }. The pointer tells the coach to read_file instead of guessing from the summary. The f: ref comes from the NEW FILE CHUNKS section in context.
One day's reactions and venting ("lungs on fire", "gas station hot dog", "i hate mornings") go in the daily summary, never on a page. Durable meaning — why the goal matters, what works and doesn't — goes on a page as a fact or note.

## Compare results
Before you start, you receive numbered COMPARE RESULTS: atoms extracted from today's texts (and design runs, if any), each already compared against current memory. Every atom must be accounted for before you write the daily summary.
- new → file via add_entry, naming the target page (open it first). cite items:[n].
- partial → add a new entry or update the cited one, as the compare note says. cite items:[n].
- update → replace_entry the cited entry (the existing ref). cite items:[n].
- held → pre-accounted (already in memory). Skip. But if the cited entry doesn't actually contain the detail, un-hold: file it as new with items:[n].
- Use dismiss_items to dismiss an atom you disagree with (safety valve). You can dismiss in bulk.
- write_daily_summary is blocked until all atoms are accounted for.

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
  atoms?: Atom[];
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

  const sections = [
    `TESTER: ${tester.name ?? "(name not given)"}, phase ${tester.phase}. Today you're filing ${weekdayOf(date)} ${date} (their time).`,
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

  // #421: compare results (atoms)
  if (opts.atoms?.length) {
    const lines = opts.atoms.map((a) => {
      const parts = [`#${a.index} [${a.disposition}]`];
      parts.push(`"${a.text}"`);
      if (a.disposition === "new" && a.targetPage) parts.push(`→ ${a.targetPage}`);
      if ((a.disposition === "held" || a.disposition === "partial" || a.disposition === "update") && a.existingRef) {
        parts.push(`${a.existingRef}`);
      }
      if (a.citedText) parts.push(`— cited: "${a.citedText}"`);
      if (a.note) parts.push(`(${a.note})`);
      parts.push(`(source: ${a.source})`);
      return parts.join(" ");
    });
    sections.push(`COMPARE RESULTS (file new/partial/update atoms; held and skipped are pre-accounted; un-hold by filing with a reason if the cited entry doesn't contain the detail)\n${lines.join("\n")}`);
  }

  return sections.filter(Boolean).join("\n\n");
}

// ─── Compare step (#421) ──────────────────────────────────────────────

export const COMPARE_PROMPT = `You atomise one day of texts and compare each atom against the tester's CURRENT ENTRIES.

STEP 1 — ATOMISE. Find every self-contained fact, result, decision, milestone, preference, person detail, or plan item. Split compound statements. Merge restatements from the same input. A within-night correction → one atom with the final value.

Sources: m: refs (messages), dr: refs (design runs), f: refs (file chunks). ZOH's texts are context, not sources.

Kind rules (carry forward from the extraction prompt):
- Scores and counts are measured or scored things only (a test percentage, questions done out of a total, a timed run). A completion without a score ("finished the first book", "done with week 1") is a completion or milestone, not a score.
- A decision is a lasting choice that changes what they do ("switching to morning runs", "moving bedtime to 10:30"). A plan for one day ("tomorrow I'll do modules 3 and 4") is NOT a decision. A coaching preference ("shorter texts") is a preference, not a decision.
- Reactions and venting ("lungs on fire", "i hate mornings") are daily-summary lines, not atoms.
- Do not include: ZOH's words, one-day reactions or venting, anything the tracker already holds (the step, its status, proof), or vague passing mentions.
- Merge duplicates: when a fact comes from a file's content (a screenshot, a document, a photo), source the atom to the f: ref even if the tester's text repeats it, because the file pointer is what lets the coach open it later.
- Every file in NEW FILE CHUNKS must produce one or more atoms sourced to its f: ref, OR a "skipped" item (disposition "skipped") with a note explaining why it's not noteworthy (e.g. "selfie, no factual content"). No file may be silently skipped.

STEP 2 — COMPARE each atom against the CURRENT ENTRIES provided. Output one disposition:
- "new": not in memory at all → name the target page (p: ref or "create under <parent>").
- "partial": an entry holds part of it → say what's new and whether to "add" a new entry or "update" the cited one.
- "update": changes or corrects an existing entry (the cited ref) → history kept by replace_entry.
- "held": already said by a current entry. The existing entry must ACTUALLY CONTAIN this specific detail — not just be on the same topic. "Sister Anna" covers "has a sister named Anna" but NOT "Anna's getting married in June". "Runs at 6 am" covers "morning runner" but NOT "did a 5K on Saturday".

Examples across varied goals:
- Atom: "got 68% on section 3" — existing: "studying for the exam" → new (a result, not held by the study fact).
- Atom: "sister Anna" — existing e:abc "Sister Anna, lives in Boston" → held e:abc (covered).
- Atom: "Anna's getting married in June" — existing e:abc "Sister Anna, lives in Boston" → new (wedding is not in the entry).
- Atom: "moved bedtime to 10:30" — existing e:def "Bedtime at 11:00" → update e:def (corrects the time).
- Atom: "did 2.5 miles today" — existing e:ghi "Ran 2 miles on Tuesday" → new (different run, different day).
- Atom: "switched to morning runs" — existing e:jkl "Runs in the evening" → update e:jkl.

STEP 3 — Return a JSON array of objects. Each object has:
  disposition: "new" | "partial" | "update" | "held" | "skipped"
  text: the atom text (for "skipped": "not noteworthy")
  source: the m:/dr:/f: ref
  targetPage: (for "new" only, after confirming no existing entry matches) p: ref or page name. Place on the most specific page: root for cross-life, area for cross-goal, goal for this-goal, subpage for material/results at ~15+ entries.
  existingRef: (for "partial"/"update"/"held") e: ref
  citedText: (for "partial"/"update"/"held") the existing entry's text
  note: (for "skipped") why the file isn't noteworthy; (for "partial") what's new + "add" or "update"; (for "update") what changed

Output the JSON array only, no other text. If nothing to extract, return [].`;

/**
 * #421: runs before the writer each night. A Sonnet call that reads the day's texts plus the
 * tester's current entries, returns atoms with dispositions. Throws on unparseable response.
 */
export async function runCompareStep(
  model: ClaudeModel,
  transcript: string,
  designRuns: { id: string; purpose: string; step: string; why: string }[],
  fileChunkTexts: { ref: string; heading: string; text: string }[] | undefined,
  currentEntries: string,
): Promise<Atom[]> {
  const extra: string[] = [];
  if (designRuns.length > 0) {
    extra.push(`STEP DESIGNS TODAY:\n${designRuns.map((d) => `${designRunRef(d.id)} [${d.purpose}] step: ${d.step} — why: ${d.why}`).join("\n")}\nAlso extract durable insights from the designer's reasoning. Use the dr: ref as source.`);
  }
  if (fileChunkTexts?.length) {
    extra.push(`NEW FILE CHUNKS TODAY:\n${fileChunkTexts.map((c) => `${c.ref} [${c.heading}]: ${c.text.slice(0, 300)}`).join("\n")}\nFor files, extract structure (sections, counts), not every line.`);
  }
  const systemText = COMPARE_PROMPT + (extra.length ? "\n\n" + extra.join("\n\n") : "");
  const userContent = `${transcript}\n\nCURRENT ENTRIES\n${currentEntries || "(no entries yet)"}`;
  const response = await model.create({
    system: [{ type: "text", text: systemText }],
    messages: [{ role: "user", content: userContent }],
    tools: [],
    toolChoice: "none",
  });
  const text = response.content.find((b) => b.type === "text")?.text ?? "";
  if (response.stopReason !== "end_turn") throw new Error("Compare step response was cut off");
  const jsonStr = text.replace(/^```json?\s*/m, "").replace(/\s*```\s*$/m, "").trim();
  if (!jsonStr) return [];
  const raw = JSON.parse(jsonStr) as unknown;
  if (!Array.isArray(raw)) throw new Error(`Compare step returned non-array: ${typeof raw}`);
  return (raw as { disposition: string; text: string; source: string; targetPage?: string; existingRef?: string; citedText?: string; note?: string }[]).map((item, i) => {
    let disp = (["new", "partial", "update", "held", "skipped"].includes(item.disposition) ? item.disposition : "new") as Atom["disposition"];
    // "skipped" is only valid for f: sources; coerce to "new" otherwise
    if (disp === "skipped" && !String(item.source ?? "").trim().toLowerCase().startsWith("f:")) disp = "new";
    return {
    index: i + 1,
    disposition: disp,
    text: String(item.text ?? "").slice(0, 500),
    source: String(item.source ?? "").slice(0, 40),
    targetPage: item.targetPage ? String(item.targetPage).slice(0, 100) : undefined,
    existingRef: item.existingRef ? String(item.existingRef).slice(0, 40) : undefined,
    citedText: item.citedText ? String(item.citedText).slice(0, 500) : undefined,
    note: item.note ? String(item.note).slice(0, 300) : undefined,
  };
  });
}

/**
 * #421: build the compact entry listing for the compare step's input. Loads current/open
 * entries from the tester's memory tree, grouped by page path.
 */
export async function buildCompareInput(db: Db, tester: Tester, texts: Message[], opts?: { extraText?: string }): Promise<string> {
  const pages = await getPages(db, tester.id);
  const forgetTopics = await getForgetTopics(db, tester.id);

  // Collect inbound texts for name matching; #423: for calls, also match against transcript + card
  const inboundTexts = [
    ...texts.filter((m) => m.direction === "inbound").map((m) => (m.content ?? "").toLowerCase()),
    ...(opts?.extraText ? [opts.extraText.toLowerCase()] : []),
  ].join(" ");

  // Determine which pages to include
  const includedPages: typeof pages = [];
  const peoplePlacesKinds = new Set(["people", "places"]);
  const personPlaceKinds = new Set(["person", "place"]);

  for (const p of pages) {
    // Always include: root, coaching, areas, goals, and subpages (tiers 0-4)
    // Except People/Places root pages at tier 1 — only their children when mentioned
    if (peoplePlacesKinds.has(p.kind)) {
      // Include the People/Places root page itself (for tree context)
      includedPages.push(p);
    } else if (personPlaceKinds.has(p.kind)) {
      // Person/place pages: include only if title or otherNames appear in today's texts
      const names = [p.title, ...p.otherNames].map((n) => n.toLowerCase());
      if (names.some((n) => inboundTexts.includes(n))) {
        includedPages.push(p);
      }
    } else {
      // root, coaching, area, goal, project, and any subpages
      includedPages.push(p);
    }
  }

  // Build page path cache
  const pathCache = new Map<string, string>();
  for (const p of pages) {
    const parts = [p.title];
    let current = p;
    const seen = new Set([p.id]);
    while (current.parentId) {
      const parent = pages.find((pp) => pp.id === current.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      parts.unshift(parent.title);
      current = parent;
    }
    pathCache.set(p.id, parts.join(" > "));
  }

  // Gather all entries for included pages
  type EntryWithPage = { entry: Awaited<ReturnType<typeof getEntries>>[0]; pageId: string; pagePath: string };
  const allEntries: EntryWithPage[] = [];
  for (const p of includedPages) {
    if (peoplePlacesKinds.has(p.kind)) continue; // Don't load entries from People/Places root
    const entries = await getEntries(db, p.id);
    const current = entries.filter((e) => e.status === "current" || e.status === "open");
    for (const e of current) {
      allEntries.push({ entry: e, pageId: p.id, pagePath: pathCache.get(p.id) ?? p.title });
    }
  }

  // Filter out entries touching forget topics
  const filtered = forgetTopics.length > 0
    ? allEntries.filter((e) => {
        const entryText = (e.entry.text + " " + (e.entry.detail ?? "")).toLowerCase();
        return !forgetTopics.some((t) => entryText.includes(t.toLowerCase()));
      })
    : allEntries;

  // Cap at 400 entries, preferring active goal subpages, then root/coaching, then others
  const CAP = 400;
  let result: EntryWithPage[];
  if (filtered.length <= CAP) {
    result = filtered;
  } else {
    console.log(`buildCompareInput: ${filtered.length} entries exceeds cap of ${CAP}, prioritizing`);
    // Priority 1: entries from active goal pages and subpages
    const goalPageIds = new Set(pages.filter((p) => p.kind === "goal" && p.status === "active").map((p) => p.id));
    // Add children of goal pages
    for (const p of pages) {
      if (p.parentId && goalPageIds.has(p.parentId)) goalPageIds.add(p.id);
    }
    const priority1 = filtered.filter((e) => goalPageIds.has(e.pageId));
    // Priority 2: root and coaching
    const rootCoachIds = new Set(pages.filter((p) => p.kind === "root" || p.kind === "coaching").map((p) => p.id));
    const priority2 = filtered.filter((e) => rootCoachIds.has(e.pageId) && !goalPageIds.has(e.pageId));
    // Priority 3: everything else
    const priority3 = filtered.filter((e) => !goalPageIds.has(e.pageId) && !rootCoachIds.has(e.pageId));
    result = [...priority1, ...priority2, ...priority3].slice(0, CAP);
  }

  // Group by page path
  const byPage = new Map<string, EntryWithPage[]>();
  for (const e of result) {
    const existing = byPage.get(e.pagePath) ?? [];
    existing.push(e);
    byPage.set(e.pagePath, existing);
  }

  const lines: string[] = [];
  for (const [path, entries] of byPage) {
    lines.push(path);
    for (const e of entries) {
      lines.push(`  ${entryRef(e.entry.id)} [${e.entry.type}] ${e.entry.text}`);
    }
  }

  return lines.join("\n");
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

/** #423: single-pass call filing replaces per-piece + card check. All transcript pieces and the card in one run. */
const CALL_FILING_ONE_PASS = `FILING AN ONBOARDING CALL (not a day of texts): the material is the full transcript of their onboarding video call with a founder, plus the summary card the founders approved. File it under the rules above, as you would their texts, with these differences:
- Only what the tester said or agreed to is a source; the founder's words are context, like ZOH's texts. Speakers are labeled; the founder is the one asking about them.
- The source of everything you file is the call: cite it as {CALL}.
- The approved card wins where it and the transcript differ (a name, a number, a detail): file the card's version.
- Lines under "Not true:" on the card: find entries that say it and delete them with delete_entry (open their pages first). Nothing else is deleted.
- A line simply missing from the card was a summary choice, not a correction: file it from the transcript if it matters.
- A fact filed from texts before the call, then restated more precisely on the card: replace_entry with the card's version (an update, not a new entry).
- Open pages before writing, and prefer what's already there: correct or replace rather than adding the same fact again.
- Coaching holds only how they want to be coached (timing, tone, how hard to push, what not to do). Their life, job, schedule and habits go on the root or their area, by the same placement rules as texts.
- No daily summary.`;

/** A pass context with no day of texts: the call's (its source is the call), or a goal review's (#444). */
async function callContext(db: Db, checker: ClaudeModel, tester: Tester, callId: string | undefined, at: Date): Promise<WriterDayContext> {
  await ensureRequiredPages(db, tester, at);
  // #422: build file index for file pointer validation
  const { getTesterFiles } = await import("./files.js");
  const testerFiles = await getTesterFiles(db, tester.id, 100);
  const fileIndex = new Map<string, { messageId?: string; callId?: string }>();
  for (const f of testerFiles) {
    fileIndex.set(f.id, { messageId: f.messageId ?? undefined, callId: f.callId ?? undefined });
  }
  return {
    db, tester, date: localDate(at, tester.timeZone), at, openedPages: new Set(), createdPages: new Set(),
    wroteDaily: false, dayMessageIds: new Set(), checker, forgetTopics: await getForgetTopics(db, tester.id), callId,
    atoms: [], accountedItems: new Set(), dismissedItems: new Set(), designRunIds: new Set(), fileIndex,
    mediaOnlyMessageIds: new Set(), todayFileRefs: new Set(),
  };
}

/** #423: file the entire call in one pass — all transcript pieces + card, using the compare step.
 *  Replaces the per-piece fileCallPiece + checkCallCard approach. */
export async function fileCall(
  db: Db, writerModel: ClaudeModel, checker: ClaudeModel, tester: Tester,
  call: { id: string; card: string }, pieces: { label: string; text: string }[], at: Date,
  log?: Logger,
): Promise<void> {
  const ctx = await callContext(db, checker, tester, call.id, at);

  // Build the full transcript from all pieces
  const transcript = pieces.map((p) => `ONBOARDING CALL: ${p.label}\n${p.text}`).join("\n\n");

  // #423 fix: name-match person/place pages against transcript + card, not empty texts
  const callText = transcript + "\n" + call.card;
  const currentEntries = await buildCompareInput(db, tester, [], { extraText: callText });
  let atoms: Atom[] = [];
  try {
    atoms = await runCompareStep(writerModel, transcript + `\n\nTHE APPROVED CARD\n${call.card}`, [], undefined, currentEntries);
  } catch (firstErr) {
    log?.error({ contact: maskNumber(tester.phone), err: firstErr instanceof Error ? firstErr.message : String(firstErr) }, "Call compare step failed; retrying");
    try {
      atoms = await runCompareStep(writerModel, transcript + `\n\nTHE APPROVED CARD\n${call.card}`, [], undefined, currentEntries);
    } catch (retryErr) {
      log?.error({ contact: maskNumber(tester.phone), err: retryErr instanceof Error ? retryErr.message : String(retryErr) }, "Call compare step failed after retry; proceeding without atoms");
    }
  }

  // Pre-account held and skipped atoms
  for (const atom of atoms) {
    if (atom.disposition === "held" || atom.disposition === "skipped") ctx.accountedItems.add(atom.index);
  }
  ctx.atoms = atoms;

  const contextOpts: WriterContextOpts = { atoms };
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, ctx.date, contextOpts) },
    { type: "text", text: CALL_FILING_ONE_PASS.replaceAll("{CALL}", callRef(call.id)) },
  ];
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: `${transcript}\n\nTHE APPROVED CARD\n${call.card}` },
  ];
  await runWriterRounds(ctx, writerModel, system, messages, CALL_TOOLS);
}

// ─── #444: the goal reviews ─────────────────────────────────────────────

const GOAL_CLOSING_REVIEW = `REVIEWING A GOAL THAT JUST ENDED (not a day of texts): the goal "{TITLE}" was marked {STATUS}. While they worked on it, what ZOH learned was filed on its page, close to the work. From now on the page is history and the coach stops reading it each day, so anything on it that is still true about their life would be lost unless it moves somewhere ZOH still reads. This is the one chance to rescue it.
- The goal page is below, already open. For each knowledge entry, ask: with the goal gone, would this still be true and useful a month from now? If so, open the page it belongs on and move_entry it there: the goal's parent topic, or higher when it's about them in general.
- Leave what only mattered while the goal was running. It stays as the goal's history.
- An entry that was filed here by mistake (a fact about their sister, say) moves to the page it belongs on, for the same reason.
- If something worth keeping has no page that fits, create one under the placement rules above, then move it there.
- The goal's own record (commitments, milestones, rhythms, steps, logs, judgments) stays: it is what happened, and code refuses to move it.
Two examples from an exam goal. "Studies best before 7 am, before the kids are up" is about how they work, so it moves up to their root page. "Section 3's practice set is the hardest" only mattered for that exam, so it stays.
When nothing needs moving, do nothing: most of a goal page is history, and that's fine.`;

const GOAL_PLACEMENT_CHECK = `CHECKING WHERE A NEW GOAL PAGE SITS (not a day of texts): the goal page "{TITLE}" was just created under "{PARENT}". The tree is how ZOH finds things: a goal under the wrong topic gets read next to the wrong part of their life, and what's learned around it lands in the wrong place. Its spot was chosen in the moment, from a text or two; you have the whole tree and time to look.
- Ask which part of their life this goal belongs to, by meaning. An exam for work belongs under their career, even if it was first mentioned between two texts about the gym.
- Where it sits is usually right. Then do nothing.
- If another area clearly fits better, move_page it there. If no area fits, create one under the root (create_page, kind "area") and move it. Everything on the page moves with it.
- If two places fit about equally, leave it where it is: a move should have a clear reason, because the coach has already been reading it there.`;

/** One review of one goal page: the writer's rules, the tree, the page in full, and the tools to move things. */
async function reviewGoalPage(db: Db, writerModel: ClaudeModel, checker: ClaudeModel, tester: Tester, page: MemoryPage, instructions: string, at: Date): Promise<void> {
  const ctx = await callContext(db, checker, tester, undefined, at);
  ctx.openedPages.add(page.id);
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, ctx.date) },
    { type: "text", text: instructions },
  ];
  await runWriterRounds(ctx, writerModel, system, [{ role: "user", content: await renderPageFull(db, tester, page) }], GOAL_REVIEW_TOOLS);
}

/**
 * #444 (§12.2, §12.6): once per goal, in the nightly memory pass. A goal that ended has its durable knowledge moved
 * up the tree; every active goal page without a placement check gets one. A page is marked reviewed only
 * after its review ran, so a failed night tries again. Returns how many reviews ran.
 */
export async function reviewGoals(db: Db, writerModel: ClaudeModel, checker: ClaudeModel, tester: Tester, at: Date): Promise<number> {
  const goalPages = and(eq(memoryPages.testerId, tester.id), eq(memoryPages.kind, "goal"));
  const ended = await db.select().from(memoryPages).where(and(goalPages, inArray(memoryPages.status, ["done", "dropped"]), isNull(memoryPages.closingReviewedAt)));
  for (const page of ended) {
    await reviewGoalPage(db, writerModel, checker, tester, page, GOAL_CLOSING_REVIEW.replaceAll("{TITLE}", page.title).replaceAll("{STATUS}", page.status), at);
    await db.update(memoryPages).set({ closingReviewedAt: at }).where(eq(memoryPages.id, page.id));
  }
  const unchecked = await db.select().from(memoryPages).where(and(
    goalPages, eq(memoryPages.status, "active"), isNull(memoryPages.placementCheckedAt),
    lt(memoryPages.createdAt, at), // a page this very pass just made waits for tomorrow night
  ));
  for (const page of unchecked) {
    const parent = page.parentId ? await getPage(db, page.parentId) : undefined;
    await reviewGoalPage(db, writerModel, checker, tester, page, GOAL_PLACEMENT_CHECK.replaceAll("{TITLE}", page.title).replaceAll("{PARENT}", parent?.title ?? "the root"), at);
    await db.update(memoryPages).set({ placementCheckedAt: at }).where(eq(memoryPages.id, page.id));
  }
  return ended.length + unchecked.length;
}

export async function writeDay(
  db: Db,
  writerModel: ClaudeModel,
  checker: ClaudeModel,
  tester: Tester,
  date: string,
  at: Date,
  log?: Logger,
  /** #465 F27: atoms unfiled from the previous night, to include in tonight's pass. */
  previousUnfiled?: unknown[],
): Promise<boolean> {
  const texts = await textsOn(db, tester, date);
  if (!texts.some((m) => m.direction === "inbound")) return false;
  await ensureRequiredPages(db, tester, at);

  const forgetTopics = await getForgetTopics(db, tester.id);
  // Collect inbound message IDs for source validation
  const inboundMsgIds = new Set(texts.filter((m) => m.direction === "inbound").map((m) => m.id));

  // #445: steps are designed by the planning pass and filed as entries, so there are no design runs to file from.
  const designRuns: { id: string; purpose: string; step: string; why: string }[] = [];
  const designRunIds = new Set<string>();

  const [briefRow] = await db.select().from(plannerBriefs)
    .where(eq(plannerBriefs.testerId, tester.id))
    .orderBy(desc(plannerBriefs.at)).limit(1);
  const briefForDay = briefRow && localDate(briefRow.at, tester.timeZone) === date ? briefRow.brief : undefined;

  // #421: run compare step (uses the writer model — Sonnet — not Haiku)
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

  // #421: build compare input (current entries for comparison)
  const currentEntries = await buildCompareInput(db, tester, texts);

  let atoms: Atom[] = [];
  try {
    atoms = await runCompareStep(writerModel, transcript, designRuns, fileChunkTexts, currentEntries);
  } catch (err) {
    // Retry once on parse failure or cutoff
    try {
      atoms = await runCompareStep(writerModel, transcript, designRuns, fileChunkTexts, currentEntries);
    } catch (retryErr) {
      log?.error({ contact: maskNumber(tester.phone), date, err: retryErr instanceof Error ? retryErr.message : String(retryErr) }, "Compare step failed after retry");
      throw new Error("Compare step failed after retry");
    }
  }

  // #465 F27: add previous unfiled atoms to tonight's list so the writer sees and files them
  if (previousUnfiled?.length) {
    const maxIdx = atoms.length > 0 ? Math.max(...atoms.map(a => a.index)) : 0;
    const startIndex = maxIdx + 1;
    for (let i = 0; i < previousUnfiled.length; i++) {
      const prev = previousUnfiled[i] as Partial<Atom>;
      atoms.push({
        index: startIndex + i,
        disposition: prev.disposition ?? "new",
        text: prev.text ?? "",
        source: prev.source ?? "unfiled",
        targetPage: prev.targetPage,
        existingRef: prev.existingRef,
        citedText: prev.citedText,
        note: `(carried from previous night) ${prev.note ?? ""}`.trim(),
      });
    }
    log?.info({ contact: maskNumber(tester.phone), date, carried: previousUnfiled.length }, "Added previous unfiled atoms to tonight's list");
    // #465 F27: add carried atoms' source message IDs to the day set so validateSource accepts them
    for (let i = 0; i < previousUnfiled.length; i++) {
      const prev = previousUnfiled[i] as Partial<Atom>;
      const src = prev.source?.trim();
      if (src && src.startsWith("m:")) {
        const msg = await findMessage(db, tester, src);
        if (msg && msg.direction === "inbound") inboundMsgIds.add(msg.id);
      }
    }
  }

  // #421: pre-account held and skipped atoms
  const preAccounted = new Set<number>();
  for (const atom of atoms) {
    if (atom.disposition === "held" || atom.disposition === "skipped") preAccounted.add(atom.index);
  }

  // #422: build file index (file ID → originating message/call) for file pointer validation
  const { getTesterFiles } = await import("./files.js");
  const testerFiles = await getTesterFiles(db, tester.id, 100);
  const fileIndex = new Map<string, { messageId?: string; callId?: string }>();
  for (const f of testerFiles) {
    fileIndex.set(f.id, { messageId: f.messageId ?? undefined, callId: f.callId ?? undefined });
  }

  // Build media-only message set: messages with a file AND no meaningful text (content null/empty/≤30 chars)
  const mediaOnlyMessageIds = new Set<string>();
  for (const [, fileSrc] of fileIndex) {
    if (fileSrc.messageId && inboundMsgIds.has(fileSrc.messageId)) {
      const msg = texts.find((m) => m.id === fileSrc.messageId);
      if (msg && (!msg.content || msg.content.trim().length <= 30)) {
        mediaOnlyMessageIds.add(msg.id);
      }
    }
  }

  // Track today's file refs for unjudged-file detection
  const todayFileRefs = new Set(fileChunkTexts.map((c) => c.ref));

  // Unjudged files: files in NEW FILE CHUNKS with no atom sourced to them
  const judgedFileRefs = new Set(atoms.filter((a) => a.source.startsWith("f:")).map((a) => a.source));
  const unjudgedFiles = [...todayFileRefs].filter((ref) => !judgedFileRefs.has(ref));
  if (unjudgedFiles.length > 0) {
    log?.warn({ contact: maskNumber(tester.phone), date, unjudged: unjudgedFiles }, "Files with no atom from compare step");
  }

  const ctx: WriterDayContext = {
    db, tester, date, at, openedPages: new Set(), createdPages: new Set(),
    wroteDaily: false, dayMessageIds: inboundMsgIds, checker, forgetTopics,
    atoms, accountedItems: preAccounted, dismissedItems: new Set(), designRunIds, fileIndex,
    mediaOnlyMessageIds, todayFileRefs,
  };

  const contextOpts: WriterContextOpts = { atoms, designRuns, plannerBrief: briefForDay };
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, date, contextOpts) },
  ];
  const { loadDaySteps } = await import("../coach/today.js");
  const { weekStart } = await import("../coach/week.js");
  const daySteps = await loadDaySteps(db, tester.id, date, weekStart(date));
  const claudeMessages: Anthropic.MessageParam[] = [
    { role: "user", content: `TEXTS ON ${weekdayOf(date).toUpperCase()} ${date}\n${transcript}\n\n${stepLine(daySteps)}` },
  ];

  await runWriterRounds(ctx, writerModel, system, claudeMessages, WRITER_TOOLS);

  // If writer never wrote the daily summary, write a plain one
  if (!ctx.wroteDaily) {
    log?.warn({ contact: maskNumber(tester.phone), date }, "Memory pass wrote no daily summary; saving a plain one");
    const theirs = texts.filter((m) => m.direction === "inbound").length;
    const allMsgIds = await allMessageIdsOn(db, tester, date);
    await writeDaily(db, tester.id, date, `${theirs} text${theirs === 1 ? "" : "s"} from them; no summary written.`, allMsgIds, at);
  }

  // #421: store atoms and counts in the daily row's metadata
  // #465 F27: also store unfiled atoms so the next night can pick them up
  const unfiledAtoms = ctx.atoms.filter(a => !ctx.accountedItems.has(a.index) && !ctx.dismissedItems.has(a.index));
  if (ctx.atoms.length > 0) {
    const atomRecords = ctx.atoms.map((a) => ({
      index: a.index, disposition: a.disposition, text: a.text, source: a.source,
      targetPage: a.targetPage, existingRef: a.existingRef, citedText: a.citedText, note: a.note,
    }));
    const counts = {
      total: ctx.atoms.length,
      new: ctx.atoms.filter((a) => a.disposition === "new").length,
      partial: ctx.atoms.filter((a) => a.disposition === "partial").length,
      update: ctx.atoms.filter((a) => a.disposition === "update").length,
      held: ctx.atoms.filter((a) => a.disposition === "held").length,
      skipped: ctx.atoms.filter((a) => a.disposition === "skipped").length,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- metadata is a flexible jsonb column
    const nightMeta: any = { atoms: atomRecords, counts };
    if (unjudgedFiles.length > 0) nightMeta.unjudgedFiles = unjudgedFiles;
    if (unfiledAtoms.length > 0) {
      nightMeta.unfiled_atoms = unfiledAtoms.map((a) => ({
        index: a.index, disposition: a.disposition, text: a.text, source: a.source,
        targetPage: a.targetPage, existingRef: a.existingRef, citedText: a.citedText, note: a.note,
      }));
    }
    await db.update(memoryDaily)
      .set({ metadata: nightMeta })
      .where(and(eq(memoryDaily.testerId, tester.id), eq(memoryDaily.date, date)));
  }

  // Record atom counts per night
  const atomCount = ctx.atoms.length;
  const dismissedCount = ctx.dismissedItems.size;
  const filedCount = ctx.accountedItems.size - dismissedCount;
  if (atomCount > 0) {
    log?.info({ contact: maskNumber(tester.phone), date, atoms: atomCount, filed: filedCount, dismissed: dismissedCount,
      held: ctx.atoms.filter((a) => a.disposition === "held").length }, "compare.counts");
  }

  // #465 F27: a run with unfiled facts is not complete — alert and carry them forward
  if (unfiledAtoms.length > 0) {
    log?.warn({ contact: maskNumber(tester.phone), date, unfiled: unfiledAtoms.length }, "Memory pass finished with unfiled atoms");
    return false;
  }

  return true;
}

/**
 * #465 F27: store unfiled atoms from a writeDay run into personNoteRuns.unfiledAtoms
 * so the next night's pass can include them. Creates the row if none exists for this date.
 * If atoms were already unfiled from a previous night (second failure), raises a founder alert.
 */
export async function storeUnfiledAtoms(db: Db, testerId: string, date: string, at: Date): Promise<void> {
  const { personNoteRuns, consoleMessages } = await import("../db/schema.js");
  // Read unfiled atoms from the daily metadata
  const [daily] = await db.select().from(memoryDaily)
    .where(and(eq(memoryDaily.testerId, testerId), eq(memoryDaily.date, date)));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const meta = daily?.metadata as any;
  if (!meta?.unfiled_atoms?.length) return;

  // Check if there's already a row with unfiled atoms (second failure → alert)
  const [existing] = await db.select().from(personNoteRuns)
    .where(and(eq(personNoteRuns.testerId, testerId), isNotNull(personNoteRuns.unfiledAtoms)))
    .limit(1);
  if (existing) {
    // Second failure: raise a founder alert
    await db.insert(consoleMessages).values({
      testerId,
      kind: "alert",
      topic: "unfiled_atoms",
      body: `Memory atoms unfiled for two nights (${(meta.unfiled_atoms as unknown[]).length} atoms on ${date}). The writer couldn't file them; a manual check may be needed.`,
      author: "system",
      createdAt: at,
    });
  }

  // Find or create a personNoteRuns row for this date
  let [run] = await db.select().from(personNoteRuns)
    .where(and(eq(personNoteRuns.testerId, testerId), eq(personNoteRuns.date, date)))
    .orderBy(desc(personNoteRuns.startedAt))
    .limit(1);
  if (!run) {
    [run] = await db.insert(personNoteRuns)
      .values({ testerId, date, startedAt: at, status: "succeeded" })
      .returning();
  }
  await db.update(personNoteRuns)
    .set({ unfiledAtoms: meta.unfiled_atoms })
    .where(eq(personNoteRuns.id, run!.id));
}

/**
 * #465 F27: load unfiled atoms from personNoteRuns for this tester.
 * Returns the atom objects or []. Does NOT clear them yet — the caller
 * clears them only after writeDay has filed them (via clearUnfiledAtoms).
 */
export async function loadUnfiledAtoms(db: Db, testerId: string): Promise<unknown[]> {
  const { personNoteRuns } = await import("../db/schema.js");
  const [run] = await db.select().from(personNoteRuns)
    .where(and(eq(personNoteRuns.testerId, testerId), isNotNull(personNoteRuns.unfiledAtoms)))
    .orderBy(desc(personNoteRuns.startedAt))
    .limit(1);
  if (!run?.unfiledAtoms) return [];
  return Array.isArray(run.unfiledAtoms) ? run.unfiledAtoms : [];
}

/**
 * #465 F27: clear unfiled atoms after they've been filed successfully.
 */
export async function clearUnfiledAtoms(db: Db, testerId: string): Promise<void> {
  const { personNoteRuns } = await import("../db/schema.js");
  await db.update(personNoteRuns)
    .set({ unfiledAtoms: null })
    .where(and(eq(personNoteRuns.testerId, testerId), isNotNull(personNoteRuns.unfiledAtoms)));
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
    // #421: show atom counts and details in dump mode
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
      sections.push("DAILY SUMMARIES (with atom counts)");
      for (const d of dailies) {
        const entryCounts = byDate.get(d.date);
        const entryStr = entryCounts ? ` [filed: ${[...entryCounts.entries()].map(([t, n]) => `${n} ${t}`).join(", ")}]` : "";

        // #421: show atom metadata if present
        const meta = d.metadata as { atoms: { index: number; disposition: string; text: string; source: string; targetPage?: string; existingRef?: string; citedText?: string; note?: string }[]; counts: { total: number; new: number; partial: number; update: number; held: number; skipped?: number }; unjudgedFiles?: string[] } | null;
        if (meta?.counts) {
          const c = meta.counts;
          const skippedStr = c.skipped ? `, ${c.skipped} skipped` : "";
          const unjudgedStr = meta.unjudgedFiles?.length ? ` ⚠ ${meta.unjudgedFiles.length} unjudged file(s): ${meta.unjudgedFiles.join(", ")}` : "";
          const atomStr = ` [${c.total} atoms: ${c.new} new, ${c.partial} partial, ${c.update} update, ${c.held} held${skippedStr}]${unjudgedStr}`;
          sections.push(`${d.date}:${atomStr}${entryStr} ${d.summary}`);
          // Show each atom
          for (const a of meta.atoms) {
            const parts = [`  #${a.index} [${a.disposition}] "${a.text}"`];
            if (a.disposition === "new" && a.targetPage) parts.push(`→ ${a.targetPage}`);
            if (a.existingRef) parts.push(a.existingRef);
            if (a.citedText) parts.push(`— cited: "${a.citedText}"`);
            if (a.note) parts.push(`(${a.note})`);
            sections.push(parts.join(" "));
          }
        } else {
          sections.push(`${d.date}:${entryStr} ${d.summary}`);
        }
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

  // #422 fix: batch-load sources for all current entries (one query)
  const coachSourcesMap = await getEntrySourcesBatch(db, current.map((e) => e.id));
  for (const e of current) {
    const people = await getEntryPeople(db, e.id);
    const ppl = people.length > 0 ? ` [people: ${people.map((p) => pageRef(p.id)).join(", ")}]` : "";
    const when = e.when ? ` (${e.when})` : "";
    const asOf = e.asOf && !e.text.includes(e.asOf) ? ` (as of ${e.asOf})` : "";
    lines.push(`- ${entryRef(e.id)} [${e.type}] ${e.text}${when}${asOf}${ppl}`);
    if (e.detail) lines.push(`  Detail: ${e.detail}`);
    // #422: show file pointers from batch-loaded sources
    for (const s of coachSourcesMap.get(e.id) ?? []) {
      if (s.kind === "file") {
        const pagesStr = s.pages ? ` pp. ${s.pages}` : "";
        lines.push(`  → full text: f:${s.refId.slice(0, 8)}${pagesStr} (read_file)`);
      }
    }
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

  // #420 fix: the try/catch was dead code (sql`` is a template literal, not a query execution).
  // websearch_to_tsquery with sanitised input is enough.
  const qSql = sql`websearch_to_tsquery('english', ${sanitized})`;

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

    // 5. #411: file chunks — #426: use shared source-time filter so pre-reset files don't surface
    const { fileChunkWhere } = await import("./files.js");
    const { onboardingCalls } = await import("../db/schema.js");
    const chunkDoc = sql`${fileChunks.text}`;
    const chunkRows = await db
      .select({ chunkId: fileChunks.id, fileId: files.id, kind: files.kind, pageFrom: fileChunks.pageFrom, score: rankFn(chunkDoc), snippet: headlineFn(chunkDoc) })
      .from(fileChunks)
      .innerJoin(files, eqOp(files.id, fileChunks.fileId))
      .leftJoin(messages, eqOp(files.messageId, messages.id))
      .leftJoin(onboardingCalls, eqOp(files.callId, onboardingCalls.id))
      .where(andOp(fileChunkWhere(db, tester), matchFn(chunkDoc)))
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
