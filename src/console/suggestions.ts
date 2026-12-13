import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { consoleMessages, PLAN_ADJUST, SUGGESTION_KINDS, suggestions, type PlanChanges, type RequestDelivery, type Suggestion } from "../db/schema.js";
import { cancelEntriesFor } from "../schedule/store.js";
import { readyToRaise } from "../coach/next-steps.js";
import { raiseAlert } from "./alerts.js";
import { addThreadLine, APP_AUTHOR } from "./requests.js";

/**
 * The founders' side of next steps (spec: GitHub issue "Founder console", rule 4, and "Shared":
 * Suggestions). Every approve / change / reject is stored with who and why; nothing is ever deleted.
 */

export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export type Decision =
  | { decision: "approved"; reason?: string }
  | { decision: "changed"; kind: SuggestionKind; proposal: string; reason?: string }
  | { decision: "rejected"; reason?: string };

export class SuggestionError extends Error {}

/** Records a founder's decision on a waiting suggestion, and marks its "waiting" alert seen. */
export async function decideSuggestion(
  db: Db,
  opts: { testerId: string; suggestionId: string; by: string; at: Date } & Decision,
): Promise<Suggestion> {
  const [current] = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.id, opts.suggestionId), eq(suggestions.testerId, opts.testerId)));
  if (!current) throw new SuggestionError("No such suggestion for this tester");
  if (current.decision !== "waiting") throw new SuggestionError(`Already ${current.decision}${current.decidedBy ? ` by ${current.decidedBy}` : ""}`);
  const changed = opts.decision === "changed" ? { decidedKind: opts.kind, decidedProposal: opts.proposal.trim() } : {};
  const [row] = await db
    .update(suggestions)
    .set({
      decision: opts.decision,
      decidedBy: opts.by,
      decisionReason: opts.reason?.trim() || null,
      ...changed,
      decidedAt: opts.at,
      updatedAt: opts.at,
    })
    // Two founders deciding at once: only the first counts.
    .where(and(eq(suggestions.id, current.id), eq(suggestions.decision, "waiting")))
    .returning();
  if (!row) throw new SuggestionError("Someone else just decided it");
  await db
    .update(consoleMessages)
    .set({ seenAt: opts.at, seenBy: opts.by })
    .where(and(eq(consoleMessages.suggestionId, row.id), eq(consoleMessages.kind, "alert"), isNull(consoleMessages.seenAt)));
  return row;
}

/**
 * A founder's own next step, or (#155) a change to the tester's plan (adjust, with its fields). Raised by
 * the founders, it's decided as it's made: approved by whoever confirmed it.
 */
export async function addFounderSuggestion(
  db: Db,
  opts: {
    testerId: string;
    goalSlug: string;
    kind: SuggestionKind | typeof PLAN_ADJUST;
    proposal: string;
    reasoning?: string;
    newGoalSlug?: string;
    planChanges?: PlanChanges;
    /** #214: when ZOH raises it (natural unless the founders said morning or now). */
    delivery?: RequestDelivery;
    by: string;
    at: Date;
  },
): Promise<Suggestion> {
  if (opts.kind === "new_focus" && !opts.newGoalSlug) throw new SuggestionError("A new focus needs the goal to move to");
  if (opts.kind === PLAN_ADJUST && !opts.planChanges) throw new SuggestionError("A plan change needs what changes");
  const [row] = await db
    .insert(suggestions)
    .values({
      testerId: opts.testerId,
      goalSlug: opts.goalSlug,
      kind: opts.kind,
      raisedBy: "founder",
      raisedByName: opts.by,
      proposal: opts.proposal.trim(),
      reasoning: opts.reasoning?.trim() || null,
      newGoalSlug: opts.kind === "new_focus" ? opts.newGoalSlug : null,
      planChanges: opts.kind === PLAN_ADJUST ? opts.planChanges : null,
      delivery: opts.delivery ?? "natural",
      decision: "approved",
      decidedBy: opts.by,
      decidedAt: opts.at,
      createdAt: opts.at,
      updatedAt: opts.at,
    })
    .returning();
  return row!;
}

/** Every suggestion for a tester, newest first (the console's history). */
export async function listSuggestions(db: Db, testerId: string): Promise<Suggestion[]> {
  return db.select().from(suggestions).where(eq(suggestions.testerId, testerId)).orderBy(desc(suggestions.createdAt));
}

/**
 * #155: takes back an approved next step that hasn't played out (the founders changed their mind, or
 * the tester texted stop). Undefined when it was already settled.
 */
export async function withdrawSuggestion(db: Db, opts: { testerId: string; suggestionId: string; by: string; at: Date; reason?: string }): Promise<Suggestion | undefined> {
  const [row] = await db
    .update(suggestions)
    .set({ decision: "withdrawn", decidedBy: opts.by, decisionReason: opts.reason ?? null, decidedAt: opts.at, updatedAt: opts.at })
    .where(
      and(
        eq(suggestions.id, opts.suggestionId),
        eq(suggestions.testerId, opts.testerId),
        inArray(suggestions.decision, ["approved", "changed"]),
        or(isNull(suggestions.outcome), eq(suggestions.outcome, "delivered")),
      ),
    )
    .returning();
  return row;
}

/**
 * #394: cancels an approved next step ZOH hasn't raised yet, with the scheduled text that would have raised it.
 * Undefined when it was already raised or settled, or that text is going out right now. One already raised is
 * taken back in the chat instead, so they're told.
 */
