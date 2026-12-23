import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { sameText } from "../console/auth.js";
import { clampLimit, runXrayQuery, type XrayDeps } from "../xray/xray.js";

const body = z.object({ sql: z.string().min(1), limit: z.number().optional() });

/** A Postgres error code (five characters), as opposed to a connection or code failure. */
function pgCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length === 5 ? code : undefined;
}

/** #489: POST /xray/query. The key check runs before anything else, so a stranger sees an ordinary 404. */
export const xrayRoutes: FastifyPluginAsync<XrayDeps> = async (app, opts) => {
  app.addHook("onRequest", async (request, reply) => {
    const header = request.headers.authorization;
    const given = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!sameText(given, opts.key)) return reply.callNotFound();
  });

  app.post("/xray/query", async (request, reply) => {
    const parsed = body.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "body must be { sql: string, limit?: number }" });
    const started = Date.now();
    let status = 200;
    let out: unknown;
    let rowCount = 0;
    let truncated = false;
    let code: string | undefined;
    try {
      const result = await runXrayQuery(opts.pool, parsed.data.sql, clampLimit(parsed.data.limit), opts.timeoutMs);
      ({ rowCount, truncated } = result);
      out = result;
    } catch (err) {
      code = pgCode(err);
      status = code ? 400 : 500;
      out = { error: code ? (err as Error).message : "internal error" };
    }
    // Never the SQL or the rows: either can hold tester data.
    request.log.info({ ms: Date.now() - started, rowCount, truncated, ...(code ? { code } : {}) }, "xray.query");
    // bigint columns can't go through JSON.stringify as they are.
    return reply
      .code(status)
      .type("application/json")
      .send(JSON.stringify(out, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
  });
};
