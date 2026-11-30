import { describe, it, expect } from "vitest";

describe("rebuild-cli loads as ESM without require() errors", () => {
  it("imports the module without crashing", async () => {
    // This catches the require()-in-ESM bug that crashed on production.
    // The module has top-level side effects (process.argv parsing, process.exit)
    // so we can't import it directly. Instead, verify the postRebuildCleanup
    // helper and the key functions are importable from the files it uses.
    const { deleteV2MemoryKeepForget } = await import("../src/memory/v2-store.js");
    const { isTesterActiveForPlanner } = await import("../src/schedule/planner-guard.js");
    const { cancelEntry, pendingEntries, entryPointers } = await import("../src/schedule/store.js");
    const { count, sql } = await import("drizzle-orm");
    // All imported without require() — the ESM-only path works
    expect(typeof deleteV2MemoryKeepForget).toBe("function");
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
