import { describe, expect, it } from "vitest";
import { activeProviderLimit, formatLimitCountdown } from "./provider-limit";

const now = Date.parse("2026-12-06T12:00:00Z");
const later = (ms: number) => new Date(now + ms).toISOString();

describe("formatLimitCountdown", () => {
  it.each([
    [45_000, "45s"],
    [12 * 60_000, "12m"],
    [(3 * 60 + 12) * 60_000, "3h12m"],
    [3 * 3_600_000, "3h"],
    [(26 * 60 + 5) * 60_000, "1d 2h"],
    [48 * 3_600_000, "2d"],
  ])("formats %d ms as %s", (ms, expected) => {
    expect(formatLimitCountdown(later(ms), now)).toBe(expected);
  });

  it("returns null once the time passed or for a bad date", () => {
    expect(formatLimitCountdown(later(0), now)).toBeNull();
    expect(formatLimitCountdown(later(-1000), now)).toBeNull();
    expect(formatLimitCountdown("not a date", now)).toBeNull();
  });
});

describe("activeProviderLimit", () => {
  const limit = { resetAt: later(60_000), reported: true, category: "rate_limit", since: null };
  it("keeps a limit until its reset", () => {
    expect(activeProviderLimit({ providerLimit: limit }, now)).toBe(limit);
    expect(activeProviderLimit({ providerLimit: limit }, now + 60_000)).toBeNull();
    expect(activeProviderLimit({ providerLimit: null }, now)).toBeNull();
    expect(activeProviderLimit(null, now)).toBeNull();
  });
});
