import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import {
  captureConnectionError,
  classifyClientConnectionError,
  resetConnectionErrorTelemetryForTest,
  setConnectionErrorTelemetrySenderForTest,
} from "./connection-error-analytics";
import {
  captureOnboardingStepFailed,
  resetOnboardingTelemetryForTest,
  setOnboardingTelemetrySenderForTest,
} from "./onboarding-analytics";

describe("connection-error-analytics", () => {
  afterEach(() => {
    resetConnectionErrorTelemetryForTest();
    resetOnboardingTelemetryForTest();
    vi.restoreAllMocks();
  });

  it("classifies ApiError status, typed code, and providerError without leaking free-form messages", () => {
    const err = new ApiError("Secret error message sk-ant-123", 422, {
      details: { code: "oauth_authorization_denied", providerError: "access_denied" },
    });
    expect(classifyClientConnectionError(err)).toEqual({
      errorCode: "oauth_authorization_denied",
      providerError: "access_denied",
      httpStatus: 422,
    });

    const plainApiErr = new ApiError("Bad gateway", 502, null);
    expect(classifyClientConnectionError(plainApiErr)).toEqual({
      errorCode: "http_502",
      httpStatus: 502,
    });

    expect(classifyClientConnectionError(new TypeError("Failed to fetch"))).toEqual({
      errorCode: "network_error",
    });
  });

  it("emits normalized connection.error payloads", () => {
    const sent: unknown[] = [];
    setConnectionErrorTelemetrySenderForTest((payload) => sent.push(payload));

    captureConnectionError({
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "ai_model",
      connectorKey: "Anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "callback",
      flow: "new_agent",
      errorCode: "setup_token_failed",
      httpStatus: 500,
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "callback",
      flow: "new_agent",
      errorCode: "setup_token_failed",
      httpStatus: 500,
      source: "client",
    });
  });

  it("also emits connection.error when onboarding connect_model step fails", () => {
    const onboardingEvents: unknown[] = [];
    const connectionErrors: unknown[] = [];
    setOnboardingTelemetrySenderForTest((payload) => onboardingEvents.push(payload));
    setConnectionErrorTelemetrySenderForTest((payload) => connectionErrors.push(payload));

    captureOnboardingStepFailed({
      companyId: "11111111-1111-4111-8111-111111111111",
      step: "connect_model",
      reason: "subscription_login_failed",
      provider: "anthropic",
      adapterType: "claude_local",
      method: "subscription",
    });

    expect(onboardingEvents).toHaveLength(1);
    expect(connectionErrors).toHaveLength(1);
    expect(connectionErrors[0]).toMatchObject({
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "callback",
      flow: "onboarding",
      errorCode: "subscription_login_failed",
      source: "client",
    });
  });
});
