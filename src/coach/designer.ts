import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { settled, type ClaudeModel, type Effort, type ModelRequest, type ModelResponse, type TokenUsage, type Turn } from "../claude/replier.js";
import { raiseAlert } from "../console/alerts.js";
import type { Db } from "../db/client.js";
import { DESIGN_SLOTS, stepDesigns, type DesignPurpose, type DesignResult, type DesignSlot, type DesignStatus, type Tester } from "../db/schema.js";
import type { MediaStore } from "../media/storage.js";
import { MEMORY_TOOL_DEFINITIONS, runMemoryTool, type LookupBudget } from "../memory/coach-tools.js";
import { memoryBlock } from "../memory/context.js";
import type { VideoWatcher } from "../video/gemini.js";
import { DESIGN_QUESTIONS_PER_DAY, DESIGN_STEP_CHARS, DESIGN_WHY_CHARS, designHistory, designsToday, DESIGNS_PER_DAY, questionsToday } from "./designs.js";
import { addSeen, allowance } from "./links.js";
import { STEP_DESIGNER_INSTRUCTIONS } from "./prompt.js";
import { localDate } from "./state.js";
import { planProperties } from "./tools.js";
import { runWatchVideo, WATCH_VIDEO_TOOL, webBudget, webTools } from "./web.js";

/**
 * #312: the step designer. The step is the biggest decision ZOH makes, so it gets its own call: ZOH's voice and the
 * designer's own section of the voice page, the person context with 28 days of steps, its own room to look things up,
 * and its own time to think. It returns a design in plain words; ZOH presents and saves it (src/coach/coach.ts), or
 * overnight, the keeper saves it for the morning kickoff. Every run is logged in `step_designs`.
 */

/** Room per design (ceilings, not targets): far more than a reply's, because finding the right step is the job. */
export const DESIGNER_LIMITS = { lookups: 12, searches: 8, webSearches: 10, pages: 10, watches: 4 } as const;
/** Calls per design, the last forced to return what it has. */
export const DESIGNER_MAX_ROUNDS = 12;
/** Output per call: thinking counts against it, and an open step can need a lot (a ceiling, never a target). */
export const DESIGNER_MAX_TOKENS = 32_000;
/** Research stops here; one last call then returns the best step it has, within `DESIGN_FINAL_MS`: 5 minutes at most. */
export const DESIGN_RESEARCH_MS = 4 * 60_000;
export const DESIGN_FINAL_MS = 60_000;
/** Steps and reflections it reads (a reply reads 14). */
export const DESIGNER_STEP_HISTORY_DAYS = 28;

/** $ per million tokens (input, output) for the two candidate models (Yanni picks at review, #312); checked Oct 2026. */
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
};

export interface DesignRequest {
  tester: Tester;
  purpose: DesignPurpose;
  /** The day the step is for. */
  targetDate: string;
  /** Their words, for a change they asked for. */
  said?: string;
  /** Their recent texts, word for word (a reply's own turns; overnight, the last ones). */
  turns: Turn[];
  /** The status sheet: the live facts. */
  sheet: string;
  now: Date;
  /** The text being answered (none overnight). */
  messageId?: string;
  /** #370: a plan asked for on their onboarding call: the first step is done, so the design's step is their next one. */
  onCall?: boolean;
}

/** `ok` means a design came back. #370: `asked` is the designer's one question in place of a design, for ZOH to ask. */
export type DesignOutcome =
  | { ok: true; id: string; status: Extract<DesignStatus, "ok" | "cut_off">; result: DesignResult; found: string[]; watched: string[] }
  | { ok: false; id: string; status: "asked"; ask: string; why: string }
  | { ok: false; id: string; status: Extract<DesignStatus, "failed" | "capped">; error: string };

export interface StepDesigner {
  design(req: DesignRequest): Promise<DesignOutcome>;
}

export interface StepDesignerOptions {
  db: Db;
  model: ClaudeModel;
  /** For the log and its cost. */
  modelName: string;
  effort: Effort;
  media?: MediaStore;
  watcher?: VideoWatcher;
  /** Tests shorten these. */
  researchMs?: number;
  finalMs?: number;
  /** The wall clock for its time limits (tests: a fake). */
  clock?: () => number;
}

