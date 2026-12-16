/**
 * #420: Accountability console view.
 *
 * Shows goal pages with commitments, milestones, rhythms, steps, judgments, logs,
 * and summary lines for the founders' console.
 */

import type {
  MemoryEntry,
  MemoryEntryAccountability,
  MemoryPage,
  Verdict,
} from "../../db/schema.js";
import type { GoalPageView, CommitmentView } from "../../memory/views.js";
import type { MilestoneView } from "../../memory/milestone-tools.js";
import { esc } from "./shared.js";

// ─── Verdict display ────────────────────────────────────────────────────

const VERDICT_LABELS: Record<Verdict, string> = {
  kept: "kept",
  partly_kept: "partly kept",
  missed: "missed",
  excused: "excused",
};

const VERDICT_COLORS: Record<Verdict, string> = {
  kept: "#2f6f4f",
  partly_kept: "#7a6a1f",
  missed: "#b33",
  excused: "#666",
};

function verdictChip(verdict: Verdict): string {
  return `<span class="chip" style="background:${VERDICT_COLORS[verdict]}22;color:${VERDICT_COLORS[verdict]}">${VERDICT_LABELS[verdict]}</span>`;
}

function statusChip(status: string): string {
  const colors: Record<string, string> = {
    open: "#2f6f4f", done: "#666", dropped: "#b33", active: "#2f6f4f", paused: "#7a6a1f",
  };
  const color = colors[status] ?? "#666";
  return `<span class="chip" style="background:${color}22;color:${color}">${esc(status)}</span>`;
}

// ─── Main render ────────────────────────────────────────────────────────

/** Render the accountability section for a tester's console page. */
export function accountabilityHtml(views: GoalPageView[]): string {
  if (views.length === 0) {
    return `<div class="card-body"><p class="muted">No goal pages yet.</p></div>`;
  }
  return views.map(goalPageHtml).join("\n");
}

function goalPageHtml(view: GoalPageView): string {
  const { page, commitments, rhythms, steps, logs, summaryLines, patterns, stallSignals } = view;

  const summaryParts: string[] = [];
  if (summaryLines.adherence) summaryParts.push(esc(summaryLines.adherence));
  if (summaryLines.progress) summaryParts.push(esc(summaryLines.progress));
  const summaryLine = summaryParts.length > 0
    ? `<div class="muted" style="margin:4px 0">${summaryParts.join(" · ")}</div>`
    : "";

  const stallHtml = stallSignals.length > 0
    ? stallSignals.map((s) => `<div class="warn" style="margin:4px 0">Stall: ${s.daysSinceProgress} days without progress</div>`).join("")
    : "";

  const patternWarnings: string[] = [];
  if (patterns.excused7d > 3) patternWarnings.push(`${patterns.excused7d} excused in 7 days`);
  if (patterns.missRunLength >= 3) patternWarnings.push(`${patterns.missRunLength} misses in a row`);
  if (patterns.constraintBreaks > 0) patternWarnings.push(`${patterns.constraintBreaks} constraint breaks`);
  const patternHtml = patternWarnings.length > 0
    ? `<div class="warn" style="margin:4px 0">Patterns: ${esc(patternWarnings.join(", "))}</div>`
    : "";

  return `<details open><summary><strong>${esc(page.title)}</strong> ${statusChip(page.status)} <span class="muted">${commitments.length} commitment${commitments.length !== 1 ? "s" : ""}</span></summary>
<div class="card-body">
  ${summaryLine}${stallHtml}${patternHtml}
  ${commitments.map(commitmentHtml).join("\n")}
  ${rhythms.length > 0 ? rhythmsHtml(rhythms) : ""}
  ${steps.length > 0 ? stepsHtml(steps) : ""}
  ${logs.length > 0 ? logsHtml(logs) : ""}
</div></details>`;
}

// ─── Commitments ────────────────────────────────────────────────────────

function commitmentHtml(c: CommitmentView): string {
  const quotedYes = c.detail.quotedYes
    ? `<div class="muted" style="margin-left:16px;font-style:italic">"${esc(c.detail.quotedYes)}"</div>`
    : "";

  const endedInfo = c.detail.endedReason
    ? ` <span class="muted">(${esc(c.detail.endedReason)})</span>`
    : "";

  // #442: route-at-risk flag
  const riskBanner = c.detail.riskSince
    ? `<div style="margin-left:16px;padding:4px 8px;background:#fff3cd;border-left:3px solid #ffc107;margin-top:4px"><strong>⚠ Route at risk</strong> since ${esc(c.detail.riskSince)}${c.detail.riskReason ? `: ${esc(c.detail.riskReason)}` : ""}</div>`
    : "";

  const milestoneList = c.milestones.length > 0
    ? `<div style="margin-left:16px">${c.milestones.map(milestoneHtml).join("")}</div>`
    : "";

  return `<div style="margin:8px 0;padding:8px;border-left:3px solid #ccc">
  <strong>${esc(c.label)}</strong> ${statusChip(c.entry.status)}${endedInfo}
  <div>${esc(c.entry.text)}</div>
  ${quotedYes}
  ${riskBanner}
  <div class="muted" style="font-size:0.85em">v${c.detail.routeVersion ?? 0}</div>
  ${milestoneList}
</div>`;
}

