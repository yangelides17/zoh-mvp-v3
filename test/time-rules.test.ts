/**
 * G5 · One time helper.
 * Raw date patterns are banned outside it, with a short allowlist for real UTC uses.
 * The whole suite runs under two server time zones. Time tests use a person in a
 * different zone from the server, and a weekly step.
 *
 * Part of #465.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { makeDb, seedCommitment } from "./helpers.js";
import type { Db } from "../src/db/client.js";
import {
  memoryEntryAccountability, messages, plans, testers, type Tester,
} from "../src/db/schema.js";
import { executeDesignerTool, type ToolContext } from "../src/planning/tools.js";

let db: Db;
let tester: Tester;

async function insertTester(tz = "Pacific/Auckland"): Promise<Tester> {
  const [t] = await db.insert(testers).values({
    phone: "+19085550100",
    name: "Alex",
    timeZone: tz,
    timeZoneStatus: "confirmed",
    phase: "active",
    goalSlug: "reading",
    consentAt: new Date("2026-11-01T12:00:00Z"),
    contextStartedAt: new Date("2026-11-01T12:00:00Z"),
  }).returning();
  await db.insert(plans).values({
    testerId: t!.id, goalSlug: "reading", status: "locked", version: 1,
    step: "Read 10 pages", stepTime: "14:00", days: ["mon", "tue", "wed", "thu", "fri"],
    proof: "photo", reason: "agreed",
  });
  await db.insert(messages).values({
    direction: "inbound", contactNumber: "+19085550100",
    content: "hi", createdAt: new Date("2026-11-30T20:00:00Z"),
  });
  return t!;
}

beforeEach(async () => {
  ({ db } = await makeDb());
  // Pacific/Auckland is UTC+13 in December. At 23:00 UTC Dec 1, it's Dec 2 12:00 NZDT.
  tester = await insertTester("Pacific/Auckland");
});

// ── N6: dates must use the person's time zone, not UTC ──────────────────

describe("N6 · dates use the person's time zone", () => {
  it("flag_route_at_risk stores the person's local date, not UTC", async () => {
    // 23:00 UTC Dec 1 → Dec 2 12:00 NZDT (UTC+13)
    const now = new Date("2026-12-01T23:00:00Z");
    const committed = await seedCommitment(db, tester, new Date("2026-11-20T12:00:00Z"));

    const { FakeClaudeModel } = await import("./helpers.js");
    const ctx: ToolContext = { db, tester, now, runId: "test-run", checker: new FakeClaudeModel("SAFE"), quietClock: { timeZone: tester.timeZone, quietHoursStart: tester.quietHoursStart, quietHoursEnd: tester.quietHoursEnd } };
    await executeDesignerTool(ctx, "flag_route_at_risk", {
      commitment_id: `e:${committed.commitment.id.slice(0, 8)}`,
      reason: "off track",
    });

    const [row] = await db.select().from(memoryEntryAccountability)
      .where(eq(memoryEntryAccountability.entryId, committed.commitment.id));
    // The person's local date is Dec 2 (NZDT), not Dec 1 (UTC).
    expect(row!.riskSince).toBe("2026-12-02");
  });
});

// ── G5: raw .toISOString().slice(0,10) and new Date("...T...") are banned ──

describe("G5 · raw date patterns banned outside the time helper", () => {
  /**
   * Lines with `// utc-ok: <reason>` are allowed. Everything else must use localDate.
   * The time helpers themselves (src/time.ts, src/coach/state.ts) are excluded from the search.
   */

  it("toISOString().slice(0,10) has a utc-ok comment or lives in the time helper", async () => {
    const { execSync } = await import("child_process");
    const { readFileSync } = await import("fs");
    const result = execSync(
      `grep -rn "toISOString().slice(0, 10)" src/ --include="*.ts" || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    const lines = result.trim().split("\n").filter(Boolean);
    const violations: string[] = [];
    for (const line of lines) {
      const norm = line.replace(/^src\/\//, "src/");
      if (norm.startsWith("src/time.ts:")) continue;
      if (norm.startsWith("src/coach/state.ts:")) continue;
      if (norm.includes("utc-ok")) continue;
      // Check the line above for a utc-ok comment
      const m = norm.match(/^([^:]+):(\d+):/);
      if (m) {
        const lineNo = parseInt(m[2]!, 10);
        if (lineNo > 1) {
          const file = readFileSync(m[1]!, "utf-8").split("\n");
          if (file[lineNo - 2]?.includes("utc-ok") || file[lineNo - 3]?.includes("utc-ok")) continue;
        }
      }
      violations.push(m ? `${m[1]}:${m[2]}` : norm);
    }
    expect(violations).toEqual([]);
  });

  it("new Date(`${date}T...`) without Z has a utc-ok comment or lives in the time helper", async () => {
    const { execSync } = await import("child_process");
    const { readFileSync } = await import("fs");
    // Find lines that match the pattern, then check the line itself or the one above for utc-ok
    const matchResult = execSync(
      String.raw`grep -rn 'new Date(\x60\${.*}T[0-9]' src/ --include="*.ts" || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    const matches = matchResult.trim().split("\n").filter(Boolean);
    const violations: string[] = [];
    for (const match of matches) {
      const norm = match.replace(/^src\/\//, "src/");
      // Skip: ends with Z`) — that's UTC-explicit and correct
      if (/Z`\)/.test(norm)) continue;
      if (norm.startsWith("src/time.ts:")) continue;
      if (norm.includes("utc-ok")) continue;
      // Check the line above
      const m = norm.match(/^([^:]+):(\d+):/);
      if (m) {
        const lineNo = parseInt(m[2]!, 10);
        if (lineNo > 1) {
          const file = readFileSync(m[1]!, "utf-8").split("\n");
          if (file[lineNo - 2]?.includes("utc-ok") || file[lineNo - 3]?.includes("utc-ok")) continue;
        }
      }
      violations.push(m ? `${m[1]}:${m[2]}` : norm);
    }
    expect(violations).toEqual([]);
  });
});
