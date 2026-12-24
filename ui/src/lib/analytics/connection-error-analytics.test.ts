import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import {
  captureClientOnlyConnectionError,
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

  it("emits normalized connection.error payloads and redacts private plugin slugs to custom", () => {
    const sent: unknown[] = [];
    setConnectionErrorTelemetrySenderForTest((payload) => sent.push(payload));

    captureConnectionError({
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "tool",
      connectorKey: "plugin:acme.private-crm",
      authMethod: "oauth",
      stage: "start",
      flow: "connections",
      errorCode: "network_error",
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "tool",
      connectorKey: "custom",
      authMethod: "oauth",
      stage: "start",
      flow: "connections",
      errorCode: "network_error",
      source: "client",
    });
  });

  it("suppresses client copies of server-recorded ApiError failures and emits network errors", () => {
    const sent: unknown[] = [];
    setConnectionErrorTelemetrySenderForTest((payload) => sent.push(payload));

    captureClientOnlyConnectionError(new ApiError("Server failed", 500, null), {
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "start",
      flow: "new_agent",
    });
    expect(sent).toHaveLength(0);

    captureClientOnlyConnectionError(new TypeError("Failed to fetch"), {
      companyId: "11111111-1111-4111-8111-111111111111",
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "start",
      flow: "new_agent",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      errorCode: "network_error",
      source: "client",
    });
  });

  it("emits connection.error for onboarding environment_test_failed without double-counting server-recorded failures", () => {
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
    expect(connectionErrors).toHaveLength(0);

    captureOnboardingStepFailed({
      companyId: "11111111-1111-4111-8111-111111111111",
      step: "connect_model",
      reason: "environment_test_failed",
      provider: "anthropic",
      adapterType: "claude_local",
      method: "subscription",
    });
    expect(onboardingEvents).toHaveLength(2);
    expect(connectionErrors).toHaveLength(1);
    expect(connectionErrors[0]).toMatchObject({
      connectorKind: "ai_model",
      connectorKey: "anthropic",
      adapterType: "claude_local",
      authMethod: "setup_token",
      stage: "verify",
      flow: "onboarding",
      errorCode: "environment_test_failed",
      source: "client",
    });
  });
});
