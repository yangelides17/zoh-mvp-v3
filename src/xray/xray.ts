import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Config } from "../config.js";

/**
 * #489: a read-only window onto the saved data (staging, and production when its two secrets are set, #497), for us (never for ZOH). Read-only is enforced by the
 * database: a login role that may only read, a READ ONLY transaction, a 10 s timeout, and one statement per
 * request (a named, so prepared, query makes Postgres itself refuse "select 1; delete ...").
 */

export const XRAY_ROLE = "zoh_xray";
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;
export const TIMEOUT_MS = 10_000;

/** The query-config form of pg's `query`; a `name` makes pg send Parse/Bind/Execute (extended protocol). */
export interface XrayQueryConfig {
  text: string;
  values: unknown[];
  name: string;
}

/** The slice of a pool client the query needs; pg.PoolClient fits, and tests wrap PGlite in it. */
export interface XrayClient {
  query(text: string | XrayQueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  /** `true` destroys the connection instead of returning it to the pool. */
  release(destroy?: boolean): void;
}
export interface XrayPool {
  connect(): Promise<XrayClient>;
}

export interface XrayDeps {
  key: string;
  pool: XrayPool;
  /** Overridden only by tests, so the timeout check doesn't take 10 s. */
  timeoutMs?: number;
}

export interface XrayResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  ms: number;
}

/** On in any environment where both secrets are set (#497); otherwise the path doesn't exist. */
export function xrayEnabled(config: Pick<Config, "xray">): boolean {
  return !!config.xray.key && !!config.xray.dbPassword;
}

/** Same host, port and database as `DATABASE_URL`, logging in as the x-ray role. */
export function xrayPoolUrl(databaseUrl: string, password: string): string {
  const url = new URL(databaseUrl);
  url.username = XRAY_ROLE;
  url.password = password;
  return url.toString();
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** Creates the role (or resets its password) and gives it read access to everything, nothing else. */
export async function ensureXrayRole(admin: { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }, password: string): Promise<void> {
  // CREATE/ALTER ROLE take no bind parameters; the server quotes the password for us.
  const quoted = String((await admin.query("select format('%L', $1::text) as lit", [password])).rows[0]?.lit);
  const exists = (await admin.query("select 1 from pg_roles where rolname = $1", [XRAY_ROLE])).rows.length > 0;
  await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE ${XRAY_ROLE} LOGIN PASSWORD ${quoted}`);
  await admin.query(`GRANT pg_read_all_data TO ${XRAY_ROLE}`);
}

export interface XraySetup {
  deps?: XrayDeps;
  /** Logged once by the caller when the endpoint is wanted but couldn't be turned on. */
  warning?: string;
  close(): Promise<void>;
}

/** Startup: decides whether the endpoint exists, prepares the role and the endpoint's own small pool. */
export async function setupXray(config: Config, admin: pg.Pool): Promise<XraySetup> {
  const off: XraySetup = { close: async () => {} };
  const password = config.xray.dbPassword;
  if (config.xray.key && !password) return { ...off, warning: "XRAY_KEY is set but XRAY_DB_PASSWORD is missing; the x-ray endpoint stays off" };
  if (!xrayEnabled(config) || !password) return off;
  try {
    await ensureXrayRole(admin, password);
  } catch (err) {
    return { ...off, warning: `Could not set up the ${XRAY_ROLE} role; the x-ray endpoint stays off (${(err as { message?: string }).message ?? "unknown error"})` };
  }
  const pool = new pg.Pool({ connectionString: xrayPoolUrl(config.databaseUrl, password), max: 2, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
  // An idle connection dropping must not crash the app.
  pool.on("error", () => {});
  return { deps: { key: config.xray.key as string, pool: pool as unknown as XrayPool }, close: () => pool.end() };
}

/**
 * Runs exactly one statement, read-only, and returns up to `limit` rows. The statement is sent as a named
 * query: node-postgres uses the simple protocol (several statements allowed) for an empty `values` array, and
 * only a name, rows limit or non-empty values make it send Parse/Bind/Execute, where Postgres rejects a second
 * statement. A fresh name per request avoids a clash; the connection (and its prepared statement) is destroyed below. The connection is destroyed
 * afterwards, so nothing the statement did can outlive the request.
 */
export async function runXrayQuery(pool: XrayPool, sql: string, limit: number, timeoutMs = TIMEOUT_MS): Promise<XrayResult> {
  const started = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
    const { rows } = await client.query({ text: sql, values: [], name: `xray_${randomUUID().replaceAll("-", "")}` } satisfies XrayQueryConfig);
    const kept = rows.slice(0, limit);
    return { rows: kept, rowCount: kept.length, truncated: rows.length > limit, ms: Date.now() - started };
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is destroyed below either way.
    }
    client.release(true);
  }
}
