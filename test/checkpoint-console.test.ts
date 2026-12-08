/**
 * #345: Console checkpoint route tests.
 * End to end through the Fastify app: save, delete, allow, export.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeApp, ME, DEV, type TestApp } from "./helpers.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import { ReplyLines } from "../src/pipeline/conversation.js";
import * as schema from "../src/db/schema.js";

const SECRET = "console-test-secret";
let app: TestApp;
let lines: ReplyLines;

beforeEach(async () => {
  lines = new ReplyLines();
  app = await makeApp({
    appEnv: "staging",
    devCommands: true,
    lines,
    console: { password: "pw", sessionSecret: SECRET, names: ["Yanni", "Stamati"] },
  });
});
afterEach(async () => { await app.close(); });

const cookie = () => `${SESSION_COOKIE}=${encodeURIComponent(encodeSession(newSession(new Date(), "Yanni"), SECRET))}`;

function post(url: string, body: Record<string, string>) {
  return app.app.inject({
    method: "POST", url,
    headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(body).toString(),
  });
}

async function seedDevTester(): Promise<string> {
  const [t] = await app.db.insert(schema.testers).values({
    phone: DEV, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    consentAt: new Date(), contextStartedAt: new Date(), isTestUser: true, name: "Stamati",
    goalSlug: "exercise",
  }).returning();
  return t!.id;
}

async function seedProdTester(): Promise<string> {
  const [t] = await app.db.insert(schema.testers).values({
    phone: ME, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
    consentAt: new Date(), contextStartedAt: new Date(), name: "George",
    goalSlug: "exercise",
  }).returning();
  return t!.id;
}

describe("checkpoint console routes", () => {
  it("save creates a checkpoint on staging", async () => {
    const id = await seedDevTester();
    const res = await post(`/console/testers/${id}/checkpoint/save`, { name: "my-test", note: "A test" });
    expect(res.statusCode).toBe(302);

    const [ckpt] = await app.db.select().from(schema.checkpoints).where(eq(schema.checkpoints.name, "my-test"));
    expect(ckpt).toBeDefined();
    expect(ckpt!.note).toBe("A test");
  });

  it("delete removes a checkpoint", async () => {
    const id = await seedDevTester();
    await post(`/console/testers/${id}/checkpoint/save`, { name: "del-me" });
    const res = await post(`/console/testers/${id}/checkpoint/delete`, { name: "del-me" });
    expect(res.statusCode).toBe(302);

    const rows = await app.db.select().from(schema.checkpoints).where(eq(schema.checkpoints.name, "del-me"));
    expect(rows).toHaveLength(0);
  });

  it("allow sets checkpoint_ok with a console log entry", async () => {
    const id = await seedProdTester();
    const res = await post(`/console/testers/${id}/checkpoint/allow`, { enable: "1", note: "agreed Dec 2026" });
    expect(res.statusCode).toBe(302);

    const [tester] = await app.db.select().from(schema.testers).where(eq(schema.testers.id, id));
    expect(tester!.checkpointOk).toBe("agreed Dec 2026");

    const alerts = await app.db.select().from(schema.consoleMessages).where(eq(schema.consoleMessages.testerId, id));
    const allow = alerts.find((a) => a.topic === "checkpoint_allow");
    expect(allow).toBeDefined();
    expect(allow!.body).toContain("Yanni");
  });

  it("export refuses without checkpoint_ok", async () => {
    const id = await seedProdTester();
    const res = await post(`/console/testers/${id}/checkpoint/export`, {});
    expect(res.statusCode).toBe(403);
  });

  it("export succeeds with checkpoint_ok and records who/when", async () => {
    const id = await seedProdTester();
    await app.db.update(schema.testers).set({ checkpointOk: "agreed" }).where(eq(schema.testers.id, id));

    await app.db.insert(schema.messages).values({
      direction: "inbound", contactNumber: ME, content: "hi",
      sentAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    });

    const res = await post(`/console/testers/${id}/checkpoint/export`, {});
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.payload);
    expect(data.ok).toBe(true);
    expect(data.url).toContain("presigned");

    const alerts = await app.db.select().from(schema.consoleMessages).where(eq(schema.consoleMessages.testerId, id));
    const exportAlert = alerts.find((a) => a.topic === "checkpoint_export");
    expect(exportAlert).toBeDefined();
    expect(exportAlert!.body).toContain("Yanni");
  });

  it("console load waits for an in-flight reply to finish", async () => {
    const id = await seedDevTester();
    // Save a checkpoint so we have something to load
    await post(`/console/testers/${id}/checkpoint/save`, { name: "drain-test" });

    // Simulate a reply being written
    const line = lines.line(DEV);
    line.running = true;

    // Start the load — it blocks waiting for the reply to finish
    const events: string[] = [];
    const loadPromise = post(`/console/testers/${id}/checkpoint/load`, { name: "drain-test" }).then((res) => {
      events.push("load-done");
      return res;
    });

    // Let it poll a few times then finish the reply
    await new Promise((r) => setTimeout(r, 300));
    events.push("reply-done");
    line.running = false;

    const res = await loadPromise;
    expect(res.statusCode).toBe(302);
    // The load waited for the reply: "reply-done" comes before "load-done"
    expect(events).toEqual(["reply-done", "load-done"]);
  });

  it("import reports how many media files failed to copy", async () => {
    const id = await seedDevTester();

    // Build a fake bundle with media entries that will fail
    const bundle = {
      version: 1, migrationIdx: 45,
      takenAt: new Date().toISOString(),
      sourcePhone: "+19085550199",
      tables: {
        testers: [{ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", phone: "+19085550199", name: "Test", phase: "active",
          timeZone: "America/New_York", timeZoneStatus: "confirmed", consentAt: new Date().toISOString(),
          contextStartedAt: new Date().toISOString(), clockOffsetMs: 0, createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString() }],
      },
      media: {
        "photos/a.jpg": { contentType: "image/jpeg", url: "http://127.0.0.1:1/will-fail-a.jpg" },
        "photos/b.jpg": { contentType: "image/jpeg", url: "http://127.0.0.1:1/will-fail-b.jpg" },
      },
    };

    // Serve the bundle from a temporary route on the test app
    app.app.get("/test-bundle", async () => bundle);
    const bundleUrl = `http://localhost:${(app.app.server.address() as { port: number })?.port ?? 0}/test-bundle`;
    // If not listening, inject and get the URL a different way
    // Use app.inject to get the bundle URL
    await app.app.listen({ port: 0 });
    const addr = app.app.server.address() as { port: number };
    const realBundleUrl = `http://127.0.0.1:${addr.port}/test-bundle`;

    const res = await app.app.inject({
      method: "POST", url: `/console/testers/${id}/checkpoint/import`,
      headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ name: "fail-test", url: realBundleUrl }).toString(),
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("media_failed=2");
    expect(decodeURIComponent(res.headers.location as string)).toContain("photos/a.jpg");
  });

  it("save is blocked on production", async () => {
    const prodApp = await makeApp({
      appEnv: "production",
      console: { password: "pw", sessionSecret: SECRET, names: ["Yanni"] },
    });
    const [t] = await prodApp.db.insert(schema.testers).values({
      phone: DEV, phase: "active", timeZone: "America/New_York", timeZoneStatus: "confirmed",
      consentAt: new Date(), contextStartedAt: new Date(), isTestUser: true,
    }).returning();

    const res = await prodApp.app.inject({
      method: "POST", url: `/console/testers/${t!.id}/checkpoint/save`,
      headers: { cookie: cookie(), "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ name: "test" }).toString(),
    });
    expect(res.statusCode).toBe(403);
    await prodApp.close();
  });
});

describe("checkpoint sections on the Schedule tab (#379)", () => {
  it("sit folded under Behind the schedule: Checkpoints, Checkpoint copies and Export to staging", async () => {
    const id = await seedDevTester();
    await app.db.update(schema.testers).set({ checkpointOk: "agreed" }).where(eq(schema.testers.id, id));

    const res = await app.app.inject({ method: "GET", url: `/console/testers/${id}?tab=schedule`, headers: { cookie: cookie() } });

    expect(res.statusCode).toBe(200);
    const behind = res.body.split("Behind the schedule")[1] ?? "";
    for (const title of ["<strong>Checkpoints</strong>", "<strong>Checkpoint copies</strong>", "<strong>Export to staging</strong>"]) {
      expect(behind).toContain(title);
    }
    expect(behind).not.toMatch(/<details[^>]* open/);
  });
});
