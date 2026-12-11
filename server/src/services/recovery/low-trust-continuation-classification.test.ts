import { describe, expect, it } from "vitest";
import { continuesAutomatically } from "../continuation-cause.js";
import { NON_RETRYABLE_PREFLIGHT_FAILURE_CODES } from "../heartbeat/run-lifecycle.js";
import { TRUST_PRESET_DENY_REASONS } from "../trust-preset-resolver.js";
import { classifyContinuationFailure } from "./service.js";

// Low-trust preflight denials are owner policy decisions: the same agent,
// task and boundary deny again on every attempt until a person changes them.
const LOW_TRUST_PREFLIGHT_DENIAL_CODES = [
  "binding_not_allowed",
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
  ...TRUST_PRESET_DENY_REASONS,
] as const;

function failedSetupRun(errorCode: string) {
  return {
    id: "run-1",
    status: "failed",
    errorCode,
    error: "denied",
    retryOfRunId: null,
    scheduledRetryReason: null,
    contextSnapshot: {},
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
  };
}

describe("low-trust preflight denial continuation", () => {
  it.each(LOW_TRUST_PREFLIGHT_DENIAL_CODES)(
    "does not queue a stranded-task continuation after a %s setup failure",
    (code) => {
      expect(NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(code)).toBe(true);
      expect(continuesAutomatically(failedSetupRun(code) as never)).toBe(false);
      expect(classifyContinuationFailure(failedSetupRun(code) as never)).toMatchObject({
        kind: "non_retryable",
        maxAttempts: 0,
        errorCode: code,
      });
    },
  );
});
