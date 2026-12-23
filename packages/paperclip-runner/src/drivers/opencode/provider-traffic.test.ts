import { describe, expect, it } from "vitest";
import { createOpenCodeProviderTrafficMeter } from "./provider-traffic.js";

describe("createOpenCodeProviderTrafficMeter", () => {
  it("reports nothing in flight before any request", () => {
    expect(createOpenCodeProviderTrafficMeter(() => 0).evidence()).toEqual({
      providerRequests: 0, providerResponsesCompleted: 0, providerResponsesInterrupted: 0,
      providerRequestBytes: 0, providerResponseBytes: 0, providerInflightResponses: 0,
    });
  });

  it("counts completed and in-flight model traffic", () => {
    let clock = 1_000;
    const meter = createOpenCodeProviderTrafficMeter(() => clock);
    const title = meter.startRequest(2_000);
    title.addResponseBytes(500);
    title.end(true);
    clock = 2_000;
    const turn = meter.startRequest(40_000);
    turn.addResponseBytes(1_000_000);
    turn.addResponseBytes(3_000_000);
    clock = 48_500;
    expect(meter.evidence()).toEqual({
      providerRequests: 2, providerResponsesCompleted: 1, providerResponsesInterrupted: 0,
      providerRequestBytes: 42_000, providerResponseBytes: 4_000_500, providerInflightResponses: 1,
      providerInflightResponseBytes: 4_000_000, providerInflightMs: 46_500,
    });
    turn.end(true);
    // Bytes after a response ended, a repeated end and bad sizes change nothing.
    turn.addResponseBytes(9);
    turn.end(false);
    meter.startRequest(Number.NaN).end(true);
    expect(meter.evidence()).toEqual({
      providerRequests: 3, providerResponsesCompleted: 3, providerResponsesInterrupted: 0,
      providerRequestBytes: 42_000, providerResponseBytes: 4_000_500, providerInflightResponses: 0,
    });
  });

  it("keeps the size and duration of a response that ended before it completed", () => {
    let clock = 0;
    const meter = createOpenCodeProviderTrafficMeter(() => clock);
    const small = meter.startRequest(10);
    small.addResponseBytes(100);
    clock = 1_000;
    small.end(false);
    const killed = meter.startRequest(10);
    killed.addResponseBytes(6_000_000);
    clock = 47_000;
    // OpenCode died and closed its connection while it read this response.
    killed.end(false);
    clock = 50_000;
    expect(meter.evidence()).toEqual({
      providerRequests: 2, providerResponsesCompleted: 0, providerResponsesInterrupted: 2,
      providerRequestBytes: 20, providerResponseBytes: 6_000_100, providerInflightResponses: 0,
      providerInterruptedResponseBytes: 6_000_000, providerInterruptedMs: 46_000,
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
