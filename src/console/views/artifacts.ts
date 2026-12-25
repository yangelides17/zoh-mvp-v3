import type { OnboardingCall } from "../../db/schema.js";
import type { ArtifactsData, MediaItem } from "../artifacts-view.js";
import { dayAndTime, esc, proofHtml, unsentLabel, when } from "./shared.js";

/**
 * The Artifacts tab (#324): the Media view as it was on the Memory tab before #302 (#98, #168, #218, #284), on its own
 * tab. A search box filters the grid in the page; without the script every item still shows.
 */

/** #168: a file the founders sent to a tester, labeled on the media card. */
const SENT_BY_ZOH = "Sent by ZOH";

/** #98: what they sent, with links to that moment in the chat and that day's step. It shows what came in, not whether it counted. */
function mediaItem(item: MediaItem, testerId: string, timeZone: string): string {
  const base = `/console/testers/${esc(testerId)}`;
  const links = [
    // #218: the message itself, not its day (a day can hold an unrelated conversation before it).
    `<a href="${base}?tab=texts&amp;msg=${esc(item.message.id)}">see in chat</a>`,
    item.stepDay && `<a href="${base}?tab=progress#day-${esc(item.day)}">that day's step</a>`,
  ].filter(Boolean);
  // #168: a founder's file ZOH sent them, never to be taken for one of theirs.
  const unsent = unsentLabel(item.message.status);
  const sent = item.message.direction === "outbound" ? ` <span class="chip">${esc(unsent ? `From ZOH, ${unsent}` : SENT_BY_ZOH)}</span>` : "";
  return `<div class="card media-item" data-id="${esc(item.message.id)}" data-search="${esc(item.search)}"><div class="muted">${esc(dayAndTime(item.at, timeZone))}${sent}</div>${proofHtml(item.message)}<div class="row muted">${links.join(" · ")}</div></div>`;
}

/**
 * #284: their onboarding call, one item: both recordings (audio and full transcript), the call notes and the approved
 * card (folded, like the rest). The search box finds words in the transcripts. It stays after onboarding.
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
<details><summary>Summary card</summary><pre class="wrap">${esc(call.card ?? "")}</pre></details></div>`;
}

export function artifactsTabHtml(data: ArtifactsData, testerId: string): string {
  // Newest first, the call among the rest by its date (not pinned).
  const call = data.call;
  const items = [
    ...(call ? [{ at: call.confirmedAt ?? call.createdAt, html: callItem(call, testerId, data.timeZone) }] : []),
    ...data.media.map((m) => ({ at: m.at, html: mediaItem(m, testerId, data.timeZone) })),
  ]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .map((i) => i.html);
  return `<section class="artifacts">
<input type="search" class="art-search" placeholder="Search their artifacts" aria-label="Search their artifacts">
${items.length ? `<div class="grid">${items.join("")}</div>` : `<p class="empty">Nothing sent yet.</p>`}</section>`;
}
