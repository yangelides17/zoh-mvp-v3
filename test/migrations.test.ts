import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { migrationsFolder } from "../src/db/paths.js";

describe("migration journal", () => {
  it("when values are strictly increasing in idx order", () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf-8"),
    );

    for (let i = 1; i < journal.entries.length; i++) {
      const prev = journal.entries[i - 1];
      const curr = journal.entries[i];
      expect(
        curr.when,
        `${curr.tag} (idx ${curr.idx}) has when <= ${prev.tag} (idx ${prev.idx})`,
      ).toBeGreaterThan(prev.when);
    }
  });
});
