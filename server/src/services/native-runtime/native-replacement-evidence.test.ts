import { describe, expect, it } from "vitest";
import {
  decideNativeReplacement,
  type NativeReplacementEvidence,
} from "./native-replacement-evidence.js";
const safe: NativeReplacementEvidence = {
  failedSession: true,
  failureMeaningKnown: true,
  predecessorFenced: true,
  providerStopped: true,
  workspacePreserved: true,
  historyComplete: true,
  effectInventoryComplete: true,
  attempts: 1,
  invocations: [],
  apiReceipts: {},
  uncertainProviderActions: [],
};
describe("evidence-based replacement", () => {
  it("allows a fenced read-only continuation within the shared incident budget", () =>
    expect(decideNativeReplacement(safe)).toEqual({
      allowed: true,
      remainingAttempts: 2,
    }));
  it.each([
    [{ failureMeaningKnown: false }, "provider_failure_meaning_unverified"],
    [{ attempts: 3 }, "execution_recovery_budget_exhausted"],
    [{ predecessorFenced: false }, "provider_ownership_unverified"],
    [{ providerStopped: false }, "provider_ownership_unverified"],
    [{ workspacePreserved: false }, "continuation_evidence_incomplete"],
    [
      { effectInventoryComplete: false },
      "provider_effect_inventory_unavailable",
    ],
    [{ historyComplete: false }, "continuation_evidence_incomplete"],
    [
      { apiReceipts: { write: { state: "pending" } } },
      "uncertain_control_plane_action",
    ],
    [
      { uncertainProviderActions: ["shell:send-email"] },
      "uncertain_provider_action",
    ],
  ] as const)("rejects %j with a specific next action", (change, cause) =>
    expect(
      decideNativeReplacement({
        ...safe,
        ...change,
        uncertainProviderActions:
          "uncertainProviderActions" in change
            ? [...change.uncertainProviderActions]
            : [],
      }),
    ).toMatchObject({ allowed: false, cause, nextAction: expect.any(String) }),
  );
  it("names the uncertain write instead of granting a generic retry", () => {
    expect(
      decideNativeReplacement({
        ...safe,
        invocations: [
          {
            id: "email-1",
            toolName: "send_email",
            riskLevel: "write",
            status: "running",
            completedAt: null,
            resultHash: null,
          },
        ],
      }),
    ).toMatchObject({
      allowed: false,
      cause: "uncertain_external_action",
      nextAction: expect.stringContaining("email-1"),
    });
  });

  it("allows one automatic fresh-session continuation when a resumed session exhausts context before tool work", () => {
    expect(
      decideNativeReplacement({
        ...safe,
        attempts: 1,
        contextWindowExhausted: {
          resumedPriorSession: true,
          providerToolWorkStarted: false,
        },
      }),
    ).toEqual({
      allowed: true,
      remainingAttempts: 1,
    });
  });

  it("stops without replaying when context exhausts after tool work started", () => {
    expect(
      decideNativeReplacement({
        ...safe,
        attempts: 1,
        contextWindowExhausted: {
          resumedPriorSession: true,
          providerToolWorkStarted: true,
        },
      }),
    ).toMatchObject({
      allowed: false,
      cause: "context_window_exhausted",
      nextAction: expect.stringMatching(/session has been reset/i),
    });

    expect(
      decideNativeReplacement({
        ...safe,
        attempts: 1,
        contextWindowExhausted: {
          resumedPriorSession: false,
          providerToolWorkStarted: true,
        },
      }),
    ).toMatchObject({
      allowed: false,
      cause: "context_window_exhausted",
      nextAction: expect.stringMatching(/filled up after work started/i),
    });
  });

  it("stops without looping when a fresh session exhausts context or the single fresh retry already ran", () => {
    expect(
      decideNativeReplacement({
        ...safe,
        attempts: 1,
        contextWindowExhausted: {
          resumedPriorSession: false,
          providerToolWorkStarted: false,
        },
      }),
    ).toMatchObject({
      allowed: false,
      cause: "context_window_exhausted",
      nextAction: expect.stringMatching(/fresh session/i),
    });

    expect(
      decideNativeReplacement({
        ...safe,
        attempts: 2,
        contextWindowExhausted: {
          resumedPriorSession: true,
          providerToolWorkStarted: false,
        },
      }),
    ).toMatchObject({
      allowed: false,
      cause: "context_window_exhausted",
      nextAction: expect.stringMatching(/fresh session/i),
    });
  });
});
