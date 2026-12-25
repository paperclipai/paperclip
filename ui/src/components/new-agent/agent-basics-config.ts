import { DEFAULT_CODEX_LOCAL_MODEL } from "@paperclipai/adapter-codex-local";
import {
  ADAPTER_AGNOSTIC_KEYS,
  ANTIGRAVITY_API_KEY_DEFAULT_MODEL,
  agentHarnessType,
  isAiRoutingCompatible,
  type Agent,
  type AgentRunner,
  type AiConnectionBinding,
  type AiManagedConnectionSummary,
  type EnvBinding,
} from "@paperclipai/shared";
import { getUIAdapter } from "@/adapters";
import { agentsApi } from "@/api/agents";
import { buildNewAgentRuntimeConfig } from "@/lib/new-agent-runtime-config";
import { defaultCreateValues } from "../agent-config-defaults";
import { CLAUDE_OAUTH_TOKEN_ENV_KEY } from "../environment-variables-editor/model";
import type {
  ProviderAuthAdapterType,
  ProviderConnection,
} from "../provider-auth/ProviderAuthStep";

const CORE_PROVIDER_ADAPTERS = new Set<ProviderAuthAdapterType>([
  "claude_local",
  "codex_local",
  "grok_local",
  "antigravity_runtime",
]);

/** Direct credential env keys replaced whenever a provider auth connection is updated. */
const MANAGED_AUTH_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  CLAUDE_OAUTH_TOKEN_ENV_KEY,
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "GROK_HOME",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_HOME",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "OPENROUTER_API_KEY",
  "BOUNDLESS_API_KEY",
  "YDC_API_KEY",
  "PAPERCLIP_AI_PROVIDER_KEY",
]);

/**
 * Provider-routing env keys rejected with `ai_connection_incompatible` by
 * `prepareManagedAiRuntime` when paired with a managed `aiConnection`.
 */
const MANAGED_AI_CONFLICTING_ROUTING_ENV_KEYS = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "OPENAI_BASE_URL",
  "XAI_BASE_URL",
  "GOOGLE_GEMINI_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "PAPERCLIP_OPENCODE_PROVIDERS",
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_CODEX_PROVIDERS",
  "PAPERCLIP_PI_PROVIDERS",
  "PAPERCLIP_AI_PROXY_BASE_URL",
  "PAPERCLIP_AI_PROXY_TOKEN",
  "PAPERCLIP_OPENROUTER_PROXY_URL",
  "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
]);

export function isCoreProviderAdapter(value: string): value is ProviderAuthAdapterType {
  return CORE_PROVIDER_ADAPTERS.has(value as ProviderAuthAdapterType);
}

export function resolveWireAdapterSelection(adapterType: string, cloud: boolean) {
  const hostedCursor = cloud && adapterType === "cursor_cloud";
  const nextAdapter =
    hostedCursor ||
    ["openai_dot", "copilot_runtime", "antigravity_runtime", "kimi_runtime"].includes(adapterType)
      ? "paperclip_runner"
      : adapterType;
  const nextProvider = hostedCursor
    ? "cursor_cloud"
    : adapterType === "kimi_runtime"
      ? "kimi"
      : adapterType === "antigravity_runtime"
        ? "antigravity"
        : adapterType === "copilot_runtime"
          ? "copilot"
          : adapterType === "openai_dot"
            ? "openai_dot"
            : "codex";
  const nextRunner = hostedCursor ? ("paperclip" as const) : ("auto" as const);
  const adapterConfig =
    nextAdapter === "paperclip_runner"
      ? {
          provider: ["copilot", "antigravity", "kimi"].includes(nextProvider)
            ? "acpx"
            : nextProvider,
          ...(["copilot", "antigravity", "kimi"].includes(nextProvider)
            ? { acpxAgent: nextProvider }
            : {}),
        }
      : {};
  return { nextAdapter, nextProvider, nextRunner, adapterConfig };
}

export function isSameHarnessSetupDraft(
  created: Agent,
  connectionAdapter: ProviderAuthAdapterType,
): boolean {
  return (
    created.metadata?.setupAdapterPending !== true &&
    agentHarnessType(created.adapterType, created.adapterConfig) === connectionAdapter
  );
}

