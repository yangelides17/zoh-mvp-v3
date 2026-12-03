/**
 * #261: the Schedule tab on a tester's console page.
 * Timeline of entries, situation brief, rules, needs, changelog.
 * All times shown in the tester's local time with weekday.
 */

import type { ScheduleEntry, PlannerBrief, Rule, RuleDefault, ScheduleNeed, MemoryChange, ScheduleEvent } from "../../db/schema.js";
import { esc } from "./shared.js";

export interface ScheduleTabData {
  entries: (ScheduleEntry & { events?: ScheduleEvent[]; sentText?: string; replyText?: string })[];
  brief?: PlannerBrief;
  pastBriefs: PlannerBrief[];
  rules: Rule[];
  defaults: RuleDefault[];
  needs: ScheduleNeed[];
  changelog: MemoryChange[];
  costUsd?: string;
  timeZone: string;
  /** #261 follow-up #3: moments the planner considered and rejected. */
  rejected?: { moment: string; reason: string }[];
  /** #261 follow-up #6: seeding failure banner. */
  seedError?: string;
  /** #261 follow-up #10: whether the planner is currently running for this tester. */
  plannerRunning?: boolean;
  /** #261 PR 2: shown when a "fire now" was blocked. */
  fireBlocked?: string;
}

/** Format a Date as "Mon Nov 30, 3:30 pm CT" in the tester's time zone. */
function localStamp(at: Date, tz: string): string {
  const dow = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(at);
  const date = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(at);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(at);
  const tzAbbr = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).format(at).split(" ").pop() ?? "";
  return `${dow} ${date}, ${time} ${tzAbbr}`;
}

