/**
 * #442: Period-end judgments.
 *
 * The judge call sees ended-period steps, their rhythm version text, logs since last
 * judgment, the person's messages from the period, and the person's card. It writes
 * verdicts via write_judgment tool calls.
 *
 * 1–2 Sonnet rounds (batch all steps; second round only if >10 steps).
 */

import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import {
  memoryEntries,
  memoryEntryAccountability,
  messages,
  type Tester,
} from "../db/schema.js";
import { entryRef, messageRef } from "../memory/store.js";
import { pausedOn, pausesSince } from "../testers/pauses.js";
import { addDays, localClock, serviceDate, zonedTime } from "../time.js";
import { JUDGE_TOOLS, executeJudgeTool, type ToolContext } from "./tools.js";
import type { Logger } from "../pipeline/inbound.js";

/** Max rounds for the judge call. */
const JUDGE_MAX_ROUNDS = 3;

/** Find open steps whose period has ended (day < today, or week's Sunday < today).
 *  #465 F6: a weekly step is judged only after its week ends on Sunday, not from Tuesday. */
export async function findEndedSteps(
  db: Db,
  testerId: string,
  asOfDate: string,
): Promise<{ entry: typeof memoryEntries.$inferSelect; detail: typeof memoryEntryAccountability.$inferSelect }[]> {
  // Daily: when < today. Weekly: when + 6 (Sunday) < today (i.e. Monday or later).
  // #465: outer parens so the OR doesn't escape the AND.
  const rows = await db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.testerId, testerId),
        eq(memoryEntries.type, "step"),
        eq(memoryEntries.status, "open"),
        sql`((${memoryEntryAccountability.period} = 'day' AND ${memoryEntries.when} < ${asOfDate})
          OR (${memoryEntryAccountability.period} = 'week' AND ${memoryEntries.when}::date + 6 < ${asOfDate}::date))`,
        // #465 F11: skip steps whose commitment is paused — judging freezes while paused.
        sql`NOT EXISTS (
          SELECT 1 FROM memory_entries c
          WHERE c.id = ${memoryEntryAccountability.commitmentId}
            AND c.status = 'paused'
        )`,
      ),
    )
    .orderBy(asc(memoryEntries.when));
  return rows;
}

/** Get the rhythm version text for a step. */
async function rhythmText(db: Db, rhythmVersionId: string | null): Promise<string> {
  if (!rhythmVersionId) return "(no rhythm version)";
  const [row] = await db.select({ text: memoryEntries.text }).from(memoryEntries).where(eq(memoryEntries.id, rhythmVersionId)).limit(1);
  return row?.text ?? "(rhythm not found)";
}

/** Get logs linked to a step. */
async function logsForStep(
  db: Db,
  stepId: string,
): Promise<{ entry: typeof memoryEntries.$inferSelect; detail: typeof memoryEntryAccountability.$inferSelect }[]> {
  return db
    .select({ entry: memoryEntries, detail: memoryEntryAccountability })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(
      and(
        eq(memoryEntries.type, "log"),
        eq(memoryEntryAccountability.stepId, stepId),
      ),
    )
    .orderBy(asc(memoryEntries.createdAt));
}

/** Get the person's messages from a date range (for excused judgments). */
async function messagesInPeriod(
  db: Db,
  tester: Tester,
  fromDate: string,
  toDate: string,
): Promise<string[]> {
  // #465 F6: use the person's time zone so a late-evening message on Sunday counts.
  const from = zonedTime(fromDate, "00:00", tester.timeZone);
  const to = zonedTime(toDate, "23:59", tester.timeZone);
  const { whatTheySaid } = await import("./verify.js");
  const rows = await db
    .select({ id: messages.id, content: messages.content, transcript: messages.transcript })
    .from(messages)
    .where(
      and(
        eq(messages.contactNumber, tester.phone),
        eq(messages.direction, "inbound"),
        gte(messages.createdAt, from),
        lte(messages.createdAt, to),
      ),
    )
    .orderBy(asc(messages.createdAt));
  // #465 F15: use whatTheySaid so voice notes (transcript only) reach the judge.
  return rows.map((m) => ({ id: m.id, text: whatTheySaid(m) }))
    .filter((m) => m.text)
    .map((m) => `${messageRef(m.id)} "${m.text!.slice(0, 200)}"`);
}