export async function cancelSuggestion(db: Db, opts: { testerId: string; suggestionId: string; by: string; at: Date }): Promise<Suggestion | undefined> {
  const [current] = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.id, opts.suggestionId), eq(suggestions.testerId, opts.testerId), inArray(suggestions.decision, ["approved", "changed"]), isNull(suggestions.outcome)));
  if (!current) return undefined;
  if (!(await cancelEntriesFor(db, { testerId: opts.testerId, ref: `suggestion:${current.id}`, by: opts.by, now: opts.at }))) return undefined;
  const [row] = await db
    .update(suggestions)
    .set({ decision: "withdrawn", decidedBy: opts.by, decidedAt: opts.at, updatedAt: opts.at })
    .where(and(eq(suggestions.id, current.id), inArray(suggestions.decision, ["approved", "changed"]), isNull(suggestions.outcome)))
    .returning();
  if (row) await addThreadLine(db, { testerId: opts.testerId, kind: "coach", author: APP_AUTHOR, body: `${opts.by} cancelled: ${decided(row).proposal.slice(0, 120)}`, at: opts.at });
  return row;
}

/**
 * #434: a next step whose own text just went out is raised: the founders' card and ZOH's sheet both say so, and
 * their yes is accepted. One a reply already raised (or that's settled) is left as it is.
 */
export async function markRaised(db: Db, suggestionId: string, at: Date): Promise<void> {
  await db.update(suggestions).set({ outcome: "delivered", deliveredAt: at, updatedAt: at }).where(and(eq(suggestions.id, suggestionId), isNull(suggestions.outcome)));
}

/** #434: the next steps recorded as raised at exactly `at` (one tick's texts share it). */
export async function raisedAt(db: Db, testerId: string, at: Date): Promise<string[]> {
  const rows = await db.select({ id: suggestions.id }).from(suggestions).where(and(eq(suggestions.testerId, testerId), eq(suggestions.outcome, "delivered"), eq(suggestions.deliveredAt, at)));
  return rows.map((r) => r.id);
}

/**
 * #434: next steps a text ZOH started recorded as raised (record_next_step, at `at`), when that text never went out
 * (skipped, moved, or it failed while being written): not raised after all. `keep`: the ones raised at `at` before
 * that text was written (an earlier text of the same tick), which stand.
 */
export async function unraise(db: Db, testerId: string, at: Date, keep: readonly string[]): Promise<void> {
  const ids = (await raisedAt(db, testerId, at)).filter((id) => !keep.includes(id));
  if (ids.length) await db.update(suggestions).set({ outcome: null, deliveredAt: null, updatedAt: at }).where(inArray(suggestions.id, ids));
}

/** #434: whether a next step is still waiting to be raised (approved, and not raised, settled or withdrawn). */
export async function waitingToRaise(db: Db, suggestionId: string): Promise<boolean> {
  const [row] = await db.select().from(suggestions).where(eq(suggestions.id, suggestionId));
  return !!row && readyToRaise(row);
}

/**
 * #394: an open next step that is the same as one about to be filed: approved and not agreed or declined yet,
 * for the same goal and kind, with the same plan changes (a plan change) or the same wording and new goal.
 */
export async function identicalOpen(
  db: Db,
  testerId: string,
  next: { goalSlug: string; kind: Suggestion["kind"]; proposal: string; newGoalSlug?: string; planChanges?: PlanChanges },
): Promise<Suggestion | undefined> {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const changes = (c: PlanChanges | null | undefined) => JSON.stringify(Object.entries(c ?? {}).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]).sort());
  const open = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), inArray(suggestions.decision, ["approved", "changed"]), or(isNull(suggestions.outcome), eq(suggestions.outcome, "delivered"))))
    .orderBy(asc(suggestions.createdAt));
  return open.find((s) => {
    const d = decided(s);
    if (s.goalSlug !== next.goalSlug || d.kind !== next.kind) return false;
    return next.kind === PLAN_ADJUST ? changes(s.planChanges) === changes(next.planChanges) : same(d.proposal, next.proposal) && (s.newGoalSlug ?? "") === (next.newGoalSlug ?? "");
  });
}

/** #155: the founders hear the tester's answer to a next step they approved or proposed. */
export const ANSWER_TOPIC = "next_step_answer";
export async function alertAnswer(
  db: Db,
  opts: { suggestion: Suggestion; name: string | null; answer: "agreed" | "declined"; note?: string; at: Date },
): Promise<void> {
  const who = opts.name ?? "They";
  const what = decided(opts.suggestion).proposal;
  const body = opts.answer === "declined" ? `${who} said no: ${what}` : opts.note ? `${who} agreed, changed: ${opts.note}` : `${who} agreed: ${what}`;
  await raiseAlert(db, { testerId: opts.suggestion.testerId, topic: ANSWER_TOPIC, key: `answer:${opts.suggestion.id}`, body, suggestionId: opts.suggestion.id, at: opts.at });
}

/** What the founders settled on: the changed kind and wording when they changed it. */
export function decided(s: Suggestion): { kind: Suggestion["kind"]; proposal: string } {
  return { kind: s.decidedKind ?? s.kind, proposal: s.decidedProposal ?? s.proposal };
}

/**
 * The only suggestions the texting coach may act on: approved or changed and not yet delivered,
 * oldest first. Waiting and rejected ones never reach it.
 */
export async function suggestionsForCoach(db: Db, testerId: string): Promise<Suggestion[]> {
  return db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.testerId, testerId), inArray(suggestions.decision, ["approved", "changed"]), isNull(suggestions.outcome)))
    .orderBy(asc(suggestions.decidedAt));
}
