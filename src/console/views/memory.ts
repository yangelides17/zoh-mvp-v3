/**
 * #302: Memory Inspector — four sub-tabs replacing the old card grid.
 * Structure (tree + page inspector), Tools, Timeline, Forget.
 */

import type { MemoryChange, MemoryPage, MemoryPageKind, OnboardingCall } from "../../db/schema.js";
import type { InspectorData, EntryWithMeta, ForgetItem, NightRow, PageInspector, ShapeWarning, TimelineData, TreeNode } from "../memory-inspector.js";
import { nightSummary } from "../memory-inspector.js";
import type { MediaItem, MemoryPageView } from "../memory-view.js";
import { dayAndTime, esc, proofHtml, when } from "./shared.js";

const KIND_LABELS: Record<MemoryPageKind, string> = {
  root: "Root", coaching: "Coaching", people: "People", places: "Places",
  area: "Area", project: "Project", goal: "Goal", person: "Person", place: "Place",
};

function shortDay(date: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
}

export const memoryHref = (testerId: string, pageId: string) => `/console/testers/${esc(testerId)}/memory/${esc(pageId)}`;

// ─── Summary strip ──────────────────────────────────────────────────────

function summaryStripHtml(data: InspectorData): string {
  const s = data.summary;
  const passChip = s.lastPassOk === null
    ? `<span class="chip">no pass yet</span>`
    : s.lastPassOk
      ? `<span class="chip" style="background:#e2f3e8;color:#2f6f4f">ok</span>`
      : `<span class="chip warn">failed</span>`;
  const passAt = s.lastPassAt ? ` <span class="muted">${esc(when(s.lastPassAt))}</span>` : "";
  const through = s.memoryThrough ? `Filed through: <strong>${esc(shortDay(s.memoryThrough))}</strong>` : `<span class="muted">Not filed yet</span>`;
  const warnings = s.warningCount > 0 ? `<span class="warn">${s.warningCount} ${s.warningCount === 1 ? "warning" : "warnings"}</span>` : `<span class="muted">0 warnings</span>`;
  return `<div class="insp-strip">
<span>Last 3am pass: ${passChip}${passAt}</span><span class="insp-sep">|</span>
<span>${through}</span><span class="insp-sep">|</span>
<span><strong>${s.pageCount}</strong> pages · <strong>${s.entryCount}</strong> entries</span><span class="insp-sep">|</span>
<span>${warnings}</span></div>`;
}

// ─── Structure: tree ────────────────────────────────────────────────────

function treeNodeHtml(node: TreeNode, testerId: string, depth: number, selectedId?: string): string {
  const indent = depth * 16;
  const sel = node.page.id === selectedId ? " selected" : "";
  const warn = node.warnings.length > 0 ? `<span class="insp-warn-dot" title="${esc(node.warnings.map((w) => w.detail).join("; "))}"></span>` : "";
  const line = `<a class="tree-item${sel}" href="${memoryHref(testerId, node.page.id)}" style="padding-left:${14 + indent}px">
<span class="tree-title">${esc(node.page.title)}</span>
<span class="tree-count">${node.entryCount}</span>${warn}</a>`;
  return line + node.children.map((c) => treeNodeHtml(c, testerId, depth + 1, selectedId)).join("");
}

function treeHtml(tree: TreeNode[], testerId: string, selectedId?: string): string {
  if (!tree.length) return `<p class="empty">No pages yet.</p>`;
  return `<div class="tree-pane">${tree.map((n) => treeNodeHtml(n, testerId, 0, selectedId)).join("")}</div>`;
}

// ─── Structure: page inspector ──────────────────────────────────────────

