/**
 * #345: Console checkpoint route tests.
 * End to end through the Fastify app: save, delete, allow, export.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeApp, ME, DEV, type TestApp } from "./helpers.js";
import { encodeSession, newSession, SESSION_COOKIE } from "../src/console/auth.js";
import * as schema from "../src/db/schema.js";

const SECRET = "console-test-secret";
let app: TestApp;

beforeEach(async () => {
  app = await makeApp({
    appEnv: "staging",
    devCommands: true,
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
