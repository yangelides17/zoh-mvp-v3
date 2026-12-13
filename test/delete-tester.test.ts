/**
 * #432: a founder deletes a tester from the console, and the number can be blocked.
 * End to end through the app: texts come in by the webhook, the delete goes through the console route.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { TESTER_ID_TABLES } from "../src/checkpoint/registry.js";
import type { Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { ensureRequiredPages } from "../src/memory/store.js";
import type { Logger } from "../src/pipeline/inbound.js";
import type { WakeUpFn } from "../src/schedule/dispatcher.js";
import { deleteTester } from "../src/testers/delete.js";
import { appDeps, dispatcherFor } from "../src/wiring.js";
import { evalConfig } from "../eval/harness.js";
import { FakeMedia, FakeReplier, FakeSendblue, LINE, ME, WESTERN, inboundEvent, makeApp, makeDb, noopDayKeeper, postWebhook, type TestApp } from "./helpers.js";

const SECRET = "console-test-secret";
const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), SECRET))}`;

/** Every row left for a tester id, in every tester-owned table, plus texts under the number. */
async function rowsLeft(db: Db, testerId: string, phone: string): Promise<Record<string, number>> {
  const left: Record<string, number> = {};
  const count = async (name: string, query: ReturnType<typeof sql>) => {
    const result = (await db.execute(query)) as unknown as { rows: { n: number }[] };
    const n = Number(result.rows[0]!.n);
    if (n) left[name] = n;
  };
  for (const { tableName, testerIdColumn } of TESTER_ID_TABLES.values()) {
    await count(tableName, sql`select count(*)::int as n from ${sql.identifier(tableName)} where ${sql.identifier(testerIdColumn)} = ${testerId}`);
  }
  await count("messages", sql`select count(*)::int as n from messages where contact_number = ${phone}`);
  return left;
}

