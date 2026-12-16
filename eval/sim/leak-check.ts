/**
 * Leak check: scan every ZOH-bound Claude prompt for content the coach should
 * never see — persona scripts, journal entries, harness-only words, or dates
 * outside the sim period.
 *
 * Rules:
 * - Scan the entire request (system, tools, messages, tool results, status sheets).
 * - Exclude text the person actually sent and the call transcript — those are legitimate.
 * - Match whole words only ("persona" but not "personal").
 * - Match full sentences from arc descriptions and journal entries.
 * - Never stop a paid run mid-flight. Record every hit and mark the run failed at the end.
 * - For the free fake run, the caller can choose to fail immediately.
 * - List unexpected dates for review without failing on them.
 */

export interface LeakCheckConfig {
  /** Full text of arc descriptions, one per day. */
  arcSentences: string[];
  /** Full text of journal entries (log_truth details). */
  journalSentences: string[];
  /** Text the person actually sent (legitimate, excluded from checks). */
  personSentTexts: string[];
  /** The onboarding call transcript (legitimate, excluded). */
  callTranscript: string;
  /** Sim period start date, e.g. "2026-12-15". */
  simStart: string;
  /** Sim period end date, e.g. "2026-12-22". */
  simEnd: string;
}

export interface LeakHit {
  callId: string;
  purpose: string;
  kind: "arc_leak" | "journal_leak" | "harness_word" | "unexpected_date";
  detail: string;
}

/**
 * Words that shouldn't appear in a ZOH prompt if they came from the harness.
 * But "fake" appears in docs/coach-voice.md ("fake urgency") which IS loaded into ZOH's prompt,
 * and "persona" doesn't appear in src/ or docs/. Only flag words not already in the codebase's
 * prompts. "fake" is allowed because it's in docs/coach-voice.md.
 */
const HARNESS_WORDS = ["persona"];

/** Build a regex that matches a word as a whole word (word boundary). */
function wholeWordRegex(word: string): RegExp {
  return new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
}

/** Extract all dates (YYYY-MM-DD) from text. */
function extractDates(text: string): string[] {
  return [...text.matchAll(/\b(20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/g)].map((m) => m[1]!);
}

/** Check if a date is within the sim period (inclusive) or is a known historical date. */
function isExpectedDate(date: string, simStart: string, simEnd: string): boolean {
  // Dates within the sim period are fine.
  if (date >= simStart && date <= simEnd) return true;
  // Dates before the sim start are historical context (seed data, old conversations).
  if (date < simStart) return true;
  return false;
}

/**
 * Remove all occurrences of legitimate text (person-sent messages, call transcript)
 * from the haystack so they don't trigger false positives.
 */
function stripLegitimate(text: string, config: LeakCheckConfig): string {
  let stripped = text;
  for (const sent of config.personSentTexts) {
    if (sent.length > 5) stripped = stripped.replaceAll(sent, "");
  }
  if (config.callTranscript.length > 10) {
    // Strip in chunks (the transcript may appear as multiple blocks)
    for (const line of config.callTranscript.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length > 20) stripped = stripped.replaceAll(trimmed, "");
    }
  }
  return stripped;
}

export function createLeakChecker(config: LeakCheckConfig): {
  /** Check one API request. Returns hits found (empty = clean). */
  check(callId: string, purpose: string, reqBody: unknown): LeakHit[];
  /** Add a text the person sent (so it's excluded from future checks). */
  addPersonText(text: string): void;
  /** Add a journal entry sentence. */
  addJournalSentence(sentence: string): void;
} {
  const arcSentences = [...config.arcSentences];
  const journalSentences = [...config.journalSentences];
  const personTexts = [...config.personSentTexts];

  function check(callId: string, purpose: string, reqBody: unknown): LeakHit[] {
    // Only check ZOH-bound calls, not persona calls.
    if (purpose === "simulated_person") return [];

    const raw = JSON.stringify(reqBody);
    const stripped = stripLegitimate(raw, { ...config, personSentTexts: personTexts, journalSentences });
    const hits: LeakHit[] = [];

    // 1. Arc sentence leaks — full sentences only.
    for (const sentence of arcSentences) {
      const trimmed = sentence.trim();
      if (trimmed.length < 20) continue; // too short to be meaningful
      if (stripped.includes(trimmed)) {
        hits.push({ callId, purpose, kind: "arc_leak", detail: `Arc text leaked: "${trimmed.slice(0, 80)}..."` });
      }
    }

    // 2. Journal sentence leaks — full sentences only.
    for (const sentence of journalSentences) {
      const trimmed = sentence.trim();
      if (trimmed.length < 15) continue;
      if (stripped.includes(trimmed)) {
        hits.push({ callId, purpose, kind: "journal_leak", detail: `Journal text leaked: "${trimmed.slice(0, 80)}..."` });
      }
    }

    // 3. Harness-only words (whole word match, in stripped text to avoid person's own use).
    for (const word of HARNESS_WORDS) {
      if (wholeWordRegex(word).test(stripped)) {
        hits.push({ callId, purpose, kind: "harness_word", detail: `Harness word "${word}" found in ZOH prompt` });
      }
    }

    // 4. Unexpected dates — list for review, don't fail.
    const dates = extractDates(raw);
    for (const date of dates) {
      if (!isExpectedDate(date, config.simStart, config.simEnd)) {
        hits.push({ callId, purpose, kind: "unexpected_date", detail: `Date ${date} is outside sim period ${config.simStart}..${config.simEnd}` });
      }
    }

    return hits;
  }

  return {
    check,
    addPersonText(text: string) { personTexts.push(text); },
    addJournalSentence(sentence: string) { journalSentences.push(sentence); },
  };
}
