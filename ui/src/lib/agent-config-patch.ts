import { ADAPTER_AGNOSTIC_KEYS, type Agent } from "@paperclipai/shared";

export interface AgentConfigOverlay {
  runner?: import("@paperclipai/shared").AgentRunnerChoice;
  identity: Record<string, unknown>;
  adapterType?: string;
  adapterConfig: Record<string, unknown>;
  heartbeat: Record<string, unknown>;
  debug: Record<string, unknown>;
  runtime: Record<string, unknown>;
}

export function omitUndefinedEntries(value: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined),
  );
}

export function pickAdapterAgnosticConfig(
  existingAdapterConfig: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const existing = (existingAdapterConfig ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    ADAPTER_AGNOSTIC_KEYS
      .filter((key) => existing[key] !== undefined)
      .map((key) => [key, existing[key]]),
  );
}

export function buildEffectiveAdapterConfig(
  existingAdapterConfig: Record<string, unknown> | null | undefined,
  overlay: Pick<AgentConfigOverlay, "adapterType" | "adapterConfig">,
  patch?: Record<string, unknown>,
): Record<string, unknown> {
  const existing = (existingAdapterConfig ?? {}) as Record<string, unknown>;
  const nextAdapterConfig =
    overlay.adapterType !== undefined
      ? {
          ...pickAdapterAgnosticConfig(existing),
          ...overlay.adapterConfig,
        }
      : {
          ...existing,
          ...overlay.adapterConfig,
        };
  if (patch) {
    Object.assign(nextAdapterConfig, patch);
  }
  return omitUndefinedEntries(nextAdapterConfig);
}

function personalRunnerBindingKey(agent: Agent) {
  if (agent.adapterType !== "paperclip_runner") return null;
  switch (agent.adapterConfig.provider) {
    case "openai_dot": return "dotBindingId";
    case "grok_bot":
    case "claude_duet": return "externalBindingId";
    case "muse": return "museBindingId";
    default: return null;
  }
}

export function personalRunnerFormValues(agent: Agent) {
  const bindingKey = personalRunnerBindingKey(agent);
  if (!bindingKey) return null;
  const { id, companyId, name, title, reportsTo, defaultEnvironmentId, runtimeConfig } = agent;
  const { [bindingKey]: _binding, ...adapterConfig } = agent.adapterConfig;
  return { id, companyId, name, title, reportsTo, defaultEnvironmentId, runtimeConfig, adapterConfig };
}

export function buildAgentUpdatePatch(agent: Agent, overlay: AgentConfigOverlay) {
  const patch: Record<string, unknown> = {};
  if (overlay.runner !== undefined) patch.runner = overlay.runner;

  if (Object.keys(overlay.identity).length > 0) {
    Object.assign(patch, overlay.identity);
  }

  if (overlay.adapterType !== undefined) {
    patch.adapterType = overlay.adapterType;
  }

  if (overlay.adapterType !== undefined || Object.keys(overlay.adapterConfig).length > 0) {
    if (personalRunnerBindingKey(agent) && overlay.adapterType === undefined && overlay.runner === undefined
      && !("provider" in overlay.adapterConfig) && !Object.values(overlay.adapterConfig).includes(undefined)) {
      patch.adapterConfig = overlay.adapterConfig;
    } else {
      patch.adapterConfig = buildEffectiveAdapterConfig(agent.adapterConfig, overlay);
      patch.replaceAdapterConfig = true;
    }
  }

  Object.assign(patch, overlay.runtime);

  if (
    Object.keys(overlay.heartbeat).length > 0
    || Object.keys(overlay.debug).length > 0
  ) {
    const existingRc = (patch.runtimeConfig ?? agent.runtimeConfig ?? {}) as Record<string, unknown>;
    const nextRuntimeConfig: Record<string, unknown> = { ...existingRc };

    if (Object.keys(overlay.heartbeat).length > 0) {
      const existingHb = (existingRc.heartbeat ?? {}) as Record<string, unknown>;
      nextRuntimeConfig.heartbeat = { ...existingHb, ...overlay.heartbeat };
    }

    if (Object.keys(overlay.debug).length > 0) {
      const existingDebug = (existingRc.debug ?? {}) as Record<string, unknown>;
      const nextDebug = omitUndefinedEntries({ ...existingDebug, ...overlay.debug });
      if (Object.keys(nextDebug).length === 0) {
        delete nextRuntimeConfig.debug;
      } else {
        nextRuntimeConfig.debug = nextDebug;
      }
    }

    patch.runtimeConfig = nextRuntimeConfig;
  }

  return patch;
}
