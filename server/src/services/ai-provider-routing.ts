import { OPENROUTER_ATTRIBUTION_HEADERS, isOpenRouterUrl, openRouterClaudeHeaders, openRouterCodexHeaders } from "@paperclipai/shared/openrouter-attribution";
import {
  aiRoutingBaseUrl,
  aiRoutingModel,
  type AiProviderRouting,
} from "@paperclipai/shared";

const DEFAULT_OPENCODE_CUSTOM_CONTEXT_WINDOW = 128_000;

function openCodeModelCapabilities(
  route: AiProviderRouting,
  provider: string,
  id: string,
  model: string,
): { attachment?: boolean; modalities?: AiProviderRouting["models"][number]["modalities"] } | undefined {
  const entry = route.models?.find((candidate) =>
    candidate.id === id || candidate.id === model || candidate.id === `${provider}/${id}`,
  );
  if (!entry) return undefined;
  const capabilities: { attachment?: boolean; modalities?: AiProviderRouting["models"][number]["modalities"] } = {};
  if (entry.attachment !== undefined) capabilities.attachment = entry.attachment;
  if (entry.modalities !== undefined) capabilities.modalities = entry.modalities;
  return Object.keys(capabilities).length > 0 ? capabilities : undefined;
}

function openCodeCustomModelLimit(
  contextWindow?: number,
  outputLimit?: number,
): { context: number; output: number } {
  if (typeof contextWindow === "number" && Number.isInteger(contextWindow) && contextWindow >= 1024 && contextWindow <= 100_000_000) {
    const output =
      typeof outputLimit === "number"
      && Number.isInteger(outputLimit)
      && outputLimit >= 256
      && outputLimit <= contextWindow
        ? outputLimit
        : 0;
    return { context: contextWindow, output };
  }
  return { context: DEFAULT_OPENCODE_CUSTOM_CONTEXT_WINDOW, output: 0 };
}

