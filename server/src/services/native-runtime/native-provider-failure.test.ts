import { describe, expect, it } from "vitest";
import type { PrpEvent, PrpTerminalState } from "../../vendor/paperclip-runner/index.js";
import { antigravityModelRefusalMessage } from "@paperclipai/shared";
import { createNativeProviderFailureObservation, nativeAcceptedResultOutlivesProviderFailure, nativeAttemptProviderFailure, nativeProviderUsageLimitFromEvent, NATIVE_MODEL_NOT_FOUND_DIAGNOSTIC, NATIVE_MODEL_REJECTION_DIAGNOSTIC, NATIVE_MODEL_REJECTION_MESSAGE, NATIVE_PROVIDER_OVERLOADED_MESSAGE, readNativeTurnFailureDiagnostic } from "./native-provider-failure.js";
import { deriveNativeAcceptedOutcome } from "./native-accepted-outcome.js";

const model = "test-model";
const response = {
  type: "error", status: 400,
  error: { type: "invalid_request_error", message: `The '${model}' model is not supported when using Codex with a ChatGPT account.` },
};
const event: PrpEvent = {
  schema: "paperclip.prp.event.v1", runId: "run", normalizedSessionId: "session", turnId: "turn",
  sourceInstanceId: "runner", sourceEventId: "failure", sourceSeq: 1, sourceKind: "runner",
  eventType: "turn.failed", schemaVersion: 1, priority: 0, emittedAt: "2026-01-01T00:00:00.000Z",
  payload: { status: "failed", error: { message: JSON.stringify(response), codexErrorInfo: "other" } },
};
const terminal: PrpTerminalState = {
  schema: "paperclip.prp.terminal.v1", turnTerminalState: "failed", runTerminalState: "failed", reportedWorkDisposition: "blocked",
};
const observation = () => createNativeProviderFailureObservation({ kind: "codex", model });

