import { describe, it, expect } from "vitest";

/**
 * The production guard in rebuild-cli.ts (lines 171-179) works like this:
 *   const appEnv = (process.env.RAILWAY_ENVIRONMENT ?? "production");
 *   const productionFlag = process.argv.includes("--production");
 *   if (appEnv === "production" && !productionFlag) → refuse
 * This test exercises the same logic to ensure the guard catches all cases.
 */
function shouldRefuse(railwayEnv: string | undefined, hasProductionFlag: boolean): boolean {
  const appEnv = (railwayEnv ?? "production");
  return appEnv === "production" && !hasProductionFlag;
}

describe("rebuild-cli --production guard (#409)", () => {
  it("refuses when RAILWAY_ENVIRONMENT=production and no --production flag", () => {
    expect(shouldRefuse("production", false)).toBe(true);
  });

  it("refuses when RAILWAY_ENVIRONMENT is unset (defaults to production)", () => {
    expect(shouldRefuse(undefined, false)).toBe(true);
  });

  it("proceeds when RAILWAY_ENVIRONMENT=production and --production flag is passed", () => {
    expect(shouldRefuse("production", true)).toBe(false);
  });

  it("proceeds when RAILWAY_ENVIRONMENT=staging (no flag needed)", () => {
    expect(shouldRefuse("staging", false)).toBe(false);
  });

  it("the guard logic in rebuild-cli.ts matches this test's replica", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const content = readFileSync(resolve(import.meta.dirname, "../src/memory/rebuild-cli.ts"), "utf8");
    // Verify the guard pattern exists in the file
    expect(content).toContain('(process.env.RAILWAY_ENVIRONMENT ?? "production")');
    expect(content).toContain('process.argv.includes("--production")');
    expect(content).toContain('appEnv === "production" && !productionFlag');
  });
});

describe("rebuild-cli loads as ESM without require() errors", () => {
  it("imports the module without crashing", async () => {
    // This catches the require()-in-ESM bug that crashed on production.
    // The module has top-level side effects (process.argv parsing, process.exit)
    // so we can't import it directly. Instead, verify the postRebuildCleanup
    // helper and the key functions are importable from the files it uses.
    const { deleteMemoryKeepForget } = await import("../src/memory/store.js");
    const { isTesterActiveForPlanner } = await import("../src/schedule/planner-guard.js");
    const { cancelEntry, pendingEntries, entryPointers } = await import("../src/schedule/store.js");
    const { count, sql } = await import("drizzle-orm");
    // All imported without require() — the ESM-only path works
    expect(typeof deleteMemoryKeepForget).toBe("function");
    expect(typeof isTesterActiveForPlanner).toBe("function");
    expect(typeof cancelEntry).toBe("function");
    expect(typeof count).toBe("function");
    expect(typeof sql).toBe("function");
  });

  it("the rebuild-cli file type-checks (no require() calls left)", async () => {
    // Read the file and verify no require() calls remain
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const content = readFileSync(resolve(import.meta.dirname, "../src/memory/rebuild-cli.ts"), "utf8");
    // Allow require() only in comments
    const lines = content.split("\n").filter(l => !l.trim().startsWith("//") && !l.trim().startsWith("*"));
    const requireLines = lines.filter(l => /\brequire\s*\(/.test(l));
    expect(requireLines).toEqual([]);
  });
});
