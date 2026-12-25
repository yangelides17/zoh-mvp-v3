import type { ConsoleMessage, Goal, Message, Suggestion } from "../../db/schema.js";
import { SUGGESTION_KINDS } from "../../db/schema.js";
import { mediaKind } from "../../media/storage.js";
import type { CardText, GoalView } from "../data.js";
import { decided } from "../suggestions.js";

/** Pieces every console page uses. Every value is escaped. */

/** Times show in the founders' zone. */
export const FOUNDER_ZONE = "America/New_York";

export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A tester's stage on their chip: #282's waiting stage in words, the rest as they are. */
export const phaseLabel = (phase: string): string => (phase === "call" ? "waiting for onboarding call" : phase);

export function when(at: Date | null | undefined): string {
  if (!at) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: FOUNDER_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}

/** "Mon, Nov 2, 7:30 PM" in a tester's zone. */
export function dayAndTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}

/** Just the time of day, under a bubble (the day is in the divider above). */
export function clock(at: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: FOUNDER_ZONE, hour: "numeric", minute: "2-digit" }).format(at);
}

/** The founders' calendar day, for dividers: "2026-11-10". */
export function founderDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: FOUNDER_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** A divider's label: Today, Yesterday, or "Mon, Nov 9". */
export function dayLabel(day: string, now: Date): string {
  const today = founderDay(now);
  if (day === today) return "Today";
  if (day === founderDay(new Date(now.getTime() - 86_400_000))) return "Yesterday";
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${day}T12:00:00Z`));
}

/** "just now", "5m ago", "3h ago", "2d ago", then the date. */
export function ago(at: Date, now: Date): string {
  const s = Math.max(0, (now.getTime() - at.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d ago`;
  return new Intl.DateTimeFormat("en-US", { timeZone: FOUNDER_ZONE, month: "short", day: "numeric" }).format(at);
}

export function initials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return (parts.length ? parts.slice(0, 2).map((p) => [...p][0]!.toUpperCase()).join("") : "?") || "?";
}

export function hitRateText(v: GoalView): string {
  const { done, closed } = v.hitRate;
  return closed ? `${Math.round((done / closed) * 100)}% (${done}/${closed})` : "no days yet";
}

export function hitRatePct(v: GoalView): string {
  const { done, closed } = v.hitRate;
  return closed ? `${Math.round((done / closed) * 100)}%` : "–";
}

/** iPhone voice notes (Core Audio files): Safari plays them, Chrome can't (#97). */
const isCaf = (m: Message) => /x-caf/i.test(m.mediaContentType ?? "") || /\.caf$/i.test(m.mediaKey ?? "");

/** #163: a document's name from its link, else "document". */
function fileLabel(m: Message): string {
  const last = (m.mediaUrl ?? "").split("?")[0]!.split("/").pop() ?? "";
  return /\.[a-z0-9]{2,8}$/i.test(last) ? decodeURIComponent(last) : "document";
}