function entryHtml(e: EntryWithMeta, testerId: string): string {
  const entry = e.entry;
  const meta: string[] = [];
  if (entry.learnedOn) meta.push(`Learned ${shortDay(entry.learnedOn)}`);
  meta.push(`Created ${esc(when(entry.createdAt))}`);
  if (entry.sourceMessageId) {
    meta.push(`<a href="/console/testers/${esc(testerId)}?tab=texts&amp;msg=${esc(entry.sourceMessageId)}">source</a>`);
  } else if (entry.sourceCallId) {
    meta.push(`<a href="/console/testers/${esc(testerId)}?tab=onboarding">from call</a>`);
  }
  if (e.change) {
    meta.push(`<span class="chip" style="font-size:11px">${esc(e.change.kind)}</span> on ${esc(e.change.night)}`);
  }
  const people = e.people.length
    ? ` · People: ${e.people.map((p) => `<a href="${memoryHref(testerId, p.id)}">${esc(p.title)}</a>`).join(", ")}`
    : "";
  return `<div class="insp-entry"><div class="row"><span class="chip">${esc(entry.type)}</span>${entry.status !== "current" && entry.status !== "open" ? `<span class="chip">${esc(entry.status)}</span>` : ""}</div>
<p class="insp-entry-text">${esc(entry.text)}</p>${entry.detail ? `<p class="insp-entry-detail">${esc(entry.detail)}</p>` : ""}
<div class="insp-entry-meta">${meta.join(" · ")}${people}</div></div>`;
}

function inspectorHtml(inspector: PageInspector, testerId: string): string {
  const p = inspector.page;
  const current = inspector.entries.filter((e) => e.entry.status === "current" || e.entry.status === "open");
  const replaced = inspector.entries.filter((e) => e.entry.status === "expired");
  const closed = inspector.entries.filter((e) => e.entry.status === "done" || e.entry.status === "dropped");

  const currentHtml = current.length
    ? `<div class="insp-group"><h3>Current (${current.length})</h3>${current.map((e) => entryHtml(e, testerId)).join("")}</div>`
    : "";
  const replacedHtml = replaced.length
    ? `<details class="insp-group"><summary class="muted">${replaced.length} replaced</summary>${replaced.map((e) => entryHtml(e, testerId)).join("")}</details>`
    : "";
  const closedHtml = closed.length
    ? `<details class="insp-group"><summary class="muted">${closed.length} closed</summary>${closed.map((e) => entryHtml(e, testerId)).join("")}</details>`
    : "";

  const linksHtml = (inspector.linksOut.length || inspector.linksIn.length)
    ? `<div class="insp-links"><h3>Links</h3>${inspector.linksOut.map((l) => `<div class="insp-link"><span class="chip" style="font-size:11px">${esc(l.link.kind)}</span> <span class="muted">→</span> <a href="${memoryHref(testerId, l.page.id)}">${esc(l.page.title)}</a></div>`).join("")}${inspector.linksIn.map((l) => `<div class="insp-link"><a href="${memoryHref(testerId, l.page.id)}">${esc(l.page.title)}</a> <span class="muted">→</span> <span class="chip" style="font-size:11px">${esc(l.link.kind)}</span></div>`).join("")}</div>`
    : "";

  const empty = !current.length && !replaced.length && !closed.length ? `<p class="muted">No entries on this page.</p>` : "";

  return `<div class="insp-detail"><div class="row spread"><span class="chip">${esc(KIND_LABELS[p.kind])}${p.status !== "active" ? ` · ${p.status}` : ""}</span><span class="muted">Updated ${esc(when(p.updatedAt))}</span></div>
<h2 style="margin-top:8px">${esc(p.title)}</h2>${p.about ? `<p class="insp-about">${esc(p.about)}</p>` : ""}
${currentHtml}${replacedHtml}${closedHtml}${empty}${linksHtml}</div>`;
}

function structureViewHtml(data: InspectorData, testerId: string, inspector?: PageInspector): string {
  const right = inspector
    ? inspectorHtml(inspector, testerId)
    : `<div class="insp-detail"><p class="empty">Select a page from the tree.</p></div>`;
  return `<div class="insp-structure">${treeHtml(data.tree, testerId, inspector?.page.id)}${right}</div>`;
}

// ─── Tools ──────────────────────────────────────────────────────────────

