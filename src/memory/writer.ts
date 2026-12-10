import type Anthropic from "@anthropic-ai/sdk";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import { memoryPages, stepDays, testerGoals, type MemoryPage, type Message, type StepDay, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { addDays, localClock, weekdayOf } from "../time.js";
import { maskNumber, type Logger } from "../pipeline/inbound.js";
import { messageTime } from "./helpers.js";
import { stepLine, transcriptLine } from "./keeper.js";
import {
  addEntry,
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
    type: z.enum(["fact", "note", "unsure", "todo", "event", "followup"]),
    text: text(500),
    detail: text(1000).optional(),
    when: text(10).optional(),
    as_of: text(10).optional(),
    people: z.array(ref).max(5).optional(),
    source: ref,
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
  delete_entry: z.object({ entry: ref, why: text(300) }).strict(),
};

type WriterToolName = keyof typeof schemas;

export const WRITER_TOOLS: Anthropic.Tool[] = [
  { name: "open_pages", description: "Read pages in full (p: refs). Must open a page before writing to it.", input_schema: obj({ pages: { type: "array", items: str("p: ref") } }, ["pages"]) },
  {
    name: "add_entry",
    description: "Add an entry to an opened page. type: fact/note/unsure/todo/event/followup. Dated types (todo/event/followup) need a 'when' date (YYYY-MM-DD). source: the m: ref of the tester's text it came from.",
    input_schema: obj({
      page: str("p: ref"), type: { type: "string", enum: ["fact", "note", "unsure", "todo", "event", "followup"] },
      text: str(), detail: str("Optional longer note"), when: str("YYYY-MM-DD, required for dated types"),
      as_of: str("Date the fact was true as of"), people: { type: "array", items: str("p: ref of a person page") },
      source: str("m: ref"),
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
  { name: "write_daily_summary", description: "Write the day's summary. Exactly once, required. What happened with their step, how they sounded, anything new. Passing mentions go here as one line, not as entries.", input_schema: obj({ text: str("A few sentences") }, ["text"]) },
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
}

type ToolOutcome = { ok: true; message: string } | { ok: false; error: string };

/** Check that a page has been opened or created this pass. */
function isWritable(ctx: WriterDayContext, pageId: string): boolean {
  return ctx.openedPages.has(pageId) || ctx.createdPages.has(pageId);
}

/** #284: how the writer cites the onboarding call as a source. */
export const callRef = (id: string) => `c:${id.slice(0, REF_LENGTH)}`;

/** Validate a source ref is from an inbound message on this day, or (#284) the call being filed. */
async function validateSource(ctx: WriterDayContext, sourceRef: string): Promise<{ ok: true; messageId?: string; callId?: string } | { ok: false; error: string }> {
  if (ctx.callId) {
    if (sourceRef.trim().toLowerCase() === callRef(ctx.callId)) return { ok: true, callId: ctx.callId };
    return { ok: false, error: `${sourceRef} isn't this call: cite it as ${callRef(ctx.callId)}.` };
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
      // Source validation
      const src = await validateSource(ctx, input.source);
      if (!src.ok) return { ok: false, error: src.error };
      // No inferences in the nightly pass
      // Dated types need a when
      if (["todo", "event", "followup"].includes(input.type) && !input.when) {
        return { ok: false, error: `${input.type} entries require a 'when' date.` };
      }
      // Sensitive check
      const textToCheck = [input.text, input.detail].filter(Boolean).join(" ");
      const rejection = await sensitiveCheck(ctx.checker, textToCheck, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };

      const people = await resolvePersonPages(ctx, input.people);
      const cl = { timeZone: ctx.tester.timeZone };
      const entry = await addEntry(ctx.db, {
        pageId: page.id, testerId: ctx.tester.id, type: input.type, text: input.text,
        detail: input.detail, when: input.when, asOf: input.as_of, origin: "stated",
        sourceMessageId: src.messageId, sourceCallId: src.callId, learnedOn: ctx.date, people,
      }, ctx.at, cl);
      return { ok: true, message: `Added ${entryRef(entry.id)} to ${pageRef(page.id)}: ${entry.text}` };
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
      // Sensitive check
      const rejection = await sensitiveCheck(ctx.checker, input.text, ctx.forgetTopics);
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
      const allMsgIds = await allMessageIdsOn(ctx.db, ctx.tester, ctx.date);
      await writeDaily(ctx.db, ctx.tester.id, ctx.date, input.text, allMsgIds, ctx.at);
      ctx.wroteDaily = true;
      return { ok: true, message: "Daily summary saved. Stop now unless something is still unfiled." };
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

## Tracker data — do not copy
The day's tracker records (THE STEP THAT DAY) are already recorded by the app. Never file them as entries: no events for planned or completed steps, no notes about the plan details, no facts about times, distances, or proof results. Only file **durable meaning the tester expressed**: why the goal matters, what works and what doesn't ("big batch on Sunday", "easier with someone"), a reason for a miss in their words. One day's reactions ("lungs on fire", "gas station hot dog", "read 5 pages") go in the daily summary, never on a page.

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
Only what the tester stated or agreed to about how they want to be coached: quiet hours, nudging style, tone requests. A "yes" or "ya" to ZOH's proposal counts as stated ("Want me to keep texts out of 2am to 11am?" + "yes pls" → stated: don't text 2am-11am). Never observed texting style, reply timing, reply length, or tone — those wait for the weekly pass. Never put tracker data here (the plan, step schedule, study plan details): those are recorded by the app.

## Goal pages
Every tracker goal must have exactly one goal page under its area by the end of your pass. Goal pages hold only lasting lessons: what works, what doesn't, why the goal matters, a reason they gave for a miss. When a new goal appears in the tracker records, create its area (if new) and goal page. When a goal is switched, mark the old page "past" and add a "leads_to" link with the reason.

## Sensitive content
Every write passes a privacy check. It rejects health, medication, mental-health and money details beyond what their step needs, and anything about a topic they asked to forget. If rejected, drop or reword it.

## Daily summary
write_daily_summary exactly once (required). Describe the person's day only: what happened, how they sounded, anything new they said. Never narrate what you filed, created, left out or decided ("I created", "I filed", "I left out"). Never mention that something sensitive was omitted. Never list what wasn't mentioned ("X wasn't mentioned today"). Never repeat open items or pending requests ("the friends ask is still open") — those are already tracked as entries.`;

// ─── Context building ───────────────────────────────────────────────────

async function writerContextBlock(db: Db, tester: Tester, date: string): Promise<string> {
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

  return [
    `TESTER: ${tester.name ?? "(name not given)"}, phase ${tester.phase}. Today you're filing ${weekdayOf(date)} ${date} (their time).`,
    goalInfos.length > 0 ? `TRACKER GOALS (use the slug as goal_slug when creating a goal page)\n${goalInfos.join("\n")}` : "",
    `TREE MAP (every page's path, kind, status, About — no entries; use open_pages to read)\n${treeLines.join("\n") || "(no pages yet)"}`,
    openDated.length > 0 ? `OPEN DATED ITEMS (todos, events, follow-ups)\n${datedLines.join("\n")}` : "",
    dailies.length > 0 ? `LAST ${dailies.length} DAILY SUMMARIES\n${dailyLines.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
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

  const [day] = await db.select().from(stepDays).where(and(eq(stepDays.testerId, tester.id), eq(stepDays.date, date)));
  const ctx: WriterDayContext = {
    db, tester, date, at, openedPages: new Set(), createdPages: new Set(),
    wroteDaily: false, dayMessageIds: inboundMsgIds, checker, forgetTopics,
  };

  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: WRITER_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
    { type: "text", text: await writerContextBlock(db, tester, date) },
  ];
  const transcript = texts.map((m) => transcriptLine(m, tester)).join("\n");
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
    sections.push("DAILY SUMMARIES");
    for (const d of dailies) {
      sections.push(`${d.date}: ${d.summary}`);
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
 * #258: Search memory with Postgres full-text search (websearch_to_tsquery + ts_rank),
 * the same approach as v1's searchMemory. Searches entries (current/open), page titles + about +
 * other names, daily summaries, and messages (via v1 searchMemory). Merges all hits by rank.
 */
export async function searchMemory(db: Db, tester: Tester, query: string, limit: number): Promise<SearchHit[]> {
  const { memoryStart, messageRef, mediaLabel, mediaText, messageTime } = await import("./helpers.js");
  const { memoryEntries, memoryPages, memoryDaily, memoryForgotten, messages } = await import("../db/schema.js");
  const { sql, desc, and: andOp, eq: eqOp, gte: gteOp, inArray: inOp, notInArray: notInOp } = await import("drizzle-orm");

  // #268: plainto_tsquery never throws on any input (websearch_to_tsquery throws on bare operators).
  // The old try/catch was dead: sql`` builds a template synchronously and never throws.
  const q = sql`plainto_tsquery('english', ${query})`;
  const match = (doc: ReturnType<typeof sql>) => sql`to_tsvector('english', ${doc}) @@ ${q}`;
  const rank = (doc: ReturnType<typeof sql>) => sql<number>`ts_rank(to_tsvector('english', ${doc}), ${q})`;

  // 1. Entries (current/open), indexed WITH the page's title + other_names so
  //    "Emma app" matches entries on Emma's page even when the entry text doesn't say "Emma".
  const entryDoc = sql`${memoryEntries.text} || ' ' || ${memoryPages.title} || ' ' || array_to_string(${memoryPages.otherNames}, ' ')`;
  const entryRows = await db
    .select({ id: memoryEntries.id, text: memoryEntries.text, learnedOn: memoryEntries.learnedOn, createdAt: memoryEntries.createdAt, pageTitle: memoryPages.title, score: rank(entryDoc) })
    .from(memoryEntries)
    .innerJoin(memoryPages, eqOp(memoryPages.id, memoryEntries.pageId))
    .where(andOp(eqOp(memoryEntries.testerId, tester.id), inOp(memoryEntries.status, ["current", "open"]), match(entryDoc)))
    .orderBy(desc(rank(entryDoc)))
    .limit(limit);

  // 2. Pages (title + about + other_names). When a page matches, also return its top entries.
  const pageDoc = sql`${memoryPages.title} || ' ' || coalesce(${memoryPages.about}, '') || ' ' || array_to_string(${memoryPages.otherNames}, ' ')`;
  const pageRows = await db
    .select({ id: memoryPages.id, title: memoryPages.title, about: memoryPages.about, createdAt: memoryPages.createdAt, score: rank(pageDoc) })
    .from(memoryPages)
    .where(andOp(eqOp(memoryPages.testerId, tester.id), match(pageDoc)))
    .orderBy(desc(rank(pageDoc)))
    .limit(limit);
  // For each matching page, fetch its current/open entries so the coach sees content, not just the title.
  const pageEntries = new Map<string, string[]>();
  if (pageRows.length > 0) {
    const pageIds = pageRows.map((r) => r.id);
    const entries = await db
      .select({ pageId: memoryEntries.pageId, text: memoryEntries.text })
      .from(memoryEntries)
      .where(andOp(inOp(memoryEntries.pageId, pageIds), inOp(memoryEntries.status, ["current", "open"])));
    for (const e of entries) (pageEntries.get(e.pageId) ?? (pageEntries.set(e.pageId, []), pageEntries.get(e.pageId)!)).push(e.text);
  }

  // 3. Daily summaries
  const dailyDoc = sql`${memoryDaily.summary}`;
  const dailyRows = await db
    .select({ date: memoryDaily.date, summary: memoryDaily.summary, score: rank(dailyDoc) })
    .from(memoryDaily)
    .where(andOp(eqOp(memoryDaily.testerId, tester.id), match(dailyDoc)))
    .orderBy(desc(rank(dailyDoc)))
    .limit(limit);

  // 4. Messages (full-text search, skipping forgotten texts)
  const forgotten = db.select({ id: memoryForgotten.messageId }).from(memoryForgotten).where(eqOp(memoryForgotten.testerId, tester.id));
  const msgDoc = sql`coalesce(${messages.content}, '') || ' ' || coalesce(${messages.transcript}, '') || ' ' || coalesce(${messages.description}, '')`;
  const msgRows = await db
    .select({ message: messages, score: rank(msgDoc) })
    .from(messages)
    .where(andOp(eqOp(messages.contactNumber, tester.phone), gteOp(messages.createdAt, memoryStart(tester)), notInOp(messages.id, forgotten), match(msgDoc)))
    .orderBy(desc(rank(msgDoc)))
    .limit(limit);

  // Merge all hits with scores, sort by rank
  const ld = localDate;
  const scored: (SearchHit & { score: number })[] = [
    ...entryRows.map((r) => ({ ref: entryRef(r.id), where: `entry on ${r.pageTitle}`, date: r.learnedOn ?? ld(r.createdAt, tester.timeZone), text: r.text, score: r.score })),
    ...pageRows.map((r) => {
      const entries = pageEntries.get(r.id) ?? [];
      const entryPreview = entries.length > 0 ? ` | entries: ${entries.slice(0, 3).join("; ").slice(0, 200)}` : "";
      return { ref: pageRef(r.id), where: "page", date: ld(r.createdAt, tester.timeZone), text: `${r.title}${r.about ? ` — ${r.about}` : ""}${entryPreview}`, score: r.score };
    }),
    ...dailyRows.map((r) => ({ ref: `d:${r.date}`, where: "daily", date: r.date, text: r.summary, score: r.score })),
    ...msgRows.map((r) => ({
      ref: messageRef(r.message.id),
      where: r.message.direction === "inbound" ? (r.message.mediaUrl ? `their ${mediaLabel(r.message)}` : "their text") : "ZOH's text",
      date: ld(messageTime(r.message), tester.timeZone),
      text: r.message.mediaUrl ? mediaText(r.message) : (r.message.content ?? ""),
      score: r.score,
    })),
  ];
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);
}