export function proofHtml(m: Message): string {
  const kind = mediaKind(m.mediaContentType ?? undefined, m.mediaUrl ?? "");
  const src = `/console/media/${esc(m.id)}`;
  const available = m.mediaKey && !m.mediaDeletedAt;
  const media = !available
    ? `<span class="muted">(${kind === "audio" ? "audio deleted after 30 days" : "not in our bucket"})</span>`
    : kind === "image"
      ? `<a href="${src}"><img class="proof" src="${src}" alt="proof photo" loading="lazy"></a>`
      : kind === "audio"
        ? `<audio controls preload="none" src="${src}"></audio>${isCaf(m) ? `<a class="media-download" href="${src}" download hidden>Download (Chrome can't play iPhone voice notes; Safari can)</a>` : ""}`
        : kind === "video"
          ? `<video controls preload="none" src="${src}"></video>`
          : kind === "document"
            ? `<a href="${src}" target="_blank" rel="noopener">📄 ${esc(fileLabel(m))}</a>`
            : `<a href="${src}">${esc(kind)} file</a>`;
  // A document's text can run to pages: its summary is shown, and the file is a click away.
  const transcript = kind === "document" ? undefined : m.transcript && `"${m.transcript}"`;
  const words = [m.description, transcript, m.content].filter(Boolean).map(esc).join(" · ");
  return `<div>${media}${words ? `<div class="muted">${words}</div>` : ""}</div>`;
}

/**
 * An alert, with a button that says what it does (#69): Mark reviewed on a plan to review (it's already
 * active), a pointer to the decision for a next step waiting on the founders, Seen on anything else;
 * and Discuss in chat on every one. `decisionWaiting`: its next step still waits for a decision.
 */
export function alertCard(a: ConsoleMessage, testerId: string, opts: { testerName?: string; decisionWaiting?: boolean } = {}): string {
  const base = `/console/testers/${esc(testerId)}/alerts/${esc(a.id)}`;
  const review = a.topic === "plan_review";
  const button = a.seenAt
    ? `<span class="muted">${review ? "reviewed" : "seen"} by ${esc(a.seenBy)} ${esc(when(a.seenAt))}</span>`
    : opts.decisionWaiting
      ? `<a class="small" href="${opts.testerName ? `/console/testers/${esc(testerId)}?tab=console` : ""}#needs-you">Decide it under Needs you</a>`
      : `<form class="inline" method="post" action="${base}/seen"><button class="small">${review ? "Mark reviewed" : "Seen"}</button></form>`;
  const note = review && !a.seenAt ? `<div class="muted">Their plan is already active (they committed to it); marking it reviewed records that you've looked.</div>` : "";
  const discuss = `<form class="inline" method="post" action="${base}/discuss"><button class="small">Discuss in chat</button></form>`;
  return `<div class="card"><div class="row spread"><div class="row"><span class="chip${a.seenAt ? "" : " warn"}">${esc((a.topic ?? "alert").replaceAll("_", " "))}</span>${opts.testerName ? `<a href="/console/testers/${esc(testerId)}?tab=console">${esc(opts.testerName)}</a>` : ""}<span class="muted">${esc(when(a.createdAt))}</span></div><div class="row">${discuss}${button}</div></div>
<div style="margin-top:6px">${esc(a.body)}</div>${a.why ? `<div class="muted">Why: ${esc(a.why)}</div>` : ""}${note}</div>`;
}

/** A next step, with Approve / Change / Reject while it waits. The same card sits in the chat and under Pending. */
/**
 * #434: one card for anything the founders send or approve: who it's to, its tags and where it stands on top, the
 * message (or the brief) as the body, the Why folded under one line, the actions below. With `form`, the whole card
 * is one form, so what's typed in the body goes with whichever button is pressed.
 */
export interface CardParts {
  /** Extra classes and attributes of the card (`data-id`). */
  cls?: string;
  attrs?: string;
  title: string;
  /** Tags after the title, already HTML. */
  tags: (string | false | null | undefined)[];
  status: string;
  warn?: boolean;
  body: string;
  why?: string;
  notes?: string;
  actions?: string;
  foot?: string;
  form?: string;
}
export function cardHtml(p: CardParts): string {
  const inner = `<div class="card-top"><b>${p.title}</b>${p.tags.filter(Boolean).join("")}<span class="chip status${p.warn ? " warn" : ""}">${esc(p.status)}</span></div>
${p.body}${p.why ? `<details class="card-why"><summary>Why</summary>${p.why}</details>` : ""}${p.notes ?? ""}${p.actions ? `<div class="card-actions">${p.actions}</div>` : ""}${p.foot ? `<div class="muted small card-foot">${p.foot}</div>` : ""}`;
  return `<div class="event${p.cls ? ` ${p.cls}` : ""}"${p.attrs ? ` ${p.attrs}` : ""}>${p.form ? `<form method="post" action="${p.form}">${inner}</form>` : inner}</div>`;
}
export const tag = (text: string | false | null | undefined, warn = false): string => (text ? `<span class="chip${warn ? " warn" : ""}">${esc(text)}</span>` : "");
/** The card's body, edited in place: it reads as the message until it's clicked into. */
export function cardWords(id: string, value: string): string {
  const rows = Math.min(12, Math.max(2, value.split("\n").reduce((n, line) => n + Math.ceil((line.length || 1) / 64), 0)));
  return `<textarea class="card-body" id="card-${esc(id)}" name="text" maxlength="1000" rows="${rows}" required title="Click to edit">${esc(value)}</textarea>`;
}
export const cardText = (value: string): string => `<div class="card-body">${esc(value)}</div>`;
/** Edit puts the cursor in the body, for anyone who didn't see it can be clicked into. */
export const editButton = (id: string): string => `<label class="btn" for="card-${esc(id)}">Edit</label>`;
/** A tag that's a switch (the lock, who writes it): pressing it saves the card with that one thing changed. */
export const switchTag = (o: { name: string; value: string; to: string; label: string; title: string }): string =>
  `<button class="chip switch" name="${o.name}" value="${o.value}" formaction="${o.to}" formnovalidate title="${esc(o.title)}">${esc(o.label)}</button>`;
export const cancelButton = (to: string, inForm: boolean): string =>
  inForm
    ? `<button class="x" formaction="${to}" formnovalidate title="Cancel" aria-label="Cancel">✕</button>`
    : `<form class="inline" method="post" action="${to}"><button class="x" title="Cancel" aria-label="Cancel">✕</button></form>`;
export const lockTag = (locked: boolean, to?: string): string =>
  to
    ? switchTag({ name: "exactly", value: String(!locked), to, label: locked ? "🔒 exactly" : "🔓 ZOH may adjust", title: locked ? "Locked: it goes word for word. Press to let ZOH adjust it if they text first." : "If they text before it goes, ZOH reviews it. Press to lock it word for word." })
    : tag(locked ? "🔒 exactly" : "🔓 ZOH may adjust");
/** #494: how a text of ZOH's that didn't clearly go out reads in the console; undefined for one that went. */
export function unsentLabel(status: string | null | undefined): string | undefined {
  return status === "SEND_FAILED" ? "didn't send" : status === "SEND_UNKNOWN" ? "may not have sent" : undefined;
}

export const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** #434: what came of a queued text, for the card: what ZOH changed and why, or why it skipped it. */
export function textOutcome(c: CardText, approved: string | null | undefined): string {
  const e = c.entry;
  if (e?.status === "skipped") return `<div class="card-note"><b>Skipped by ZOH:</b> ${esc(e.outcome ?? "")}</div>`;
  if (e?.outcome?.startsWith("adjusted by ZOH") && approved && c.sent && c.sent !== approved) {
    return `<div class="card-note"><b>${esc(e.outcome)}</b><br><span class="muted">Approved as: ${esc(approved)}</span></div>`;
  }
  return "";
}

/**
 * One next step. #434: when the founders approved the words it's raised with, those are the body: editable while
 * the text waits for its time, and afterwards what went, with a note if ZOH adjusted or skipped it. `delivery`: the
 * status of the text that raised it (#494).
 */
export function suggestionCard(s: Suggestion, testerId: string, titles: Map<string, Goal>, opts: { id?: boolean; delivery?: string | null } & CardText = {}): string {
  const goal = (slug: string | null) => (slug ? esc(titles.get(slug)?.title ?? slug) : "");
  const at = `/console/testers/${esc(testerId)}/suggestions/${esc(s.id)}`;
  const base = `${at}/decide`;
  const final = decided(s);
  const entry = opts.entry;
  const words = entry?.exactText ?? undefined;
  const queued = !!words && entry?.status === "pending";
  // #494: until they've answered it, what's known about the text that raised it.
  const unsent = s.outcome === null || s.outcome === "delivered" ? unsentLabel(opts.delivery) : undefined;
  const history = [
    `Raised by ${esc(s.raisedByName ?? s.raisedBy)} ${esc(when(s.createdAt))}`,
    s.decision !== "waiting" && `${esc(s.decision)} by ${esc(s.decidedBy)} ${esc(when(s.decidedAt))}${s.decisionReason ? `: ${esc(s.decisionReason)}` : ""}`,
    s.decision === "changed" && `Now: ${esc(final.kind)}, "${esc(final.proposal)}"`,
    s.outcome && `${esc(unsent ?? s.outcome)} ${esc(when(s.outcomeAt ?? s.deliveredAt))}`,
  ].filter(Boolean);
  const kinds = SUGGESTION_KINDS.map((k) => `<option value="${k}"${k === s.kind ? " selected" : ""}>${k}</option>`).join("");
  // #394: approved and not raised yet, it can still be cancelled; once ZOH raised it, they'd have to be told.
  const cancellable = (s.decision === "approved" || s.decision === "changed") && s.outcome === null;
  const decide =
    s.decision === "waiting"
      ? `<form method="post" action="${base}"><input name="reason" placeholder="Why (optional)" style="width:100%;margin:8px 0 6px">
<div class="row"><button class="primary small" name="decision" value="approved">Approve</button><button class="small" name="decision" value="rejected">Reject</button></div></form>
<details style="margin-top:6px"><summary class="muted">Change it</summary><form method="post" action="${base}"><input type="hidden" name="decision" value="changed">
<p><label>Kind <select name="kind">${kinds}</select></label></p><p><textarea name="proposal" required>${esc(s.proposal)}</textarea></p>
<p><input name="reason" placeholder="Why" style="width:100%"></p><button class="primary small">Approve the change</button></form></details>`
      : "";
  const status =
    s.decision === "waiting" ? "Waiting" : s.outcome === "delivered" ? "Raised" : s.outcome ? s.outcome[0]!.toUpperCase() + s.outcome.slice(1) : queued ? "Queued" : entry?.status === "skipped" ? "Skipped" : s.decision === "rejected" ? "Rejected" : "Approved";
  const body = words
    ? `${queued ? cardWords(s.id, words) : cardText(opts.sent ?? words)}<div class="muted small">Next step: ${esc(s.proposal)}</div>`
    : cardText(s.proposal);
  return cardHtml({
    cls: `idea${s.decision === "waiting" ? " waiting" : ""}`,
    ...(opts.id ? { attrs: `data-id="${esc(s.id)}"` } : {}),
    title: "Next step",
    tags: [
      tag(s.kind.replace("_", " ")),
      `<span class="chip">${goal(s.goalSlug)}${s.newGoalSlug ? ` → ${goal(s.newGoalSlug)}` : ""}</span>`,
      entry?.status === "pending" && tag(`its own text · ${when(entry.dueAt)}`),
      tag(unsent, true),
      words && (queued ? lockTag(!entry!.adjustable, `${at}/edit`) : ""),
    ],
    status,
    warn: s.decision === "waiting" || queued,
    body,
    ...(s.reasoning ? { why: `<div class="muted">${esc(s.reasoning)}</div>` } : {}),
    notes: textOutcome(opts, words) + decide,
    ...(queued
      ? { form: `${at}/edit`, actions: `<button class="primary small">Save changes</button>${editButton(s.id)}${cancelButton(`${at}/cancel`, true)}` }
      : cancellable
        ? { actions: cancelButton(`${at}/cancel`, false) }
        : {}),
    foot: history.join(" · "),
  });
}
