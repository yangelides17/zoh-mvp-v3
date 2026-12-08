/**
 * #345: Console HTML for the checkpoints section.
 * Rendered on the schedule tab, folded under "Behind the schedule" (#379); the panel itself for dev-number testers on staging.
 */

import type { Checkpoint, Tester } from "../../db/schema.js";
import { esc } from "./shared.js";

/** The checkpoints panel: save form, list, import box. Staging only, dev numbers only. */
export function checkpointsPanelHtml(ckpts: Checkpoint[], tester: Tester, testerId: string): string {
  const list = ckpts.length === 0
    ? `<p class="muted">No checkpoints saved yet.</p>`
    : `<table class="simple-table"><thead><tr><th>Name</th><th>Note</th><th>Taken</th><th></th></tr></thead><tbody>${
        ckpts.map((c) => `<tr>
          <td><strong>${esc(c.name)}</strong></td>
          <td class="muted">${esc(c.note ?? "")}</td>
          <td class="muted">${c.takenAt.toLocaleDateString("en-US", { month: "short", day: "numeric" })}</td>
          <td class="row">
            <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/load"><input type="hidden" name="name" value="${esc(c.name)}"><button class="small">Load</button></form>
            <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/delete" data-name="${esc(c.name)}" onsubmit="return confirm('Delete ' + this.dataset.name + '?')"><input type="hidden" name="name" value="${esc(c.name)}"><button class="small warn">Delete</button></form>
          </td></tr>`).join("")
      }</tbody></table>`;

  return `<details><summary><strong>Checkpoints</strong> <span class="muted">· ${ckpts.length} saved</span></summary>
<div class="card-body">
  ${list}
  <details class="mt"><summary class="muted">Save a checkpoint</summary>
    <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/save" class="row mt">
      <input name="name" placeholder="Name (letters, digits, dashes)" pattern="[a-zA-Z0-9-]+" required>
      <input name="note" placeholder="Note (optional)">
      <button class="small">Save</button>
    </form>
  </details>
  <details class="mt"><summary class="muted">Import from production</summary>
    <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/import" class="mt">
      <input name="name" placeholder="Checkpoint name" pattern="[a-zA-Z0-9-]+" required>
      <input name="url" placeholder="Pre-signed URL from production export" required style="width:100%">
      <button class="small mt">Import</button>
    </form>
  </details>
</div></details>`;
}

/** The checkpoint_ok toggle on a tester's page (any environment). */
export function checkpointAllowHtml(tester: Tester, testerId: string): string {
  const enabled = !!tester.checkpointOk;
  return `<details><summary><strong>Checkpoint copies</strong> <span class="muted">· ${enabled ? "allowed" : "not allowed"}</span></summary>
<div class="card-body">
  <p class="muted">${enabled ? `Allowed: ${esc(tester.checkpointOk!)}` : "Not allowed. Enable to export this tester's data to staging."}</p>
  <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/allow" class="row mt">
    <input type="hidden" name="enable" value="${enabled ? "0" : "1"}">
    ${enabled ? "" : `<input name="note" placeholder="Consent note (e.g. 'agreed on onboarding call, Dec 2026')" required>`}
    <button class="small${enabled ? " warn" : ""}">${enabled ? "Disallow" : "Allow checkpoint copies"}</button>
  </form>
</div></details>`;
}

/** The export button, shown only when checkpoint_ok is set. */
export function checkpointExportHtml(tester: Tester, testerId: string): string {
  if (!tester.checkpointOk) return "";
  return `<details><summary><strong>Export to staging</strong></summary>
<div class="card-body">
  <p class="muted">Exports ${esc(tester.name ?? "this tester")}'s full account as a checkpoint bundle. The link is valid for 1 hour.</p>
  <form method="post" action="/console/testers/${esc(testerId)}/checkpoint/export" id="export-form"
    data-confirm="Export this account to staging?">
    <button class="small">Export checkpoint</button>
  </form>
  <div id="export-result" class="mt" style="display:none">
    <p>Pre-signed URL (copy and paste into staging's import):</p>
    <textarea id="export-url" rows="3" style="width:100%" readonly></textarea>
    <button class="small mt" onclick="document.getElementById('export-url').select();document.execCommand('copy')">Copy URL</button>
  </div>
  <script>
    document.getElementById('export-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!confirm(e.target.dataset.confirm)) return;
      const btn = e.target.querySelector('button');
      btn.disabled = true;
      btn.textContent = 'Exporting…';
      try {
        const res = await fetch(e.target.action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        const data = await res.json();
        if (data.ok) {
          document.getElementById('export-url').value = data.url;
          document.getElementById('export-result').style.display = '';
          btn.textContent = 'Exported ✓';
        } else {
          btn.textContent = 'Failed: ' + (data.error || 'unknown');
        }
      } catch (err) {
        btn.textContent = 'Failed: ' + err.message;
      }
    });
  </script>
</div></details>`;
}

function maskPhone(phone: string): string {
  return phone.length > 4 ? "•••" + phone.slice(-4) : phone;
}
