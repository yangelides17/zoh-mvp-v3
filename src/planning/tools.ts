/**
 * #442: Planning pass tool definitions and execution.
 *
 * Two call phases use different tool sets:
 * - Judge: write_judgment
 * - Designer: design_step, add_wakeup, write_brief, flag_route_at_risk,
 *   decline_rhythm_need, decline_silence, propose_goal, plus discovery tools
 *
 * Execution converts model tool_use blocks into real writes.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { withSendNote } from "../db/messages.js";
import {
  goalProposals,
  memoryEntries,
  memoryEntryAccountability,
  rhythmNeeds,
  silenceNeeds,
  type Tester,
} from "../db/schema.js";
import { writeJudgment, addEntry, addAccountabilityDetail, getEntries, findMessage, findPage, getForgetTopics } from "../memory/store.js";
import { alertOnJudgment } from "../memory/judgment-alerts.js";
import { writeBrief } from "../schedule/brief.js";
import { addEntry as addScheduleEntry, cancelEntry, changeEntry, declineNeed, type StoreError } from "../schedule/store.js";
import { ruleNeedLine, ruleNeeds, ruleNeedsSection, type RuleNeed } from "./rule-needs.js";
import { entryRef, pageRef } from "../memory/store.js";
import { searchMemory, accountabilitySensitiveCheck } from "../memory/writer.js";
import { parseLocalDateTime, quietNow } from "../time.js";
import { localDate } from "../coach/state.js";

// ─── Helpers ──────────────────────────────────────────────────────────

function str(description?: string): { type: "string"; description?: string } {
  return description ? { type: "string", description } : { type: "string" };
}
function obj(properties: Record<string, unknown>, required: string[]): Anthropic.Tool.InputSchema {
  return { type: "object" as const, properties, required };
}

// ─── Tool definitions ─────────────────────────────────────────────────

export const JUDGE_TOOLS: Anthropic.Tool[] = [
  {
    name: "write_judgment",
    description: "Judge a step whose period has ended. Verdict: kept, partly_kept, missed, or excused. Kept and partly_kept need at least one log. Excused needs the rhythm's exception text (rhythm_quote) or a message from the person (source_message); without one, it's missed.",
    input_schema: obj({
      step_id: str("The step entry ref (e:xxxxxxxx)"),
      verdict: str("kept | partly_kept | missed | excused"),
      reason: str("Why, citing the rhythm text and the logs used"),
      log_ids: { type: "array", items: str(), description: "Log entry refs used for this judgment" },
      rhythm_quote: str("The exact words of the rhythm the verdict relies on, copied from its text"),
      source_message: str("The m: ref of the person's message the verdict relies on (for excused)"),
      constraint_break_notes: str("If kept but a constraint was broken, note it here"),
      missed_basis: str("For missed only: 'said_no' (they reported not doing it) or 'no_word' (no report at all)"),
    }, ["step_id", "verdict", "reason"]),
  },
];

export const DESIGNER_TOOLS: Anthropic.Tool[] = [
  {
    name: "design_step",
    description: "Design a step for a commitment. The step is an action with no clock time. Daily rhythms: through tomorrow. Weekly: coming week. Include the rhythm version ref so the step is judged against it.",
    input_schema: obj({
      commitment_id: str("The commitment entry ref (e:xxxxxxxx)"),
      goal_page_id: str("The goal page ref (p:xxxxxxxx)"),
      text: str("The step's action text"),
      period: str("day | week"),
      period_date: str("YYYY-MM-DD: the day, or the week's Monday"),
      rhythm_version_id: str("The rhythm version entry ref"),
      milestone_id: str("The milestone this step advances (optional)"),
      todo_id: str("The to-do this step fulfils (optional)"),
      expected_work_times: { type: "array", items: str(), description: "Expected work times for this rhythm on this day, e.g. [\"09:00\", \"13:00\"]. Read from the rhythm text." },
      planned_day: str("For weekly steps: the local date (YYYY-MM-DD) this step's texts come due on. Each weekly step gets a different day."),
    }, ["commitment_id", "goal_page_id", "text", "period", "period_date", "rhythm_version_id"]),
  },
  {
    name: "add_wakeup",
    description: "Add a wake-up schedule entry. Include step_id to link this wake-up to its step (and automatically to the step's commitment for silence checks).",
    input_schema: obj({
      due_at: str("Tester's local time: YYYY-MM-DDTHH:MM"),
      too_late_at: str("Missed after this (default: due_at + 2h)"),
      purpose: str("What this wake-up is for"),
      why: str("Why, citing pointers (e:/p:/m: refs)"),
      wrong_if: str("What would make this text wrong"),
      rule_id: str("The rule this text is planned from, as the portrait gives it. The text then follows that rule: it's written for that moment, and it's off when they turn the rule off"),
      need_date: str("YYYY-MM-DD: the day it's for (with rule_id)"),
      step_id: str("The step entry ref this wake-up is for"),
      commitment_id: str("The commitment ref (inferred from step_id when possible)"),
      reason: str("One-line reason"),
    }, ["due_at", "purpose", "why", "reason"]),
  },
  {
    name: "write_brief",
    description: "Write the situation brief. ~150 words, forward-looking, every claim citing its source ref.",
    input_schema: obj({
      brief: str("The brief text (~150 words)"),
      refs: { type: "object", description: "What each claim cites: { 'claim summary': 'source ref (m:/e:/p:)' }" },
    }, ["brief", "refs"]),
  },
  {
    name: "flag_route_at_risk",
    description: "Flag a commitment's route as at risk. The model decides; code supplies the mechanical facts.",
    input_schema: obj({
      commitment_id: str("The commitment entry ref (e:xxxxxxxx)"),
      reason: str("Why the route can't be met within the rhythm"),
    }, ["commitment_id", "reason"]),
  },
  {
    name: "clear_route_at_risk",
    description: "Clear a route-at-risk flag when progress or a change resolves it.",
    input_schema: obj({
      commitment_id: str("The commitment entry ref"),
    }, ["commitment_id"]),
  },
  {
    name: "decline_rhythm_need",
    description: "Decline a rhythm need — the planning pass chose not to design a step for this period.",
    input_schema: obj({
      rhythm_id: str("The rhythm entry ref"),
      period_date: str("YYYY-MM-DD"),
      reason: str("Why no step is needed"),
    }, ["rhythm_id", "period_date", "reason"]),
  },
  {
    name: "decline_rule_need",
    description: "Pass on an optional text their rules call for, with why (the portrait lists them under \"Texts their rules call for\"). A required one can't be declined: it's the text they count on, so plan it.",
    input_schema: obj({
      rule_id: str("The rule's id, as the portrait gives it"),
      need_date: str("YYYY-MM-DD"),
      reason: str("Why this text shouldn't go that day"),
    }, ["rule_id", "need_date", "reason"]),
  },
  {
    name: "decline_silence",
    description: "Decline a silence need — it's acceptable that this commitment has no upcoming wake-up.",
    input_schema: obj({
      commitment_id: str("The commitment entry ref"),
      reason: str("Why silence is acceptable"),
    }, ["commitment_id", "reason"]),
  },
  {
    name: "propose_goal",
    description: "Propose a new goal from repeated signals across conversations. The coach will raise it naturally; nothing is created without a yes.",
    input_schema: obj({
      signal: str("What you noticed repeating"),
      refs: { type: "object", description: "Message/entry refs showing the signal" },
    }, ["signal"]),
  },
  // #465 F10: planner can cancel, move, and replace its own items.
  {
    name: "cancel_wakeup",
    description: "Cancel a pending schedule entry (by its UUID). Only the planner's own entries.",
    input_schema: obj({
      entry_id: str("The schedule entry UUID"),
      reason: str("Why this text is no longer needed"),
    }, ["entry_id", "reason"]),
  },
  {
    name: "move_wakeup",
    description: "Move a pending schedule entry to a new time.",
    input_schema: obj({
      entry_id: str("The schedule entry UUID"),
      new_due_at: str("New tester-local time: YYYY-MM-DDTHH:MM"),
      reason: str("Why the time is changing"),
    }, ["entry_id", "new_due_at", "reason"]),
  },
  {
    name: "replace_step",
    description: "Replace an open step with a new one, or move its planned day. Only when the step has no log, no verdict, and its period hasn't ended. The old step closes with no verdict.",
    input_schema: obj({
      old_step_id: str("The step entry ref to replace (e:xxxxxxxx)"),
      text: str("The new step's action text"),
      planned_day: str("For weekly steps: move to this day (YYYY-MM-DD, within the week)"),
      reason: str("Why the step is being replaced"),
    }, ["old_step_id", "text", "reason"]),
  },
  {
    name: "drop_step",
    description: "Drop an open step that is no longer needed. The step must be open with no log, no verdict, and its period must not have ended. Reason is required. Also cancels the planner's pending texts for that step.",
    input_schema: obj({
      step_id: str("The step entry ref (e:xxxxxxxx)"),
      reason: str("Why this step is being dropped"),
    }, ["step_id", "reason"]),
  },
  // Discovery tools (read-only)
  {
    name: "open_pages",
    description: "Read memory pages in full (p: refs). Shows every entry with its e: ref.",
    input_schema: obj({ pages: { type: "array", items: str() } }, ["pages"]),
  },
  {
    name: "search_memory",
    description: "Search the person's memory.",
    input_schema: obj({ query: str() }, ["query"]),
  },
  {
    name: "read_texts",
    description: "Read texts between two dates in the tester's local time (YYYY-MM-DDTHH:MM).",
    input_schema: obj({
      from: str("Start: YYYY-MM-DDTHH:MM"),
      to: str("End: YYYY-MM-DDTHH:MM"),
    }, ["from", "to"]),
  },
];

// ─── Ref resolution ───────────────────────────────────────────────────

const REF_LENGTH = 8;

/** Resolve an e:xxxxxxxx ref to a full UUID by prefix match. */
async function resolveEntryRef(db: Db, testerId: string, ref: string): Promise<string | null> {
  const prefix = ref.replace(/^e:/, "").slice(0, REF_LENGTH).toLowerCase();
  // Use SQL LIKE for prefix match on uuid cast to text
  const { sql } = await import("drizzle-orm");
  const rows = await db
    .select({ id: memoryEntries.id })
    .from(memoryEntries)
    .where(and(eq(memoryEntries.testerId, testerId), sql`${memoryEntries.id}::text LIKE ${prefix + "%"}`))
    .limit(1);
  return rows[0]?.id ?? null;
}

