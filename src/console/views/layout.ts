import { versionLabel, type BuildInfo } from "../../testers/env.js";
import { esc } from "./shared.js";

/**
 * The console's frame (#63): style, top bar and the small script behind tabs, threads and live
 * updates. Server-rendered HTML that reads on a phone; the script only adds to it, so every page
 * still works without it.
 */

const STYLE = `
:root {
  --bg: #f6f5f1; --fg: #1c1b19; --muted: #706e67; --line: #e7e4dc; --card: #fff; --soft: #f0eee8;
  --accent: #2f6f4f; --accent-fg: #fff; --warn: #b4441c; --warn-soft: #fbeae3; --chip: #eef2ee;
  --me: #0a84ff; --me-fg: #fff; --them: #e9e9eb; --them-fg: #1c1b19;
  --done: #2f9e5b; --half: #8cc9a1; --miss: #d9534f; --open: #c9c6bd;
  --shadow: 0 1px 2px rgba(0,0,0,.04), 0 4px 16px rgba(0,0,0,.04);
  --serif: "New York", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
}
@media (prefers-color-scheme: dark) { :root {
  --bg: #121211; --fg: #ecebe6; --muted: #9d9b94; --line: #2c2b28; --card: #1b1b19; --soft: #23221f;
  --accent: #7cc59d; --accent-fg: #10231a; --warn: #f0926a; --warn-soft: #3a231a; --chip: #23302a;
  --me: #0a84ff; --me-fg: #fff; --them: #2c2c2e; --them-fg: #ecebe6;
  --done: #4cc27e; --half: #2f6f4f; --miss: #e0716d; --open: #4a4842;
  --shadow: none;
} }
* { box-sizing: border-box; } [hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 920px; margin: 0 auto; padding: 16px 16px 48px; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
h1, h2, h3 { font-family: var(--serif); font-weight: 600; letter-spacing: -.01em; }
h1 { font-size: 28px; margin: 0; line-height: 1.15; } h2 { font-size: 20px; margin: 28px 0 10px; } h3 { font-size: 16px; margin: 14px 0 6px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 14px 16px; margin: 10px 0; overflow-wrap: anywhere; box-shadow: var(--shadow); }
.muted { color: var(--muted); font-size: 13px; } .warn { color: var(--warn); }
.chip { display: inline-block; background: var(--chip); border-radius: 999px; padding: 2px 10px; font-size: 12px; line-height: 1.6; white-space: nowrap; }
.chip.warn { background: var(--warn-soft); color: var(--warn); }
.env-banner { background: var(--warn); color: #fff; text-align: center; font-weight: 600; letter-spacing: .06em; font-size: 13px; padding: 6px 12px; }
body.staging nav.top { border-bottom: 3px solid var(--warn); }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; } .spread { justify-content: space-between; }
nav.top { position: sticky; top: 0; z-index: 5; display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 16px; background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }
nav.top .brand { font-family: var(--serif); font-weight: 600; font-size: 18px; color: var(--fg); }
input, select, textarea, button { font: inherit; color: inherit; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 7px 12px; max-width: 100%; }
textarea { width: 100%; min-height: 44px; resize: vertical; } button { cursor: pointer; } button:hover { border-color: var(--muted); }
button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); font-weight: 600; }
button.small { padding: 3px 10px; font-size: 13px; }
.menu { position: relative; } .menu > summary { list-style: none; padding: 0 8px; font-size: 20px; line-height: 1; } .menu > summary::-webkit-details-marker { display: none; }
.menu-items { position: absolute; right: 0; top: 28px; display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); white-space: nowrap; }
.tester-wrap { position: relative; } .card-menu { position: absolute; right: 8px; bottom: 8px; z-index: 2; } .card-menu[open] { z-index: 4; }
.delete-warning { border: 2px solid var(--warn); background: var(--warn-soft); } .delete-warning h2 { margin-top: 0; color: var(--warn); }
button.danger { background: var(--warn); color: #fff; border-color: var(--warn); font-weight: 600; }
form.inline { display: inline; } details > summary { cursor: pointer; } details > summary::marker { color: var(--muted); }
.ob .card { padding: 18px 20px; margin: 14px 0; } .ob h3 { margin: 0 0 12px; } .ob-head { margin: 18px 0 0; }
.ob-rec { display: flex; flex-direction: column; gap: 10px; } .ob-rec h3 { margin: 0; } .ob-rec + * { margin-top: 16px; }
.ob form.stack { display: flex; flex-direction: column; gap: 16px; }
.ob form.stack label { display: flex; flex-direction: column; gap: 6px; font-weight: 500; } .ob form.stack label .muted { font-weight: 400; }
.ob-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 16px; } .ob-grid input, .ob-grid select { width: 100%; }
.ob-actions { gap: 10px; padding-top: 4px; } .ob details { margin: 6px 0; } .ob details pre { margin-top: 8px; }
pre { white-space: pre-wrap; margin: 0; font: 13px/1.5 ui-monospace, Menlo, monospace; }
table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line); vertical-align: top; } th { font-size: 13px; color: var(--muted); font-weight: 500; }
.avatar { flex: none; width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; background: var(--chip); color: var(--accent); font-family: var(--serif); font-weight: 600; font-size: 17px; }
.avatar.big { width: 56px; height: 56px; font-size: 21px; }
.badge { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: var(--warn); color: #fff; font-size: 12px; font-weight: 700; }
.stat b { display: block; font-family: var(--serif); font-size: 26px; line-height: 1.1; } .stat span { font-size: 12px; color: var(--muted); }
main.wide { max-width: none; padding: 0; }
.tester-page { display: flex; align-items: flex-start; }
.tester-main { flex: 1; min-width: 0; max-width: 1080px; margin: 0 auto; padding: 12px 16px 48px; }
.rail { position: sticky; top: 49px; height: calc(100vh - 49px); flex: none; width: 168px; display: flex; flex-direction: column; gap: 2px; padding: 12px 8px; border-right: 1px solid var(--line); background: var(--soft); }
.rail a { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 10px; color: var(--muted); font-weight: 500; position: relative; white-space: nowrap; }
.rail a:hover { color: var(--fg); text-decoration: none; }
.rail a.on { background: var(--card); color: var(--fg); box-shadow: var(--shadow); }
.rail svg { flex: none; width: 18px; height: 18px; }
.rail .badge { margin-left: auto; }
.rail-toggle { align-self: flex-end; padding: 2px 8px; font-size: 13px; margin-bottom: 6px; }
.rail.closed { width: 60px; align-items: center; }
.rail.closed .rail-toggle { align-self: center; }
.rail.closed a { padding: 9px; }
.rail.closed .tlabel { display: none; }
.rail.closed .badge { position: absolute; top: -2px; right: -6px; margin: 0; }
.hdr { padding: 8px 14px; margin: 0 0 10px; }
.hdr > summary { list-style: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; cursor: pointer; }
.hdr > summary::-webkit-details-marker { display: none; }
.hdr h1 { font-size: 20px; }
.hdr .avatar { width: 34px; height: 34px; font-size: 14px; }
.minis { display: flex; gap: 14px; margin-left: auto; font-size: 13px; color: var(--muted); }
.mini b { font-family: var(--serif); font-size: 18px; color: var(--fg); }
.more-label::after { content: " ▾"; } .hdr[open] .more-label::after { content: " ▴"; }
.hdr-more { border-top: 1px solid var(--line); margin-top: 8px; padding-top: 8px; display: grid; gap: 2px; }
@media (max-width: 700px) {
  .tester-page { display: block; }
  .tester-main { padding-bottom: 84px; }
  .rail, .rail.closed { position: fixed; top: auto; bottom: 0; left: 0; right: 0; z-index: 6; height: auto; width: auto; flex-direction: row; justify-content: space-around; border-right: none; border-top: 1px solid var(--line); padding: 4px 8px calc(4px + env(safe-area-inset-bottom)); background: color-mix(in srgb, var(--soft) 92%, transparent); backdrop-filter: blur(10px); }
  .rail .rail-toggle { display: none; }
  /* #324: up to seven tabs (Onboarding and Artifacts) fit a phone's width with their labels. */
  .rail a, .rail.closed a { flex-direction: column; gap: 1px; font-size: 11px; padding: 4px 3px; min-width: 0; }
  .rail .tlabel { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .rail .tlabel, .rail.closed .tlabel { display: inline; }
  .rail .badge, .rail.closed .badge { position: absolute; top: 0; right: 2px; margin: 0; }
  .minis { margin-left: 0; }
}
a.tester { display: block; color: inherit; } a.tester:hover { text-decoration: none; } a.tester .card:hover { border-color: var(--muted); }
.preview { color: var(--muted); font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.scroller { height: min(68vh, 660px); overflow-y: auto; overscroll-behavior: contain; background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 10px 12px; }
/* A send comes back to #chat. The thread fills the window from the top of the page, so the jump to it lands there. */
section#chat { scroll-margin-top: 100vh; }
.start { text-align: center; margin: 6px 0 10px; }
.msg { display: flex; flex-direction: column; margin: 3px 0; }
.msg.me { align-items: flex-end; } .msg.them { align-items: flex-start; }
.bubble { max-width: min(78%, 520px); padding: 8px 13px; border-radius: 19px; white-space: pre-wrap; overflow-wrap: anywhere; }
.msg.me .bubble { background: var(--me); color: var(--me-fg); border-bottom-right-radius: 6px; }
.msg.them .bubble { background: var(--them); color: var(--them-fg); border-bottom-left-radius: 6px; }
.msg .meta { font-size: 11px; color: var(--muted); margin: 2px 8px 4px; }
.msg.me .bubble a { color: inherit; text-decoration: underline; }
.msg.target .bubble { animation: target 3s ease-out; } /* #218: the text "See in chat" opened at */
@keyframes target { 0%, 50% { box-shadow: 0 0 0 3px var(--accent); } 100% { box-shadow: 0 0 0 3px transparent; } }
.divider { text-align: center; font-size: 12px; color: var(--muted); margin: 14px 0 6px; font-weight: 600; }
.event { margin: 8px auto; max-width: 560px; background: var(--soft); border: 1px solid var(--line); border-radius: 14px; padding: 10px 12px; font-size: 14px; overflow-wrap: anywhere; }
.event.app { background: none; border: none; text-align: center; color: var(--muted); font-size: 12px; padding: 2px; }
.event .head { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 4px; }
.idea { border-left: 4px solid var(--accent); } .idea.waiting { border-left-color: var(--warn); }
/* #434: the card for anything the founders send or approve: who and what on top, the message as the body, actions below. */
.card-top { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-bottom: 8px; } .card-top .status { margin-left: auto; font-weight: 600; }
.card-body { font-size: 16px; line-height: 1.45; white-space: pre-wrap; margin: 2px 0 6px; }
textarea.card-body { display: block; width: calc(100% + 12px); margin: 0 -6px 6px; padding: 4px 6px; background: none; border-color: transparent; border-radius: 8px; resize: none; field-sizing: content; min-height: 0; }
textarea.card-body:hover { border-color: var(--line); } textarea.card-body:focus { border-color: var(--accent); background: var(--card); outline: none; }
.card-why > summary { color: var(--muted); font-size: 13px; } .card-why > * + * { margin-top: 6px; }
.card-note { margin-top: 6px; padding: 6px 10px; border-radius: 8px; background: var(--warn-soft); font-size: 13px; }
.card-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; } .card-foot { margin-top: 6px; }
.btn { display: inline-block; cursor: pointer; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 3px 10px; font-size: 13px; } .btn:hover { border-color: var(--muted); }
button.chip.switch { border: none; cursor: pointer; } button.chip.switch:hover { outline: 1px solid var(--muted); }
button.x { border: none; background: none; color: var(--muted); padding: 3px 8px; border-radius: 999px; } button.x:hover { background: var(--soft); color: var(--warn); }
.typing { color: var(--muted); font-size: 13px; margin: 6px 4px; min-height: 1em; }
/* #168: one rounded bar: + to attach on the left, the box, send on the right; a file dropped on the chat lands here. */
.composer { display: flex; gap: 8px; align-items: flex-end; margin-top: 10px; padding: 6px; border: 1px solid var(--line); border-radius: 26px; background: var(--card); }
.composer.drop { border-color: var(--accent); background: var(--chip); }
.composer-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.composer textarea { border: none; background: transparent; min-height: 36px; padding: 8px 6px; resize: none; }
.composer textarea:focus { outline: none; }
.composer .attach, .composer .send { flex: none; width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; padding: 0; font-size: 20px; line-height: 1; cursor: pointer; }
.composer .attach { border: 1px solid var(--line); color: var(--muted); }
.composer .attach:hover { border-color: var(--muted); color: var(--fg); }
.file-chip { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 10px; border-radius: 999px; background: var(--chip); font-size: 13px; }
.file-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-chip.bad { background: var(--warn-soft); color: var(--warn); }
.options { margin: 6px 4px 0; font-size: 13px; color: var(--muted); }
img.proof { max-width: 220px; max-height: 220px; border-radius: 14px; display: block; }
a.media-download { display: block; font-size: 13px; margin-top: 2px; }
video { display: block; max-width: 100%; max-height: 260px; border-radius: 14px; }
.media-item { display: grid; gap: 6px; margin: 0; align-content: start; } .media-item audio { width: 100%; }
/* #301: turn panel — split layout and panel styling */
section#texts.split { display: flex; gap: 12px; }
section#texts.split .scroller { flex: 1; min-width: 380px; }
section#texts.split #turn-panel { flex: none; width: 480px; position: sticky; top: 60px; align-self: flex-start; max-height: calc(100vh - 80px); overflow-y: auto; }
#turn-panel { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px 18px; box-shadow: var(--shadow); }
#turn-panel h2 { font-size: 17px; margin: 0 0 12px; display: flex; justify-content: space-between; align-items: center; }
#turn-panel h3 { font-size: 14px; margin: 14px 0 6px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
#turn-panel .turn-close { font-size: 13px; padding: 2px 10px; }
.turn-tool { margin: 4px 0; padding: 6px 10px; background: var(--soft); border-radius: 10px; font-size: 13px; overflow-wrap: anywhere; }
.turn-tool b { color: var(--accent); }
.turn-thinking { font-size: 13px; max-height: 200px; overflow-y: auto; background: var(--soft); padding: 8px 10px; border-radius: 10px; }
.turn-sheet { font-size: 12px; background: var(--soft); padding: 8px 10px; border-radius: 10px; max-height: 300px; overflow-y: auto; }
.turn-trigger { font-size: 14px; margin-bottom: 4px; }
.turn-cost { font-size: 12px; margin-top: 12px; padding-top: 8px; border-top: 1px solid var(--line); }
.turn-call { font-size: 13px; margin: 2px 0; }
.turn-back { display: none; }
.msg.me.selected .bubble { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 900px) {
  section#texts.split { display: block; }
  section#texts.split .scroller { display: none; }
  section#texts.split .texts-footer { display: none; }
  section#texts.split #turn-panel { width: 100%; position: static; max-height: none; }
  .turn-back { display: inline; }
}
.empty { text-align: center; color: var(--muted); padding: 28px 12px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.artifacts .art-search { width: 100%; border-radius: 999px; padding: 10px 16px; margin: 6px 0 10px; }
.chips { margin-bottom: 14px; }
.chip-btn { border-radius: 999px; padding: 5px 14px; font-size: 14px; }
.chip-btn.on { background: var(--fg); color: var(--bg); border-color: var(--fg); } .chip-btn.on .muted { color: inherit; opacity: .7; }
a.mem { display: flex; flex-direction: column; color: inherit; min-height: 200px; max-height: 260px; overflow: hidden; border-radius: 20px; padding: 16px 18px; border: 1px solid var(--line); box-shadow: var(--shadow); background: linear-gradient(180deg, var(--card) 0%, var(--tint) 100%); }
a.mem:hover { text-decoration: none; border-color: var(--muted); }
a.mem h3 { font-size: 20px; margin: 10px 0 6px; line-height: 1.2; }
a.mem .fade { margin: 0; color: var(--muted); font-size: 14px; flex: 1; overflow: hidden; -webkit-mask-image: linear-gradient(180deg, #000 55%, transparent); mask-image: linear-gradient(180deg, #000 55%, transparent); }
.k-self, .k-preferences { --tint: #eee8fb; } .k-goal { --tint: #e2f3e8; } .k-person { --tint: #e3eefb; } .k-subject { --tint: #def3ef; } .k-daily { --tint: #fbf3dc; }
@media (prefers-color-scheme: dark) { .k-self, .k-preferences { --tint: #2a2540; } .k-goal { --tint: #1d3326; } .k-person { --tint: #1d2a3d; } .k-subject { --tint: #1a3330; } .k-daily { --tint: #3a321b; } }
.mem-page { background: linear-gradient(180deg, var(--card) 0%, var(--card) 60%, var(--tint) 100%); padding: 20px 22px; }
.mem-page .lede { font-size: 17px; margin: 8px 0 4px; }
.mem-page h3 { margin-top: 20px; padding-bottom: 4px; border-bottom: 1px solid var(--line); }
ul.facts { margin: 8px 0; padding-left: 20px; } ul.facts li { margin: 4px 0; }
.daily-body { white-space: pre-wrap; margin: 12px 0; }
.big-goal { display: flex; gap: 22px; flex-wrap: wrap; margin: 10px 0 6px; }
.dots { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 4px; }
.dot { width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 700; color: #fff; background: var(--open); }
.dot:hover { text-decoration: none; outline: 2px solid var(--fg); }
.dot.done { background: var(--done); } .dot.done_reduced { background: var(--half); } .dot.missed { background: var(--miss); } .dot.proof { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--done); }
.legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.legend .dot { width: 14px; height: 14px; font-size: 0; display: inline-block; vertical-align: -2px; margin-right: 4px; }
.dot.pause { background: transparent; color: var(--muted); border: 2px dashed var(--open); font-size: 10px; }
.pause-row { background: var(--soft); box-shadow: none; scroll-margin-top: 64px; } .pause-row:target { outline: 2px solid var(--accent); }
.day-row { scroll-margin-top: 64px; } .day-row:target { outline: 2px solid var(--accent); }
.day-log { margin-top: 6px; font-size: .9em; display: grid; gap: 2px; }
`;

