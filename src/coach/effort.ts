import type { Effort } from "../claude/replier.js";
import type { CoachState } from "./state.js";

/**
 * #308: high effort only where ZOH makes a decision; medium everywhere else (onboarding, an open reflection,
 * ordinary chat, other texts it starts). Read from the state, never from the prompt parts: the next-step section loads
 * on nearly every step-day reply, well before a next step is being decided. Checked on every round, so a reply that
 * lands the reflection proposes the next step at high effort.
 * #312: with the step designer, the next step is decided in its own call at its own effort, so the reply presenting it
 * stays at medium; without one (tests, old code in the side-by-side), as before. PR B: the plan is the designer's too,
 * so planning drops to medium with it. #370: on an onboarding call the designer builds the plan too, but the reply stays
 * high: it's their first reflection and their first taste of ZOH, with a founder watching.
 */
export function effortFor(s: CoachState, designer = false): Effort {
  // Agreeing the plan: ZOH on an onboarding call (it ends on a plan), and the planning phase when ZOH builds the plan.
  if (s.onboardingCall || (s.tester.phase === "planning" && !designer)) return "high";
  // The 6 pm Sunday recap text.
  if (s.nudgeMoment === "lookback") return "high";
  if (designer || s.nudgeMoment || s.tester.phase !== "active" || s.nextRow?.agreedAt) return "medium";
  // The next step being decided: today's step done and its reflection closed, or the Sunday week talk after the recap.
  const done = s.todayRow?.status === "done" || s.todayRow?.status === "done_reduced";
  const reflected = done && !!s.reflection && !s.reflection.open;
  return reflected || s.week?.recapped ? "high" : "medium";
}
