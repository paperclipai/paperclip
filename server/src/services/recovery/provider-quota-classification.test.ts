import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery } from "./service.js";

describe("provider quota failure classification", () => {
  it.each([
    "You've hit your 5-hour limit · resets 11am (UTC)",
    "You\u2019ve hit your 7-day limit · resets Mon 4am (UTC)",
    "You've hit your 24-hour limit",
    "You've hit your Opus weekly limit · resets 11am (UTC)",
    "You\u2019ve hit your Opus weekly limit · resets Friday",
    "ACP agent reported a terminal limit failure.\nYou've hit your 5-hour limit · resets 11am (UTC)",
  ])("classifies %j as provider_quota", (error) => {
    expect(
      classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error,
        resultJson: null,
      }),
    ).toMatchObject({ kind: "provider_quota" });
  });

  it("handles saved providerFailure quota payloads with and without reset timestamps", () => {
    const now = new Date("2026-04-01T08:00:00.000Z");

    expect(
      classifyAdapterFailureForRecovery(
        {
          errorCode: "adapter_failed",
          error: "You've hit your 5-hour limit · resets 11am (UTC)",
          resultJson: {
            providerFailure: {
              schema: "paperclip.provider-failure.v1",
              provider: "anthropic",
              phase: "turn",
              category: "quota_exhausted",
              message: "You've hit your 5-hour limit · resets 11am (UTC)",
              retryability: "transient",
            },
          },
        },
        now,
      ),
    ).toEqual({
      kind: "provider_quota",
      parsedResetTime: true,
      retryAt: new Date("2026-04-01T11:00:00.000Z"),
    });

    expect(
      classifyAdapterFailureForRecovery(
        {
          errorCode: "adapter_failed",
          error: "You\u2019ve hit your Opus weekly limit \u00b7 resets Friday",
          resultJson: {
            providerFailure: {
              schema: "paperclip.provider-failure.v1",
              provider: "anthropic",
              phase: "turn",
              category: "quota_exhausted",
              message: "You\u2019ve hit your Opus weekly limit \u00b7 resets Friday",
              retryability: "requires_action",
            },
          },
        },
        now,
      ),
    ).toBeNull();

    expect(
      classifyAdapterFailureForRecovery(
        {
          errorCode: "adapter_failed",
          error: "You\u2019ve hit your Opus weekly limit \u00b7 resets Friday",
          resultJson: {
            providerFailure: {
              schema: "paperclip.provider-failure.v1",
              provider: "anthropic",
              phase: "turn",
              category: "quota_exhausted",
              message: "You\u2019ve hit your Opus weekly limit \u00b7 resets Friday",
              retryability: "transient",
              retryAt: "2026-04-03T00:00:00.000Z",
            },
          },
        },
        now,
      ),
    ).toMatchObject({
      kind: "provider_quota",
      parsedResetTime: false,
    });
  });

  it.each([
    "You've hit your configured turn limit.",
    "You've hit your configured budget limit.",
    "This Claude turn reached its configured limit.",
    "Context window limit exceeded",
  ])("does not misclassify %j as provider_quota", (error) => {
    expect(
      classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error,
        resultJson: null,
      }),
    ).toBeNull();
  });
});