describe("delete a tester from the console (#432)", () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeApp({ console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] } });
  });
  afterEach(async () => {
    await t.close();
  });

  const post = (url: string, body: Record<string, string> = {}, signedIn = true) =>
    t.app.inject({
      method: "POST", url,
      headers: { ...(signedIn ? { cookie: cookie() } : {}), "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(body).toString(),
    });
  const get = (url: string) => t.app.inject({ method: "GET", url, headers: { cookie: cookie() } });

  /** A number texts in (once with a photo) and is answered: the tester the app itself makes. */
  async function textIn(phone = ME): Promise<schema.Tester> {
    await postWebhook(t, inboundEvent({ number: phone, from_number: phone, content: "Hi there" }));
    await t.queue.idle();
    await postWebhook(t, inboundEvent({ number: phone, from_number: phone, content: "look", media_url: "https://cdn.example/photo.jpg" }));
    await t.queue.idle();
    const [tester] = await t.db.select().from(schema.testers).where(eq(schema.testers.phone, phone));
    return tester!;
  }
  const testersFor = (phone: string) => t.db.select().from(schema.testers).where(eq(schema.testers.phone, phone));
  const blocked = () => t.db.select().from(schema.blockedNumbers);
  const keysOf = (phone: string) => [...t.media.objects.keys()].filter((k) => k.includes(phone.replace(/\D/g, "")));

  /** What a tester gathers beyond texts: a memory page, a scheduled text, a founder's attachment. */
  async function addHistory(tester: schema.Tester): Promise<void> {
    await ensureRequiredPages(t.db, tester, new Date());
    await t.db.insert(schema.scheduleEntries).values({
      testerId: tester.id, dueAt: new Date(Date.now() + 60 * 60_000), tooLateAt: new Date(Date.now() + 3 * 60 * 60_000),
      purpose: "Check-in", why: "test", createdBy: "planner", exactText: "How did it go?",
    });
    await t.media.put(`console/${tester.id}/note.pdf`, new Uint8Array([1]), "application/pdf");
    await t.db.insert(schema.consoleMessages).values({ testerId: tester.id, kind: "founder", author: "Yanni", body: "see attached", mediaKey: `console/${tester.id}/note.pdf` });
  }

  it("removes everything stored for the number, and blocks it", async () => {
    const tester = await textIn();
    await addHistory(tester);
    expect(keysOf(ME).length).toBeGreaterThan(0);
    // From the card's menu on the home page to the confirm step, which says what will go.
    expect((await get("/console")).body).toContain(`href="/console/testers/${tester.id}/delete"`);
    const confirm = (await get(`/console/testers/${tester.id}/delete`)).body;
    expect(confirm).toContain("2 texts from them and 2 from ZOH");
    expect(confirm).toContain("This cannot be undone");
    expect(confirm).toContain("1 scheduled text");

    const res = await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4), block: "1" });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe("/console");

    expect(await rowsLeft(t.db, tester.id, ME)).toEqual({});
    expect([...t.media.objects.keys()]).toEqual([]);
    expect((await get("/console")).body).not.toContain(tester.id);
    expect((await get("/console/metrics?test=1")).body).not.toContain(tester.id);
    expect(await blocked()).toMatchObject([{ phone: ME, blockedBy: "Yanni" }]);
  });

  it("the wrong last 4 digits delete and block nothing", async () => {
    const tester = await textIn();
    const res = await post(`/console/testers/${tester.id}/delete`, { last4: "0000", block: "1" });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain("Not deleted");
    expect(await testersFor(ME)).toHaveLength(1);
    expect((await rowsLeft(t.db, tester.id, ME)).messages).toBe(4);
    expect(await blocked()).toEqual([]);
  });

  it("leaves another tester's texts, memory and files alone", async () => {
    const tester = await textIn();
    const other = await textIn(WESTERN);
    await addHistory(other);
    const before = await rowsLeft(t.db, other.id, WESTERN);
    const filesBefore = keysOf(WESTERN).length + 1; // their texts' photo, and the founder's attachment

    await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4), block: "1" });

    expect(await rowsLeft(t.db, other.id, WESTERN)).toEqual(before);
    expect(before.memory_pages).toBeGreaterThan(0);
    expect(t.media.objects.size).toBe(filesBefore);
  });

  it("a blocked number that texts again: nothing stored, no tester, no reply", async () => {
    const tester = await textIn();
    await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4), block: "1" });
    const sentBefore = t.sendblue.sends.length;

    const res = await postWebhook(t, inboundEvent({ content: "hello again" }));
    await t.queue.idle();

    expect(res.statusCode).toBe(200);
    expect(await t.db.select().from(schema.messages)).toEqual([]);
    expect(await testersFor(ME)).toEqual([]);
    expect(t.sendblue.sends).toHaveLength(sentBefore);
  });

  it("unblocked, the number's next text starts a brand-new tester and is answered", async () => {
    const tester = await textIn();
    await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4), block: "1" });
    const [row] = await blocked();
    expect((await get("/console/settings")).body).toContain("blocked by Yanni");

    expect((await post(`/console/settings/blocked/${row!.id}/unblock`)).statusCode).toBe(303);
    expect(await blocked()).toEqual([]);
    const sentBefore = t.sendblue.sends.length;
    await postWebhook(t, inboundEvent({ content: "hello again" }));
    await t.queue.idle();

    const [again] = await testersFor(ME);
    expect(again!.id).not.toBe(tester.id);
    expect(t.sendblue.sends).toHaveLength(sentBefore + 1);
  });

  it("with the box unticked the number isn't blocked, and its next text starts a new tester", async () => {
    const tester = await textIn();
    await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4) });
    expect(await rowsLeft(t.db, tester.id, ME)).toEqual({});
    expect(await blocked()).toEqual([]);

    const sentBefore = t.sendblue.sends.length;
    await postWebhook(t, inboundEvent({ content: "hello again" }));
    await t.queue.idle();
    const [again] = await testersFor(ME);
    expect(again!.id).not.toBe(tester.id);
    expect(t.sendblue.sends).toHaveLength(sentBefore + 1);
  });

  it("the corner menu links to Metrics and Settings; delete and unblock need a founder's session", async () => {
    const tester = await textIn();
    const home = (await get("/console")).body;
    expect(home).toContain('<details class="menu">');
    expect(home).toContain('href="/console/metrics"');
    expect(home).toContain('href="/console/settings"');
    expect((await get("/console/settings")).body).toContain("No blocked numbers.");

    expect((await post(`/console/testers/${tester.id}/delete`, { last4: ME.slice(-4), block: "1" }, false)).statusCode).toBe(401);
    expect((await post(`/console/settings/blocked/${tester.id}/unblock`, {}, false)).statusCode).toBe(401);
    expect(await testersFor(ME)).toHaveLength(1);
  });
});

