import { PROOF_METHODS, type Goal, type OnboardingCall, type Tester } from "../../db/schema.js";
import { onboardingOpen, recording, type Which } from "../../onboarding/call.js";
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

/** How long a recording's transcript took, or has taken so far. */
function elapsed(rec: { startedAt: Date | null; finishedAt: Date | null }, now: Date): string {
  if (!rec.startedAt) return "";
  const end = rec.finishedAt ?? now;
  const s = Math.max(0, Math.round((end.getTime() - rec.startedAt.getTime()) / 1000));
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s${rec.finishedAt ? "" : " so far"}`;
}

const isWorking = (status: OnboardingCall["recordingStatus"] | undefined) => status === "uploaded" || status === "transcribing" || status === "summarizing";

/** One recording: its status (a failure's error folded under Details), Try again when it failed or stalled, and its upload form. */
function recordingRow(base: string, call: OnboardingCall | undefined, which: Which, now: Date): string {
  const rec = call ? recording(call, which) : undefined;
  const status = rec?.status;
  // A read cut off by a restart (a deploy) stays "working" forever: no progress for 10 minutes offers Try again.
  const stalled = isWorking(status) && now.getTime() - call!.updatedAt.getTime() > STALLED_MS;
  const suffix = which === 2 ? "2" : "";
  const failed = status === "failed";
  const progress = failed ? "" : [rec?.detail, rec ? elapsed(rec, now) : ""].filter(Boolean).join(" · ");
  const line = status
    ? `<span class="chip${failed ? " warn" : ""}">${esc(STATUS[status])}</span>${progress ? `<span class="muted">${esc(progress)}</span>` : ""}`
    : `<span class="muted">Not uploaded yet</span>`;
  const why = failed && rec?.detail ? `<details class="muted"><summary>Details</summary><pre class="wrap">${esc(rec.detail)}</pre></details>` : "";
  const retry = failed || stalled ? `<form class="inline" method="post" action="${base}/retry${suffix}"><button class="small">Try again</button></form>` : "";
  return `<div class="ob-rec"><div class="row spread"><div class="row"><h3>Recording ${which}</h3>${line}</div>${retry}</div>${why}
<form method="post" action="${base}/recording${suffix}" enctype="multipart/form-data" class="row"><input type="file" name="file" accept="audio/*,video/*" required><button class="small">${status ? "Replace" : "Upload"}</button></form></div>`;
}

/** #284: after the plan locks: recording 2 (or none), then the summary card to edit and approve. */
function afterTheCall(base: string, call: OnboardingCall, now: Date, making: boolean, cardError?: string): string {
  const rec2 = recordingRow(base, call, 2, now);
  const busy = making || isWorking(call.rec2Status);
  const card = call.card
    ? `<form method="post" action="${base}/card" class="stack" id="summary-card">
<label><span>Summary card</span><span class="muted">Deleting a line leaves memory as it is; editing a line corrects memory; a line moved under "Not true:" is deleted from memory.</span>
<textarea name="card" rows="18">${esc(call.card)}</textarea></label>
<div class="row ob-actions"><button class="small">Save</button><button class="small" formaction="${base}/card/make"${call.cardEdited ? ` onclick="return confirm('Make the card again? Your edits will be replaced.')"` : ""}>Make it again</button><button class="primary small" name="approve" value="1">Approve: onboarding complete</button></div>
</form>`
    : busy
      ? `<p class="muted">Making the summary card…</p>`
      : `<form method="post" action="${base}/card/make" class="row"><button class="small">${call.rec2Transcript ? "Make the summary card" : "No recording 2, make the summary"}</button></form>`;
  const failed = cardError && !busy ? `<p class="muted">Couldn't make the summary card: ${esc(cardError)}</p>` : "";
  return `<div class="card"><h3>After the call</h3><p class="muted">Upload recording 2 (from bringing ZOH in to the end of the call), or make the summary without it. Approving the card completes onboarding; that night's memory pass files the call.</p>${rec2}${failed}${card}</div>`;
}

/**
 * #282/#284: the Onboarding tab, while onboarding is open (the call then lives in the Memory tab's Media section).
 * Waiting for the call and until their plan is locked by text: recording 1 and the box (goal, first step, Confirm).
 * Once the plan is locked: "After the call".
 */
