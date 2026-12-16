import { describe, expect, it } from "vitest";
import { isAcpxStartupTimeoutWithCredentials } from "./startup-timeout.js";

const base = "Gemini CLI ACP startup timed out before initialize completed. This usually means the local Gemini CLI is waiting on interactive OAuth or has incompatible ACP subprocess behavior.";

describe("isAcpxStartupTimeoutWithCredentials", () => {
  it("treats a startup timeout with credentials as a runtime timeout", () => {
    expect(isAcpxStartupTimeoutWithCredentials(`${base} Try upgrading Gemini CLI and using API-key-based auth for non-interactive ACP runs.`)).toBe(true);
  });
  it("keeps the auth reading when no API key was set", () => {
    expect(isAcpxStartupTimeoutWithCredentials(`${base} No GEMINI_API_KEY or GOOGLE_API_KEY was set for non-interactive auth.`)).toBe(false);
  });
  it("ignores unrelated auth failures", () => {
    expect(isAcpxStartupTimeoutWithCredentials("authentication required: please login")).toBe(false);
  });
});
