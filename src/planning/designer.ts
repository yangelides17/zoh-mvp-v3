/**
 * #442: Design + wake-ups + brief + risk flags.
 *
 * A multi-round Sonnet agent loop (up to 10 rounds). Sees the full planning portrait
 * (rhythms, milestones, to-dos, adherence, patterns, schedule, mechanical route facts).
 *
 * Uses: design_step, add_wakeup, write_brief, flag_route_at_risk, decline_rhythm_need,
 * decline_silence, propose_goal, plus discovery tools.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ClaudeModel } from "../claude/replier.js";
import type { Db } from "../db/client.js";
import type { Tester } from "../db/schema.js";
import { DESIGNER_TOOLS, executeDesignerTool, type ToolContext } from "./tools.js";
import { buildPlanningPortrait } from "./portrait.js";
import { GOALS } from "../coach/prompt.js";
import { weekdayOf } from "../time.js";
import { localDate } from "../coach/state.js";
import type { Logger } from "../pipeline/inbound.js";

/** Max rounds for the designer call. */
export const DESIGNER_MAX_ROUNDS = 10;

/** The designer's system instructions. */
function designerInstructions(): string {
  return [
    "You are ZOH's planning pass. Your job: design steps, write wake-ups, write the brief, and flag risks.",
    "",
    "## What you do",
    "",
    "1. **Design steps** for each active rhythm (daily: through tomorrow, weekly: coming week).",
    "   Weekly count (\"3 runs a week\") produces several steps, each with its own content.",
    "   Each weekly step MUST have a planned_day — the local date its texts come due on.",
    "   Spread the days across the week (e.g. Mon, Wed, Fri for 3-a-week).",
    "   Steps hold no clock time — the rhythm need's expected_work_times handle that.",
    "   Link each step to its rhythm version so it's judged against the right one.",
    "   Linked to-dos due in the window become steps (the step's todo_id points back).",
    "",
    "2. **Write wake-ups** for the schedule. One entry per step, per milestone date, per to-do date,",
    "   per rule need. For ZOH-delivered items (quiz, flash card), one entry per item — no doubles.",
    "   The portrait lists the texts their rules call for (the morning kickoff, the check-in before a step,",
    "   the follow-up after it, a rest-day text, the Sunday recap), each with its window. Those rules are how",
    "   the person shapes ZOH's texts: they turn one off or move its time, so a text planned from a rule",
    "   carries its rule_id and need_date and sits inside its window. design_step answers with the texts a",
    "   new step calls for. A text around a step carries both its step_id and its rule_id.",
    "",
    "3. **Write the situation brief** (~150 words, forward-looking, every claim citing refs).",
    "",
    "4. **Flag route at risk** when the route can't be met within the rhythm.",
    "   The portrait shows mechanical facts (amount left, days left, pace).",
    "   You decide whether the route is at risk — code never parses rhythms.",
    "   Clear the flag when progress or a change resolves it.",
    "",
    "5. **Decline needs** you judge aren't needed — rhythm needs where no step fits,",
    "   silence needs where no wake-up is appropriate.",
    "",
    "6. **Propose goals** from repeated signals across conversations, if any.",
    "",
    "## Rules",
    "",
    "- Steps fit the rhythm. Don't design steps heavier than what the rhythm says.",
    "- One text per ZOH-delivered item. No batching, no doubles.",
    "- Excused keeps the streak alive. Partly kept counts toward the streak. Missed breaks it.",
    "- >3 excused in 7 days goes to founder review (the portrait shows the counts).",
    "- Route at risk is YOUR decision, not code's. The portrait gives you the numbers.",
    "- Stall signal: 14 days without progress on the current milestone — flag it if unaddressed.",
    "- Nothing that changes what someone agreed to happens without their quoted yes.",
    "- Every active rhythm needs a step or a decline_rhythm_need for today. A run that leaves one uncovered fails. Weekly rhythms: one step for the week covers all seven days.",
    "- **First-week prorating (DEC-4):** when someone agrees mid-week, set fewer steps for the partial first week (at least 1) and say so in the brief. The streak starts from their first full week.",
    "- When in doubt, do less. Plan the texts most likely to get an honest reply, and little else.",
    // #465: four rules from simulated onboardings.
    "- The newest texts win over older notes: when what they said recently contradicts an older memory or note, go with what they said.",
    "- When someone has gone quiet, plan one warm text and don't stack others on the same day. Piling on texts doesn't bring people back; one genuine question does.",
    "- When something changes (a new commitment, a completed step, a new message), recheck any texts already planned for today and tomorrow. Cancel or move ones that no longer fit.",
    "- Never mention a forgotten topic. If the portrait lists forget topics, check every planned text and brief claim against them.",
    "",
    // #445: how a step is designed, from the voice page (docs/coach-voice.md, "Designing steps").
    "## Designing steps",
    "",
    GOALS.stepDesigner,
  ].join("\n");
}

