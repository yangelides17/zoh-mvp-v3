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
  it("toISOString().slice(0,10) only appears in allowlisted files", async () => {
    const { execSync } = await import("child_process");
    const result = execSync(
      `grep -rn "toISOString().slice(0, 10)" src/ --include="*.ts" || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    // Allowlist: the time helpers, plus files with known uses that are genuinely UTC
    // or whose bugs are tracked in other #465 items.
    const allowed = new Set([
      "src/time.ts",         // the helper itself
      "src/coach/state.ts",  // localDate definition
      // Server-side timestamps where UTC is correct:
      "src/index.ts",        // daily key for rule seed failure
      "src/routes/console.ts", // export filename
      "src/console/views/settings.ts", // display-only
      "src/console/alerts.ts", // alert dedup key
      "src/coach/tools.ts",  // schedule display (alongside localClock)
      // Known bugs tracked in #465 (other slices fix these):
      "src/memory/store.ts", // N6-related: logAsOf fallback, message date
      "src/memory/views.ts", // N6: noLiveCommitmentSince fallback
      "src/memory/milestone-tools.ts", // PR7: milestone date
      "src/memory/context.ts", // brief date display
      // Not production code:
      "src/synthetic/loader.ts",
      "src/migration/migrate.ts",
      "src/checkpoint/export-legacy-cli.ts",
      "src/checkpoint/export-cli.ts",
    ]);
    const lines = result.trim().split("\n").filter(Boolean);
    const violations = lines.filter((line) => {
      const file = line.replace(/^src\/\//, "src/").split(":")[0]!;
      return !allowed.has(file);
    });
    expect(violations).toEqual([]);
  });

  it("new Date(`${date}T...`) without Z only appears in the time helper", async () => {
    const { execSync } = await import("child_process");
    // Match: new Date(`${...}T followed by digits (a date+time without Z)
    // This catches server-local parsing like new Date(`${date}T00:00:00`)
    const result = execSync(
      String.raw`grep -rn 'new Date(\x60\$.*T[0-9]' src/ --include="*.ts" | grep -v 'Z\x60)' || true`,
      { encoding: "utf-8", cwd: process.cwd() },
    );
    const allowed = new Set([
      "src/time.ts",
      "src/planning/judge.ts", // F6 in PR5: judged in server time instead of person's
    ]);
    const lines = result.trim().split("\n").filter(Boolean);
    const violations = lines.filter((line) => {
      const file = line.replace(/^src\/\//, "src/").split(":")[0]!;
      return !allowed.has(file);
    });
    // This catches the portrait.ts bug (now fixed) and prevents new ones.
    expect(violations).toEqual([]);
  });
});
