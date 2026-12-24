import type { PGlite } from "@electric-sql/pglite";
import { Writable } from "node:stream";
import type pg from "pg";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { clampLimit, ensureXrayRole, setupXray, xrayEnabled, xrayPoolUrl, type XrayPool } from "../src/xray/xray.js";
import { makeApp, makeDb, type TestApp } from "./helpers.js";

/**
 * PGlite is one in-process connection with no real roles, so these cover the read-only transaction, the
 * one-statement guard, the timeout, the key and the wiring. The zoh_xray role, its grant and the real pool are
 * checked on staging after merge.
 */
const KEY = "test-xray-key";
const auth = { authorization: `Bearer ${KEY}` };

let client: PGlite;
beforeAll(async () => {
  ({ client } = await makeDb());
});

/** PGlite takes only text and values, so unwrap the query-config form the real code sends to pg. */
function runOnPglite(text: string | { text: string; values: unknown[] }, values?: unknown[]) {
  return (typeof text === "string" ? client.query(text, values) : client.query(text.text, text.values)) as never;
}

function pglitePool(): XrayPool {
  return { connect: async () => ({ query: (text, values) => runOnPglite(text, values), release: () => {} }) };
}

const baseEnv = { DATABASE_URL: "postgres://u:p@db.internal:5432/app" };
const cfg = (env: Record<string, string | undefined>) => loadConfig({ ...baseEnv, ...env } as NodeJS.ProcessEnv);

let app: TestApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(opts: { timeoutMs?: number; logger?: Writable } = {}) {
  app = await makeApp({
    xray: { key: KEY, pool: pglitePool(), timeoutMs: opts.timeoutMs },
    ...(opts.logger ? { logger: { level: "info", stream: opts.logger } } : {}),
  });
  return app;
}
const query = (a: TestApp, payload: unknown, headers: Record<string, string | undefined> = auth) =>
  a.app.inject({ method: "POST", url: "/xray/query", headers, payload: payload as object });

describe("x-ray switch (rule 1)", () => {
  it("is on in staging and production when both secrets are set, and off when either is missing (#497)", () => {
    for (const appEnv of ["staging", "production"]) {
      expect(xrayEnabled(cfg({ APP_ENV: appEnv, XRAY_KEY: "k", XRAY_DB_PASSWORD: "p" }))).toBe(true);
      expect(xrayEnabled(cfg({ APP_ENV: appEnv, XRAY_KEY: "k" }))).toBe(false);
      expect(xrayEnabled(cfg({ APP_ENV: appEnv, XRAY_DB_PASSWORD: "p" }))).toBe(false);
      expect(xrayEnabled(cfg({ APP_ENV: appEnv }))).toBe(false);
    }
  });

  it("registers nothing without the key or the password, in either environment, and touches no database", async () => {
    const admin = { query: async () => { throw new Error("must not be used"); } } as unknown as pg.Pool;
    for (const appEnv of ["staging", "production"]) {
      for (const env of [{ XRAY_DB_PASSWORD: "p" }, { XRAY_KEY: "k" }, {}]) {
        expect((await setupXray(cfg({ APP_ENV: appEnv, ...env }), admin)).deps).toBeUndefined();
      }
      expect((await setupXray(cfg({ APP_ENV: appEnv, XRAY_KEY: "k" }), admin)).warning).toContain("XRAY_DB_PASSWORD");
    }
  });

  it("answers 404 like any unknown path when the endpoint isn't registered", async () => {
    app = await makeApp();
    const res = await query(app, { sql: "select 1" });
    expect(res.statusCode).toBe(404);
    const other = await app.app.inject({ method: "POST", url: "/nope" });
    expect(res.json().message).toBe(other.json().message.replace("/nope", "/xray/query"));
  });

  it("keeps host, port and database from DATABASE_URL and swaps user and password", () => {
    const url = new URL(xrayPoolUrl("postgres://u:p@db.internal:5432/app?sslmode=require", "p@ss/word"));
    expect([url.hostname, url.port, url.pathname, url.search]).toEqual(["db.internal", "5432", "/app", "?sslmode=require"]);
    expect(url.username).toBe("zoh_xray");
    expect(decodeURIComponent(url.password)).toBe("p@ss/word");
  });

  it("creates the role when missing, resets it when present, and grants only read-all", async () => {
    for (const exists of [false, true]) {
      const sent: string[] = [];
      await ensureXrayRole(
        {
          query: async (text) => {
            sent.push(text);
            if (text.startsWith("select format")) return { rows: [{ lit: "'pw'" }] };
            return { rows: text.includes("pg_roles") && exists ? [{ "?column?": 1 }] : [] };
          },
        },
        "pw",
      );
      expect(sent.slice(2)).toEqual([`${exists ? "ALTER" : "CREATE"} ROLE zoh_xray LOGIN PASSWORD 'pw'`, "GRANT pg_read_all_data TO zoh_xray"]);
    }
  });
});

describe("key (rule 2)", () => {
  it("gives a wrong, a missing, a malformed and a different-length key the same 404 as an unknown path", async () => {
    const a = await start();
    const unknown = await a.app.inject({ method: "POST", url: "/xray/other" });
    for (const headers of [{ authorization: "Bearer wrong-key-xx" }, {}, { authorization: "Bearer x" }, { authorization: KEY }]) {
      const res = await query(a, { sql: "select 1" }, headers);
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe("Not Found");
    }
    expect(unknown.statusCode).toBe(404);
  });

  it("hides the endpoint even from a broken body without the key", async () => {
    const a = await start();
    const res = await a.app.inject({ method: "POST", url: "/xray/query", headers: { "content-type": "application/json" }, payload: "{nope" });
    expect(res.statusCode).toBe(404);
  });
});

