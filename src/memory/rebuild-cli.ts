#!/usr/bin/env tsx
/**
 * Rebuild one tester's memory from their saved texts (#250, #268).
 *
 * Local:   npm run memory:rebuild -- <last 4 digits> [--all] [--dry-run] [--cleanup-only] [--production] [--snapshots <folder>]
 * Railway: railway ssh -e <env> -s app -- node dist/memory/rebuild-cli.js <last 4> --all [--production]
 *
 * Deletes their memory rows (keeping forget topics and memory_forgotten), replays texts
 * day by day through the nightly writer.
 *
 * --all: every day since the tester's first text (not just the last 14 days).
 *        Skips forgotten texts. Cancels pending schedule entries whose pointers
 *        broke, and runs the planner once for active testers.
 * --production: required when RAILWAY_ENVIRONMENT is "production" (or unset).
 * --cleanup-only: skip the rebuild; only cancel pending schedule entries with broken
 *        pointers and run the planner for active testers.
 * --snapshots <folder>: write night-NN.json, night-NN.txt and report.json.
 */

import { and, count, eq, like, sql } from "drizzle-orm";
import Anthropic from "@anthropic-ai/sdk";
import { createDb } from "../db/client.js";
import { memoryEntries, memoryPages, scheduleEntries, schedulePointers, testers, type Tester } from "../db/schema.js";
import type { ClaudeModel, ModelRequest, ModelResponse, TokenUsage } from "../claude/replier.js";
import { maskNumber } from "../pipeline/inbound.js";
import { ownsNumber, PRODUCTION_ONLY, type Routing } from "../testers/env.js";
import { updateTester } from "../testers/testers.js";
import { daysDue, KEEPER_MAX_TOKENS, MEMORY_RUN_AT } from "./keeper.js";
import { renderMemory, writeDay } from "./writer.js";
import { addDays, zonedTime } from "../time.js";
import { localDate } from "../coach/state.js";
import { deleteMemoryKeepForget } from "./store.js";
import { cancelEntry, pendingEntries, entryPointers } from "../schedule/store.js";
import { isTesterActiveForPlanner } from "../schedule/planner-guard.js";
import { lockTester } from "./tester-lock.js";

/** Use the same models the live nightly keeper uses (CLAUDE_MODEL env var, default matches wiring.ts). */
const WRITER_MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
const CHECKER_MODEL = "claude-haiku-4-5-20251001";

function usage(): never {
  console.error("Usage: DATABASE_URL=... ANTHROPIC_API_KEY=... npm run memory:rebuild -- <last 4 digits> [--all] [--dry-run] [--production] [--snapshots <folder>]");
  process.exit(1);
}

function makeModel(client: Anthropic, modelId: string, maxTokens: number): ClaudeModel {
  return {
    async create(req: ModelRequest): Promise<ModelResponse> {
      const response = await client.messages.create({
        model: modelId,
        max_tokens: maxTokens,
        system: req.system,
        messages: req.messages,
        tools: req.tools ?? [],
        ...(req.toolChoice ? { tool_choice: req.toolChoice === "none" ? { type: "none" as const } : { type: "auto" as const } } : {}),
      });
      const content: import("../claude/replier.js").ModelBlock[] = [];
      for (const b of response.content) {
        if (b.type === "text") content.push({ type: "text", text: b.text });
        else if (b.type === "tool_use") content.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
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
        raw: response.content,
      };
    },
    async check() {},
  };
}

/** Calculate all days since the tester's first text, using contextStartedAt. */
function allDaysSinceFirstText(tester: Tester, now: Date): string[] {
  const today = localDate(now, tester.timeZone);
  const last = addDays(today, -1); // yesterday (today's pass hasn't run yet)
  const firstAllowed = localDate(
    tester.memorySince && tester.memorySince > tester.contextStartedAt
      ? tester.memorySince : tester.contextStartedAt,
    tester.timeZone,
  );
  const days: string[] = [];
  for (let d = firstAllowed; d <= last; d = addDays(d, 1)) days.push(d);
  return days;
}

const digits = process.argv[2]?.replace(/\D/g, "");
const dryRun = process.argv.includes("--dry-run");
const allFlag = process.argv.includes("--all");
const cleanupOnly = process.argv.includes("--cleanup-only");
const snapshotsIdx = process.argv.indexOf("--snapshots");
const snapshotsDir = snapshotsIdx !== -1 ? process.argv[snapshotsIdx + 1] : undefined;
if (snapshotsIdx !== -1 && !snapshotsDir) {
  console.error("--snapshots requires a folder path");
  process.exit(1);
}
const dbUrl = process.env.DATABASE_URL;
const apiKey = process.env.ANTHROPIC_API_KEY;

