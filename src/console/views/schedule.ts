/**
 * The Schedule tab on a tester's console page (#261, laid out for reading in #379).
 * What goes out next, then today forward by day with one line per entry (the rest behind a click),
 * earlier days folded, and everything else folded under "Behind the schedule".
 * All times are in the tester's time zone, named once.
 */

import type { ScheduleEntry, PlannerBrief, Rule, RuleDefault, ScheduleNeed, MemoryChange, ScheduleEvent } from "../../db/schema.js";
import { localDate } from "../../coach/state.js";
import { addDays } from "../../time.js";
import { capital, esc, unsentLabel } from "./shared.js";

type TabEntry = ScheduleEntry & { events?: ScheduleEvent[]; sentText?: string; sentStatus?: string | null; replyText?: string };

export interface ScheduleTabData {
  entries: TabEntry[];
  brief?: PlannerBrief;
  pastBriefs: PlannerBrief[];
  rules: Rule[];
  defaults: RuleDefault[];
  needs: ScheduleNeed[];
  changelog: MemoryChange[];
  costUsd?: string;
  timeZone: string;
  /** The tester's clock: where "today" starts and how long until the next text. */
  now: Date;
  /** #261 follow-up #3: moments the planner considered and rejected. */
  rejected?: { moment: string; reason: string }[];
  /** #261 follow-up #6: seeding failure banner. */
  seedError?: string;
  /** #261 follow-up #10: whether the planner is currently running for this tester. */
  plannerRunning?: boolean;
}

