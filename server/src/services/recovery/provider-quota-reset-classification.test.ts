import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery } from "./service.js";

describe("classifyAdapterFailureForRecovery provider quota clock reset (#26830)", () => {
  const limitMessage = "You've hit your weekly limit · resets 11:30am (Asia/Kolkata)";

  it("releases the wait instead of rolling to tomorrow when a persisted reset time has already passed", () => {
    const finishedAt = new Date("2026-12-28T19:01:00.000Z");
    const persistedResetAt = "2026-12-29T06:00:00.000Z";
    const nowAfterReset = new Date("2026-12-29T06:05:00.000Z");

    const classified = classifyAdapterFailureForRecovery(
      {
        errorCode: "provider_quota",
        error: limitMessage,
        resultJson: { retryNotBefore: persistedResetAt },
        finishedAt,
      },
      nowAfterReset,
    );

    expect(classified).toEqual({
      kind: "provider_quota",
      retryAt: nowAfterReset,
      parsedResetTime: true,
    });
  });

  it("anchors dateless clock resets to the run finish time so a passed reset does not roll to the next day", () => {
    const finishedAt = new Date("2026-12-28T19:01:00.000Z");
    const nowAfterReset = new Date("2026-12-29T06:05:00.000Z");

    const classified = classifyAdapterFailureForRecovery(
      {
        errorCode: "provider_quota",
        error: limitMessage,
        resultJson: null,
        finishedAt,
      },
      nowAfterReset,
    );

    expect(classified).toEqual({
      kind: "provider_quota",
      retryAt: nowAfterReset,
      parsedResetTime: true,
    });
  });

  it("still holds until the upcoming reset time before it passes", () => {
    const finishedAt = new Date("2026-12-28T19:01:00.000Z");
    const nowBeforeReset = new Date("2026-12-29T05:00:00.000Z");

    const classified = classifyAdapterFailureForRecovery(
      {
        errorCode: "provider_quota",
        error: limitMessage,
        resultJson: null,
        finishedAt,
      },
      nowBeforeReset,
    );

    expect(classified).toEqual({
      kind: "provider_quota",
      retryAt: new Date("2026-12-29T06:00:00.000Z"),
      parsedResetTime: true,
    });
  });
});
