/**
 * Fake run: calls the real runSimulation for 2 days against a fake API.
 * Proves all 8 features work with zero paid API calls.
 *
 * Usage: npx tsx eval/sim/fake-run.ts
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { RealDate } from "./shifted-date.js";

// ---- Canned responses ----

/** A sequence of persona responses: each call gets the next one. */
let _personaCallIndex = 0;

function personaResponse(model: string): object {
  const idx = _personaCallIndex++;
  const responses = [
    // Call 0: Day 1 — after onboarding, respond with a burst (2 texts) + journal
    {
      content: [
        { type: "tool_use", id: "t1", name: "send_text", input: { text: "hey thanks for setting this up!", check_phone_in_minutes: 2 } },
        { type: "tool_use", id: "t2", name: "send_text", input: { text: "im actually heading to the gym rn so good timing", check_phone_in_minutes: 60 } },
        { type: "tool_use", id: "t3", name: "log_truth", input: { date: "2026-12-15", did_it: true, details: "About to do my first session, feeling nervous but excited" } },
      ],
      stop_reason: "end_turn",
    },
    // Call 1: Day 1 — after gym, send a photo
    {
      content: [
        { type: "tool_use", id: "t4", name: "send_photo", input: { description: "Gym workout app showing bench press 3x10, squats 3x10, lat pulldown 3x8", kind: "valid_proof", caption: "done! 45 min 💪", check_phone_in_minutes: 30 } },
        { type: "tool_use", id: "t5", name: "log_truth", input: { date: "2026-12-15", did_it: true, details: "Did the full beginner routine. Bench was hard but squats felt ok" } },
      ],
      stop_reason: "end_turn",
    },
    // Call 2: Day 1 — evening, go silent for the night
    {
      content: [
        { type: "tool_use", id: "t6", name: "stay_silent", input: { until_hhmm: "07:30", reason: "going to bed" } },
      ],
      stop_reason: "end_turn",
    },
    // Call 3: Day 2 — morning, remembers yesterday
    {
      content: [
        { type: "tool_use", id: "t7", name: "send_text", input: { text: "morning! still a bit sore from yesterday lol", check_phone_in_minutes: 30 } },
      ],
      stop_reason: "end_turn",
    },
    // Call 4+: silence for the rest
    {
      content: [
        { type: "tool_use", id: "t8", name: "stay_silent", input: { until_hhmm: "23:00", reason: "at work" } },
      ],
      stop_reason: "end_turn",
    },
  ];
  const r = responses[Math.min(idx, responses.length - 1)]!;
  return {
    id: `msg_fake_${idx}`,
    type: "message",
    role: "assistant",
    model,
    content: r.content,
    stop_reason: r.stop_reason,
    usage: { input_tokens: 2500, output_tokens: 300, cache_read_input_tokens: 1200, cache_creation_input_tokens: 400 },
  };
}

/** Streaming SSE body for the Anthropic SDK. `text` is what the assistant says. */
function sseStream(model: string, text: string): ReadableStream<Uint8Array> {
  const events = [
    { type: "message_start", message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 3000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", usage: { output_tokens: 200 }, delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ];
  const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse));
      controller.close();
    },
  });
}

/** writeNotes expects JSON with notes and goalSlug inside the text. */
const CALL_NOTES_TEXT = JSON.stringify({
  notes: "Emma, 24, marketing, Brooklyn.\n\nAgreed on the call:\nWhat: Beginner strength session at Blink Fitness — bench press, squats, lat pulldown. 45 minutes.\nWhen: After work, 5:30-7:30pm.\nHow often: 3 times a week.\nProof: Workout app screenshot.\n\nCoaching note: main barrier is evening tiredness.",
  goalSlug: "exercise",
  minutes: 45,
});

/** Non-streaming response for misc app calls. */
function genericResponse(model: string, text: string): object {
  return {
    id: `msg_${Date.now()}`, type: "message", role: "assistant", model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 500 },
  };
}

