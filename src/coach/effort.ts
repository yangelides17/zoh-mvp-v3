import type { Effort } from "../claude/replier.js";
import type { CoachState } from "./state.js";

/**
 * #308: high effort only where ZOH makes a decision; medium everywhere else (onboarding, ordinary chat, other texts
 * it starts). Read from the state, never from the prompt parts. Checked on every round.
 * #445: steps are designed by the planning pass in its own call, so a reply never decides one: what's left at high is
 * an onboarding call (their first taste of ZOH, with a founder watching) and the 6 pm Sunday recap text.
 */
export function effortFor(s: CoachState): Effort {
  return s.onboardingCall || s.nudgeMoment === "lookback" ? "high" : "medium";
}
