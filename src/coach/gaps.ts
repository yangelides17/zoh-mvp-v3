/**
 * #344: context that degrades instead of failing. Every background read the coach's context is built from goes
 * through `read`. Normally a broken read throws, as it always did (so a first try is retried, and a test fails
 * loudly). On the last try of a reply or of a text ZOH starts, the caller allows gaps: a broken read is left out,
 * ZOH is told which piece is missing, and the founders get an alert. Only the recent texts are never optional.
 */
export interface Gaps {
  /** The pieces that couldn't be loaded, by the name ZOH and the founders are given, with the error. */
  missing: Map<string, string>;
  /** One of them is a piece the saves work from (their goal, plan, step record or proof): saves are held. */
  savesHeld: boolean;
}

export const newGaps = (): Gaps => ({ missing: new Map(), savesHeld: false });

/** Runs one read. With gaps allowed, a failure is noted under `name` and `fallback` stands in for it. */
export async function read<T>(gaps: Gaps | undefined, name: string, load: () => Promise<T>, fallback: T, holdsSaves = false): Promise<T> {
  if (!gaps) return load();
  try {
    return await load();
  } catch (err) {
    gaps.missing.set(name, err instanceof Error ? err.message : String(err));
    if (holdsSaves) gaps.savesHeld = true;
    return fallback;
  }
}

/** Adds what one part of the context missed to the reply's whole account. */
export function noteGaps(all: Gaps | undefined, part: Gaps | undefined): void {
  if (!all || !part) return;
  for (const [name, error] of part.missing) all.missing.set(name, error);
  all.savesHeld ||= part.savesHeld;
}

export const GAPS_LABEL = "COULDN'T BE LOADED RIGHT NOW";
/** The one line ZOH reads, at the top of the block the pieces belong to: a fact, so what it does with it is its call. */
export const gapsLine = (names: Iterable<string>): string =>
  `${GAPS_LABEL} (a fault on our side, nothing they did): ${[...names].join("; ")}. These are unknown, not empty: anything below that looks blank for them may just not have loaded.`;

/** What a save is told while saves are held, in place of running: ZOH passes it on in its own words. */
export const SAVES_HELD = "Couldn't save that right now: part of what this works from couldn't be loaded (a fault on our side). Nothing was saved.";
