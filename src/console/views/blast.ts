/** #435: the "Text everyone" page: write one text for every active tester (or the people named), check who gets it, send. */
import type { Blast } from "../../db/schema.js";
import { MAY_HAVE_GONE } from "../alerts.js";
import { MAX_BLAST_FILES, type Audience, type BlastLine } from "../blast.js";
import { founderTime } from "../requests.js";
import { layout } from "./layout.js";
import { esc } from "./shared.js";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const notSent = (error?: string) => (error ? `<div class="card warn"><strong>Not sent:</strong> ${esc(error)}</div>` : "");

/** A sent blast: its words, who it went to, and (only when something failed) a quiet line saying who didn't get it. */
function lineHtml(l: BlastLine): string {
  const files = l.blast.files.length ? ` · 📎 ${esc(l.blast.files.map((f) => f.name).join(", "))}` : "";
  const waiting = l.waiting ? ` · ${l.waiting} still to go` : "";
  const failed = l.failures.length ? `<div class="event app blast-failed">Didn't reach ${esc(l.failures.join("; "))}</div>` : "";
  const unknown = l.unknown.length ? `<div class="event app">${esc(MAY_HAVE_GONE)} ${esc(l.unknown.join("; "))}</div>` : "";
  return `<div class="msg me"><div class="bubble">${esc(l.blast.body)}</div><div class="meta">${esc(l.blast.author)} · ${esc(founderTime(l.blast.sentAt ?? l.blast.createdAt))} · to ${plural(l.to, "person").replace("persons", "people")}${waiting}${files}</div></div>${failed}${unknown}`;
}

/** The page: the box to write a blast in, and the blasts already sent. */
export function blastView(lines: BlastLine[], name: string, draft: { error?: string; text?: string; named?: string } = {}): string {
  const body = `<h1>Text everyone</h1>${notSent(draft.error)}
<form class="card" method="post" action="/console/blast" enctype="multipart/form-data">
<p><textarea name="text" rows="5" maxlength="2000" required placeholder="The text, exactly as they'll read it" style="width:100%">${esc(draft.text ?? "")}</textarea></p>
<p><label>Files <span class="muted">(up to ${MAX_BLAST_FILES}: photos, videos, PDFs, documents; each after the first arrives as its own text)</span><br><input type="file" name="file" multiple></label></p>
<p><label>Only these people <span class="muted">(names or numbers, separated by commas; empty: every active tester)</span><br><input name="named" value="${esc(draft.named ?? "")}" style="width:100%" autocomplete="off"></label></p>
<button class="primary">Check who gets it</button> <span class="muted">Nothing is sent yet.</span>
</form>
<h2>Sent</h2>${lines.length ? lines.map(lineHtml).join("") : `<p class="empty">No blasts yet.</p>`}`;
  return layout("Text everyone · ZOH", body, { name });
}

/** The check before a blast goes: its words and files, who gets it, who's left out and why. */
export function blastPreview(blast: Blast, who: Audience, name: string, error?: string): string {
  const files = blast.files.map((f) => `<li>📎 <strong>${esc(f.name)}</strong>${f.account ? ` <span class="muted">${esc(f.account.slice(0, 200))}</span>` : ` <span class="muted">(ZOH couldn't read this one, so it can't answer questions about it)</span>`}</li>`).join("");
  const out = who.out.length ? `<h3>Left out (${who.out.length})</h3><ul>${who.out.map((o) => `<li>${esc(o.who)} <span class="muted">· ${esc(o.why)}</span></li>`).join("")}</ul>` : "";
  const base = `/console/blast/${esc(blast.id)}`;
  const body = `<h1>Text everyone</h1>${notSent(error)}
<div class="card"><div class="card-body">${esc(blast.body)}</div>${files ? `<ul>${files}</ul>` : ""}
<h3>Goes to ${plural(who.to.length, "person").replace("persons", "people")}</h3>
${who.to.length ? `<p>${who.to.map((t) => esc(t.name ?? "Unnamed")).join(", ")}</p>` : `<p class="muted">Nobody.</p>`}
${out}
<p class="muted">Each person gets these exact words as a text from ZOH${blast.files.length > 1 ? `, then ${plural(blast.files.length - 1, "more text")} with the other files` : ""}. Anyone in their quiet hours gets it when their morning starts. It can't be taken back once sent.</p>
<div class="row">${who.to.length ? `<form class="inline" method="post" action="${base}/send"><button class="primary">Send to ${plural(who.to.length, "person").replace("persons", "people")}</button></form>` : ""}
<form class="inline" method="post" action="${base}/cancel"><button class="small">Cancel</button></form></div></div>`;
  return layout("Text everyone · ZOH", body, { name });
}
