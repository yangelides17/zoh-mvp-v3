import { createHash } from "node:crypto";
import type { ConsoleMessage, Goal, Message, StepDesign, Tester } from "../../db/schema.js";
import { stillOpen } from "../../coach/next-steps.js";
import { messageTime } from "../../memory/helpers.js";
import { cardFields } from "../chat.js";
import type { CardText, ConsoleTab, SideSection, ThreadItem } from "../data.js";
import { APP_AUTHOR, awaitingAnswer, LISTEN_DAYS } from "../requests.js";
import { alertCard, cancelButton, cardHtml, cardText, cardWords, clock, dayLabel, editButton, esc, founderDay, lockTag, proofHtml, suggestionCard, switchTag, tag, textOutcome, when } from "./shared.js";

/**
 * The console chat and the texts thread (#63), iMessage-style: newest at the bottom, a divider per
 * day, older chunks loaded on scroll-up and new items appended live. Every item carries its id so
 * the page can drop one it already shows.
 */

export interface ThreadContext {
  testerId: string;
  titles: Map<string, Goal>;
  now: Date;
  /** #434: for the cards: the tester's name and time zone, and whether it's their quiet hours now. */
  to?: string;
  zone?: string;
  quiet?: boolean;
  /** #435: texts sent since their last reply. A founder's text still goes; its card says so, so it's a choice. */
  unanswered?: number;
}

/** #435: on a founder's own text that's still to go: how many texts they haven't answered. */
const unansweredTag = (ctx: ThreadContext, show: boolean): string =>
  tag(show && !!ctx.unanswered && `hasn't answered the last ${ctx.unanswered === 1 ? "text" : `${ctx.unanswered} texts`}`, true);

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
const DRAFT_STATUS_LABELS: Record<string, string> = { draft: "Draft", confirmed: "Done", cancelled: "Cancelled", failed: "Not done" };
/** What a draft that isn't a message to them is, as its card's title. */
const DRAFT_TITLES: Record<string, string> = {
  save_note: "Note for the coach",
  add_guidance: "Guidance",
  decide_suggestion: "Decision on a next step",
  cancel: "Cancel",
  take_back: "Take back",
  mark_alert: "Alert",
  change_schedule: "Schedule change",
};

/**
 * #434: when a draft would go, for its card: as the tag ("today 6:00 PM", "morning text") and as the main button,
 * which says what pressing it does. Times are the tester's, as the founders set them.
 */
function whenItGoes(action: string, input: Record<string, unknown>, approved: boolean, ctx: ThreadContext): { own: boolean; label: string; button: string } {
  const at = typeof input.at === "string" ? /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/.exec(input.at) : null;
  const own = action === "send_text" || (action === "plan_request" ? input.when === "own_text" : !!at || input.when === "now");
  const day = (date: string) => {
    const local = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: ctx.zone ?? "America/New_York" }).format(d);
    if (date === local(ctx.now)) return "today";
    if (date === local(new Date(ctx.now.getTime() + 86_400_000))) return "tomorrow";
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
  };
  const time = at ? `${Number(at[2]) % 12 || 12}:${at[3]} ${Number(at[2]) < 12 ? "AM" : "PM"}` : "";
  if (!own) {
    const where = input.when === "morning" ? "morning text" : "next fitting text";
    return { own, label: at ? `${where}, not before ${day(at[1]!)} ${time}` : where, button: "Approve" };
  }
  if (at) return { own, label: `${day(at[1]!)} ${time}`, button: `Send at ${time}` };
  // Approved words wait out their quiet hours; a text ZOH would write then rides its next one instead.
  if (ctx.quiet && input.even_in_quiet_hours !== true) return approved ? { own, label: "after quiet hours", button: "Send after quiet hours" } : { own, label: "now", button: "Approve" };
  return { own, label: "now", button: "Send now" };
}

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

