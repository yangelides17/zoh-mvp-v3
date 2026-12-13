/** #432: the Settings page (the blocked list) and a tester page's Delete section. */
import type { BlockedNumber, Tester } from "../../db/schema.js";
import { maskNumber } from "../../pipeline/inbound.js";
import type { DeleteCounts } from "../../testers/delete.js";
import { layout } from "./layout.js";
import { esc } from "./shared.js";

const day = (at: Date) => at.toISOString().slice(0, 10);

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

/** The Delete section: what will go, the block choice, and the last 4 digits to confirm. */
export function deletePanelHtml(tester: Tester, counts: DeleteCounts, testerId: string): string {
  const going = `${plural(counts.textsIn, "text")} in, ${counts.textsOut} out, ${plural(counts.files, "file")}, ${counts.scheduled ? `${counts.scheduled} scheduled` : "nothing scheduled"}`;
  return `<details id="delete"><summary><strong>Delete tester</strong></summary>
<div class="card-body">
  <p>Removes everything stored for ${esc(maskNumber(tester.phone))}: ${esc(going)}, plus their memory, plan and call. <strong class="warn">This can't be undone.</strong> They get no text.</p>
  <form method="post" action="/console/testers/${esc(testerId)}/delete" class="row mt">
    <label><input type="checkbox" name="block" value="1" checked> Also block this number</label>
    <input name="last4" inputmode="numeric" maxlength="4" placeholder="Last 4 digits of the number" autocomplete="off" required>
    <button class="small warn">Delete tester</button>
  </form>
</div></details>`;
}
