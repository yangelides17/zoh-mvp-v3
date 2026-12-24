/**
 * #494: a text that fails to send is kept in the conversation as failed (or unknown), and ZOH reads the plain fact.
 * Made-up text only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { messages, scheduleEntries, testers, type Tester } from "../src/db/schema.js";
import { createSendblueClient, failedStatus, SendblueError, sendOutcome } from "../src/sendblue/client.js";
import { toTurns } from "../src/pipeline/inbound.js";
import { coachHistory } from "../src/memory/context.js";
import { addEntry } from "../src/schedule/store.js";
import { createDispatcher, type DispatcherDeps } from "../src/schedule/dispatcher.js";
import { syncRuleDefaults } from "../src/schedule/seed.js";
import type { SendblueClient } from "../src/sendblue/client.js";
import type { Logger } from "../src/pipeline/inbound.js";
import { inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, FakeSendblue, type TestApp } from "./helpers.js";

const FAILED_LINE = "[This text failed to send. They never received it.]";
const UNKNOWN_LINE = "[It's not known whether this text reached them.]";

// ---- The client: which errors are retried ----

function clientWith(respond: () => Response | Promise<Response>) {
  let calls = 0;
  const client = createSendblueClient({
    baseUrl: "https://api.sendblue.test", apiKeyId: "id", apiKeySecret: "secret", fromNumber: "+19177412162",
    retryWaitsMs: [0, 0],
    fetch: (async () => { calls++; return respond(); }) as unknown as typeof fetch,
  });
  return { client, calls: () => calls };
}
const refusedConnection = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
const ok = () => new Response(JSON.stringify({ status: "QUEUED", message_handle: "h1" }), { status: 200 });

describe("sending: what is tried again", () => {
  it("tries again when the connection never opened, and then succeeds", async () => {
    let n = 0;
    const { client, calls } = clientWith(() => { if (++n === 1) throw refusedConnection(); return ok(); });
    const sent = await client.sendMessage({ number: "+19085550100", content: "hi" });
    expect(sent.messageHandle).toBe("h1");
    expect(calls()).toBe(2);
  });

  it("gives up after two more tries, as not sent", async () => {
    const { client, calls } = clientWith(() => { throw refusedConnection(); });
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(sendOutcome(err)).toBe("not_sent");
    expect(calls()).toBe(3);
  });

  it("never tries again after a timeout: it may have gone", async () => {
    const { client, calls } = clientWith(() => { throw new DOMException("timed out", "TimeoutError"); });
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(sendOutcome(err)).toBe("unknown");
    expect(calls()).toBe(1);
  });

  it("never tries again after a dropped connection", async () => {
    const { client, calls } = clientWith(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); });
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(sendOutcome(err)).toBe("unknown");
    expect(calls()).toBe(1);
  });

  it("treats an HTTP 5xx as unknown and does not try again", async () => {
    const { client, calls } = clientWith(() => new Response("oops", { status: 503 }));
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(sendOutcome(err)).toBe("unknown");
    expect(calls()).toBe(1);
  });

  it("treats an opt-out (HTTP 400, OPTED_OUT) as a refusal and does not try again", async () => {
    const { client, calls } = clientWith(() => new Response(JSON.stringify({ status: "ERROR", error_key: "OPTED_OUT" }), { status: 400 }));
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendblueError);
    expect((err as Error).message).toBe("Sendblue send failed (HTTP 400, OPTED_OUT)");
    expect(sendOutcome(err)).toBe("refused");
    expect(calls()).toBe(1);
  });

  it("treats a 2xx answer of ERROR as a refusal, and a 429 as one too", async () => {
    const declined = clientWith(() => new Response(JSON.stringify({ status: "DECLINED" }), { status: 200 }));
    expect(sendOutcome(await declined.client.sendMessage({ number: "+1", content: "x" }).catch((e: unknown) => e))).toBe("refused");
    const limited = clientWith(() => new Response("{}", { status: 429 }));
    expect(sendOutcome(await limited.client.sendMessage({ number: "+1", content: "x" }).catch((e: unknown) => e))).toBe("refused");
    expect(declined.calls() + limited.calls()).toBe(2);
  });

  it("T23: an OK answer that can't be read, or is empty, is unknown and never tried again", async () => {
    for (const body of ["<html>Bad gateway</html>", ""]) {
      const { client, calls } = clientWith(() => new Response(body, { status: 200 }));
      const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
      expect(sendOutcome(err)).toBe("unknown");
      expect(calls()).toBe(1);
    }
  });

  it.each([
    { how: "timed out while opening", cause: { code: "UND_ERR_CONNECT_TIMEOUT" } },
    { how: "host unreachable", cause: { code: "EHOSTUNREACH", syscall: "connect" } },
    { how: "every address failed while connecting", cause: Object.assign(new AggregateError([]), { code: "ETIMEDOUT", errors: [{ code: "ETIMEDOUT", syscall: "connect" }, { code: "ENETUNREACH", syscall: "connect" }] }) },
  ])("T25: a connection that never opened ($how) is failed, and not tried again: each try takes about 10 seconds", async ({ cause }) => {
    const { client, calls } = clientWith(() => { throw Object.assign(new TypeError("fetch failed"), { cause }); });
    const err = await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e);
    expect(failedStatus(err)).toBe("SEND_FAILED");
    expect(calls()).toBe(1);
  });

  it("T25: a timeout on a connection that did open stays unknown", async () => {
    const { client } = clientWith(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT", syscall: "read" } }); });
    expect(failedStatus(await client.sendMessage({ number: "+19085550100", content: "hi" }).catch((e: unknown) => e))).toBe("SEND_UNKNOWN");
  });
});

// ---- A reply that fails: what ZOH reads next ----

describe("a reply that fails to send", () => {
  let t: TestApp;
  beforeEach(async () => { t = await makeApp(); });
  afterEach(async () => { await t.close(); });

  async function secondTurnTexts(): Promise<string[]> {
    t.sendblue.failSend = false;
    await postWebhook(t, inboundEvent({ content: "Sorry, what was that?", message_handle: "in-2" }));
    await t.queue.idle();
    return t.replier.received[1]!.map((turn) => turn.text);
  }

  it("shows ZOH its own text as failed, in its place", async () => {
    t.sendblue.failSend = true;
    await postWebhook(t, inboundEvent({ content: "Hi there" }));
    await t.queue.idle();
    const [failed] = (await t.db.select().from(messages).where(eq(messages.direction, "outbound")));
    expect(failed).toMatchObject({ status: "SEND_FAILED" });
    const texts = await secondTurnTexts();
    expect(texts).toEqual(["Hi there", `${FAILED_LINE}\n"${failed!.content}"`, "Sorry, what was that?"]);
  });

  it("shows an unknown outcome as unknown, and keeps the full reason only for the founders", async () => {
    t.sendblue.failSend = true;
    t.sendblue.failError = new SendblueError("Sendblue send failed (HTTP 500)", 500, undefined, "unknown");
    await postWebhook(t, inboundEvent({ content: "Hi there" }));
    await t.queue.idle();
    const [row] = await t.db.select().from(messages).where(eq(messages.direction, "outbound"));
    expect(row).toMatchObject({ status: "SEND_UNKNOWN", error: "Sendblue send failed (HTTP 500)" });
    const texts = await secondTurnTexts();
    expect(texts[1]).toBe(`${UNKNOWN_LINE}\n"${row!.content}"`);
    for (const text of texts) expect(text).not.toMatch(/Sendblue|HTTP|OPTED_OUT|error/i);
  });

  it("T2: a command reply that times out is one unknown row, and ZOH never reads it", async () => {
    t.sendblue.failSend = true;
    t.sendblue.failError = new SendblueError("Sendblue send failed (TimeoutError)", 0, undefined, "unknown");
    await postWebhook(t, inboundEvent({ content: "STOP" }));
    await t.queue.idle();
    const out = await t.db.select().from(messages).where(eq(messages.direction, "outbound"));
    expect(out.map((m) => m.status)).toEqual(["SEND_UNKNOWN"]);
    expect(t.sendblue.sends).toHaveLength(1);
    t.sendblue.failSend = false;
    await postWebhook(t, inboundEvent({ content: "Hello again", message_handle: "in-3" }));
    await t.queue.idle();
    expect(t.replier.received[0]!.map((turn) => turn.text)).toEqual(["Hello again"]);
  });
});

// ---- A scheduled text that fails ----

describe("a scheduled text that fails to send", () => {
  const baseNow = new Date("2026-12-01T14:00:00Z");
  const noop = () => {};
  const log = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
  let db: Awaited<ReturnType<typeof makeDb>>["db"];
  let tester: Tester;

  beforeEach(async () => {
    ({ db } = await makeDb());
    await syncRuleDefaults(db);
    [tester] = (await db.insert(testers).values({
      phone: "+19085550100", name: "Alex", timeZone: "America/New_York", timeZoneStatus: "confirmed", phase: "active",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning()) as [Tester];
    await db.insert(messages).values({ direction: "inbound", contactNumber: tester.phone, content: "hi", createdAt: new Date("2026-11-30T20:00:00Z") });
  });

  async function run(error: Error) {
    const sb = new FakeSendblue();
    sb.failSend = true;
    sb.failError = error;
    await addEntry(db, {
      testerId: tester.id, dueAt: new Date(baseNow.getTime() - 60_000), tooLateAt: new Date(baseNow.getTime() + 7_200_000),
      purpose: "Morning kickoff", why: "test", createdBy: "planner", reason: "test", exactText: "Ready for your ten pages?",
      now: new Date(baseNow.getTime() - 7_200_000),
    });
    const deps: DispatcherDeps = { db, log, sendblue: sb as unknown as SendblueClient, allowedNumbers: ["*"], dayKeeper: noopDayKeeper, now: () => baseNow };
    const d = createDispatcher(deps);
    await d.tickTester(tester, baseNow);
    await d.tickTester(tester, new Date(baseNow.getTime() + 60_000));
    return sb;
  }

  it("is saved as failed, shows to ZOH as failed, and is not sent again", async () => {
    const sb = await run(new SendblueError("Sendblue send failed (HTTP 400, OPTED_OUT)", 400, "OPTED_OUT", "refused"));
    const [row] = await db.select().from(messages).where(eq(messages.direction, "outbound"));
    expect(row).toMatchObject({ status: "SEND_FAILED", content: "Ready for your ten pages?", error: "Sendblue send failed (HTTP 400, OPTED_OUT)" });
    const [entry] = await db.select().from(scheduleEntries).where(eq(scheduleEntries.testerId, tester.id));
    expect(entry!.status).toBe("failed");
    expect(sb.sends).toHaveLength(1);
    const turns = toTurns(await coachHistory(db, tester, baseNow, 50), new Map());
    expect(turns.at(-1)!.text).toBe(`${FAILED_LINE}\n"Ready for your ten pages?"`);
  });

  it("is saved as unknown after a timeout", async () => {
    await run(new SendblueError("Sendblue send failed (TimeoutError)", 0, undefined, "unknown"));
    const turns = toTurns(await coachHistory(db, tester, baseNow, 50), new Map());
    expect(turns.at(-1)!.text).toBe(`${UNKNOWN_LINE}\n"Ready for your ten pages?"`);
    for (const turn of turns) expect(turn.text).not.toMatch(/Sendblue|HTTP|Timeout/);
  });
});
