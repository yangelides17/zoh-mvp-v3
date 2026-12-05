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

  // A when set in the future (0042's, Dec 5) makes every migration generated before then sort first, so it's
  // skipped or fails the order check above. db:generate stamps the current time; anything later was hand-set.
  it("no when is in the future", () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf-8"),
    );
    const now = Date.now();
    for (const e of journal.entries) {
      expect(e.when, `${e.tag} (idx ${e.idx}) has a when in the future: regenerate it, never set it by hand`).toBeLessThanOrEqual(now);
    }
  });
});