/** PR B: a plan's own fields, as propose_plan takes them (its step is the design's step, its reason the why). */
const { step: _step, reason: _reason, ...PLAN_FIELD_PROPERTIES } = planProperties();

/** What it returns: the step and, only where they help, the rest. */
export const RETURN_DESIGN_TOOL: Anthropic.Tool = {
  name: "return_design",
  description:
    "Return the step you designed, in plain words for ZOH to present (ZOH writes the text, in its voice). step: what, where when it matters, when, how long, and its breakdown in parts when it has them; for a plan, day 1's step. kind (a step only) vs. the step before: same, easier or harder. why: why it fits them, in a line. plan (a plan or plan change only): the plan's fields, for a change only those that change. The rest only where they help: toward (how it moves them toward their destination), if_then (for what might get in the way), fallback (a smaller version for a rough day), resource (one you found and checked, with its link and why it's for them), alternatives (two or three, when there's a real choice for them to make). in_text: which of why, toward, if_then, fallback, resource and alternatives ZOH puts in its text (the step always goes in); the rest it keeps for if they ask. Or, in place of a step: ask, the one question only they can answer, with why it matters in why, and nothing else.",
  input_schema: {
    type: "object",
    properties: {
      step: { type: "string" },
      kind: { type: "string", enum: ["same", "easier", "harder"] },
      why: { type: "string" },
      plan: { type: "object", properties: PLAN_FIELD_PROPERTIES },
      toward: { type: "string" },
      if_then: { type: "string" },
      fallback: { type: "string" },
      resource: { type: "string" },
      alternatives: { type: "array", items: { type: "string" } },
      ask: { type: "string" },
      in_text: { type: "array", items: { type: "string", enum: [...DESIGN_SLOTS] } },
    },
    required: ["why"],
  },
};

/** Checked loosely here: propose_plan and change_plan check the fields when ZOH saves them. */
const designPlan = z
  .object({
    destination: z.string().trim().max(300),
    setup_step: z.string().trim().max(300),
    place: z.string().trim().max(120),
    time: z.string().trim().max(10),
    days: z.array(z.string().trim().max(10)).max(7),
    minutes: z.number().int().min(1).max(600),
    proof: z.string().trim().max(20),
    proof_note: z.string().trim().max(160),
  })
  .partial();

const designInput = z.object({
  step: z.string().trim().max(DESIGN_STEP_CHARS).optional(),
  kind: z.enum(["same", "easier", "harder"]).optional(),
  why: z.string().trim().min(1).max(DESIGN_WHY_CHARS),
  plan: designPlan.optional(),
  toward: z.string().trim().max(400).optional(),
  if_then: z.string().trim().max(400).optional(),
  fallback: z.string().trim().max(400).optional(),
  resource: z.string().trim().max(600).optional(),
  alternatives: z.array(z.string().trim().min(1).max(400)).max(3).optional(),
  ask: z.string().trim().max(300).optional(),
  in_text: z.array(z.enum(DESIGN_SLOTS)).optional(),
});

/** The memory tools it can use: looking up, never saving or forgetting (that's the reply's, on their word). */
const LOOKUP_TOOLS = ["open_pages", "search_memory", "open_file", "open_items", "results", "history"];

const WHY: Record<DesignPurpose, string> = {
  next_step: "Their step's reflection has landed: design the next step.",
  week: "The Sunday week talk is wrapping up: design the next step, the first of the new week.",
  step_change: "They asked for a different step: design the new one, answering what they said.",
  overnight: "Overnight, before today's kickoff: today is a step day with no step set, so design it. ZOH presents it in the morning kickoff; they aren't talking now.",
  plan: "Onboarding is done and everything their first plan needs is in hand: design the plan, with day 1's step. ZOH shows it to them for a yes.",
  plan_change: "They asked for a change to their locked plan that's more than its time or length: design the changed plan, answering what they said. ZOH shows it to them for a yes.",
};