describe("native provider failure observation", () => {
  it.each([
    [{ kind: "acpx", agent: "claude" }, { message: "Prompt is too long" }],
    [{ kind: "codex" }, { code: "input_too_large", message: "Invalid input" }],
  ])("classifies a committed input rejection for $kind", (provider, error) => {
    const observed = createNativeProviderFailureObservation(provider);
    const failed = { ...event, payload: { status: "failed", error } };
    observed.observe({ ...failed, sourceKind: "control_plane" });
    observed.observe({ ...failed, payload: { ...failed.payload, recoverable: true } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
    observed.observe(failed);
    expect(observed.forTerminal("turn", terminal)).toMatchObject({
      errorCode: "provider_input_limit_exceeded",
    });
    expect(observed.forTerminal("other-turn", terminal)).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
  });

  it.each(["acpx", "codex", "opencode"])("retains a typed explanation for %s without granting recovery authority", kind => {
    const observed = createNativeProviderFailureObservation({ kind });
    const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "new-provider", phase: "turn",
      category: "unknown", message: "An unfamiliar provider rejection.", retryability: "unknown" };
    const failed = { ...event, payload: { status: "failed", error: { providerFailure } } };
    observed.observe({ ...failed, sourceKind: "control_plane" });
    expect(observed.providerFailureForTerminal("turn", terminal)).toBeNull();
    observed.observe(failed);
    expect(observed.providerFailureForTerminal("turn", terminal)).toEqual(providerFailure);
    expect(observed.forTerminal("turn", terminal)).toBeNull();
    expect(observed.providerFailureForTerminal("other-turn", terminal)).toBeNull();
    expect(observed.providerFailureForTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
  });
  it.each(["opencode", "codex"])("classifies an action-required model_unavailable failure from %s as a model rejection", kind => {
    const observed = createNativeProviderFailureObservation({ kind });
    const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "openrouter", phase: "turn",
      category: "model_unavailable", message: "vendor/private-model is not a valid model ID", retryability: "requires_action", httpStatus: 400 };
    observed.observe({ ...event, payload: { status: "failed", error: { providerFailure } } });
    const result = observed.forTerminal("turn", terminal);
    expect(result).toMatchObject({ errorCode: "native_provider_model_rejected", errorMessage: NATIVE_MODEL_REJECTION_MESSAGE });
    expect(JSON.stringify(result)).not.toContain("private-model");
    // A closed diagnostic only, and the classified turn is not also reported as unclassified.
    expect(result?.diagnostic).toEqual(expect.objectContaining({ provider: kind }));
    expect(JSON.stringify(result?.diagnostic)).not.toContain("not a valid model");
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toBeNull();
    expect(observed.forTerminal("other-turn", terminal)).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
  });
  it.each(["transient", "unknown"])("does not treat a %s model_unavailable failure as a model rejection", retryability => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode" });
    observed.observe({ ...event, payload: { status: "failed", error: { providerFailure: { schema: "paperclip.provider-failure.v1", provider: "openrouter", phase: "turn", category: "model_unavailable", message: "busy", retryability } } } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
  });
  it("classifies the API-key 404 for the configured model as a model rejection (codex 0.160.0 shape)", () => {
    const apiKeyFailure = (message: string, info: unknown = { httpConnectionFailed: { httpStatusCode: 404 } }) => ({ ...event, payload: { status: "failed", error: {
      message, codexErrorInfo: info, additionalDetails: null, misalignment: null } } });
    const real = `unexpected status 404 Not Found: The model \`${model}\` does not exist or you do not have access to it., url: https://api.openai.com/v1/responses, cf-ray: a5833f01da2716ce-IAH, request id: req_584e320775c34b2c9c6d98af40e0ea3d`;
    const observed = observation();
    observed.observe(apiKeyFailure(real));
    const result = observed.forTerminal("turn", terminal);
    expect(result).toEqual({ errorCode: "native_provider_model_rejected", errorMessage: NATIVE_MODEL_REJECTION_MESSAGE, diagnostic: NATIVE_MODEL_NOT_FOUND_DIAGNOSTIC });
    expect(JSON.stringify(result)).not.toContain(model);
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toBeNull();
    expect(observed.forTerminal("other-turn", terminal)).toBeNull();
    // Another model's 404, another status, or a retryable turn is not this rejection.
    for (const [message, info, recoverable] of [
      [real.replace(model, "other-model"), undefined, false],
      [real, { httpConnectionFailed: { httpStatusCode: 500 } }, false],
      [real, "other", false],
      // Codex reports its retried 404s with this kind and willRetry; they never end the turn.
      [real, { responseStreamDisconnected: { httpStatusCode: 404 } }, false],
      [real, undefined, true],
    ] as const) {
      const other = observation();
      const failed = apiKeyFailure(message, info);
      other.observe(recoverable ? { ...failed, payload: { ...failed.payload, recoverable: true } } : failed);
      expect(other.forTerminal("turn", terminal)).toBeNull();
    }
  });
  it("surfaces a structured capacity failure without copying arbitrary provider text", () => {
    const observed = createNativeProviderFailureObservation({ kind: "codex" });
    observed.observe({ ...event, payload: { status: "failed", error: { codexErrorInfo: "serverOverloaded", message: "Private arbitrary response" } } });
    expect(observed.forTerminal("turn", terminal)).toEqual({ errorCode: "native_provider_overloaded", errorMessage: NATIVE_PROVIDER_OVERLOADED_MESSAGE, diagnostic: { provider: "codex", category: "server_overloaded" } });
    expect(observed.forTerminal("different-turn", terminal)).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
  });

  it.each(["usageLimitExceeded", "other", "unauthorized", undefined])("does not retry unrelated provider errors (%s)", (codexErrorInfo) => {
    const observed = observation();
    observed.observe({ ...event, payload: { status: "failed", error: { codexErrorInfo, message: NATIVE_PROVIDER_OVERLOADED_MESSAGE } } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
  });
  it("binds the structured rejection to the failed turn and emits no response or model text", () => {
    const observed = observation();
    observed.observe(event);
    observed.observe(event); // A byte-identical committed replay remains idempotent.
    const result = observed.forTerminal("turn", terminal);
    expect(result).toEqual({ errorCode: "native_provider_model_rejected", errorMessage: NATIVE_MODEL_REJECTION_MESSAGE, diagnostic: NATIVE_MODEL_REJECTION_DIAGNOSTIC });
    expect(JSON.stringify(result)).not.toContain(model);
    expect(JSON.stringify(result)).not.toContain("invalid_request_error");
    expect(observed.forTerminal("later-turn", terminal)).toBeNull();
    expect(observed.forTerminal(null, terminal)).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, turnTerminalState: "cancelled" })).toBeNull();
  });

  it.each([
    { ...event, sourceKind: "control_plane" as const },
    { ...event, eventType: "item.completed" as const },
    { ...event, eventType: "harness.diagnostic" as const },
    { ...event, turnId: undefined },
    { ...event, payload: { ...event.payload, status: "completed" } },
    { ...event, payload: { ...event.payload, recoverable: true } },
    { ...event, payload: { status: "failed", error: { message: JSON.stringify(response), recoverable: true } } },
  ])("ignores non-authoritative or retryable evidence %#", (unrelated) => {
    const observed = observation();
    observed.observe(unrelated);
    expect(observed.forTerminal("turn", terminal)).toBeNull();
  });

  it.each([
    response.error.message, "malformed JSON", " ".repeat(4_097),
    JSON.stringify({ ...response, status: 401 }),
    JSON.stringify({ ...response, status: "400" }),
    JSON.stringify({ ...response, type: "notice" }),
    JSON.stringify({ ...response, error: { ...response.error, type: "server_error" } }),
    JSON.stringify({ ...response, error: { ...response.error, message: "Private arbitrary provider text" } }),
    JSON.stringify({ ...response, error: { ...response.error, message: response.error.message + " Private suffix" } }),
    JSON.stringify({ ...response, error: { ...response.error, message: response.error.message.replace(model, "another-model") } }),
    JSON.stringify([response]), "null",
  ])("leaves unknown failures unchanged %#", (message) => {
    const observed = observation();
    observed.observe({ ...event, payload: { status: "failed", error: { message } } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
  });

  it.each([
    [{ codexErrorInfo: "contextWindowExceeded", message: "Private provider text" }, { codexErrorInfo: "contextWindowExceeded" }],
    [{ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } }, message: "Private" }, { codexErrorInfo: "responseStreamDisconnected", httpStatus: 502 }],
    [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: "502" } } }, { codexErrorInfo: "httpConnectionFailed" }],
    [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 9_999 } } }, { codexErrorInfo: "httpConnectionFailed" }],
    [{ codexErrorInfo: "privateUnknownKind" }, { codexErrorInfo: "unrecognized" }],
    [{ codexErrorInfo: { privateUnknownKind: {} } }, { codexErrorInfo: "unrecognized" }],
    [{ codexErrorInfo: { other: {}, badRequest: {} } }, { codexErrorInfo: "unrecognized" }],
    [{ code: "provider_event_type_invalid", message: "Unknown canonical provider event type.", recoverable: false }, { codexErrorInfo: "absent", runnerFailureCode: "provider_event_type_invalid" }],
    [{ code: "Private Code With Spaces", message: "Private" }, { codexErrorInfo: "absent", runnerFailureCode: "unrecognized" }],
    [{ code: "private_prompt_slug", message: "Private" }, { codexErrorInfo: "absent", runnerFailureCode: "unrecognized" }],
    [{ code: 42, message: "Private" }, { codexErrorInfo: "absent" }],
    [{ message: NATIVE_PROVIDER_OVERLOADED_MESSAGE }, { codexErrorInfo: "absent" }],
  ])("describes an unclassified failed turn with closed vocabulary only %#", (error, expected) => {
    const observed = observation();
    observed.observe({ ...event, payload: { status: "failed", error } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({ provider: "codex", category: "turn_failed", ...expected });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private/i);
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
  });

  it("does not describe a classified, unfailed, or unrelated turn as unclassified", () => {
    const rejected = observation();
    rejected.observe(event);
    expect(rejected.unclassifiedTurnFailure("turn", terminal)).toBeNull();
    const overloaded = observation();
    overloaded.observe({ ...event, payload: { status: "failed", error: { codexErrorInfo: "serverOverloaded" } } });
    expect(overloaded.unclassifiedTurnFailure("turn", terminal)).toBeNull();
    const other = observation();
    other.observe({ ...event, payload: { status: "failed", error: { codexErrorInfo: "sandboxError" } } });
    expect(other.unclassifiedTurnFailure("later-turn", terminal)).toBeNull();
    expect(other.unclassifiedTurnFailure(null, terminal)).toBeNull();
    expect(other.unclassifiedTurnFailure("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();
    expect(other.unclassifiedTurnFailure("turn", { ...terminal, turnTerminalState: "cancelled" })).toBeNull();
    const claude = createNativeProviderFailureObservation({ kind: "claude", model });
    claude.observe({ ...event, payload: { status: "failed", error: { codexErrorInfo: "sandboxError" } } });
    expect(claude.unclassifiedTurnFailure("turn", terminal)).toBeNull();
  });

  it.each([
    null, [], "turn_failed",
    { provider: "codex", category: "turn_failed", codexErrorInfo: "private-kind" },
    { provider: "claude", category: "turn_failed", codexErrorInfo: "other" },
    { provider: "codex", category: "server_overloaded", codexErrorInfo: "other" },
  ])("rejects a persisted turn-failure diagnostic outside the vocabulary %#", (value) => {
    expect(readNativeTurnFailureDiagnostic(value)).toBeNull();
  });

  it("drops unbounded fields from a persisted turn-failure diagnostic", () => {
    expect(readNativeTurnFailureDiagnostic({
      provider: "codex", category: "turn_failed", codexErrorInfo: "badRequest", httpStatus: 1.5,
      runnerFailureCode: "private_prompt_slug", message: "private provider response",
    })).toEqual({ provider: "codex", category: "turn_failed", codexErrorInfo: "badRequest", runnerFailureCode: "unrecognized" });
  });

  it("names a lost OpenCode server without copying provider text", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", providerTerminalObserved: false, error: {
      code: "opencode_server_exited", message: "Private provider message",
      opencodeFailure: { kind: "server_exited", signal: "SIGKILL", connectionError: "ECONNREFUSED", detail: "private" },
    } } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_server_exited",
      streamFailure: "server_exited", signal: "SIGKILL", connectionError: "ECONNREFUSED",
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private/i);
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
  });

  it.each(["opencode_turn_stalled", "opencode_retry_stalled"] as const)(
    "preserves %s as a recognized OpenCode runner failure code",
    (code) => {
      const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
      observed.observe({
        ...event,
        payload: {
          status: "failed",
          providerTerminalObserved: false,
          error: { code, message: "OpenCode turn stalled with private details" },
        },
      });
      expect(observed.forTerminal("turn", terminal)).toBeNull();
      const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
      expect(diagnostic).toEqual({
        provider: "opencode",
        category: "turn_failed",
        runnerFailureCode: code,
      });
      expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
    },
  );

  it("still identifies an OpenCode turn that failed with no structured cause", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: null } });
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toEqual({ provider: "opencode", category: "turn_failed" });
    const providerError = createNativeProviderFailureObservation({ kind: "opencode", model });
    providerError.observe({ ...event, payload: { status: "failed", error: { code: "private_provider_code", name: "APIError" } } });
    expect(providerError.unclassifiedTurnFailure("turn", terminal)).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "unrecognized",
    });
  });

  it("drops values outside the OpenCode stream-failure vocabulary", () => {
    expect(readNativeTurnFailureDiagnostic({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_event_stream_lost",
      streamFailure: "connection_failed", connectionError: "EPRIVATE", exitCode: 300, signal: "private signal", httpStatus: 42,
    })).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_event_stream_lost", streamFailure: "connection_failed",
    });
    expect(readNativeTurnFailureDiagnostic({
      provider: "opencode", category: "turn_failed", streamFailure: "private", exitCode: 137,
    })).toEqual({ provider: "opencode", category: "turn_failed" });
    expect(readNativeTurnFailureDiagnostic({ provider: "opencode", category: "server_overloaded" })).toBeNull();
  });

  it("keeps the kernel memory evidence for a killed OpenCode server", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: {
      code: "opencode_server_exited",
      opencodeFailure: { kind: "server_exited", signal: "SIGKILL", memoryKill: "observed",
        memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000 },
    } } });
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_server_exited",
      streamFailure: "server_exited", signal: "SIGKILL", memoryKill: "observed",
      memoryLimitBytes: 8_589_934_592, memoryPeakBytes: 8_400_000_000,
    });
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
    const base = { provider: "opencode", category: "turn_failed", streamFailure: "server_exited" };
    expect(readNativeTurnFailureDiagnostic({ ...base, memoryKill: "private text", memoryLimitBytes: -1,
      memoryPeakBytes: "8000" })).toEqual(base);
  });

  it("keeps the memory attribution sample for a killed OpenCode server", () => {
    const attribution = {
      opencodeRssBytes: 7_168_000_000, opencodePeakRssBytes: 7_680_000_000,
      cgroupAnonBytes: 7_600_000_000, cgroupShmemBytes: 0, cgroupFileBytes: 500_000_000,
      largestProcessName: "node", largestProcessRssBytes: 307_200_000, memorySampleAgeMs: 750,
    };
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: {
      code: "opencode_server_exited",
      opencodeFailure: { kind: "server_exited", signal: "SIGKILL", memoryKill: "observed", ...attribution },
    } } });
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_server_exited",
      streamFailure: "server_exited", signal: "SIGKILL", memoryKill: "observed", ...attribution,
    });
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
    const base = { provider: "opencode", category: "turn_failed", streamFailure: "server_exited" };
    expect(readNativeTurnFailureDiagnostic({ ...base, opencodeRssBytes: -1, cgroupAnonBytes: 1.5,
      largestProcessName: "/home/user/secret project", largestProcessRssBytes: "9", memorySampleAgeMs: null }))
      .toEqual(base);
  });

  it("keeps the model traffic counts for a killed OpenCode server", () => {
    const traffic = {
      providerRequests: 4, providerResponsesCompleted: 2, providerResponsesInterrupted: 1,
      providerRequestBytes: 120_000, providerResponseBytes: 9_000_000, providerInflightResponses: 1,
      providerInflightResponseBytes: 8_000_000, providerInflightMs: 46_500,
      providerInterruptedResponseBytes: 700_000, providerInterruptedMs: 3_000,
    };
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: {
      code: "opencode_server_exited",
      opencodeFailure: { kind: "server_exited", signal: "SIGKILL", memoryKill: "observed", ...traffic },
    } } });
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({
      provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_server_exited",
      streamFailure: "server_exited", signal: "SIGKILL", memoryKill: "observed", ...traffic,
    });
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
    const base = { provider: "opencode", category: "turn_failed", streamFailure: "server_exited" };
    expect(readNativeTurnFailureDiagnostic({ ...base, providerRequests: -1, providerResponseBytes: 2.5,
      providerInflightMs: "46500", providerRequestBytes: Number.MAX_VALUE, providerResponsesInterrupted: -2,
      providerInterruptedResponseBytes: 1.5, providerInterruptedMs: [] })).toEqual(base);
  });

  it("records only known signal names for a lost OpenCode server", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: {
      code: "opencode_server_exited", opencodeFailure: { kind: "server_exited", signal: "SIGPRIVATE" },
    } } });
    const expected = { provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_server_exited", streamFailure: "server_exited" };
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toEqual(expected);
    expect(readNativeTurnFailureDiagnostic({ ...expected, signal: "SIGPRIVATE" })).toEqual(expected);
    expect(readNativeTurnFailureDiagnostic({ ...expected, signal: "SIGTERM" })).toEqual({ ...expected, signal: "SIGTERM" });
  });

  it("records an OpenCode upstream provider failure's closed fields without its message or code", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "openrouter", phase: "turn",
      category: "unknown", message: "Private upstream explanation", providerCode: "private_provider_type",
      httpStatus: 502, retryability: "unknown" };
    observed.observe({ ...event, payload: { status: "failed", error: {
      name: "UnknownError", data: { message: "Private upstream body" }, providerFailure,
    } } });
    expect(observed.forTerminal("turn", terminal)).toBeNull();
    expect(observed.providerFailureForTerminal("turn", terminal)).toEqual(providerFailure);
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({
      provider: "opencode", category: "turn_failed",
      providerFailureCategory: "unknown", providerFailureRetryability: "unknown", httpStatus: 502,
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private/i);
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
    // A malformed provider failure adds nothing, and a persisted record keeps only known values.
    const malformed = createNativeProviderFailureObservation({ kind: "opencode", model });
    malformed.observe({ ...event, payload: { status: "failed", error: { providerFailure: { ...providerFailure, category: "private" } } } });
    expect(malformed.unclassifiedTurnFailure("turn", terminal)).toEqual({ provider: "opencode", category: "turn_failed" });
    expect(readNativeTurnFailureDiagnostic({ provider: "opencode", category: "turn_failed",
      providerFailureCategory: "private", providerFailureRetryability: "unknown", httpStatus: 502 }))
      .toEqual({ provider: "opencode", category: "turn_failed" });
    expect(readNativeTurnFailureDiagnostic({ provider: "opencode", category: "turn_failed",
      providerFailureCategory: "overloaded", providerFailureRetryability: "private", httpStatus: 42 }))
      .toEqual({ provider: "opencode", category: "turn_failed", providerFailureCategory: "overloaded" });
  });

  it("names the OpenCode empty-response failure the driver writes", () => {
    const observed = createNativeProviderFailureObservation({ kind: "opencode", model });
    observed.observe({ ...event, payload: { status: "failed", error: {
      code: "opencode_empty_response", message: "OpenCode ended the turn without a final response.", retryable: false,
    } } });
    const diagnostic = observed.unclassifiedTurnFailure("turn", terminal);
    expect(diagnostic).toEqual({ provider: "opencode", category: "turn_failed", runnerFailureCode: "opencode_empty_response" });
    expect(readNativeTurnFailureDiagnostic(diagnostic)).toEqual(diagnostic);
  });

  it.each([{ kind: "claude", model }, { kind: "codex" }, { kind: "codex", model: "other" }])(
    "does not apply a rejection to another selected provider/model (%j)", (provider) => {
      const observed = createNativeProviderFailureObservation(provider);
      observed.observe(event);
      expect(observed.forTerminal("turn", terminal)).toBeNull();
    },
  );
});

