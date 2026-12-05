/**
 * #345: Text command parsing for checkpoints.
 *
 * Commands follow the same pattern as reset, jump, env: no slash, the whole
 * message matches exactly, names are one word (letters, digits, dashes).
 *
 * - save <name>: snapshot my staging account
 * - load <name>: load a checkpoint (only if name exists or is "home")
 * - clock real: return clock to real time
 * - checkpoint: status
 * - checkpoints: list (names only, latest 10)
 */

// No import needed: we parse the raw text, not normalizeCommand (which strips dashes from names).

export type CheckpointCommand =
  | { kind: "save"; name: string }
  | { kind: "load"; name: string }
  | { kind: "clock_real" }
  | { kind: "checkpoint" }
  | { kind: "checkpoints" };

/** Valid checkpoint name: one word of letters, digits and dashes. */
const NAME_RE = /^[a-zA-Z0-9-]+$/;

/**
 * Parses a text message into a checkpoint command, or undefined if it's not one.
 *
 * "load" only returns a command when `nameExists` says the name is a known
 * checkpoint or "home". Otherwise the text goes to ZOH as normal, so
 * "load the dishwasher" reaches the coach.
 */
export function parseCheckpointCommand(
  text: string | null | undefined,
  nameExists: (name: string) => boolean,
): CheckpointCommand | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (lower === "clock real") return { kind: "clock_real" };
  if (lower === "checkpoint") return { kind: "checkpoint" };
  if (lower === "checkpoints") return { kind: "checkpoints" };

  // "save <name>" — only if exactly two words and the second matches NAME_RE
  const saveMatch = /^save\s+(\S+)$/i.exec(trimmed);
  if (saveMatch) {
    const name = saveMatch[1]!.toLowerCase();
    if (NAME_RE.test(name)) return { kind: "save", name };
    return undefined; // "save me some time" → not a command (multi-word)
  }

  // "load <name>" — only if exactly two words, name matches NAME_RE, and name exists
  const loadMatch = /^load\s+(\S+)$/i.exec(trimmed);
  if (loadMatch) {
    const name = loadMatch[1]!.toLowerCase();
    if (!NAME_RE.test(name)) return undefined; // "load the dishwasher" caught by \S+ matching "the"
    if (name === "home" || nameExists(name)) return { kind: "load", name };
    return undefined; // "load foo" where foo doesn't exist → goes to coach
  }

  return undefined;
}

/**
 * Quick check: could this text be a checkpoint command? Used to avoid a database
 * lookup on every text. Returns true for anything starting with save/load/clock/checkpoint.
 */
export function mightBeCheckpointCommand(text: string | null | undefined): boolean {
  if (!text) return false;
  const lower = text.trim().toLowerCase();
  return (
    lower === "clock real" ||
    lower === "checkpoint" ||
    lower === "checkpoints" ||
    /^save\s+\S+$/i.test(text.trim()) ||
    /^load\s+\S+$/i.test(text.trim())
  );
}
