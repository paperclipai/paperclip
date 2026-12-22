import { describe, expect, it } from "vitest";
import type { PrpEvent, PrpTerminalState } from "../../vendor/paperclip-runner/index.js";
import {
  createNativeProviderFailureObservation,
  nativeProviderUsageLimitFromEvent,
} from "./native-provider-failure.js";
import { resolveNativeTerminalFailureOutcome } from "./native-session-executor.js";

describe("resolveNativeTerminalFailureOutcome for Codex synthetic needs_review usage limits", () => {
  it("preserves native_provider_usage_limit when Codex turn fails with usageLimitExceeded and synthetic needs_review disposition", () => {
    const observation = createNativeProviderFailureObservation({ kind: "codex", model: "gpt-5.4" });
    const usageLimitMessage =
      "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.";
    const event = {
      sourceKind: "runner",
      eventType: "turn.failed",
      turnId: "turn-1",
      payload: {
        status: "failed",
        error: {
          codexErrorInfo: "usageLimitExceeded",
          message: usageLimitMessage,
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "openai",
            phase: "turn",
            category: "quota_exhausted",
            providerCode: "usageLimitExceeded",
            message: usageLimitMessage,
            retryability: "requires_action",
          },
        },
      },
    } as unknown as PrpEvent;

    observation.observe(event);
    const providerUsageLimitObserved = nativeProviderUsageLimitFromEvent(event);
    expect(providerUsageLimitObserved).toBe(true);

    const terminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      runTerminalState: "failed",
      turnTerminalState: "failed",
      reportedWorkDisposition: "needs_review",
    };

    const providerFailure = observation.forTerminal("turn-1", terminal);
    const providerExplanation = observation.providerFailureForTerminal("turn-1", terminal);
    const unclassifiedTurnFailure = observation.unclassifiedTurnFailure("turn-1", terminal);

    expect(providerFailure).toBeNull();
    expect(providerExplanation?.category).toBe("quota_exhausted");
    expect(unclassifiedTurnFailure).toEqual({
      provider: "codex",
      category: "turn_failed",
      codexErrorInfo: "usageLimitExceeded",
    });

    const outcome = resolveNativeTerminalFailureOutcome({
      terminal,
      acceptedOutcome: false,
      providerFailure,
      providerExplanation,
      unclassifiedTurnFailure,
      providerUsageLimitObserved,
    });

    expect(outcome.errorCode).toBe("native_provider_usage_limit");
    expect(outcome.errorMessage).toBe(usageLimitMessage);
  });

  it("still preserves native_provider_usage_limit when only codexErrorInfo=usageLimitExceeded is present without providerExplanation", () => {
    const terminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      runTerminalState: "failed",
      turnTerminalState: "failed",
      reportedWorkDisposition: "needs_review",
    };

    const outcome = resolveNativeTerminalFailureOutcome({
      terminal,
      acceptedOutcome: false,
      providerFailure: null,
      providerExplanation: null,
      unclassifiedTurnFailure: {
        provider: "codex",
        category: "turn_failed",
        codexErrorInfo: "usageLimitExceeded",
      },
      providerUsageLimitObserved: false,
    });

    expect(outcome.errorCode).toBe("native_provider_usage_limit");
    expect(outcome.errorMessage).toContain("usageLimitExceeded");
  });

  it("does not set errorCode when an accepted outcome promotes the terminal to succeeded", () => {
    const terminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      runTerminalState: "succeeded",
      turnTerminalState: "failed",
      reportedWorkDisposition: "done",
    };

    const outcome = resolveNativeTerminalFailureOutcome({
      terminal,
      acceptedOutcome: true,
      providerFailure: null,
      providerExplanation: null,
      unclassifiedTurnFailure: null,
      providerUsageLimitObserved: true,
    });

    expect(outcome).toEqual({ errorMessage: null });
  });

  it("keeps generic failure behavior for non-usage-limit Codex turn failures", () => {
    const terminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      runTerminalState: "failed",
      turnTerminalState: "failed",
      reportedWorkDisposition: "needs_review",
    };

    const outcome = resolveNativeTerminalFailureOutcome({
      terminal,
      acceptedOutcome: false,
      providerFailure: null,
      providerExplanation: null,
      unclassifiedTurnFailure: {
        provider: "codex",
        category: "turn_failed",
        codexErrorInfo: "sandboxError",
      },
      providerUsageLimitObserved: false,
    });

    expect(outcome.errorCode).toBeUndefined();
    expect(outcome.errorMessage).toContain("sandboxError");
  });
});
