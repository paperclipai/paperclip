import { describe, expect, it } from "vitest";
import { parseManualOAuthCodeInput } from "./oauth-code-input.js";

describe("parseManualOAuthCodeInput", () => {
  it("parses a full callback URL with code, state, and iss", () => {
    const parsed = parseManualOAuthCodeInput(
      "https://paperclip.example/api/tools/oauth/callback?code=auth-code-123&state=state-abc&iss=https%3A%2F%2Fmcp.notion.com#frag",
      "state-abc",
    );
    expect(parsed).toEqual({
      ok: true,
      code: "auth-code-123",
      state: "state-abc",
      error: null,
      iss: "https://mcp.notion.com",
    });
  });

  it("parses a query string without a host", () => {
    const parsed = parseManualOAuthCodeInput("?code=c1&state=s1");
    expect(parsed).toEqual({
      ok: true,
      code: "c1",
      state: "s1",
      error: null,
      iss: null,
    });
  });

  it("parses a provider denial callback URL", () => {
    const parsed = parseManualOAuthCodeInput(
      "http://localhost:3100/api/tools/oauth/callback?error=access_denied&state=s1",
      "s1",
    );
    expect(parsed).toEqual({
      ok: true,
      code: null,
      state: "s1",
      error: "access_denied",
      iss: null,
    });
  });

  it("accepts a raw authorization code (including base64 padding) when fallbackState is present", () => {
    const parsed = parseManualOAuthCodeInput("abc123XYZ==", "state-xyz");
    expect(parsed).toEqual({
      ok: true,
      code: "abc123XYZ==",
      state: "state-xyz",
      error: null,
      iss: null,
    });
  });

  it("rejects mismatched state between callback URL and active sign-in", () => {
    const parsed = parseManualOAuthCodeInput(
      "http://localhost:3100/api/tools/oauth/callback?code=c1&state=other-state",
      "active-state",
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe("state_mismatch");
  });

  it("rejects a raw code when no fallbackState is available", () => {
    const parsed = parseManualOAuthCodeInput("raw-code-only");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe("missing_state");
  });

  it("rejects a callback URL with neither code nor error", () => {
    const parsed = parseManualOAuthCodeInput(
      "http://localhost:3100/api/tools/oauth/callback?state=s1",
      "s1",
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe("missing_code");
  });
});
