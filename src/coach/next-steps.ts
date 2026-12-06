import type { Suggestion } from "../db/schema.js";

/**
 * Next steps (spec: GitHub issue "Step log and next step"). Pure: the
 * coach's tools, its state block and the nudge scheduler share these rules.
 */

/** A declined next step isn't raised again for this many days (spec edge case). */
export const DECLINE_QUIET_DAYS = 7;
/** Focus streaks that raise a milestone alert (rule 9: focus only). */
export const MILESTONES = [7, 14, 21, 30, 60, 90] as const;

/** How the coach and the tools name a suggestion: the first 8 characters of its id. */
export const suggestionRef = (id: string) => id.slice(0, 8);

export const findSuggestion = (list: Suggestion[], ref: string): Suggestion | undefined => {
  const wanted = ref.trim().toLowerCase();
  return wanted.length >= 8 ? list.find((s) => s.id.startsWith(wanted)) : undefined;
};

/** The kind and proposal the founders approved (they may have changed either). */
export const approvedKind = (s: Suggestion) => s.decidedKind ?? s.kind;
export const approvedProposal = (s: Suggestion) => s.decidedProposal ?? s.proposal;

const isApproved = (s: Suggestion) => s.decision === "approved" || s.decision === "changed";
/** Approved by the founders and not raised with the tester yet. */
export const readyToRaise = (s: Suggestion) => isApproved(s) && s.outcome === null;
/** Raised with the tester, waiting on their yes or no. */
export const awaitingAnswer = (s: Suggestion) => isApproved(s) && s.outcome === "delivered";
/** Not settled yet: waiting on the founders, or approved and not agreed or declined. */
export const stillOpen = (s: Suggestion) => s.decision === "waiting" || (isApproved(s) && (s.outcome === null || s.outcome === "delivered"));