function toolsViewHtml(testerId: string): string {
  return `<div class="insp-tools">
<div class="insp-tool-list">
<button class="insp-tool-btn on" data-tool="memory-map">Memory map<div class="muted">What the coach sees each turn</div></button>
<button class="insp-tool-btn" data-tool="search">Search memory<div class="muted">Full-text search with rank</div></button>
<button class="insp-tool-btn" data-tool="read-page">Read page<div class="muted">One page as the coach reads it</div></button>
<button class="insp-tool-btn" data-tool="read-texts">Read texts<div class="muted">Raw messages in a date range</div></button>
</div>
<div class="insp-tool-output">
<div id="tool-memory-map" class="tool-panel"><p class="muted">Loading…</p></div>
<div id="tool-search" class="tool-panel" hidden>
<div class="insp-tool-input"><input type="text" id="search-query" placeholder="Search query…"><button class="small primary" id="search-go">Search</button></div>
<div id="search-result"></div></div>
<div id="tool-read-page" class="tool-panel" hidden>
<div class="insp-tool-input"><select id="page-select"><option value="">Pick a page…</option></select><button class="small primary" id="page-go">Read</button></div>
<div id="page-result"></div></div>
<div id="tool-read-texts" class="tool-panel" hidden>
<div class="insp-tool-input"><input type="date" id="texts-from"><input type="date" id="texts-to"><button class="small primary" id="texts-go">Read</button></div>
<div id="texts-result"></div></div>
</div></div>`;
}

// ─── Timeline ───────────────────────────────────────────────────────────

function changeHtml(c: MemoryChange): string {
  return `<div class="insp-change"><span class="chip" style="font-size:11px">${esc(c.kind)}</span> <span>${esc(c.summary)}</span></div>`;
}

function nightRowHtml(row: NightRow, testerId: string): string {
  const summary = nightSummary(row.changes);
  const dailyHtml = row.daily
    ? `<div class="insp-daily"><strong>Daily summary:</strong> ${esc(row.daily.summary)}</div>`
    : "";
  const changes = row.changes.map(changeHtml).join("");
  return `<details class="insp-night"><summary><span class="insp-night-date">${esc(shortDay(row.night))}</span> <span class="muted">${esc(summary)}</span></summary>
<div class="insp-night-detail">${dailyHtml}${changes || `<p class="muted">No changes recorded.</p>`}</div></details>`;
}

function timelineViewHtml(timeline: TimelineData, testerId: string, media: MediaItem[], call: OnboardingCall | undefined, timeZone: string): string {
  if (!timeline.nights.length && !media.length && !call) return `<p class="empty">No timeline data yet.</p>`;
  const nights = timeline.nights.map((n) => nightRowHtml(n, testerId)).join("");
  const more = timeline.hasMore ? `<div style="text-align:center;padding:12px"><button class="small" disabled>Load more nights (coming soon)</button></div>` : "";
  // Media items on their own section
  const mediaCount = media.length + (call ? 1 : 0);
  const mediaSection = mediaCount > 0
    ? `<details class="insp-group" style="margin-top:16px"><summary class="muted">Media (${mediaCount})</summary><div class="grid" style="margin-top:8px">${call ? callItemHtml(call, testerId, timeZone) : ""}${media.map((m) => mediaItemHtml(m, testerId, timeZone)).join("")}</div></details>`
    : "";
  return `<div>${nights}${more}${mediaSection}</div>`;
}

function mediaItemHtml(item: MediaItem, testerId: string, timeZone: string): string {
  const base = `/console/testers/${esc(testerId)}`;
  const sent = item.message.direction === "outbound" ? ` <span class="chip">Sent by ZOH</span>` : "";
  return `<div class="card media-item" data-id="${esc(item.message.id)}" data-search="${esc(item.search)}"><div class="muted">${esc(dayAndTime(item.at, timeZone))}${sent}</div>${proofHtml(item.message)}
<div class="row muted"><a href="${base}?tab=texts&amp;msg=${esc(item.message.id)}">see in chat</a>${item.stepDay ? ` · <a href="${base}?tab=progress#day-${esc(item.day)}">that day's step</a>` : ""}</div></div>`;
}

function callItemHtml(call: OnboardingCall, testerId: string, timeZone: string): string {
  const base = `/console/testers/${esc(testerId)}/onboarding/recording`;
  const rec = (which: 1 | 2, key: string | null, transcript: string | null) =>
    key || transcript
      ? `<details><summary>Recording ${which}</summary>${key ? `<audio controls preload="none" src="${base}/${which}"></audio>` : ""}${transcript ? `<pre class="wrap">${esc(transcript)}</pre>` : ""}</details>`
      : "";
  const filed = call.filedAt ? `Filed into memory ${esc(when(call.filedAt))}` : "Filed into memory tonight";
  return `<div class="card media-item call-item"><div class="muted">${esc(dayAndTime(call.confirmedAt ?? call.createdAt, timeZone))} <span class="chip">Onboarding call</span> · ${filed}</div>
${rec(1, call.recordingKey, call.transcript)}${rec(2, call.rec2Key, call.rec2Transcript)}
${call.card ? `<details><summary>Summary card</summary><pre class="wrap">${esc(call.card)}</pre></details>` : ""}</div>`;
}

