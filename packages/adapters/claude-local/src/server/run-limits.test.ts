import { describe, expect, it } from "vitest";
import { DEFAULT_CLAUDE_MAX_RUN_TIMEOUT_SEC, resolveClaudeRunTimeoutSec } from "./run-limits.js";

describe("resolveClaudeRunTimeoutSec", () => {
  it("keeps a positive configured timeout", () => {
    expect(resolveClaudeRunTimeoutSec(120)).toBe(120);
  });
  it("applies the 90 min ceiling for 0, negative and non-finite values", () => {
    expect(DEFAULT_CLAUDE_MAX_RUN_TIMEOUT_SEC).toBe(5400);
    for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveClaudeRunTimeoutSec(v)).toBe(5400);
    }
  });
});
