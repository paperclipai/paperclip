import { describe, expect, it } from "vitest";
import { classifyTerminalFailure } from "./terminal-failure.js";

const FIVE_HOUR_LIMIT_MESSAGE =
  "HTTP 429: Incomplete upstream response (first upstream attempt: status 429, capture incomplete, native retries denied: 0, upstream said: This request would exceed your account's rate limit. Please try again later.): You've hit your 5-hour limit · resets 3:40am (Australia/Sydney)";

describe("classifyTerminalFailure", () => {
  it.each([
    ["a hyphenated limit name", FIVE_HOUR_LIMIT_MESSAGE],
    ["a two-word limit name", "You've hit your Opus weekly limit · resets Mon 9am (Australia/Sydney)"],
    ["a one-word limit name", "You've hit your weekly limit · resets Mon 9am (Australia/Sydney)"],
    ["no limit name", "You’ve hit your limit · resets 3:40am (Australia/Sydney)"],
  ])("classifies a usage-limit message with %s as provider_quota", (_name, message) => {
    expect(classifyTerminalFailure("failed", { error: message }, message).errorFamily).toBe("provider_quota");
  });

  it("keeps a plain upstream 429 as transient_upstream", () => {
    const message = "HTTP 429: This request would exceed your account's rate limit. Please try again later.";
    expect(classifyTerminalFailure("failed", { error: message }, message).errorFamily).toBe("transient_upstream");
  });
});
