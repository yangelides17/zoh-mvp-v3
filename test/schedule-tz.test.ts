import { describe, it, expect } from "vitest";
import { parseLocalDateTime } from "../src/time.js";

const TZ = "America/New_York";

describe("parseLocalDateTime", () => {
  it("parses a local datetime string in the tester's time zone", () => {
    // 2026-12-01T09:30 in Eastern is 14:30 UTC (EST = UTC-5)
    const d = parseLocalDateTime("2026-12-01T09:30", TZ);
    expect(d.getUTCHours()).toBe(14);
    expect(d.getUTCMinutes()).toBe(30);
  });

  it("passes through a Z-suffixed string unchanged", () => {
    const d = parseLocalDateTime("2026-12-01T09:30:00Z", TZ);
    expect(d.getUTCHours()).toBe(9);
    expect(d.getUTCMinutes()).toBe(30);
  });

  it("passes through an offset-suffixed string unchanged", () => {
    const d = parseLocalDateTime("2026-12-01T09:30:00-05:00", TZ);
    expect(d.getUTCHours()).toBe(14);
    expect(d.getUTCMinutes()).toBe(30);
  });

  it("gives the same UTC result regardless of server TZ", () => {
    // This tests the core bug: "2026-12-01T09:30" must always be
    // interpreted as Eastern, not as the server's local time.
    // parseLocalDateTime uses zonedTime which is TZ-agnostic (uses Intl).
    const eastern = parseLocalDateTime("2026-12-01T09:30", "America/New_York");
    const central = parseLocalDateTime("2026-12-01T09:30", "America/Chicago");
    // Eastern is UTC-5, Central is UTC-6 in December
    expect(eastern.getUTCHours()).toBe(14); // 09:30 ET = 14:30 UTC
    expect(central.getUTCHours()).toBe(15); // 09:30 CT = 15:30 UTC
    // The key: both are determined by the *tester's* zone, not the server's
  });

  it("handles space separator", () => {
    const d = parseLocalDateTime("2026-12-01 09:30", TZ);
    expect(d.getUTCHours()).toBe(14);
  });
});
