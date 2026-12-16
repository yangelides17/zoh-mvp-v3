import { localDate } from "../../coach/state.js";
import type { Goal, Pause, PauseEndReason } from "../../db/schema.js";
import type { GoalView, LessonView, ProgressStepView, ProgressTab } from "../data.js";
import { dayAndTime, esc, hitRatePct, hitRateText, proofHtml, streakText, suggestionCard, when } from "./shared.js";

/**
 * #465 N14: the Progress tab rewritten for the new accountability tables.
 * Goals, commitments, rhythms, steps with their verdicts, logs and proof.
 */

/** Dots shown in the strip: the most recent steps. */
export const DOTS_SHOWN = 28;

const VERDICT_LABELS: Record<string, string> = { kept: "kept", partly_kept: "partly kept", missed: "missed", excused: "excused" };
const VERDICT_MARKS: Record<string, string> = { kept: "✓", partly_kept: "½", missed: "✕", excused: "·" };
const VERDICT_DOTS: Record<string, string> = { kept: "done", partly_kept: "done_reduced", missed: "missed", excused: "done" };

const dayAnchor = (date: string) => `day-${date}`;

function shortDay(date: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T12:00:00Z`));
}

/** #107: how a pause ended, in plain words. */
const PAUSE_ENDS: Record<PauseEndReason, string> = { tester: "they came back", end_date: "their return date", stop: "stopped", reset: "reset", restart: "restarted" };
const pauseAnchor = (p: Pause) => `pause-${p.id}`;

function pauseText(p: Pause, timeZone: string): string {
  return [
    `Paused ${shortDay(localDate(p.startedAt, timeZone))}`,
    p.until && `said back ${shortDay(p.until)}`,
    p.endedAt ? `ended ${dayAndTime(p.endedAt, timeZone)}${p.endedBy ? ` (${PAUSE_ENDS[p.endedBy]})` : ""}` : "ongoing",
    p.reason && `\u201c${p.reason}\u201d`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function goalCard(v: GoalView): string {
  const best = Math.max(v.current?.length ?? 0, ...v.past.map((r) => r.length));
  const past = v.past.length
    ? `<details><summary class="muted">Past streaks (${v.past.length})</summary><div class="muted">${v.past.map((r) => `${r.length} (${r.from} to ${r.to}${r.endedBy ? `, ended by ${r.endedBy}` : ""})`).map(esc).join("; ")}</div></details>`
    : "";
  return `<div class="card"><div class="row"><h3 style="margin:0">${esc(v.focus)}</h3><span class="chip">${esc(v.goal.role)}</span></div>
<div class="big-goal"><div class="stat"><b>🔥 ${v.current?.length ?? 0}</b><span>current streak</span></div><div class="stat"><b>${best}</b><span>best</span></div><div class="stat"><b>${esc(hitRatePct(v))}</b><span>hit rate${v.hitRate.closed ? ` (${v.hitRate.done}/${v.hitRate.closed})` : ""}</span></div></div>
<div class="muted">Streak ${esc(streakText(v.current))} · hit rate ${esc(hitRateText(v))}</div>${past}</div>`;
}

function dotStrip(steps: ProgressStepView[], tab: ProgressTab): string {
  const shown = steps.slice(0, DOTS_SHOWN).reverse();
  const oldest = shown[0]?.date ?? "";
  const startOf = (p: Pause) => localDate(p.startedAt, tab.timeZone);
  const waiting = tab.pauses.filter((p) => !p.endedAt || localDate(p.endedAt, tab.timeZone) >= oldest);
  const marker = (p: Pause) => {
    const label = pauseText(p, tab.timeZone);
    return `<a class="dot pause" href="#${pauseAnchor(p)}" title="${esc(label)}" aria-label="${esc(label)}">⏸</a>`;
  };
  const before = (date?: string) => waiting.splice(0, waiting.filter((p) => date === undefined || startOf(p) < date).length).map(marker).join("");
  const dots = shown
    .map((s) => {
      const v = s.verdict ?? "open";
      const dotClass = VERDICT_DOTS[v] ?? "";
      const proof = s.proofs.length > 0 || s.logs.some((l) => l.proofFile);
      const label = `${shortDay(s.date)}: ${VERDICT_LABELS[v] ?? v}${proof ? ", with proof" : ""}`;
      return `${before(s.date)}<a class="dot ${esc(dotClass)}${proof ? " proof" : ""}" href="#${dayAnchor(s.date)}" title="${esc(label)}" aria-label="${esc(label)}">${VERDICT_MARKS[v] ?? "·"}</a>`;
    })
    .join("") + before();
  const legend = `<div class="legend"><span><span class="dot done"></span>kept</span><span><span class="dot done_reduced"></span>partly</span><span><span class="dot missed"></span>missed</span><span><span class="dot"></span>open</span><span><span class="dot done proof"></span>with proof</span>${tab.pauses.length ? `<span><span class="dot pause"></span>paused</span>` : ""}</div>`;
  return `<div class="card"><div class="row spread"><strong>Last ${shown.length} step${shown.length === 1 ? "" : "s"}</strong><span class="muted">tap a day for detail</span></div><div class="dots">${dots}</div>${legend}</div>`;
}

function lessonsHtml(lessons: LessonView[]): string {
  if (!lessons.length) return `<p class="empty">No lessons yet.</p>`;
  const applied = lessons.filter((l) => l.evidence === "applied");
  const explained = lessons.filter((l) => l.evidence !== "applied");
  const item = (l: LessonView) => `<div class="card">${esc(l.text)}<div class="muted">${esc(l.evidence)} · ${esc(l.day)}</div></div>`;
  return `<h3>Understood (applied)</h3>${applied.map(item).join("") || `<p class="empty">None yet.</p>`}
<h3>Explained only</h3>${explained.map(item).join("") || `<p class="empty">None.</p>`}`;
}

function stepCard(s: ProgressStepView, testerId: string): string {
  const v = s.verdict ?? "open";
  const dotClass = VERDICT_DOTS[v] ?? "";
  const mark = VERDICT_MARKS[v] ?? "·";
  const logsHtml = s.logs.length
    ? `<div class="muted">Logs: ${s.logs.map((l) => `${esc(l.text)}${l.proofFile ? ` <span class="chip">proof</span>` : ""}`).join("; ")}</div>`
    : "";
  const proofsHtml = s.proofs.length ? `<div class="row" style="margin-top:6px">${s.proofs.map(proofHtml).join("")}</div>` : "";
  const reflectionHtml = s.reflection ? `<div><span class="muted">Reflection:</span> ${esc(s.reflection)}</div>` : "";
  const learnedHtml = s.learned?.length ? `<div><span class="muted">Learned:</span> ${s.learned.map(esc).join("; ")}</div>` : "";
  const chat = `<a href="/console/testers/${esc(testerId)}?tab=texts&amp;day=${esc(s.date)}">see in chat</a>`;
  return `<div class="card day-row" id="${dayAnchor(s.date)}"><div class="row"><span class="dot ${esc(dotClass)}" aria-hidden="true">${mark}</span><strong>${esc(shortDay(s.date))}</strong><span class="muted">${esc(s.date)} · ${esc(VERDICT_LABELS[v] ?? v)}</span></div>
<div class="day-step">Step: ${esc(s.text)}</div>
${s.verdictReason ? `<div class="muted">${esc(s.verdictReason)}</div>` : ""}${logsHtml}${proofsHtml}${reflectionHtml}${learnedHtml}
<div class="muted">${chat}</div></div>`;
}

export function progressTabHtml(goals: GoalView[], tab: ProgressTab, testerId: string, titles: Map<string, Goal>): string {
  const goalsHtml = goals.map((v) => goalCard(v)).join("") || `<p class="empty">No goals yet.</p>`;
  const switches = tab.switches.length
    ? `<h3>Goal switches</h3>${tab.switches.map((s) => `<div class="card">${esc(s.pair)} <span class="muted">${esc(when(s.at))}</span><div>${esc(s.reason)}</div></div>`).join("")}`
    : "";
  const dayCards = tab.steps.map((s) => ({
    date: s.date, rank: 0, html: stepCard(s, testerId),
  }));
  const pauseCards = tab.pauses.map((p) => ({
    date: localDate(p.startedAt, tab.timeZone),
    rank: 1,
    html: `<div class="card pause-row" id="${pauseAnchor(p)}"><div class="row"><span class="dot pause" aria-hidden="true">⏸</span><span>${esc(pauseText(p, tab.timeZone))}</span></div></div>`,
  }));
  const dayRows = [...dayCards, ...pauseCards]
    .sort((a, b) => b.date.localeCompare(a.date) || b.rank - a.rank)
    .map((r) => r.html)
    .join("");
  const decided = tab.suggestions.filter((s) => s.decision !== "waiting");
  return `<h2 id="goals">Goals</h2>${goalsHtml}${switches}
<h2 id="learnings">Learnings</h2>${lessonsHtml(tab.lessons)}
<h2 id="steps">Step log</h2>${tab.steps.length ? `${dotStrip(tab.steps, tab)}<details><summary class="muted">Every step (${tab.steps.length})</summary>${dayRows}</details>` : `<p class="empty">No steps yet.</p>`}
<h2 id="suggestions">Past next steps</h2>${decided.map((s) => suggestionCard(s, testerId, titles)).join("") || `<p class="empty">None decided yet.</p>`}`;
}

/** Kept for compatibility: a placeholder for stepLogSections consumers. */
export const stepLogSections = (): string => "";