/** Resolve a p:xxxxxxxx ref to a full page UUID. */
async function resolvePageRef(db: Db, testerId: string, ref: string): Promise<string | null> {
  const cleaned = ref.replace(/^p:/, "").slice(0, REF_LENGTH);
  const page = await findPage(db, testerId, cleaned);
  return page?.id ?? null;
}

// ─── Tool execution ───────────────────────────────────────────────────

export interface ToolContext {
  db: Db;
  tester: Tester;
  now: Date;
  runId: string;
  /** #465 G8: required — leaving it out doesn't compile. */
  checker: import("../claude/replier.js").ClaudeModel;
  /** #465 G8: required — the quiet-hours clock so add_wakeup rejects times in quiet hours. */
  quietClock: import("../time.js").QuietClock;
}

/** Execute a judge tool call. Returns the text result. */
export async function executeJudgeTool(
  ctx: ToolContext,
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- model tool inputs are untyped
  input: any,
): Promise<string> {
  if (name !== "write_judgment") return `Unknown tool: ${name}`;
  const { db, tester, now } = ctx;

  const stepId = await resolveEntryRef(db, tester.id, input.step_id);
  if (!stepId) return `Step not found: ${input.step_id}`;

  // Find the step's goal page
  const [step] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, stepId)).limit(1);
  if (!step) return `Step entry not found`;

  // Tier 2 narrower check: the person's own health OK, other people's sensitive details blocked
  if (ctx.checker) {
    const forgetTopics = await getForgetTopics(db, tester.id);
    const rejection = await accountabilitySensitiveCheck(ctx.checker, input.reason, forgetTopics);
    if (rejection) return `Blocked by accountability check: ${rejection}`;
  }

  const logIds: string[] = [];
  for (const ref of input.log_ids ?? []) {
    const id = await resolveEntryRef(db, tester.id, ref);
    if (id) logIds.push(id);
  }

  const sourceMessage = input.source_message ? await findMessage(db, tester, input.source_message) : undefined;

  // #444: writeJudgment refuses a verdict its evidence doesn't support; the judge gets the reason back.
  try {
    const entry = await writeJudgment(db, {
      stepEntryId: stepId,
      goalPageId: step.pageId,
      testerId: tester.id,
      verdict: input.verdict,
      verdictReason: input.reason,
      verdictLogIds: logIds.length > 0 ? logIds : undefined,
      rhythmQuote: input.rhythm_quote,
      constraintBreakNotes: input.constraint_break_notes,
      sourceMessageId: sourceMessage?.id,
      judgedBy: "planning_pass",
      missedBasis: input.verdict === "missed" ? input.missed_basis : undefined,
      // #465 N25: judgeEvidence holds what code showed the judge, not the judge's narrative.
      judgeEvidence: input.verdict === "missed"
        ? `Logs: ${logIds.length > 0 ? logIds.map((id) => id.slice(0, 8)).join(", ") : "none"}. Source: ${sourceMessage?.id?.slice(0, 8) ?? "none"}.`
        : undefined,
    }, now);
    // #445: the founders hear of a streak milestone or a second miss in a row.
    await alertOnJudgment(db, tester.id, stepId, tester.timeZone, now);
    return `Judgment written: ${input.verdict} for step ${entryRef(stepId)} → ${entryRef(entry.id)}`;
  } catch (err) {
    return `Judgment refused: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Execute a designer tool call. Returns the text result. */
export async function executeDesignerTool(
  ctx: ToolContext,
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- model tool inputs are untyped
  input: any,
): Promise<string> {
  const { db, tester, now } = ctx;

  switch (name) {
    case "design_step": {
      // Tier 2 narrower check: the person's own health OK, other people's sensitive details blocked
      if (ctx.checker) {
        const forgetTopics = await getForgetTopics(db, tester.id);
        const rejection = await accountabilitySensitiveCheck(ctx.checker, input.text, forgetTopics);
        if (rejection) return `Blocked by accountability check: ${rejection}`;
      }

      const commitmentId = await resolveEntryRef(db, tester.id, input.commitment_id);
      if (!commitmentId) return `Commitment not found: ${input.commitment_id}`;
      // #465 F11: refuse steps for paused commitments.
      const [cStatus] = await db.select({ status: memoryEntries.status }).from(memoryEntries).where(eq(memoryEntries.id, commitmentId)).limit(1);
      if (cStatus?.status === "paused") return `Commitment is paused: ${input.commitment_id}`;
      const goalPageId = await resolvePageRef(db, tester.id, input.goal_page_id);
      if (!goalPageId) return `Goal page not found: ${input.goal_page_id}`;
      const rhythmVersionId = await resolveEntryRef(db, tester.id, input.rhythm_version_id);
      // #465 F11: also refuse steps for paused rhythms.
      if (rhythmVersionId) {
        const [rStatus] = await db.select({ status: memoryEntries.status }).from(memoryEntries).where(eq(memoryEntries.id, rhythmVersionId)).limit(1);
        if (rStatus?.status === "paused") return `Rhythm is paused: ${input.rhythm_version_id}`;
      }
      const milestoneId = input.milestone_id ? await resolveEntryRef(db, tester.id, input.milestone_id) : undefined;
      const todoId = input.todo_id ? await resolveEntryRef(db, tester.id, input.todo_id) : undefined;

      // #465 N18: idempotent — if an open step with the same text, commitment, period, and date
      // exists, return it. (Multiple different steps for the same commitment+period+date are fine,
      // e.g. "3 quiz questions a day" produces 3 steps with different texts.)
      const [existing] = await db
        .select({ id: memoryEntries.id })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(
          eq(memoryEntries.testerId, tester.id),
          eq(memoryEntries.type, "step"),
          eq(memoryEntries.status, "open"),
          eq(memoryEntries.text, input.text),
          eq(memoryEntries.when, input.period_date),
          eq(memoryEntryAccountability.commitmentId, commitmentId),
          eq(memoryEntryAccountability.period, input.period),
        ))
        .limit(1);
      if (existing) {
        const calls = input.period === "day" ? ruleNeedsSection(await ruleNeeds(db, tester, [input.period_date], now), tester.timeZone) : [];
        return [`Step already exists: ${entryRef(existing.id)} for ${input.period_date} (same step text + commitment + period)`, ...calls].join("\n");
      }

      // #465 N20: weekly steps must have a planned_day within their week.
      if (input.period === "week") {
        if (!input.planned_day) return "Failed: weekly steps need a planned_day (the local date this step's texts come due on).";
        const { addDays: ad } = await import("../time.js");
        const sunday = ad(input.period_date, 6);
        if (input.planned_day < input.period_date || input.planned_day > sunday) {
          return `Failed: planned_day ${input.planned_day} is outside the week ${input.period_date} to ${sunday}.`;
        }
      }

      // Fix 4: step + detail + rhythm_need in one transaction
      const entry = await db.transaction(async (tx) => {
        const e = await addEntry(tx, {
          pageId: goalPageId,
          testerId: tester.id,
          type: "step",
          text: input.text,
          when: input.period_date,
        }, now);
        await addAccountabilityDetail(tx, e.id, tester.id, {
          commitmentId,
          period: input.period,
          rhythmVersionId: rhythmVersionId ?? undefined,
          milestoneId: milestoneId ?? undefined,
          todoId: todoId ?? undefined,
          // #465 N20: the planned day within a weekly period
          plannedDay: input.planned_day ?? undefined,
        });

        // Upsert the rhythm_need for this step (the model provides expected_work_times)
        if (rhythmVersionId) {
          const { upsertRhythmNeed } = await import("./needs.js");
          await upsertRhythmNeed(tx, tester.id, e.id, rhythmVersionId, commitmentId, input.period_date, input.period, input.expected_work_times ?? []);
        }
        return e;
      });

      // #445: the texts their rules call for around this step, now that it has its time.
      const calls = input.period === "day" ? ruleNeedsSection(await ruleNeeds(db, tester, [input.period_date], now), tester.timeZone) : [];
      return [`Step designed: ${entryRef(entry.id)} "${input.text}" for ${input.period_date}`, ...calls].join("\n");
    }

    case "add_wakeup": {
      const dueAt = parseLocalDateTime(input.due_at, tester.timeZone);
      const tooLateAt = input.too_late_at
        ? parseLocalDateTime(input.too_late_at, tester.timeZone)
        : new Date(dueAt.getTime() + 2 * 60 * 60_000);

      // #465 N15 (DEC-6): planned texts use the narrow check — their own health OK, other people's
      // sensitive details blocked. Memory entries and summaries keep the full check (DEC-7).
      if (ctx.checker) {
        const forgetTopics = await getForgetTopics(db, tester.id);
        const rejection = await accountabilitySensitiveCheck(ctx.checker, `${input.purpose}: ${input.why}`, forgetTopics);
        if (rejection) return `Blocked by accountability check: ${rejection}`;
      }

      // #445: a text planned from one of their rules carries the rule, so it's written for that moment and goes off
      // with the rule; the store refuses one for a rule they turned off, or outside the rule's window that day.
      let ruleNeed: RuleNeed | undefined;
      let milestoneRuleId: string | undefined;
      if (input.rule_id) {
        if (!input.need_date) return "Failed: rule_id needs need_date (the day this text is for).";
        const needs = (await ruleNeeds(db, tester, [input.need_date], now)).filter((n) => n.ruleId === input.rule_id || n.ruleTitle === input.rule_id);
        if (needs.length === 0) {
          // F22: check if it's a milestone rule that fires today
          const { milestoneRuleFiresOn } = await import("./rules.js");
          const { activeRules } = await import("../schedule/store.js");
          const allRules = await activeRules(db, tester.id);
          const msRule = allRules.find((r) => r.id === input.rule_id && (r as { windowType?: string }).windowType === "relative_milestone");
          if (msRule) {
            const scope = (msRule as { scope?: string }).scope;
            const offset = (msRule as { offsetDays?: number }).offsetDays;
            if (scope && offset != null && await milestoneRuleFiresOn(db, scope, offset, input.need_date)) {
              milestoneRuleId = msRule.id;
            } else {
              return `Failed: milestone rule "${msRule.title}" doesn't fire on ${input.need_date}.`;
            }
          } else {
            return `Failed: their rules call for no "${input.rule_id}" text on ${input.need_date} (the portrait lists what they call for).`;
          }
        } else {
          ruleNeed = needs.find((n) => !n.windowEmpty && dueAt.getTime() >= n.windowFrom && dueAt.getTime() <= n.windowTo);
          if (!ruleNeed) return `Failed: ${input.due_at} is outside that rule's time on ${input.need_date}: ${needs.map((n) => ruleNeedLine(n, tester.timeZone)).join(" ")}`;
        }
      }
      // Load fresh quiet-hours clock so a step designed in this same run adjusts quiet hours.
      const { withDaySteps } = await import("../tracker/quiet.js");
      const freshClock = await withDaySteps(db, tester, now);
      const result = await addScheduleEntry(db, {
        testerId: tester.id,
        dueAt,
        tooLateAt,
        purpose: input.purpose,
        why: input.why,
        wrongIf: input.wrong_if,
        createdBy: "planner",
        ...(ruleNeed ? { ruleId: ruleNeed.ruleId, needDate: ruleNeed.date } : milestoneRuleId ? { ruleId: milestoneRuleId, needDate: input.need_date } : {}),
        reason: input.reason,
        timeZone: tester.timeZone,
        quietClock: freshClock,
        now,
      });
      if ("ok" in result && !result.ok) return `Failed: ${(result as StoreError).error}`;
      const entry = result as { entry: import("../db/schema.js").ScheduleEntry; warnings: string[] };

      // Link to step and commitment via pointers (code reads the step's detail row)
      const { schedulePointers: spTable } = await import("../db/schema.js");
      if (input.step_id) {
        const sid = await resolveEntryRef(db, tester.id, input.step_id);
        if (sid) {
          await db.insert(spTable).values({ entryId: entry.entry.id, kind: "memory_entry", ref: sid.slice(0, 8) });
          // Read the step's detail to find its commitment and add that pointer too
          const { getAccountabilityDetail } = await import("../memory/store.js");
          const detail = await getAccountabilityDetail(db, sid);
          if (detail?.commitmentId) {
            await db.insert(spTable).values({ entryId: entry.entry.id, kind: "memory_entry", ref: detail.commitmentId.slice(0, 8) });
          }
        }
      } else if (input.commitment_id) {
        // Fallback: commitment_id directly (no step)
        const cid = await resolveEntryRef(db, tester.id, input.commitment_id);
        if (cid) {
          await db.insert(spTable).values({ entryId: entry.entry.id, kind: "memory_entry", ref: cid.slice(0, 8) });
        }
      }

      return `Wake-up added: ${entry.entry.id} at ${input.due_at} — ${input.purpose}`;
    }

    case "write_brief": {
      // #465 N15 (DEC-6): the brief uses the narrow check, same as planned texts.
      if (ctx.checker) {
        const forgetTopics = await getForgetTopics(db, tester.id);
        const rejection = await accountabilitySensitiveCheck(ctx.checker, input.brief, forgetTopics);
        if (rejection) return `Brief blocked by accountability check: ${rejection}`;
      }
      const brief = await writeBrief(db, {
        testerId: tester.id,
        brief: input.brief,
        refs: input.refs ?? {},
        runId: ctx.runId,
        at: now,
      });
      return `Brief written (${input.brief.length} chars)`;
    }

    case "flag_route_at_risk": {
      const commitmentId = await resolveEntryRef(db, tester.id, input.commitment_id);
      if (!commitmentId) return `Commitment not found: ${input.commitment_id}`;
      // #465 N6: use the person's local date, not UTC.
      const today = localDate(now, tester.timeZone);
      await db
        .update(memoryEntryAccountability)
        .set({ riskSince: today, riskReason: input.reason })
        .where(eq(memoryEntryAccountability.entryId, commitmentId));
      return `Route flagged at risk for ${entryRef(commitmentId)}: ${input.reason}`;
    }

    case "clear_route_at_risk": {
      const commitmentId = await resolveEntryRef(db, tester.id, input.commitment_id);
      if (!commitmentId) return `Commitment not found: ${input.commitment_id}`;
      await db
        .update(memoryEntryAccountability)
        .set({ riskSince: null, riskReason: null })
        .where(eq(memoryEntryAccountability.entryId, commitmentId));
      return `Route risk cleared for ${entryRef(commitmentId)}`;
    }

    case "decline_rhythm_need": {
      const rhythmId = await resolveEntryRef(db, tester.id, input.rhythm_id);
      if (!rhythmId) return `Rhythm not found: ${input.rhythm_id}`;
      // #465 N17: upsert — a decline with no step has no existing rhythm_needs row.
      const [existing] = await db.select({ id: rhythmNeeds.id })
        .from(rhythmNeeds)
        .where(and(eq(rhythmNeeds.rhythmId, rhythmId), eq(rhythmNeeds.periodDate, input.period_date)))
        .limit(1);
      if (existing) {
        await db.update(rhythmNeeds).set({ declinedReason: input.reason }).where(eq(rhythmNeeds.id, existing.id));
      } else {
        // Find the rhythm's commitment from its detail
        const [detail] = await db.select({ serves: memoryEntryAccountability.servesCommitments })
          .from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, rhythmId)).limit(1);
        const commitmentId = detail?.serves?.[0];
        await db.insert(rhythmNeeds).values({
          rhythmId, commitmentId: commitmentId ?? rhythmId, testerId: tester.id,
          period: "day", periodDate: input.period_date, stepId: null,
          declinedReason: input.reason,
        }).onConflictDoNothing();
      }
      return `Rhythm need declined for ${input.period_date}: ${input.reason}`;
    }

    case "decline_rule_need": {
      const needs = (await ruleNeeds(db, tester, [input.need_date], now)).filter((n) => n.ruleId === input.rule_id || n.ruleTitle === input.rule_id);
      if (needs.length === 0) return `Nothing to decline: their rules call for no "${input.rule_id}" text on ${input.need_date}.`;
      if (needs[0]!.required) return `"${needs[0]!.ruleTitle}" is required on ${input.need_date}: it's the text they count on. Plan it with add_wakeup inside its window.`;
      await declineNeed(db, needs[0]!.ruleId, tester.id, input.need_date, input.reason);
      return `Declined "${needs[0]!.ruleTitle}" for ${input.need_date}: ${input.reason}`;
    }

    case "decline_silence": {
      const commitmentId = await resolveEntryRef(db, tester.id, input.commitment_id);
      if (!commitmentId) return `Commitment not found: ${input.commitment_id}`;
      await db
        .update(silenceNeeds)
        .set({ declinedReason: input.reason })
        .where(eq(silenceNeeds.commitmentId, commitmentId));
      return `Silence declined for ${entryRef(commitmentId)}: ${input.reason}`;
    }

    case "propose_goal": {
      await db.insert(goalProposals).values({
        testerId: tester.id,
        signal: input.signal,
        refs: input.refs ?? {},
      });
      return `Goal proposed: ${input.signal}`;
    }

    // #465 F10: planner can cancel, move, and replace its own items.
    case "cancel_wakeup": {
      if (!input.entry_id || !/^[0-9a-f-]{36}$/i.test(input.entry_id)) return `Invalid entry ID: ${input.entry_id ?? "(missing)"}`;
      const { scheduleEntries: se } = await import("../db/schema.js");
      const [entry] = await db.select().from(se).where(eq(se.id, input.entry_id)).limit(1);
      if (!entry) return `Entry not found: ${input.entry_id}`;
      if (entry.testerId !== tester.id) return `Entry belongs to a different person`;
      if (entry.createdBy !== "planner") return `Only the planner's own entries can be cancelled (this one was created by ${entry.createdBy})`;
      const result = await cancelEntry(db, input.entry_id, input.reason, "planner", now);
      if (!result.ok) return `Failed: ${result.error}`;
      return `Wake-up cancelled: ${input.entry_id}`;
    }

    case "move_wakeup": {
      if (!input.entry_id || !/^[0-9a-f-]{36}$/i.test(input.entry_id)) return `Invalid entry ID: ${input.entry_id ?? "(missing)"}`;
      const newDue = parseLocalDateTime(input.new_due_at, tester.timeZone);
      // Load fresh quiet-hours clock so a step designed in this same run adjusts quiet hours.
      const { withDaySteps: wds } = await import("../tracker/quiet.js");
      const moveClock = await wds(db, tester, now);
      if (quietNow(newDue, moveClock)) {
        return `Failed: ${input.new_due_at} is in quiet hours`;
      }
      const { scheduleEntries: se } = await import("../db/schema.js");
      const [entry] = await db.select().from(se).where(eq(se.id, input.entry_id)).limit(1);
      if (!entry) return `Entry not found: ${input.entry_id}`;
      if (entry.testerId !== tester.id) return `Entry belongs to a different person`;
      if (entry.createdBy !== "planner") return `Only the planner's own entries can be moved (this one was created by ${entry.createdBy})`;
      const shift = newDue.getTime() - entry.dueAt.getTime();
      const result = await changeEntry(db, {
        entryId: input.entry_id,
        dueAt: newDue,
        tooLateAt: new Date(entry.tooLateAt.getTime() + shift),
        reason: input.reason,
        by: "planner",
        now,
      });
      if (!result.ok) return `Failed: ${result.error}`;
      return `Wake-up moved to ${input.new_due_at}: ${input.entry_id}`;
    }

    case "replace_step": {
      const oldStepId = await resolveEntryRef(db, tester.id, input.old_step_id);
      if (!oldStepId) return `Step not found: ${input.old_step_id}`;
      const [oldStep] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, oldStepId)).limit(1);
      if (!oldStep || oldStep.type !== "step") return `Not a step: ${input.old_step_id}`;
      if (oldStep.status !== "open") return `Step is not open (${oldStep.status}): can't replace`;
      const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, oldStepId)).limit(1);
      if (!detail?.commitmentId || !oldStep.pageId) return `Step has no commitment: can't replace`;
      // DEC-23: no verdict (check through judgmentStepId on judgment entries).
      const [judgment] = await db.select({ id: memoryEntries.id })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.type, "judgment"), eq(memoryEntryAccountability.judgmentStepId, oldStepId)))
        .limit(1);
      if (judgment) return `Step already has a verdict: can't replace`;
      // DEC-23: no log.
      const logs = await db.select({ id: memoryEntries.id }).from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.type, "log"), eq(memoryEntryAccountability.stepId, oldStepId)))
        .limit(1);
      if (logs.length > 0) return `Step has a log: can't replace`;
      // DEC-23: period hasn't ended. Weekly: ends on Sunday (when + 6), not Monday.
      const today = localDate(now, tester.timeZone);
      const { addDays: ad } = await import("../time.js");
      const periodEnd = detail.period === "week" && oldStep.when ? ad(oldStep.when, 6) : oldStep.when;
      if (periodEnd && periodEnd < today) return `Step's period has ended (${periodEnd} < ${today}): can't replace`;
      // Accountability checker on the new text
      if (ctx.checker) {
        const forgetTopics = await getForgetTopics(db, tester.id);
        const rejection = await accountabilitySensitiveCheck(ctx.checker, input.text, forgetTopics);
        if (rejection) return `Blocked by accountability check: ${rejection}`;
      }
      // #465 N20: validate planned_day within the week if provided on a weekly step.
      if (input.planned_day && detail.period === "week" && oldStep.when) {
        const { addDays: ad2 } = await import("../time.js");
        const sunday = ad2(oldStep.when, 6);
        if (input.planned_day < oldStep.when || input.planned_day > sunday) {
          return `Failed: planned_day ${input.planned_day} is outside the week ${oldStep.when} to ${sunday}.`;
        }
      }
      // All checks passed — do everything in one transaction.
      const { schedulePointers: spTable, scheduleEntries: se } = await import("../db/schema.js");
      const { upsertRhythmNeed } = await import("./needs.js");
      const newStep = await db.transaction(async (tx) => {
        // Drop the old step
        await tx.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eq(memoryEntries.id, oldStepId));
        // Create the new step with carryover
        const e = await addEntry(tx, {
          pageId: oldStep.pageId!, testerId: tester.id, type: "step", text: input.text,
          when: oldStep.when ?? undefined,
        }, now);
        await addAccountabilityDetail(tx, e.id, tester.id, {
          commitmentId: detail.commitmentId,
          period: detail.period,
          rhythmVersionId: detail.rhythmVersionId ?? undefined,
          milestoneId: detail.milestoneId ?? undefined,
          todoId: detail.todoId ?? undefined,
          plannedDay: input.planned_day ?? detail.plannedDay ?? undefined,
        });
        // Carry over rhythm need + expected times
        if (detail.rhythmVersionId && oldStep.when) {
          const [oldNeed] = await tx.select().from(rhythmNeeds)
            .where(eq(rhythmNeeds.stepId, oldStepId)).limit(1);
          await upsertRhythmNeed(tx, tester.id, e.id, detail.rhythmVersionId, detail.commitmentId!,
            oldStep.when, detail.period ?? "day", oldNeed?.expectedWorkTimes ?? []);
        }
        // Move schedule pointers from old step to new step
        const prefix = oldStepId.slice(0, 8);
        await tx.update(spTable)
          .set({ ref: e.id.slice(0, 8) })
          .where(and(eq(spTable.kind, "memory_entry"), eq(spTable.ref, prefix)));
        return e;
      });
      return `Step replaced: ${entryRef(oldStepId)} → ${entryRef(newStep.id)} "${input.text}"`;
    }

    case "drop_step": {
      const stepId = await resolveEntryRef(db, tester.id, input.step_id);
      if (!stepId) return `Step not found: ${input.step_id}`;
      const [step] = await db.select().from(memoryEntries).where(eq(memoryEntries.id, stepId)).limit(1);
      if (!step || step.type !== "step") return `Not a step: ${input.step_id}`;
      if (step.status !== "open") return `Step is not open (${step.status}): can't drop`;
      if (!input.reason) return `Reason is required to drop a step`;
      // No verdict
      const [judgment] = await db.select({ id: memoryEntries.id })
        .from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.type, "judgment"), eq(memoryEntryAccountability.judgmentStepId, stepId)))
        .limit(1);
      if (judgment) return `Step already has a verdict: can't drop`;
      // No log
      const logs = await db.select({ id: memoryEntries.id }).from(memoryEntries)
        .innerJoin(memoryEntryAccountability, eq(memoryEntries.id, memoryEntryAccountability.entryId))
        .where(and(eq(memoryEntries.type, "log"), eq(memoryEntryAccountability.stepId, stepId)))
        .limit(1);
      if (logs.length > 0) return `Step has a log: can't drop`;
      // Period not over
      const [detail] = await db.select().from(memoryEntryAccountability).where(eq(memoryEntryAccountability.entryId, stepId)).limit(1);
      const today = localDate(now, tester.timeZone);
      const { addDays: ad } = await import("../time.js");
      const periodEnd = detail?.period === "week" && step.when ? ad(step.when, 6) : step.when;
      if (periodEnd && periodEnd < today) return `Step's period has ended (${periodEnd} < ${today}): can't drop`;
      // Drop the step
      await db.update(memoryEntries).set({ status: "dropped", updatedAt: now }).where(eq(memoryEntries.id, stepId));
      // Cancel the planner's pending texts for this step
      const { schedulePointers: spTable, scheduleEntries: se } = await import("../db/schema.js");
      const { cancelEntry } = await import("../schedule/store.js");
      const prefix = stepId.slice(0, 8);
      const linked = await db.select({ id: se.id }).from(se)
        .innerJoin(spTable, eq(se.id, spTable.entryId))
        .where(and(eq(se.testerId, tester.id), eq(se.status, "pending"), eq(se.createdBy, "planner"), eq(spTable.kind, "memory_entry"), eq(spTable.ref, prefix)));
      for (const e of linked) {
        await cancelEntry(db, e.id, `step dropped: ${input.reason}`, "planner", now);
      }
      return `Step dropped: ${entryRef(stepId)} — ${input.reason}. ${linked.length} pending text(s) cancelled.`;
    }

    // Discovery tools
    case "open_pages": {
      const results: string[] = [];
      for (const ref of input.pages ?? []) {
        const pageId = await resolvePageRef(db, tester.id, ref);
        if (!pageId) { results.push(`Page not found: ${ref}`); continue; }
        const entries = await getEntries(db, pageId);
        results.push(`## ${ref}\n${entries.map((e) => `[${entryRef(e.id)}] ${e.type}: ${e.text} (${e.status})`).join("\n")}`);
      }
      return results.join("\n\n") || "No pages found.";
    }

    case "search_memory": {
      const results = await searchMemory(db, tester, input.query, 10);
      if (results.length === 0) return "No results.";
      return results.map((r) => `[${r.ref}] ${r.where}: ${r.text}`).join("\n");
    }

    case "read_texts": {
      const from = parseLocalDateTime(input.from, tester.timeZone);
      const to = parseLocalDateTime(input.to, tester.timeZone);
      const { messages: msgs } = await import("../db/schema.js");
      const { and: andOp, gte, lte, eq: eqOp } = await import("drizzle-orm");
      const rows = await db
        .select()
        .from(msgs)
        .where(andOp(eqOp(msgs.contactNumber, tester.phone), gte(msgs.createdAt, from), lte(msgs.createdAt, to)))
        .orderBy(msgs.createdAt);
      return rows.map((m) => {
        const who = m.direction === "inbound" ? "Tester" : "ZOH";
        return `[${m.createdAt.toISOString()}] ${who}: ${withSendNote(m, m.content ?? "")}`;
      }).join("\n") || "No texts in this range.";
    }

    default:
      return `Unknown tool: ${name}`;
  }
}
