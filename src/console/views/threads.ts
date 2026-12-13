import { createHash } from "node:crypto";
import type { ConsoleMessage, Goal, Message, StepDesign, Tester } from "../../db/schema.js";
import { stillOpen } from "../../coach/next-steps.js";
import { messageTime } from "../../memory/helpers.js";
import type { ConsoleTab, SideSection, ThreadItem } from "../data.js";
import { draftRef } from "../drafts.js";
import { APP_AUTHOR, awaitingAnswer, LISTEN_DAYS } from "../requests.js";
import { alertCard, clock, dayLabel, esc, founderDay, proofHtml, suggestionCard, when } from "./shared.js";

/**
 * The console chat and the texts thread (#63), iMessage-style: newest at the bottom, a divider per
 * day, older chunks loaded on scroll-up and new items appended live. Every item carries its id so
 * the page can drop one it already shows.
 */

export interface ThreadContext {
  testerId: string;
  titles: Map<string, Goal>;
  now: Date;
}

/**
 * #168: where something the founders sent stands: queued → going out now → sent → delivered (Sendblue's report on the
 * text that carried it) → answered (#169, a question), or didn't send / cancelled.
 */
export function deliveryLabel(m: ConsoleMessage, delivery?: string | null): string {
  const status = m.requestStatus ?? "pending";
  if (status === "pending") return "queued";
  if (status === "sending") return "going out now";
  if (status === "cancelled") return "cancelled";
  if (m.answerStatus === "answered") return "answered";
  const d = (delivery ?? "").toUpperCase();
  if (["ERROR", "DECLINED", "SEND_FAILED"].includes(d)) return "didn't send";
  return d === "DELIVERED" || d === "READ" ? "delivered" : "sent";
}
const DRAFT_STATUS_LABELS: Record<string, string> = { draft: "draft: nothing happens until you confirm", confirmed: "done", cancelled: "cancelled", failed: "not done" };

/** Day dividers in front of the first item and wherever the day changes; the page drops repeats at chunk edges. */
function withDividers<T>(list: T[], at: (item: T) => Date, render: (item: T) => string, now: Date): string {
  let day = "";
  return list
    .map((item) => {
      const d = founderDay(at(item));
      const divider = d === day ? "" : `<div class="divider" data-day="${d}">${esc(dayLabel(d, now))}</div>`;
      day = d;
      return divider + render(item);
    })
    .join("");
}

