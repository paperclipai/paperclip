import { describe, expect, it } from "vitest";
import {
  classifyAdapterFailureForRecovery,
  PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS,
} from "./service.js";

const KOLKATA_LIMIT = "You've hit your weekly limit · resets 11:30am (Asia/Kolkata)";
const RUN_ENDED = "2026-12-21T19:01:00.000Z";
const RESET = "2026-12-22T06:00:00.000Z";

function classify(input: { message: string; finishedAt: string; now: string; retryNotBefore?: string }) {
  return classifyAdapterFailureForRecovery({
    error: input.message,
    errorCode: "provider_quota",
    finishedAt: new Date(input.finishedAt),
    resultJson: input.retryNotBefore ? { retryNotBefore: input.retryNotBefore } : {},
  }, new Date(input.now));
}

function quota(retryAt: string) {
  return { kind: "provider_quota", retryAt: new Date(retryAt), parsedResetTime: true };
}

describe.each([
  ["with no saved reset time", undefined],
  ["with a saved reset time", RESET],
])("undated provider reset %s", (_label, retryNotBefore) => {
  it.each([
    ["just before", "2026-12-22T05:59:00.000Z", RESET],
    ["at", RESET, RESET],
    ["just after", "2026-12-22T06:00:01.000Z", "2026-12-22T06:00:01.000Z"],
    ["long after", "2026-12-22T06:17:00.000Z", "2026-12-22T06:17:00.000Z"],
  ])("keeps the reset when read %s it", (_when, now, retryAt) => {
    expect(classify({ message: KOLKATA_LIMIT, finishedAt: RUN_ENDED, now, retryNotBefore }))
      .toMatchObject(quota(retryAt));
  });
});

describe("undated provider reset", () => {
  it.each([
    [
      "a message received just after midnight in its time zone",
      KOLKATA_LIMIT, "2026-12-21T18:30:30.000Z", RESET,
    ],
    [
      "a message received just before midnight in its time zone",
      "You've hit your session limit · resets 12:10am (Asia/Kolkata)",
      "2026-12-21T18:29:00.000Z", "2026-12-21T18:40:00.000Z",
    ],
    [
      "a zone behind UTC",
      "You've hit your session limit · resets 11pm (America/Los_Angeles)",
      "2026-12-22T05:00:00.000Z", "2026-12-22T07:00:00.000Z",
    ],
    [
      "a clock without a zone",
      "You've hit your session limit · resets 11:30am",
      "2026-12-22T09:00:00.000Z", "2026-12-22T11:30:00.000Z",
    ],
    [
      "a daylight-saving change between the message and the reset",
      "You've hit your weekly limit · resets 1:30pm (America/New_York)",
      "2027-03-14T04:00:00.000Z", "2027-03-14T17:30:00.000Z",
    ],
  ])("is worked out from the end of the run for %s", (_label, message, finishedAt, reset) => {
    const afterReset = new Date(Date.parse(reset) + 60_000).toISOString();
    expect(classify({ message, finishedAt, now: finishedAt })).toMatchObject(quota(reset));
    expect(classify({ message, finishedAt, now: afterReset })).toMatchObject(quota(afterReset));
  });

  it("sets a new hold for a new limit message after the old reset", () => {
    expect(classify({
      message: "You've hit your session limit · resets 4:30pm (Asia/Kolkata)",
      finishedAt: "2026-12-22T06:20:00.000Z",
      now: "2026-12-22T06:21:00.000Z",
    })).toMatchObject(quota("2026-12-22T11:00:00.000Z"));
  });

  it("still backs off when the provider reports no reset", () => {
    const now = "2026-12-22T06:21:00.000Z";
    expect(classify({ message: "You've hit your usage limit", finishedAt: RUN_ENDED, now })).toEqual({
      kind: "provider_quota",
      retryAt: new Date(Date.parse(now) + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS),
      parsedResetTime: false,
    });
  });
});