describe("queries (rules 3 and 4)", () => {
  it("returns rows, a row count, truncated and ms", async () => {
    const a = await start();
    const res = await query(a, { sql: "select 1 as one, 2::bigint as big" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rows).toEqual([{ one: 1, big: expect.anything() }]);
    expect(body).toMatchObject({ rowCount: 1, truncated: false });
    expect(typeof body.ms).toBe("number");
  });

  it("cuts at the limit (default 200, cap 1000) and says so", async () => {
    const a = await start();
    const sql = "select g from generate_series(1, 1500) g";
    expect((await query(a, { sql })).json()).toMatchObject({ rowCount: 200, truncated: true });
    expect((await query(a, { sql, limit: 5 })).json()).toMatchObject({ rowCount: 5, truncated: true });
    expect((await query(a, { sql, limit: 99999 })).json()).toMatchObject({ rowCount: 1000, truncated: true });
    expect((await query(a, { sql: "select g from generate_series(1, 5) g", limit: 5 })).json()).toMatchObject({ rowCount: 5, truncated: false });
    expect([clampLimit(undefined), clampLimit(0), clampLimit(5.9), clampLimit(5000)]).toEqual([200, 1, 5, 1000]);
  });

  it("keeps explain, show and with working", async () => {
    const a = await start();
    for (const sql of ["explain select 1", "show server_version", "with x as (select 1 as n) select n from x"]) {
      expect((await query(a, { sql })).statusCode, sql).toBe(200);
    }
  });

  // PGlite can't show node-postgres's simple-protocol behaviour, so check what we hand to pg: a named query
  // makes pg send Parse/Bind/Execute, where Postgres refuses a second statement (#493).
  it("sends the caller's SQL as a named query, a fresh name per request", async () => {
    const calls: unknown[] = [];
    app = await makeApp({
      xray: {
        key: KEY,
        pool: {
          connect: async () => ({
            query: (t, v) => {
              calls.push(t);
              return runOnPglite(t, v);
            },
            release: () => {},
          }),
        },
      },
    });
    await query(app, { sql: "select 1 as one" });
    await query(app, { sql: "select 1 as one" });
    const caller = calls.filter((c) => typeof c !== "string") as { text: string; values: unknown[]; name: string }[];
    expect(caller).toHaveLength(2);
    expect(caller[0]).toMatchObject({ text: "select 1 as one", values: [] });
    expect(caller[0]!.name).toMatch(/^xray_[0-9a-f]{32}$/);
    expect(caller[1]!.name).not.toBe(caller[0]!.name);
    expect(calls[0]).toBe("BEGIN READ ONLY");
    expect(calls.filter((c) => typeof c === "string").at(-1)).toBe("ROLLBACK");
  });

  it("refuses writes and leaves the table unchanged", async () => {
    const a = await start();
    await client.exec("drop table if exists xray_probe; create table xray_probe (n int); insert into xray_probe values (1)");
    try {
      for (const sql of [
        "insert into xray_probe values (2)",
        "update xray_probe set n = 9",
        "delete from xray_probe",
        "create table xray_new (n int)",
        "drop table xray_probe",
        "select 1; delete from xray_probe",
      ]) {
        const res = await query(a, { sql });
        expect(res.statusCode, sql).toBe(400);
        expect(typeof res.json().error).toBe("string");
      }
      expect((await client.query("select n from xray_probe")).rows).toEqual([{ n: 1 }]);
      expect((await client.query("select to_regclass('xray_new') as t")).rows).toEqual([{ t: null }]);
      const multi = await query(a, { sql: "select 1; select 2" });
      expect(multi.json().error).toMatch(/multiple commands/i);
    } finally {
      await client.exec("drop table if exists xray_probe");
    }
  });

  // PGlite never interrupts a running statement, so the cut-off itself is checked on staging; here we check
  // that every statement runs with the timeout set, 10 s unless a test lowers it.
  it("runs every statement with a 10 s statement_timeout", async () => {
    const a = await start();
    expect((await query(a, { sql: "select current_setting('statement_timeout') as t" })).json().rows).toEqual([{ t: "10s" }]);
    await a.close();
    const b = await start({ timeoutMs: 100 });
    expect((await query(b, { sql: "select current_setting('statement_timeout') as t" })).json().rows).toEqual([{ t: "100ms" }]);
  });

  it("rejects a bad body with 400 once the key is right", async () => {
    const a = await start();
    expect((await query(a, { limit: 3 })).statusCode).toBe(400);
    expect((await query(a, { sql: 5 })).statusCode).toBe(400);
  });

  it("destroys the connection after every request, even a failed one", async () => {
    const released: unknown[] = [];
    app = await makeApp({
      xray: { key: KEY, pool: { connect: async () => ({ query: (t, v) => runOnPglite(t, v), release: (d) => void released.push(d) }) } },
    });
    await query(app, { sql: "select 1" });
    await query(app, { sql: "select nope" });
    expect(released).toEqual([true, true]);
  });
});

describe("logging (rule 5)", () => {
  it("logs one xray.query line without the SQL or the rows", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, cb) => (lines.push(String(chunk)), cb()) });
    const a = await start({ logger: stream });
    await query(a, { sql: "select 'sentinel-row-value' as secret_col" });
    await query(a, { sql: "select * from sentinel_missing_table" });
    const xray = lines.filter((l) => l.includes("xray.query")).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(xray).toHaveLength(2);
    expect(xray[0]).toMatchObject({ rowCount: 1, truncated: false });
    expect(typeof xray[0]?.ms).toBe("number");
    expect(xray[1]).toMatchObject({ code: "42P01" });
    const all = lines.join("");
    for (const secret of ["sentinel-row-value", "secret_col", "sentinel_missing_table"]) expect(all).not.toContain(secret);
  });
});
