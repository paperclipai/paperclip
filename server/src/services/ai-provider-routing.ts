import { OPENROUTER_ATTRIBUTION_HEADERS, isOpenRouterUrl, openRouterClaudeHeaders, openRouterCodexHeaders } from "@paperclipai/shared/openrouter-attribution";
import { isSparkMaaSUrl, SPARKMAAS_MODELS } from "@paperclipai/shared/ai-provider-routing";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  aiRoutingBaseUrl,
  aiRoutingModel,
  type AiProviderRouting,
} from "@paperclipai/shared";

/** Projects one authoritative connection into an isolated harness environment. */
export function managedProviderRouting(
  route: AiProviderRouting,
  harness: string,
  credential: string,
  model: string,
) {
  const env: Record<string, string> = {};
  const config: Record<string, unknown> = {};
  let codexConfig = "";
  let hermesConfig = "";
  let hermesProviderPlugin = "";
  const baseUrl = aiRoutingBaseUrl(route, harness);
  const openrouter = isOpenRouterUrl(baseUrl);
  const sparkModel = model.replace(/^paperclip\//, "");
  const sparkOptions = route.protocol === "chat" && isSparkMaaSUrl(baseUrl) && SPARKMAAS_MODELS.some(({ id }) => id === sparkModel)
    ? { thinking: { type: "disabled" }, temperature: 1, top_p: 0.95, max_completion_tokens: 8192 }
    : undefined;
  if (route.kind === "bedrock") {
    env.CLAUDE_CODE_USE_BEDROCK = "1";
    env.AWS_REGION = route.region!;
    env.AWS_DEFAULT_REGION = route.region!;
    env.AWS_EC2_METADATA_DISABLED = "true";
    env.AWS_BEARER_TOKEN_BEDROCK = credential;
  } else if (harness === "codex_local") {
    env.PAPERCLIP_AI_PROVIDER_KEY = credential;
    codexConfig = `model_provider = "paperclip"\n[model_providers.paperclip]\nname = "Paperclip connection"\nbase_url = ${JSON.stringify(baseUrl)}\nwire_api = "responses"\nrequires_openai_auth = false\n${route.auth === "none" ? "" : 'env_key = "PAPERCLIP_AI_PROVIDER_KEY"\n'}`;
    if (openrouter) codexConfig += openRouterCodexHeaders();
  } else if (harness === "claude_local") {
    env.ANTHROPIC_BASE_URL = baseUrl;
    if (openrouter) env.ANTHROPIC_CUSTOM_HEADERS = openRouterClaudeHeaders();
    env[
      route.auth === "api_key" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"
    ] = credential;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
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
  } else if (harness === "opencode_local") {
    const provider = route.kind === "openrouter" ? "openrouter" : "paperclip";
    if (route.kind === "openrouter") env.OPENROUTER_API_KEY = credential;
    else {
      env.PAPERCLIP_AI_PROVIDER_KEY = credential;
      env.PAPERCLIP_AI_PROVIDER_URL = baseUrl;
    }
    const id = model.startsWith(`${provider}/`)
      ? model.slice(provider.length + 1)
      : model;
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider: {
        [provider]: {
          ...(provider === "paperclip"
            ? { npm: "@ai-sdk/openai-compatible", name: "Paperclip connection" }
            : {}),
          options: { baseURL: baseUrl, apiKey: credential, ...(openrouter ? { headers: OPENROUTER_ATTRIBUTION_HEADERS } : {}) },
          models: id ? { [id]: { name: id, ...(sparkOptions ? { temperature: false, options: sparkOptions } : {}) } } : {},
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
    if (sparkOptions) {
      env.CUSTOM_BASE_URL = baseUrl;
      hermesConfig = `model:\n  provider: "paperclip-sparkmaas"\n  default: ${JSON.stringify(sparkModel)}\n  base_url: ${JSON.stringify(baseUrl)}\n  api_mode: "chat_completions"\n`;
      hermesProviderPlugin = `from providers import register_provider
from providers.base import ProviderProfile

class PaperclipSparkMaaSProfile(ProviderProfile):
    def default_reasoning_config(self, model=None):
        return {"enabled": False}

    def build_api_kwargs_extras(self, *, reasoning_config=None, **context):
        thinking = "enabled" if (reasoning_config or {}).get("enabled") else "disabled"
        return {"thinking": {"type": thinking}, "top_p": 0.95}, {"temperature": 1}

    def max_tokens_param(self, *, base_url, model=""):
        if (base_url or "").rstrip("/") == ${JSON.stringify(baseUrl)}:
            return "max_completion_tokens"
        return None

register_provider(PaperclipSparkMaaSProfile(
    name="paperclip-sparkmaas",
    display_name="SparkMaaS",
    env_vars=("OPENAI_API_KEY",),
    secret_env_vars=("OPENAI_API_KEY",),
    base_url=${JSON.stringify(baseUrl)},
    hostnames=("maas-api.cn-huabei-1.xf-yun.com",),
    api_mode="chat_completions",
    supports_model_listing=False,
    supports_health_check=False,
    fallback_models=("spark-x2.6", "spark-x2.6-4b"),
    model_capabilities={model: {"supports_reasoning": True, "supports_tools": True, "supports_vision": False}
                        for model in ("spark-x2.6", "spark-x2.6-4b")},
    fixed_temperature=1,
    default_max_tokens=8192,
    forwards_max_tokens=True,
    default_aux_model=${JSON.stringify(sparkModel)},
))
`;
    }
  }
  if (openrouter && hermesConfig) hermesConfig += `  default_headers: ${JSON.stringify(OPENROUTER_ATTRIBUTION_HEADERS)}\n`;
  return { env, config, codexConfig, hermesConfig, hermesProviderPlugin };
}

export async function writeManagedProviderConfig(home: string, projected: ReturnType<typeof managedProviderRouting>) {
  if (projected.hermesProviderPlugin) {
    const pluginHome = path.join(home, "plugins", "model-providers", "paperclip-sparkmaas");
    await mkdir(pluginHome, { recursive: true, mode: 0o700 });
    await writeFile(path.join(pluginHome, "plugin.yaml"), 'name: paperclip-sparkmaas\nkind: model-provider\nversion: "1.0.0"\n', { mode: 0o600 });
    await writeFile(path.join(pluginHome, "__init__.py"), projected.hermesProviderPlugin, { mode: 0o600 });
  }
  if (projected.hermesConfig) await writeFile(path.join(home, "config.yaml"), projected.hermesConfig, { mode: 0o600 });
  if (projected.codexConfig) await writeFile(path.join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n' + projected.codexConfig, { mode: 0o600 });
}