/** #370: a plan on their onboarding call: the founder's first step is done, so the plan starts from the next one. */
const WHY_ON_CALL =
  "They're on their onboarding call: the first step, agreed with a founder, is done and its reflection has landed. Design their plan from the call notes and today, with their next step, the plan's first day, in step. ZOH shows both in one text for a yes.";

const TIME_UP = "Time's up: return_design now with the best step you have.";
/** #370: why a question can't be taken: nobody to ask overnight, or the day's questions are used up. */
const NO_ASK: Record<"overnight" | "used", string> = {
  overnight: "ask: they aren't talking now, so there's nobody to ask. Design on your best guesses and say what you assumed in why.",
  used: `ask: you've asked them ${DESIGN_QUESTIONS_PER_DAY} questions today, so design now on your best guesses and say what you assumed in why.`,
};

export function createStepDesigner(opts: StepDesignerOptions): StepDesigner {
  const { db, model } = opts;
  const clock = opts.clock ?? (() => Date.now());
  const researchMs = opts.researchMs ?? DESIGN_RESEARCH_MS;
  const finalMs = opts.finalMs ?? DESIGN_FINAL_MS;
  return {
    async design(req) {
      const { tester, now } = req;
      const started = clock();
      const day = localDate(now, tester.timeZone);
      const log = async (status: DesignStatus, extra: Partial<typeof stepDesigns.$inferInsert>): Promise<string> => {
        const [row] = await db
          .insert(stepDesigns)
          .values({
            testerId: tester.id,
            at: now,
            day,
            targetDate: req.targetDate,
            purpose: req.purpose,
            said: req.said ?? null,
            status,
            model: opts.modelName,
            effort: opts.effort,
            messageId: req.messageId ?? null,
            durationMs: clock() - started,
            ...extra,
          })
          .returning({ id: stepDesigns.id });
        return row!.id;
      };
      const alert = (what: string) =>
        raiseAlert(db, { testerId: tester.id, topic: "step_design", key: `step_design:${tester.id}:${day}:${what}`, body: `Step designer: ${what} (${req.purpose}, for ${req.targetDate})`, at: now });

      if ((await designsToday(db, tester.id, day)) >= DESIGNS_PER_DAY) {
        const id = await log("capped", { error: `over ${DESIGNS_PER_DAY} designs today` });
        await alert(`capped at ${DESIGNS_PER_DAY} today`);
        return { ok: false, id, status: "capped", error: `${DESIGNS_PER_DAY} designs already today` };
      }

      // #370: it can ask one question in place of a design, a few times a day, and never overnight.
      const noAsk = req.purpose === "overnight" ? "overnight" : (await questionsToday(db, tester.id, day)) >= DESIGN_QUESTIONS_PER_DAY ? "used" : undefined;

      const usage: TokenUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
      const lookups: string[] = [];
      const found: string[] = [];
      const watched: string[] = [];
      try {
        const memory = await memoryBlock(db, tester, now, { stepHistoryDays: DESIGNER_STEP_HISTORY_DAYS });
        const history = await designHistory(db, tester, now);
        const allowed = allowance();
        addSeen(allowed, memory, req.sheet, ...req.turns.map((t) => t.text));
        const budget: LookupBudget = { lookups: 0, searches: 0, maxLookups: DESIGNER_LIMITS.lookups, maxSearches: DESIGNER_LIMITS.searches };
        const web = webBudget({ searches: DESIGNER_LIMITS.webSearches, pages: DESIGNER_LIMITS.pages, watches: DESIGNER_LIMITS.watches });
        const own = [...MEMORY_TOOL_DEFINITIONS.filter((t) => LOOKUP_TOOLS.includes(t.name)), ...(opts.watcher ? [WATCH_VIDEO_TOOL] : []), RETURN_DESIGN_TOOL];
        const system: Anthropic.TextBlockParam[] = [
          { type: "text", text: STEP_DESIGNER_INSTRUCTIONS[PLAN_PURPOSES.includes(req.purpose) ? "plan" : "step"], cache_control: { type: "ephemeral" } },
          { type: "text", text: memory, cache_control: { type: "ephemeral" } },
        ];
        const messages: Anthropic.MessageParam[] = [{ role: "user", content: [{ type: "text", text: requestText(req, history, noAsk === "used") }] }];
        let cutOff = false;
        let askedToReturn = false;

        for (let round = 1; round <= DESIGNER_MAX_ROUNDS; round++) {
          const elapsed = clock() - started;
          if (elapsed >= researchMs) cutOff = true;
          const final = cutOff || round === DESIGNER_MAX_ROUNDS;
          if (final) addText(messages, TIME_UP);
          // Each call stops at the research deadline (the last one at its own), so a design never runs past 5 minutes.
          const limit = final ? finalMs : researchMs - elapsed;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), limit);
          let response: ModelResponse;
          try {
            const request: ModelRequest = { system, messages, tools: final ? [RETURN_DESIGN_TOOL] : [...own, ...webTools(web)], effort: opts.effort, signal: controller.signal, noRetry: true };
            response = await model.create(request);
          } catch (err) {
            if (!controller.signal.aborted || final) throw err;
            // Out of research time mid-call: nothing from that call ran; the last call returns what it has.
            cutOff = true;
            continue;
          } finally {
            clearTimeout(timer);
          }
          add(usage, response.usage);
          web.searches += response.usage?.searches ?? 0;
          web.fetches += response.usage?.fetches ?? 0;
          lookups.push(...(response.lookups ?? []));
          for (const link of response.found ?? []) {
            found.push(link);
            addSeen(allowed, link);
          }
          const calls = response.content.filter((b) => b.type === "tool_use");
          const returned = calls.find((c) => c.name === RETURN_DESIGN_TOOL.name);
          if (returned) {
            const parsed = parseDesign(returned.input, req.purpose, noAsk);
            if (parsed.success && parsed.data.ask) {
              const { ask, why } = parsed.data;
              const id = await log("asked", { result: { step: "", why, ask }, lookups: lookups.join("\n").slice(0, 4000) || null, costUsd: cost(opts.modelName, usage) });
              return { ok: false, id, status: "asked", ask, why };
            }
            if (parsed.success) {
              const result = toResult(parsed.data);
              const status = cutOff ? "cut_off" : "ok";
              const id = await log(status, { result, lookups: lookups.join("\n").slice(0, 4000) || null, costUsd: cost(opts.modelName, usage) });
              return { ok: true, id, status, result, found, watched };
            }
          }
          // The last call had its chance: never a second one past the time limit.
          if (final) throw new Error(cutOff ? "no design returned in time" : `no design after ${DESIGNER_MAX_ROUNDS} calls`);
          messages.push({ role: "assistant", content: settled(response.raw ?? (response.content as Anthropic.ContentBlockParam[])) });
          const results: Anthropic.ToolResultBlockParam[] = [];
          for (const call of calls) {
            if (call.name === RETURN_DESIGN_TOOL.name) {
              const parsed = parseDesign(call.input, req.purpose, noAsk);
              results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: parsed.success ? "Not taken." : parsed.error });
            } else if (call.name === WATCH_VIDEO_TOOL.name && opts.watcher) {
              const w = await runWatchVideo(opts.watcher, call.input, { budget: web, allowed });
              const url = String((call.input as { url?: unknown } | undefined)?.url ?? "");
              lookups.push(w.ok ? `watched ${url}` : `couldn't watch ${url}`);
              if (w.ok) watched.push(url);
              results.push({ type: "tool_result", tool_use_id: call.id, ...(w.ok ? { content: w.message } : { content: w.error, is_error: true }) });
            } else {
              const r = await runMemoryTool(db, tester, call.name, call.input, { at: now, budget, media: opts.media, watcher: opts.watcher });
              lookups.push(`${call.name}(${JSON.stringify(call.input).slice(0, 160)})`);
              if (r.ok) addSeen(allowed, r.message);
              const files = r.ok && "blocks" in r ? (r.blocks ?? []) : [];
              results.push({
                type: "tool_result",
                tool_use_id: call.id,
                ...(r.ok ? { content: files.length ? [{ type: "text" as const, text: r.message }, ...files] : r.message } : { content: r.error, is_error: true }),
              });
            }
          }
          if (results.length) messages.push({ role: "user", content: results });
          else if (!askedToReturn) {
            // Wrote its answer as text: once, ask for it the way ZOH can use it.
            askedToReturn = true;
            messages.push({ role: "user", content: [{ type: "text", text: "Return it with return_design." }] });
          } else throw new Error("no design returned");
        }
        throw new Error("unreachable: the last call returns or throws");
      } catch (err) {
        const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        const id = await log("failed", { error, lookups: lookups.join("\n").slice(0, 4000) || null, costUsd: cost(opts.modelName, usage) });
        await alert("failed");
        return { ok: false, id, status: "failed", error };
      }
    },
  };
}