/** #301: exported for tests only. */
export const STYLE_FOR_TEST = STYLE;

/**
 * Tabs remember themselves per device; threads open at the newest message, load older ones on
 * scroll-up, and take new ones every few seconds while the page is visible. Nothing is replaced
 * while a founder is typing or has a form open in it.
 */
const SCRIPT = `(function () {
  var root = document.querySelector("[data-tester]");
  if (!root) return;
  var base = "/console/testers/" + root.dataset.tester, tab = root.dataset.tab;
  try {
    var saved = localStorage.getItem("zoh-tab");
    // While onboarding is open its tab comes first and the page opens on it, whatever tab was last used.
    if (location.pathname === base && !new URLSearchParams(location.search).get("tab") && tab !== "onboarding" && saved && saved !== tab && root.dataset.tabs.split(",").indexOf(saved) >= 0) {
      location.replace(base + "?tab=" + saved + location.hash);
      return;
    }
    localStorage.setItem("zoh-tab", tab);
  } catch (e) {}
  // #106: the tab rail opens to show names when a founder asks, remembered per device.
  var rail = document.querySelector(".rail"), toggle = rail && rail.querySelector(".rail-toggle");
  function railOpen(open) {
    rail.classList.toggle("closed", !open);
    toggle.textContent = open ? "\u00AB" : "\u00BB";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Hide tab names" : "Show tab names");
  }
  if (toggle) {
    toggle.hidden = false;
    try { railOpen(localStorage.getItem("zoh-rail") === "open"); } catch (e) {}
    toggle.addEventListener("click", function () {
      var open = rail.classList.contains("closed");
      railOpen(open);
      try { localStorage.setItem("zoh-rail", open ? "open" : "closed"); } catch (e) {}
    });
  }
  // A link to a day or a pause (a dot, or Media's "that day's step") opens the folded day list first.
  var landed = location.hash && document.getElementById(location.hash.slice(1));
  var landedFold = landed && landed.closest("details");
  if (landedFold) { landedFold.open = true; landed.scrollIntoView(); }
  // A day dot opens the folded day list before jumping to its day.
  document.querySelectorAll("a.dot[href^='#']").forEach(function (a) {
    a.addEventListener("click", function () {
      var day = document.getElementById(a.getAttribute("href").slice(1));
      var fold = day && day.closest("details");
      if (fold) fold.open = true;
    });
  });
  // #98, #324: the Artifacts search hides what doesn't match what was said or seen; without this script everything shows.
  var artifacts = document.querySelector(".artifacts");
  if (artifacts) {
    var artSearch = artifacts.querySelector(".art-search");
    artSearch.addEventListener("input", function () {
      var q = artSearch.value.trim().toLowerCase();
      artifacts.querySelectorAll(".media-item").forEach(function (m) { m.hidden = !!q && m.dataset.search.indexOf(q) < 0; });
    });
  }
  // #97: where iPhone voice notes can't play (Chrome), show their download link.
  var cafPlays = !!document.createElement("audio").canPlayType("audio/x-caf");
  function reveal(el) { if (!cafPlays) el.querySelectorAll("a.media-download").forEach(function (a) { a.hidden = false; }); }
  reveal(document);
  var boxes = Array.prototype.slice.call(document.querySelectorAll(".scroller"));
  function tidy(box) {
    reveal(box);
    var ids = {};
    box.querySelectorAll("[data-id]").forEach(function (el) { if (ids[el.dataset.id]) el.remove(); else ids[el.dataset.id] = 1; });
    var day = null;
    box.querySelectorAll(".divider").forEach(function (d) { if (d.dataset.day === day) d.remove(); else day = d.dataset.day; });
  }
  function json(url) { return fetch(url, { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }); }
  // A thread fills what's left of the window, so the chat box (or footnote) under it shows on load.
  function fit(box) {
    var under = box.parentElement.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
    var top = box.getBoundingClientRect().top + window.scrollY;
    // On a phone the tab rail is a bar along the bottom: keep the thread above it.
    var bar = rail && getComputedStyle(rail).position === "fixed" ? rail.offsetHeight : 0;
    box.style.height = Math.max(240, window.innerHeight - top - under - bar - 16) + "px";
  }
  boxes.forEach(function (box) {
    var items = box.querySelector(".items");
    fit(box);
    box.scrollTop = box.scrollHeight;
    window.addEventListener("load", function () { fit(box); box.scrollTop = box.scrollHeight; });
    window.addEventListener("resize", function () {
      var near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
      fit(box);
      if (near) box.scrollTop = box.scrollHeight;
    });
    box.addEventListener("scroll", function () {
      if (box.scrollTop > 120 || box.dataset.loading || !box.dataset.before) return;
      box.dataset.loading = "1";
      json(base + "/" + box.dataset.kind + "?before=" + box.dataset.before).then(function (j) {
        if (!j) return;
        var h = box.scrollHeight;
        items.insertAdjacentHTML("afterbegin", j.html);
        tidy(box);
        box.scrollTop += box.scrollHeight - h;
        if (j.before) box.dataset.before = j.before;
        else { delete box.dataset.before; var s = box.querySelector(".start"); if (s) s.textContent = "The beginning"; }
      }).catch(function () {}).then(function () { delete box.dataset.loading; });
    });
  });
  // #93: "see in chat" opens the texts at that day, loading older texts until its divider shows.
  var wanted = new URLSearchParams(location.search).get("day");
  var texts = boxes.filter(function (b) { return b.dataset.kind === "texts"; })[0];
  if (wanted && texts) {
    var tries = 0;
    function seek() {
      var mark = texts.querySelector('.divider[data-day="' + wanted + '"]');
      if (mark) { texts.scrollTop = mark.offsetTop - texts.offsetTop; return; }
      if (!texts.dataset.before || ++tries > 30) return;
      if (!texts.dataset.loading) { texts.scrollTop = 0; texts.dispatchEvent(new Event("scroll")); }
      setTimeout(seek, 300);
    }
    // After the page's own scroll to the newest text on load.
    window.addEventListener("load", function () { setTimeout(seek, 0); });
  }
  // #218: "See in chat" on a Media card opens at that text (the server put it on the page, marked).
  var target = texts && texts.querySelector(".msg.target");
  if (target) {
    window.addEventListener("load", function () {
      setTimeout(function () { texts.scrollTop = target.offsetTop - texts.offsetTop - texts.clientHeight / 3; }, 0);
    });
  }
  // #168: the chat box: Enter sends (Shift+Enter is a new line); + or a file dropped on the chat attaches one file.
  var chatForm = document.getElementById("chat-form");
  if (chatForm) {
    var chatText = document.getElementById("chat-text"), chatFile = document.getElementById("chat-file");
    var chip = document.getElementById("chat-chip"), chipName = document.getElementById("chat-chip-name");
    var composer = document.getElementById("composer"), chatArea = document.getElementById("chat") || composer;
    var MAX_FILE = 100 * 1024 * 1024;
    var sending = false;
    var showFile = function () {
      var file = chatFile.files && chatFile.files[0];
      chip.hidden = !file;
      if (!file) return;
      var mb = file.size / 1048576;
      var tooBig = file.size > MAX_FILE;
      chip.classList.toggle("bad", tooBig);
      chipName.textContent = file.name + " (" + (mb < 1 ? Math.max(1, Math.round(file.size / 1024)) + " KB" : mb.toFixed(1) + " MB") + ")" + (tooBig ? ": over 100 MB, too big to send" : "");
    };
    var ready = function () {
      var file = chatFile.files && chatFile.files[0];
      return !sending && (chatText.value.trim() || (file && file.size <= MAX_FILE)) && !(file && file.size > MAX_FILE);
    };
    chatFile.addEventListener("change", showFile);
    document.getElementById("chat-chip-clear").addEventListener("click", function () { chatFile.value = ""; showFile(); chatText.focus(); });
    chatText.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      // #392: requestSubmit runs the submit check below, which sets sending itself: setting it here first made that
      // check cancel every Enter and left the Send button dead. submit() skips the check, so it sets it.
      if (!ready()) return;
      if (chatForm.requestSubmit) chatForm.requestSubmit();
      else { sending = true; chatForm.submit(); }
    });
    // Back to this page from the browser's history: nothing is being sent any more.
    window.addEventListener("pageshow", function () { sending = false; });
    chatForm.addEventListener("submit", function (e) {
      if (!ready()) { e.preventDefault(); return; }
      sending = true;
    });
    ["dragenter", "dragover"].forEach(function (type) {
      chatArea.addEventListener(type, function (e) {
        if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, "Files") < 0) return;
        e.preventDefault();
        composer.classList.add("drop");
      });
    });
    chatArea.addEventListener("dragleave", function (e) { if (!chatArea.contains(e.relatedTarget)) composer.classList.remove("drop"); });
    chatArea.addEventListener("drop", function (e) {
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      composer.classList.remove("drop");
      var one = new DataTransfer();
      one.items.add(e.dataTransfer.files[0]);
      chatFile.files = one.files;
      showFile();
      chatText.focus();
    });
  }
  // #214: a button's reload (Seen, Do it, a decision) comes back where the founder was reading: the window and each
  // scroll box, on this tester and tab only, once. Sending a chat line (the one form with a text box) still lands at
  // the newest line.
  var spot = "zoh-scroll:" + base + ":" + tab;
  document.addEventListener("submit", function (e) {
    var f = e.target;
    if (!f || String(f.method).toLowerCase() !== "post" || f.id === "chat-form") return;
    var keep = { at: Date.now(), y: window.scrollY, boxes: {} };
    boxes.forEach(function (b) { keep.boxes[b.dataset.kind] = b.scrollTop; });
    try { sessionStorage.setItem(spot, JSON.stringify(keep)); } catch (err) {}
  });
  var kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(spot) || "null"); sessionStorage.removeItem(spot); } catch (err) {}
  if (kept && Date.now() - kept.at < 30000) {
    var restore = function () {
      boxes.forEach(function (b) { if (b.dataset.kind in kept.boxes) b.scrollTop = kept.boxes[b.dataset.kind]; });
      window.scrollTo(0, kept.y);
    };
    restore();
    // After the page's own scrolls on load (the thread to its newest line, the link's #anchor).
    window.addEventListener("load", function () { setTimeout(restore, 0); });
  }
  if (!boxes.length) return;
  function poll() {
    if (document.hidden) return;
    var q = boxes.map(function (b) { return b.dataset.kind + "=" + b.dataset.after; });
    // #105: chat cards that can still change, asked for again each time.
    var live = Array.prototype.map.call(document.querySelectorAll(".scroller [data-live]"), function (el) { return el.dataset.id; });
    if (live.length) q.push("live=" + live.join(","));
    json(base + "/updates?" + q.join("&")).then(function (j) {
      if (!j) return;
      boxes.forEach(function (box) {
        var u = j[box.dataset.kind];
        if (!u) return;
        box.dataset.after = u.after;
        if (!u.html) return;
        var near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
        box.querySelector(".items").insertAdjacentHTML("beforeend", u.html);
        tidy(box);
        if (near) box.scrollTop = box.scrollHeight;
      });
      (j.cards || []).forEach(function (c) {
        var el = document.querySelector('.scroller [data-id="' + c.id + '"]');
        // A card being typed in or opened is left alone; it's asked for again next time.
        if (el && el.dataset.sig !== c.sig && !el.contains(document.activeElement) && !el.querySelector("details[open]")) el.outerHTML = c.html;
      });
      var t = document.getElementById("thinking");
      if (t && "thinking" in j) t.textContent = j.thinking;
      var side = document.getElementById("side");
      if (side && j.side && side.dataset.sig !== j.side.sig && !side.contains(document.activeElement) && !side.querySelector("details[open]")) side.outerHTML = j.side.html;
    }).catch(function () {});
  }
  setInterval(poll, 4000);
})();`;

