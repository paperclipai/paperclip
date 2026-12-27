import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import {
  isSecretSensitiveHttpRequest,
  secretSensitiveRouteFamily,
} from "../middleware/http-log-policy.js";
import { SecretSensitiveRequestError } from "../middleware/secret-sensitive-request-error.js";

const facts = { routeFamily: "chat_endpoint_setup", method: "POST", routePath: "/:id/setup" } as const;

describe("SecretSensitiveRequestError", () => {
  it("keeps the generic message and its own stack", () => {
    const original = Object.assign(new Error("echoed canary-token"), { name: "canary-token" });

    const error = new SecretSensitiveRequestError(original, facts);

    expect(error.name).toBe("Error");
    expect(error.message).toBe("Secret-sensitive request failed");
    expect(error.stack).not.toContain("canary-token");
    expect(error).not.toHaveProperty("cause");
    expect(JSON.stringify(error.diagnostics)).not.toContain("canary-token");
  });

  it("records the route family, method, status, kind and route definition", () => {
    const error = new SecretSensitiveRequestError(new HttpError(503, "provider said canary-token"), facts);

    expect(error.diagnostics).toMatchObject({
      routeFamily: "chat_endpoint_setup",
      method: "POST",
      status: 503,
      errorKind: "http_error",
      errnoCode: null,
      databaseErrorCode: null,
      routePattern: "/:id/setup",
    });
  });

  it.each([
    [new TypeError("x"), "type_error"],
    [new RangeError("x"), "range_error"],
    [new ReferenceError("x"), "reference_error"],
    [new SyntaxError("x"), "syntax_error"],
    [new Error("x"), "error"],
    ["thrown string", "non_error"],
  ])("labels %s as %s", (original, kind) => {
    expect(new SecretSensitiveRequestError(original, facts).diagnostics.errorKind).toBe(kind);
  });

  it("uses closed or code-shaped values and drops everything else", () => {
    const original = Object.assign(new Error("x"), { code: "canary-token" });
    const error = new SecretSensitiveRequestError(original, {
      routeFamily: "provider_webhook",
      method: "canary-token",
      routePath: /canary-token/,
    });

    expect(error.diagnostics).toMatchObject({
      method: "other",
      status: 500,
      errnoCode: null,
      databaseErrorCode: null,
      routePattern: null,
    });
    expect(new SecretSensitiveRequestError(new Error("x"), { ...facts, routePath: "/:id?token=canary-token" })
      .diagnostics.routePattern).toBeNull();
  });

  it("reads errno and SQLSTATE codes from own data properties in the cause chain", () => {
    const database = Object.assign(new Error("duplicate key canary-token"), { code: "23505" });
    const network = Object.assign(new Error("connect failed", { cause: database }), { code: "ECONNREFUSED" });
    const wrapper = new Error("wrapped", { cause: network });

    expect(new SecretSensitiveRequestError(wrapper, facts).diagnostics).toMatchObject({
      errnoCode: "ECONNREFUSED",
      databaseErrorCode: "23505",
    });

    const getterCode = new Error("x");
    Object.defineProperty(getterCode, "code", { get: () => "ECONNRESET" });
    expect(new SecretSensitiveRequestError(getterCode, facts).diagnostics.errnoCode).toBeNull();
  });

  it("keeps well-formed original stack frames and drops the message and injected lines", () => {
    const original = new Error("provider echoed canary-token\nsecond message line canary-token");
    original.stack = [
      "Error: provider echoed canary-token",
      "second message line canary-token",
      "    at SlackSetup.verify (/app/server/dist-runtime/server.mjs:120:7)",
      "    at async Promise.all (index 0)",
      "    at canary-token (https://example.test/?token=canary-token:1:2)",
      "    at /app/node_modules/.pnpm/router@2.2.0/node_modules/router/lib/layer.js:152:17",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
    ].join("\n");

    expect(new SecretSensitiveRequestError(original, facts).diagnostics.originFrames).toEqual([
      "at SlackSetup.verify (/app/server/dist-runtime/server.mjs:120:7)",
      "at /app/node_modules/.pnpm/router@2.2.0/node_modules/router/lib/layer.js:152:17",
      "at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
    ]);
  });

  it("drops frame-shaped lines inside a multiline message", () => {
    const original = Object.assign(
      new Error("provider failed\n    at canaryToken (/app/a.js:1:1)\n    at /canary-token/b.js:2:2"),
      { name: "ProviderError" },
    );

    const frames = new SecretSensitiveRequestError(original, facts).diagnostics.originFrames;

    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]).toContain("secret-sensitive-request-error.test.ts");
    expect(JSON.stringify(frames)).not.toMatch(/canary/i);
  });

  it("keeps no frame when the message header cannot be identified", () => {
    const changed = new Error("first canary-token\n    at canaryToken (/app/a.js:1:1)");
    void changed.stack;
    changed.message = "replaced";
    const replaced = new Error("x");
    replaced.stack = "    at canaryToken (/app/a.js:1:1)\n    at f (/app/b.js:2:2)";
    const getterName = new Error("x");
    Object.defineProperty(getterName, "name", { get: () => "Error" });

    for (const original of [changed, replaced, getterName]) {
      expect(new SecretSensitiveRequestError(original, facts).diagnostics.originFrames).toEqual([]);
    }
  });

  it("keeps frames whose paths contain spaces or Windows drives", () => {
    const original = new Error("x");
    original.stack = [
      "Error: x",
      "    at verify (/home/Jane Doe/paperclip/server.js:10:2)",
      "    at C:\\Users\\Jane Doe\\paperclip\\server\\dist\\index.js:3:4",
      "    at Layer.handle (file:///C:/Users/Jane%20Doe/paperclip/layer.js:5:6)",
      "    at Router.handle (\\\\build-host\\share\\router.js:7:8)",
    ].join("\n");

    expect(new SecretSensitiveRequestError(original, facts).diagnostics.originFrames).toEqual([
      "at verify (/home/Jane Doe/paperclip/server.js:10:2)",
      "at C:\\Users\\Jane Doe\\paperclip\\server\\dist\\index.js:3:4",
      "at Layer.handle (file:///C:/Users/Jane%20Doe/paperclip/layer.js:5:6)",
      "at Router.handle (\\\\build-host\\share\\router.js:7:8)",
    ]);
  });

  it("caps origin frames", () => {
    const original = new Error("x");
    original.stack = ["Error: x", ...Array.from({ length: 20 }, (_, i) => `    at f${i} (/app/a.js:${i + 1}:1)`)].join("\n");

    expect(new SecretSensitiveRequestError(original, facts).diagnostics.originFrames).toHaveLength(8);
  });
});