/** The request: why it's asked, their words, the live facts, their recent texts and what it designed before. */
function requestText(req: DesignRequest, history: string[], questionsUsed = false): string {
  const texts = req.turns.map((t) => `${t.role === "user" ? "Them" : "ZOH"}: ${t.text}`).join("\n");
  const why = req.onCall && req.purpose === "plan" ? WHY_ON_CALL : WHY[req.purpose];
  return [
    `WHY YOU'RE ASKED: ${why} ${PLAN_PURPOSES.includes(req.purpose) ? `Today is ${req.targetDate}.` : `The step is for ${req.targetDate}.`}`,
    ...(questionsUsed ? [`You've asked them ${DESIGN_QUESTIONS_PER_DAY} questions today, and more would wear on them: design now on your best guesses and say what you assumed in why.`] : []),
    ...(req.said ? [`THEIR WORDS: "${req.said}"`] : []),
    `THE STATUS SHEET (live facts; they win over anything older)\n${req.sheet}`,
    ...(texts ? [`THEIR RECENT TEXTS (oldest first)\n${texts}`] : []),
    history.length ? `STEPS YOU DESIGNED BEFORE (newest first) AND WHAT BECAME OF THEM\n${history.join("\n")}` : "STEPS YOU DESIGNED BEFORE: none yet.",
    "Before designing, read the results tool for each active goal to see their reported scores and step history: a step built on what they've done beats a good generic one.",
    `YOUR ROOM: up to ${DESIGNER_LIMITS.searches} memory searches and ${DESIGNER_LIMITS.lookups} lookups in all, ${DESIGNER_LIMITS.webSearches} web searches, ${DESIGNER_LIMITS.pages} pages and ${DESIGNER_LIMITS.watches} videos, and about ${Math.round(DESIGN_RESEARCH_MS / 60_000)} minutes: ceilings, not targets.`,
  ].join("\n\n");
}