export function mergeResumedDraftRuntimeConfig({
  created,
  sameHarness,
  connection,
}: {
  created: Agent;
  sameHarness: boolean;
  connection: ProviderConnection;
}): Record<string, unknown> {
  const runtimeConfig: Record<string, unknown> = {
    ...buildNewAgentRuntimeConfig({ heartbeatEnabled: false }),
    ...(sameHarness && created.runtimeConfig && typeof created.runtimeConfig === "object"
      ? (created.runtimeConfig as Record<string, unknown>)
      : {}),
  };
  if (connection.aiConnection) {
    runtimeConfig.aiConnection = connection.aiConnection;
  } else {
    delete runtimeConfig.aiConnection;
  }
  return runtimeConfig;
}

export function mergeResumedDraftAdapterConfig({
  existingAdapterConfig,
  builtAdapterConfig,
  connection,
}: {
  existingAdapterConfig: Record<string, unknown> | undefined;
  builtAdapterConfig: Record<string, unknown>;
  connection: ProviderConnection;
}): Record<string, unknown> {
  if (!existingAdapterConfig) return builtAdapterConfig;

  const existingEnv =
    existingAdapterConfig.env &&
    typeof existingAdapterConfig.env === "object" &&
    !Array.isArray(existingAdapterConfig.env)
      ? (existingAdapterConfig.env as Record<string, EnvBinding>)
      : {};

  const preserved = Object.fromEntries(
    Object.entries(existingAdapterConfig).filter(([key, value]) => {
      if (key === "env") return false;
      if (key === "model" && (typeof value !== "string" || !value.trim())) return false;
      return value !== undefined;
    }),
  );

  const stripConflictingRouting = Boolean(connection.aiConnection);
  const mergedEnv: Record<string, EnvBinding> = {};
  for (const [key, value] of Object.entries(existingEnv)) {
    if (MANAGED_AUTH_ENV_KEYS.has(key)) continue;
    if (stripConflictingRouting && MANAGED_AI_CONFLICTING_ROUTING_ENV_KEYS.has(key)) continue;
    mergedEnv[key] = value;
  }
  Object.assign(mergedEnv, connection.env);

  const merged: Record<string, unknown> = {
    ...builtAdapterConfig,
    ...preserved,
  };
  if (Object.keys(mergedEnv).length > 0) {
    merged.env = mergedEnv;
  } else {
    delete merged.env;
  }
  return merged;
}

const DEFAULT_OPENROUTER_MODEL = "openrouter/anthropic/claude-sonnet-4.6";
const DEFAULT_COPILOT_MODEL = "gpt-5.6-luna";
const ACPX_MODEL_DISCOVERY_TIMEOUT_MS = 3_000;

const INSTRUCTION_LOCATION_ADAPTER_KEYS = new Set([
  "instructionsFilePath",
  "agentsMdPath",
  "instructionsRootPath",
  "instructionsBundleMode",
  "instructionsEntryFile",
]);

const SHARED_MIGRATION_ADAPTER_KEYS = new Set<string>(
  ADAPTER_AGNOSTIC_KEYS.filter((key) => !INSTRUCTION_LOCATION_ADAPTER_KEYS.has(key)),
);

