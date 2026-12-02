import { AGENT_DEFAULT_MAX_CONCURRENT_RUNS } from "@paperclipai/shared";
import { defaultCreateValues } from "../components/agent-config-defaults";

export function buildNewAgentRuntimeConfig(input?: {
  heartbeatEnabled?: boolean;
  intervalSec?: number;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    heartbeat: {
      enabled: input?.heartbeatEnabled ?? defaultCreateValues.heartbeatEnabled,
      intervalSec: input?.intervalSec ?? defaultCreateValues.intervalSec,
      wakeOnDemand: true,
      skipTimerWhenNoActionableWork: true,
      cooldownSec: 10,
      maxConcurrentRuns: AGENT_DEFAULT_MAX_CONCURRENT_RUNS,
    },
  };

  return config;
}

/** Drafts use the normal new-agent defaults; reconnecting preserves saved policy. */
export function buildOnboardingAgentRuntimeConfig(
  savedRuntimeConfig: Record<string, unknown> = {},
  options?: { preserveExisting?: boolean },
): Record<string, unknown> {
  const { aiConnection: _savedBinding, ...runtimeConfig } = savedRuntimeConfig;
  return {
    ...runtimeConfig,
    ...(!options?.preserveExisting ? buildNewAgentRuntimeConfig() : {}),
  };
}
