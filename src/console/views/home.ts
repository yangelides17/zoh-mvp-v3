import type { ConsoleMessage } from "../../db/schema.js";
import { messageTime } from "../../memory/helpers.js";
import { maskNumber } from "../../pipeline/inbound.js";
import type { TesterRow } from "../data.js";
import { layout } from "./layout.js";
import { ago, alertCard, esc, hitRateText, initials, phaseLabel, streakText } from "./shared.js";

/** The home page (#63): a card per tester, the ones needing a look first, then alerts across everyone. */
/** `waiting`: ids of next steps still waiting for a decision (#69: their alerts point to it instead of Seen). */
export function listPage(rows: TesterRow[], alerts: ConsoleMessage[], name: string, now = new Date(), waiting: Set<string> = new Set()): string {
  const byId = new Map(rows.map((r) => [r.tester.id, r.tester]));
  const testersHtml = rows
    .map((r) => {
      const t = r.tester;
      const badge = r.alertsWaiting + r.suggestionsWaiting + r.draftsWaiting;
      const maint = r.maintenance.map((m) => `<span class="chip">${esc(m.focus)} <span class="muted">· ${esc(m.category)}</span> · ${m.current?.length ?? 0}</span>`).join(" ");
      const last = r.lastText
        ? `<span>${r.lastText.direction === "inbound" ? "" : "ZOH: "}${esc((r.lastText.content || "(photo or voice note)").slice(0, 120))}</span>`
        : `<span>No texts yet</span>`;
      const status = [t.scenario && "synthetic", t.stoppedAt && "stopped", t.autoTextsPausedAt && "auto texts paused"].filter(Boolean).map((s) => `<span class="chip${s === "synthetic" ? "" : " warn"}">${esc(s)}</span>`).join("");
      return `<a class="tester" href="/console/testers/${esc(t.id)}"><div class="card"><div class="row" style="flex-wrap:nowrap;align-items:flex-start;gap:12px">
<div class="avatar">${esc(initials(t.name))}</div>
<div style="flex:1;min-width:0">
<div class="row spread"><div class="row"><strong style="font-size:16px">${esc(t.name ?? "Unnamed")}</strong><span class="chip">${esc(phaseLabel(t.phase))}</span>${status}</div><div class="row">${r.lastText ? `<span class="muted">${esc(ago(messageTime(r.lastText), now))}</span>` : ""}${badge ? `<span class="badge" title="${r.alertsWaiting} alert${r.alertsWaiting === 1 ? "" : "s"}, ${r.suggestionsWaiting} more next step${r.suggestionsWaiting === 1 ? "" : "s"} waiting, ${r.draftsWaiting} draft${r.draftsWaiting === 1 ? "" : "s"} to confirm">${badge}</span>` : ""}</div></div>
<div style="margin:2px 0">${r.focus ? `${esc(r.focus.focus)} <span class="muted">· ${esc(r.focus.category)}</span> · 🔥 ${r.focus.current?.length ?? 0} · <span class="muted">streak ${esc(streakText(r.focus.current))} · hit rate ${esc(hitRateText(r.focus))}</span>` : `<span class="muted">No focus goal yet</span>`}</div>
${maint ? `<div class="row" style="margin:4px 0">${maint}</div>` : ""}<div class="preview">${last}</div>
<div class="muted">${esc(maskNumber(t.phone))}${r.alertsWaiting ? ` · ${r.alertsWaiting} alert${r.alertsWaiting === 1 ? "" : "s"}` : ""}</div></div></div></div></a>`;
    })
    .join("");
  const alertsHtml = alerts.length
    ? alerts.map((a) => alertCard(a, a.testerId, { testerName: byId.get(a.testerId)?.name ?? "Unnamed", decisionWaiting: Boolean(a.suggestionId && waiting.has(a.suggestionId)) })).join("")
    : `<p class="empty">Nothing waiting.</p>`;
  return layout(
    "ZOH console",
    `<h1>Testers</h1>${testersHtml || `<p class="empty">No testers yet.</p>`}<h2>Alerts waiting</h2>${alertsHtml}`,
    { name },
  );
}