async function discoverAcpxModelWithTimeout(input: {
  companyId: string;
  acpxAgent: "antigravity" | "copilot";
  aiConnection?: AiConnectionBinding;
  environmentId?: string | null;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const timeoutMs = input.timeoutMs ?? ACPX_MODEL_DISCOVERY_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    const requestPromise = agentsApi
      .adapterModels(input.companyId, "paperclip_runner", {
        provider: "acpx",
        acpxAgent: input.acpxAgent,
        ...(input.aiConnection ? { aiConnection: input.aiConnection } : {}),
        ...(input.environmentId ? { environmentId: input.environmentId } : {}),
      })
      .catch(() => undefined);
    const discovered = await Promise.race([requestPromise, timeoutPromise]);
    if (!Array.isArray(discovered)) return undefined;
    const first = discovered.find(
      (entry) => typeof entry?.id === "string" && entry.id.trim().length > 0,
    );
    return first?.id?.trim();
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Shared connected-provider adapter config builder used by both New Agent
 * (`AgentBasicsDialog`) and the Connect-a-model host dialog so agent creation
 * and post-connection migration produce identical wire payloads.
 */
export async function buildConnectedProviderAdapterConfig(input: {
  companyId: string;
  adapterType: string;
  connection: ProviderConnection;
  existingAdapterConfig?: Record<string, unknown>;
  defaultRunner?: AgentRunner;
  antigravityCandidateModel?: string;
  explicitModel?: string;
  environmentId?: string | null;
  discoveryTimeoutMs?: number;
}): Promise<{
  adapterType: string;
  adapterConfig: Record<string, unknown>;
}> {
  const isAntigravity = input.adapterType === "antigravity_runtime";
  const requestAdapterType = isAntigravity ? "paperclip_runner" : input.adapterType;
  let builtAdapterConfig: Record<string, unknown>;

  if (isAntigravity) {
    const savedModel =
      typeof input.existingAdapterConfig?.model === "string" &&
      input.existingAdapterConfig.model.trim()
        ? input.existingAdapterConfig.model.trim()
        : "";
    let resolvedModel =
      input.explicitModel?.trim() ||
      savedModel ||
      (input.antigravityCandidateModel ?? "");
    if (!resolvedModel) {
      if (input.connection.aiConnection?.method === "api_key") {
        resolvedModel = ANTIGRAVITY_API_KEY_DEFAULT_MODEL;
      } else {
        resolvedModel =
          (await discoverAcpxModelWithTimeout({
            companyId: input.companyId,
            acpxAgent: "antigravity",
            aiConnection: input.connection.aiConnection,
            environmentId: input.environmentId,
            timeoutMs: input.discoveryTimeoutMs,
          })) ?? ANTIGRAVITY_API_KEY_DEFAULT_MODEL;
      }
    }
    builtAdapterConfig = {
      provider: "acpx",
      acpxAgent: "antigravity",
      acpxPermissionMode: "approve-all",
      lifecycleMode: "per_turn",
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(Object.keys(input.connection.env).length > 0 ? { env: input.connection.env } : {}),
    };
  } else {
    const targetModel =
      input.explicitModel?.trim() ||
      (input.adapterType === "codex_local" ? DEFAULT_CODEX_LOCAL_MODEL : "");
    builtAdapterConfig = getUIAdapter(input.adapterType).buildAdapterConfig({
      ...defaultCreateValues,
      adapterType: input.adapterType,
      runner: "auto",
      resolvedRunner: input.defaultRunner,
      model: targetModel,
      dangerouslySkipPermissions: input.adapterType === "claude_local",
      dangerouslyBypassSandbox: false,
      envBindings: input.connection.env,
    });
  }

  const adapterConfig = mergeResumedDraftAdapterConfig({
    existingAdapterConfig: input.existingAdapterConfig,
    builtAdapterConfig,
    connection: input.connection,
  });

  return { adapterType: requestAdapterType, adapterConfig };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Builds an agent `PATCH /api/agents/:id` update payload for switching an
 * existing agent onto a newly connected managed AI provider binding, reusing
 * `buildConnectedProviderAdapterConfig` so every provider matches New Agent.
 */
export async function buildAgentUpdateForAiBinding(input: {
  companyId: string;
  agent: Pick<Agent, "adapterConfig" | "runtimeConfig" | "defaultEnvironmentId">;
  binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>;
  connectionSummary?: Pick<AiManagedConnectionSummary, "routing">;
  defaultRunner?: AgentRunner;
  antigravityCandidateModel?: string;
  discoveryTimeoutMs?: number;
}): Promise<{
  adapterType: string;
  runner: "auto";
  adapterConfig: Record<string, unknown>;
  runtimeConfig: Record<string, unknown>;
}> {
  const existingConfig = isPlainRecord(input.agent.adapterConfig)
    ? input.agent.adapterConfig
    : undefined;
  const hadExistingModel =
    existingConfig !== undefined && existingConfig.model !== undefined;
  const hadExistingEnv =
    existingConfig !== undefined &&
    isPlainRecord(existingConfig.env) &&
    Object.keys(existingConfig.env).length > 0;

  // Preserve only adapter-agnostic shared settings (ADAPTER_AGNOSTIC_KEYS minus
  // instruction-location keys) so previous-provider fields like `command` or
  // `extraArgs` never leak into the new provider, while Core's PATCH route
  // keeps managed instructions intact without requiring instructions-path
  // permissions.
  const preservedExisting: Record<string, unknown> = {};
  if (existingConfig) {
    for (const [key, value] of Object.entries(existingConfig)) {
      if (!SHARED_MIGRATION_ADAPTER_KEYS.has(key)) {
        continue;
      }
      preservedExisting[key] = value;
    }
  }

  const routing = input.connectionSummary?.routing;
  const firstRoutingModel = routing?.models?.find(
    (entry) => typeof entry?.id === "string" && entry.id.trim().length > 0,
  )?.id.trim();

  const connection: ProviderConnection = {
    env: {},
    aiConnection: input.binding,
  };

  let built: { adapterType: string; adapterConfig: Record<string, unknown> };

  if (!routing && input.binding.provider === "github") {
    const discoveredModel = await discoverAcpxModelWithTimeout({
      companyId: input.companyId,
      acpxAgent: "copilot",
      aiConnection: input.binding,
      environmentId: input.agent.defaultEnvironmentId,
      timeoutMs: input.discoveryTimeoutMs,
    });
    built = {
      adapterType: "paperclip_runner",
      adapterConfig: mergeResumedDraftAdapterConfig({
        existingAdapterConfig: preservedExisting,
        builtAdapterConfig: {
          provider: "acpx",
          acpxAgent: "copilot",
          acpxPermissionMode: "approve-all",
          lifecycleMode: "per_turn",
          model: discoveredModel || DEFAULT_COPILOT_MODEL,
        },
        connection,
      }),
    };
  } else {
    let targetAdapter: string;
    let explicitModel: string | undefined;

    if (routing?.kind === "openrouter") {
      targetAdapter = "opencode_local";
      explicitModel = firstRoutingModel || DEFAULT_OPENROUTER_MODEL;
    } else if (routing?.kind === "bedrock") {
      targetAdapter = "claude_local";
      explicitModel = firstRoutingModel;
    } else if (routing) {
      const candidateHarnesses: readonly string[] =
        routing.kind === "plugin" && routing.harnesses?.length
          ? routing.harnesses
          : routing.protocol === "messages"
            ? ["claude_local"]
            : routing.protocol === "responses"
              ? ["codex_local"]
              : ["opencode_local", "hermes_local"];
      const compatibleHarness = candidateHarnesses.find((harness) =>
        isAiRoutingCompatible(routing, harness),
      );
      if (!compatibleHarness) {
        throw new Error(
          "This model provider connection does not support any compatible agent harness.",
        );
      }
      targetAdapter = compatibleHarness;
      explicitModel = firstRoutingModel;
    } else {
      switch (input.binding.provider) {
        case "anthropic":
          targetAdapter = "claude_local";
          break;
        case "openai":
          targetAdapter = "codex_local";
          break;
        case "google":
          targetAdapter = "antigravity_runtime";
          break;
        case "xai":
          targetAdapter = "grok_local";
          break;
        case "openrouter":
          targetAdapter = "opencode_local";
          explicitModel = DEFAULT_OPENROUTER_MODEL;
          break;
        default:
          targetAdapter = "opencode_local";
          break;
      }
    }

    built = await buildConnectedProviderAdapterConfig({
      companyId: input.companyId,
      adapterType: targetAdapter,
      connection,
      existingAdapterConfig: preservedExisting,
      defaultRunner: input.defaultRunner,
      antigravityCandidateModel: input.antigravityCandidateModel,
      explicitModel,
      environmentId: input.agent.defaultEnvironmentId,
      discoveryTimeoutMs: input.discoveryTimeoutMs,
    });
  }

  const nextAdapterConfig: Record<string, unknown> = { ...built.adapterConfig };
  // On same-harness merged PATCHes, explicitly clear stale starter `model` with
  // an empty string rather than `null` (which Paperclip Runner rejects).
  if (hadExistingModel && nextAdapterConfig.model === undefined) {
    nextAdapterConfig.model = "";
  }
  // PATCH /api/agents/:id preserves an omitted `env` across harness changes
  // (ADAPTER_AGNOSTIC_KEYS), so explicitly send `env: {}` when stripping old
  // provider credentials/routing vars cleared the last entry.
  if (hadExistingEnv && nextAdapterConfig.env === undefined) {
    nextAdapterConfig.env = {};
  }

  const nextRuntimeConfig: Record<string, unknown> = {
    ...(isPlainRecord(input.agent.runtimeConfig) ? input.agent.runtimeConfig : {}),
    aiConnection: input.binding,
  };
  if ("cloudTrialInference" in nextRuntimeConfig) {
    nextRuntimeConfig.cloudTrialInference = false;
  }

  return {
    adapterType: built.adapterType,
    runner: "auto",
    adapterConfig: nextAdapterConfig,
    runtimeConfig: nextRuntimeConfig,
  };
}
