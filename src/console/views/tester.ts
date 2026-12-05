import { aheadBy } from "../../testers/clock.js";
import { maskNumber } from "../../pipeline/inbound.js";
import type { GoalView, TesterHeader } from "../data.js";
import { NAME_MAX } from "../../testers/testers.js";
import { layout } from "./layout.js";
import { esc, hitRatePct, initials, phaseLabel } from "./shared.js";

/**
 * A tester's page (#63), laid out as in #106: a tab rail (closed to icons until opened; along the
 * bottom on a phone), then one slim header line whose More holds the focus and settings, then the tab.
 */

/** "onboarding" shows only while onboarding is open (`TesterHeader.onboarding`). */
export const TABS = ["onboarding", "console", "texts", "memory", "artifacts", "progress", "schedule"] as const;
export type Tab = (typeof TABS)[number];
const TAB_LABELS: Record<Tab, string> = { onboarding: "Onboarding", console: "Console", texts: "Texts", memory: "Memory", artifacts: "Artifacts", progress: "Progress", schedule: "Schedule" };

const ICON = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const TAB_ICONS: Record<Tab, string> = {
  onboarding: ICON(`<path d="M15 10l5-3v10l-5-3z"/><rect x="3" y="6" width="12" height="12" rx="2"/>`),
  console: ICON(`<path d="M4 5h16v11H9l-5 4z"/>`),
  texts: ICON(`<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>`),
  memory: ICON(`<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>`),
  // #324: a picture frame (a photo with a hill and a sun).
  artifacts: ICON(`<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M21 16l-5-5-9 9"/>`),
  progress: ICON(`<path d="M4 19h16M7 16v-4M12 16V7M17 16v-6"/>`),
  schedule: ICON(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4V2M15 4V2"/>`),
};

/** The tab asked for; with none (or Onboarding once it's closed), Onboarding while it's open, else Console. */
export function asTab(value: unknown, onboarding: boolean): Tab {
  if (value === "onboarding" || !(TABS as readonly unknown[]).includes(value)) return onboarding ? "onboarding" : "console";
  return value as Tab;
}

/** "Focus: … · Category: …" (#181): the two never stand in for each other. */
function goalLine(v: GoalView, label: string, extra = ""): string {
  return `<div>${label}: <strong>${esc(v.focus)}</strong> · <span class="muted">Category: ${esc(v.category)}${extra}</span></div>`;
}

function headerHtml(h: TesterHeader): string {
  const t = h.tester;
  const focus = h.goals.find((g) => g.goal.role === "focus");
  const maintenance = h.goals.filter((g) => g.goal.role === "maintenance");
  const paused = h.pause && `paused${h.pause.until ? ` until ${h.pause.until}` : ""}`;
  const clockLabel = t.clockOffsetMs
    ? t.clockOffsetMs > 0 ? `⏩ test clock +${aheadBy(t.clockOffsetMs)}` : `⏪ clock ${aheadBy(-t.clockOffsetMs)} behind`
    : undefined;
  const status = [
    t.scenario && "synthetic",
    t.stoppedAt && "stopped",
    paused,
    t.autoTextsPausedAt && "automatic texts paused",
    t.loadedCheckpoint && `📌 ${t.loadedCheckpoint}`,
    clockLabel,
  ].filter(Boolean);
  const stats = focus
    ? `<span class="minis"><span class="mini"><b>🔥 ${focus.current?.length ?? 0}</b> streak</span><span class="mini"><b>${esc(hitRatePct(focus))}</b> hit rate${focus.hitRate.closed ? ` (${focus.hitRate.done}/${focus.hitRate.closed})` : ""}</span></span>`
    : "";
  const more = [
    focus ? goalLine(focus, "Focus") : `<div class="muted">No focus goal yet</div>`,
    ...maintenance.map((m) => goalLine(m, "Also keeping up", ` · ${m.current?.length ?? 0} day streak (maintenance)`)),
    `<div class="muted">${esc(t.timeZone)} · quiet ${esc(t.quietHoursStart)} to ${esc(t.quietHoursEnd)}</div>`,
    // The same name the coach saves (save_name) and reads, so a founder's fix reaches ZOH too.
    `<form class="row" method="post" action="/console/testers/${esc(t.id)}/name"><input name="name" value="${esc(t.name ?? "")}" maxlength="${NAME_MAX}" placeholder="Their first name" aria-label="Name" required><button class="small">Save name</button></form>`,
  ].join("");
  return `<details class="card hdr"><summary><span class="avatar">${esc(initials(t.name))}</span><h1>${esc(t.name ?? "Unnamed")}</h1>
<span class="chip">${esc(phaseLabel(t.phase))}</span>${status.map((s) => `<span class="chip${s === "synthetic" ? "" : " warn"}">${esc(s)}</span>`).join("")}<span class="muted">${esc(maskNumber(t.phone))}</span>
${stats}<span class="more-label muted">More</span></summary><div class="hdr-more">${more}</div></details>`;
}

export function testerView(h: TesterHeader, tab: Tab, content: string, name: string, notice?: string): string {
  const t = h.tester;
  const waiting = h.alertsWaiting + h.suggestionsWaiting + h.draftsWaiting;
  const shown = TABS.filter((k) => k !== "onboarding" || h.onboarding);
  const tabs = shown.map(
    (k) =>
      `<a href="/console/testers/${esc(t.id)}?tab=${k}"${k === tab ? ` class="on" aria-current="page"` : ""} title="${TAB_LABELS[k]}">${TAB_ICONS[k]}<span class="tlabel">${TAB_LABELS[k]}</span>${k === "console" && waiting ? ` <span class="badge">${waiting}</span>` : ""}</a>`,
  ).join("");
  // Closed until the page script opens it (a founder's choice, kept per device), so it never flashes open.
  const rail = `<nav class="rail closed" aria-label="Tabs"><button type="button" class="rail-toggle" aria-label="Show tab names" aria-expanded="false" hidden>»</button>${tabs}</nav>`;
  const body = `<div class="tester-page" data-tester="${esc(t.id)}" data-tab="${tab}" data-tabs="${shown.join(",")}">${rail}<div class="tester-main">${notice ? `<div class="card warn">${esc(notice)}</div>` : ""}
${headerHtml(h)}${content}</div></div>`;
  return layout(t.name ?? "Tester", body, { name, wide: true });
}
