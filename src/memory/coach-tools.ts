import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

/** #465 N5: forget-identification and summary rewrites need room beyond the checker's default 256. */
const CHECKER_EXTENDED_MAX_TOKENS = 2048;
import type { Db } from "../db/client.js";
import { clearCoaching, markOverridden } from "../coaching/coaching.js";
import { memoryEntries, memoryEntryAccountability, memoryForgotten, messages, scheduleEntries, schedulePointers, type Message, type Tester } from "../db/schema.js";
import { localDate } from "../coach/state.js";
import { readDocument } from "../media/documents.js";
import { prepareImageForClaude } from "../media/images.js";
import { extensionOf, mediaKind, type MediaStore } from "../media/storage.js";
import { updateTester } from "../testers/testers.js";
import type { VideoWatcher } from "../video/gemini.js";
import { findMessage, mediaLabel, messageTime } from "./helpers.js";
import {
  addAccountabilityDetail,
  addEntry,
  addForgetTopic,
  clearForgetTopics,
  closeEntry,
  deleteMemory,
  deletePage,
  ensureRequiredPages,
  findEntry,
  findMessageForSource,
  findPage,
  updatePage,
  getDailiesWithMessages,
  getEntries,
  getForgetTopics,
  deleteEntryWithHistory,
  replaceEntry,
  updateDailySummary,
  entryRef,
  pageRef,
} from "./store.js";
// sensitiveCheck imported lazily to avoid circular imports through keeper.ts → coach.ts
const loadSensitiveCheck = () => import("./writer.js").then((m) => m.sensitiveCheck);

/** Check whether a message's timings contain a forget tool call whose error/result mentions "would end". */
function checkForgetToolCalls(timings: Record<string, unknown> | null): boolean {
  return extractForgetRefusal(timings) !== null;
}

/**
 * Extract e: refs from a forget tool call's "would end" refusal stored in a message's timings.
 * Returns the array of e: refs if found, or null if no matching refusal exists.
 * The refusal format puts [e:abcd1234] tags first so they survive the 500-char truncation.
 */
function extractForgetRefusal(timings: Record<string, unknown> | null): string[] | null {
  const raw = timings?.tool_calls;
  if (!raw) return null;
  try {
    const calls = JSON.parse(String(raw)) as { name: string; error?: string; result?: string }[];
    for (const c of calls) {
      if (c.name !== "forget") continue;
      const text = c.error ?? c.result ?? "";
      if (!text.includes("would end")) continue;
      // Extract [e:xxxxxxxx] refs from the refusal text
      const refs = [...text.matchAll(/\[e:([a-f0-9]{8})\]/g)].map(m => `e:${m[1]}`);
      return refs;
    }
    return null;
  } catch { return null; }
}

/**
 * The coach's memory tools (spec: GitHub issue "Coach memory"): saving a stated preference the
 * moment it's said, forgetting, and looking things up. Lookups are capped per reply in code.
 */

/** Opens and searches per reply, together. */
export const MAX_LOOKUPS = 7;
/** Of those, searches. */
export const MAX_SEARCHES = 4;

const text = (max: number) => z.string().trim().min(1).max(max);

const schemas = {
  save_preference: z.object({ preference: text(160), replaces: z.array(text(40)).max(5).optional(), overrides_guidance: z.array(text(40)).max(5).optional() }).strict(),
  open_pages: z.object({ pages: z.array(text(40)).min(1).max(MAX_LOOKUPS), history: z.boolean().optional() }).strict(),
  search_memory: z.object({ query: text(120) }).strict(),
  open_file: z.object({ ref: text(40), question: text(300).optional() }).strict(),
  forget: z
    .object({
      facts: z.array(text(40)).max(10).optional(),
      pages: z.array(text(40)).max(5).optional(),
      // #250 decision 8: no length limit can make forget fail; a long topic is trimmed, not rejected.
      note: z.string().trim().min(1).optional(),
      everything: z.boolean().optional(),
      // #465: when forgetting would end a commitment/rhythm, the coach confirms with the person
      // first, then passes their confirming words here. Code verifies via findQuotedYes.
      confirmed_with: z.string().trim().min(1).optional(),
    })
    .strict(),
  add_item: z.object({ type: z.enum(["todo", "followup"]), text: text(300), date: text(10), page: text(40).optional(), commitment: text(40).optional() }).strict(),
  close_item: z.object({ ref: text(40), status: z.enum(["done", "dropped"]), quoted_words: text(500).optional() }).strict(),
  close_goal: z.object({ page: text(40), status: z.enum(["done", "dropped"]), quoted_words: text(500) }).strict(),
  // #410: read-only query tools
  open_items: z.object({}).strict(),
  results: z.object({ goal: text(40) }).strict(),
  history: z.object({ entry: text(40) }).strict(),
  // #411: file search tools
  search_files: z.object({ query: text(120) }).strict(),
  read_file: z.object({ file: text(40), page: z.number().int().optional() }).strict(),
};

export type MemoryToolName = keyof typeof schemas;
export const MEMORY_TOOL_NAMES = Object.keys(schemas) as MemoryToolName[];
/** Available before the plan locks too: a style request can come at any time. */
export const ALWAYS_MEMORY_TOOLS: MemoryToolName[] = ["save_preference"];