describe("provider rate-limit reset evidence", () => {
  const usageLimitFailure = {
    schema: "paperclip.provider-failure.v1", provider: "codex", phase: "turn",
    category: "rate_limit", message: "try again at 10:30 PM.", retryability: "transient",
  } as const;
  const failedTurn = { ...event, payload: { status: "failed", error: { providerFailure: usageLimitFailure } } };
  const rateLimitSnapshot = (overrides: Record<string, unknown> = {}) => ({
    schema: "paperclip.provider.rate_limits.v1",
    provider: "openai",
    windows: [
      { id: "codex.primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: "2026-01-10T04:30:00.000Z", status: null },
      { id: "codex.secondary", label: "Weekly", shortLabel: "7d", windowMinutes: 10080, usedPercent: 40, resetsAt: "2026-01-17T00:00:00.000Z", status: null },
    ],
    credits: null,
    limitReached: { windowId: "codex.primary", reason: "rate_limit_reached", resetsAt: "2026-01-10T04:30:00.000Z" },
    observedAt: "2026-01-10T03:00:00.000Z",
    ...overrides,
  });
  const notice = (snapshot: Record<string, unknown>, turnId: string | null = "turn", sourceSeq = 2): PrpEvent => {
    const { turnId: _fixtureTurn, ...unbound } = event;
    return {
    ...unbound,
    sourceEventId: `notice-${sourceSeq}`,
    sourceSeq,
    ...(turnId ? { turnId } : {}),
    eventType: "provider.notice.recorded",
    payload: {
      schema: "paperclip.provider.notice.v1",
      noticeId: `notice-${sourceSeq}`,
      severity: "warning",
      category: "provider.rate_limits",
      scope: "account",
      recoverable: true,
      userActionable: false,
      summary: "Codex rate limit reached",
      details: [{ name: "rateLimits", value: JSON.stringify(snapshot) }],
    },
  };
  };

  it("fills a missing retryAt from the same turn's structured reset, not the clock text", () => {
    const observed = observation();
    observed.observe(notice(rateLimitSnapshot()));
    observed.observe(failedTurn);
    expect(observed.providerFailureForTerminal("turn", terminal)).toEqual({
      ...usageLimitFailure, retryAt: "2026-01-10T04:30:00.000Z",
    });
  });

  it("keeps an explicit retryAt and ignores other turns' and non-limit failures", () => {
    const explicit = { ...usageLimitFailure, retryAt: "2026-01-10T05:00:00.000Z" };
    const withExplicit = createNativeProviderFailureObservation({ kind: "codex" });
    withExplicit.observe(notice(rateLimitSnapshot()));
    withExplicit.observe({ ...failedTurn, payload: { status: "failed", error: { providerFailure: explicit } } });
    expect(withExplicit.providerFailureForTerminal("turn", terminal)).toEqual(explicit);

    const otherTurn = observation();
    otherTurn.observe(notice(rateLimitSnapshot(), "other-turn"));
    otherTurn.observe(failedTurn);
    expect(otherTurn.providerFailureForTerminal("turn", terminal)).toEqual(usageLimitFailure);

    const nonLimit = observation();
    nonLimit.observe(notice(rateLimitSnapshot()));
    nonLimit.observe({ ...failedTurn, payload: { status: "failed", error: { providerFailure: { ...usageLimitFailure, category: "authentication" } } } });
    expect(nonLimit.providerFailureForTerminal("turn", terminal)).toMatchObject({ category: "authentication" });
    expect(nonLimit.providerFailureForTerminal("turn", terminal)).not.toHaveProperty("retryAt");
  });

  it("uses an unbound account notice and the latest exhausted window's reset", () => {
    const unbound = notice(rateLimitSnapshot({
      windows: [
        { id: "codex.primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: "2026-01-10T04:30:00.000Z", status: null },
        { id: "codex.secondary", label: "Weekly", shortLabel: "7d", windowMinutes: 10080, usedPercent: 100, resetsAt: "2026-01-12T00:00:00.000Z", status: null },
      ],
      limitReached: { windowId: "codex.secondary", reason: "rate_limit_reached", resetsAt: "2026-01-12T00:00:00.000Z" },
    }), null);
    expect(unbound).not.toHaveProperty("turnId");
    const observed = observation();
    observed.observe(unbound);
    observed.observe(failedTurn);
    expect(observed.providerFailureForTerminal("turn", terminal)).toMatchObject({ retryAt: "2026-01-12T00:00:00.000Z" });
  });

  it("adds nothing when the report names no live reset or a newer report clears it", () => {
    const noReset = observation();
    noReset.observe(notice(rateLimitSnapshot({
      windows: [{ id: "codex.primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: null, status: null }],
      limitReached: { windowId: "codex.primary", reason: "rate_limit_reached", resetsAt: null },
    })));
    noReset.observe(failedTurn);
    expect(noReset.providerFailureForTerminal("turn", terminal)).toEqual(usageLimitFailure);

    const cleared = observation();
    cleared.observe(notice(rateLimitSnapshot()));
    cleared.observe(notice(rateLimitSnapshot({
      windows: [{ id: "codex.primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent: 12, resetsAt: "2026-01-10T04:30:00.000Z", status: null }],
      limitReached: null,
      observedAt: "2026-01-10T03:30:00.000Z",
    }), "turn", 3));
    cleared.observe(failedTurn);
    expect(cleared.providerFailureForTerminal("turn", terminal)).toEqual(usageLimitFailure);
  });
});

describe("Google Antigravity provider failures", () => {
  const antigravity = (route?: "api_key" | "subscription", modelId = "gemini-4-neon-high") =>
    createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: modelId }, route ? { antigravityRoute: route } : {});
  const failed = (providerFailure: Record<string, unknown>): PrpEvent => ({ ...event, payload: { status: "failed", error: { providerFailure: {
    schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn", ...providerFailure } } } });
  const refused = failed({ category: "model_unavailable", message: "The selected model is not available for this connection.",
    providerCode: "antigravity_model_unavailable", httpStatus: 429, retryability: "requires_action" });

  it("names the refused model and the fix for an API key", () => {
    const observed = antigravity("api_key");
    observed.observe(refused);
    const result = observed.forTerminal("turn", terminal);
    expect(result).toMatchObject({ errorCode: "native_provider_model_rejected",
      errorMessage: antigravityModelRefusalMessage("gemini-4-neon-high", "api_key") });
    expect(result?.errorMessage).toContain("Gemini 4 Neon (High) is not available with this Gemini API key.");
    expect(result?.errorMessage).not.toMatch(/antigravity_model_unavailable|RESOURCE_EXHAUSTED|429/);
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toBeNull();
  });

  it("names the refused model and the fix for a Google sign-in", () => {
    const observed = antigravity("subscription", "gemini-3.8-flash-high");
    observed.observe(refused);
    expect(observed.forTerminal("turn", terminal)?.errorMessage)
      .toBe(antigravityModelRefusalMessage("gemini-3.8-flash-high", "subscription"));
  });

  it("keeps the shared message when the connection route is unknown (recovered after restart)", () => {
    const observed = antigravity();
    observed.observe(refused);
    expect(observed.forTerminal("turn", terminal)).toMatchObject({ errorCode: "native_provider_model_rejected", errorMessage: NATIVE_MODEL_REJECTION_MESSAGE });
  });

  it("takes the bounded capacity retry for a transient overload (503)", () => {
    const observed = antigravity("api_key");
    observed.observe(failed({ category: "overloaded", message: "This model is currently experiencing high demand.",
      providerCode: "UNAVAILABLE", httpStatus: 503, retryability: "transient" }));
    expect(observed.forTerminal("turn", terminal)).toEqual({ errorCode: "native_provider_overloaded",
      errorMessage: NATIVE_PROVIDER_OVERLOADED_MESSAGE, diagnostic: { provider: "antigravity", category: "server_overloaded" } });
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toBeNull();
  });

  it("leaves rate limits, quotas and rejected keys to their own plain-language paths", () => {
    for (const failure of [
      { category: "rate_limit", message: "Slow down", httpStatus: 429, retryAt: "2026-01-01T00:01:00.000Z", retryability: "transient" },
      { category: "quota_exhausted", message: "Quota exhausted", httpStatus: 429, retryability: "requires_action" },
      { category: "authentication", message: "API key not valid. Please pass a valid API key.", httpStatus: 400, retryability: "requires_action" },
    ]) {
      const observed = antigravity("api_key");
      const input = failed(failure);
      observed.observe(input);
      expect(observed.forTerminal("turn", terminal)).toBeNull();
      expect(observed.providerFailureForTerminal("turn", terminal)).toMatchObject({ category: failure.category, message: failure.message });
      expect(nativeProviderUsageLimitFromEvent(input)).toBe(failure.category !== "authentication");
    }
  });

  it("does not turn another ACPX harness's overload into an Antigravity capacity retry", () => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "claude", model: "m" });
    observed.observe(failed({ provider: "claude", category: "overloaded", message: "Overloaded", httpStatus: 529, retryability: "transient" }));
    expect(observed.forTerminal("turn", terminal)).toBeNull();
  });
});

describe("a usage limit followed by a later attempt error", () => {
  // Staging PAPERCLIP-BACKEND-6G: an Antigravity quota failed the turn, then the
  // post-turn agent-directory checkpoint met a busy lock. The run kept
  // native_provider_usage_limit but lost the typed failure and showed the lock error.
  const quota = {
    schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn", category: "quota_exhausted",
    message: "Google Antigravity reached its quota limit. Resets in 6h21m15s.",
    retryAt: "2026-12-12T21:51:59.159Z", retryability: "requires_action",
  };
  const busy = "Agent directory operation is already active";
  const quotaTurn = (providerFailure: Record<string, unknown>): PrpEvent =>
    ({ ...event, payload: { status: "failed", error: { code: "ANTIGRAVITY_PROVIDER_REFUSED", providerFailure } } });

  it("remembers the first typed usage limit a failed turn reported", () => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "m" });
    expect(observed.usageLimitFailure()).toBeNull();
    observed.observe({ ...quotaTurn(quota), sourceKind: "control_plane" });
    expect(observed.usageLimitFailure()).toBeNull();
    observed.observe(quotaTurn(quota));
    expect(observed.usageLimitFailure()).toEqual(quota);
    observed.observe({ ...quotaTurn({ ...quota, category: "rate_limit", message: "later" }), turnId: "turn-2" });
    expect(observed.usageLimitFailure()).toEqual(quota);
  });

  it("does not remember a failure that is not a usage limit", () => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "m" });
    observed.observe(quotaTurn({ ...quota, category: "authentication", message: "API key not valid." }));
    expect(observed.usageLimitFailure()).toBeNull();
  });

  it("keeps the observed limit and its message when the attempt ends on an error without one", () => {
    expect(nativeAttemptProviderFailure({
      sourceFailureCode: "native_provider_usage_limit", errorFailure: null, observedUsageLimit: quota as never, errorMessage: busy,
    })).toEqual({ providerFailure: quota, message: quota.message });
  });

  it("prefers the error's own provider failure and message", () => {
    const own = { ...quota, message: "Quota from the error" };
    expect(nativeAttemptProviderFailure({
      sourceFailureCode: "native_provider_usage_limit", errorFailure: own as never, observedUsageLimit: quota as never, errorMessage: "error text",
    })).toEqual({ providerFailure: own, message: "error text" });
  });

  it("leaves other failure codes and unobserved limits unchanged", () => {
    expect(nativeAttemptProviderFailure({
      sourceFailureCode: "native_session_interrupted", errorFailure: null, observedUsageLimit: quota as never, errorMessage: busy,
    })).toEqual({ providerFailure: null, message: busy });
    expect(nativeAttemptProviderFailure({
      sourceFailureCode: "native_provider_usage_limit", errorFailure: null, observedUsageLimit: null, errorMessage: busy,
    })).toEqual({ providerFailure: null, message: busy });
  });
});