// ─── Forget ─────────────────────────────────────────────────────────────

function forgetViewHtml(topics: ForgetItem[], testerId: string): string {
  if (!topics.length) return `<p class="empty">No forgotten topics.</p>`;
  const items = topics.map((t) =>
    `<div class="insp-forget"><span class="insp-forget-topic">${esc(t.topic)}</span>
<span class="muted">Forgotten ${esc(when(t.at))}</span>
<button class="small" data-check-topic="${esc(t.topic)}">Check</button></div>`
  ).join("");
  return `<div>${items}<div id="forget-result"></div>
<p class="muted" style="margin-top:16px">${topics.length} forgotten ${topics.length === 1 ? "topic" : "topics"}. Use Check to verify removal from memory.</p></div>`;
}

// ─── Warnings panel ─────────────────────────────────────────────────────

function warningsHtml(warnings: ShapeWarning[], testerId: string): string {
  if (!warnings.length) return "";
  return `<details class="insp-group" style="margin-bottom:12px"><summary class="warn">${warnings.length} shape ${warnings.length === 1 ? "warning" : "warnings"}</summary>
<div style="margin-top:6px">${warnings.map((w) => `<div class="insp-warning"><a href="${memoryHref(testerId, w.pageId)}">${esc(w.pageTitle)}</a>: <span class="chip warn" style="font-size:11px">${esc(w.kind.replace("_", " "))}</span> ${esc(w.detail)}</div>`).join("")}</div></details>`;
}

// ─── CSS ────────────────────────────────────────────────────────────────

const INSPECTOR_CSS = `
.insp-strip { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; padding: 10px 16px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; margin-bottom: 10px; font-size: 14px; }
.insp-sep { color: var(--line); }
.insp-tabs { display: flex; gap: 4px; margin-bottom: 12px; }
.insp-tab { padding: 6px 16px; border-radius: 999px; font-size: 14px; font-weight: 500; color: var(--muted); background: none; border: 1px solid transparent; cursor: pointer; }
.insp-tab:hover { color: var(--fg); } .insp-tab.on { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.insp-structure { display: grid; grid-template-columns: 280px 1fr; gap: 12px; min-height: 400px; }
@media (max-width: 700px) { .insp-structure { grid-template-columns: 1fr; } }
.tree-pane { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 8px 0; overflow-y: auto; max-height: 70vh; }
.tree-item { display: flex; align-items: center; gap: 6px; padding: 6px 14px; color: inherit; font-size: 14px; border-left: 3px solid transparent; }
.tree-item:hover { background: var(--soft); text-decoration: none; } .tree-item.selected { background: var(--soft); border-left-color: var(--accent); font-weight: 600; }
.tree-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-count { font-size: 12px; color: var(--muted); flex: none; }
.insp-warn-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); flex: none; }
.insp-detail { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; overflow-y: auto; max-height: 70vh; }
.insp-detail h2 { font-size: 20px; margin: 0; }
.insp-about { color: var(--muted); margin: 4px 0 14px; }
.insp-group { margin-bottom: 14px; }
.insp-group h3 { font-size: 14px; color: var(--muted); margin: 0 0 6px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
.insp-group > summary { cursor: pointer; }
.insp-entry { padding: 6px 0; border-bottom: 1px solid var(--line); }
.insp-entry:last-child { border-bottom: none; }
.insp-entry-text { margin: 2px 0; }
.insp-entry-detail { margin: 2px 0; color: var(--muted); font-size: 14px; font-style: italic; }
.insp-entry-meta { font-size: 12px; color: var(--muted); margin-top: 4px; }
.insp-links { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--line); }
.insp-links h3 { margin: 0 0 6px; }
.insp-link { padding: 2px 0; font-size: 14px; }
.insp-tools { display: grid; grid-template-columns: 220px 1fr; gap: 12px; min-height: 350px; }
@media (max-width: 700px) { .insp-tools { grid-template-columns: 1fr; } }
.insp-tool-list { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 8px 0; }
.insp-tool-btn { display: block; width: 100%; text-align: left; padding: 10px 16px; border: none; border-left: 3px solid transparent; background: none; cursor: pointer; font-size: 14px; }
.insp-tool-btn:hover { background: var(--soft); } .insp-tool-btn.on { background: var(--soft); border-left-color: var(--accent); font-weight: 600; }
.insp-tool-btn .muted { font-size: 12px; font-weight: 400; }
.insp-tool-output { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; }
.insp-tool-input { display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
.insp-tool-input input, .insp-tool-input select { flex: 1; min-width: 120px; }
.tool-panel pre { background: var(--soft); border-radius: 10px; padding: 12px; max-height: 50vh; overflow: auto; font-size: 12px; }
.tool-panel .tool-size { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.insp-night { background: var(--card); border: 1px solid var(--line); border-radius: 12px; margin: 6px 0; }
.insp-night > summary { display: flex; gap: 10px; align-items: center; padding: 10px 16px; cursor: pointer; font-size: 14px; list-style: none; }
.insp-night > summary::-webkit-details-marker { display: none; }
.insp-night-date { font-weight: 600; font-family: var(--serif); min-width: 90px; }
.insp-night-detail { padding: 0 16px 10px; border-top: 1px solid var(--line); }
.insp-daily { background: var(--soft); border-radius: 10px; padding: 8px 12px; margin: 8px 0; font-size: 14px; }
.insp-change { padding: 4px 0; font-size: 14px; }
.insp-forget { display: flex; align-items: center; gap: 12px; padding: 10px 16px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; margin: 6px 0; }
.insp-forget-topic { flex: 1; font-weight: 500; }
.insp-warning { padding: 3px 0; font-size: 14px; }
`;