function milestoneHtml(m: MilestoneView): string {
  const status = m.entry.status;
  const measure = m.detail.measureType
    ? ` <span class="muted">(${esc(m.detail.measureType)}: ${esc(m.detail.measureLabel ?? "")} ${esc(m.detail.measureAmount ?? "")}${m.detail.measureDirection ? " " + esc(m.detail.measureDirection) : ""})</span>`
    : "";

  const date = m.detail.byDate
    ? ` <span class="muted">by ${esc(m.detail.byDate)}</span>`
    : m.detail.fromDate
      ? ` <span class="muted">${esc(m.detail.fromDate)}–${esc(m.detail.toDate ?? "")}</span>`
      : "";

  const finalBadge = m.detail.isFinal ? ` <span class="chip" style="background:#f0e0ff;color:#6a3d9a">final</span>` : "";

  const closedInfo = m.detail.closedOn ? ` <span class="muted">closed ${esc(m.detail.closedOn)}</span>` : "";
  const dropInfo = m.detail.dropReason ? ` <span class="muted">dropped: ${esc(m.detail.dropReason)}</span>` : "";

  return `<div style="margin:4px 0">
  <strong>${esc(m.label)}</strong> ${statusChip(status)} ${esc(m.entry.text)}${measure}${date}${finalBadge}${closedInfo}${dropInfo}
</div>`;
}

// ─── Rhythms ────────────────────────────────────────────────────────────

function rhythmsHtml(rhythms: { entry: MemoryEntry; detail: MemoryEntryAccountability }[]): string {
  const items = rhythms.map((r) => {
    const until = r.detail.untilDate ? ` <span class="muted">until ${esc(r.detail.untilDate)}</span>` : "";
    const streak = r.detail.streakChoice ? ` <span class="muted">streak: ${esc(r.detail.streakChoice)}</span>` : "";
    return `<div style="margin:4px 0">${statusChip(r.entry.status)} ${esc(r.entry.text)}${until}${streak}</div>`;
  });
  return `<details><summary class="muted">Rhythms (${rhythms.length})</summary><div style="margin-left:16px">${items.join("")}</div></details>`;
}

// ─── Steps ──────────────────────────────────────────────────────────────

function stepsHtml(steps: { entry: MemoryEntry; detail: MemoryEntryAccountability }[]): string {
  const items = steps.slice(0, 14).map((s) => {
    const when = s.entry.when ? ` <span class="muted">${esc(s.entry.when)}</span>` : "";
    const period = s.detail.period ? ` <span class="muted">(${esc(s.detail.period)})</span>` : "";
    return `<div style="margin:4px 0">${when}${period} ${esc(s.entry.text)}</div>`;
  });
  const more = steps.length > 14 ? `<div class="muted">+ ${steps.length - 14} more</div>` : "";
  return `<details><summary class="muted">Steps (${steps.length})</summary><div style="margin-left:16px">${items.join("")}${more}</div></details>`;
}

// ─── Logs ────────────────────────────────────────────────────────────────

function logsHtml(logs: { entry: MemoryEntry; detail: MemoryEntryAccountability }[]): string {
  const items = logs.slice(0, 14).map((l) => {
    const when = l.entry.when ? ` <span class="muted">${esc(l.entry.when)}</span>` : "";
    const amount = l.detail.amountLabel ? ` <strong>${esc(l.detail.amountValue ?? "")} ${esc(l.detail.amountLabel)}</strong>` : "";
    const asOf = l.detail.logAsOf ? ` <span class="muted">(as of ${esc(l.detail.logAsOf)})</span>` : "";
    return `<div style="margin:4px 0">${when} ${esc(l.entry.text)}${amount}${asOf}</div>`;
  });
  const more = logs.length > 14 ? `<div class="muted">+ ${logs.length - 14} more</div>` : "";
  return `<details><summary class="muted">Logs (${logs.length})</summary><div style="margin-left:16px">${items.join("")}${more}</div></details>`;
}