describe("a deleted number gets no text that was already scheduled (#432)", () => {
  const baseNow = new Date("2026-12-01T19:00:00Z"); // 2 pm Eastern
  const noop = () => {};
  const log = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
  let db: Db;
  let sendblue: FakeSendblue;
  let tester: schema.Tester;

  /** The app's own wiring (as production builds it), on the fakes. */
  function dispatcher(wakeUp?: WakeUpFn) {
    const deps = appDeps(evalConfig({ ANTHROPIC_API_KEY: "k" }, ME), db, { sendblue, replier: new FakeReplier(), media: new FakeMedia(), allowedNumbers: ["*"], now: () => baseNow });
    return dispatcherFor(deps, log, { lineNumber: LINE, ...(wakeUp ? { wakeUp } : {}) }, noopDayKeeper);
  }

  beforeEach(async () => {
    ({ db } = await makeDb());
    sendblue = new FakeSendblue();
    [tester] = await db.insert(schema.testers).values({
      phone: ME, name: "Alex", phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed", goalSlug: "exercise",
      consentAt: new Date("2026-11-01T12:00:00Z"), contextStartedAt: new Date("2026-11-01T12:00:00Z"),
    }).returning() as [schema.Tester];
    await db.insert(schema.messages).values({ direction: "inbound", contactNumber: ME, content: "hi", createdAt: new Date(baseNow.getTime() - 3 * 60 * 60_000) });
  });

  const due = (exactText?: string) =>
    db.insert(schema.scheduleEntries).values({
      testerId: tester.id, dueAt: new Date(baseNow.getTime() - 60_000), tooLateAt: new Date(baseNow.getTime() + 2 * 60 * 60_000),
      purpose: "Check-in", why: "test", createdBy: "planner", ...(exactText ? { exactText } : {}),
    });
  const remove = () => deleteTester(db, undefined, tester, { block: false, by: "Yanni", at: baseNow });

  it("a text scheduled before the delete: the next tick sends 0 texts", async () => {
    await due("How did it go?");
    await remove();
    await dispatcher().tick(baseNow);
    expect(sendblue.sends).toHaveLength(0);
  });

  it("the same text goes out when nobody deletes them (so the test above means something)", async () => {
    await due("How did it go?");
    await dispatcher().tick(baseNow);
    expect(sendblue.sends).toHaveLength(1);
  });

  it("deleted while the text is being written: 0 texts sent, nothing stored again", async () => {
    await due();
    let reached!: () => void;
    const writing = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const go = new Promise<void>((r) => (release = r));
    const wakeUp: WakeUpFn = async () => {
      reached();
      await go;
      return { text: "Morning! Ready for today?", reasoning: "test" };
    };
    const tick = dispatcher(wakeUp).tick(baseNow);
    await writing;
    await remove();
    release();
    await tick;

    expect(sendblue.sends).toHaveLength(0);
    expect(await db.select().from(schema.messages)).toEqual([]);
    expect(await db.select().from(schema.testers)).toEqual([]);
  });
});