/** Memory tool definitions: lookups, preference save, forget, add/close items. */
export const MEMORY_TOOL_DEFINITIONS: Anthropic.Tool[] = [
  {
    name: "save_preference",
    description:
      'Save how they want to be coached (style, nudging, proof, timing: "no emojis", "chill out", "voice notes instead of photos") the moment they say it, so it holds in every text from then on. Proof can change form but is never dropped, because a kept step depends on it.',
    input_schema: {
      type: "object",
      properties: {
        preference: { type: "string" },
        replaces: { type: "array", items: { type: "string" }, description: "e: refs of learned preferences it overrides" },
        overrides_guidance: { type: "array", items: { type: "string" }, description: "g: refs of team guidance lines it goes against (they win; the team is told)" },
      },
      required: ["preference"],
    },
  },
  {
    name: "open_pages",
    description: `Read memory pages in full (p: refs from the tree map) for the whole story on a person, a thread or a part of their life the tree routes: worth it whenever a detail would make your reply theirs. Up to ${MAX_LOOKUPS} lookups a reply.`,
    input_schema: {
      type: "object",
      properties: { pages: { type: "array", items: { type: "string" } }, history: { type: "boolean", description: "Include expired, done and dropped entries (what used to be true)" } },
      required: ["pages"],
    },
  },
  {
    name: "search_memory",
    description: `Search everything they've shared (entries, page titles, daily summaries, every older text, file chunks by their words) to connect what they say now with weeks ago. Supports quoted phrases ("sister's wedding"), OR (wedding OR birthday), and -word to exclude. Falls back to OR of words when AND finds nothing. At most ${MAX_SEARCHES} a reply.`,
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "open_file",
    description: `Open a file they sent before (an m: ref from FILES THEY SENT in memory, or from search_memory): a document in full, a photo to look at again, a voice note's words, a video watched again with your question. When they ask about one you can't see in the conversation, answer from the file itself, since its one-line summary leaves most of it out. Counts as a lookup.`,
    input_schema: {
      type: "object",
      properties: { ref: { type: "string" }, question: { type: "string", description: "For a video: what to look for (their question)" } },
      required: ["ref"],
    },
  },
  {
    name: "forget",
    description:
      "They asked you to forget something. facts: the e: refs to remove. pages: p: refs of a person or subject page to remove whole (\"forget my dog\"). note: a few neutral words naming it (\"his job\", \"his ex\"), always: later replies and the overnight pass see it was forgotten on purpose and never file it again. everything: true only for \"forget everything\". When this would end a commitment or rhythm, the tool returns ok:false with what would end; ask the person first, because ending what they agreed to needs their word, then call again with confirmed_with set to their confirming words. Confirm in one line and never bring it up again.",
    input_schema: {
      type: "object",
      properties: {
        facts: { type: "array", items: { type: "string" } },
        pages: { type: "array", items: { type: "string" } },
        note: { type: "string" },
        everything: { type: "boolean" },
        confirmed_with: { type: "string", description: "The person's words confirming the forget, because code verifies they said it after ZOH asked about ending a commitment or rhythm." },
      },
    },
  },
  {
    name: "add_item",
    description:
      "Add a reminder or follow-up they asked for (a real date). Close it with close_item when it's done or off. type: 'todo' (a task they want to do) or 'followup' (something to bring up later). date: YYYY-MM-DD when it's due; proposes a date if they don't give one. page: p: ref of the page it belongs to (default: root).",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["todo", "followup"] },
        text: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        page: { type: "string", description: "p: ref (optional, default root)" },
        commitment: { type: "string", description: "e: ref of the commitment it belongs to (optional). While it is open and not yet due, that commitment isn't flagged as stalled: use it when they're waiting on someone." },
      },
      required: ["type", "text", "date"],
    },
  },
  {
    name: "close_item",
    description: "Close an open item (todo or followup) when it's done or no longer relevant, or a commitment or rhythm that is reached or dropped. ref: the e: ref of the entry. status: 'done' or 'dropped'. For commitments and rhythms, quoted_words is required: quote the person's own words saying it's done or they want to stop, because ending what they agreed to needs their word.",
    input_schema: {
      type: "object",
      properties: { ref: { type: "string" }, status: { type: "string", enum: ["done", "dropped"] }, quoted_words: { type: "string", description: "The person's own words saying it's done or they want to stop, because code verifies the quote appears in a recent message from them." } },
      required: ["ref", "status"],
    },
  },
  {
    name: "close_goal",
    description: "Close a goal page as done or dropped, only after the person confirms the goal is finished or they want to stop, because closing a goal they haven't confirmed loses their trust. Quote their words in quoted_words. The goal leaves the coach's daily view and gets a nightly closing review.",
    input_schema: {
      type: "object",
      properties: { page: { type: "string", description: "p: ref of the goal page" }, status: { type: "string", enum: ["done", "dropped"] }, quoted_words: { type: "string", description: "The person's own words confirming the goal is done or they want to stop, because code verifies the quote appears in a recent message from them." } },
      required: ["page", "status", "quoted_words"],
    },
  },
  {
    name: "open_items",
    description: "All open items (todos, events, follow-ups, milestones) grouped: overdue, today, this week, and undated. A quick check before designing a step or replying about what's pending.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "results",
    description: "A goal's progress: what they've logged toward it, with amounts, and reported scores (result entries), newest first. goal: the goal page's p: ref, or its slug.",
    input_schema: { type: "object", properties: { goal: { type: "string", description: "The goal page's p: ref, or the goal slug" } }, required: ["goal"] },
  },
  {
    name: "history",
    description: "An entry's replacement chain: what it replaced and what replaced it. entry: the e: ref.",
    input_schema: { type: "object", properties: { entry: { type: "string", description: "e: ref" } }, required: ["entry"] },
  },
  {
    name: "search_files",
    description: "Search inside files they've sent (photos, documents, voice notes, videos) by their text content. Returns matching chunks with a snippet. Counts as a search.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "read_file",
    description: "Read a file's chunks: its full text, page by page or in time order. file: the f: ref from search_files or the file index. page: optional page number for documents. Counts as a lookup.",
    input_schema: { type: "object", properties: { file: { type: "string", description: "f: ref" }, page: { type: "integer", description: "Optional page number" } }, required: ["file"] },
  },
];

/** Lookups used so far in one reply. */
export interface LookupBudget {
  lookups: number;
  searches: number;
  /** #312: the step designer's own caps; a reply uses MAX_LOOKUPS and MAX_SEARCHES. */
  maxLookups?: number;
  maxSearches?: number;
}

/** #163: what open_file shows Claude beyond words: a photo or a PDF. */
export type FileBlock = Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam;

export type MemoryToolResult =
  | { ok: true; message: string; tester: Tester; memoryChanged?: boolean; blocks?: FileBlock[] }
  | { ok: false; error: string };

/**
 * Runs one memory tool for the coach. `sourceMessageId` is the text being answered (what a stated
 * preference cites). Never throws for bad input: the model gets the error back.
 */
