/**
 * Post-rebuild cleanup: cancel broken pointers and optionally run the planning pass.
 * Extracted from rebuild-cli.ts so it's testable without triggering the CLI's top-level code.
 */

import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { memoryEntries, memoryPages, type Tester } from "../db/schema.js";
import { cancelEntry, pendingEntries, entryPointers } from "../schedule/store.js";
import { isTesterActiveForPlanner } from "../schedule/planner-guard.js";

/** Cancel pending schedule entries with broken memory pointers, then run the planning pass for active testers. */
export async function postRebuildCleanup(
  db: Db, tester: Tester, now: Date, apiKey: string | undefined, skipPlanning = false,
): Promise<number> {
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

  if (skipPlanning) {
    console.log("Planning pass skipped (--no-planning).");
    return cost;
  }

  const isActive = await isTesterActiveForPlanner(db, tester, now);
  if (isActive && apiKey) {
    // #445: the planning pass (the one planner there is), not the old schedule planner that read plans.
    console.log("Running the planning pass...");
    const { createClaudeModel } = await import("../claude/replier.js");
    const { runPlanningPass } = await import("../planning/pass.js");
    const writerModel = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
    const checkerModel = "claude-haiku-4-5-20251001";
    const plannerModel = createClaudeModel({ apiKey, model: writerModel, maxTokens: 16000, effort: "high", timeoutMs: 180_000 });
    const plannerChecker = createClaudeModel({ apiKey, model: checkerModel, maxTokens: 256, timeoutMs: 15_000 });
    const log = { info: (...a: unknown[]) => console.log(...a), warn: (...a: unknown[]) => console.warn(...a), error: (...a: unknown[]) => console.error(...a), debug: () => {} } as unknown as import("../pipeline/inbound.js").Logger;
    const result = await runPlanningPass({ db, log, model: plannerModel, checker: plannerChecker, trigger: "rebuild" }, tester, now);
    console.log(`Planning pass (${result.outcome}): ${result.judge.stepsJudged} steps judged, ${result.designer.stepsDesigned} designed, ${result.designer.wakeupsAdded} texts planned, $${result.totalCostUsd.toFixed(4)}`);
    cost = result.totalCostUsd;
  } else if (!isActive) {
    console.log("Tester is inactive (stopped or no text in 14 days), skipping planner.");
  }
  return cost;
}