describe("an accepted finish followed by a provider refusal", () => {
  const done: PrpTerminalState = { ...terminal, reportedWorkDisposition: "done" };
  const outlives = (providerFailure: Record<string, unknown>, end: PrpTerminalState = done) => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "gemini-3.8-flash-low" }, { antigravityRoute: "subscription" });
    observed.observe({ ...event, payload: { status: "failed", error: { providerFailure: {
      schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn", message: "No capacity available for model gemini-3.8-flash-low on the server", ...providerFailure } } } });
    return nativeAcceptedResultOutlivesProviderFailure({ terminal: end,
      providerFailure: observed.forTerminal("turn", end), providerExplanation: observed.providerFailureForTerminal("turn", end) });
  };

  it("keeps the finish after a transient capacity refusal or rate limit", () => {
    expect(outlives({ category: "overloaded", httpStatus: 503, providerCode: "UNAVAILABLE", retryability: "transient" })).toBe(true);
    expect(outlives({ category: "rate_limit", httpStatus: 429, retryability: "transient" })).toBe(true);
  });

  it("keeps real failures and unfinished work as failures", () => {
    expect(outlives({ category: "model_unavailable", providerCode: "antigravity_model_unavailable", retryability: "requires_action" })).toBe(false);
    expect(outlives({ category: "quota_exhausted", retryability: "requires_action" })).toBe(false);
    expect(outlives({ category: "authentication", retryability: "requires_action" })).toBe(false);
    expect(outlives({ category: "overloaded", retryability: "unknown" })).toBe(false);
    expect(outlives({ category: "timeout", retryability: "transient" })).toBe(false);
    // Only an accepted done report outlives the refusal; other reports keep the capacity retry.
    expect(outlives({ category: "overloaded", retryability: "transient" }, { ...done, reportedWorkDisposition: "needs_review" })).toBe(false);
    expect(outlives({ category: "overloaded", retryability: "transient" }, { ...done, runTerminalState: "cancelled", turnTerminalState: "cancelled" })).toBe(false);
  });

  it("preserves an accepted done finish when an ACPX trailing tool resolution is retired", () => {
    const observed = createNativeProviderFailureObservation(
      { kind: "acpx", agent: "antigravity", model: "gemini-3.8-flash-low" },
      { antigravityRoute: "subscription" },
    );
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        providerTerminalObserved: false,
        error: {
          code: "command_execution_failed",
          classification: "provider_tool_call_retired",
          message: "ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)",
          sidecarRejection: {
            command: "tool.resolve",
            code: "ACPX_TOOL_CALL_STALE",
            classification: "provider_tool_call_retired",
          },
          commandRejection: {
            command: "tool.resolve",
            classification: "provider_tool_call_retired",
          },
        },
      },
    });

    const providerFailure = observed.forTerminal("turn", done);
    expect(providerFailure).toMatchObject({
      errorCode: "provider_tool_call_retired",
      diagnostic: {
        provider: "acpx",
        category: "provider_tool_call_retired",
        agent: "antigravity",
      },
    });
    expect(observed.unclassifiedTurnFailure("turn", done)).toBeNull();

    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    })).toBe(true);

    const outcome = deriveNativeAcceptedOutcome({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    });
    expect(outcome).toMatchObject({
      schema: "paperclip.native-accepted-outcome.v1",
      runTerminalState: "succeeded",
      turnTerminalState: "completed",
      providerFailure: {
        provider: "acpx",
        category: "provider_tool_call_retired",
      },
    });

    // Unfinished work or cancelled state does not outlive the retired tool call
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: { ...done, reportedWorkDisposition: "needs_review" },
      providerFailure,
      providerExplanation: null,
    })).toBe(false);
    expect(deriveNativeAcceptedOutcome({
      terminal: { ...done, reportedWorkDisposition: "needs_review" },
      providerFailure,
      providerExplanation: null,
    })).toBeNull();
  });

  it("preserves an accepted done finish when an ACPX trailing tool resolution failure arrives via runner transport failure without structured rejection fields", () => {
    const observed = createNativeProviderFailureObservation(
      { kind: "acpx", agent: "antigravity", model: "gemini-3.8-flash-low" },
      { antigravityRoute: "subscription" },
    );
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        providerTerminalObserved: false,
        code: "acpx_provider_transport_failed",
        message: "failed to return semantic tool result to ACPX: ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)",
        error: {
          code: "acpx_provider_transport_failed",
          message: "failed to return semantic tool result to ACPX: ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)",
          recoverable: false,
        },
      },
    });

    const providerFailure = observed.forTerminal("turn", done);
    expect(providerFailure).toMatchObject({
      errorCode: "provider_tool_call_retired",
      errorMessage: "ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)",
      diagnostic: {
        provider: "acpx",
        category: "provider_tool_call_retired",
        agent: "antigravity",
        command: "tool.resolve",
      },
    });
    expect(observed.unclassifiedTurnFailure("turn", done)).toBeNull();

    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    })).toBe(true);

    const outcome = deriveNativeAcceptedOutcome({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    });
    expect(outcome).toMatchObject({
      schema: "paperclip.native-accepted-outcome.v1",
      runTerminalState: "succeeded",
      turnTerminalState: "completed",
      providerFailure: {
        provider: "acpx",
        category: "provider_tool_call_retired",
      },
    });
  });

  it("ignores spoofed retired tool rejections from provider-observed turn terminals", () => {
    const observed = createNativeProviderFailureObservation(
      { kind: "acpx", agent: "antigravity", model: "gemini-3.8-flash-low" },
      { antigravityRoute: "subscription" },
    );
    // When providerTerminalObserved !== false, the error originates from provider turn terminal
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        providerTerminalObserved: true,
        error: {
          code: "command_execution_failed",
          classification: "provider_tool_call_retired",
          message: "ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)",
          sidecarRejection: {
            command: "tool.resolve",
            code: "ACPX_TOOL_CALL_STALE",
            classification: "provider_tool_call_retired",
          },
          commandRejection: {
            command: "tool.resolve",
            classification: "provider_tool_call_retired",
          },
        },
      },
    });

    const providerFailure = observed.forTerminal("turn", done);
    expect(providerFailure).toBeNull();
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    })).toBe(false);
  });

  it("recognizes provider_tool_call_retired directly in nativeAcceptedResultOutlivesProviderFailure", () => {
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure: { errorCode: "provider_tool_call_retired" },
      providerExplanation: null,
    })).toBe(true);
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure: {
        errorCode: "command_execution_failed",
        diagnostic: { provider: "acpx", category: "provider_tool_call_retired" },
      },
      providerExplanation: null,
    })).toBe(true);
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure: {
        errorCode: "command_execution_failed",
        diagnostic: { provider: "other", category: "provider_tool_call_retired" },
      },
      providerExplanation: null,
    })).toBe(false);
  });

  it("does not classify free-text provider errors mentioning provider_tool_call_retired", () => {
    const observed = createNativeProviderFailureObservation(
      { kind: "acpx", agent: "antigravity", model: "gemini-3.8-flash-low" },
      { antigravityRoute: "subscription" },
    );
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        error: {
          code: "provider_error",
          classification: "provider_tool_call_retired",
          message: "Internal error: classification=provider_tool_call_retired",
        },
      },
    });

    // Without runner-authenticated commandRejection/sidecarRejection for tool.resolve,
    // this must NOT be classified as provider_tool_call_retired.
    const providerFailure = observed.forTerminal("turn", done);
    expect(providerFailure).toBeNull();
    expect(nativeAcceptedResultOutlivesProviderFailure({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    })).toBe(false);
    expect(deriveNativeAcceptedOutcome({
      terminal: done,
      providerFailure,
      providerExplanation: null,
    })).toBeNull();
  });

  // The Codex notification facade that carries runnerd ACPX events to the
  // control plane forwards only `{ status, error }` of a failed turn. The
  // runner's top-level `providerTerminalObserved: false` does not survive it,
  // so this is the exact shape the control plane persists.
  const facadeRetiredToolTurn = (error: Record<string, unknown>, extra: Record<string, unknown> = {}): PrpEvent => ({
    ...event,
    payload: { status: "failed", ...extra, error },
  });
  const retiredMessage =
    "ACPX sidecar command tool.resolve was rejected (retryable=false, classification=provider_tool_call_retired)";

  it("preserves an accepted done finish for a runner transport failure that crossed the Codex facade", () => {
    const observed = createNativeProviderFailureObservation(
      { kind: "acpx", agent: "antigravity", model: "gemini-4-neon-high" },
      { antigravityRoute: "subscription" },
    );
    observed.observe(facadeRetiredToolTurn({
      code: "acpx_provider_transport_failed",
      message: retiredMessage,
      recoverable: false,
    }));

    const providerFailure = observed.forTerminal("turn", done);
    expect(providerFailure).toEqual({
      errorCode: "provider_tool_call_retired",
      errorMessage: retiredMessage,
      diagnostic: {
        provider: "acpx",
        category: "provider_tool_call_retired",
        agent: "antigravity",
        command: "tool.resolve",
      },
    });
    expect(observed.unclassifiedTurnFailure("turn", done)).toBeNull();
    expect(deriveNativeAcceptedOutcome({ terminal: done, providerFailure, providerExplanation: null })).toMatchObject({
      runTerminalState: "succeeded",
      turnTerminalState: "completed",
      providerFailure: { provider: "acpx", category: "provider_tool_call_retired" },
    });
    // Unfinished work still fails, now under its own code instead of a generic native failure.
    const needsReview: PrpTerminalState = { ...done, reportedWorkDisposition: "needs_review" };
    expect(observed.forTerminal("turn", needsReview)?.errorCode).toBe("provider_tool_call_retired");
    expect(deriveNativeAcceptedOutcome({ terminal: needsReview, providerFailure, providerExplanation: null })).toBeNull();
  });

  it("does not trust the retired-tool text without the runner transport-failure code", () => {
    for (const error of [
      { message: retiredMessage, recoverable: false },
      { code: "RUNTIME", message: retiredMessage },
      { code: "provider_error", message: retiredMessage, recoverable: false },
    ]) {
      const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "gemini-4-neon-high" });
      observed.observe(facadeRetiredToolTurn(error));
      expect(observed.forTerminal("turn", done)).toBeNull();
    }
    // A provider-observed terminal keeps rejecting the classification even with the runner code.
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "gemini-4-neon-high" });
    observed.observe(facadeRetiredToolTurn(
      { code: "acpx_provider_transport_failed", message: retiredMessage, recoverable: false },
      { providerTerminalObserved: true },
    ));
    expect(observed.forTerminal("turn", done)).toBeNull();
    // Another runner transport failure is not a retired tool call.
    const other = createNativeProviderFailureObservation({ kind: "acpx", agent: "antigravity", model: "gemini-4-neon-high" });
    other.observe(facadeRetiredToolTurn({
      code: "acpx_provider_transport_failed",
      message: "ACPX sidecar command prompt.send was rejected (retryable=false, classification=provider_tool_call_retired)",
      recoverable: false,
    }));
    expect(other.forTerminal("turn", done)).toBeNull();
  });
});