export async function runMemoryTool(
  db: Db,
  tester: Tester,
  name: string,
  rawInput: unknown,
  ctx: { at: Date; budget: LookupBudget; sourceMessageId?: string; media?: MediaStore; watcher?: VideoWatcher; checker: import("../claude/replier.js").ClaudeModel; replan?: (tester: Tester, now: Date) => void; scheduleHook?: import("./store.js").ScheduleHook },
): Promise<MemoryToolResult> {
  if (!(name in schemas)) return { ok: false, error: `Unknown tool "${name}"` };
  const parsed = schemas[name as MemoryToolName].safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
  }
  const { at, budget } = ctx;
  const spent = "Lookup limit reached for this reply: answer with what you have.";

  switch (name as MemoryToolName) {
    case "save_preference": {
      const { preference, replaces, overrides_guidance } = parsed.data as z.infer<typeof schemas.save_preference>;
      // #158: their word beats the team's guidance; the line is marked and the founders are told.
      const clashed: string[] = [];
      for (const ref of overrides_guidance ?? []) {
        const line = await markOverridden(db, tester, ref, preference, at);
        if (line) clashed.push(line.text);
      }
      // The source message is the text being answered, or the tester's most recent text.
      const sourceId = ctx.sourceMessageId ?? await findMessageForSource(db, tester);
      if (!sourceId) {
        return { ok: false, error: "Cannot save preference: no source message found for this tester." };
      }
      const doSensitiveCheck = await loadSensitiveCheck();
      const { coaching } = await ensureRequiredPages(db, tester, at);
      const fTopics = await getForgetTopics(db, tester.id);
      const rejection = ctx.checker ? await doSensitiveCheck(ctx.checker, preference, fTopics) : null;
      const entryData = {
        pageId: coaching.id, testerId: tester.id, type: "note" as const,
        sourceMessageId: sourceId, learnedOn: localDate(at, tester.timeZone),
      };
      if (rejection) {
        // #465 N2: report what actually happened instead of a false "Preference saved"
        const { classifyPreference } = await import("./writer.js");
        const classification = await classifyPreference(ctx.checker, preference);
        if (classification) {
          await addEntry(db, { ...entryData, text: classification.neutral }, at, { timeZone: tester.timeZone });
          await addForgetTopic(db, tester.id, classification.topic, at);
          return { ok: true, message: `Sensitive content adjusted: saved a neutral version ("${classification.neutral}") and noted the topic to avoid.`, tester, memoryChanged: true };
        }
        // Classification failed too: nothing saved
        return { ok: false, error: `NOT SAVED: the preference contained sensitive content (${rejection}).` };
      }
      // #410: use replaceEntry for the first replaced entry (expires it, sets replacesId, source text
      // stays un-forgotten). Extra replaced entries are expired directly.
      const replaced: string[] = [];
      let firstOld: import("../db/schema.js").MemoryEntry | undefined;
      for (const ref of replaces ?? []) {
        const entry = await findEntry(db, tester.id, ref);
        if (entry) {
          if (!firstOld) { firstOld = entry; }
          else {
            await db.update(memoryEntries).set({ status: "expired", updatedAt: at }).where(eq(memoryEntries.id, entry.id));
          }
          replaced.push(entry.text);
        }
      }
      if (firstOld) {
        await replaceEntry(db, firstOld, { ...entryData, text: preference }, at, { timeZone: tester.timeZone }, ctx.scheduleHook);
      } else {
        await addEntry(db, { ...entryData, text: preference }, at, { timeZone: tester.timeZone });
      }
      // #410: styleNotes no longer written. Coaching entries are the single source for stated preferences.
      const extra = clashed.length ? ` Follow it over the team's guidance: ${clashed.join("; ")}.` : "";
      return { ok: true, message: `Preference saved: ${preference}.${extra}`, tester, memoryChanged: true };
    }

    case "open_pages": {
      const { pages, history } = parsed.data as z.infer<typeof schemas.open_pages>;
      if (budget.lookups + pages.length > (budget.maxLookups ?? MAX_LOOKUPS)) return { ok: false, error: spent };
      budget.lookups += pages.length;
      const out: string[] = [];
      const { renderPageForCoach } = await import("./writer.js");
      for (const ref of pages) {
        const page = await findPage(db, tester.id, ref);
        out.push(page ? await renderPageForCoach(db, tester, page, { history: !!history }) : `${ref}: no such page`);
      }
      return { ok: true, message: out.join("\n\n"), tester };
    }

    case "search_memory": {
      const { query } = parsed.data as z.infer<typeof schemas.search_memory>;
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS) || budget.searches + 1 > (budget.maxSearches ?? MAX_SEARCHES)) return { ok: false, error: spent };
      budget.lookups += 1;
      budget.searches += 1;
      const { searchMemory } = await import("./writer.js");
      const hits = await searchMemory(db, tester, query, 8);
      if (hits.length === 0) return { ok: true, message: `Nothing found for "${query}". Try another phrasing, or say you don't know.`, tester };
      const lines = hits.map((h) => `${h.ref} (${h.where}, ${h.date}): ${h.text}`);
      return { ok: true, message: lines.join("\n"), tester };
    }

    case "open_file": {
      const { ref, question } = parsed.data as z.infer<typeof schemas.open_file>;
      if (budget.lookups + 1 > MAX_LOOKUPS) return { ok: false, error: spent };
      budget.lookups += 1;
      // Only this tester's own texts: a guessed ref never opens anyone else's file.
      const m = await findMessage(db, tester, ref);
      if (!m?.mediaUrl || m.direction !== "inbound") return { ok: false, error: `${ref}: no file they sent has that ref.` };
      return { ok: true, tester, ...(await openFile(m, tester, ctx.media, ctx.watcher, question)) };
    }

    case "forget": {
      const { facts, pages, note, everything, confirmed_with } = parsed.data as z.infer<typeof schemas.forget>;
      // #250 decision 8: trim a long topic, never reject it.
      const trimmedNote = note ? note.slice(0, 500) : undefined;

      if (everything) {
        await deleteMemory(db, tester.id);
        // #411: delete all files and chunks
        const { deleteFiles } = await import("./files.js");
        await deleteFiles(db, tester.id);
        await clearForgetTopics(db, tester.id);
        await db.delete(memoryForgotten).where(eq(memoryForgotten.testerId, tester.id));
        // #465 N13: clear old plan tables too (DEC-28, DEC-29)
        const { planInputs, testerGoals, maintenanceCheckins, stepDays, takeaways, pauses, plans, stepDesigns } = await import("../db/schema.js");
        await db.delete(planInputs).where(eq(planInputs.testerId, tester.id));
        await db.delete(testerGoals).where(eq(testerGoals.testerId, tester.id));
        await db.delete(maintenanceCheckins).where(eq(maintenanceCheckins.testerId, tester.id));
        await db.delete(stepDays).where(eq(stepDays.testerId, tester.id));
        await db.delete(takeaways).where(eq(takeaways.testerId, tester.id));
        // pauses is live (an active break stops texts): keep the break, clear only the reason text
        await db.update(pauses).set({ reason: null }).where(eq(pauses.testerId, tester.id));
        await db.delete(stepDesigns).where(eq(stepDesigns.testerId, tester.id));
        await db.delete(plans).where(eq(plans.testerId, tester.id));
        // #410: styleNotes no longer written (Coaching entries are the single source).
        const updated = await updateTester(db, tester.id, { memorySince: at });
        await clearCoaching(db, tester.id, "they asked ZOH to forget everything", at);
        // #261: cancel all pending schedule entries, stop the rules that came from their texts, rebuild the plan.
        const { runForgetHook } = await import("../schedule/hooks.js");
        await runForgetHook(db, tester.id, { everything: true, forgottenMessageIds: [], now: at });
        ctx.replan?.(updated, at);
        return { ok: true, message: "Forgot everything: memory is empty and older texts won't be read again.", tester: updated, memoryChanged: true };
      }
      if (!facts?.length && !pages?.length && !trimmedNote) return { ok: false, error: "Give the facts' or pages' refs, a note, or everything: true." };
      const removed: string[] = [];
      const pageTitles: string[] = [];
      const forgottenMsgIds: string[] = [];
      const forgottenPageIds: string[] = [];
      const forgottenEntryIds: string[] = [];
      let cascade: import("./forget-cascade.js").ForgetCascade = { commitmentIds: [], milestoneIds: [] };
      // #465 N3: track failed summary rewrites so the return message can report partial success
      const failedRewrites: string[] = [];

      {
        const {
          addEntry: addEntry, getEntriesByTester, getForgetTopics,
          findMessageForSource, getPages: getAllPages, getDailies,
        } = await import("./store.js");
        const doSensitiveCheck = await loadSensitiveCheck();
        const { renderMemory } = await import("./writer.js");
        const topicText = trimmedNote ?? (pageTitles.length ? pageTitles.join("; ") : undefined);

        // ── Phase 1: Collect ────────────────────────────────────────────
        // Determine what will be forgotten and collect all message IDs BEFORE
        // any destructive work, so endForgottenCommitmentsAndRhythms runs first.
        // If ending a commitment fails, nothing is forgotten and the coach is told.

        const { collectEntryMessageIds } = await import("./store.js");
        /** Entries resolved from direct refs, to delete in the execute phase. */
        const directEntries: { id: string; text: string }[] = [];
        /** Pages resolved from direct refs, with their entries, to delete in the execute phase. */
        const directPages: { page: typeof import("../db/schema.js").memoryPages.$inferSelect; entries: typeof import("../db/schema.js").memoryEntries.$inferSelect[] }[] = [];

        // 1a. Collect from direct entry refs
        for (const ref of facts ?? []) {
          const entry = await findEntry(db, tester.id, ref);
          if (!entry) continue;
          forgottenEntryIds.push(entry.id);
          forgottenMsgIds.push(...(await collectEntryMessageIds(db, entry.id)));
          directEntries.push({ id: entry.id, text: entry.text });
        }
        // 1b. Collect from direct page refs (and their children, #465 F29)
        const { getChildren: getChildPages } = await import("./store.js");
        for (const ref of pages ?? []) {
          const page = await findPage(db, tester.id, ref);
          if (!page) continue;
          // Collect the page and all descendant pages
          const queue = [page];
          while (queue.length > 0) {
            const p = queue.pop()!;
            if (forgottenPageIds.includes(p.id)) continue;
            forgottenPageIds.push(p.id);
            const entries = await getEntries(db, p.id);
            forgottenEntryIds.push(...entries.map((e) => e.id));
            for (const e of entries) {
              if (e.sourceMessageId) forgottenMsgIds.push(e.sourceMessageId);
            }
            directPages.push({ page: p, entries });
            const children = await getChildPages(db, p.id);
            queue.push(...children);
          }
        }

        // 2. Model-based identification (non-destructive: only identifies what to delete)
        const rewrittenDailies = new Set<string>();
        let identified: { entries?: string[]; pages?: string[]; summaries?: string[] } | undefined;
        if (topicText && ctx.checker) {
          const memTree = await renderMemory(db, tester);
          const identifyPrompt = `The tester asked to forget: "${topicText}"

Here is their memory. Identify which entries, pages and daily summaries are ABOUT this topic and should be removed or rewritten. Be precise: only items directly about the topic, not items that merely mention a person or place also involved in unrelated context. For example, if forgetting "the divorce and Karen", delete Karen's page and entries about the divorce, but do NOT delete Emma's page or entries about Emma that aren't about the divorce.

Return JSON only:
{ "entries": ["e:ref", ...], "pages": ["p:ref", ...], "summaries": ["YYYY-MM-DD", ...] }

MEMORY:
${memTree}`;
          for (let attempt = 0; attempt < 2; attempt++) {
            const response = await ctx.checker.create({
              system: [{ type: "text", text: "Identify memory items about a topic to forget. Return JSON only." }],
              messages: [{ role: "user", content: identifyPrompt }],
              tools: [], toolChoice: "none",
              maxTokens: CHECKER_EXTENDED_MAX_TOKENS,
            });
            // #465 N5: a max_tokens stop means the answer was cut off — treat it as a failure, never a result.
            if (response.stopReason === "max_tokens") {
              if (attempt === 1) {
                console.error("Forget identification cut off after retry", { testerId: tester.id, topic: topicText });
                if (!directEntries.length && !directPages.length) {
                  return { ok: false, error: "Could not identify what to forget — please try again." };
                }
              }
              continue;
            }
            const text = response.content.find((b) => b.type === "text")?.text ?? "{}";
            const jsonStr = text.replace(/^```json?\s*/m, "").replace(/\s*```\s*$/m, "").trim();
            try {
              identified = JSON.parse(jsonStr) as { entries?: string[]; pages?: string[]; summaries?: string[] };
              break;
            } catch {
              if (attempt === 1) {
                console.error("Forget identification failed after retry", { testerId: tester.id, topic: topicText });
                // #465 F3: if there are direct refs, proceed with those; only fail if note-only
                if (!directEntries.length && !directPages.length) {
                  return { ok: false, error: "Could not identify what to forget — please try again." };
                }
              }
            }
          }
          // Collect message IDs from identified items (without deleting)
          if (identified) {
            for (const ref of identified.entries ?? []) {
              const entry = await findEntry(db, tester.id, ref);
              if (!entry) continue;
              forgottenEntryIds.push(entry.id);
              forgottenMsgIds.push(...(await collectEntryMessageIds(db, entry.id)));
            }
            for (const ref of identified.pages ?? []) {
              const page = await findPage(db, tester.id, ref);
              if (!page) continue;
              forgottenPageIds.push(page.id);
              const entries = await getEntries(db, page.id);
              forgottenEntryIds.push(...entries.map((e) => e.id));
              for (const e of entries) {
                if (e.sourceMessageId) forgottenMsgIds.push(e.sourceMessageId);
              }
              directPages.push({ page, entries });
            }
          }
        }

        // ── Phase 2: Accountability (before any destruction) ──────────
        // #465 F12 (DEC-18): if the forget would end a commitment or rhythm,
        // stop and ask the person first. Don't delete anything yet.
        {
          const { getAccountabilityDetail } = await import("./store.js");
          const wouldEnd: { entryId: string; text: string; type: string }[] = [];
          // Deduplicate: facts and identifier may both find the same entry
          const uniqueEntryIds = [...new Set(forgottenEntryIds)];
          for (const eid of uniqueEntryIds) {
            const detail = await getAccountabilityDetail(db, eid);
            if (!detail?.quoteMessageId) continue;
            // This entry is a commitment or rhythm with a quoted yes — forgetting it would end it
            const [entry] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, eid));
            if (entry && (entry.status === "open" || entry.status === "paused")) {
              wouldEnd.push({ entryId: eid, text: entry.text, type: entry.type });
            }
          }
          if (wouldEnd.length > 0) {
            // #465 item 2: include e: refs FIRST in the refusal text so they survive the 500-char
            // truncation of tool_calls. On the second call, we extract these refs from the previous
            // refusal and compare them to verify "the yes was about the same thing".
            const refTags = wouldEnd.map(w => `[${entryRef(w.entryId)}]`).join(" ");
            const list = wouldEnd.map(w => `${w.type}: "${w.text}"`).join("; ");
            const refusalMsg = (n: number) => `${refTags} This would end ${n === 1 ? "a" : n} commitment${n > 1 ? "s" : ""} or rhythm${n > 1 ? "s" : ""}: ${list}. Confirm with them before proceeding.`;
            // #465 F12: if the coach provides confirmed_with (the person's words), verify and proceed
            if (confirmed_with) {
              // "ZOH asked first" check: the most recent outbound message must have a forget
              // tool call whose result mentions "would end", proving ZOH asked before confirming.
              // Tool calls are stored on the INBOUND message that triggered the reply (via onToolCall
              // in inbound.ts), not on the outbound. The outbound's inReplyTo points to that inbound.
              // For texts ZOH starts (wakeup.ts), tool_calls are on the outbound itself.
              const { desc: descOp } = await import("drizzle-orm");
              const [lastOut] = await db.select().from(messages)
                .where(and(eq(messages.contactNumber, tester.phone), eq(messages.direction, "outbound")))
                .orderBy(descOp(messages.createdAt)).limit(1);
              let zohAsked = false;
              let previousRefusalRefs: string[] = [];
              if (lastOut) {
                // Check the outbound's own timings (for texts ZOH starts, where wakeup.ts saves them on the outbound)
                const outCheck = extractForgetRefusal(lastOut.timings);
                if (outCheck) { zohAsked = true; previousRefusalRefs = outCheck; }
                // Also check the inbound it replied to (normal replies save tool_calls there)
                if (!zohAsked && lastOut.inReplyTo) {
                  const [inboundMsg] = await db.select().from(messages).where(eq(messages.id, lastOut.inReplyTo)).limit(1);
                  if (inboundMsg) {
                    const inCheck = extractForgetRefusal(inboundMsg.timings);
                    if (inCheck) { zohAsked = true; previousRefusalRefs = inCheck; }
                  }
                }
              }
              if (!zohAsked) {
                return { ok: false, error: "ZOH must ask about ending a commitment before you can confirm." };
              }
              // #465 item 2: everything this call would end must be something ZOH's earlier
              // refusal named. A subset is fine (asked about commitment + rhythm, ending only
              // the commitment). Anything not named gets a fresh refusal.
              const prevSet = new Set(previousRefusalRefs);
              const currentRefs = wouldEnd.map(w => entryRef(w.entryId));
              const allNamed = currentRefs.every(r => prevSet.has(r));
              if (!allNamed) {
                // Some of what would end wasn't in the earlier refusal — ask again
                return { ok: false, error: refusalMsg(wouldEnd.length) };
              }
              const { findQuotedYes } = await import("../planning/verify.js");
              const confirmCheck = await findQuotedYes(db, tester, confirmed_with, at);
              if (confirmCheck.ok) {
                // Confirmed: end the commitments/rhythms and continue the forget
                const { endForgottenCommitmentsAndRhythms } = await import("../coach/accountability-tools.js");
                // Collect the quote message IDs for the entries that would end
                const quoteMessageIds: string[] = [];
                for (const w of wouldEnd) {
                  const detail = await getAccountabilityDetail(db, w.entryId);
                  if (detail?.quoteMessageId) quoteMessageIds.push(detail.quoteMessageId);
                }
                await endForgottenCommitmentsAndRhythms(db, tester.id, quoteMessageIds, at);
                // Continue with the rest of the forget flow (don't return)
              } else {
                // Confirmation words not found in recent messages
                return { ok: false, error: refusalMsg(wouldEnd.length) };
              }
            } else {
              // No confirmation: return what would end, so the coach can ask the person
              return { ok: false, error: refusalMsg(wouldEnd.length) };
            }
          }
        }

        // #444: what leans on the entries about to go, read while they still exist.
        cascade = await (await import("./forget-cascade.js")).collectForgetCascade(db, tester.id, forgottenEntryIds);

        // ── Phase 3: Execute (deletes + cascade in one transaction, so a cascade failure leaves nothing deleted) ──

        const { applyForgetCascade } = await import("./forget-cascade.js");
        const { scrubChangesForEntries, scrubChangesForPage } = await import("./store.js");
        await db.transaction(async (tx) => {
          const txDb = tx as unknown as Db;
          // 3a. Delete direct-ref entries
          for (const { id, text } of directEntries) {
            await deleteEntryWithHistory(txDb, tester.id, id);
            removed.push(text);
          }
          // 3b. Delete direct-ref and identified pages
          for (const { page, entries } of directPages) {
            if (entries.length) await scrubChangesForEntries(txDb, entries.map((e) => e.id));
            await scrubChangesForPage(txDb, page.id);
            for (const e of entries) {
              if (e.sourceMessageId) {
                await tx.insert(memoryForgotten).values({ testerId: tester.id, messageId: e.sourceMessageId }).onConflictDoNothing();
              }
            }
            const result = await deletePage(txDb, page);
            if (result.ok) { removed.push(page.title); pageTitles.push(page.title); }
          }
          // 3c. Delete identified entries (from model identification, not already in directEntries)
          if (identified) {
            for (const ref of identified.entries ?? []) {
              const entry = await findEntry(txDb, tester.id, ref);
              if (!entry) continue;
              await deleteEntryWithHistory(txDb, tester.id, entry.id);
            }
          }
          // #444: steps and milestones that leaned on a forgotten log reopen; a forgotten milestone bumps its route.
          if (forgottenEntryIds.length) {
            const reopened = await applyForgetCascade(txDb, tester.id, forgottenEntryIds, cascade, at);
            if (reopened.length) removed.push(`reopened: ${reopened.join(", ")}`);
          }
        });

        // 3d. Rewrite identified daily summaries (model calls, outside the transaction)
        if (identified) {
          for (const dateStr of identified.summaries ?? []) {
            const allDailies = await getDailies(db, tester.id, 1000);
            const daily = allDailies.find((d) => d.date === dateStr);
            if (!daily) continue;
            const rwResp = await ctx.checker!.create({
              system: [{ type: "text", text: "Rewrite the summary without the specified topic. Output only the rewritten summary, nothing else." }],
              messages: [{ role: "user", content: `Rewrite removing any mention of "${topicText}". Keep everything else. If nothing remains, write "No notable events."\n\nOriginal: ${daily.summary}` }],
              tools: [], toolChoice: "none",
              maxTokens: CHECKER_EXTENDED_MAX_TOKENS,
            });
            // #465 N5+N3: a max_tokens stop means the rewrite was cut off — keep the original, record the failure.
            if (rwResp.stopReason === "max_tokens") { failedRewrites.push(dateStr); continue; }
            const rewritten = rwResp.content.find((b) => b.type === "text")?.text?.trim() ?? "No notable events.";
            const fTopics = await getForgetTopics(db, tester.id);
            const rejection = await doSensitiveCheck(ctx.checker!, rewritten, fTopics);
            await updateDailySummary(db, daily, rejection ? "No notable events." : rewritten, at);
            rewrittenDailies.add(dateStr);
          }
        }

        // 3e. Rewrite any summaries with matching forgotten message IDs
        if (forgottenMsgIds.length > 0 && ctx.checker) {
          const topic = topicText ?? "the forgotten content";
          const affected = await getDailiesWithMessages(db, tester.id, forgottenMsgIds);
          for (const daily of affected) {
            if (rewrittenDailies.has(daily.date)) continue;
            const rwResp = await ctx.checker.create({
              system: [{ type: "text", text: "Rewrite the summary without the specified topic. Output only the rewritten summary, nothing else." }],
              messages: [{ role: "user", content: `Rewrite removing any mention of "${topic}". Keep everything else. If nothing remains, write "No notable events."\n\nOriginal: ${daily.summary}` }],
              tools: [], toolChoice: "none",
              maxTokens: CHECKER_EXTENDED_MAX_TOKENS,
            });
            // #465 N3: a max_tokens stop means the rewrite was cut off — record the failure.
            if (rwResp.stopReason === "max_tokens") { failedRewrites.push(daily.date); continue; }
            const rewritten = rwResp.content.find((b) => b.type === "text")?.text?.trim() ?? "No notable events.";
            const fTopics = await getForgetTopics(db, tester.id);
            const rejection = await doSensitiveCheck(ctx.checker, rewritten, fTopics);
            await updateDailySummary(db, daily, rejection ? "No notable events." : rewritten, at);
          }
        }

        // 3f. Record the forget topic
        if (topicText) await addForgetTopic(db, tester.id, topicText, at);

        // 3g. Neutral note on Coaching ("asked to forget something on <date>")
        const { coaching } = await ensureRequiredPages(db, tester, at);
        const sourceForNote = ctx.sourceMessageId ?? await findMessageForSource(db, tester);
        if (sourceForNote) {
          await addEntry(db, {
            pageId: coaching.id, testerId: tester.id, type: "note",
            text: `Asked to forget something on ${localDate(at, tester.timeZone)}.`,
            sourceMessageId: sourceForNote, learnedOn: localDate(at, tester.timeZone),
          }, at);
        }
      }
      // #411: delete files and chunks for forgotten messages
      if (forgottenMsgIds.length) {
        const { deleteFilesByMessage } = await import("./files.js");
        await deleteFilesByMessage(db, tester.id, forgottenMsgIds);
      }
      // #311: the person notes drop every line citing what was forgotten or touching the topic, before the replan reads them.
      {
        const { scrubNotes } = await import("./person.js");
        const { messageRef } = await import("./helpers.js");
        const refs = [...forgottenMsgIds.map(messageRef), ...forgottenPageIds.map(pageRef), ...forgottenEntryIds.map(entryRef)];
        const topic = trimmedNote ?? (pageTitles.length ? pageTitles.join("; ") : undefined);
        await scrubNotes(db, tester, { refs, topic, checker: ctx.checker });
      }
      // #261: cancel schedule entries pointing at forgotten items and stop rules from forgotten texts.
      if (forgottenMsgIds.length || forgottenPageIds.length || forgottenEntryIds.length) {
        const { runForgetHook } = await import("../schedule/hooks.js");
        await runForgetHook(db, tester.id, { forgottenMessageIds: forgottenMsgIds, forgottenPageIds, forgottenEntryIds, now: at });
      }
      // The brief and entries may still carry what they asked to forget: rebuild them.
      ctx.replan?.(tester, at);

      const forgetNote = trimmedNote ?? (pageTitles.length ? pageTitles.join("; ") : undefined);
      // #465 F3: when nothing was actually found or removed, say so instead of a false "Forgotten"
      if (removed.length === 0 && !forgottenMsgIds.length && !forgottenPageIds.length && !forgottenEntryIds.length && failedRewrites.length === 0) {
        return { ok: true, message: `Nothing found to forget${forgetNote ? ` about "${forgetNote}"` : ""}. It may not be in memory, or try different wording.`, tester };
      }
      // #465 N3: when daily summary rewrites failed, report not fully forgotten
      const partial = failedRewrites.length > 0
        ? ` Not fully forgotten: daily summaries on ${failedRewrites.join(", ")} still mention it. The topic is noted so it won't appear in new entries.`
        : "";
      return { ok: true, message: `Forgotten${removed.length ? `: ${removed.join("; ")}` : ""}${forgetNote ? ` (won't keep: ${forgetNote})` : ""}.${partial}`, tester, memoryChanged: true };
    }

    case "add_item": {
      const { type: itemType, text: itemText, date, page, commitment } = parsed.data as z.infer<typeof schemas.add_item>;
      // Validate date format
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "date must be YYYY-MM-DD." };
      const doSensitiveCheck = await loadSensitiveCheck();
      const fTopics = await getForgetTopics(db, tester.id);
      const rejection = ctx.checker ? await doSensitiveCheck(ctx.checker, itemText, fTopics) : null;
      if (rejection) return { ok: false, error: `Not saved: ${rejection}` };
      // #444: an item linked to a commitment sits on that commitment's goal page unless a page is given.
      const linked = commitment ? await findEntry(db, tester.id, commitment) : undefined;
      if (commitment && linked?.type !== "commitment") return { ok: false, error: `No commitment ${commitment} for this tester.` };
      // Find the target page (default to root)
      let targetPageId: string;
      if (linked && !page) {
        targetPageId = linked.pageId;
      } else if (page) {
        const p = await findPage(db, tester.id, page);
        if (!p) return { ok: false, error: `No page ${page} for this tester.` };
        targetPageId = p.id;
      } else {
        const { root } = await ensureRequiredPages(db, tester, at);
        targetPageId = root.id;
      }
      const sourceId = ctx.sourceMessageId ?? await findMessageForSource(db, tester);
      if (!sourceId) return { ok: false, error: "No source message found." };
      const cl = { timeZone: tester.timeZone };
      const entry = await addEntry(db, {
        pageId: targetPageId, testerId: tester.id, type: itemType,
        text: itemText, when: date,
        sourceMessageId: sourceId, learnedOn: localDate(at, tester.timeZone),
      }, at, cl);
      if (linked) await addAccountabilityDetail(db, entry.id, tester.id, { commitmentId: linked.id });
      return { ok: true, message: `Added ${entryRef(entry.id)} [${itemType}] "${itemText}" due ${date}.`, tester, memoryChanged: true };
    }

    case "close_item": {
      const { ref, status, quoted_words } = parsed.data as z.infer<typeof schemas.close_item>;
      const entry = await findEntry(db, tester.id, ref);
      if (!entry) return { ok: false, error: `No entry ${ref} for this tester.` };
      // #465 N30: milestones have their own tool (close_milestone, #474); close_item can't close them.
      if (entry.type === "milestone") {
        return { ok: false, error: "Milestones can only be closed with close_milestone (which requires a log as proof)." };
      }
      // #465: commitments and rhythms need the person's own words (quoted_words verified by findQuotedYes)
      if (entry.type === "commitment" || entry.type === "rhythm") {
        if (!quoted_words) return { ok: false, error: `Closing a ${entry.type} requires quoted_words: the person's own words saying it's done or they want to stop.` };
        const { findQuotedYes } = await import("../planning/verify.js");
        const quoteCheck = await findQuotedYes(db, tester, quoted_words, at);
        if (!quoteCheck.ok) return { ok: false, error: quoteCheck.error };
        const result = await closeEntry(db, entry, status, at, { timeZone: tester.timeZone }, ctx.scheduleHook, { allowAccountability: true });
        if (!result.ok) return { ok: false, error: result.error };
        // #465 item 4: ending a commitment also drops its open steps and rhythms
        if (entry.type === "commitment") {
          await dropCommitmentDependents(db, entry.id, at, tester.id);
        }
        return { ok: true, message: `Closed ${entryRef(entry.id)}: ${status}.`, tester, memoryChanged: true };
      }
      const result = await closeEntry(db, entry, status, at, { timeZone: tester.timeZone }, ctx.scheduleHook);
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, message: `Closed ${entryRef(entry.id)}: ${status}.`, tester, memoryChanged: true };
    }

    case "close_goal": {
      const { page: ref, status, quoted_words } = parsed.data as z.infer<typeof schemas.close_goal>;
      const goalPage = await findPage(db, tester.id, ref);
      if (!goalPage) return { ok: false, error: `No page ${ref} for this tester.` };
      if (goalPage.kind !== "goal") return { ok: false, error: "Only goal pages can be closed this way." };
      if (goalPage.status !== "active") return { ok: false, error: `Goal is already ${goalPage.status}.` };
      // #465: verify the person's words via findQuotedYes (word-boundary matched in recent inbound)
      const { findQuotedYes } = await import("../planning/verify.js");
      const quoteCheck = await findQuotedYes(db, tester, quoted_words, at);
      if (!quoteCheck.ok) return { ok: false, error: quoteCheck.error };
      // #465 F18: wrap the whole cascade in one transaction
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await updatePage(txDb, goalPage, { status }, at);
        // #465 item 3: close_goal cascades to its open commitments, each of which cascades to its dependents
        const goalEntries = await getEntries(txDb, goalPage.id);
        for (const e of goalEntries) {
          if (e.type === "commitment" && (e.status === "open" || e.status === "paused")) {
            // #465 F18.4: throw on closeEntry failure so the transaction rolls back
            const result = await closeEntry(txDb, e, status, at, { timeZone: tester.timeZone }, undefined, { allowAccountability: true });
            if (!result.ok) throw new Error(result.error);
            await dropCommitmentDependents(txDb, e.id, at, tester.id);
          }
        }
        // #465 F18.1: cancel pending schedule entries pointing at rhythms on this goal page
        const rhythmEntries = goalEntries.filter(e => e.type === "rhythm");
        for (const r of rhythmEntries) {
          await cancelPendingEntriesForRef(txDb, tester.id, r.id.slice(0, 8), "memory_entry", "goal closed", at);
        }
        // #465 F18: cancel pending schedule entries pointing at the goal page
        // #465 F18.4: filter by tester ID to avoid cancelling another person's entries
        await cancelPendingEntriesForRef(txDb, tester.id, goalPage.id.slice(0, 8), "memory_page", "goal closed", at);
      });
      // #465 F18.2: call onAccountabilityChange AFTER the transaction succeeds
      await ctx.scheduleHook?.onAccountabilityChange?.(db, tester.id, at);
      return { ok: true, message: `Goal "${goalPage.title}" is now ${status}. The nightly pass will review it once.`, tester, memoryChanged: true };
    }

    case "open_items": {
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS)) return { ok: false, error: "Lookup limit reached for this reply: answer with what you have." };
      budget.lookups += 1;
      const { getOpenItems } = await import("./store.js");
      const { localDate } = await import("../coach/state.js");
      const today = localDate(at, tester.timeZone);
      const items = await getOpenItems(db, tester.id, today);
      const lines: string[] = [];
      const render = (e: { type: string; text: string; when: string | null; pagePath: string }, ref: string) =>
        `${ref} [${e.type}] ${e.text}${e.when ? ` (${e.when})` : ""} on ${e.pagePath}`;
      if (items.overdue.length) lines.push("OVERDUE", ...items.overdue.map((e) => render(e, entryRef(e.id))));
      if (items.today.length) lines.push("TODAY", ...items.today.map((e) => render(e, entryRef(e.id))));
      if (items.thisWeek.length) lines.push("THIS WEEK", ...items.thisWeek.map((e) => render(e, entryRef(e.id))));
      if (items.undated.length) lines.push("UNDATED", ...items.undated.map((e) => render(e, entryRef(e.id))));
      return { ok: true, message: lines.length ? lines.join("\n") : "No open items.", tester };
    }

    case "results": {
      const { goal } = parsed.data as z.infer<typeof schemas.results>;
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS)) return { ok: false, error: "Lookup limit reached for this reply: answer with what you have." };
      budget.lookups += 1;
      const { getResults } = await import("./store.js");
      const rows = await getResults(db, tester.id, goal);
      if (rows.length === 0) return { ok: true, message: `No results for goal "${goal}".`, tester };
      const lines = rows.map((r) => `${r.date} [${r.kind}] ${r.text} (${r.source})`);
      return { ok: true, message: lines.join("\n"), tester };
    }

    case "history": {
      const { entry: ref } = parsed.data as z.infer<typeof schemas.history>;
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS)) return { ok: false, error: "Lookup limit reached for this reply: answer with what you have." };
      budget.lookups += 1;
      const { getEntryHistory } = await import("./store.js");
      const entry = await findEntry(db, tester.id, ref);
      if (!entry) return { ok: false, error: `No entry ${ref} for this tester.` };
      const chain = await getEntryHistory(db, tester.id, entry.id);
      if (chain.length === 0) return { ok: true, message: `${entryRef(entry.id)} has no replacement history.`, tester };
      const lines = chain.map((e) => `${entryRef(e.id)} [${e.type}, ${e.status}] ${e.text}${e.when ? ` (${e.when})` : ""}`);
      return { ok: true, message: `History for ${entryRef(entry.id)}:\n${lines.join("\n")}`, tester };
    }

    case "search_files": {
      const { query } = parsed.data as z.infer<typeof schemas.search_files>;
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS) || budget.searches + 1 > (budget.maxSearches ?? MAX_SEARCHES)) return { ok: false, error: spent };
      budget.lookups += 1;
      budget.searches += 1;
      const { searchFiles } = await import("./files.js");
      const hits = await searchFiles(db, tester, query, 8);
      if (hits.length === 0) return { ok: true, message: `No files match "${query}".`, tester };
      const lines = hits.map((h) => {
        const loc = h.pageFrom != null ? ` p.${h.pageFrom}${h.pageTo && h.pageTo !== h.pageFrom ? `-${h.pageTo}` : ""}` : h.secondsFrom != null ? ` ${h.secondsFrom}s` : "";
        return `f:${h.fileId.slice(0, 8)} [${h.kind}${loc}]: ${h.headline}`;
      });
      return { ok: true, message: lines.join("\n"), tester };
    }

    case "read_file": {
      const { file: ref, page } = parsed.data as z.infer<typeof schemas.read_file>;
      if (budget.lookups + 1 > (budget.maxLookups ?? MAX_LOOKUPS)) return { ok: false, error: spent };
      budget.lookups += 1;
      const { getFile, readFileChunks, isFileVisible } = await import("./files.js");
      const prefix = ref.trim().toLowerCase().replace(/^f:/, "");
      const { files: filesTable } = await import("../db/schema.js");
      const { sql: sqlTag, and: andOp } = await import("drizzle-orm");
      const [row] = await db.select().from(filesTable).where(andOp(eq(filesTable.testerId, tester.id), sqlTag`${filesTable.id}::text like ${`${prefix}%`}`)).limit(1);
      if (!row) return { ok: false, error: `No file ${ref} for this tester.` };
      // #426: refuse files whose source is forgotten or before memory start
      if (!(await isFileVisible(db, tester, row))) return { ok: false, error: `No file ${ref} for this tester.` };
      const chunks = await readFileChunks(db, tester.id, row.id, page != null ? { pageFrom: page } : undefined);
      if (chunks.length === 0) return { ok: true, message: `File ${ref} has no readable content.`, tester };
      const lines = chunks.map((c) => {
        const loc = c.pageFrom != null ? `[p.${c.pageFrom}] ` : "";
        const head = c.heading ? `${c.heading}: ` : "";
        return `${loc}${head}${c.text}`;
      });
      return { ok: true, message: `${row.kind} "${row.name ?? row.summary ?? "file"}":\n${lines.join("\n\n")}`, tester };
    }
  }
}

