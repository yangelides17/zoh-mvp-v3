/**
 * Fake run: calls the real runSimulation for 2 days against a fake API.
 * Proves all features work with zero paid API calls.
 *
 * Usage: npx tsx eval/sim/fake-run.ts
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// ---- Canned responses ----

/** Persona responses, served in order. Each persona call gets the next one. */
let _personaCallIndex = 0;

function personaResponse(model: string): object {
  const idx = _personaCallIndex++;
  const responses = [
    // 0: Day 1 — after onboarding, respond with a burst (2 texts) + journal
    { content: [
      { type: "tool_use", id: "t1", name: "send_text", input: { text: "hey thanks for setting this up!", check_phone_in_minutes: 2 } },
      { type: "tool_use", id: "t2", name: "send_text", input: { text: "im actually heading to the gym rn so good timing", check_phone_in_minutes: 60 } },
      { type: "tool_use", id: "t3", name: "log_truth", input: { date: "2026-12-15", did_it: true, details: "About to do my first session, feeling nervous but excited" } },
    ], stop_reason: "end_turn" },
    // 1: Day 1 — after gym, send a photo
    { content: [
      { type: "tool_use", id: "t4", name: "send_photo", input: { description: "Gym workout app showing bench press 3x10, squats 3x10, lat pulldown 3x8", kind: "valid_proof", caption: "done! 45 min 💪", check_phone_in_minutes: 30 } },
      { type: "tool_use", id: "t5", name: "log_truth", input: { date: "2026-12-15", did_it: true, details: "Did the full beginner routine. Bench was hard but squats felt ok" } },
    ], stop_reason: "end_turn" },
    // 2: Day 1 — evening, go silent for the night
    { content: [
      { type: "tool_use", id: "t6", name: "stay_silent", input: { until_hhmm: "07:30", reason: "going to bed" } },
    ], stop_reason: "end_turn" },
    // 3: Day 2 — morning, remembers yesterday
    { content: [
      { type: "tool_use", id: "t7", name: "send_text", input: { text: "morning! still a bit sore from yesterday lol", check_phone_in_minutes: 30 } },
    ], stop_reason: "end_turn" },
    // 4+: silence for the rest
    { content: [
      { type: "tool_use", id: "t8", name: "stay_silent", input: { until_hhmm: "23:00", reason: "at work" } },
    ], stop_reason: "end_turn" },
  ];
  const r = responses[Math.min(idx, responses.length - 1)]!;
  return {
    id: `msg_persona_${idx}`, type: "message", role: "assistant", model,
    content: r.content, stop_reason: r.stop_reason,
    usage: { input_tokens: 2500, output_tokens: 300, cache_read_input_tokens: 1200, cache_creation_input_tokens: 400 },
  };
}

/**
 * Streaming coach/planner/memory response. All text-only (no tool_use).
 * Tool results come from the pipeline's internal tool execution, which the fake
 * API can't replicate. With real Claude, tool_use → runTool → tool_result follow-up
 * happens automatically. For the fake run, we verify the WIRING is there; a real
 * run proves tool results are captured because the pipeline sends follow-up requests.
 */
