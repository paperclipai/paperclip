import { describe, expect, it } from "vitest";
import {
  oauthFailureMessage,
  oauthStartFailureMessage,
  readOAuthApiErrorDetails,
} from "./oauthFailureMessages";

describe("oauthFailureMessage for dynamic client registration and metadata failures", () => {
  it("explains callback URL rejection during automatic sign-in setup", () => {
    const message = oauthFailureMessage("oauth_dynamic_client_registration_failed", "invalid_redirect_uri");
    expect(message).toMatch(/callback URL/i);
    expect(message).toMatch(/allowlist/i);
    expect(message).toMatch(/client ID/i);
  });

  it("explains generic dynamic client registration failure without exposing raw codes", () => {
    const message = oauthFailureMessage("oauth_dynamic_client_registration_failed", null);
    expect(message).toMatch(/automatic sign-in setup/i);
    expect(message).toMatch(/client ID/i);
    expect(message).not.toContain("oauth_");
  });

  it("explains rate limits and temporary upstream statuses during automatic sign-in setup", () => {
    const rateLimited = oauthFailureMessage("oauth_dynamic_client_registration_failed", null, 429);
    expect(rateLimited).toMatch(/rate-limited/i);
    expect(rateLimited).toMatch(/try again/i);
    expect(rateLimited).not.toMatch(/client ID/i);

    const temporaryError = oauthFailureMessage("oauth_dynamic_client_registration_failed", null, 503);
    expect(temporaryError).toMatch(/temporary error/i);
    expect(temporaryError).toMatch(/try again/i);
    expect(temporaryError).not.toMatch(/client ID/i);
  });

  it("explains invalid DCR response and OAuth metadata failures", () => {
    expect(oauthFailureMessage("oauth_dcr_response_invalid")).toMatch(/invalid response/i);
    expect(oauthFailureMessage("oauth_metadata_failed")).toMatch(/sign-in settings/i);
  });
});

describe("readOAuthApiErrorDetails", () => {
  it("extracts code, allowlisted providerError, upstreamStatus, and connectionId from HttpError details", () => {
    expect(readOAuthApiErrorDetails({
      body: {
        error: "The authorization server rejected Paperclip's callback URL.",
        details: {
          code: "oauth_dynamic_client_registration_failed",
          providerError: "invalid_redirect_uri",
          status: 400,
          connectionId: " conn-draft-1 ",
        },
      },
    })).toEqual({
      code: "oauth_dynamic_client_registration_failed",
      providerError: "invalid_redirect_uri",
      upstreamStatus: 400,
      connectionId: "conn-draft-1",
    });
  });

  it("falls back to top-level body.code and drops non-allowlisted provider errors", () => {
    expect(readOAuthApiErrorDetails({
      body: {
        code: "mcp_catalog_error",
        details: { providerError: "untrusted_raw_text", connectionId: "   " },
      },
    })).toEqual({
      code: "mcp_catalog_error",
      providerError: null,
      upstreamStatus: null,
      connectionId: null,
    });
  });
});

describe("oauthStartFailureMessage", () => {
  it("formats DCR start failures with actionable guidance and preserves invalid_grant and fallback", () => {
    const dcrError = {
      body: {
        error: "The authorization server rejected Paperclip's callback URL.",
        details: {
          code: "oauth_dynamic_client_registration_failed",
          providerError: "invalid_redirect_uri",
          status: 400,
        },
      },
    };
    const rateLimitedDcrError = {
      body: {
        error: "The authorization server failed during client registration.",
        details: {
          code: "oauth_dynamic_client_registration_failed",
          status: 429,
        },
      },
    };
    expect(oauthStartFailureMessage(dcrError, "fallback")).toMatch(/callback URL/i);
    expect(oauthStartFailureMessage(dcrError, "fallback")).toMatch(/allowlist/i);
    expect(oauthStartFailureMessage(rateLimitedDcrError, "fallback")).toMatch(/rate-limited/i);
    expect(oauthStartFailureMessage({ body: { details: { code: "invalid_grant" } } }, "fallback"))
      .toBe("Your authorization expired or was revoked. Reconnect to continue.");
    expect(oauthStartFailureMessage({ body: { details: { code: "other" } } }, "Server message"))
      .toBe("Server message");
  });
});