function lineHtml(m: ConsoleMessage, ctx: ThreadContext, delivery?: string | null, text: CardText = {}): string {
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
      // #434: a text the founders queued. Its words (or its brief) are the body, editable until it goes.
      const status = m.requestStatus ?? "pending";
      const base = `/console/testers/${esc(ctx.testerId)}/requests/${esc(m.id)}`;
      const entry = text.entry;
      const skipped = entry?.status === "skipped";
      const label = skipped ? "skipped" : deliveryLabel(m, delivery);
      const own = m.exact || m.delivery === "own_text";
      // Approved words are edited on their queued text; a brief is read fresh when ZOH writes, so it's edited here.
      const editable = status === "pending" && (m.exact ? entry?.status === "pending" && !!entry.exactText : true);
      // #169: what came of the question.
      const answer =
        m.answerStatus === "answered" ? `<div><b>Answer:</b> ${esc(m.answer ?? "")}</div>` : m.answerStatus === "dodged" ? `<div class="muted">They talked past it; ZOH won't ask again.</div>` : "";
      const timing = [m.dueAt && `${own ? "at" : "not before"} ${when(m.dueAt)}`, m.expiresAt && `dropped if not out by ${when(m.expiresAt)}`].filter(Boolean);
      const why = m.exact && entry && !/^Founder (send_text|request|requested)/.test(entry.why) ? entry.why : "";
      const sent = m.exact && status !== "pending" ? text.sent : undefined;
      return cardHtml({
        attrs: id,
        title: `${own ? "Text to" : "For"} ${esc(ctx.to ?? "them")}`,
        tags: [
          tag(m.question && (m.alertOnAnswer ? "question · alert on answer" : "question")),
          tag(m.exact ? "approved wording" : "ZOH writes it"),
          tag(!own && (m.delivery === "morning" ? "morning text" : "next fitting text")),
          m.exact && entry?.exactText ? lockTag(!entry.adjustable, editable ? `${base}/edit` : undefined) : "",
          tag(m.mediaName && `📎 ${m.mediaName}`),
          tag(m.sendNow && "even in quiet hours"),
          unansweredTag(ctx, own && status === "pending"),
        ],
        status: label[0]!.toUpperCase() + label.slice(1),
        warn: label === "queued" || label === "didn't send",
        body: editable ? cardWords(m.id, m.body ?? "") : cardText(sent ?? m.body ?? ""),
        ...(why ? { why: `<div class="muted">${esc(why)}</div>` } : {}),
        notes: `${textOutcome(text, m.body)}${timing.length ? `<div class="muted">${timing.map(esc).join(" · ")}</div>` : ""}${m.doneAt && status !== "pending" ? `<div class="muted">${esc(skipped ? "skipped" : status)} ${esc(when(m.doneAt))}</div>` : ""}${answer}`,
        ...(editable
          ? { form: `${base}/edit`, actions: `<button class="primary small">Save changes</button>${editButton(m.id)}${cancelButton(`${base}/cancel`, true)}` }
          : status === "pending"
            ? { actions: cancelButton(`${base}/cancel`, false) }
            : {}),
        foot: `from ${esc(m.author)} · ${time}`,
      });
    }
    case "draft": {
      // #155: what the console chat would do, until a founder confirms it. #434: as the card they read and edit.
      const status = m.draftStatus ?? "draft";
      const open = status === "draft";
      const base = `/console/testers/${esc(ctx.testerId)}/drafts/${esc(m.id)}`;
      const input = (m.draftInput ?? {}) as Record<string, unknown>;
      const fields = cardFields(m.draftAction, input);
      const who = esc(ctx.to ?? "them");
      const result = m.draftResult && !open ? `<div class="muted">${esc(m.draftResult)}</div>` : "";
      const foot = `for ${esc(m.author)} · ${time}`;
      const tellZoh = `<label class="muted small link" for="chat-text">or tell ZOH what to change</label>`;
      if (!fields) {
        // Not a message to them (a note, guidance, a decision): what it would do is the body.
        return cardHtml({
          cls: "draft",
          attrs: id,
          title: esc(DRAFT_TITLES[m.draftAction ?? ""] ?? "Action"),
          tags: [],
          status: DRAFT_STATUS_LABELS[status] ?? status,
          warn: open,
          body: cardText(m.body ?? ""),
          notes: result,
          ...(open ? { form: `${base}/confirm`, actions: `<button class="primary">Approve</button>${cancelButton(`${base}/cancel`, true)}${tellZoh}` } : {}),
          foot,
        });
      }
      const goes = whenItGoes(m.draftAction ?? "", input, fields.approved, ctx);
      const type =
        m.draftAction === "suggest_next_step" ? `next step · ${String(input.kind ?? "").replace("_", " ")}` : m.draftAction === "propose_plan_change" ? "plan change" : input.question ? "question" : "text";
      const writer = fields.approved ? "approved wording" : "ZOH writes it";
      // #169: a question's answer alert, switched on the card.
      const alertOn = input.alert_on_answer !== false;
      const body = fields.body && open ? cardWords(m.id, fields.body.value) : cardText(fields.body?.value ?? m.body ?? "");
      // What it does in full (what's filed, when, anything in its way) sits with the Why, a click away.
      const why = open
        ? `<textarea name="why" maxlength="500" rows="2" placeholder="Why this helps them: ZOH reads it whenever it writes or adjusts this">${esc(fields.why.value)}</textarea><div class="muted small">${esc(m.body)}</div>`
        : fields.why.value
          ? `<div class="muted">${esc(fields.why.value)}</div>`
          : "";
      return cardHtml({
        cls: "draft",
        attrs: id,
        title: `${goes.own ? "Text to" : "For"} ${who}`,
        tags: [
          tag(type),
          tag(goes.label),
          open && fields.canSwitch
            ? switchTag({ name: "zoh_writes", value: String(fields.approved), to: `${base}/edit`, label: `${writer} ⇄`, title: fields.approved ? "These exact words go out. Press to have ZOH write it from the brief instead." : "ZOH writes it from this brief. Press to send the approved words instead." })
            : tag(writer),
          fields.approved ? lockTag(fields.locked, open ? `${base}/edit` : undefined) : "",
          tag(typeof input.file === "string" && input.file !== "none" && "📎 file"),
          unansweredTag(ctx, open && goes.own),
          m.draftAction === "plan_request" && input.question
            ? open
              ? switchTag({ name: "on", value: String(!alertOn), to: `${base}/answer-alert`, label: `Alert me when they answer: ${alertOn ? "on" : "off"}`, title: "Switch the alert for their answer" })
              : tag(alertOn ? "alert on answer" : "")
            : "",
        ],
        status: DRAFT_STATUS_LABELS[status] ?? status,
        warn: open,
        body,
        ...(why ? { why } : {}),
        notes: result,
        ...(open
          ? { form: `${base}/confirm`, actions: `<button class="primary">${esc(goes.button)}</button>${fields.body ? editButton(m.id) : ""}${cancelButton(`${base}/cancel`, true)}${tellZoh}` }
          : {}),
        foot,
      });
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
  const html = i.type === "line" ? lineHtml(i.line, ctx, i.delivery, i) : suggestionCard(i.suggestion, ctx.testerId, ctx.titles, { id: true, entry: i.entry, sent: i.sent });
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
    ? // The same draft is in the chat too: its body's id is kept apart, so each card's Edit reaches its own.
      [...side.drafts.map((d) => lineHtml(d, ctx).replaceAll('"card-', '"side-card-')), ...side.pending.map((s) => suggestionCard(s, ctx.testerId, ctx.titles))].join("")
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