const part = (at: Date, tz: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: tz, ...options }).format(at);
/** "6:30 pm" */
const localTime = (at: Date, tz: string) => part(at, tz, { hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();
/** "Tue Dec 8" */
const localDay = (at: Date, tz: string) => `${part(at, tz, { weekday: "short" })} ${part(at, tz, { month: "short", day: "numeric" })}`;
/** "Tue Dec 8, 6:30 pm" */
const localStamp = (at: Date, tz: string) => `${localDay(at, tz)}, ${localTime(at, tz)}`;
/** "EST" */
const zoneName = (at: Date, tz: string) => part(at, tz, { timeZoneName: "short" }).split(" ").pop() ?? tz;

/** Text cut at the last whole word within `max` characters, with "…"; shorter text comes back whole. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1).replace(/\s+\S*$/, "");
  return `${cut.length <= max ? cut : text.slice(0, max)}…`;
}

/** What the Show buttons filter by, and the chip each status wears. "claimed" is an entry mid-send. */
const GROUPS = [["pending", "Pending"], ["sent", "Sent"], ["notsent", "Didn’t send"], ["cancelled", "Cancelled"]] as const;
type Group = (typeof GROUPS)[number][0];
const STATUS: Record<ScheduleEntry["status"], { group: Group; label: string }> = {
  pending: { group: "pending", label: "Pending" },
  claimed: { group: "pending", label: "Sending" },
  sent: { group: "sent", label: "Sent" },
  cancelled: { group: "cancelled", label: "Cancelled" },
  skipped: { group: "notsent", label: "Skipped" },
  missed: { group: "notsent", label: "Missed" },
  failed: { group: "notsent", label: "Failed" },
};

const STYLE = `<style>
.sch-next { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; justify-content: space-between; }
.sch-next-line { font-family: var(--serif); font-weight: 600; font-size: 20px; line-height: 1.3; }
.sch-head { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; margin-top: 22px; }
.sch-head h3, .sch-behind-head { margin: 0; }
.sch-shows { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.sch-shows button { border-radius: 999px; font-size: 13px; }
.sch-shows button[aria-pressed="true"] { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.sch-day { padding: 0; overflow: hidden; }
.sch-dayhead { display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: baseline; padding: 10px 16px 8px; }
.sch-row { border-top: 1px solid var(--line); }
.sch-row > summary { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; padding: 10px 16px; min-height: 44px; box-sizing: border-box; list-style: none; }
.sch-row > summary::-webkit-details-marker { display: none; }
.sch-row[open] > summary, .sch-more { background: var(--soft); }
.sch-time { flex: 0 0 68px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }
.sch-chip { flex: 0 0 84px; }
.sch-chip .chip { border: 1px solid transparent; }
.sch-row[data-g="pending"] .chip { background: var(--card); border-color: var(--fg); }
.sch-row[data-g="sent"] .chip { background: var(--accent); color: var(--accent-fg); }
.sch-row[data-g="notsent"] .chip { background: var(--warn-soft); color: var(--warn); }
.sch-row[data-g="cancelled"] .chip { background: var(--soft); color: var(--muted); border-color: var(--line); }
.sch-title { flex: 1 1 240px; min-width: 0; }
.sch-row[data-g="cancelled"] .sch-title { color: var(--muted); text-decoration: line-through; }
.sch-more { padding: 2px 16px 14px; display: grid; gap: 8px; font-size: 14px; }
.sch-field { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.sch-field > span:first-child { flex: 0 0 84px; color: var(--muted); font-size: 12px; padding-top: 2px; }
.sch-field > span:last-child { flex: 1 1 240px; min-width: 0; }
.sch-earlier { margin-top: 12px; }
.sch-earlier > summary { background: var(--soft); border: 1px solid var(--line); border-radius: 12px; padding: 10px 14px; min-height: 44px; box-sizing: border-box; }
.sch-behind { padding: 4px 16px; }
.sch-behind > details { padding: 10px 0; border-top: 1px solid var(--line); }
.sch-behind > details:first-child { border-top: 0; }
.sch-behind .scroll { overflow-x: auto; }
@media (max-width: 640px) { .sch-title { order: 3; flex-basis: 100%; } .sch-by { margin-left: auto; } }
</style>`;

/** The Show buttons: hide or show rows by status, and a day left with no rows. Resets on reload. */
const SCRIPT = `<script>(function(){
  var root = document.getElementById("sch-entries"); if (!root) return;
  root.querySelectorAll("button[data-show]").forEach(function (b) {
    b.addEventListener("click", function () {
      var on = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(on));
      root.querySelectorAll('.sch-row[data-g="' + b.dataset.show + '"]').forEach(function (r) { r.hidden = !on; });
      root.querySelectorAll(".sch-day").forEach(function (d) { d.hidden = !d.querySelector(".sch-row:not([hidden])"); });
    });
  });
})();</script>`;

const field = (label: string, value: string | null | undefined, strong = false) =>
  value ? `<div class="sch-field"><span>${esc(label)}</span><span>${strong ? `<strong>${esc(value)}</strong>` : esc(value)}</span></div>` : "";

function rowHtml(e: TabEntry, tz: string): string {
  const { group, label } = STATUS[e.status];
  const history = (e.events ?? []).map((ev) => `${esc(localStamp(ev.at, tz))} · ${esc(ev.kind)}${ev.note ? ` · ${esc(ev.note)}` : ""}`).join("<br>");
  return `<details class="sch-row" data-g="${group}">
<summary><span class="sch-time">${esc(localTime(e.dueAt, tz))}</span><span class="sch-chip"><span class="chip">${label}</span></span><span class="sch-title">${esc(cutAtWord(e.purpose, 50))}</span><span class="muted sch-by">${e.testerAsked ? "user" : esc(e.createdBy)}</span></summary>
<div class="sch-more">
${field("Outcome", e.outcome, true)}
${field("Purpose", e.purpose)}
${field("Why", e.why)}
${field("Wrong if", e.wrongIf)}
${e.sentText ? field(capital(unsentLabel(e.sentStatus) ?? "text sent"), e.sentText) : field("Exact text", e.exactText)}
${field("Reply", e.replyText)}
${history ? `<div class="sch-field"><span>History</span><span class="muted">${history}</span></div>` : ""}
</div>
</details>`;
}

/** Entries as one card per local day, in the order given. */
function daysHtml(entries: TabEntry[], tz: string, today: string): string {
  const days = new Map<string, TabEntry[]>();
  for (const e of entries) {
    const date = localDate(e.dueAt, tz);
    days.set(date, [...(days.get(date) ?? []), e]);
  }
  const names: Record<string, string> = { [today]: "Today", [addDays(today, 1)]: "Tomorrow", [addDays(today, -1)]: "Yesterday" };
  return [...days].map(([date, list]) => {
    const at = list[0]!.dueAt;
    return `<div class="card sch-day">
<div class="sch-dayhead"><strong>${names[date] ?? esc(part(at, tz, { weekday: "long" }))}</strong><span class="muted">${esc(names[date] ? localDay(at, tz) : part(at, tz, { month: "short", day: "numeric" }))}</span></div>
${list.map((e) => rowHtml(e, tz)).join("\n")}
</div>`;
  }).join("\n");
}

/** "in 12 min", "in 2 h 10 min", "in 3 days"; "due now" once its time has come. */
function until(at: Date, now: Date): string {
  const mins = Math.round((at.getTime() - now.getTime()) / 60_000);
  if (mins <= 0) return "due now";
  if (mins < 60) return `in ${mins} min`;
  if (mins < 24 * 60) return `in ${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ""}`;
  const days = Math.round(mins / (24 * 60));
  return `in ${days} day${days === 1 ? "" : "s"}`;
}

/** A rule's window bound in words: a clock time, or where it sits against the day. */
function bound(raw: string): string {
  const clock = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (clock) {
    const h = Number(clock[1]);
    return `${h % 12 || 12}:${clock[2]} ${h < 12 ? "am" : "pm"}`;
  }
  const step = /^step_(minus|plus)_(\d+)$/.exec(raw);
  if (step) return `${step[2]} min ${step[1] === "minus" ? "before" : "after"} the step`;
  return raw === "step" ? "the step" : raw.replace(/_/g, " ");
}

/** "6:00–7:00 pm" for two clock times, "wake to 60 min before the step" otherwise. */
function windowText(w: { from: string; to: string }): string {
  const [from, to] = [bound(w.from), bound(w.to)];
  const clock = /^\d/;
  if (!clock.test(from) || !clock.test(to)) return `${from} to ${to}`;
  return from.slice(-2) === to.slice(-2) ? `${from.slice(0, -3)}–${to}` : `${from}–${to}`;
}

const fold = (title: string, summary: string, body: string) =>
  `<details><summary><strong>${esc(title)}</strong> <span class="muted">· ${esc(summary)}</span></summary>${body}</details>`;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `checkpoints`: the checkpoint sections' HTML (#345), shown last under "Behind the schedule". */
export function scheduleTabHtml(data: ScheduleTabData, testerId: string, checkpoints = ""): string {
  const tz = data.timeZone;
  const { now } = data;
  const today = localDate(now, tz);
  const sections: string[] = [STYLE];

  // #261 follow-up #6: seeding failure banner
  if (data.seedError) {
    sections.push(`<section class="card" style="background:#fee2e2;border-left:4px solid #dc2626"><p><strong>Rule defaults failed to sync:</strong> ${esc(data.seedError)}; the planner is off.</p></section>`);
  }

  // Next text, and the planner button (#261 follow-up #10: running state)
  const pending = data.entries.filter((e) => STATUS[e.status].group === "pending");
  const next = pending[0];
  const nextDate = next && localDate(next.dueAt, tz);
  const nextDay = nextDate === today ? "Today" : nextDate === addDays(today, 1) ? "Tomorrow" : next ? `${localDay(next.dueAt, tz)},` : "";
  sections.push(`<section class="card sch-next">
<div><div class="muted">Next text</div>
${next
    ? `<div class="sch-next-line">${esc(`${nextDay} ${localTime(next.dueAt, tz)} · ${cutAtWord(next.purpose, 50)}`)}</div>
<div class="muted">${esc(until(next.dueAt, now))} · ${pending.length} pending</div>`
    : `<div class="sch-next-line">Nothing pending</div>`}
</div>
<form method="POST" action="/console/testers/${esc(testerId)}/schedule/run-planner">
<button type="submit"${data.plannerRunning ? " disabled" : ""}>${data.plannerRunning ? "Running…" : "Run planner now"}</button>
</form>
</section>`);

  // Situation brief: its first lines, the rest behind a click
  if (data.brief) {
    const { brief, costUsd, refs, at } = data.brief;
    const short = cutAtWord(brief, 220);
    const more = [
      short === brief ? "" : `<p>${esc(brief)}</p>`,
      costUsd ? `<p class="muted">Cost: $${esc(costUsd)}</p>` : "",
      Object.keys(refs).length > 0 ? `<pre>${esc(JSON.stringify(refs, null, 2))}</pre>` : "",
    ].join("");
    sections.push(`<section class="card">
<h3>Situation brief <small class="muted">as of ${esc(localStamp(at, tz))}</small></h3>
<p>${esc(short)}</p>
${more ? `<details><summary class="muted">${short === brief ? "Details" : "Show full brief"}</summary>${more}</details>` : ""}
</section>`);
  }

  // Entries: today forward by day, earlier days folded (newest first)
  const upcoming = data.entries.filter((e) => localDate(e.dueAt, tz) >= today);
  const earlier = data.entries.filter((e) => localDate(e.dueAt, tz) < today).reverse();
  const inGroup = (list: TabEntry[], group: Group) => list.filter((e) => STATUS[e.status].group === group).length;
  const shows = GROUPS.map(([group, label]) =>
    `<button type="button" class="small" data-show="${group}" aria-pressed="true">${label} ${inGroup(data.entries, group)}</button>`).join("");
  const earlierCounts = GROUPS.map(([group, label]) => [inGroup(earlier, group), label.toLowerCase()] as const)
    .filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join(" · ");
  sections.push(`<section id="sch-entries">
<div class="sch-head"><h3>Schedule entries <small class="muted">times in ${esc(zoneName(now, tz))}</small></h3>
${data.entries.length > 0 ? `<div class="sch-shows"><span class="muted">Show</span>${shows}</div>` : ""}</div>
${data.entries.length === 0 ? `<p class="muted">No entries yet. The planner creates them nightly.</p>` : ""}
${data.entries.length > 0 && upcoming.length === 0 ? `<p class="muted">Nothing from today forward.</p>` : ""}
${daysHtml(upcoming, tz, today)}
${earlier.length > 0 ? `<details class="sch-earlier"><summary><strong>Earlier</strong> <span class="muted">last 7 days · ${esc(earlierCounts)}</span></summary>
${daysHtml(earlier, tz, today)}
</details>` : ""}
</section>`);

  // Behind the schedule: everything else, folded with a one-line summary each
  const behind: string[] = [];
  if (data.rules.length > 0) {
    const ruleRows = data.rules.map((r) => {
      const newerDefault = data.defaults.some((d) => d.id === r.defaultId && d.version > (r.defaultVersion ?? 0));
      const notes = [r.required ? "Required" : "Optional", r.customized ? "customized" : "default", newerDefault ? "newer default exists" : "", r.active ? "" : "off"].filter(Boolean).join(" · ");
      return `<tr><td>${esc(r.title)}</td><td>${esc(typeof r.days === "string" ? r.days.replace(/_/g, " ") : r.days.join("/"))}</td><td>${esc(windowText(r.window))}</td><td>${esc(notes)}</td></tr>`;
    });
    const custom = data.rules.filter((r) => r.customized).length;
    behind.push(fold("Rules", `${data.rules.filter((r) => r.active).length} active${custom ? `, ${custom} customized` : ""}`,
      `<div class="scroll"><table><thead><tr><th>Rule</th><th>Days</th><th>Window</th><th>Notes</th></tr></thead><tbody>${ruleRows.join("")}</tbody></table></div>`));
  }
  // #261 follow-up #3: moments the planner considered and rejected
  if (data.rejected && data.rejected.length > 0) {
    behind.push(fold("Considered and rejected", count(data.rejected.length, "moment"),
      data.rejected.map((r) => `<p><strong>${esc(r.moment)}</strong>: ${esc(r.reason)}</p>`).join("")));
  }
  if (data.needs.length > 0) {
    const met = data.needs.filter((n) => n.entryId).length;
    const declined = data.needs.filter((n) => !n.entryId && n.declined).length;
    behind.push(fold("Needs", `${met} met, ${data.needs.length - met - declined} open, ${declined} declined`,
      data.needs.map((n) => `<p>${esc(n.date)} · ${n.entryId ? `met (${esc(n.entryId.slice(0, 8))})` : n.declined ? `declined: ${esc(n.declined)}` : "open"}</p>`).join("")));
  }
  if (data.changelog.length > 0) {
    behind.push(fold("Last night’s changelog", count(data.changelog.length, "change"),
      data.changelog.map((c) => `<p><strong>${esc(c.kind)}</strong> ${esc(c.summary)}</p>`).join("")));
  }
  if (data.pastBriefs.length > 1) {
    const past = data.pastBriefs.slice(1);
    behind.push(fold("Past briefs", `${past.length} earlier`,
      past.map((b) => `<p><strong>${esc(localStamp(b.at, tz))}${b.costUsd ? ` ($${esc(b.costUsd)})` : ""}</strong><br>${esc(b.brief)}</p>`).join("")));
  }
  if (behind.length > 0 || checkpoints) {
    sections.push(`<section>
<h3 class="sch-behind-head">Behind the schedule</h3>
<div class="card sch-behind">${behind.join("\n")}${checkpoints}</div>
</section>`);
  }

  sections.push(SCRIPT);
  return sections.join("\n");
}