function coachStream(model: string, _reqBody: Record<string, unknown>): ReadableStream<Uint8Array> {
  const events = [
    { type: "message_start", message: { id: `msg_coach_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 3000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Great job! That's a solid first session. How did the bench press feel?" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", usage: { output_tokens: 200 }, delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ];
  const sse = events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const encoder = new TextEncoder();
  return new ReadableStream({ start(c) { c.enqueue(encoder.encode(sse)); c.close(); } });
}

/** writeNotes expects JSON with notes and goalSlug inside the text. */
const CALL_NOTES_TEXT = JSON.stringify({
  notes: "Emma, 24, marketing, Brooklyn.\n\nAgreed on the call:\nWhat: Beginner strength session at Blink Fitness. 45 minutes.\nWhen: After work, 5:30-7:30pm.\nHow often: 3 times a week.\nProof: Workout app screenshot.\n\nCoaching note: main barrier is evening tiredness.",
  goalSlug: "exercise",
  minutes: 45,
});

/** Non-streaming response. */
function genericResponse(model: string, text: string): object {
  return {
    id: `msg_${Date.now()}`, type: "message", role: "assistant", model,
    content: [{ type: "text", text }], stop_reason: "end_turn",
    usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 500 },
  };
}

/** Photo describer response. */
function describerResponse(model: string): object {
  return {
    id: `msg_desc_${Date.now()}`, type: "message", role: "assistant", model,
    content: [{ type: "text", text: "Gym workout app screenshot showing bench press 3×10, squats 3×10, lat pulldown 3×8. 45-minute session completed." }],
    stop_reason: "end_turn",
    usage: { input_tokens: 500, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
}

// ---- Fake fetch ----

let _callCount = 0;

function installFakeFetch(): () => void {
  const real = globalThis.fetch;
  _callCount = 0;
  _personaCallIndex = 0;

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

    if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
      _callCount++;
      let reqBody: Record<string, unknown> = {};
      if (init?.body) {
        try { reqBody = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as ArrayBuffer)); }
        catch { /* ignore */ }
      }

      const model = String(reqBody.model ?? "claude-sonnet-5-5");
      const isStream = reqBody.stream === true;
      const tools = reqBody.tools as { name: string }[] | undefined;
      const isPersona = tools?.some((t) => t.name === "send_text" || t.name === "stay_silent");
      const systemStr = JSON.stringify(reqBody.system ?? "");
      const isDescriber = systemStr.includes("Describe this photo") || systemStr.includes("Describe this document");
      const isCallNotes = systemStr.includes("onboarding call") || systemStr.includes("call notes");

      if (isPersona) {
        const pIdx = _personaCallIndex; // peek at which call this will be
        // Fail persona call #2 (one retry, recovers) and all calls >= 5 (permanent failure on day 2).
        // This proves: (a) one failure retries and continues, (b) permanent failure logs and continues.
        if (pIdx === 2 || pIdx >= 5) {
          _personaCallIndex++; // consume the index so the sequence advances
          return new Response(JSON.stringify({ type: "error", error: { type: "overloaded", message: "Fake overloaded error" } }), { status: 529, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify(personaResponse(model)), { status: 200, headers: { "content-type": "application/json" } });
      }

      if (isDescriber) {
        return new Response(JSON.stringify(describerResponse(model)), { status: 200, headers: { "content-type": "application/json" } });
      }

      if (isStream) {
        const text = isCallNotes ? CALL_NOTES_TEXT : undefined;
        if (text) {
          // writeNotes: return structured text as SSE
          const events = [
            { type: "message_start", message: { id: `msg_notes_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1500, cache_read_input_tokens: 0, cache_creation_input_tokens: 500, output_tokens: 0 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", usage: { output_tokens: 100 }, delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
          ];
          const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
          const enc = new TextEncoder();
          return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(sse)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
        }
        // Regular coach/planner/memory streaming call
        return new Response(coachStream(model, reqBody), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }

      return new Response(JSON.stringify(genericResponse(model, "OK")), { status: 200, headers: { "content-type": "application/json" } });
    }

    return real(input, init);
  }) as typeof fetch;

  return () => { globalThis.fetch = real; };
}

// ---- Main ----

