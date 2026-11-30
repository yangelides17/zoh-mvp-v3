import type { MemoryV2Page, MemoryV2PageKind, OnboardingCall } from "../../db/schema.js";
import type { MediaItem, MemoryCard, MemoryPageView, MemoryTabData } from "../memory-view.js";
import { dayAndTime, esc, proofHtml, when } from "./shared.js";

/**
 * The Memory tab (#63), Sentience-style: a search box, filter chips, a grid of tinted cards and a
 * page per card whose links click through. Filtering and search run in the page; without the
 * script every card still shows.
 */

/** #168: a file the founders sent to a tester, labeled on the media card. */
const SENT_BY_ZOH = "Sent by ZOH";

const KIND_LABELS: Record<MemoryV2PageKind, string> = {
  root: "Root",
  coaching: "Coaching",
  people: "People",
  places: "Places",
  area: "Area",
  project: "Project",
  goal: "Goal",
  person: "Person",
  place: "Place",
};

/** Chips: a label and the kinds it shows. */
const CHIPS: [id: string, label: string, kinds: MemoryV2PageKind[]][] = [
  ["all", "All", []],
  ["about", "About them", ["root", "coaching"]],
  ["goal", "Goals", ["goal", "area", "project"]],
  ["person", "People", ["people", "person"]],
  ["place", "Places", ["places", "place"]],
];

const group = (kind: MemoryV2PageKind) => CHIPS.find(([, , kinds]) => kinds.includes(kind))?.[0] ?? "all";

export const memoryHref = (testerId: string, pageId: string) => `/console/testers/${esc(testerId)}/memory/${esc(pageId)}`;

function shortDay(date: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
}

function card(c: MemoryCard, testerId: string): string {
  const p = c.page;
  const date = `Updated ${when(p.updatedAt)}`;
  return `<a class="mem k-${p.kind}" href="${memoryHref(testerId, p.id)}" data-group="${group(p.kind)}" data-search="${esc(c.search)}">
<div class="row spread"><span class="muted">${esc(date)}</span><span class="chip">${esc(KIND_LABELS[p.kind])}${p.status === "past" ? " · past" : ""}</span></div>
<h3>${esc(p.title)}</h3><p class="fade">${c.entryCount} entries · ${esc(c.preview) || `<span class="muted">Nothing saved yet.</span>`}</p></a>`;
}

/** Timeline placeholder: v2 dailies are in a separate table, not page cards. */
function timeline(): string {
  return `<p class="empty">Daily summaries are available in the memory pages.</p>`;
}

/** #98: what they sent, with links to that moment in the chat and that day's step. It shows what came in, not whether it counted. */
function mediaItem(item: MediaItem, testerId: string, timeZone: string): string {
  const base = `/console/testers/${esc(testerId)}`;
  const links = [
    // #218: the message itself, not its day (a day can hold an unrelated conversation before it).
    `<a href="${base}?tab=texts&amp;msg=${esc(item.message.id)}">see in chat</a>`,
    item.stepDay && `<a href="${base}?tab=progress#day-${esc(item.day)}">that day's step</a>`,
  ].filter(Boolean);
  // #168: a founder's file ZOH sent them, never to be taken for one of theirs.
  const sent = item.message.direction === "outbound" ? ` <span class="chip">${esc(SENT_BY_ZOH)}</span>` : "";
  return `<div class="card media-item" data-id="${esc(item.message.id)}" data-search="${esc(item.search)}"><div class="muted">${esc(dayAndTime(item.at, timeZone))}${sent}</div>${proofHtml(item.message)}<div class="row muted">${links.join(" · ")}</div></div>`;
}

/**
 * #284: their onboarding call, one item: both recordings (audio and full transcript), the call notes and the approved
 * card. The search box finds words in the transcripts. It stays after onboarding.
 */