describe("acpx stalled tool terminal classification", () => {
  it("classifies acpx_stalled_tool failures for acpx without passing arbitrary text", () => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "grok", model: "grok-4.7" });
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        error: {
          code: "acpx_stalled_tool",
          message: "A pending tool call (kind other) had no update and the turn remained silent for 1800s; Paperclip ended the hung turn.",
          retryable: false,
        },
      },
    });
    const result = observed.forTerminal("turn", terminal);
    expect(result).toEqual({
      errorCode: "acpx_stalled_tool",
      errorMessage: "A pending tool call (kind other) had no update and the turn remained silent for 1800s; Paperclip ended the hung turn.",
      diagnostic: {
        provider: "acpx",
        category: "stalled_tool",
        agent: "grok",
        toolKind: "other",
        silentSeconds: 1800,
      },
    });
    expect(observed.unclassifiedTurnFailure("turn", terminal)).toBeNull();
    expect(observed.forTerminal("other-turn", terminal)).toBeNull();
    expect(observed.forTerminal("turn", { ...terminal, runTerminalState: "succeeded" })).toBeNull();

    const unsafe = createNativeProviderFailureObservation({ kind: "acpx", agent: "grok", model: "grok-4.7" });
    unsafe.observe({
      ...event,
      payload: {
        status: "failed",
        error: {
          code: "acpx_stalled_tool",
          message: "Sensitive internal path /tmp/secret-detail leaked",
          retryable: false,
        },
      },
    });
    const fallback = unsafe.forTerminal("turn", terminal);
    expect(fallback).toEqual({
      errorCode: "acpx_stalled_tool",
      errorMessage: "A pending tool call had no update and Paperclip ended the hung turn.",
      diagnostic: {
        provider: "acpx",
        category: "stalled_tool",
        agent: "grok",
      },
    });
    expect(JSON.stringify(fallback)).not.toContain("secret-detail");
  });

  it("classifies message-only stalled tool errors when error code is generic provider_turn_failed", () => {
    const observed = createNativeProviderFailureObservation({ kind: "acpx", agent: "grok", model: "grok-4.7" });
    observed.observe({
      ...event,
      payload: {
        status: "failed",
        error: {
          code: "provider_turn_failed",
          message: "A pending tool call (kind execute) had no update and the turn remained silent for 2000s; Paperclip ended the hung turn.",
          retryable: false,
        },
      },
    });
    const result = observed.forTerminal("turn", terminal);
    expect(result).toEqual({
      errorCode: "acpx_stalled_tool",
      errorMessage: "A pending tool call (kind execute) had no update and the turn remained silent for 2000s; Paperclip ended the hung turn.",
      diagnostic: {
        provider: "acpx",
        category: "stalled_tool",
        agent: "grok",
        toolKind: "execute",
        silentSeconds: 2000,
      },
    });
  });
});