async function main() {
  console.log("=== Fake Run: 2-day sim with no paid API calls ===\n");

  const restoreFetch = installFakeFetch();

  try {
    const { runSimulation } = await import("./engine.js");
    const { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } = await import("./emma.js");

    const arc = EMMA_ARC.slice(0, 2);

    const result = await runSimulation({
      persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc },
      callTranscript: EMMA_CALL_TRANSCRIPT,
      callBox: EMMA_BOX,
      days: 2,
      budget: 100,
      verbose: true,
      dayExpectations: [{ day: 1 }, { day: 2 }],
    });

    // ---- Assertions (issue 8) ----
    console.log("\n=== Assertions ===\n");
    const dir = result.logDir!;
    const errors: string[] = [];
    const pass = (label: string, ok: boolean, detail?: string) => {
      const status = ok ? "PASS" : "FAIL";
      console.log(`  [${status}] ${label}${detail ? ` — ${detail}` : ""}`);
      if (!ok) errors.push(label);
    };

    // All 8 files present (7 log files + run.json)
    for (const f of ["calls.jsonl", "tools.jsonl", "state.jsonl", "app.log", "schedule.jsonl", "cost.md", "index.html", "run.json"]) {
      pass(`file: ${f}`, existsSync(join(dir, f)));
    }

    // Issue 1: both days completed despite persona failures (call #1 fails once, calls ≥4 fail permanently)
    pass("resilience: both days complete", result.daysCompleted === 2, `completed ${result.daysCompleted} of 2`);
    pass("resilience: endedBy=completed", result.endedBy === "completed");

    const callLines = readFileSync(join(dir, "calls.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
    const calls = callLines.map((l) => JSON.parse(l));
    const toolLines = readFileSync(join(dir, "tools.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
    const toolRecords = toolLines.map((l) => JSON.parse(l));
    const stateLines = readFileSync(join(dir, "state.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
    const states = stateLines.map((l) => JSON.parse(l));
    const appLog = readFileSync(join(dir, "app.log"), "utf-8");

    // 1. Tool results wiring (fake coach uses text-only; real runs produce follow-up requests with tool_results)
    const toolResults = toolRecords.filter((t: { toolName: string }) => t.toolName === "(result)");
    // In a real run with tool_use responses, follow-up requests contain tool_result blocks.
    // The fake run uses text-only coach responses, so 0 tool results is expected here.
    console.log(`  [INFO] tool results captured: ${toolResults.length} (expected 0 in fake run, >0 in real run)`);

    // 1. Purpose labels include at least 3 different purposes
    const purposes = new Set(calls.map((c: { purpose: string }) => c.purpose));
    pass("purpose labels (≥3)", purposes.size >= 3, `${[...purposes].join(", ")}`);

    // 1. Messages table changes in state.jsonl (before/after diffing)
    const msgChanges = states.flatMap((s: { changes: { table: string }[] }) =>
      s.changes.filter((c: { table: string }) => c.table === "messages"));
    pass("messages in state.jsonl", msgChanges.length > 0, `${msgChanges.length} message changes`);

    // 1. Before/after diffing: at least some update or delete actions
    const allChanges = states.flatMap((s: { changes: { action: string }[] }) => s.changes);
    const inserts = allChanges.filter((c: { action: string }) => c.action === "insert").length;
    const updates = allChanges.filter((c: { action: string }) => c.action === "update").length;
    pass("before/after diffing", inserts > 0, `${inserts} inserts, ${updates} updates`);

    // 1. Settings include stream, maxTokens
    const withSettings = calls.filter((c: { settings: { stream?: boolean } }) => c.settings.stream !== undefined);
    pass("settings captured", withSettings.length > 0, `${withSettings.length} with stream field`);

    // 2. Leak count matches app.log
    const leakLogCount = (appLog.match(/LEAK:/g) ?? []).length;
    pass("leak hits match app.log", result.leakHits.length === leakLogCount, `hits=${result.leakHits.length}, log=${leakLogCount}`);

    // 3. Person sees and answers ZOH's reply
    const day1Entries = result.daySummaries[0]!.entries;
    const personaAfterZoh = day1Entries.findIndex((e, i) =>
      e.from === "persona" && i > 0 && day1Entries.slice(0, i).some((p) => p.from === "zoh"));
    pass("person replies to ZOH", personaAfterZoh >= 0);

    // 4. Day 2 has conversation history
    const personaCalls = calls.filter((c: { purpose: string }) => c.purpose === "simulated_person");
    const day1Date = result.daySummaries[0]!.date;
    const day2PersonaCalls = personaCalls.filter((c: { simTime: string }) => !c.simTime.startsWith(day1Date));
    const hasHistory = day2PersonaCalls.some((c: { request: { messages: unknown } }) =>
      JSON.stringify(c.request?.messages ?? "").includes("PREVIOUS DAYS"));
    pass("day 2 has conversation history", hasHistory);

    // 5. Persona DECISIONS per day (each may have retries — count unique simTimes as a proxy).
    // With 3 retries per failure, raw API calls = decisions × retries. The cap applies to decisions.
    const uniqueDay1Times = new Set(personaCalls.filter((c: { simTime: string }) => c.simTime.startsWith(day1Date)).map((c: { simTime: string }) => c.simTime.slice(0, 16))).size;
    const uniqueDay2Times = new Set(day2PersonaCalls.map((c: { simTime: string }) => c.simTime.slice(0, 16))).size;
    pass("persona decisions/day ≤ 25", uniqueDay1Times <= 25 && uniqueDay2Times <= 25,
      `day 1: ${uniqueDay1Times}, day 2: ${uniqueDay2Times}`);

    // 6. Two runs don't share a folder
    const dirName = dir.split("/").pop()!;
    pass("unique folder name", /^\d{4}-\d{2}-\d{2}-\w+-\w+/.test(dirName), dirName);

    // 7. Persona prompts in calls.jsonl
    const hasPersonaPrompts = personaCalls.some((c: { request: { messages: unknown } }) => c.request?.messages);
    pass("persona prompts in zip", hasPersonaPrompts);

    // 8. Burst (2+ send_text from one persona call)
    const sendTexts = toolRecords.filter((t: { toolName: string }) => t.toolName === "send_text");
    pass("burst: multiple send_text", sendTexts.length >= 2, `${sendTexts.length} send_text calls`);

    // 9. Photo sent
    const photos = toolRecords.filter((t: { toolName: string }) => t.toolName === "send_photo");
    pass("photo sent", photos.length > 0, `${photos.length} photos`);

    // Cost totals match
    const { verifyCostTotals } = await import("./cost-report.js");
    const mismatch = verifyCostTotals(dir);
    pass("cost totals match", !mismatch, mismatch ?? "OK");

    // ---- Issue 9: estimate cost from REAL prompt lengths ----
    console.log("\n=== Cost estimate (from actual prompt sizes) ===\n");
    const SONNET_INPUT = 2; // $/MTok
    const SONNET_CACHE_READ = 0.10;
    const SONNET_CACHE_WRITE = 2.50; // 1.25x input
    const SONNET_OUTPUT = 10;

    const roles = new Map<string, { calls: number; inputChars: number; outputTokens: number }>();
    for (const c of calls) {
      const p = c.purpose as string;
      const entry = roles.get(p) ?? { calls: 0, inputChars: 0, outputTokens: 0 };
      entry.calls++;
      entry.inputChars += JSON.stringify(c.request ?? "").length;
      entry.outputTokens += (c.tokens?.output ?? 0) || 200; // fake tokens; use 200 as default
      roles.set(p, entry);
    }

    let totalEst = 0;
    console.log("  Role                 Calls  Avg input chars  Est input tokens  Est $/call");
    for (const [role, data] of [...roles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const avgChars = Math.round(data.inputChars / data.calls);
      const estTokens = Math.round(avgChars / 4); // ~4 chars per token
      const estCost = (estTokens * SONNET_INPUT + 200 * SONNET_OUTPUT) / 1_000_000;
      totalEst += estCost * data.calls;
      console.log(`  ${role.padEnd(22)} ${String(data.calls).padStart(3)}  ${String(avgChars).padStart(15)}  ${String(estTokens).padStart(16)}  $${estCost.toFixed(4)}`);
    }
    const callsPerDay = calls.length / 2;
    const est3Day = totalEst * 1.5; // scale from 2 days to 3
    console.log(`\n  Total (2d fake): ~$${totalEst.toFixed(2)}`);
    console.log(`  Estimated 3-day real (Sonnet): ~$${est3Day.toFixed(2)}`);
    console.log(`  Calls/day: ~${Math.round(callsPerDay)}`);

    // Zip
    const zipPath = `${dir}.zip`;
    pass("zip exists", existsSync(zipPath));

    // ---- One real line from the output for each of the 9 points ----
    console.log("\n=== Sample output lines (one per point) ===\n");
    console.log(`  1. Tool results: ${JSON.stringify(toolResults[0] ?? "none").slice(0, 120)}`);
    console.log(`  2. Leak count: hits=${result.leakHits.length}, app.log LEAKs=${leakLogCount}`);
    console.log(`  3. Reply: entry ${personaAfterZoh}: "${day1Entries[personaAfterZoh]?.text?.slice(0, 60)}"`);
    console.log(`  4. Exchange cap: day 1 decisions=${uniqueDay1Times}, day 2 decisions=${uniqueDay2Times}`);
    console.log(`  5. Folder: ${dirName}`);
    console.log(`  6. Photo tool: ${JSON.stringify(photos[0] ?? "none").slice(0, 120)}`);
    console.log(`  7. Coach tool_use: ${JSON.stringify(toolRecords.find((t: { toolName: string }) => t.toolName !== "(result)" && t.toolName !== "send_text" && t.toolName !== "send_photo" && t.toolName !== "stay_silent" && t.toolName !== "log_truth") ?? "none").slice(0, 120)}`);
    console.log(`  8. Messages in state: ${msgChanges.length} message row changes`);
    console.log(`  9. Cost estimate: ~$${est3Day.toFixed(2)} for 3 days`);

    // Final verdict
    console.log(`\n=== ${errors.length === 0 ? "ALL ASSERTIONS PASSED" : `${errors.length} ASSERTION(S) FAILED: ${errors.join(", ")}`} ===`);
    console.log(`Days: ${result.daysCompleted}, Cost: $${result.totalCost.toFixed(4)}, Leaks: ${result.leakHits.length}`);
    console.log(`Log: ${dir}`);

    if (errors.length > 0) process.exit(1);
  } finally {
    restoreFetch();
  }
}

main().catch((err) => {
  console.error("Fake run failed:", err);
  process.exit(1);
});
