import { describe, expect, it } from "vitest";
import { acpxProviderFailure, acpxTerminalResult } from "./provider-failure.js";

describe("ACPX provider failure limit and permission classification", () => {
  const genericLimit = "ACP agent reported a terminal limit failure.";
  const failedLimit = { status: "failed", error: { code: "RUNTIME", message: genericLimit } };
  const genericAccess = "ACP agent reported a terminal access failure.";
  const failedAccess = { status: "failed", error: { code: "RUNTIME", message: genericAccess } };

  it("classifies hyphenated window limits (e.g. 5-hour limit) as quota_exhausted", () => {
    for (const title of [
      "You've hit your 5-hour limit · resets 9:20am (UTC)",
      "You\u2019ve hit your 7-day limit · resets Mon 4am (UTC)",
      "You've hit your 24-hour limit",
    ]) {
      expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "limit", title })).toMatchObject({
        status: "failed",
        error: {
          providerFailure: {
            provider: "anthropic",
            phase: "turn",
            category: "quota_exhausted",
            retryability: "requires_action",
            message: title,
          },
        },
      });
    }
  });

  it("classifies multi-word org, account, and spend limits as quota_exhausted", () => {
    for (const title of [
      "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your weekly limit resets 4pm (UTC)",
      "You\u2019ve hit your org\u2019s monthly spend limit",
      "You've hit your organization's monthly spend limit",
      "You've hit your monthly spend limit",
      "You've hit your account's spending limit",
      "You've hit your team's weekly limit",
      "You've hit your team's weekly usage limit",
      "You've hit your workspace's 5-hour limit",
      "You've hit your org's limit",
    ]) {
      expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "limit", title })).toMatchObject({
        status: "failed",
        error: {
          providerFailure: {
            provider: "anthropic",
            phase: "turn",
            category: "quota_exhausted",
            retryability: "requires_action",
            message: title,
          },
        },
      });
    }
  });

  it("classifies credit balance exhaustion during turns and on HTTP 400 startup as quota_exhausted", () => {
    // Turn-time typed AIR limit failure.
    expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "limit", title: "Credit balance is too low" })).toMatchObject({
      status: "failed",
      error: {
        providerFailure: {
          provider: "anthropic",
          phase: "turn",
          category: "quota_exhausted",
          retryability: "requires_action",
          message: "Credit balance is too low",
        },
      },
    });

    // Startup HTTP 400 error wrapped in ACP error data (ownMessage = false).
    const startupMessage =
      "API error: 400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits · model not changed";
    const acpError = Object.assign(new Error("ACPX session ensure failed"), {
      cause: { acp: { code: -32603, message: "Internal error", data: { details: startupMessage } } },
    });
    expect(acpxProviderFailure(acpError, "claude", "startup")).toMatchObject({
      provider: "anthropic",
      phase: "startup",
      category: "quota_exhausted",
      httpStatus: 400,
      retryability: "requires_action",
      message: startupMessage,
    });

    // Startup HTTP 400 plain Error when ownMessage = true.
    expect(acpxProviderFailure(new Error(startupMessage), "claude", "startup", {}, true)).toMatchObject({
      provider: "anthropic",
      phase: "startup",
      category: "quota_exhausted",
      httpStatus: 400,
      retryability: "requires_action",
      message: startupMessage,
    });

    // Raw CLI message without AIR metadata when ownMessage = true.
    expect(acpxProviderFailure(new Error("Credit balance is too low"), "claude", "turn", {}, true)).toMatchObject({
      provider: "anthropic",
      phase: "turn",
      category: "quota_exhausted",
      retryability: "requires_action",
      message: "Credit balance is too low",
    });
  });

  it("classifies startup authentication failures without AIR metadata as authentication", () => {
    const authMessage = "Authentication failed. Please check your API credentials.";
    expect(acpxProviderFailure(new Error(authMessage), "claude", "startup", {}, true)).toMatchObject({
      provider: "anthropic",
      phase: "startup",
      category: "authentication",
      retryability: "requires_action",
      message: authMessage,
    });
  });

  it("classifies organization-disabled access failures as permission", () => {
    const title =
      "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
    expect(acpxTerminalResult(failedAccess, "claude", {}, { category: "access", title })).toMatchObject({
      status: "failed",
      error: {
        providerFailure: {
          provider: "anthropic",
          phase: "turn",
          category: "permission",
          retryability: "requires_action",
          message: title,
        },
      },
    });
  });

  it("does not misclassify ordinary text, unrelated 400 errors, or non-matching AIR categories", () => {
    // Multi-word configured limits must stay unknown.
    for (const title of [
      "You've hit your configured turn limit.",
      "You've hit your configured budget limit.",
      "You've hit your max turn limit.",
      "You've hit your context window limit.",
      "You've hit your org's configured turn limit.",
      "This Claude turn reached its configured limit.",
      "Context window limit exceeded",
      "Documentation notes the spend limit setting for budgets.",
    ]) {
      expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "limit", title })).toMatchObject({
        error: { providerFailure: { category: "unknown", retryability: "unknown", message: title } },
      });
    }

    // Wrong AIR category must not be classified as quota_exhausted or permission.
    expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "request", title: "You've hit your 5-hour limit" })).toMatchObject({
      error: { providerFailure: { category: "unknown", retryability: "unknown" } },
    });
    expect(
      acpxTerminalResult(failedLimit, "claude", {}, { category: "request", title: "You've hit your org's monthly spend limit" }),
    ).toMatchObject({
      error: { providerFailure: { category: "unknown", retryability: "unknown" } },
    });
    expect(acpxTerminalResult(failedLimit, "claude", {}, { category: "request", title: "Credit balance is too low" })).toMatchObject({
      error: { providerFailure: { category: "unknown", retryability: "unknown" } },
    });
    expect(
      acpxTerminalResult(failedAccess, "claude", {}, { category: "request", title: "Your organization has disabled subscription access" }),
    ).toMatchObject({
      error: { providerFailure: { category: "unknown", retryability: "unknown" } },
    });

    // Unrelated HTTP 400 errors must stay unknown.
    const unrelated400 = "API error: 400 invalid_request: max_tokens must be greater than zero";
    expect(
      acpxProviderFailure(
        { code: -32603, message: "Internal error", data: { details: unrelated400 } },
        "claude",
        "startup",
      ),
    ).toMatchObject({
      category: "unknown",
      httpStatus: 400,
      retryability: "unknown",
      message: unrelated400,
    });

    // Ordinary prose mentioning credit balance or auth mid-sentence must stay unknown.
    expect(
      acpxProviderFailure(
        new Error("Documentation explains what a credit balance is too low error means."),
        "claude",
        "turn",
        {},
        true,
      ),
    ).toMatchObject({
      category: "unknown",
      retryability: "unknown",
    });
    expect(
      acpxProviderFailure(
        new Error("Troubleshooting guide: why authentication failed in a sample test."),
        "claude",
        "startup",
        {},
        true,
      ),
    ).toMatchObject({
      category: "unknown",
      retryability: "unknown",
    });

    // Plain errors without ownMessage still return null.
    expect(acpxProviderFailure(new Error("Credit balance is too low"), "claude", "turn", {}, false)).toBeNull();
    expect(
      acpxProviderFailure(new Error("Authentication failed. Please check your API credentials."), "claude", "startup", {}, false),
    ).toBeNull();
  });
});
