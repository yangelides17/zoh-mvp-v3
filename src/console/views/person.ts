import type { PersonNote } from "../../db/schema.js";
import { esc, when } from "./shared.js";

/**
 * #311: the person card and Current priorities, on the Progress tab under the Coaching card. The card can be edited:
 * the edit is read from ZOH's next reply on, and the nightly writer keeps it unless newer texts contradict it.
 */
export function personNotesHtml(notes: { card?: PersonNote; priorities?: PersonNote }, testerId: string): string {
  const { card, priorities } = notes;
  const edited = card?.editedAt ? ` · edited by ${esc(card.editedBy ?? "a founder")} ${esc(when(card.editedAt))}` : "";
  const cardPart = `<h3>Person card</h3><p class="muted">${card ? `As of ${esc(card.asOf)}${edited}` : "Written the first night after onboarding."} Your edit is read from ZOH's next reply on, and kept every night (Sundays' rebuild too) unless newer texts contradict it. Save it empty to stop pinning it.</p>
<form method="post" action="/console/testers/${esc(testerId)}/person/card"><textarea name="text" rows="14" style="width:100%">${esc(card?.pinned ?? card?.text ?? "")}</textarea><button class="primary small">Save the card</button></form>`;
  const prioritiesPart = `<h3>Current priorities</h3>${
    priorities?.text.trim()
      ? `<p class="muted">As of ${esc(priorities.asOf)}; rewritten every night.</p><pre style="white-space:pre-wrap">${esc(priorities.text)}</pre>`
      : `<p class="muted">Written the first night after onboarding.</p>`
  }`;
  return `<details id="person" class="card"><summary><h2 style="display:inline">Person card and priorities</h2></summary>${cardPart}${prioritiesPart}</details>`;
}
