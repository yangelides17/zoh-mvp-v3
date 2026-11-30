import { PROOF_METHODS, type Goal, type OnboardingCall, type Tester } from "../../db/schema.js";
import { holdOn } from "../../onboarding/call.js";
import { esc } from "./shared.js";

/** Time zones offered in the box; the tester's own is added when it isn't one of these. */
const ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"];

const STATUS: Record<NonNullable<OnboardingCall["recordingStatus"]>, string> = {
  uploaded: "Uploaded, starting…",
  transcribing: "Transcribing…",
  summarizing: "Writing the call notes…",
  ready: "Ready",
  failed: "Failed",
};

const STALLED_MS = 10 * 60_000;

/** How long the transcript took, or has taken so far. */
function elapsed(call: OnboardingCall, now: Date): string {
  if (!call.transcribeStartedAt) return "";
  const end = call.transcribeFinishedAt ?? now;
  const s = Math.max(0, Math.round((end.getTime() - call.transcribeStartedAt.getTime()) / 1000));
  return ` · ${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s${call.transcribeFinishedAt ? "" : " so far"}`;
}

/**
 * #282: the onboarding panel on the Console tab. While they wait for the call and until their plan is locked by
 * text: recording 1 and the box (goal, first step, Confirm). Afterwards only the call's record (transcript and notes).
 */
export function onboardingPanelHtml(tester: Tester, call: OnboardingCall | undefined, goals: Goal[], now: Date): string {
  const base = `/console/testers/${esc(tester.id)}/onboarding`;
  const live = tester.phase === "call" || holdOn(call);
  if (!live && !call?.transcript) return "";
  const status = call?.recordingStatus;
  const working = status === "uploaded" || status === "transcribing" || status === "summarizing";
  // A read cut off by a restart (a deploy) stays "working" forever: no progress for 10 minutes offers Try again.
  const stalled = working && now.getTime() - call!.updatedAt.getTime() > STALLED_MS;
  const record = [
    call?.notes ? `<details><summary>Call notes (ZOH reads these)</summary><pre class="wrap">${esc(call.notes)}</pre></details>` : "",
    call?.transcript ? `<details><summary>Transcript</summary><pre class="wrap">${esc(call.transcript)}</pre></details>` : "",
  ].join("");
  if (!live) return `<details class="card" id="onboarding"><summary><h2 style="display:inline">Onboarding call</h2></summary>${record}</details>`;

  const recording = `<div class="row"><strong>Recording 1</strong> <span class="muted">${status ? `${esc(STATUS[status])}${call?.recordingDetail ? ` (${esc(call.recordingDetail)})` : ""}${call ? esc(elapsed(call, now)) : ""}` : "Not uploaded yet"}</span>
${status === "failed" || stalled ? `<form class="inline" method="post" action="${base}/retry"><button class="small">Try again</button></form>` : ""}</div>
<form method="post" action="${base}/recording" enctype="multipart/form-data" class="row"><input type="file" name="file" accept="audio/*,video/*" required><button class="small">${status ? "Replace" : "Upload"}</button></form>`;

  const box = call?.box ?? {};
  let panel: string;
  if (call?.confirmedAt) {
    panel = `<p><strong>Confirmed</strong> <span class="muted">by ${esc(call.confirmedBy ?? "a founder")}: ZOH texted the first step. The rest of the call runs by text until they lock their plan.</span></p>`;
  } else {
    const zones = ZONES.includes(tester.timeZone) ? ZONES : [tester.timeZone, ...ZONES];
    const zone = box.timeZone ?? tester.timeZone;
    const suggested = (field: keyof NonNullable<OnboardingCall["suggested"]>) => (call?.suggested?.[field] !== undefined && !call.touched.includes(field) ? ` <span class="muted">(from the recording)</span>` : "");
    panel = `<form method="post" action="${base}/box" class="stack">
<label>Goal${suggested("goalSlug")}<select name="goalSlug"><option value="">Pick their goal</option>${goals.map((g) => `<option value="${esc(g.slug)}"${g.slug === box.goalSlug ? " selected" : ""}>${esc(g.title)}</option>`).join("")}</select></label>
<label>First step${suggested("step")}<textarea name="step" rows="2" placeholder="10 minutes on the cube: just the white cross">${esc(box.step ?? "")}</textarea></label>
<div class="row"><label>Minutes${suggested("minutes")} <input name="minutes" type="number" min="1" max="600" value="${esc(box.minutes ?? "")}" style="width:6em"></label>
<label>Proof${suggested("proof")} <select name="proof">${PROOF_METHODS.map((p) => `<option${p === (box.proof ?? "photo") ? " selected" : ""}>${p}</option>`).join("")}</select></label>
<label>Time zone${suggested("timeZone")} <select name="timeZone">${zones.map((z) => `<option${z === zone ? " selected" : ""}>${esc(z)}</option>`).join("")}</select></label></div>
<label>Notes for ZOH (optional)${suggested("notes")}<textarea name="notes" rows="2" placeholder="Loves the cube, nervous about getting stuck, has 10 minutes before dinner">${esc(box.notes ?? "")}</textarea></label>
<div class="row"><button class="small">Save</button><button class="primary small" name="confirm" value="1">Confirm and text the first step</button></div>
</form>`;
  }
  // While the recording is being read, the page refreshes itself, unless a founder is typing in the box.
  const refresh = working
    ? `<script>setTimeout(()=>{const f=document.querySelector('#onboarding form.stack');if(f&&(f.contains(document.activeElement)||f.dataset.dirty))return;location.reload()},10000);document.querySelector('#onboarding form.stack')?.addEventListener('input',e=>{e.currentTarget.dataset.dirty='1'})</script>`
    : "";
  return `<section class="card" id="onboarding"><h2>Onboarding call${tester.phase === "call" ? ` <span class="chip warn">waiting for onboarding call</span>` : ""}</h2>${recording}${panel}${record}</section>${refresh}`;
}