// ─── Script ─────────────────────────────────────────────────────────────

function toolsScript(testerId: string, pages: MemoryPage[], defaultFrom: string, defaultTo: string): string {
  return `<script>(function(){
var base="/console/testers/${esc(testerId)}/memory/tools/";
var btns=document.querySelectorAll(".insp-tool-btn");
var panels=document.querySelectorAll(".tool-panel");
btns.forEach(function(b){b.addEventListener("click",function(){
  btns.forEach(function(x){x.classList.remove("on")});
  b.classList.add("on");
  panels.forEach(function(p){p.hidden=true});
  document.getElementById("tool-"+b.dataset.tool).hidden=false;
})});
function run(url,el){
  el.innerHTML='<p class="muted">Loading…</p>';
  fetch(url,{method:"POST",headers:{"content-type":"application/json"}}).then(function(r){return r.json()}).then(function(d){
    el.innerHTML='<div class="tool-size">'+d.size+" bytes</div><pre>"+esc(d.text)+"</pre>";
  }).catch(function(e){el.innerHTML='<p class="warn">Error: '+esc(e.message)+"</p>"});
}
function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}
// Auto-load memory map
run(base+"memory-map",document.getElementById("tool-memory-map"));
document.getElementById("search-go").addEventListener("click",function(){
  var q=document.getElementById("search-query").value;
  if(!q)return;
  run(base+"search?q="+encodeURIComponent(q),document.getElementById("search-result"));
});
document.getElementById("search-query").addEventListener("keydown",function(e){if(e.key==="Enter")document.getElementById("search-go").click()});
// Page select
var sel=document.getElementById("page-select");
${JSON.stringify(pages.map((p) => ({ id: p.id, title: p.title })))}.forEach(function(p){
  var o=document.createElement("option");o.value=p.id;o.textContent=p.title;sel.appendChild(o);
});
document.getElementById("page-go").addEventListener("click",function(){
  var id=sel.value;if(!id)return;
  run(base+"read-page?pageId="+encodeURIComponent(id),document.getElementById("page-result"));
});
// Read texts
var df=document.getElementById("texts-from"),dt=document.getElementById("texts-to");
df.value=${JSON.stringify(defaultFrom)};dt.value=${JSON.stringify(defaultTo)};
document.getElementById("texts-go").addEventListener("click",function(){
  run(base+"read-texts?from="+df.value+"&to="+dt.value,document.getElementById("texts-result"));
});
// Forget checks
document.querySelectorAll("[data-check-topic]").forEach(function(b){b.addEventListener("click",function(){
  var topic=b.dataset.checkTopic;
  var el=document.getElementById("forget-result");
  run(base+"forget-check?topic="+encodeURIComponent(topic),el);
})});
})();</script>`;
}

