/**
 * Emma: 7-day strength-training persona.
 * Covers: onboarding → rest → gym + mention → miss → recover → rest → weekly + forget.
 */

import { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } from "../emma.js";
import { EMMA_MULTI_DAY } from "../checks.js";
import type { PersonaScript } from "./index.js";

export const emmaScript: PersonaScript = {
  name: "Emma",
  summary: "7d strength training: night, weekly step, forget, miss",
  days: 7,
  persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc: EMMA_ARC },
  callTranscript: EMMA_CALL_TRANSCRIPT,
  callBox: EMMA_BOX,
  dayExpectations: EMMA_MULTI_DAY,
};
