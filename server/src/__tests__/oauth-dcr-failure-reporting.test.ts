import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { createOAuthClientProtocol } from "../services/tool-access/oauth/client.js";
import { oauthProviderFailureDiagnosticsFor } from "../services/tool-access/oauth/provider-failure-diagnostics.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../sentry.js", () => ({ captureException: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

const PROVIDER_CANARY = "provider-body-canary-7c1e";

function createApp(status: number, body: unknown, tokenEndpointAuthMethodsSupported = ["none"]) {
  const { requestOAuthClientRegistration } = createOAuthClientProtocol({
    assertOAuthEndpointUrl: (_kind, value) => String(value),
    fetchRemoteHttpUrl: async () => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  });
  const app = express();
  app.post("/register", async (_req, res) => {
    res.json(await requestOAuthClientRegistration({
      endpoints: {
        provider: "fixture",
        scopes: [],
        authorizationUrl: "https://auth.example.test/authorize",
        tokenUrl: "https://auth.example.test/token",
        registrationUrl: "https://auth.example.test/register",
        tokenEndpointAuthMethodsSupported,
      },
      redirectUri: "https://paperclip.example.test/api/tools/oauth/callback",
    }));
  });
  app.use(errorHandler);
  return app;
}

describe("OAuth dynamic client registration failure reporting", () => {
  beforeEach(() => captureExceptionMock.mockReset());

  it.each([undefined, null, ""])("accepts a public client with secret %j", async (clientSecret) => {
    const res = await request(createApp(201, {
      client_id: "public-client",
      client_secret: clientSecret,
      token_endpoint_auth_method: "none",
      redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
      client_secret_expires_at: 0,
    })).post("/register");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      clientId: "public-client",
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      clientSecretExpiresAt: null,
    });
  });

  it.each(["client_secret_basic", "client_secret_post"])("rejects an empty secret for %s", async (method) => {
    const res = await request(createApp(201, {
      client_id: "confidential-client",
      client_secret: "",
      token_endpoint_auth_method: method,
      redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
    }, [method])).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      code: "oauth_dcr_response_invalid",
      details: { field: "client_secret", reason: "invalid_string" },
    });
  });

  it("rejects a positive secret expiry for a public client without a secret", async () => {
    const res = await request(createApp(201, {
      client_id: "public-client",
      client_secret: "",
      token_endpoint_auth_method: "none",
      redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
      client_secret_expires_at: 123456,
    })).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      details: { field: "client_secret_expires_at", reason: "client_secret_missing" },
    });
  });

  it.each([401, 403, 404, 429, 500, 503])(
    "answers a provider-side %i with a 502 and no crash report",
    async (status) => {
      const res = await request(createApp(status, { message: PROVIDER_CANARY })).post("/register");

      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        error: "OAuth dynamic client registration failed",
        code: "oauth_dynamic_client_registration_failed",
        details: { code: "oauth_dynamic_client_registration_failed", providerError: null, status },
      });
      expect(JSON.stringify(res.body)).not.toContain(PROVIDER_CANARY);
      expect(captureExceptionMock).not.toHaveBeenCalled();
    },
  );

  it("still reports a 400 rejection with only its status and allowlisted error label", async () => {
    const res = await request(createApp(400, { error: "invalid_client_metadata", error_description: PROVIDER_CANARY }))
      .post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: "The authorization server rejected Paperclip's client registration details.",
      details: { providerError: "invalid_client_metadata", status: 400 },
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    const reported = captureExceptionMock.mock.calls[0]![0];
    expect(oauthProviderFailureDiagnosticsFor(reported)).toEqual({
      operation: "dynamic_client_registration",
      httpStatus: 400,
      providerError: "invalid_client_metadata",
    });
    expect(JSON.stringify(oauthProviderFailureDiagnosticsFor(reported))).not.toContain(PROVIDER_CANARY);
  });

  it("answers a provider's 400 invalid_redirect_uri with its remediation and no crash report", async () => {
    const res = await request(createApp(400, { error: "invalid_redirect_uri", error_description: PROVIDER_CANARY }))
      .post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: "The authorization server rejected Paperclip's callback URL.",
      code: "oauth_dynamic_client_registration_failed",
      details: { providerError: "invalid_redirect_uri", status: 400 },
    });
    expect(JSON.stringify(res.body)).not.toContain(PROVIDER_CANARY);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a 422 invalid_redirect_uri", 422, { error: "invalid_redirect_uri" }],
    ["a 400 with an unrecognized error code", 400, { error: "redirect_rejected_by_policy" }],
    ["a 400 with no error code", 400, {}],
  ])("still reports %s", async (_label, status, body) => {
    const res = await request(createApp(status, body)).post("/register");

    expect(res.status).toBe(502);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it("still reports a successful response with unusable client metadata", async () => {
    const res = await request(createApp(201, { redirect_uris: [] })).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "oauth_dcr_response_invalid" });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(oauthProviderFailureDiagnosticsFor(captureExceptionMock.mock.calls[0]![0])).toBeNull();
  });
});