/**
 * #465 item 4: when a commitment is ended through close_item, drop its open/paused steps
 * and end rhythms that serve only this commitment. closeEntry already stops scoped
 * rules and cancels pending wake-ups for the commitment.
 * #465 F18.1: also cancels pending schedule entries pointing at dropped rhythms.
 * #465 F18.3: includes paused entries, not just open.
 */
async function dropCommitmentDependents(db: Db, commitmentId: string, at: Date, testerId?: string): Promise<void> {
  const linked = await db
    .select({ id: memoryEntries.id, type: memoryEntries.type, status: memoryEntries.status })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntryAccountability.commitmentId, commitmentId),
      inArray(memoryEntries.status, ["open", "paused"]),
    ));
  for (const l of linked) {
    await db.update(memoryEntries).set({ status: "dropped", updatedAt: at }).where(eq(memoryEntries.id, l.id));
  }
  // End rhythms whose served commitments are all ended (none open or paused).
  // A rhythm shared between two commitments stays open until both are closed.
  const rhythms = await db
    .select({ id: memoryEntries.id, serves: memoryEntryAccountability.servesCommitments })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.type, "rhythm"),
      inArray(memoryEntries.status, ["open", "paused"]),
    ));
  for (const r of rhythms) {
    const serves = r.serves as string[] | null;
    if (!serves?.includes(commitmentId)) continue;
    // Check whether any served commitment is still open or paused.
    const liveCount = serves.length
      ? (await db
          .select({ id: memoryEntries.id })
          .from(memoryEntries)
          .where(and(inArray(memoryEntries.id, serves), inArray(memoryEntries.status, ["open", "paused"])))
        ).length
      : 0;
    if (liveCount === 0) {
      await db.update(memoryEntries).set({ status: "dropped", updatedAt: at }).where(eq(memoryEntries.id, r.id));
      if (testerId) {
        await cancelPendingEntriesForRef(db, testerId, r.id.slice(0, 8), "memory_entry", "rhythm dropped", at);
      }
    }
  }
}

