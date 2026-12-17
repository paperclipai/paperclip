import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { SecretProviderClientError } from "../secrets/types.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../sentry.js", () => ({ captureException: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

const RAW_NETWORK_TEXT = "fetch failed: connect ETIMEDOUT 198.51.100.7:443";

function createApp(error: unknown) {
  const app = express();
  app.get("/agents/agent-1/skills", async () => { throw error; });
  app.use(errorHandler);
  return app;
}

describe("errorHandler with an unreachable secret provider vault", () => {
  beforeEach(() => captureExceptionMock.mockReset());

  it("answers an unreachable AWS Secrets Manager vault with 503 and its safe message, without a crash report", async () => {
    // PAPERCLIP-BACKEND-BP: a runtime secret read could not connect to the
    // company's AWS Secrets Manager region (every endpoint address timed out).
    // The classified provider error reached this handler raw, answering 500
    // with a crash report for the provider's outage.
    const res = await request(createApp(new SecretProviderClientError({
      code: "provider_unavailable",
      provider: "aws_secrets_manager",
      operation: "secret.resolve",
      message: "AWS Secrets Manager is unavailable right now.",
      rawMessage: RAW_NETWORK_TEXT,
      cause: new TypeError("fetch failed"),
    }))).get("/agents/agent-1/skills");

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.body).toEqual({
      error: "AWS Secrets Manager is unavailable right now.",
      code: "secret_provider_unavailable",
    });
    expect(JSON.stringify(res.body)).not.toContain("ETIMEDOUT");
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("keeps an unavailable local encrypted provider on the crash path without exposing its text", async () => {
    // Local key I/O failures are server faults and carry raw text.
    const res = await request(createApp(new SecretProviderClientError({
      code: "provider_unavailable",
      provider: "local_encrypted",
      operation: "resolveVersion",
      message: "EACCES: permission denied, open '/srv/paperclip/master.key'",
    }))).get("/agents/agent-1/skills");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an unclassified AWS provider failure on the crash path", async () => {
    const res = await request(createApp(new SecretProviderClientError({
      code: "provider_error",
      provider: "aws_secrets_manager",
      operation: "secret.resolve",
      message: "AWS Secrets Manager request failed.",
      rawMessage: "InternalFailure: something broke",
    }))).get("/agents/agent-1/skills");

    expect(res.status).toBe(500);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});
