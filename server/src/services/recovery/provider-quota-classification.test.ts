import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery } from "./service.js";

describe("provider quota failure classification", () => {
  it.each([
    "You've hit your 5-hour limit · resets 11am (UTC)",
    "You\u2019ve hit your Opus weekly limit · resets Friday",
    "ACP agent reported a terminal limit failure.\nYou've hit your 5-hour limit · resets 11am (UTC)",
  ])("classifies %j as provider_quota", error => {
    expect(
      classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error,
        resultJson: null,
      }),
    ).toMatchObject({ kind: "provider_quota" });
  });

  it.each([
    "This Claude turn reached its configured limit.",
    "Context window limit exceeded",
  ])("does not misclassify %j as provider_quota", error => {
    expect(
      classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error,
        resultJson: null,
      }),
    ).toBeNull();
  });
});
