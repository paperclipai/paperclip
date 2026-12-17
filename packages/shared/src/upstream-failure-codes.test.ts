import { describe, expect, it } from "vitest";
import {
  isRetryableUpstreamFailure,
  isTransientUpstreamHttpStatus,
  isUpstreamBadGatewayFailureCode,
  NON_RETRYABLE_UPSTREAM_BAD_GATEWAY_CODES,
  UPSTREAM_MCP_OAUTH_FAILURE_CODES,
  UPSTREAM_REMOTE_HTTP_FAILURE_CODES,
} from "./upstream-failure-codes.js";

describe("upstream failure codes", () => {
  it("recognizes allowlisted MCP, OAuth, and remote HTTP 502 codes only", () => {
    for (const code of [...UPSTREAM_MCP_OAUTH_FAILURE_CODES, ...UPSTREAM_REMOTE_HTTP_FAILURE_CODES]) {
      expect(isUpstreamBadGatewayFailureCode(code), code).toBe(true);
    }
    expect(isUpstreamBadGatewayFailureCode("paperclip_error")).toBe(false);
    expect(isUpstreamBadGatewayFailureCode("tenant_app_unavailable")).toBe(false);
    expect(isUpstreamBadGatewayFailureCode("proxy_bad_gateway")).toBe(false);
    expect(isUpstreamBadGatewayFailureCode(null)).toBe(false);
    expect(isUpstreamBadGatewayFailureCode(undefined)).toBe(false);
  });

  it("identifies transient upstream HTTP statuses", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      expect(isTransientUpstreamHttpStatus(status), String(status)).toBe(true);
    }
    for (const status of [200, 400, 401, 403, 404, 422, null, undefined, Number.NaN]) {
      expect(isTransientUpstreamHttpStatus(status), String(status)).toBe(false);
    }
  });

  it("marks permanent upstream rejections as non-retryable", () => {
    for (const code of NON_RETRYABLE_UPSTREAM_BAD_GATEWAY_CODES) {
      expect(isRetryableUpstreamFailure(code), code).toBe(false);
    }
    expect(
      isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed", {
        providerError: "invalid_redirect_uri",
        status: 400,
      }),
    ).toBe(false);
    expect(
      isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed"),
    ).toBe(false);
    expect(
      isRetryableUpstreamFailure("mcp_remote_http_error", { status: 403 }),
    ).toBe(false);
    expect(
      isRetryableUpstreamFailure("oauth_token_exchange_failed", { status: 400 }),
    ).toBe(false);
  });

  it("marks upstream 5xx, rate limits, timeouts, and transient provider errors as retryable", () => {
    expect(
      isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed", {
        providerError: "temporarily_unavailable",
        status: 400,
      }),
    ).toBe(true);
    expect(
      isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed", {
        providerError: "server_error",
        status: 500,
      }),
    ).toBe(true);
    expect(
      isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed", {
        status: 503,
      }),
    ).toBe(true);
    for (const status of [408, 425, 429]) {
      expect(
        isRetryableUpstreamFailure("oauth_dynamic_client_registration_failed", { status }),
        `DCR HTTP ${status}`,
      ).toBe(true);
    }
    expect(
      isRetryableUpstreamFailure("mcp_remote_http_error", { status: 429 }),
    ).toBe(true);
    expect(
      isRetryableUpstreamFailure("mcp_remote_http_error", { status: 502 }),
    ).toBe(true);
    expect(isRetryableUpstreamFailure("remote_http_response_timeout")).toBe(true);
    expect(isRetryableUpstreamFailure("oauth_metadata_failed")).toBe(true);
  });
});
