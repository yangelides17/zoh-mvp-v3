/**
 * Fake run: proves the full-log pipeline works without any paid API calls.
 * Intercepts all Claude API requests and returns canned responses, then
 * verifies all 7 output files are created and cost.md totals match calls.jsonl.
 *
 * Usage: npx tsx eval/sim/fake-run.ts
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SimLogger, setPurpose, clearPurpose } from "./logger.js";
import { generateCostReport, verifyCostTotals } from "./cost-report.js";
import { generateIndexHtml } from "./index-page.js";

// ---- Canned response ----

/** A minimal valid Claude API response with tool use. */
function cannedResponse(model: string, toolName?: string): object {
  const content = toolName
    ? [
        { type: "text", text: "Let me help with that." },
        { type: "tool_use", id: "toolu_fake_001", name: toolName, input: { text: "Hello from ZOH!" } },
      ]
    : [{ type: "text", text: "Hello! Welcome to ZOH. I'm your coach and I'm here to help you build your daily step." }];

  return {
    id: "msg_fake_001",
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: toolName ? "tool_use" : "end_turn",
    usage: {
      input_tokens: 1500,
      output_tokens: 250,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 300,
    },
  };
}

/** A streaming SSE response. */
function cannedStreamResponse(model: string): string {
  const events = [
    `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_stream_001", model, usage: { input_tokens: 2000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 } } })}`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Great, let's get started with your plan!" } })}`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_stream_001", name: "send_reply" } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text": "Welcome!' } })}`,
    `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"}' } })}`,
    `data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
    `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 350 }, delta: { stop_reason: "tool_use" } })}`,
    `data: ${JSON.stringify({ type: "message_stop" })}`,
  ];
  return events.join("\n") + "\n";
}

// ---- Fake fetch ----

let _callCount = 0;

function installFakeFetch(): () => void {
  const real = globalThis.fetch;
  _callCount = 0;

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

      if (isStream) {
        const body = cannedStreamResponse(model);
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      } else {
        const body = cannedResponse(model, _callCount % 3 === 0 ? "send_reply" : undefined);
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // Allow non-Claude requests through (but there shouldn't be any in the fake run)
    return real(input, init);
  }) as typeof fetch;

  return () => { globalThis.fetch = real; };
}

// ---- Main ----

async function main() {
  console.log("=== Fake Run: proving full-log pipeline with no paid API calls ===\n");

  const logger = new SimLogger("fake-test");
  console.log(`Output directory: ${logger.outputDir}\n`);

  // Install fake fetch that returns canned responses
  const restore = installFakeFetch();

  // Import guardFetchWithLogger to wire it up
  const { guardFetchWithLogger, createMeter } = await import("../harness.js");
  const meter = createMeter();
  let simTime = new Date("2026-11-02T14:00:00Z");
  const simClock = () => simTime;

  const restoreGuard = guardFetchWithLogger(meter, logger, simClock);

  try {
    // ---- Simulate a sequence of API calls with different purposes ----

    // 1. Call notes (non-streaming)
    setPurpose("call_notes");
    simTime = new Date("2026-11-02T14:00:00Z");
    await fakeCloudeCall(false);
    clearPurpose();

    // 2. Reply (streaming)
    setPurpose("reply");
    simTime = new Date("2026-11-02T14:05:00Z");
    await fakeCloudeCall(true);
    clearPurpose();

    // 3. Another reply
    setPurpose("reply");
    simTime = new Date("2026-11-02T14:10:00Z");
    await fakeCloudeCall(false);
    clearPurpose();

    // 4. Scheduled text
    setPurpose("scheduled_text");
    simTime = new Date("2026-11-02T18:00:00Z");
    await fakeCloudeCall(false);
    clearPurpose();

    // 5. Memory writer
    setPurpose("memory_writer");
    simTime = new Date("2026-11-03T08:00:00Z");
    await fakeCloudeCall(true);
    clearPurpose();

    // 6. Simulated person
    setPurpose("simulated_person");
    simTime = new Date("2026-11-03T08:30:00Z");
    await fakeCloudeCall(false);
    clearPurpose();

    // 7. Planner
    setPurpose("planner_designer");
    simTime = new Date("2026-11-03T08:35:00Z");
    await fakeCloudeCall(false);
    clearPurpose();

    // 8. Unknown
    simTime = new Date("2026-11-03T09:00:00Z");
    await fakeCloudeCall(false);

    // Wait for async logging to settle
    await new Promise((r) => setTimeout(r, 200));

    // ---- Write state.jsonl ----
    logger.logState({
      simTime: "2026-11-02T14:00:00Z",
      realTime: new Date().toISOString(),
      event: "inbound_text",
      eventDetail: "Tester says hello",
      changes: [
        { table: "messages", action: "insert", rowId: "msg-001", after: { id: "msg-001", content: "Hello!", direction: "inbound" } },
      ],
    });
    logger.logState({
      simTime: "2026-11-02T18:00:00Z",
      realTime: new Date().toISOString(),
      event: "scheduler_tick",
      eventDetail: "Evening check-in",
      changes: [
        { table: "schedule_entries", action: "update", rowId: "ent-001", before: { status: "pending" }, after: { status: "sent" } },
      ],
    });
    logger.logState({
      simTime: "2026-11-03T03:00:00Z",
      realTime: new Date().toISOString(),
      event: "nightly_run",
      eventDetail: "Day 1 nightly pass",
      changes: [
        { table: "memory_entries", action: "insert", rowId: "mem-001", after: { type: "note", text: "They seem motivated" } },
        { table: "person_notes", action: "insert", rowId: "pn-001", after: { kind: "card", text: "Emma, 28, fitness focused" } },
      ],
    });
    logger.logState({
      simTime: "2026-11-03T03:10:00Z",
      realTime: new Date().toISOString(),
      event: "day_snapshot",
      eventDetail: "Day 1 end-of-day",
      changes: [
        { table: "testers", action: "insert", rowId: "t-001", after: { phase: "active", phone: "+1***" } },
        { table: "messages", action: "insert", rowId: "msg-001", after: { content: "Hello!", direction: "inbound" } },
        { table: "messages", action: "insert", rowId: "msg-002", after: { content: "Welcome to ZOH!", direction: "outbound" } },
      ],
    });

    // ---- Write schedule.jsonl ----
    logger.logSchedule({
      simTime: "2026-11-02T18:00:00Z",
      realTime: new Date().toISOString(),
      entryId: "ent-001",
      purpose: "Evening check-in",
      why: "Remind about their step",
      createdBy: "planner",
      dueAt: "2026-11-02T18:00:00Z",
      tooLateAt: "2026-11-02T20:00:00Z",
      outcome: "sent",
    });
    logger.logSchedule({
      simTime: "2026-11-03T07:00:00Z",
      realTime: new Date().toISOString(),
      entryId: "ent-002",
      purpose: "Morning nudge",
      why: "Start the day",
      createdBy: "planner",
      dueAt: "2026-11-03T07:00:00Z",
      outcome: "pending",
    });

    // ---- Write app.log ----
    logger.logApp("info", "2026-11-02T14:00:00Z", "Inbound text from tester");
    logger.logApp("debug", "2026-11-02T14:00:01Z", "Coach reply started");
    logger.logApp("info", "2026-11-02T14:00:03Z", "Coach reply complete, 1 text sent");
    logger.logApp("warn", "2026-11-02T18:00:00Z", "Scheduled text took 2.5s to generate");
    logger.logApp("info", "2026-11-03T03:00:00Z", "Nightly pass started");
    logger.logApp("info", "2026-11-03T03:05:00Z", "Nightly pass complete: 1 note, 1 person card");

    // ---- Generate reports ----
    const costReport = generateCostReport(logger.outputDir);
    logger.writeFile("cost.md", costReport);

    const indexHtml = generateIndexHtml(logger.outputDir, "Fake Test");
    logger.writeFile("index.html", indexHtml);

    // ---- Verify ----
    console.log("Verifying output files...\n");

    const expectedFiles = ["calls.jsonl", "tools.jsonl", "state.jsonl", "app.log", "schedule.jsonl", "cost.md", "index.html"];
    let allPresent = true;
    for (const file of expectedFiles) {
      const path = join(logger.outputDir, file);
      const exists = existsSync(path);
      const size = exists ? statSync(path).size : 0;
      const status = exists ? `OK (${size} bytes)` : "MISSING";
      console.log(`  ${file.padEnd(18)} ${status}`);
      if (!exists) allPresent = false;
    }

    console.log("");

    // Verify totals
    const mismatch = verifyCostTotals(logger.outputDir);
    if (mismatch) {
      console.log(`  FAIL: ${mismatch}`);
    } else {
      console.log("  cost.md totals match calls.jsonl: OK");
    }

    // Verify no real API calls were made
    console.log(`  Fake fetch intercepted ${_callCount} API call(s): OK (no paid calls)`);

    // Verify calls.jsonl content
    const callLines = readFileSync(join(logger.outputDir, "calls.jsonl"), "utf-8").trim().split("\n");
    console.log(`  calls.jsonl: ${callLines.length} call(s) recorded`);

    const toolLines = readFileSync(join(logger.outputDir, "tools.jsonl"), "utf-8").trim().split("\n");
    console.log(`  tools.jsonl: ${toolLines.length} tool call(s) recorded`);

    const stateLines = readFileSync(join(logger.outputDir, "state.jsonl"), "utf-8").trim().split("\n");
    console.log(`  state.jsonl: ${stateLines.length} state record(s)`);

    const schedLines = readFileSync(join(logger.outputDir, "schedule.jsonl"), "utf-8").trim().split("\n");
    console.log(`  schedule.jsonl: ${schedLines.length} schedule record(s)`);

    // Zip it
    console.log("\nZipping...");
    const zipPath = logger.zip();
    console.log(`  Zip: ${zipPath} (${statSync(zipPath).size} bytes)`);

    // Summary
    console.log("\n=== Result ===");
    if (allPresent && !mismatch && _callCount === 8) {
      console.log("ALL CHECKS PASSED. No paid API calls. All 7 files produced.");
      console.log(`\nSample output: ${logger.outputDir}`);
    } else {
      console.log("SOME CHECKS FAILED.");
      process.exit(1);
    }
  } finally {
    restoreGuard();
    restore();
  }
}

async function fakeCloudeCall(stream: boolean): Promise<void> {
  const body = JSON.stringify({
    model: "claude-sonnet-5-5",
    max_tokens: 4096,
    stream,
    system: [{ type: "text", text: "You are a coaching assistant." }],
    tools: [{ name: "send_reply", description: "Send a text", input_schema: { type: "object", properties: { text: { type: "string" } } } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Hello, I'd like to get started." }] },
    ],
  });

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": "sk-ant-FAKE-KEY-NOT-REAL",
      "anthropic-version": "2023-06-01",
    },
    body,
  });

  // For streaming, read the whole body
  if (stream) {
    await res.text();
  } else {
    await res.json();
  }
}

main().catch((err) => {
  console.error("Fake run failed:", err);
  process.exit(1);
});