/**
 * #465 F18.1 + F18.4: cancel pending schedule entries whose pointer matches a ref,
 * filtered by tester ID on the schedule_entries table to avoid cross-tester collisions.
 */
async function cancelPendingEntriesForRef(
  db: Db, testerId: string, ref: string,
  kind: "memory_entry" | "memory_page", outcome: string, at: Date,
): Promise<void> {
  const pointers = await db.select({ entryId: schedulePointers.entryId })
    .from(schedulePointers)
    .where(and(eq(schedulePointers.kind, kind), eq(schedulePointers.ref, ref)));
  for (const p of pointers) {
    await db.update(scheduleEntries)
      .set({ status: "cancelled", outcome, updatedAt: at })
      .where(and(
        eq(scheduleEntries.id, p.entryId),
        eq(scheduleEntries.testerId, testerId),
        eq(scheduleEntries.status, "pending"),
      ));
  }
}

/**
 * #163: a file they sent, opened again from our copy and read afresh: a document in full (a PDF as the
 * file itself), a photo to look at, a voice note's words. Gone or unreadable: says so, with what's known.
 */
async function openFile(
  m: Message,
  tester: Tester,
  media: MediaStore | undefined,
  watcher: VideoWatcher | undefined,
  question: string | undefined,
): Promise<{ message: string; blocks?: FileBlock[] }> {
  const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl!);
  const said = m.content?.trim() ? ` (their words with it: "${m.content.trim()}")` : "";
  const head = `The ${mediaLabel(m)} they sent ${localDate(messageTime(m), tester.timeZone)}${said}`;
  const known = m.description ? ` When it arrived: ${m.description}.` : "";
  if (kind === "audio") return { message: m.transcript ? `${head}. Its words: "${m.transcript}"` : `${head} has no transcript.${known}` };
  const stored = m.mediaKey && !m.mediaDeletedAt && media ? await media.get(m.mediaKey) : undefined;
  if (kind === "image") {
    const image = stored ? await prepareImageForClaude(stored.bytes) : undefined;
    if (!image) return { message: `${head} can't be opened again.${known}` };
    return { message: `${head}, attached.`, blocks: [{ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }] };
  }
  if (kind === "document" || kind === "other") {
    const doc = stored ? await readDocument(stored.bytes, extensionOf(m.mediaUrl!), stored.contentType) : undefined;
    if (doc?.kind === "pdf") {
      const pages = `${doc.pages} page${doc.pages === 1 ? "" : "s"}`;
      return { message: `${head}, attached (${pages}).`, blocks: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: doc.pdf } }] };
    }
    if (doc?.kind === "text") return { message: `${head}${doc.clipped ? " (only the first part: it's longer)" : ""}:\n<document>\n${doc.text}\n</document>` };
    if (m.transcript) return { message: `${head}:\n<document>\n${m.transcript}\n</document>` };
    return { message: `${head} couldn't be opened${doc?.kind === "unsupported" ? ` (${doc.reason})` : ""}.${known}` };
  }
  if (kind === "video") {
    // Watched again from our copy, with their question; else what was seen when it arrived.
    if (stored && watcher) {
      try {
        const watched = await watcher.watch({ video: stored.bytes, contentType: stored.contentType, ...(question ? { question } : {}) });
        return { message: `${head}, watched again${question ? " for your question" : ""}:\n${watched.account}` };
      } catch {
        // Falls through to what was seen when it arrived.
      }
    }
    return { message: m.transcript ? `${head} (as seen when it arrived):\n${m.transcript}` : `${head} can't be watched again.${known}` };
  }
  return { message: `${head} can't be opened here.${known}` };
}
