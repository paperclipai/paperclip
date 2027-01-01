import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { awsSecretsManagerProvider } from "../secrets/aws-secrets-manager-provider.js";
import { SecretProviderClientError } from "../secrets/types.js";
import { secretService } from "../services/secrets.js";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("../error-reporter.js", () => ({ reportServerError: captureExceptionMock }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));

const RAW_NETWORK_TEXT = "fetch failed: connect ETIMEDOUT 198.51.100.7:443";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

function createApp() {
  // Discovery preview reads no rows, so the service needs no database here.
  const svc = secretService({} as never);
  const app = express();
  app.post("/discovery/preview", async (_req, res, next) => {
    try {
      res.json(await svc.previewProviderConfigDiscovery(COMPANY_ID, {
        provider: "aws_secrets_manager",
        config: { region: "us-east-1" },
      }));
    } catch (error) {
      next(error);
    }
  });
  app.use(errorHandler);
  return app;
}

function rejectDiscovery(error: SecretProviderClientError) {
  vi.spyOn(awsSecretsManagerProvider, "discoverProviderConfigs").mockRejectedValueOnce(error);
}

describe("remote secret provider HTTP errors", () => {
  beforeEach(() => captureExceptionMock.mockReset());
  afterEach(() => vi.restoreAllMocks());

  it("answers an unreachable AWS Secrets Manager vault with 503 and no crash report", async () => {
    // PAPERCLIP-BACKEND-BQ: discovery preview could not reach the AWS region.
    // The service wrapped the provider error in a 503 HttpError, and the
    // error handler reported that provider outage to Sentry as a crash.
    rejectDiscovery(new SecretProviderClientError({
      code: "provider_unavailable",
      provider: "aws_secrets_manager",
      operation: "discoverProviderConfigs",
      message: "AWS Secrets Manager is unavailable right now.",
      rawMessage: RAW_NETWORK_TEXT,
      cause: new TypeError("fetch failed"),
    }));

    const res = await request(createApp()).post("/discovery/preview");

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      error: "AWS Secrets Manager is unavailable right now.",
      code: "provider_unavailable",
    });
    expect(JSON.stringify(res.body)).not.toContain("ETIMEDOUT");
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("keeps an unclassified AWS provider failure on the crash path", async () => {
    rejectDiscovery(new SecretProviderClientError({
      code: "provider_error",
      provider: "aws_secrets_manager",
      operation: "discoverProviderConfigs",
      message: "AWS Secrets Manager request failed.",
      rawMessage: "InternalFailure: something broke",
    }));

    const res = await request(createApp()).post("/discovery/preview");

    expect(res.status).toBe(502);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it("does not treat another provider's unavailable code as a remote vault outage", async () => {
    // Local key I/O uses the same code, but it is a server fault.
    rejectDiscovery(new SecretProviderClientError({
      code: "provider_unavailable",
      provider: "local_encrypted",
      operation: "discoverProviderConfigs",
      message: "Local secret key is unavailable.",
    }));

    const res = await request(createApp()).post("/discovery/preview");

    expect(res.status).toBe(503);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});
