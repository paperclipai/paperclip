import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { createOAuthClientProtocol } from "../services/tool-access/oauth/client.js";
import { setPluginAppDefinitions, type AppDefinition } from "@paperclipai/shared";
import { oauthProviderFailureConnector } from "../services/tool-access/oauth/client-registration.js";
import {
  addOAuthProviderFailureConnector,
  oauthProviderFailureDiagnosticsFor,
  recordOAuthProviderFailure,
} from "../services/tool-access/oauth/provider-failure-diagnostics.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../sentry.js", () => ({ captureException: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

const PROVIDER_CANARY = "provider-body-canary-7c1e";

function createApp(status: number, body: unknown, tokenEndpointAuthMethodsSupported = ["none"]) {
  return createRawApp(status, JSON.stringify(body), "application/json", tokenEndpointAuthMethodsSupported);
}

function createRawApp(
  status: number,
  body: string,
  contentType: string | null,
  tokenEndpointAuthMethodsSupported = ["none"],
) {
  const { requestOAuthClientRegistration } = createOAuthClientProtocol({
    assertOAuthEndpointUrl: (_kind, value) => String(value),
    fetchRemoteHttpUrl: async () => new Response(body || null, {
      status,
      headers: contentType ? { "content-type": contentType } : {},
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
      responseBody: "oauth_error",
      responseContentType: "json",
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

  it.each([
    ["JSON without an error member", JSON.stringify({ message: PROVIDER_CANARY }), "application/json", "json_without_error", "json"],
    ["an error member that is not a code", JSON.stringify({ error: { message: PROVIDER_CANARY } }), "application/problem+json", "error_unusable", "json"],
    ["a JSON array", JSON.stringify([PROVIDER_CANARY]), "application/json; charset=utf-8", "json_not_object", "json"],
    ["an HTML page", `<html><body>${PROVIDER_CANARY}</body></html>`, "text/html; charset=utf-8", "not_json", "html"],
    ["plain text", PROVIDER_CANARY, "text/plain", "not_json", "text"],
    ["an empty body", "", null, "empty", "none"],
    ["an unusual media type", "\u0000", "application/octet-stream", "not_json", "other"],
  ])("reports a 400 with no error code and records the response shape for %s", async (_label, body, contentType, responseBody, responseContentType) => {
    const res = await request(createRawApp(400, body, contentType)).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: "OAuth dynamic client registration failed",
      details: { providerError: null, status: 400 },
    });
    expect(JSON.stringify(res.body)).not.toContain(PROVIDER_CANARY);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    const diagnostics = oauthProviderFailureDiagnosticsFor(captureExceptionMock.mock.calls[0]![0]);
    expect(diagnostics).toEqual({
      operation: "dynamic_client_registration",
      httpStatus: 400,
      providerError: null,
      responseBody,
      responseContentType,
    });
    expect(JSON.stringify(diagnostics)).not.toContain(PROVIDER_CANARY);
  });

  it("still reports a successful response with unusable client metadata and records which field failed", async () => {
    const res = await request(createApp(201, { redirect_uris: [] })).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "oauth_dcr_response_invalid" });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(oauthProviderFailureDiagnosticsFor(captureExceptionMock.mock.calls[0]![0])).toEqual({
      operation: "dynamic_client_registration",
      httpStatus: 201,
      providerError: null,
      responseContentType: "json",
      dcrResponseInvalid: {
        field: "client_id",
        reason: "missing",
        requestedAuthMethod: "none",
        registeredAuthMethod: "omitted",
      },
    });
  });

  it.each([
    [
      "a confidential method registered in place of the requested public client",
      ["client_secret_post", "none"],
      {
        client_id: "confidential-client",
        client_secret: PROVIDER_CANARY,
        token_endpoint_auth_method: "client_secret_post",
        redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
      },
      { field: "token_endpoint_auth_method", reason: "registered_value_mismatch", requestedAuthMethod: "none", registeredAuthMethod: "client_secret_post" },
    ],
    [
      "a public client registered in place of the requested confidential method",
      ["client_secret_basic", "client_secret_post"],
      {
        client_id: "public-client",
        token_endpoint_auth_method: "none",
        redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
      },
      { field: "client_secret", reason: "missing", requestedAuthMethod: "client_secret_basic", registeredAuthMethod: "none" },
    ],
    [
      "a provider-specific registered method",
      ["none"],
      {
        client_id: "public-client",
        token_endpoint_auth_method: PROVIDER_CANARY,
        redirect_uris: ["https://paperclip.example.test/api/tools/oauth/callback"],
      },
      { field: "token_endpoint_auth_method", reason: "registered_value_mismatch", requestedAuthMethod: "none", registeredAuthMethod: "other" },
    ],
    [
      "a different redirect URI",
      ["none"],
      {
        client_id: "public-client",
        token_endpoint_auth_method: "none",
        redirect_uris: [`https://${PROVIDER_CANARY}.example.test/callback`],
      },
      { field: "redirect_uris", reason: "registered_value_mismatch", requestedAuthMethod: "none", registeredAuthMethod: "none" },
    ],
  ])("records only allowlisted labels for %s", async (_label, supported, body, dcrResponseInvalid) => {
    const res = await request(createApp(201, body, supported)).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      code: "oauth_dcr_response_invalid",
      details: { field: dcrResponseInvalid.field, reason: dcrResponseInvalid.reason },
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    const diagnostics = oauthProviderFailureDiagnosticsFor(captureExceptionMock.mock.calls[0]![0]);
    expect(diagnostics).toEqual({
      operation: "dynamic_client_registration",
      httpStatus: 201,
      providerError: null,
      responseContentType: "json",
      dcrResponseInvalid,
    });
    expect(JSON.stringify(diagnostics)).not.toContain(PROVIDER_CANARY);
  });

  it("keeps the connector label on an unusable registration response", async () => {
    const error = recordOAuthProviderFailure(new Error("unusable registration"), {
      operation: "dynamic_client_registration",
      httpStatus: 201,
      providerError: null,
      responseContentType: "json",
      dcrResponseInvalid: {
        field: "token_endpoint_auth_method",
        reason: "registered_value_mismatch",
        requestedAuthMethod: "none",
        registeredAuthMethod: "client_secret_post",
      },
    });

    addOAuthProviderFailureConnector(error, "custom");

    expect(oauthProviderFailureDiagnosticsFor(error)).toMatchObject({
      connector: "custom",
      dcrResponseInvalid: { field: "token_endpoint_auth_method", registeredAuthMethod: "client_secret_post" },
    });
  });
});

describe("OAuth registration failure connector label", () => {
  const pluginApp = {
    schemaVersion: 1,
    slug: "plugin-private-fixture",
    name: "Private fixture",
    description: "Fixture",
    categories: ["other"],
    branding: { logoUrl: "https://example.test/logo.png" },
    urlPatterns: [],
    methods: [],
    plugin: { pluginKey: "private.fixture", appSlug: "fixture" },
  } as unknown as AppDefinition;

  afterEach(() => setPluginAppDefinitions([]));

  it("names a built-in connector and hides plugin and custom servers", () => {
    setPluginAppDefinitions([pluginApp]);

    expect(oauthProviderFailureConnector("notion")).toBe("notion");
    expect(oauthProviderFailureConnector("plugin-private-fixture")).toBe("plugin");
    expect(oauthProviderFailureConnector("mcp.private-host.example")).toBe("custom");
    expect(oauthProviderFailureConnector("")).toBe("custom");
    expect(oauthProviderFailureConnector(undefined)).toBe("custom");
  });

  it("adds the connector to a recorded provider failure and leaves other errors alone", () => {
    const recorded = recordOAuthProviderFailure(new Error("registration failed"), {
      operation: "dynamic_client_registration",
      httpStatus: 400,
      providerError: null,
      responseBody: "empty",
      responseContentType: "none",
    });
    const unrelated = new Error("unrelated");

    addOAuthProviderFailureConnector(recorded, "notion");
    addOAuthProviderFailureConnector(unrelated, "notion");

    expect(oauthProviderFailureDiagnosticsFor(recorded)).toEqual({
      operation: "dynamic_client_registration",
      httpStatus: 400,
      providerError: null,
      responseBody: "empty",
      responseContentType: "none",
      connector: "notion",
    });
    expect(oauthProviderFailureDiagnosticsFor(unrelated)).toBeNull();
  });
});