/** PR B: the purposes that design a plan rather than one day's step. */
export const PLAN_PURPOSES: readonly DesignPurpose[] = ["plan", "plan_change"];

/** The design as given, plus what its purpose needs: a step's kind, a first plan's fields. */
function parseDesign(input: unknown, purpose: DesignPurpose, noAsk?: keyof typeof NO_ASK): { success: true; data: z.infer<typeof designInput> } | { success: false; error: string } {
  const parsed = designInput.safeParse(input ?? {});
  if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  // #370: a question stands in place of a design, so nothing else about it is checked.
  if (parsed.data.ask) return noAsk ? { success: false, error: NO_ASK[noAsk] } : { success: true, data: parsed.data };
  if (!parsed.data.step) return { success: false, error: "step: a design needs its step (or, in its place, ask with why)" };
  if (!PLAN_PURPOSES.includes(purpose) && !parsed.data.kind) return { success: false, error: "kind: a step needs its kind (same, easier or harder)" };
  const plan = parsed.data.plan;
  if (purpose === "plan" && !(plan?.time && plan.days?.length && plan.proof)) return { success: false, error: "plan: a first plan needs its fields (time, days, minutes, proof, and the rest that fit)" };
  return { success: true, data: parsed.data };
}

function toResult(d: z.infer<typeof designInput>): DesignResult {
  return {
    step: d.step ?? "",
    ...(d.kind ? { kind: d.kind } : {}),
    why: d.why,
    ...(d.plan && Object.keys(d.plan).length ? { plan: d.plan } : {}),
    ...(d.toward ? { toward: d.toward } : {}),
    ...(d.if_then ? { ifThen: d.if_then } : {}),
    ...(d.fallback ? { fallback: d.fallback } : {}),
    ...(d.resource ? { resource: d.resource } : {}),
    ...(d.alternatives?.length ? { alternatives: d.alternatives } : {}),
    // Only parts it actually gave: a marked part left empty has nothing to say.
    inText: [...new Set(d.in_text ?? [])].filter((slot) => given(d, slot)),
  };
}

