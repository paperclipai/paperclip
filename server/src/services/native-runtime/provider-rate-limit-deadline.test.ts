import { describe, expect, it } from "vitest";
import {
  ELAPSED_RATE_LIMIT_BACKOFF_MS,
  isPerMinuteRateLimitMessage,
  rateLimitDefaultCooldownMs,
  resolveRateLimitDeadline,
} from "./provider-rate-limit-deadline.js";

const HOUR = 60 * 60_000;

describe("per-minute rate limits", () => {
  it.each([
    "LiteLLM Rate Limit Handler for rate limit type = key. Crossed TPM / RPM / Max Parallel Request Limit. current rpm: 35, rpm limit: 35",
    "Rate limit exceeded: free-models-per-min.",
    "429 Too Many Requests: limit 40 requests per minute",
    "Rate limit reached for tokens per minute (TPM)",
    "Quota exceeded: 40 req/min",
  ])("recognizes %s", (message) => {
    expect(isPerMinuteRateLimitMessage(message)).toBe(true);
    expect(rateLimitDefaultCooldownMs(message, HOUR)).toBe(ELAPSED_RATE_LIMIT_BACKOFF_MS);
  });

  it.each([
    "Rate limit exceeded: free-models-per-day.",
    "You've hit your limit",
    "429 Too Many Requests",
    "",
    null,
  ])("keeps the default cooldown for %s", (message) => {
    expect(isPerMinuteRateLimitMessage(message)).toBe(false);
    expect(rateLimitDefaultCooldownMs(message, HOUR)).toBe(HOUR);
  });

  it("never lengthens a shorter default", () => {
    expect(rateLimitDefaultCooldownMs("rpm limit: 35", 10_000)).toBe(10_000);
  });

  it("holds a per-minute 429 with no reported reset for about a minute", () => {
    const observedAt = new Date("2026-12-18T12:00:00.000Z");
    const deadline = resolveRateLimitDeadline(null, observedAt, rateLimitDefaultCooldownMs("current rpm: 35, rpm limit: 35", HOUR));
    expect(deadline.resetAt.toISOString()).toBe("2026-12-18T12:01:00.000Z");
    expect(deadline.estimated).toBe(true);
  });
});
