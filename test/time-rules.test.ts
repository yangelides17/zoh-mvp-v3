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

    const ctx: ToolContext = { db, tester, now, runId: "test-run" };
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
  /** Parse "file:line" from a grep output line (handles src// doubling). */
  const loc = (line: string) => {
    const m = line.replace(/^src\/\//, "src/").match(/^([^:]+):(\d+):/);
    return m ? `${m[1]}:${m[2]}` : line;
  };

  it("toISOString().slice(0,10) only appears at allowlisted lines", async () => {
    const { execSync } = await import("child_process");
    const result = execSync(
      `grep -rn "toISOString().slice(0, 10)" src/ --include="*.ts" || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    // Every allowed line, with the reason. A new use must be added here or use localDate.
    const allowed = new Set([
      "src/time.ts:42",                       // addDays helper (pure date arithmetic on UTC noon)
      "src/coach/state.ts:406",               // localDate definition itself
      // Server-side keys where UTC is correct:
      "src/index.ts:42",                      // rule_seed_failed daily key
      "src/routes/console.ts:1139",           // export filename
      "src/console/views/settings.ts:8",      // display-only day()
      "src/console/alerts.ts:123",            // alert dedup key
      "src/coach/tools.ts:796",               // schedule display (alongside localClock)
      // Known bugs tracked in #465 (other slices fix these):
      "src/memory/store.ts:742",              // logAsOf fallback (PR5)
      "src/memory/store.ts:1172",             // message date for writer (PR5)
      "src/memory/views.ts:565",              // noLiveCommitmentSince (PR5 or PR8)
      "src/memory/views.ts:617",              // dateMinusDays internal helper (UTC arithmetic)
      "src/memory/views.ts:627",              // daysFromNow internal helper
      "src/memory/milestone-tools.ts:412",    // milestone date (PR7)
      "src/memory/context.ts:236",            // brief date display
      // Not tester-facing code:
      "src/synthetic/loader.ts:296",
      "src/synthetic/loader.ts:333",
      "src/synthetic/loader.ts:383",
      "src/migration/migrate.ts:334",
      "src/migration/migrate.ts:524",
      "src/migration/migrate.ts:702",
      "src/checkpoint/export-legacy-cli.ts:339",
      "src/checkpoint/export-cli.ts:63",
    ]);
    const lines = result.trim().split("\n").filter(Boolean);
    const violations = lines.filter((line) => !allowed.has(loc(line)));
    expect(violations).toEqual([]);
  });

  it("new Date(`${date}T...`) without Z only appears at allowlisted lines", async () => {
    const { execSync } = await import("child_process");
    const result = execSync(
      String.raw`grep -rn 'new Date(\x60\$.*T[0-9]' src/ --include="*.ts" | grep -v 'Z\x60)' || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    const allowed = new Set([
      "src/time.ts:40",                       // addDays (noon-safe UTC arithmetic)
      "src/planning/judge.ts:86",             // F6 in PR5
      "src/planning/judge.ts:87",             // F6 in PR5
    ]);
    const lines = result.trim().split("\n").filter(Boolean);
    const violations = lines.filter((line) => !allowed.has(loc(line)));
    expect(violations).toEqual([]);
  });
});