function subTabScript(): string {
  return `<script>(function(){
var btns=document.querySelectorAll(".insp-tab");
var views=document.querySelectorAll(".insp-view");
btns.forEach(function(b){b.addEventListener("click",function(){
  btns.forEach(function(x){x.classList.remove("on")});
  b.classList.add("on");
  views.forEach(function(v){v.hidden=true});
  document.getElementById("insp-"+b.dataset.view).hidden=false;
  try{var u=new URL(location);u.searchParams.set("view",b.dataset.view);history.replaceState(null,"",u)}catch(e){}
})});
})();</script>`;
}

// ─── Main exports ───────────────────────────────────────────────────────

export function memoryTabHtml(
  data: InspectorData,
  testerId: string,
  timeline: TimelineData,
  inspector?: PageInspector,
  activeView: string = "structure",
): string {
  const three = new Date(Date.now() - 72 * 3600_000);
  const defaultFrom = `${three.getFullYear()}-${String(three.getMonth() + 1).padStart(2, "0")}-${String(three.getDate()).padStart(2, "0")}`;
  const now = new Date();
  const defaultTo = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  const tabs = [
    ["structure", "Structure"],
    ["tools", "Tools"],
    ["timeline", "Timeline"],
    ["forget", "Forget"],
  ];
  const tabsHtml = tabs.map(([id, label]) => `<button class="insp-tab${id === activeView ? " on" : ""}" data-view="${id}">${label}</button>`).join("");

  const structureContent = structureViewHtml(data, testerId, inspector);
  const toolsContent = toolsViewHtml(testerId);
  const timelineContent = timelineViewHtml(timeline, testerId, data.media, data.call, data.timeZone);
  const forgetContent = forgetViewHtml(data.forgetTopics, testerId);
  const warn = warningsHtml(data.warnings, testerId);

  return `<style>${INSPECTOR_CSS}</style>
${summaryStripHtml(data)}
<div class="insp-tabs">${tabsHtml}</div>
${warn}
<div id="insp-structure" class="insp-view"${activeView !== "structure" ? " hidden" : ""}>${structureContent}</div>
<div id="insp-tools" class="insp-view"${activeView !== "tools" ? " hidden" : ""}>${toolsContent}</div>
<div id="insp-timeline" class="insp-view"${activeView !== "timeline" ? " hidden" : ""}>${timelineContent}</div>
<div id="insp-forget" class="insp-view"${activeView !== "forget" ? " hidden" : ""}>${forgetContent}</div>
${toolsScript(testerId, data.allPages, defaultFrom, defaultTo)}${subTabScript()}`;
}

/** One memory page — kept for direct page links. */
export function memoryPageHtml(v: MemoryPageView, testerId: string): string {
  const p = v.page;
  const currentEntries = v.entries.filter((e) => e.status === "current" || e.status === "open");
  const entryHtml = currentEntries.length
    ? `<h3>Entries</h3><ul class="facts">${currentEntries.map((e) => `<li><span class="chip">${esc(e.type)}</span> ${esc(e.text)}${e.learnedOn ? ` <span class="muted">${esc(shortDay(e.learnedOn))}</span>` : ""}</li>`).join("")}</ul>`
    : "";
  const children = v.children.length ? `<h3>Child pages</h3><div class="row">${v.children.map((q) => `<span class="chip"><a href="${memoryHref(testerId, q.id)}">${esc(q.title)}</a></span>`).join("")}</div>` : "";
  const empty = !entryHtml && !children ? `<p class="muted">Nothing saved on this page yet.</p>` : "";
  return `<p><a href="/console/testers/${esc(testerId)}?tab=memory">← Memory inspector</a></p>
<article class="card mem-page k-${p.kind}"><div class="row spread"><span class="chip">${esc(KIND_LABELS[p.kind])}${p.status !== "active" ? ` · ${p.status}` : ""}</span><span class="muted">Updated ${esc(when(p.updatedAt))}</span></div>
<h1 style="margin-top:10px">${esc(p.title)}</h1>${p.about ? `<p class="lede">${esc(p.about)}</p>` : ""}${entryHtml}${empty}${children}</article>`;
}
