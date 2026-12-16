/**
 * #301: turn panel, structured logs, and command-reply fixes.
 */
import { Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createCoach } from "../src/coach/coach.js";
import { messages, plans, scheduleEntries, testers, type Tester } from "../src/db/schema.js";
import type { ToolCallRecord } from "../src/claude/replier.js";
import { textItemsHtml, textsTabHtml } from "../src/console/views/threads.js";
import { turnPanelHtml } from "../src/console/views/turn-panel.js";
import { STYLE_FOR_TEST } from "../src/console/views/layout.js";
import { createDispatcher, type DispatcherDeps, type WakeUpFn } from "../src/schedule/dispatcher.js";
import { addEntry } from "../src/schedule/store.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { FakeClaudeModel, LINE, ME, DEV, WESTERN, inboundEvent, makeApp, makeDb, noopDayKeeper, onTextOnboarding, postWebhook, type TestApp } from "./helpers.js";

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
    t = await makeApp({ replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }) });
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
    t = await makeApp({ replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }) });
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
    t = await makeApp({ replier: createCoach({ db, model, checker: new FakeClaudeModel("SAFE") }), logger: { level: "info", stream } });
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

describe("texts tab split layout", () => {
  it("textsTabHtml includes section#texts and the click handler script", () => {
    const tester = {
      id: "t1", phone: "+1234567890", name: "Alex", timeZone: "America/New_York",
      createdAt: new Date(), contextStartedAt: new Date(),
    };
    const html = textsTabHtml([], tester as any, new Date(), 50);
    expect(html).toContain('id="texts"');
    expect(html).toContain("closePanel");
    expect(html).toContain("/turn/");
  });

  it("layout CSS includes split and panel rules", () => {
    expect(STYLE_FOR_TEST).toContain("#turn-panel");
    expect(STYLE_FOR_TEST).toContain("section#texts.split");
    expect(STYLE_FOR_TEST).toContain(".msg.me.selected");
  });
});

// ---- Scheduled text tracing ----

const baseNow = new Date("2026-12-01T14:00:00Z"); // 9 am ET
const noop = () => {};
const noopLog: Logger = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;

class FakeSendblue {
  sent: { number: string; content: string }[] = [];
  async sendMessage(msg: { number: string; content: string }) {
    this.sent.push(msg);
    return { messageHandle: `handle-${this.sent.length}`, status: "QUEUED", raw: {} };
  }
}

async function insertScheduleTester(db: import("../src/db/client.js").Db): Promise<Tester> {
  const phone = "+19085550100";
  const [row] = await db.insert(testers).values({
    phone,
    name: "Alex",
    timeZone: "America/New_York",
    timeZoneStatus: "confirmed",
    phase: "active" as any,  // eslint-disable-line @typescript-eslint/no-explicit-any -- test helper
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: row!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: phone,
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return row!;
}

function dispatcherDeps(db: import("../src/db/client.js").Db, overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    db,
    log: noopLog,
    sendblue: new FakeSendblue() as unknown as SendblueClient,
    allowedNumbers: ["*"],
    dayKeeper: noopDayKeeper,
    ...overrides,
  };
}

describe("scheduled text tracing", () => {
  it("a wake-up entry's outbound stores turn_id, trigger and tool_calls", async () => {
    const { db } = await makeDb();
    const tester = await insertScheduleTester(db);
    const sb = new FakeSendblue();
    // A wake-up that returns text with tool calls in timings.
    const wakeUp: WakeUpFn = async () => ({
      text: "Good morning! Time to read.",
      reasoning: "Morning kickoff",
      timings: {
        claude_effort: "low",
        tool_calls: JSON.stringify([{ name: "set_today_step", input: "Read 10 pages", result: "ok" }]),
      },
    });
    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      tooLateAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
      purpose: "Morning kickoff",
      why: "It's a step day",
      createdBy: "planner",
      reason: "Nightly run",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });

    const d = createDispatcher(dispatcherDeps(db, { sendblue: sb as unknown as SendblueClient, wakeUp }));
    await d.tickTester(tester, baseNow);

    expect(sb.sent).toHaveLength(1);
    // The outbound message should have timings with turn_id, trigger and tool_calls.
    const [outbound] = await db.select().from(messages).where(eq(messages.direction, "outbound"));
    expect(outbound).toBeDefined();
    const timings = outbound!.timings as Record<string, unknown>;
    expect(timings.turn_id).toBeDefined();
    expect(typeof timings.turn_id).toBe("string");
    expect((timings.turn_id as string).length).toBe(8);
    // Trigger is a schedule entry.
    expect(timings.trigger).toBeDefined();
    const trigger = JSON.parse(String(timings.trigger)) as { kind: string; entryId: string };
    expect(trigger.kind).toBe("schedule");
    expect(trigger.entryId).toBeDefined();
    // Tool calls passed through from the wake-up.
    expect(timings.tool_calls).toBeDefined();
    const toolCalls = JSON.parse(String(timings.tool_calls)) as { name: string }[];
    expect(toolCalls.some((tc) => tc.name === "set_today_step")).toBe(true);
    // Panel renders correctly.
    const html = turnPanelHtml(outbound!, outbound!, []);
    expect(html).toContain("Scheduled:");
    expect(html).toContain("set_today_step");
  });
});

describe("schedule.skipped log", () => {
  it("a skipped entry emits schedule.skipped with the reason", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const { db } = await makeDb();
    const tester = await insertScheduleTester(db);
    const sb = new FakeSendblue();
    const skipWakeUp: WakeUpFn = async () => null;

    await addEntry(db, {
      testerId: tester.id,
      dueAt: new Date(baseNow.getTime() - 60_000),
      tooLateAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
      purpose: "Morning kickoff",
      why: "It's a step day",
      createdBy: "planner",
      reason: "Nightly run",
      now: new Date(baseNow.getTime() - 2 * 60 * 60_000),
    });

    // A simple logger that writes JSON lines (matching what structured logs produce).
    const jsonLog = (...args: unknown[]) => {
      const obj = typeof args[0] === "object" ? args[0] as Record<string, unknown> : {};
      const msg = typeof args[1] === "string" ? args[1] : typeof args[0] === "string" ? args[0] : "";
      stream.write(JSON.stringify({ ...obj, msg }) + "\n");
    };
    const testLog: Logger = { info: jsonLog, warn: jsonLog, error: jsonLog, debug: jsonLog } as unknown as Logger;
    const d = createDispatcher(dispatcherDeps(db, {
      sendblue: sb as unknown as SendblueClient,
      wakeUp: skipWakeUp,
      log: testLog,
    }));
    await d.tickTester(tester, baseNow);

    expect(sb.sent).toHaveLength(0);
    const skipped = lines.find((l) => l.includes("schedule.skipped"));
    expect(skipped).toBeDefined();
    const parsed = JSON.parse(skipped!) as Record<string, unknown>;
    expect(parsed.event).toBe("schedule.skipped");
    expect(parsed.reason).toBe("wake-up skipped");
  });
});