export function scheduleTabHtml(data: ScheduleTabData, testerId: string): string {
  const tz = data.timeZone;
  const sections: string[] = [];

  // #261 PR 2: blocked fire-now banner
  if (data.fireBlocked) {
    sections.push(`<section class="card" style="background:#fef3c7;border-left:4px solid #d97706"><p><strong>Fire blocked:</strong> ${esc(data.fireBlocked)}</p></section>`);
  }

  // #261 follow-up #6: seeding failure banner
  if (data.seedError) {
    sections.push(`<section class="card" style="background:#fee2e2;border-left:4px solid #dc2626"><p><strong>Rule defaults failed to sync:</strong> ${esc(data.seedError)}; the planner is off.</p></section>`);
  }

  // Situation brief
  if (data.brief) {
    sections.push(`<section class="card">
<h3>Situation brief <small>(as of ${esc(localStamp(data.brief.at, tz))})</small></h3>
<p>${esc(data.brief.brief)}</p>
${data.brief.costUsd ? `<p class="meta">Cost: $${esc(data.brief.costUsd)}</p>` : ""}
${Object.keys(data.brief.refs).length > 0 ? `<details><summary>Refs</summary><pre>${esc(JSON.stringify(data.brief.refs, null, 2))}</pre></details>` : ""}
</section>`);
  }

  // #261 follow-up #3: moments the planner considered and rejected
  if (data.rejected && data.rejected.length > 0) {
    const rejRows = data.rejected.map((r) => `<tr><td>${esc(r.moment)}</td><td>${esc(r.reason)}</td></tr>`);
    sections.push(`<section class="card">
<h3>Considered and rejected</h3>
<table class="compact"><thead><tr><th>Moment</th><th>Why not</th></tr></thead>
<tbody>${rejRows.join("")}</tbody></table>
</section>`);
  }

  // Timeline of entries
  if (data.entries.length > 0) {
    const rows = data.entries.map((e) => {
      const statusClass = e.status === "pending" ? "warn" : e.status === "sent" ? "ok" : "";
      const fireBtn = e.status === "pending"
        ? `<form method="POST" action="/console/testers/${esc(testerId)}/schedule/fire/${esc(e.id)}" style="display:inline"><button type="submit" class="btn btn-sm">Fire now</button></form>`
        : "";
      // #261 PR 2: event timeline + sent text and reply.
      const timeline: string[] = [];
      if (e.events?.length) {
        for (const ev of e.events) {
          timeline.push(`<small>${esc(localStamp(ev.at, tz))}: ${esc(ev.kind)} — ${esc(ev.note ?? "")}</small>`);
        }
      }
      if (e.sentText) timeline.push(`<small><strong>Sent:</strong> ${esc(e.sentText)}</small>`);
      if (e.replyText) timeline.push(`<small><strong>Reply:</strong> ${esc(e.replyText)}</small>`);
      const details = timeline.length > 0
        ? `<details><summary>timeline</summary>${timeline.join("<br>")}</details>`
        : "";
      return `<tr class="${statusClass}">
<td style="white-space:nowrap">${esc(localStamp(e.dueAt, tz))}</td>
<td>${esc(e.status)}${fireBtn ? ` ${fireBtn}` : ""}</td>
<td>${esc(e.purpose)}</td>
<td>${esc(e.createdBy)}</td>
<td>${esc(e.why)}</td>
<td>${e.wrongIf ? esc(e.wrongIf) : ""}</td>
<td>${e.outcome ? esc(e.outcome) : ""}${details}</td>
</tr>`;
    });
    sections.push(`<section class="card">
<h3>Schedule entries</h3>
<table class="compact" style="table-layout:auto"><thead><tr><th>Due</th><th>Status</th><th>Purpose</th><th>By</th><th>Why</th><th>Wrong if</th><th>Outcome / Timeline</th></tr></thead>
<tbody>${rows.join("")}</tbody></table>
</section>`);
  } else {
    sections.push(`<section class="card"><h3>Schedule entries</h3><p class="meta">No entries yet. The planner creates them nightly.</p></section>`);
  }

  // Rules
  if (data.rules.length > 0) {
    const ruleRows = data.rules.map((r) => {
      const newerDefault = data.defaults.find((d) => d.id === r.defaultId && d.version > (r.defaultVersion ?? 0));
      return `<tr>
<td>${esc(r.title)}</td>
<td>${typeof r.days === "string" ? esc(r.days) : esc((r.days as string[]).join("/"))}</td>
<td>${esc(JSON.stringify(r.window))}</td>
<td>${r.required ? "yes" : "no"}</td>
<td>${r.active ? "yes" : "no"}</td>
<td>${r.customized ? "customized" : "default"}${newerDefault ? " <em>(newer default exists)</em>" : ""}</td>
</tr>`;
    });
    sections.push(`<section class="card">
<h3>Rules</h3>
<table class="compact"><thead><tr><th>Title</th><th>Days</th><th>Window</th><th>Required</th><th>Active</th><th>Source</th></tr></thead>
<tbody>${ruleRows.join("")}</tbody></table>
</section>`);
  }

  // Needs
  if (data.needs.length > 0) {
    const needRows = data.needs.map((n) => `<tr>
<td>${esc(n.date)}</td>
<td>${n.entryId ? `met (${esc(n.entryId.slice(0, 8))})` : n.declined ? `declined: ${esc(n.declined)}` : "open"}</td>
</tr>`);
    sections.push(`<section class="card">
<h3>Needs</h3>
<table class="compact"><thead><tr><th>Date</th><th>Status</th></tr></thead>
<tbody>${needRows.join("")}</tbody></table>
</section>`);
  }

  // Changelog
  if (data.changelog.length > 0) {
    const clRows = data.changelog.map((c) => `<tr>
<td>${esc(c.night)}</td>
<td>${esc(c.kind)}</td>
<td>${esc(c.summary)}</td>
</tr>`);
    sections.push(`<section class="card">
<h3>Last night's changelog</h3>
<table class="compact"><thead><tr><th>Night</th><th>Kind</th><th>Summary</th></tr></thead>
<tbody>${clRows.join("")}</tbody></table>
</section>`);
  }

  // Past briefs
  if (data.pastBriefs.length > 1) {
    sections.push(`<section class="card">
<h3>Past briefs</h3>
${data.pastBriefs.slice(1).map((b) => `<details><summary>${esc(localStamp(b.at, tz))}${b.costUsd ? ` ($${esc(b.costUsd)})` : ""}</summary><p>${esc(b.brief)}</p></details>`).join("")}
</section>`);
  }

  // Action buttons (#261 follow-up #10: running state)
  const btnLabel = data.plannerRunning ? "Running…" : "Run planner now";
  const btnDisabled = data.plannerRunning ? ' disabled' : "";
  sections.push(`<section class="card">
<h3>Actions</h3>
<form method="POST" action="/console/testers/${esc(testerId)}/schedule/run-planner" style="display:inline">
<button type="submit" class="btn"${btnDisabled}>${esc(btnLabel)}</button>
</form>
</section>`);

  return sections.join("\n");
}
