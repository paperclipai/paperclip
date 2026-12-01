import { describe, expect, it } from "vitest";
import { createOpenCodeProviderTrafficMeter } from "./provider-traffic.js";

describe("createOpenCodeProviderTrafficMeter", () => {
  it("reports nothing in flight before any request", () => {
    expect(createOpenCodeProviderTrafficMeter(() => 0).evidence()).toEqual({
      providerRequests: 0, providerResponsesCompleted: 0, providerRequestBytes: 0,
      providerResponseBytes: 0, providerInflightResponses: 0,
    });
  });

  it("counts completed and in-flight model traffic", () => {
    let clock = 1_000;
    const meter = createOpenCodeProviderTrafficMeter(() => clock);
    const title = meter.startRequest(2_000);
    title.addResponseBytes(500);
    title.end();
    clock = 2_000;
    const turn = meter.startRequest(40_000);
    turn.addResponseBytes(1_000_000);
    turn.addResponseBytes(3_000_000);
    clock = 48_500;
    expect(meter.evidence()).toEqual({
      providerRequests: 2, providerResponsesCompleted: 1, providerRequestBytes: 42_000,
      providerResponseBytes: 4_000_500, providerInflightResponses: 1,
      providerInflightResponseBytes: 4_000_000, providerInflightMs: 46_500,
    });
    turn.end();
    // Bytes after a response ended, a repeated end and bad sizes change nothing.
    turn.addResponseBytes(9);
    turn.end();
    meter.startRequest(Number.NaN).end();
    expect(meter.evidence()).toEqual({
      providerRequests: 3, providerResponsesCompleted: 3, providerRequestBytes: 42_000,
      providerResponseBytes: 4_000_500, providerInflightResponses: 0,
    });
  });

  it("reports the largest in-flight response and the oldest in-flight age", () => {
    let clock = 0;
    const meter = createOpenCodeProviderTrafficMeter(() => clock);
    const first = meter.startRequest(10);
    clock = 5_000;
    const second = meter.startRequest(10);
    first.addResponseBytes(100);
    second.addResponseBytes(7_000);
    clock = 9_000;
    expect(meter.evidence()).toMatchObject({
      providerInflightResponses: 2, providerInflightResponseBytes: 7_000, providerInflightMs: 9_000,
    });
  });
});