/** Build the judge prompt for a batch of ended steps. */
function buildJudgePrompt(
  steps: {
    stepRef: string;
    text: string;
    period: string;
    periodDate: string;
    rhythmText: string;
    logs: { ref: string; text: string; amount?: string }[];
    personMessages: string[];
  }[],
): string {
  const lines: string[] = [
    "Judge each step whose period has ended. For each step, call write_judgment with:",
    "- verdict: kept (they did it), partly_kept (they did part), missed (they didn't), or excused (an exception the rhythm allows, or one they told you about; without either, it's missed)",
    "- reason: cite the rhythm text and the logs (or lack of logs) that led to this verdict",
    "- log_ids: the log refs used. Kept and partly_kept need at least one, because a verdict has to rest on something they sent",
    "- rhythm_quote: the rhythm's own words the verdict relies on, copied exactly, so the verdict can be checked against what they agreed",
    "- source_message: for excused without a rhythm exception, the m: ref of the message where they said why",
    "- constraint_break_notes: if kept but a constraint was broken, note it",
    "- missed_basis: for missed only — 'said_no' when they reported not doing it, 'no_word' when they said nothing. If a log exists but says they didn't do it, cite it and use 'said_no'. If an unused log fits and doesn't say they didn't do it, the step can't be missed — use the log",
    "",
    "Steps to judge:",
    "",
  ];

  for (const s of steps) {
    lines.push(`**${s.stepRef}** "${s.text}" — ${s.period} ${s.periodDate}`);
    lines.push(`  Rhythm: ${s.rhythmText}`);
    if (s.logs.length > 0) {
      lines.push(`  Logs: ${s.logs.map((l) => `${l.ref} "${l.text}"${l.amount ? ` (${l.amount})` : ""}`).join("; ")}`);
    } else {
      lines.push("  Logs: none");
    }
    if (s.personMessages.length > 0) {
      lines.push(`  Their messages during this period: ${s.personMessages.join("; ")}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export interface JudgeResult {
  stepsJudged: number;
  stepsExpected: number;
  /** #465 N26: true when some ended steps have no verdict after the judge finished. */
  partial: boolean;
  rounds: number;
  costUsd: number;
}

/** Run the judge call: verdicts for ended-period steps. */
export async function runJudge(
  db: Db,
  tester: Tester,
  model: ClaudeModel,
  checker: ClaudeModel,
  now: Date,
  runId: string,
  log: Logger,
): Promise<JudgeResult> {
  const date = serviceDate(now, tester);
  const ended = await findEndedSteps(db, tester.id, date);
  // #445: a step whose period ended inside a break they asked for is never judged. It closes with no verdict, so
  // the streak neither breaks nor grows.
  const breaks = ended.length ? await pausesSince(db, tester.id, zonedTime(ended[0]!.entry.when ?? date, "00:00", tester.timeZone)) : [];
  const endedSteps = [];
  for (const s of ended) {
    const lastDay = s.detail.period === "week" ? addDays(s.entry.when ?? date, 6) : (s.entry.when ?? date);
    if (pausedOn(breaks, lastDay, tester)) {
      await db.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eq(memoryEntries.id, s.entry.id));
      log.info({ event: "planning.judge.on_break", step: entryRef(s.entry.id), date: lastDay }, "Step ended inside a break: closed with no verdict");
    } else endedSteps.push(s);
  }
  if (endedSteps.length === 0) return { stepsJudged: 0, stepsExpected: 0, partial: false, rounds: 0, costUsd: 0 };

  // Build context for each step
  const stepContexts = await Promise.all(
    endedSteps.map(async (s) => {
      const rhythm = await rhythmText(db, s.detail.rhythmVersionId);
      const logs = await logsForStep(db, s.entry.id);
      const periodDate = s.entry.when ?? date;
      // For daily steps, get messages from that day; for weekly, the whole week
      const isWeekly = s.detail.period === "week";
      const fromDate = periodDate;
      const toDate = isWeekly ? addDays(periodDate, 6) : periodDate;
      const personMsgs = await messagesInPeriod(db, tester, fromDate, toDate);
      return {
        stepRef: entryRef(s.entry.id),
        text: s.entry.text,
        period: s.detail.period ?? "day",
        periodDate,
        rhythmText: rhythm,
        logs: logs.map((l) => ({
          ref: entryRef(l.entry.id),
          text: l.entry.text,
          amount: l.detail.amountLabel ? `${l.detail.amountValue ?? ""} ${l.detail.amountLabel}` : undefined,
        })),
        personMessages: personMsgs,
      };
    }),
  );

  const userMessage = buildJudgePrompt(stepContexts);
  // #465 G8: checker and quietClock are required on ToolContext.
  const quietClock = { timeZone: tester.timeZone, quietHoursStart: tester.quietHoursStart, quietHoursEnd: tester.quietHoursEnd };
  const toolCtx: ToolContext = { db, tester, now, runId, checker, quietClock };

  const claudeMessages: Anthropic.MessageParam[] = [
    { role: "user", content: userMessage },
  ];

  let totalCost = 0;
  let stepsJudged = 0;
  let rounds = 0;

  for (let round = 1; round <= JUDGE_MAX_ROUNDS; round++) {
    rounds = round;
    const response = await model.create({
      system: [{ type: "text", text: "You are the planning pass's judge. Judge each step by calling write_judgment." }],
      messages: claudeMessages,
      tools: JUDGE_TOOLS,
    });

    // Cost tracking
    if (response.usage) {
      totalCost += (response.usage.input * 3 + response.usage.output * 15) / 1_000_000;
    }

    // Process tool calls
    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") {
        const result = await executeJudgeTool(toolCtx, block.name, block.input);
        if (result.startsWith("Judgment written")) stepsJudged++;
        toolResults.push({ type: "tool_result", tool_use_id: block.id, content: result });
      }
    }

    // If the model is done (end_turn or no tool calls), break
    if (response.stopReason === "end_turn" || toolResults.length === 0) break;

    // Continue the conversation with tool results (use raw to preserve thinking blocks)
    claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
    claudeMessages.push({ role: "user", content: toolResults });
  }

  // #465 N26: count ended steps that now have a judgment in the DB (via judgmentStepId on a
  // judgment entry), not just the number of write_judgment calls that returned "Judgment written".
  const judgedIds = endedSteps.map((s) => s.entry.id);
  const withVerdict = await db.select({ stepId: memoryEntryAccountability.judgmentStepId })
    .from(memoryEntries)
    .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
    .where(and(
      eq(memoryEntries.type, "judgment"),
      eq(memoryEntries.status, "current"),
      sql`${memoryEntryAccountability.judgmentStepId} IN (${sql.join(judgedIds.map((id) => sql`${id}`), sql`, `)})`,
    ));
  const judgedInDb = new Set(withVerdict.map((r) => r.stepId)).size;
  const partial = judgedInDb < endedSteps.length;
  if (partial) {
    log.warn({ judgedInDb, stepsExpected: endedSteps.length }, "Judge finished without judging every ended step");
  }
  return { stepsJudged: judgedInDb, stepsExpected: endedSteps.length, partial, rounds, costUsd: totalCost };
}