function given(d: z.infer<typeof designInput>, slot: DesignSlot): boolean {
  const v = d[slot];
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

/** Adds the app's words to the last user turn (their request or tool results), or a new one after the model's turn. */
function addText(messages: Anthropic.MessageParam[], text: string): void {
  const last = messages.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) last.content.push({ type: "text", text });
  else messages.push({ role: "user", content: [{ type: "text", text }] });
}

function add(total: TokenUsage, u: TokenUsage | undefined): void {
  if (!u) return;
  total.input += u.input;
  total.cacheRead += u.cacheRead;
  total.cacheWrite += u.cacheWrite;
  total.output += u.output;
}

/** Cache reads at a tenth of input, writes at 1.25x; an unknown model at Sonnet's prices. */
function cost(model: string, u: TokenUsage): string {
  const p = PRICES[model] ?? PRICES["claude-sonnet-5-5"]!;
  const usd = (u.input * p.input + u.cacheRead * p.input * 0.1 + u.cacheWrite * p.input * 1.25 + u.output * p.output) / 1_000_000;
  return usd.toFixed(4);
}

/** #312: the reply's tool: ZOH asks the designer, then presents and saves what comes back. */
export const DESIGN_STEP_TOOL: Anthropic.Tool = {
  name: "design_step",
  description:
    "Ask the step designer for a step or a plan (it takes a while, so call it once): next_step once today's reflection has landed, week at the end of the week talk, step_change for a different step they asked for (said: their words, exactly; day: whose step); plan once everything their first plan needs is in hand (or a different plan they asked for before agreeing, with said); plan_change after lock, for a change to what they do that's more than its time or length (said: their words, exactly). It returns a design to present in your own words, and how to save it.",
  input_schema: {
    type: "object",
    properties: {
      purpose: { type: "string", enum: ["next_step", "week", "step_change", "plan", "plan_change"] },
      day: { type: "string", enum: ["today", "next"], description: "step_change only: today's step or the next step day's" },
      said: { type: "string", description: "step_change and plan_change (and a plan they asked to redo): their words asking for it, exactly" },
    },
    required: ["purpose"],
  },
};

export const designStepInput = z.object({
  purpose: z.enum(["next_step", "week", "step_change", "plan", "plan_change"]),
  day: z.enum(["today", "next"]).optional(),
  said: z.string().trim().min(1).max(600).optional(),
});

/** A design's labelled parts beyond the step: those it put in ZOH's text, and those kept for if they ask. */
function designParts(result: DesignResult): { shown: string[]; kept: string[] } {
  const parts: [DesignSlot, string, string | undefined][] = [
    ["why", "Why it fits them", result.why],
    ["toward", "Toward their destination", result.toward],
    ["if_then", "If-then", result.ifThen],
    ["fallback", "Smaller version for a rough day", result.fallback],
    ["resource", "Resource", result.resource],
    ["alternatives", "Alternatives", result.alternatives?.join(" | ")],
  ];
  // Early designs made no choice: everything they gave goes in, as before.
  const inText = (slot: DesignSlot) => !result.inText || result.inText.includes(slot);
  const given = parts.filter(([, , value]) => value);
  const line = ([, label, value]: [DesignSlot, string, string | undefined]) => `${label}: ${value}`;
  return { shown: given.filter(([slot]) => inText(slot)).map(line), kept: given.filter(([slot]) => !inText(slot)).map(line) };
}