describe("secretSensitiveRouteFamily", () => {
  it("names the policy branch with a fixed label", () => {
    for (const [method, url, family] of [
      ["POST", "/api/chat-webhooks/endpoint-1/slack", "provider_webhook"],
      ["GET", "/api/muse/v1/commands", "muse"],
      ["GET", "/mcp/files/file-1", "mcp_files"],
      ["POST", "/api/companies/company/agent-commentary", "agent_commentary"],
      ["PUT", "/api/companies/company/observability", "agent_observability"],
      ["POST", "/MCP/RUNNER/call", "mcp_runner"],
      ["POST", "/api/companies/company/agents/agent/avatar", "agent_avatar"],
      ["GET", "/api/chat-slack/oauth/callback?code=private", "chat_slack_oauth"],
      ["POST", "/api/chat-endpoints/id/slack/install", "chat_endpoint_slack"],
      ["POST", "/api/companies/company/voice-sessions", "voice_sessions"],
      ["POST", "/mcp/oauth/token", "mcp_oauth"],
      ["POST", "/api/mcp/tools", "api_mcp"],
      ["POST", "/api/chat-endpoints/id/setup-secret", "chat_endpoint_setup"],
    ] as const) {
      expect(secretSensitiveRouteFamily(method, url)).toBe(family);
      expect(isSecretSensitiveHttpRequest(method, url)).toBe(true);
    }
  });

  it("returns null wherever the request is not secret-sensitive", () => {
    for (const [method, url] of [
      ["GET", "/api/chat-endpoints/id/setup"],
      ["POST", "/api/chat-endpoints/id/test"],
      ["GET", "/api/mcp/tools"],
      [undefined, "/api/mcp/tools"],
      ["POST", undefined],
    ] as const) {
      expect(secretSensitiveRouteFamily(method, url)).toBeNull();
      expect(isSecretSensitiveHttpRequest(method, url)).toBe(false);
    }
  });
});

describe("secret-sensitive error reporter handoff", () => {
  afterEach(async () => {
    const { registerServerErrorReporter } = await import("../error-reporter.js");
    registerServerErrorReporter(null);
  });

  it("reports where the request failed without its private values", async () => {
    const { registerServerErrorReporter } = await import("../error-reporter.js");
    const { errorHandler } = await import("../middleware/error-handler.js");
    const { HttpError: FreshHttpError } = await import("../errors.js");
    const captureException = vi.fn();
    registerServerErrorReporter({ captureException });

    const app = express();
    app.use(express.json());
    app.put("/api/companies/:companyId/observability", () => {
      const database = Object.assign(new Error("duplicate canary-api-key"), { code: "23505" });
      throw Object.assign(new TypeError("provider echoed canary-api-key", { cause: database }), {
        name: "canary-api-key",
        code: "ECONNREFUSED",
      });
    });
    app.post("/api/chat-endpoints/:id/setup", () => {
      throw new FreshHttpError(503, "provider echoed canary-api-key", { token: "canary-api-key" });
    });
    app.use(errorHandler);

    const res = await request(app)
      .put("/api/companies/company-1/observability?token=canary-api-key")
      .send({ credentials: { apiKey: "canary-api-key" } });
    const setupRes = await request(app).post("/api/chat-endpoints/endpoint-1/setup").send({ botToken: "canary-api-key" });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    expect(setupRes.status).toBe(503);
    expect(setupRes.body).toEqual({ error: "Internal server error" });
    expect(captureException).toHaveBeenCalledTimes(2);
    const [reported] = captureException.mock.calls[0] as [SecretSensitiveRequestError];
    expect(reported).toBeInstanceOf(SecretSensitiveRequestError);
    expect(reported).toMatchObject({ name: "Error", message: "Secret-sensitive request failed" });
    expect(reported.diagnostics).toMatchObject({
      routeFamily: "agent_observability",
      method: "PUT",
      status: 500,
      errorKind: "type_error",
      errnoCode: "ECONNREFUSED",
      databaseErrorCode: "23505",
      routePattern: "/api/companies/:companyId/observability",
    });
    expect(reported.diagnostics.originFrames.some((frame) => frame.includes("secret-sensitive-request-error.test.ts"))).toBe(true);
    const [secondReported] = captureException.mock.calls[1] as [SecretSensitiveRequestError];
    expect(secondReported).toBeInstanceOf(SecretSensitiveRequestError);
    expect(secondReported.diagnostics).toMatchObject({
      routeFamily: "chat_endpoint_setup",
      method: "POST",
      status: 503,
      errorKind: "http_error",
      routePattern: "/api/chat-endpoints/:id/setup",
    });
    expect(JSON.stringify(captureException.mock.calls)).not.toContain("canary-api-key");
    expect(String(reported.stack)).not.toContain("canary-api-key");
  });
});