export function layout(title: string, body: string, opts: { name?: string; wide?: boolean } = {}): string {
  const top = opts.name
    ? `<nav class="top"><a class="brand" href="/console">ZOH</a><div class="row"><details class="menu"><summary aria-label="Menu">⋮</summary><div class="menu-items"><a href="/console/blast">Text everyone</a><a href="/console/metrics">Metrics</a><a href="/console/settings">Settings</a></div></details><span class="muted">${esc(opts.name)}</span><form class="inline" method="post" action="/console/logout"><button class="small">Log out</button></form></div></nav>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<meta name="apple-mobile-web-app-title" content="ZOH Console"><meta name="apple-mobile-web-app-capable" content="yes">
<link rel="manifest" href="/console/manifest.webmanifest"><link rel="icon" href="/console/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/console/icon.png">
<style>${STYLE}</style></head>
<body>${top}<main${opts.wide ? ` class="wide"` : ""}>${body}</main><script>${SCRIPT}</script></body></html>`;
}

/**
 * Staging and production (#82): every staging console page opens with a banner, so the two are never confused.
 * Added to the finished page, so it covers the login page and anything rendered later.
 */
export function withStagingBanner(page: string, build: BuildInfo = {}): string {
  const version = versionLabel(build);
  const banner = `<div class="env-banner" role="status">STAGING${version ? ` · ${esc(version)}` : ""} · founders only, not the testers' line</div>`;
  return page.replace("<body>", `<body class="staging">${banner}`);
}

