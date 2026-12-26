import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { SecretProviderClientError, type SecretProviderClientErrorCode } from "../secrets/types.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

const RAW_PROVIDER_TEXT = "AccessDeniedException: User arn:aws:iam::123456789012:user/runtime is not authorized";

function providerError(code: SecretProviderClientErrorCode, message: string) {
  return new SecretProviderClientError({
    code,
    provider: "aws_secrets_manager",
    operation: "secret.resolve",
    message,
    rawMessage: RAW_PROVIDER_TEXT,
  });
}

function createApp(error: unknown) {
  const app = express();
  app.get("/agents/agent-1/skills", async () => { throw error; });
  app.use(errorHandler);
  return app;
}

describe("errorHandler with secret provider client errors", () => {
  beforeEach(() => captureExceptionMock.mockReset());

  it("answers a provider vault access denial with 403 and its safe message, without a crash report", async () => {
    // PAPERCLIP-BACKEND-BN: a runtime secret read against an AWS provider vault
    // whose IAM policy denied access reached this handler as a raw provider
    // error, answering 500 with a crash report on every agent page load.
    const res = await request(createApp(providerError(
      "access_denied",
      "AWS Secrets Manager denied the request. Check IAM permissions for this provider vault.",
    ))).get("/agents/agent-1/skills");

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: "AWS Secrets Manager denied the request. Check IAM permissions for this provider vault.",
      code: "access_denied",
    });
    expect(JSON.stringify(res.body)).not.toContain("arn:aws");
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("answers other client-side provider refusals with their own status", async () => {
    const missing = await request(createApp(providerError(
      "not_found",
      "AWS Secrets Manager could not find the requested secret.",
    ))).get("/agents/agent-1/skills");
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("not_found");

    const throttled = await request(createApp(providerError(
      "throttled",
      "AWS Secrets Manager throttled the request. Wait and try again.",
    ))).get("/agents/agent-1/skills");
    expect(throttled.status).toBe(429);
    expect(throttled.body.code).toBe("throttled");

    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("keeps provider failures with a 5xx status on the crash path without exposing their text", async () => {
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
});