export function onboardingPanelHtml(tester: Tester, call: OnboardingCall | undefined, goals: Goal[], now: Date, making = false, cardError?: string): string {
  const base = `/console/testers/${esc(tester.id)}/onboarding`;
  if (!onboardingOpen(tester, call)) return "";
  const working = isWorking(call?.recordingStatus) || isWorking(call?.rec2Status) || (making && !call?.card);
  const details = [
    call?.notes ? `<details><summary>Call notes (ZOH reads these)</summary><pre class="wrap">${esc(call.notes)}</pre></details>` : "",
    call?.transcript ? `<details><summary>Recording 1 transcript</summary><pre class="wrap">${esc(call.transcript)}</pre></details>` : "",
    call?.rec2Summary ? `<details><summary>Recording 2 summary</summary><pre class="wrap">${esc(call.rec2Summary)}</pre></details>` : "",
    call?.rec2Transcript ? `<details><summary>Recording 2 transcript</summary><pre class="wrap">${esc(call.rec2Transcript)}</pre></details>` : "",
  ].join("");
  const record = details ? `<div class="card"><h3>From the call</h3>${details}</div>` : "";
  // While a recording or the card is being read or made, the page refreshes itself, unless a founder is typing.
  const refresh = working
    ? `<script>setTimeout(()=>{const f=document.querySelector('#onboarding form.stack');if(f&&(f.contains(document.activeElement)||f.dataset.dirty))return;location.reload()},10000);document.querySelector('#onboarding form.stack')?.addEventListener('input',e=>{e.currentTarget.dataset.dirty='1'})</script>`
    : "";
  const head = `<h2 class="ob-head">Onboarding call</h2>`;
  const recording1 = `<div class="card">${recordingRow(base, call, 1, now)}</div>`;
  if (call?.planLockedAt) return `<section class="ob" id="onboarding">${head}${recording1}${afterTheCall(base, call, now, making, cardError)}${record}</section>${refresh}`;

  const box = call?.box ?? {};
  let panel: string;
  if (call?.confirmedAt) {
    // #300: if they agreed their plan but ZOH didn't lock it, a founder does (the hold lifts, after the call opens).
    panel = `<div class="card"><h3>First step</h3><p><strong>Confirmed</strong> <span class="muted">by ${esc(call.confirmedBy ?? "a founder")}: ZOH texted the first step. The rest of the call runs by text until they lock their plan.</span></p>
<form method="post" action="${base}/lock" class="row"><button class="small" onclick="return confirm('Lock their plan as it is now? ZOH\\'s regular texts start, and recording 2 and the summary card open.')">They've agreed: lock the plan</button><span class="muted">If they said yes to their plan but it didn't lock.</span></form></div>`;
  } else {
    const zones = ZONES.includes(tester.timeZone) ? ZONES : [tester.timeZone, ...ZONES];
    const zone = box.timeZone ?? tester.timeZone;
    const suggested = (field: keyof NonNullable<OnboardingCall["suggested"]>) => (call?.suggested?.[field] !== undefined && !call.touched.includes(field) ? ` <span class="muted">(from the recording)</span>` : "");
    panel = `<div class="card"><h3>First step</h3><form method="post" action="${base}/box" class="stack">
<label><span>Goal${suggested("goalSlug")}</span><select name="goalSlug"><option value="">Pick their goal</option>${goals.map((g) => `<option value="${esc(g.slug)}"${g.slug === box.goalSlug ? " selected" : ""}>${esc(g.title)}</option>`).join("")}</select></label>
<label><span>First step${suggested("step")}</span><textarea name="step" rows="2" placeholder="10 minutes on the cube: just the white cross">${esc(box.step ?? "")}</textarea></label>
<div class="ob-grid"><label><span>Minutes${suggested("minutes")}</span><input name="minutes" type="number" min="1" max="600" value="${esc(box.minutes ?? "")}"></label>
<label><span>Proof${suggested("proof")}</span><select name="proof">${PROOF_METHODS.map((p) => `<option${p === (box.proof ?? "photo") ? " selected" : ""}>${p}</option>`).join("")}</select></label>
<label><span>Time zone${suggested("timeZone")}</span><select name="timeZone">${zones.map((z) => `<option${z === zone ? " selected" : ""}>${esc(z)}</option>`).join("")}</select></label></div>
<label><span>Notes for ZOH <span class="muted">(optional)</span>${suggested("notes")}</span><textarea name="notes" rows="2" placeholder="Loves the cube, nervous about getting stuck, has 10 minutes before dinner">${esc(box.notes ?? "")}</textarea></label>
<div class="row ob-actions"><button class="small">Save</button><button class="primary small" name="confirm" value="1">Confirm and text the first step</button></div>
</form></div>`;
  }
  return `<section class="ob" id="onboarding">${head}${recording1}${panel}${record}</section>${refresh}`;
}