/** Projects one authoritative connection into an isolated harness environment. */
export function managedProviderRouting(
  route: AiProviderRouting,
  harness: string,
  credential: string,
  model: string,
  options?: { contextWindow?: number; outputLimit?: number },
) {
  const env: Record<string, string> = {};
  const config: Record<string, unknown> = {};
  let codexConfig = "";
  let hermesConfig = "";
  const baseUrl = aiRoutingBaseUrl(route, harness);
  const openrouter = isOpenRouterUrl(baseUrl);
  if (route.kind === "bedrock") {
    env.CLAUDE_CODE_USE_BEDROCK = "1";
    env.AWS_REGION = route.region!;
    env.AWS_DEFAULT_REGION = route.region!;
    env.AWS_EC2_METADATA_DISABLED = "true";
    env.AWS_BEARER_TOKEN_BEDROCK = credential;
  } else if (harness === "codex_local") {
    env.PAPERCLIP_AI_PROVIDER_KEY = credential;
    env.PAPERCLIP_AI_PROVIDER_URL = baseUrl;
    if (route.auth === "none") env.PAPERCLIP_AI_PROVIDER_AUTH = "none";
    if (openrouter) env.PAPERCLIP_AI_PROVIDER_OPENROUTER = "1";
    codexConfig = `model_provider = "paperclip"\n[model_providers.paperclip]\nname = "Paperclip connection"\nbase_url = ${JSON.stringify(baseUrl)}\nwire_api = "responses"\nrequires_openai_auth = false\n${route.auth === "none" ? "" : 'env_key = "PAPERCLIP_AI_PROVIDER_KEY"\n'}`;
    if (openrouter) codexConfig += openRouterCodexHeaders();
  } else if (harness === "claude_local") {
    env.ANTHROPIC_BASE_URL = baseUrl;
    if (openrouter) env.ANTHROPIC_CUSTOM_HEADERS = openRouterClaudeHeaders();
    env[
      route.auth === "api_key" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"
    ] = credential;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    if (
      route.kind === "boundless" ||
      route.kind === "youcom-inference" ||
      route.kind === "microsoft-foundry" ||
      route.kind === "aws-agentcore"
    ) {
      env.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT = "1";
    }
    if (model) {
      env.ANTHROPIC_MODEL = model;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
      env.CLAUDE_CODE_SUBAGENT_MODEL = model;
    }
  } else if (harness === "pi_local" && route.kind === "openrouter") {
    env.OPENROUTER_API_KEY = credential;
    config.model = aiRoutingModel(route, harness, model);
  } else if (
    harness === "pi_local" &&
    (route.kind === "microsoft-foundry" || route.kind === "aws-agentcore")
  ) {
    const provider = "paperclip";
    const id = model.startsWith(`${provider}/`)
      ? model.slice(provider.length + 1)
      : model;
    const models = (route.models ?? []).map((entry) => {
      const cleanId = entry.id.startsWith(`${provider}/`)
        ? entry.id.slice(provider.length + 1)
        : entry.id;
      return { id: cleanId, name: entry.label ?? cleanId };
    });
    if (id && !models.some((entry) => entry.id === id)) {
      models.unshift({ id, name: id });
    }
    env.AZURE_OPENAI_API_KEY = credential;
    env.PAPERCLIP_PI_PROVIDERS = JSON.stringify({
      [provider]: {
        baseUrl,
        api: route.protocol === "chat" ? "openai-completions" : "openai-responses",
        apiKey: "AZURE_OPENAI_API_KEY",
        models,
      },
    });
    config.model = aiRoutingModel(route, harness, model);
  } else if (harness === "opencode_local") {
    const provider = route.kind === "openrouter" ? "openrouter" : "paperclip";
    const validContextWindow =
      typeof options?.contextWindow === "number"
      && Number.isInteger(options.contextWindow)
      && options.contextWindow >= 1024
      && options.contextWindow <= 100_000_000
        ? options.contextWindow
        : undefined;
    const validOutputLimit =
      validContextWindow !== undefined
      && typeof options?.outputLimit === "number"
      && Number.isInteger(options.outputLimit)
      && options.outputLimit >= 256
      && options.outputLimit <= validContextWindow
        ? options.outputLimit
        : undefined;
    if (route.kind === "openrouter") env.OPENROUTER_API_KEY = credential;
    else {
      env.PAPERCLIP_AI_PROVIDER_KEY = credential;
      env.PAPERCLIP_AI_PROVIDER_URL = baseUrl;
    }
    if (validContextWindow !== undefined) {
      env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW = String(validContextWindow);
      if (validOutputLimit !== undefined) {
        env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT = String(validOutputLimit);
      }
    }
    const id = model.startsWith(`${provider}/`)
      ? model.slice(provider.length + 1)
      : model;
    const modelLimit =
      validContextWindow !== undefined
        ? openCodeCustomModelLimit(validContextWindow, validOutputLimit)
        : provider === "paperclip"
          ? openCodeCustomModelLimit()
          : undefined;
    const modelCapabilities = id
      ? openCodeModelCapabilities(route, provider, id, model)
      : undefined;
    if (modelCapabilities) {
      env.PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES = JSON.stringify(modelCapabilities);
    }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider: {
        [provider]: {
          ...(provider === "paperclip"
            ? { npm: "@ai-sdk/openai-compatible", name: "Paperclip connection" }
            : {}),
          options: { baseURL: baseUrl, apiKey: credential, ...(openrouter ? { headers: OPENROUTER_ATTRIBUTION_HEADERS } : {}) },
          models: id
            ? {
                [id]: {
                  name: id,
                  ...(modelCapabilities ?? {}),
                  ...(modelLimit ? { limit: modelLimit } : {}),
                },
              }
            : {},
        },
      },
      enabled_providers: [provider],
    });
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    config.model = aiRoutingModel(route, harness, model);
  } else if (harness === "hermes_local") {
    env.OPENAI_BASE_URL = baseUrl;
    env.OPENAI_API_KEY = credential;
    env.OPENROUTER_API_KEY = route.kind === "openrouter" ? credential : "";
    config.provider = route.kind === "openrouter" ? "openrouter" : "auto";
    // Hermes now reads custom endpoint routing from config.yaml, not OPENAI_BASE_URL.
    // Hermes strips OPENAI_API_KEY from terminal children. A custom variable
    // would expose the reusable gateway key to task-controlled shell commands.
    hermesConfig = `model:\n  provider: ${route.kind === "openrouter" ? '"openrouter"' : '"custom"'}\n  default: ${JSON.stringify(model)}\n  base_url: ${JSON.stringify(baseUrl)}\n  api_mode: "chat_completions"\n${route.auth === "none" ? "" : '  api_key: "${OPENAI_API_KEY}"\n'}`;
  }
  if (openrouter && hermesConfig) hermesConfig += `  default_headers: ${JSON.stringify(OPENROUTER_ATTRIBUTION_HEADERS)}\n`;
  return { env, config, codexConfig, hermesConfig };
}
