// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildNewAgentRuntimeConfig, buildOnboardingAgentRuntimeConfig } from "./new-agent-runtime-config";

describe("buildNewAgentRuntimeConfig", () => {
  it("defaults new agents to no timer heartbeat", () => {
    expect(buildNewAgentRuntimeConfig()).toEqual({
      heartbeat: {
        enabled: false,
        intervalSec: 300,
        wakeOnDemand: true,
        skipTimerWhenNoActionableWork: true,
        cooldownSec: 10,
      },
    });
  });

  it("preserves explicit heartbeat settings", () => {
    expect(
      buildNewAgentRuntimeConfig({
        heartbeatEnabled: true,
        intervalSec: 3600,
      }),
    ).toEqual({
      heartbeat: {
        enabled: true,
        intervalSec: 3600,
        wakeOnDemand: true,
        skipTimerWhenNoActionableWork: true,
        cooldownSec: 10,
      },
    });
  });
});

describe("buildOnboardingAgentRuntimeConfig", () => {
  it("hires without a timer while retaining on-demand wakes", () => {
    const config = buildOnboardingAgentRuntimeConfig();
    expect(config).not.toHaveProperty("heartbeat.maxConcurrentRuns");
    expect(config).toMatchObject({
      heartbeat: { enabled: false, wakeOnDemand: true },
    });
  });

  it("resets a restored setup's timer before completing the hire", () => {
    const saved = {
      heartbeat: { enabled: true, intervalSec: 300, wakeOnDemand: false },
      aiConnection: { mode: "fixed", connectionId: "previous-selection" },
      customSetting: "keep",
    };
    const result = buildOnboardingAgentRuntimeConfig(saved);
    expect(result).toMatchObject({ heartbeat: { enabled: false, wakeOnDemand: true }, customSetting: "keep" });
    expect(result).not.toHaveProperty("aiConnection");
    expect(saved.heartbeat.enabled).toBe(true);
  });

  it("preserves an existing agent's explicit policy when reconnecting", () => {
    const heartbeat = { enabled: true, intervalSec: 3600, wakeOnDemand: false, maxConcurrentRuns: 7 };
    expect(buildOnboardingAgentRuntimeConfig({ heartbeat }, { preserveExisting: true })).toEqual({ heartbeat });
  });
});