function lineHtml(m: ConsoleMessage, ctx: ThreadContext, delivery?: string | null): string {
  const id = `data-id="${esc(m.id)}"`;
  const time = esc(clock(m.createdAt));
  switch (m.kind) {
    case "founder": {
      // #168: a file they attached, openable from here.
      const file = m.mediaKey
        ? `<a class="file-chip" href="/console/testers/${esc(ctx.testerId)}/files/${esc(m.id)}" target="_blank" rel="noopener">📎 <span>${esc(m.mediaName ?? "file")}</span></a>`
        : "";
      return `<div class="msg me" ${id}><div class="bubble">${file}${file && m.body ? "<br>" : ""}${esc(m.body)}</div><div class="meta">${esc(m.author)} · ${time}</div></div>`;
    }
    case "coach":
      if (m.author === APP_AUTHOR) return `<div class="event app" ${id}>${esc(m.body)} · ${time}</div>`;
      return `<div class="msg them" ${id}><div class="bubble">${esc(m.body)}</div><div class="meta">ZOH · ${time}</div></div>`;
    case "note":
      return `<div class="event" ${id}><div class="head"><span class="chip">note for the coach</span><span class="muted">from ${esc(m.author)} · ${time}</span></div><div>${esc(m.body)}</div></div>`;
    case "request": {
      const status = m.requestStatus ?? "pending";
      const cancel =
        status === "pending"
          ? `<form class="inline" method="post" action="/console/testers/${esc(ctx.testerId)}/requests/${esc(m.id)}/cancel"><button class="small">Cancel</button></form>`
          : "";
      const how = m.exact ? "word for word" : m.delivery === "own_text" ? "its own text" : m.delivery === "morning" ? "with the morning text" : "for the coach to bring up";
      const label = deliveryLabel(m, delivery);
      const file = m.mediaName && `with "${m.mediaName}"`;
      const chips = [m.question && (m.alertOnAnswer ? "question · alert on answer" : "question"), how, file, m.sendNow && "even in quiet hours", label].filter(Boolean);
      // #169: what came of the question.
      const answer =
        m.answerStatus === "answered" ? `<div><b>Answer:</b> ${esc(m.answer ?? "")}</div>` : m.answerStatus === "dodged" ? `<div class="muted">They talked past it; ZOH won't ask again.</div>` : "";
      const timing = [m.dueAt && `${m.delivery === "own_text" ? "at" : "not before"} ${when(m.dueAt)}`, m.expiresAt && `dropped if not out by ${when(m.expiresAt)}`].filter(Boolean);
      return `<div class="event" ${id}><div class="head">${chips.map((c) => `<span class="chip${c === "queued" || c === "didn't send" ? " warn" : ""}">${esc(c)}</span>`).join("")}<span class="muted">from ${esc(m.author)} · ${time}</span></div>
<div>${esc(m.body)}</div>${timing.length ? `<div class="muted">${timing.map(esc).join(" · ")}</div>` : ""}${m.doneAt && status !== "pending" ? `<div class="muted">${esc(status)} ${esc(when(m.doneAt))}</div>` : ""}${answer}${cancel}</div>`;
    }
    case "draft": {
      // #155: what the console chat would do, until a founder confirms it.
      const status = m.draftStatus ?? "draft";
      const base = `/console/testers/${esc(ctx.testerId)}/drafts/${esc(m.id)}`;
      // #169: a question's answer alert, switched before Do it.
      const input = (m.draftInput ?? {}) as { question?: boolean; alert_on_answer?: boolean };
      const alertOn = input.alert_on_answer !== false;
      const answerAlert =
        m.draftAction === "plan_request" && input.question
          ? `<form class="inline" method="post" action="${base}/answer-alert"><input type="hidden" name="on" value="${alertOn ? "false" : "true"}"><button class="small" title="Switch the alert for their answer">${alertOn ? "Alert me when they answer: on" : "Alert me when they answer: off"}</button></form>`
          : "";
      // #168: the words on a text or request card can be edited right here; anything else, tell ZOH.
      const words = editableWords(m);
      const change =
        words === undefined
          ? `<label class="small link" for="chat-text" title="Tell ZOH what to change">Change</label>`
          : `<details class="edit"><summary class="small link">Change</summary><form method="post" action="${base}/edit"><textarea name="text" maxlength="1000" rows="3" required>${esc(words)}</textarea><div class="row"><button class="primary small">Save</button><span class="muted small">or tell ZOH what to change</span></div></form></details>`;
      const actions =
        status === "draft"
          ? `<div class="row" style="margin-top:6px"><form class="inline" method="post" action="${base}/confirm"><button class="primary small">Do it</button></form>${change}<form class="inline" method="post" action="${base}/cancel"><button class="small">Cancel</button></form>${answerAlert}</div>`
          : "";
      const result = m.draftResult && status !== "draft" ? `<div class="muted">${esc(m.draftResult)}</div>` : "";
      // #214: named by its own ref ("draft [ab12cd34]"), apart from the request or next step it makes once done.
      return `<div class="event draft" ${id}><div class="head"><span class="chip${status === "draft" ? " warn" : ""}">${esc(DRAFT_STATUS_LABELS[status] ?? status)}</span><span class="muted">draft [${esc(draftRef(m.id))}] · for ${esc(m.author)} · ${time}</span></div>
<div>${esc(m.body)}</div>${result}${actions}</div>`;
    }
    case "summary":
      return `<div class="event" ${id}><div class="head"><span class="chip">Weekly summary</span><span class="muted">${time}</span></div><pre>${esc(m.body)}</pre></div>`;
    case "alert":
      // Alerts have their own section; never in the chat.
      return "";
  }
}

/** Whether a chat card can still change (#105): the page asks for these again on every poll. */
function isLive(i: ThreadItem): boolean {
  if (i.type === "suggestion") return stillOpen(i.suggestion);
  if (i.line.kind === "draft") return i.line.draftStatus === "draft";
  if (i.line.kind !== "request") return false;
  if (i.line.requestStatus === "pending" || i.line.requestStatus === "sending") return true;
  // #169/#168: once it's out, its answer and delivery still come in (as long as ZOH listens for an answer).
  return !!i.line.doneAt && Date.now() - i.line.doneAt.getTime() < LISTEN_DAYS * 86_400_000;
}

/**
 * One chat item. Cards that can change carry a signature of how they look now, and the live ones
 * say so: the page swaps a card in place when its signature changes (#105).
 */
export function itemHtml(i: ThreadItem, ctx: ThreadContext): string {
  const html = i.type === "line" ? lineHtml(i.line, ctx, i.delivery) : suggestionCard(i.suggestion, ctx.testerId, ctx.titles, { id: true });
  if (i.type === "line" && i.line.kind !== "request" && i.line.kind !== "draft") return html;
  return html.replace("<div ", `<div data-sig="${cardSig(html)}"${isLive(i) ? " data-live" : ""} `);
}

export const cardSig = (html: string) => createHash("sha256").update(html).digest("hex").slice(0, 16);

export function threadItemsHtml(items: ThreadItem[], ctx: ThreadContext): string {
  return withDividers(items, (i) => i.at, (i) => itemHtml(i, ctx), ctx.now);
}

/** `target`: the text "See in chat" opened at (#218), marked so the page scrolls to it. */
export function textItemsHtml(texts: Message[], now: Date, target?: string, designs?: Map<string, StepDesign[]>): string {
  return withDividers(
    texts,
    messageTime,
    (m) => {
      const who = m.direction === "inbound" ? "them" : "me";
      // #301: command replies render as system/event lines, not ZOH bubbles.
      const t = (m.timings ?? {}) as Record<string, unknown>;
      if (who === "me" && t.command) {
        return `<div class="event" data-id="${esc(m.id)}">${esc(m.content ?? "")} · ${esc(clock(messageTime(m)))}</div>`;
      }
      // #407: a text ZOH sent with a file shows both; a tester's file stands alone, as before.
      const body = !m.mediaUrl ? esc(m.content ?? "") : who === "me" && m.content ? `${proofHtml(m)}<br>${esc(m.content)}` : proofHtml(m);
      const status = m.status && who === "me" ? ` · ${esc(m.status.toLowerCase())}` : "";
      const lookups = who === "me" ? lookupLine(m.timings) : "";
      const designed = (designs?.get(m.id) ?? []).map(designLine).join("");
      return `<div class="msg ${who}${m.id === target ? " target" : ""}" data-id="${esc(m.id)}"><div class="bubble">${body}</div><div class="meta">${esc(clock(messageTime(m)))}${status}${lookups ? ` · ${esc(lookups)}` : ""}</div>${designed}</div>`;
    },
    now,
  );
}

/** #312: a step design asked for while answering this text: what it was for, how it went, and the step or the error. */
export function designLine(d: StepDesign): string {
  const took = d.durationMs === null ? "" : ` · ${Math.round(d.durationMs / 1000)}s`;
  const cost = d.costUsd ? ` · ~${Math.max(1, Math.round(Number(d.costUsd) * 100))}¢` : "";
  // #370: a question it asked in place of a design.
  const what = d.status === "asked" && d.result?.ask ? `asked: ${d.result.ask} (${d.result.why})` : d.result ? `${d.result.step} (${d.result.why})` : (d.error ?? "");
  return `<div class="meta muted">🧭 step design for ${esc(d.targetDate)} (${esc(d.purpose)}, ${esc(d.status)}${took}${cost}): ${esc(what)}</div>`;
}

/**
 * #162: rough cents per lookup, beyond the reply's own tokens: a search ($10 per 1,000), a page (up to 8k tokens read
 * by the coach, ~$2 per million), a video (Gemini at full resolution, about 10 minutes, if Google bills it: free in
 * preview). Rough on purpose: it's there to spot a reply that looked up far more than it needed.
 */
export const LOOKUP_CENTS = { web_searches: 1, web_pages: 1.6, video_watches: 5 } as const;

/** #162: "🔎 2 · 📖 1 · ~4¢" under a reply that looked things up; empty for one that didn't. */
export function lookupLine(timings: unknown): string {
  const t = (timings ?? {}) as Record<string, unknown>;
  const n = (k: keyof typeof LOOKUP_CENTS) => Number(t[k] ?? 0) || 0;
  const parts = ([["🔎", "web_searches"], ["📖", "web_pages"], ["👀", "video_watches"]] as const).filter(([, k]) => n(k)).map(([icon, k]) => `${icon} ${n(k)}`);
  if (!parts.length) return "";
  const cents = (Object.keys(LOOKUP_CENTS) as (keyof typeof LOOKUP_CENTS)[]).reduce((sum, k) => sum + n(k) * LOOKUP_CENTS[k], 0);
  return `${parts.join(" · ")} · ~${Math.max(1, Math.round(cents))}¢`;
}

/** A scrolling thread box. `before`: where "load older" starts (absent when this is everything); `after`: the live cursor. */
function scroller(kind: "thread" | "texts", html: string, opts: { before?: Date; after: Date; empty: string }): string {
  const before = opts.before ? ` data-before="${opts.before.getTime()}"` : "";
  const start = opts.before ? `<div class="start muted">Scroll up for older</div>` : html ? `<div class="start muted">The beginning</div>` : "";
  return `<div class="scroller" data-kind="${kind}"${before} data-after="${opts.after.getTime()}">${start}<div class="items">${html || `<p class="empty">${esc(opts.empty)}</p>`}</div></div>`;
}

/** The newest item's time, or the tester's start, for the live cursor. */
export function newest(times: Date[], fallback: Date): Date {
  return times.reduce((a, b) => (b > a ? b : a), fallback);
}

/** The coach is still answering: the founder's latest line has no answer after it yet (and is recent). */
export function coachThinking(recent: ConsoleMessage[], now: Date): boolean {
  const lastFounder = awaitingAnswer(recent);
  return Boolean(lastFounder && now.getTime() - lastFounder.createdAt.getTime() < THINKING_FOR_MS);
}

/** The line under the chat while ZOH answers; empty otherwise. */
export const thinkingLabel = (thinking: boolean) => (thinking ? "ZOH is thinking…" : "");

/** How long the page shows "thinking" for an unanswered line. */
const THINKING_FOR_MS = 2 * 60_000;

/** Under the chat: alerts (unseen first, older folded away), then Pending: what needs you and what waits on the tester (#105). */
export function sideHtml(side: SideSection, ctx: ThreadContext, sig: string): string {
  const { unseen, earlier } = side.alerts;
  const waitingIds = new Set(side.pending.map((s) => s.id));
  const card = (a: ConsoleMessage) => alertCard(a, ctx.testerId, { decisionWaiting: Boolean(a.suggestionId && waitingIds.has(a.suggestionId)) });
  const alerts = unseen.map(card).join("") || `<p class="muted">Nothing waiting.</p>`;
  const older = earlier.length ? `<details><summary class="muted">Earlier (${earlier.length})</summary>${earlier.map(card).join("")}</details>` : "";
  // #214: drafts waiting for a Do it sit here too, the same card as in the chat.
  const needs = side.drafts.length + side.pending.length;
  const pending = needs
    ? [...side.drafts.map((d) => lineHtml(d, ctx)), ...side.pending.map((s) => suggestionCard(s, ctx.testerId, ctx.titles))].join("")
    : `<p class="muted">Nothing needs you. To suggest a next step, tell ZOH in the chat.</p>`;
  const { requests, suggestions } = side.waiting;
  const waiting =
    [...suggestions.map((s) => suggestionCard(s, ctx.testerId, ctx.titles)), ...requests.map((r) => lineHtml(r, ctx))].join("") ||
    `<p class="muted">Nothing waiting on them.</p>`;
  const waitingCount = requests.length + suggestions.length;
  return `<div id="side" data-sig="${esc(sig)}"><h2 id="alerts">Alerts${unseen.length ? ` <span class="badge">${unseen.length}</span>` : ""}</h2>${alerts}${older}
<h2 id="pending">Pending</h2>
<h3 id="needs-you">Needs you${needs ? ` <span class="badge">${needs}</span>` : ""}</h3>${pending}
<h3 id="waiting-on-tester">Waiting on the tester${waitingCount ? ` <span class="chip">${waitingCount}</span>` : ""}</h3>${waiting}</div>`;
}

/** `side`: the signed Alerts and Pending section from `sideHtml`. */
export function consoleTabHtml(tab: ConsoleTab, tester: Tester, ctx: ThreadContext, side: string, chunk: number): string {
  const before = tab.items.length >= chunk ? tab.items[0]!.at : undefined;
  const after = newest(tab.items.map((i) => i.at), tester.createdAt);
  const thinking = coachThinking(tab.recent, ctx.now);
  const stopped = tester.stoppedAt ? `<p class="muted warn">They texted stop: you can still ask about them, but nothing is sent.</p>` : "";
  return `<section id="chat">${scroller("thread", threadItemsHtml(tab.items, ctx), { before, after, empty: "Nothing yet: ask ZOH about them below." })}
<div class="typing" id="thinking">${thinkingLabel(thinking)}</div>
<form id="chat-form" method="post" action="/console/testers/${esc(tester.id)}/chat" enctype="multipart/form-data">${stopped}
<div class="composer" id="composer"><label class="attach" title="Attach a file (photo, video or document, up to 100 MB), or drop one on the chat" aria-label="Attach a file">+<input type="file" id="chat-file" name="file" hidden></label>
<div class="composer-main"><div class="file-chip" id="chat-chip" hidden><span id="chat-chip-name"></span><button type="button" class="link small" id="chat-chip-clear" aria-label="Remove the file">×</button></div>
<textarea id="chat-text" name="text" maxlength="2000" rows="1" placeholder="Ask ZOH, give context, or tell it what to do: it drafts, you confirm (Enter sends, Shift+Enter for a new line)"></textarea></div>
<button class="primary send" aria-label="Send">↑</button></div></form></section>
${side}`;
}

/**
 * #218: `target` opens at that text (`texts` then run from just before it to the newest, and older may remain);
 * `missing` says "See in chat" couldn't find its text, above the latest texts.
 */
export function textsTabHtml(texts: Message[], tester: Tester, now: Date, chunk: number, opts: { target?: string; missing?: boolean; designs?: Map<string, StepDesign[]> } = {}): string {
  const before = texts.length >= chunk || (opts.target && texts.length) ? texts[0]!.createdAt : undefined;
  const after = newest(texts.map((m) => m.createdAt), tester.createdAt);
  const missing = opts.missing ? `<p class="muted warn" style="margin:8px 4px">Couldn't find that text in the chat.</p>` : "";
  // #301: click a ZOH text to open the turn panel (what happened when ZOH wrote it).
  const turnScript = `<script>
function closePanel(){var s=document.getElementById('texts'),p=document.getElementById('turn-panel'),sel=s&&s.querySelector('.msg.me.selected');if(p)p.remove();if(s)s.classList.remove('split');if(sel)sel.classList.remove('selected')}
document.getElementById('texts').addEventListener('click',function(e){
  if(e.target.closest('.turn-close')){closePanel();return}
  if(e.target.closest('.turn-back')){closePanel();return}
  var el=e.target.closest('.msg.me');if(!el)return;
  var mid=el.dataset.id;if(!mid)return;
  var sec=document.getElementById('texts');
  var id=location.pathname.split('/')[3];if(!id)return;
  var prev=sec.querySelector('.msg.me.selected');if(prev)prev.classList.remove('selected');
  el.classList.add('selected');
  var scr=sec.querySelector('.scroller'),st=scr?scr.scrollTop:0;
  var p=document.getElementById('turn-panel');
  if(!p){sec.classList.add('split');sec.insertAdjacentHTML('beforeend','<div id="turn-panel"><p class="muted">Loading\\u2026</p></div>');p=document.getElementById('turn-panel')}
  else{p.innerHTML='<p class="muted">Loading\\u2026</p>'}
  if(scr)scr.scrollTop=st;
  fetch('/console/testers/'+id+'/turn/'+mid).then(function(r){return r.ok?r.text():Promise.reject(r.status)})
    .then(function(h){p.outerHTML=h;if(scr)scr.scrollTop=st})
    .catch(function(s){p.innerHTML='<p class="warn">Couldn\\u2019t load this turn: '+s+'</p>'})
});
document.addEventListener('keydown',function(e){if(e.key==='Escape')closePanel()});
</script>`;
  return `<section id="texts">${missing}${scroller("texts", textItemsHtml(texts, now, opts.target, opts.designs), { before, after, empty: "No texts yet." })}
<p class="muted texts-footer" style="margin:8px 4px">Their texts on the left, ZOH's on the right. Times are Eastern.</p>${turnScript}</section>`;
}

/** #168: the words a draft card can edit in place: a word-for-word text, or what ZOH brings up. */
export function editableWords(draft: Pick<ConsoleMessage, "draftAction" | "draftInput">): string | undefined {
  const input = (draft.draftInput ?? {}) as { words?: unknown; what?: unknown };
  if (draft.draftAction === "send_text" && typeof input.words === "string") return input.words;
  if (draft.draftAction === "plan_request" && typeof input.what === "string") return input.what;
  return undefined;
}
