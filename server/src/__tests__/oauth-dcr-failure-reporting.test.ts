import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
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

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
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
    expect(captureExceptionMock.mock.calls[0]![1]).toEqual({
      tags: {
        oauth_operation: "dynamic_client_registration",
        oauth_provider_status: "400",
        oauth_provider_error: "invalid_client_metadata",
        oauth_provider_response: "oauth_error",
        oauth_provider_content_type: "json",
      },
      contexts: {
        oauth_provider_failure: {
          operation: "dynamic_client_registration",
          httpStatus: 400,
          providerError: "invalid_client_metadata",
          responseBody: "oauth_error",
          responseContentType: "json",
        },
      },
    });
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
    const reference = captureExceptionMock.mock.calls[0]![1];
    expect(reference?.tags).toEqual({
      oauth_operation: "dynamic_client_registration",
      oauth_provider_status: "400",
      oauth_provider_response: responseBody,
      oauth_provider_content_type: responseContentType,
    });
    expect(reference?.contexts).toEqual({ oauth_provider_failure: diagnostics });
    expect(JSON.stringify(reference)).not.toContain(PROVIDER_CANARY);
  });

  it("still reports a successful response with unusable client metadata", async () => {
    const res = await request(createApp(201, { redirect_uris: [] })).post("/register");

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "oauth_dcr_response_invalid" });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(oauthProviderFailureDiagnosticsFor(captureExceptionMock.mock.calls[0]![0])).toBeNull();
  });
});

describe("OAuth registration failure connector label", () => {
  beforeEach(() => captureExceptionMock.mockReset());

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

  it("hands the connector to the error reporter with the provider failure", async () => {
    const app = express();
    app.post("/register", () => {
      const error = recordOAuthProviderFailure(new HttpError(502, "OAuth dynamic client registration failed"), {
        operation: "dynamic_client_registration",
        httpStatus: 400,
        providerError: null,
        responseBody: "not_json",
        responseContentType: "html",
      });
      addOAuthProviderFailureConnector(error, "custom");
      throw error;
    });
    app.use(errorHandler);

    const res = await request(app).post("/register");

    expect(res.status).toBe(502);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![1]).toEqual({
      tags: {
        oauth_operation: "dynamic_client_registration",
        oauth_provider_status: "400",
        oauth_provider_response: "not_json",
        oauth_provider_content_type: "html",
        oauth_connector: "custom",
      },
      contexts: {
        oauth_provider_failure: {
          operation: "dynamic_client_registration",
          httpStatus: 400,
          providerError: null,
          responseBody: "not_json",
          responseContentType: "html",
          connector: "custom",
        },
      },
    });
  });

  it("merges the provider failure with an agent run reference", async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "agent",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
      };
      next();
    });
    app.post("/register", () => {
      throw recordOAuthProviderFailure(new HttpError(502, "OAuth dynamic client registration failed"), {
        operation: "dynamic_client_registration",
        httpStatus: 400,
        providerError: null,
        responseBody: "empty",
        responseContentType: "none",
      });
    });
    app.use(errorHandler);

    await request(app).post("/register");

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![1]).toMatchObject({
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      tags: {
        oauth_operation: "dynamic_client_registration",
        oauth_provider_status: "400",
        oauth_provider_response: "empty",
        oauth_provider_content_type: "none",
      },
      contexts: { oauth_provider_failure: { httpStatus: 400, responseBody: "empty" } },
    });
  });

  it("leaves an unrelated server error without OAuth diagnostics", async () => {
    const app = express();
    app.post("/boom", () => {
      throw new Error("unrelated");
    });
    app.use(errorHandler);

    await request(app).post("/boom");

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![1]).toBeUndefined();
  });
});
