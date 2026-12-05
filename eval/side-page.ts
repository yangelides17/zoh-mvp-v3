/**
 * The side-by-side page (#310): for each case, what it's about, then old and new ZOH in two columns, what each side
 * saved, and a verdict slot that /review fills in from Yanni's better / same / worse. No grades, no scores.
 */
import type { Played } from "./play.js";
import type { ConversationResult, TranscriptLine } from "./types.js";

export interface SidePair {
  feature: string;
  id: string;
  title: string;
  /** The case's `shouldHaveHappened`: what to look at. */
  about: string;
  old: Played;
  new: Played;
  /** #312: more columns of the branch's code with other settings (`--also`), labelled. */
  also?: { label: string; played: Played }[];
}

export interface SidePageInput {
  branch: string;
  /** #312: what each `--also` column changes, for the header. */
  also?: string[];
  oldRef: string;
  createdAt: Date;
  costUsd: number;
  pairs: SidePair[];
}

/**
 * #261 PR 2 (#305) wires an echo in place of the wake-up agent in the eval: ZOH-started texts read "nudge: <purpose>",
 * not the coach's words, until the real wake-up is wired back in.
 */
export const PLACEHOLDER = /^nudge: /;

/** Where /review writes the verdict for a case: `<!-- verdict:<feature>/<id> -->…<!-- /verdict -->`. */
export function verdictMarker(feature: string, id: string): string {
  return `<!-- verdict:${feature}/${id} -->`;
}

export function renderSidePage(input: SidePageInput): string {
  const cases = input.pairs.map(renderPair).join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Side by side: ${esc(input.branch)}</title>
<style>
  body { font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: #f6f6f4; color: #1d1d1f; }
  header, section { max-width: 1200px; margin: 0 auto 28px; }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 0 0 4px; }
  .meta, .about { color: #555; } .about { margin: 0 0 12px; }
  section { background: #fff; border-radius: 10px; padding: 18px; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .cols { display: grid; grid-auto-columns: 1fr; grid-auto-flow: column; gap: 16px; }
  .col h3 { font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: #777; margin: 0 0 8px; }
  .line { margin: 6px 0; padding: 7px 10px; border-radius: 12px; max-width: 92%; white-space: pre-wrap; }
  .tester { background: #e9e9eb; } .zoh { background: #dcecff; margin-left: auto; } .founder, .lookup { background: #f4efe3; font-size: 13px; }
  .started { border-left: 3px solid #4a8ef0; }
  .time { font-size: 11px; color: #888; display: block; }
  .flag { background: #fff3cd; color: #6b5200; border-radius: 6px; padding: 6px 10px; margin: 8px 0; font-size: 13px; }
  .broken { background: #fde2e1; color: #7a1d17; }
  details { margin-top: 10px; font-size: 13px; } pre { white-space: pre-wrap; background: #f6f6f4; padding: 8px; border-radius: 6px; }
  .verdict { margin-top: 14px; padding-top: 10px; border-top: 1px solid #eee; }
</style>
</head>
<body>
<header>
  <h1>Side by side: ${esc(input.branch)}</h1>
  <div class="meta">Old: ${esc(input.oldRef)} · New: ${esc(input.branch)}${(input.also ?? []).map((a) => ` · ${esc(a)}`).join("")} · ${input.pairs.length} case(s) · ${input.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC · cost $${input.costUsd.toFixed(2)} as billed</div>
</header>
${cases}
</body>
</html>
`;
}

function renderPair(p: SidePair): string {
  const context = p.new.result?.context.length ? p.new.result.context : (p.old.result?.context ?? []);
  const zone = p.new.result?.plan.timeZone ?? p.old.result?.plan.timeZone ?? "America/New_York";
  return `<section id="${esc(`${p.feature}-${p.id}`)}">
  <h2>${esc(p.title)}</h2>
  <div class="meta">${esc(p.feature)}/${esc(p.id)}</div>
  <p class="about"><b>What to look at:</b> ${esc(p.about)}</p>
  ${context.length ? `<details><summary>The conversation before (same on both sides)</summary>${context.map((l) => renderLine(l, zone)).join("")}</details>` : ""}
  <div class="cols">
    ${renderSide("Old", p.old, zone)}
    ${renderSide("New", p.new, zone)}
    ${(p.also ?? []).map((a) => renderSide(a.label, a.played, zone)).join("\n    ")}
  </div>
  <div class="verdict"><b>Verdict:</b> ${verdictMarker(p.feature, p.id)}<i>(Yanni's, at /review)</i><!-- /verdict --></div>
</section>`;
}

function renderSide(label: string, side: Played, zone: string): string {
  if (!side.result) return `<div class="col"><h3>${label}</h3><div class="flag broken">Couldn't run on this side: ${esc(side.error ?? "no result")}</div></div>`;
  const r = side.result;
  return `<div class="col"><h3>${label}</h3>
    ${r.transcript.map((l) => renderLine(l, zone)).join("")}
    ${flags(r).map((f) => `<div class="flag${f.broken ? " broken" : ""}">${esc(f.text)}</div>`).join("")}
    ${r.saved ? `<details open><summary>What ZOH saved</summary><pre>${esc(r.saved)}</pre></details>` : ""}
    ${r.memory ? `<details><summary>Memory</summary><pre>${esc(r.memory)}</pre></details>` : ""}
  </div>`;
}

/** What the reader should know about a side's run beyond its texts: a line that never got its moment, an error. */
export function flags(r: ConversationResult): { text: string; broken: boolean }[] {
  const out: { text: string; broken: boolean }[] = [];
  if (r.lines?.missed) out.push({ text: `ZOH never got to a moment the case expected: ${r.lines.missed}`, broken: false });
  if (r.lines?.problem) out.push({ text: `A line never got its moment: ${r.lines.problem}`, broken: false });
  if (r.error) out.push({ text: `The run stopped with an error: ${r.error}`, broken: true });
  for (const e of r.appErrors) out.push({ text: `The app logged an error: ${e}`, broken: true });
  if (r.transcript.filter((l) => l.from === "zoh").length === 0) out.push({ text: "ZOH sent nothing.", broken: true });
  return out;
}

function renderLine(l: TranscriptLine, zone: string): string {
  const who = l.from === "zoh" ? (l.console ? "ZOH (console)" : "ZOH") : l.from === "tester" ? "Tester" : l.from === "founder" ? "Founder" : "ZOH looked up";
  const placeholder = l.from === "zoh" && PLACEHOLDER.test(l.text) ? `<div class="flag">Not written by the coach in this run (a scheduler placeholder in the eval).</div>` : "";
  const took = l.ms === undefined ? "" : ` · replied in ${Math.round(l.ms / 1000)}s`;
  return `<div class="line ${l.from}${l.started ? " started" : ""}"><span class="time">${esc(who)} · ${esc(localTime(l.at, zone))}${l.started ? " · ZOH started it" : ""}${took}</span>${esc(l.text)}</div>${placeholder}`;
}

function localTime(iso: string, zone: string): string {
  return new Date(iso).toLocaleString("en-US", { timeZone: zone, weekday: "short", hour: "numeric", minute: "2-digit" });
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
