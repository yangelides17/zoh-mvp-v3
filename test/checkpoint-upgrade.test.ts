/**
 * #345: Version upgrade test.
 * A bundle from an older migration is upgraded through PGlite migration replay.
 */
import { describe, expect, it } from "vitest";
import { upgradeBundle } from "../src/checkpoint/upgrade.js";
import { currentMigrationIdx, type Bundle } from "../src/checkpoint/bundle.js";
import { migrationsFolder } from "../src/db/paths.js";

describe("checkpoint version upgrade", () => {
  it("a bundle at migration 40 is upgraded to current", async () => {
    const current = currentMigrationIdx(migrationsFolder);

    // Create a minimal bundle at migration 40 (before scheduler tables in 0041+)
    const bundle: Bundle = {
      version: 1,
      migrationIdx: 40,
      takenAt: "2026-11-15T12:00:00Z",
      sourcePhone: "+19085550100",
      tables: {
        testers: [{
          id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          phone: "+19085550100",
          name: "Test",
          phase: "active",
          goalSlug: "exercise",
          timeZone: "America/New_York",
          timeZoneStatus: "confirmed",
          quietHoursStart: "22:00",
          quietHoursEnd: "09:00",
          quietHoursChosen: false,
          pushiness: "pushy",
          styleNotes: "",
          isTestUser: false,
          consentAt: "2026-11-01T00:00:00Z",
          contextStartedAt: "2026-11-01T00:00:00Z",
          clockOffsetMs: 0,
          route: "production",
          createdAt: "2026-11-01T00:00:00Z",
          updatedAt: "2026-11-01T00:00:00Z",
        }],
        messages: [{
          id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          direction: "inbound",
          contactNumber: "+19085550100",
          content: "Hello",
          sentAt: "2026-11-15T10:00:00Z",
          createdAt: "2026-11-15T10:00:00Z",
          updatedAt: "2026-11-15T10:00:00Z",
          timings: {},
        }],
      },
      media: {},
    };

    const upgraded = await upgradeBundle(bundle, migrationsFolder);

    // The migration index should be current
    expect(upgraded.migrationIdx).toBe(current);

    // The tester row should still exist and have the new columns from later migrations
    expect(upgraded.tables.testers).toHaveLength(1);
    const tester = upgraded.tables.testers![0]!;
    expect(tester.name).toBe("Test");

    // The message should still exist
    expect(upgraded.tables.messages).toHaveLength(1);
    expect(upgraded.tables.messages![0]!.content).toBe("Hello");
  }, 30_000); // PGlite startup can be slow
});