/** What the reply reads back: the design in labelled lines it must never send as they are, and how to save it. */
export function designForCoach(result: DesignResult, day: "today" | "next", date: string): string {
  const { shown, kept } = designParts(result);
  const lines = [
    `The step designer's step for ${date}, as in TODAY'S STEP: everything under PUT IN YOUR TEXT goes in your text, in your own words and voice (never these labels); the rest only if they ask.`,
    "PUT IN YOUR TEXT",
    `Step: ${result.step}`,
    ...shown,
    ...(kept.length ? ["ONLY IF THEY ASK", ...kept] : []),
    `Then set_today_step day ${day}, kind ${result.kind ?? "same"}, with the why as its reason.`,
  ];
  return lines.join("\n");
}

/**
 * #370: what the reply reads when the designer returned a question in place of a design: the question and what it's
 * for. How it's asked is ZOH's (the voice page's "Today's step" says why a bare question lands badly); their answer
 * reaches the designer with the conversation on the next design_step, so nothing is kept between the two.
 */
export function questionForCoach(ask: string, why: string, what: "step" | "plan"): string {
  return [
    `No ${what} yet: the step designer needs one thing only they can tell it before it can build a ${what} that's really for them.`,
    `Its question: ${ask}`,
    `Why it matters: ${why}`,
    "Ask it in your own words, as part of the conversation. Once they've answered, call design_step again the same way: their answer reaches the designer with the conversation.",
  ].join("\n");
}

/**
 * PR B: what the reply reads back for a plan, shown as in PLAN AGREEMENT or CHANGING THE PLAN in its own words. The
 * fields go to the save call as they are, so nothing the designer decided is lost in the retelling.
 */
export function planForCoach(result: DesignResult, purpose: "plan" | "plan_change", onCall = false): string {
  const { shown, kept } = designParts(result);
  return [
    purpose === "plan" && onCall
      ? "The step designer's plan, as in PLAN AGREEMENT, with their next step (its step) as the plan's first day: show the plan and that step together in one text, in your own words and voice (never these labels), with what's under PUT IN YOUR TEXT, and save it with propose_plan in the same reply, with these fields as they are. Their one clear yes (lock_plan) then locks the plan and agrees the step:"
      : purpose === "plan"
      ? "The step designer's plan, as in PLAN AGREEMENT: show it in your own words and voice (never these labels), with what's under PUT IN YOUR TEXT, and save it with propose_plan in the same reply, with these fields as they are:"
      : "The step designer's changed plan, as in CHANGING THE PLAN: show what changes and ask if it works, in your own words and voice (never these labels), with what's under PUT IN YOUR TEXT. On their yes, change_plan with these fields as they are (kind other):",
    JSON.stringify({ step: result.step, ...result.plan, reason: result.why }),
    "PUT IN YOUR TEXT",
    ...shown,
    ...(kept.length ? ["ONLY IF THEY ASK", ...kept] : []),
  ].join("\n");
}

/** PR B: no plan design came: build it straight from their answers, so they still get a plan. */
export function planFallbackForCoach(why: string, purpose: "plan" | "plan_change"): string {
  return purpose === "plan"
    ? `No design this time (${why}). Build the plan straight from their answers (their activity, place, time and length as they gave them; every day unless they said otherwise, at least 3; proof that fits how they do it), then show it and save it with propose_plan.`
    : `No design this time (${why}). Ask what would work for them instead, then make the change they choose with change_plan on their yes.`;
}

/** What the reply reads when no design came: the plan's usual step, or today's again when today went well. */
export function fallbackForCoach(why: string, usual: string, today: string | undefined, day: "today" | "next"): string {
  const offer = today ? `today's step again ("${today}"), since today went well, or the plan's usual step (${usual})` : `the plan's usual step (${usual})`;
  return `No design this time (${why}). Offer ${offer}, fully defined, and save it with set_today_step day ${day} as usual.`;
}