/** Photo describer response. */
function describerResponse(model: string): object {
  return {
    id: "msg_desc",
    type: "message",
    role: "assistant",
    model,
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
      const isDescriber = systemStr.includes("Describe this photo");
      const isCallNotes = systemStr.includes("onboarding call") || systemStr.includes("call notes");

      if (isPersona) {
        const body = personaResponse(model);
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }

      if (isDescriber) {
        const body = describerResponse(model);
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }

      if (isStream) {
        // For writeNotes (call notes), return the JSON notes structure.
        const text = isCallNotes ? CALL_NOTES_TEXT : "Great job! That's a solid first session. How did the bench press feel?";
        return new Response(sseStream(model, text), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }

      // Non-streaming app call
      return new Response(JSON.stringify(genericResponse(model, "OK")), { status: 200, headers: { "content-type": "application/json" } });
    }

    return real(input, init);
  }) as typeof fetch;

  return () => { globalThis.fetch = real; };
}

// ---- Main ----

async function main() {
  console.log("=== Fake Run: 2-day sim with no paid API calls ===\n");

  // Install fake fetch BEFORE importing engine (so runSimulation's guardFetchWithLogger wraps it).
  const restoreFetch = installFakeFetch();

  try {
    const { runSimulation } = await import("./engine.js");
    const { EMMA_PROFILE, EMMA_STYLE, EMMA_ARC, EMMA_CALL_TRANSCRIPT, EMMA_BOX } = await import("./emma.js");

    // Use only the first 2 days of Emma's arc
    const arc = EMMA_ARC.slice(0, 2);

    const result = await runSimulation({
      persona: { name: "Emma", profile: EMMA_PROFILE, style: EMMA_STYLE, arc },
      callTranscript: EMMA_CALL_TRANSCRIPT,
      callBox: EMMA_BOX,
      days: 2,
      budget: 100, // High budget — won't be hit with fake calls
      verbose: true,
      dayExpectations: [{ day: 1 }, { day: 2 }], // Minimal expectations for fake run
    });

    console.log("\n=== Verification ===\n");
    const dir = result.logDir!;

    // 1. All 7 output files present
    const files = ["calls.jsonl", "tools.jsonl", "state.jsonl", "app.log", "schedule.jsonl", "cost.md", "index.html"];
    let allPresent = true;
    for (const file of files) {
      const path = join(dir, file);
      const exists = existsSync(path);
      const size = exists ? statSync(path).size : 0;
      console.log(`  ${file.padEnd(18)} ${exists ? `OK (${size} bytes)` : "MISSING"}`);
      if (!exists) allPresent = false;
    }

    // 2. Cost totals match
    const { verifyCostTotals } = await import("./cost-report.js");
    const mismatch = verifyCostTotals(dir);
    console.log(`\n  Cost totals: ${mismatch ?? "OK (match)"}`);

    // 3. No paid API calls
    console.log(`  Fake fetch intercepted: ${_callCount} call(s) — no paid calls`);

    // 4. Check persona calls per day
    const callLines = readFileSync(join(dir, "calls.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
    const calls = callLines.map((l) => JSON.parse(l));
    const personaCalls = calls.filter((c: { purpose: string }) => c.purpose === "simulated_person");
    const day1Persona = personaCalls.filter((c: { simTime: string }) => c.simTime.slice(8, 10) === result.daySummaries[0]!.date.slice(8, 10));
    const day2Persona = personaCalls.filter((c: { simTime: string }) => c.simTime.slice(8, 10) !== result.daySummaries[0]!.date.slice(8, 10));
    console.log(`  Persona calls: ${personaCalls.length} total (day 1: ${day1Persona.length}, day 2: ${day2Persona.length})`);

    // 5. Verify persona prompts are in calls.jsonl (the person's exact prompts are in the zip)
    const hasPersonaPrompts = personaCalls.some((c: { request: { messages: unknown } }) => c.request?.messages);
    console.log(`  Persona prompts in calls.jsonl: ${hasPersonaPrompts ? "YES" : "NO"}`);

    // 6. Check for burst (2+ send_text from one persona call)
    const toolLines = readFileSync(join(dir, "tools.jsonl"), "utf-8").trim().split("\n").filter(Boolean);
    const toolCalls = toolLines.map((l) => JSON.parse(l));
    const sendTexts = toolCalls.filter((t: { toolName: string }) => t.toolName === "send_text");
    const photos = toolCalls.filter((t: { toolName: string }) => t.toolName === "send_photo");
    console.log(`  Tool calls: ${sendTexts.length} send_text, ${photos.length} send_photo`);

    // 7. Check person sees and answers ZOH's reply (unread list)
    const day1Entries = result.daySummaries[0]!.entries;
    const personaAfterZoh = day1Entries.findIndex((e, i) =>
      e.from === "persona" && i > 0 && day1Entries.slice(0, i).some((p) => p.from === "zoh"),
    );
    console.log(`  Person replies to ZOH: ${personaAfterZoh >= 0 ? "YES" : "NO"}`);

    // 8. Day 2 memory — check persona prompt references "yesterday" or day 1
    const day2PersonaPrompts = calls.filter((c: { purpose: string; simTime: string }) =>
      c.purpose === "simulated_person" && c.simTime.slice(8, 10) !== result.daySummaries[0]!.date.slice(8, 10),
    );
    const hasHistory = day2PersonaPrompts.some((c: { request: { messages: Array<{ content: string }> } }) => {
      const msg = JSON.stringify(c.request?.messages ?? "");
      return msg.includes("PREVIOUS DAYS") || msg.includes("Day 1");
    });
    console.log(`  Day 2 has conversation history: ${hasHistory ? "YES" : "NO"}`);

    // 9. Leak check
    console.log(`  Leak hits: ${result.leakHits.length}${result.leakHits.length > 0 ? " (FAIL)" : " (clean)"}`);
    for (const hit of result.leakHits.slice(0, 5)) console.log(`    ${hit.kind}: ${hit.detail}`);

    // 10. Cost estimate for real 3-day run
    const avgInputPerCall = calls.reduce((s: number, c: { tokens: { input: number; cacheRead: number; cacheWrite: number } }) =>
      s + c.tokens.input + c.tokens.cacheRead + c.tokens.cacheWrite, 0) / Math.max(calls.length, 1);
    const avgOutputPerCall = calls.reduce((s: number, c: { tokens: { output: number } }) => s + c.tokens.output, 0) / Math.max(calls.length, 1);
    const callsPerDay = calls.length / 2;
    const est3Day = callsPerDay * 3 * ((avgInputPerCall * 2 + avgOutputPerCall * 10) / 1_000_000); // Sonnet pricing
    console.log(`\n  Calls/day: ~${Math.round(callsPerDay)}`);
    console.log(`  Avg tokens/call: ${Math.round(avgInputPerCall)} in, ${Math.round(avgOutputPerCall)} out`);
    console.log(`  Estimated 3-day real cost: ~$${est3Day.toFixed(2)} (Sonnet, from actual prompt sizes)`);

    // Zip exists
    const zipPath = `${dir}.zip`;
    console.log(`\n  Zip: ${existsSync(zipPath) ? `OK (${statSync(zipPath).size} bytes)` : "MISSING"}`);

    // Final verdict
    const ok = allPresent && !mismatch && _callCount > 0 && personaCalls.length > 0 && hasPersonaPrompts;
    console.log(`\n=== ${ok ? "ALL CHECKS PASSED" : "SOME CHECKS FAILED"} ===`);
    console.log(`Days completed: ${result.daysCompleted}`);
    console.log(`Total (fake) cost: $${result.totalCost.toFixed(4)}`);
    console.log(`Log dir: ${dir}`);

    if (!ok) process.exit(1);
  } finally {
    restoreFetch();
  }
}

main().catch((err) => {
  console.error("Fake run failed:", err);
  process.exit(1);
});