export function loginPage(error?: string): string {
  return layout(
    "ZOH console",
    `<h1 style="margin-top:12vh">ZOH console</h1>
<form method="post" action="/console/login" class="card" style="max-width:380px">
<label>Password<br><input type="password" name="password" autocomplete="current-password" autofocus required style="width:100%;margin-top:6px"></label>
<p><button class="primary">Log in</button></p>${error ? `<p class="warn">${esc(error)}</p>` : ""}</form>`,
  );
}

export function namePage(names: string[]): string {
  const buttons = names.map((n) => `<button class="primary" name="name" value="${esc(n)}">${esc(n)}</button>`).join(" ");
  return layout("Who's this?", `<h1 style="margin-top:12vh">Who's this?</h1><p class="muted">Picked once on this device; your decisions are saved with your name.</p><form method="post" action="/console/name" class="card row" style="max-width:380px">${buttons}</form>`);
}

export function notConfiguredPage(): string {
  return layout("ZOH console", `<h1>ZOH console</h1><p>The console isn't set up yet: set CONSOLE_PASSWORD and CONSOLE_SESSION_SECRET.</p>`);
}

export const MANIFEST = JSON.stringify({
  name: "ZOH Console",
  short_name: "ZOH",
  start_url: "/console",
  scope: "/console",
  display: "standalone",
  background_color: "#f6f5f1",
  theme_color: "#2f6f4f",
  icons: [
    { src: "/console/icon.png", sizes: "180x180", type: "image/png" },
    { src: "/console/icon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180"><rect width="180" height="180" rx="40" fill="#2f6f4f"/><text x="90" y="118" font-family="Helvetica, Arial, sans-serif" font-size="78" font-weight="700" fill="#fafaf8" text-anchor="middle">ZOH</text></svg>`;
