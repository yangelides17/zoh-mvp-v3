/**
 * #301: turn panel, structured logs, and command-reply fixes.
 */
import { Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { messages } from "../src/db/schema.js";
import type { ToolCallRecord } from "../src/claude/replier.js";
import { textItemsHtml } from "../src/console/views/threads.js";
import { turnPanelHtml } from "../src/console/views/turn-panel.js";
import { FakeClaudeModel, LINE, ME, DEV, WESTERN, inboundEvent, makeApp, makeDb, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

async function text(content: string, extra: Record<string, unknown> = {}) {
  const res = await postWebhook(t, inboundEvent({ content, ...extra }));
  expect(res.statusCode).toBe(200);
  await t.queue.idle();
}

/** All stored messages, oldest first. */
async function allMessages() {
  return t.db.select().from(messages).orderBy(messages.createdAt);
}

describe("turn ID and tool calls", () => {
  it("a reply with a tool call stores turn_id, trigger and tool_calls in timings", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    // Script: one tool call (save_name), then text
    model.script({ tools: [{ name: "save_name", input: { name: "Alex" } }] });
    t = await makeApp({ replier: createCoach({ db, model }) });
    await onTextOnboarding(db, ME, WESTERN);

    await text("My name is Alex");

    const rows = await allMessages();
    const inbound = rows.find((m) => m.direction === "inbound")!;
    const outbound = rows.find((m) => m.direction === "outbound" && !((m.timings as Record<string, unknown>)?.command))!;

    // Turn ID on the inbound
    const timings = inbound.timings as Record<string, unknown>;
    expect(timings.turn_id).toBeDefined();
    expect(typeof timings.turn_id).toBe("string");
    expect((timings.turn_id as string).length).toBe(8);

    // Trigger
    expect(timings.trigger).toBeDefined();
    const trigger = JSON.parse(String(timings.trigger)) as { kind: string; inboundIds: string[] };
    expect(trigger.kind).toBe("reply");
    expect(trigger.inboundIds).toContain(inbound.id);

    // Tool calls
    expect(timings.tool_calls).toBeDefined();
    const toolCalls = JSON.parse(String(timings.tool_calls)) as ToolCallRecord[];
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolCalls.some((tc) => tc.name === "save_name")).toBe(true);
    const saveCall = toolCalls.find((tc) => tc.name === "save_name")!;
    expect(saveCall.input).toContain("Alex");
    expect(saveCall.result).toBeDefined();
  });
});

describe("turn panel", () => {
  it("panel HTML shows tool name and trigger for a reply", async () => {
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    model.script({ tools: [{ name: "save_name", input: { name: "Alex" } }] });
    t = await makeApp({ replier: createCoach({ db, model }) });
    await onTextOnboarding(db, ME, WESTERN);

    await text("My name is Alex");

    const rows = await allMessages();
    const inbound = rows.find((m) => m.direction === "inbound")!;
    const outbound = rows.find((m) => m.direction === "outbound" && m.inReplyTo)!;

    const html = turnPanelHtml(outbound, inbound, [inbound]);

    // Shows trigger
    expect(html).toContain("Replied to");
    // Shows tool name
    expect(html).toContain("save_name");
    // Shows turn details heading
    expect(html).toContain("Turn details");
  });
});

describe("structured logs", () => {
  it("reply.finished log line is emitted with turn_id", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const { db } = await makeDb();
    const model = new FakeClaudeModel();
    t = await makeApp({ replier: createCoach({ db, model }), logger: { level: "info", stream } });
    await onTextOnboarding(db, ME, WESTERN);

    await text("Hey there");

    const finished = lines.find((l) => l.includes("reply.finished"));
    expect(finished).toBeDefined();
    const parsed = JSON.parse(finished!) as Record<string, unknown>;
    expect(parsed.event).toBe("reply.finished");
    expect(parsed.turn_id).toBeDefined();
    expect(typeof parsed.turn_id).toBe("string");
  });
});

describe("command rendering", () => {
  it("a command reply renders with event class, not msg class, in the texts tab", () => {
    // Build a fake message with timings.command = 1
    const msg = {
      id: "test-id",
      direction: "outbound" as const,
      contactNumber: "+1234567890",
      lineNumber: "+0987654321",
      content: "Clock set to real time.",
      mediaUrl: null,
      mediaKey: null,
      mediaContentType: null,
      transcript: null,
      mediaDeletedAt: null,
      description: null,
      sendblueHandle: null,
      service: null,
      status: "SENT",
      error: null,
      inReplyTo: null,
      sentAt: new Date(),
      timings: { command: 1 },
      raw: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const html = textItemsHtml([msg], new Date());
    // Should render as event, not as msg
    expect(html).toContain('class="event"');
    expect(html).not.toContain('class="msg me');
  });

  it("a normal outbound message still renders as a ZOH bubble", () => {
    const msg = {
      id: "test-id",
      direction: "outbound" as const,
      contactNumber: "+1234567890",
      lineNumber: "+0987654321",
      content: "Hey! Great job today.",
      mediaUrl: null,
      mediaKey: null,
      mediaContentType: null,
      transcript: null,
      mediaDeletedAt: null,
      description: null,
      sendblueHandle: null,
      service: null,
      status: "SENT",
      error: null,
      inReplyTo: null,
      sentAt: new Date(),
      timings: {},
      raw: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const html = textItemsHtml([msg], new Date());
    expect(html).toContain('class="msg me');
    expect(html).not.toContain('class="event"');
  });
});
