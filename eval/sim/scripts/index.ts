/**
 * Persona script registry. Each script bundles a persona's profile, call
 * transcript, call box, day arc, and per-day database expectations.
 *
 * `multi-day.ts --persona <name>` looks up the script here.
 */

import type { DayExpectations } from "../checks.js";
import type { PersonaProfile } from "../persona.js";
import type { CallBox } from "../../../src/db/schema.js";

export interface PersonaScript {
  /** Display name, matches the CLI --persona flag (case-insensitive). */
  name: string;
  /** One-line summary of what the script covers. */
  summary: string;
  /** Number of simulated days. */
  days: number;
  persona: PersonaProfile;
  callTranscript: string;
  callBox: CallBox & { goalSlug: string };
  dayExpectations: DayExpectations[];
  /** Sim start date (default: 2026-11-02, a Monday). Different days-of-week test DEC-4. */
  startDate?: string;
  /** Area code for the fake phone number (default: 718, Brooklyn). */
  areaCode?: string;
}

// ---- Registry ----

import { emmaScript } from "./emma-script.js";
import { mikaScript } from "./mika-script.js";
import { julesScript } from "./jules-script.js";
import { raviScript } from "./ravi-script.js";
import { noorScript } from "./noor-script.js";
import { drewScript } from "./drew-script.js";

export const ALL_SCRIPTS: PersonaScript[] = [
  emmaScript,
  mikaScript,
  julesScript,
  raviScript,
  noorScript,
  drewScript,
];

export function findScript(name: string): PersonaScript | undefined {
  return ALL_SCRIPTS.find((s) => s.name.toLowerCase() === name.toLowerCase());
}
