import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { healthFailureHttpStatus, sanitizeHttpFailure } from "./failures.js";

function awsFailure(code: string, status: number) {
  return sanitizeHttpFailure(new HttpError(status, "AWS message", { code }));
}

describe("healthFailureHttpStatus", () => {
  it("answers AWS refusals of the customer's own setup with 422, so they are not reported as server crashes", () => {
    for (const code of ["aws_role_access_denied", "aws_access_key_invalid", "aws_mcp_signin_denied", "aws_issuer_changed", "aws_identity_unavailable", "aws_mcp_settings_invalid"]) {
      const failure = awsFailure(code, 403);
      expect(failure).toMatchObject({ status: "error", code });
      expect(healthFailureHttpStatus(failure)).toBe(422);
    }
  });

  it("keeps an AWS outage as a gateway failure", () => {
    const failure = awsFailure("aws_unavailable", 503);
    expect(failure).toMatchObject({ status: "degraded", code: "aws_unavailable" });
    expect(healthFailureHttpStatus(failure)).toBe(502);
  });

  it("answers GitHub App configuration refusals with 422 and keeps GitHub App outages as 502", () => {
    for (const [code, status] of [
      ["github_app_settings_invalid", 422],
      ["github_app_key_invalid", 422],
      ["github_app_not_installed", 422],
      ["github_app_installation_ambiguous", 422],
      ["github_app_token_denied", 403],
    ] as const) {
      const failure = sanitizeHttpFailure(new HttpError(status, "GitHub App message", { code }));
      expect(failure).toEqual({ status: "error", message: "GitHub App message", code });
      expect(healthFailureHttpStatus(failure)).toBe(422);
    }

    const unavailable = sanitizeHttpFailure(
      new HttpError(503, "GitHub could not be reached", { code: "github_app_unavailable" }),
    );
    expect(unavailable).toEqual({
      status: "degraded",
      message: "GitHub could not be reached",
      code: "github_app_unavailable",
    });
    expect(healthFailureHttpStatus(unavailable)).toBe(502);
  });

  it("answers 1Password refusals of the customer's service account token with 422, so they are not reported as server crashes", () => {
    for (const [code, status] of [
      ["onepassword_credential_invalid", 422],
      ["onepassword_auth_expired", 401],
      ["onepassword_access_denied", 403],
    ] as const) {
      const failure = sanitizeHttpFailure(new HttpError(status, "1Password message", { code }));
      expect(failure).toEqual({ status: "error", message: "1Password message", code });
      expect(healthFailureHttpStatus(failure)).toBe(422);
    }
  });

  it("keeps 1Password outages, timeouts and rate limits as gateway failures", () => {
    for (const [code, status] of [
      ["onepassword_request_failed", 502],
      ["onepassword_timeout", 504],
      ["onepassword_rate_limited", 429],
    ] as const) {
      const failure = sanitizeHttpFailure(new HttpError(status, "1Password message", { code }));
      expect(healthFailureHttpStatus(failure)).toBe(502);
    }
  });

  it("answers a REST provider's refusal of the customer's token with 422, so it is not reported as a server crash", () => {
    const message = "Vercel denied access. Check the access token's team scope, expiration and role, then reconnect.";
    const failure = sanitizeHttpFailure(new HttpError(403, message, { code: "vercel_request_failed", upstreamCredentialRejected: true }));
    expect(failure).toEqual({ status: "error", message, code: "connector_credential_rejected" });
    expect(healthFailureHttpStatus(failure)).toBe(422);
  });

  it("keeps other REST provider failures as gateway failures", () => {
    const failure = sanitizeHttpFailure(new HttpError(429, "Vercel rate limited this request. Wait before retrying.", { code: "vercel_request_failed" }));
    expect(failure.code).toBe("paperclip_error");
    expect(healthFailureHttpStatus(failure)).toBe(502);
  });

  it("answers a missing or refused OAuth client setup with 422, so it is not reported as a server crash", () => {
    for (const code of [
      "oauth_client_not_configured",
      "oauth_client_registration_unavailable",
      "oauth_manual_client_required",
      "oauth_instance_client_endpoint_mismatch",
    ]) {
      const failure = sanitizeHttpFailure(new HttpError(422, "OAuth client message", { code }));
      expect(failure).toEqual({ status: "error", message: "OAuth client message", code });
      expect(healthFailureHttpStatus(failure)).toBe(422);
    }
  });

  it("preserves upstream MCP and OAuth failure codes with 502 status", () => {
    for (const code of [
      "mcp_remote_http_error",
      "mcp_catalog_error",
      "mcp_catalog_invalid",
      "mcp_catalog_pagination",
      "mcp_skills_list_invalid",
      "oauth_dynamic_client_registration_failed",
      "oauth_dcr_response_invalid",
      "oauth_metadata_failed",
      "oauth_redirect_rejected",
      "oauth_redirect_limit",
      "oauth_token_exchange_failed",
      "oauth_access_token_missing",
    ]) {
      const failure = sanitizeHttpFailure(new HttpError(502, "Upstream failure", { code }));
      expect(failure).toEqual({ status: "error", message: "Upstream failure", code });
      expect(healthFailureHttpStatus(failure)).toBe(502);
    }
  });
});