if (!digits || digits.length < 4 || !dbUrl) usage();
if (!dryRun && !apiKey) {
  console.error("ANTHROPIC_API_KEY is required (use --dry-run to skip)");
  process.exit(1);
}

/** Cancel pending schedule entries with broken memory pointers, then run the planner for active testers. */
async function postRebuildCleanup(db: import("../db/client.js").Db, tester: Tester, now: Date, apiKey: string | undefined): Promise<number> {
  let cost = 0;
  const pending = await pendingEntries(db, tester.id);
  let cancelled = 0;
  for (const entry of pending) {
    const ptrs = await entryPointers(db, entry.id);
    let broken = false;
    for (const p of ptrs) {
      if (p.kind === "memory_entry") {
        const prefix = p.ref.replace(/^e:/, "").toLowerCase();
        const [row] = await db.select({ id: memoryEntries.id }).from(memoryEntries).where(
          and(eq(memoryEntries.testerId, tester.id), sql`${memoryEntries.id}::text like ${`${prefix}%`}`),
        ).limit(1);
        if (!row) { broken = true; break; }
      } else if (p.kind === "memory_page") {
        const prefix = p.ref.replace(/^p:/, "").toLowerCase();
        const [row] = await db.select({ id: memoryPages.id }).from(memoryPages).where(
          and(eq(memoryPages.testerId, tester.id), sql`${memoryPages.id}::text like ${`${prefix}%`}`),
        ).limit(1);
        if (!row) { broken = true; break; }
      }
    }
    if (broken) {
      await cancelEntry(db, entry.id, "rebuild: pointer no longer resolves", "planner", now);
      cancelled++;
    }
  }
  if (cancelled > 0) console.log(`Cancelled ${cancelled} schedule entries with broken pointers.`);
  else console.log("No broken pointers found.");

  const isActive = await isTesterActiveForPlanner(db, tester, now);
  if (isActive && apiKey) {
    // #445: the planning pass (the one planner there is), not the old schedule planner that read plans.
    console.log("Running the planning pass...");
    const { createClaudeModel } = await import("../claude/replier.js");
    const { runPlanningPass } = await import("../planning/pass.js");
    const plannerModel = createClaudeModel({ apiKey, model: WRITER_MODEL, maxTokens: 16000, effort: "high", timeoutMs: 180_000 });
    const plannerChecker = createClaudeModel({ apiKey, model: CHECKER_MODEL, maxTokens: 256, timeoutMs: 15_000 });
    const log = { info: (...a: unknown[]) => console.log(...a), warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as import("../pipeline/inbound.js").Logger;
    const result = await runPlanningPass({ db, log, model: plannerModel, checker: plannerChecker, trigger: "rebuild" }, tester, now);
    console.log(`Planning pass (${result.outcome}): ${result.judge.stepsJudged} steps judged, ${result.designer.stepsDesigned} designed, ${result.designer.wakeupsAdded} texts planned, $${result.totalCostUsd.toFixed(4)}`);
    cost = result.totalCostUsd;
  } else if (!isActive) {
    console.log("Tester is inactive (stopped or no text in 14 days), skipping planner.");
  }
  return cost;
}

const { db, pool, close } = createDb(dbUrl);
let unlockTester: (() => Promise<void>) | undefined;
try {
  // Find the tester
  const found = await db.select().from(testers).where(like(testers.phone, `%${digits}`));
  if (found.length !== 1) {
    console.error(found.length ? `${found.length} testers end in ${digits}; give more digits.` : `No tester ends in ${digits}.`);
    process.exit(1);
  }
  let tester: Tester = found[0]!;
  console.log(`Found: ${tester.name ?? "(no name)"} ${maskNumber(tester.phone)}`);

  // Acquire per-tester advisory lock (blocking — waits if the keeper holds it).
  // Prevents the keeper from writing this tester's memory while the CLI runs.
  unlockTester = await lockTester(pool, tester.id);
  console.log("Advisory lock acquired (keeper will skip this tester until we're done).");

  // #409: refuse to run on production unless --production is explicitly passed.
  // RAILWAY_ENVIRONMENT defaults to "production" when unset, so an unset variable also refuses.
  const appEnv = (process.env.RAILWAY_ENVIRONMENT ?? "production") as "staging" | "production";
  const productionFlag = process.argv.includes("--production");
  if (appEnv === "production" && !productionFlag) {
    console.error("Refusing to run on production without --production flag.");
    console.error("To rebuild on production: npm run memory:rebuild -- <last 4> --all --production");
    process.exit(1);
  }

  // Check owns
  const routing: Routing = {
    appEnv,
    devNumbers: (process.env.DEV_NUMBERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
  if (!(await ownsNumber(db, routing, tester.phone))) {
    console.error(`This app (${appEnv}) doesn't own ${maskNumber(tester.phone)}. Run on the right environment.`);
    process.exit(1);
  }

  // --cleanup-only: skip the rebuild, just cancel broken pointers and run the planner
  if (cleanupOnly) {
    const now = new Date();
    if (!apiKey) { console.error("ANTHROPIC_API_KEY is required for --cleanup-only (planner needs it)"); process.exit(1); }
    console.log("Cleanup only (no rebuild)...");
    const cost = await postRebuildCleanup(db, tester, now, apiKey);
    const [pageCount] = await db.select({ n: count() }).from(memoryPages).where(eq(memoryPages.testerId, tester.id));
    console.log(`\nDone. Cleanup cost: $${cost.toFixed(4)}. ${pageCount?.n ?? 0} pages.`);
    process.exit(0);
  }

  // Calculate days to replay
  const now = new Date();
  const days = allFlag
    ? allDaysSinceFirstText(tester, now)
    : daysDue({ ...tester, memoryThrough: null }, now);
  if (days.length === 0) {
    console.log("No days to replay.");
    process.exit(0);
  }
  console.log(`Days to replay: ${days.length} (${days[0]} to ${days.at(-1)})${allFlag ? " [--all]" : ""}`);

  // Cost estimate (rough: ~$0.12/night writer + ~$0.02/night extraction + ~$0.01/night checker)
  const estimatedCost = days.length * 0.15;
  console.log(`Estimated cost: ~$${estimatedCost.toFixed(2)}`);

  if (dryRun) {
    console.log("Dry run — no changes made.");
    process.exit(0);
  }

  // Confirm
  console.log(`\nThis will DELETE all memory for ${maskNumber(tester.phone)} and rebuild from their texts.`);
  console.log("Forget topics and memory_forgotten are preserved.");
  console.log("Press Ctrl+C to cancel, or wait 5 seconds...");
  await new Promise((r) => setTimeout(r, 5000));

  // Delete memory rows (keeping forget topics and memory_forgotten)
  await deleteMemoryKeepForget(db, tester.id);
  console.log("Memory deleted (forget topics kept).");

  // Set up models
  const client = new Anthropic({ apiKey });
  const writerModel = makeModel(client, WRITER_MODEL, KEEPER_MAX_TOKENS);
  const checkerModel = makeModel(client, CHECKER_MODEL, 256);
  console.log(`Models: writer=${WRITER_MODEL}, checker=${CHECKER_MODEL}`);

  // Replay day by day
  let totalCost = 0;
  const nightRecords: Array<{ day: number; date: string; dollars: number; usage: { input: number; output: number } }> = [];
  for (let i = 0; i < days.length; i++) {
    const date = days[i]!;
    const dayNumber = i + 1;
    const at3am = zonedTime(date, MEMORY_RUN_AT, tester.timeZone);
    let nightUsage = { input: 0, output: 0 };
    const tracking: ClaudeModel = {
      async create(req) {
        const resp = await writerModel.create(req);
        if (resp.usage) {
          nightUsage.input += resp.usage.input;
          nightUsage.output += resp.usage.output;
        }
        return resp;
      },
      async check() {},
    };

    // Reload tester each day (previous night may have changed it)
    const [fresh] = await db.select().from(testers).where(eq(testers.id, tester.id)).limit(1);
    if (fresh) tester = fresh;

    const wrote = await writeDay(db, tracking, checkerModel, tester, date, at3am);
    if (wrote) {
      await updateTester(db, tester.id, { memoryThrough: date });
      tester.memoryThrough = date;
    }

    // Rough cost: Sonnet input ~$3/M, output ~$15/M; Haiku is negligible
    const cost = (nightUsage.input * 3 + nightUsage.output * 15) / 1_000_000;
    totalCost += cost;
    nightRecords.push({ day: dayNumber, date, dollars: cost, usage: nightUsage });
    console.log(`  ${date}: ${wrote ? "written" : "no texts"} ($${cost.toFixed(3)})`);

    // Write snapshot if requested (dynamic import: eval/ is outside src/ rootDir)
    if (snapshotsDir) {
      // Dynamic import from eval/ (outside src/ rootDir): hide the path from tsc so it doesn't follow it.
      const snapshotPath = ["../../eval/memory-lab/snapshot", ".js"].join("");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic path hides eval/ from tsc rootDir
      const { takeSnapshot, saveSnapshot } = await import(/* @vite-ignore */ snapshotPath) as any;
      const snapshot = await takeSnapshot(db, tester.id);
      const rendered = await renderMemory(db, tester);
      saveSnapshot(snapshotsDir, dayNumber, snapshot, rendered);
    }
  }

  // Write report.json if snapshots were requested
  if (snapshotsDir) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(snapshotsDir, { recursive: true });
    writeFileSync(join(snapshotsDir, "report.json"), JSON.stringify({
      tester: tester.name ?? maskNumber(tester.phone),
      throughDay: days.length,
      nights: nightRecords,
      spend: { nights: nightRecords, total: totalCost },
    }, null, 2));
    console.log(`Snapshots written to ${snapshotsDir}`);
  }

  // #423: re-file the onboarding call in one pass (replaces the per-piece loop).
  // The rebuild deletes memory but not the call: if it was filed, its piecesFiled and filedAt
  // are still set. Reset them so the filing path runs again.
  {
    const { getCall, toFile, callPieces } = await import("../onboarding/call.js");
    const { fileCall } = await import("./writer.js");
    const { createFile, createChunk, findFileByCall } = await import("./files.js");
    const { onboardingCalls } = await import("../db/schema.js");
    const call = await getCall(db, tester.id);
    if (call?.filedAt) {
      // Reset so the filing logic runs
      await db.update(onboardingCalls).set({ piecesFiled: 0, filedAt: null, updatedAt: now }).where(eq(onboardingCalls.id, call.id));
    }
    const freshCall = await getCall(db, tester.id);
    if (toFile(freshCall)) {
      console.log("Re-filing onboarding call...");
      const card = freshCall!.card!;
      const pieces = callPieces(freshCall!);
      // Create file row BEFORE fileCall so the writer can point to it
      try {
        const existing = await findFileByCall(db, freshCall!.id);
        if (!existing) {
          const file = await createFile(db, { testerId: tester.id, callId: freshCall!.id, kind: "audio", summary: "Onboarding call recording" }, now);
          for (const p of pieces) {
            if (p.text) await createChunk(db, { fileId: file.id, testerId: tester.id, heading: p.label, text: p.text }, now);
          }
        }
      } catch (err) { console.error("  Call file row failed (non-fatal):", err instanceof Error ? err.message : err); }
      const cliLog = { info: console.log, warn: console.warn, error: console.error } as unknown as import("../pipeline/inbound.js").Logger;
      await fileCall(db, writerModel, checkerModel, tester, { id: freshCall!.id, card }, pieces, now, cliLog);
      await db.update(onboardingCalls).set({ piecesFiled: pieces.length, filedAt: now, updatedAt: now }).where(eq(onboardingCalls.id, freshCall!.id));
      const { memoryEntries: meTable } = await import("../db/schema.js");
      const [kept] = await db.select({ n: count() }).from(meTable).where(eq(meTable.sourceCallId, freshCall!.id));
      console.log(`  Call filed: ${pieces.length} pieces, ${kept?.n ?? 0} entries kept.`);
    }
  }

  // #268: post-rebuild cleanup (also used by --cleanup-only)
  const cleanupCost = await postRebuildCleanup(db, tester, now, apiKey);
  totalCost += cleanupCost;

  const [pageCount] = await db.select({ n: count() }).from(memoryPages).where(eq(memoryPages.testerId, tester.id));
  console.log(`\nDone. ${days.length} days replayed, $${totalCost.toFixed(2)} spent. ${pageCount?.n ?? 0} pages.`);
  console.log(`${maskNumber(tester.phone)} memory rebuilt.`);
} finally {
  // Release the advisory lock before closing (best-effort; also released on disconnect).
  if (unlockTester) try { await unlockTester(); } catch { /* closing anyway */ }
  await close();
}
