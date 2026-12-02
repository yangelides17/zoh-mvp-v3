import type { Effort } from "../claude/replier.js";
import type { CoachState } from "./state.js";

/**
 * #308: high effort only where ZOH makes a decision; medium everywhere else (onboarding, an open reflection,
 * ordinary chat, other texts it starts). Read from the state, never from the prompt parts: the next-step section loads
 * on nearly every step-day reply, well before a next step is being decided. Checked on every round, so a reply that
 * lands the reflection proposes the next step at high effort.
 */
export function effortFor(s: CoachState): Effort {
  // Agreeing the plan: the whole planning phase, and ZOH on an onboarding call (it ends on a plan).
  if (s.tester.phase === "planning" || s.onboardingCall) return "high";
  // The 6 pm Sunday recap text.
  if (s.nudgeMoment === "lookback") return "high";
  if (s.nudgeMoment || s.tester.phase !== "active" || s.nextRow?.agreedAt) return "medium";
  // The next step being decided: today's step done and its reflection closed, or the Sunday week talk after the recap.
  const done = s.todayRow?.status === "done" || s.todayRow?.status === "done_reduced";
  const reflected = done && !!s.reflection && !s.reflection.open;
  return reflected || s.week?.recapped ? "high" : "medium";
}
