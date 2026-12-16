/** #432: the Settings page (the blocked list) and a tester page's Delete section. */
import type { BlockedNumber, Tester } from "../../db/schema.js";
import { maskNumber } from "../../pipeline/inbound.js";
import type { DeleteCounts } from "../../testers/delete.js";
import { layout } from "./layout.js";
import { esc } from "./shared.js";

const day = (at: Date) => at.toISOString().slice(0, 10); // utc-ok: display-only day helper

/** Settings: the numbers a founder blocked, each with who, when and Unblock. */
export function settingsView(blocked: BlockedNumber[], name: string): string {
  const rows = blocked.map((b) => `<div class="card row spread"><div><strong>${esc(maskNumber(b.phone))}</strong>
<div class="muted">blocked by ${esc(b.blockedBy)} · ${esc(day(b.blockedAt))}</div></div>
<form class="inline" method="post" action="/console/settings/blocked/${esc(b.id)}/unblock"><button class="small">Unblock</button></form></div>`);
  const body = `<h2>Settings</h2><h3>Blocked numbers</h3>
<p class="muted">A text from a blocked number is dropped: nothing is stored or answered. Unblocked, its next text starts as a brand-new number.</p>
${rows.length ? rows.join("\n") : `<p class="muted">No blocked numbers.</p>`}`;
  return layout("Settings · ZOH", body, { name });
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The confirm step before a delete: who it is, what goes, that it's for good, the block choice, and the last 4
 * digits to type. Loud on purpose: it should be hard to delete someone without meaning to.
 */
export function deleteConfirmView(tester: Tester, counts: DeleteCounts, name: string, error?: string): string {
  const who = `${tester.name ?? "Unnamed"} (${maskNumber(tester.phone)})`;
  const body = `${error ? `<div class="card warn"><strong>Not deleted:</strong> ${esc(error)}</div>` : ""}
<div class="card delete-warning">
<h2>⚠ Permanently delete ${esc(who)}?</h2>
<p><strong>This cannot be undone. There is no backup and no way to bring them back.</strong></p>
<p>Everything ZOH has stored for this number is removed for good:</p>
<ul>
<li><strong>${plural(counts.textsIn, "text")} from them and ${counts.textsOut} from ZOH</strong>: the whole conversation</li>
<li><strong>${plural(counts.files, "file")}</strong>: photos, voice notes, attachments, call recordings</li>
<li>Their memory, goal, plan, progress and onboarding call</li>
<li>${counts.scheduled ? `<strong>${plural(counts.scheduled, "scheduled text")}</strong>, which will never be sent` : "Their schedule (nothing is scheduled right now)"}</li>
</ul>
<p>They are a tester since ${esc(day(tester.consentAt))}. They get no text about this. If this is a real tester and not spam, stop and check with each other first.</p>
<form method="post" action="/console/testers/${esc(tester.id)}/delete">
<p><label><input type="checkbox" name="block" value="1" checked> <strong>Also block this number</strong> <span class="muted">(for spam: its texts are dropped from now on. Untick for a real tester who asked to be deleted; unblock later in Settings.)</span></label></p>
<p><label>To confirm, type the last 4 digits of their number:<br><input name="last4" inputmode="numeric" maxlength="4" autocomplete="off" required></label></p>
<div class="row"><button class="danger">Delete ${esc(tester.name ?? "this tester")} permanently</button><a href="/console">Cancel, keep them</a></div>
</form></div>`;
  return layout("Delete tester · ZOH", body, { name });
}
