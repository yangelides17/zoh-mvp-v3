import { raiseAlert } from "../console/alerts.js";
import type { Db } from "../db/client.js";
import type { Tester } from "../db/schema.js";
import type { Logger } from "../pipeline/inbound.js";
import { isPastMemoryRunAt, isTesterActiveForPlanner } from "../schedule/planner-guard.js";
import { isStepDay } from "../tracker/plan.js";
import type { StepDesigner } from "./designer.js";
import { hasDesignFor } from "./designs.js";
import { buildStateBlock } from "./prompt.js";
import { loadCoachState } from "./state.js";
import { runTool } from "./tools.js";

/**
 * #312: a kickoff with no step set for its day gets one designed overnight, after the day is filed and before the
 * planner, so the morning text presents a real design without a wait. Once per day: a failed try leaves the plan's
 * usual step (the designer logged it and told the console). Day 1 is the plan's own step, agreed on the call.
 */
export async function designOvernight(deps: { db: Db; designer: StepDesigner; log: Logger }, tester: Tester, now: Date): Promise<void> {
  const { db, designer, log } = deps;
  if (tester.phase !== "active" || !isPastMemoryRunAt(now, tester.timeZone)) return;
  // Gone quiet: the planner's own test, so a design isn't paid for a kickoff that waits on them.
  if (!(await isTesterActiveForPlanner(db, tester, now))) return;
  const state = await loadCoachState(db, tester, { now, isFirstText: false });
  const plan = state.plan;
  if (!plan?.startDate || plan.startDate >= state.today) return;
  if (!isStepDay(plan, state.today, state.todayRow) || state.todayRow?.step || state.todayRow?.status) return;
  if (await hasDesignFor(db, tester.id, state.today)) return;
  const out = await designer.design({ tester, purpose: "overnight", targetDate: state.today, turns: [], sheet: buildStateBlock(state), now });
  if (!out.ok) return;
  const saved = await runTool(db, state, "set_today_step", { step: out.result.step, kind: out.result.kind ?? "same", day: "today", reason: out.result.why }, now);
  if (saved.ok) return;
  // #393: the design was made but the kickoff won't carry it, which nothing else shows (its record reads ok).
  log.warn({ tester: tester.id, error: saved.error }, "Overnight step design not saved");
  await raiseAlert(db, {
    testerId: tester.id,
    topic: "step_design",
    key: `step_design:${tester.id}:${state.today}:not_saved`,
    body: `Step designer: overnight design for ${state.today} not saved, so the kickoff uses the plan's usual step (${saved.error})`,
    at: now,
  });
}