export interface DesignerResult {
  stepsDesigned: number;
  wakeupsAdded: number;
  briefWritten: boolean;
  rounds: number;
  costUsd: number;
}

/** Run the designer call: steps, wake-ups, brief, risk flags. */
export async function runDesigner(
  db: Db,
  tester: Tester,
  model: ClaudeModel,
  checker: ClaudeModel,
  now: Date,
  runId: string,
  log: Logger,
): Promise<DesignerResult> {
  const date = localDate(now, tester.timeZone);
  const portrait = await buildPlanningPortrait(db, tester, now);

  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: designerInstructions(), cache_control: { type: "ephemeral" } },
    { type: "text", text: portrait.text, cache_control: { type: "ephemeral" } },
  ];

  const claudeMessages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: `Today is ${weekdayOf(date)} ${date}. Design steps, write wake-ups, write the brief, and flag any risks for ${tester.name ?? "this person"}.\n\nFollow your procedure: design steps for each rhythm, write wake-ups, write the brief, then flag risks. Use tools to do your work.`,
    },
  ];

  // #465 F31/G8: the quiet-hours clock, so add_wakeup rejects times in quiet hours.
  const quietClock = { timeZone: tester.timeZone, quietHoursStart: tester.quietHoursStart, quietHoursEnd: tester.quietHoursEnd };
  const toolCtx: ToolContext = { db, tester, now, runId, checker, quietClock };

  let totalCost = 0;
  let stepsDesigned = 0;
  let wakeupsAdded = 0;
  let briefWritten = false;
  let rounds = 0;

  for (let round = 1; round <= DESIGNER_MAX_ROUNDS; round++) {
    rounds = round;
    const last = round === DESIGNER_MAX_ROUNDS;

    const response = await model.create({
      system,
      messages: claudeMessages,
      tools: last ? [] : DESIGNER_TOOLS,
    });

    // Cost tracking
    if (response.usage) {
      totalCost += (response.usage.input * 3 + response.usage.output * 15) / 1_000_000;
    }

    // Process tool calls
    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") {
        const result = await executeDesignerTool(toolCtx, block.name, block.input);
        toolResults.push({ type: "tool_result", tool_use_id: block.id, content: result });

        if (block.name === "design_step") stepsDesigned++;
        if (block.name === "add_wakeup") wakeupsAdded++;
        if (block.name === "write_brief") briefWritten = true;
      }
    }

    if (response.stopReason === "end_turn" || toolResults.length === 0) break;

    // Use raw to preserve thinking blocks in the conversation
    claudeMessages.push({ role: "assistant", content: response.raw ?? (response.content as Anthropic.ContentBlockParam[]) });
    claudeMessages.push({ role: "user", content: toolResults });
  }

  return { stepsDesigned, wakeupsAdded, briefWritten, rounds, costUsd: totalCost };
}
