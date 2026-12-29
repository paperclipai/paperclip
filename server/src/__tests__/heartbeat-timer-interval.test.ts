import { describe, expect, it } from "vitest";
import {
  heartbeatTimerPolicyIsWellFormed,
  parseHeartbeatPolicy,
} from "../services/heartbeat/timer-policy.js";

function agentWith(heartbeat: Record<string, unknown>) {
  return {
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: { heartbeat },
  } as unknown as Parameters<typeof parseHeartbeatPolicy>[0];
}

describe("heartbeat timer interval", () => {
  it.each([
    ["missing", { enabled: true }, 300],
    ["null", { enabled: true, intervalSec: null }, 300],
    ["blank", { enabled: true, intervalSec: "   " }, 300],
    ["explicit zero", { enabled: true, intervalSec: 0 }, 0],
    ["positive", { enabled: true, intervalSec: 60 }, 60],
    ["disabled", { enabled: false }, 0],
  ])("resolves a %s interval", (_name, heartbeat, expected) => {
    expect(parseHeartbeatPolicy(agentWith(heartbeat)).intervalSec).toBe(expected);
  });

  it("treats a blank interval as well formed", () => {
    expect(heartbeatTimerPolicyIsWellFormed(agentWith({ enabled: true, intervalSec: "   " }))).toBe(true);
  });
});
