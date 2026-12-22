import {
  agentHarnessType,
  type Agent,
  type EnvBinding,
} from "@paperclipai/shared";
import { buildNewAgentRuntimeConfig } from "@/lib/new-agent-runtime-config";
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