function callItem(call: OnboardingCall, testerId: string, timeZone: string): string {
  const base = `/console/testers/${esc(testerId)}/onboarding/recording`;
  const rec = (which: 1 | 2, key: string | null, transcript: string | null) =>
    key || transcript
      ? `<details><summary>Recording ${which}</summary>${key ? `<audio controls preload="none" src="${base}/${which}"></audio>` : ""}${transcript ? `<pre class="wrap">${esc(transcript)}</pre>` : ""}</details>`
      : "";
  const search = [call.transcript, call.rec2Transcript, call.notes, call.card].filter(Boolean).join(" ").toLowerCase();
  const filed = call.filedAt ? `Filed into memory ${esc(when(call.filedAt))}` : "Filed into memory tonight";
  return `<div class="card media-item call-item" data-search="${esc(search)}"><div class="muted">${esc(dayAndTime(call.confirmedAt ?? call.createdAt, timeZone))} <span class="chip">Onboarding call</span> · ${filed}</div>
${rec(1, call.recordingKey, call.transcript)}${rec(2, call.rec2Key, call.rec2Transcript)}
${call.notes ? `<details><summary>Call notes</summary><pre class="wrap">${esc(call.notes)}</pre></details>` : ""}
<details open><summary>Summary card</summary><pre class="wrap">${esc(call.card ?? "")}</pre></details></div>`;
}

export function memoryTabHtml(data: MemoryTabData, testerId: string): string {
  if (!data.cards.length && !data.media.length && !data.call) return `<p class="empty">Nothing in memory yet.</p>`;
  const mediaCount = data.media.length + (data.call ? 1 : 0);
  const items = [...(data.call ? [callItem(data.call, testerId, data.timeZone)] : []), ...data.media.map((m) => mediaItem(m, testerId, data.timeZone))];
  const counts = (kinds: MemoryV2PageKind[]) => data.cards.filter((c) => !kinds.length || kinds.includes(c.page.kind)).length;
  const chips = [
    ...CHIPS.map(([id, label, kinds], i) => `<button type="button" class="chip-btn${i === 0 ? " on" : ""}" data-chip="${id}">${esc(label)} <span class="muted">${counts(kinds)}</span></button>`),
    `<button type="button" class="chip-btn" data-chip="media">Media <span class="muted">${mediaCount}</span></button>`,
    `<button type="button" class="chip-btn" data-chip="timeline">Timeline</button>`,
  ].join("");
  return `<section id="memory" class="memory">
<input type="search" class="mem-search" placeholder="Search their memory" aria-label="Search their memory">
<div class="row chips">${chips}</div>
<div class="grid mem-grid">${data.cards.map((c) => card(c, testerId)).join("")}</div>
<p class="empty mem-none" hidden>Nothing matches.</p>
<div class="mem-timeline" hidden>${timeline()}</div></section>
<section class="mem-media"><h3>Media</h3>${items.length ? `<div class="grid">${items.join("")}</div>` : `<p class="empty">Nothing sent yet.</p>`}</section>`;
}

function pageLink(p: MemoryV2Page, testerId: string): string {
  return `<a href="${memoryHref(testerId, p.id)}">${esc(p.title)}</a>`;
}

/** One v2 memory page, cleanly laid out, with entries and child pages. */
export function memoryPageHtml(v: MemoryPageView, testerId: string): string {
  const p = v.page;
  const currentEntries = v.entries.filter((e) => e.status === "current" || e.status === "open");
  const entryHtml = currentEntries.length
    ? `<h3>Entries</h3><ul class="facts">${currentEntries.map((e) => `<li><span class="chip">${esc(e.type)}</span> ${esc(e.text)}${e.learnedOn ? ` <span class="muted">${esc(shortDay(e.learnedOn))}</span>` : ""}</li>`).join("")}</ul>`
    : "";
  const children = v.children.length ? `<h3>Child pages</h3><div class="row">${v.children.map((q) => `<span class="chip">${pageLink(q, testerId)}</span>`).join("")}</div>` : "";
  const empty = !entryHtml && !children ? `<p class="muted">Nothing saved on this page yet.</p>` : "";
  return `<p><a href="/console/testers/${esc(testerId)}?tab=memory">← All memory</a></p>
<article class="card mem-page k-${p.kind}"><div class="row spread"><span class="chip">${esc(KIND_LABELS[p.kind])}${p.status === "past" ? " · past" : ""}</span><span class="muted">Updated ${esc(when(p.updatedAt))}</span></div>
<h1 style="margin-top:10px">${esc(p.title)}</h1>${p.about ? `<p class="lede">${esc(p.about)}</p>` : ""}${entryHtml}${empty}${children}</article>`;
}
