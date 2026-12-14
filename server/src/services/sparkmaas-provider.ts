import { isSparkMaaSUrl, SPARKMAAS_BASE_URL, SPARKMAAS_MODELS } from "@paperclipai/shared/ai-provider-routing";

const provider = "paperclip-sparkmaas";
const options = { thinking: { type: "disabled" }, temperature: 1, top_p: 0.95, max_completion_tokens: 8192 };

export function sparkMaaSModel(baseUrl: string, model: string) {
  if (!isSparkMaaSUrl(baseUrl)) return undefined;
  const id = model.replace(/^paperclip\//, "");
  return SPARKMAAS_MODELS.find(candidate => candidate.id === id)?.id;
}

export const sparkMaaSOpenCodeModel = { temperature: false, options };

export function sparkMaaSHermesConfig(model: string) {
  const directory = `plugins/model-providers/${provider}`;
  const source = `from providers import register_provider
from providers.base import ProviderProfile

MODELS = tuple(${JSON.stringify(SPARKMAAS_MODELS.map(({ id }) => id))})

class PaperclipSparkMaaSProfile(ProviderProfile):
    def default_reasoning_config(self, model=None):
        return {"enabled": False}

    def build_api_kwargs_extras(self, *, reasoning_config=None, **context):
        thinking = "enabled" if (reasoning_config or {}).get("enabled") else "disabled"
        return {"thinking": {"type": thinking}, "top_p": ${options.top_p}}, {"temperature": ${options.temperature}}

    def max_tokens_param(self, *, base_url, model=""):
        if (base_url or "").rstrip("/") == ${JSON.stringify(SPARKMAAS_BASE_URL)}:
            return "max_completion_tokens"
        return None

register_provider(PaperclipSparkMaaSProfile(
    name=${JSON.stringify(provider)},
    display_name="SparkMaaS",
    env_vars=("OPENAI_API_KEY",),
    secret_env_vars=("OPENAI_API_KEY",),
    base_url=${JSON.stringify(SPARKMAAS_BASE_URL)},
    hostnames=(${JSON.stringify(new URL(SPARKMAAS_BASE_URL).hostname)},),
    api_mode="chat_completions",
    supports_model_listing=False,
    supports_health_check=False,
    fallback_models=MODELS,
    model_capabilities={model: {"supports_reasoning": True, "supports_tools": True, "supports_vision": False}
                        for model in MODELS},
    fixed_temperature=${options.temperature},
    default_max_tokens=${options.max_completion_tokens},
    forwards_max_tokens=True,
    default_aux_model=${JSON.stringify(model)},
))
`;
  return {
    env: { CUSTOM_BASE_URL: SPARKMAAS_BASE_URL },
    hermesConfig: `model:
  provider: ${JSON.stringify(provider)}
  default: ${JSON.stringify(model)}
  base_url: ${JSON.stringify(SPARKMAAS_BASE_URL)}
  api_mode: "chat_completions"
`,
    extraFiles: [
      { path: `${directory}/plugin.yaml`, content: `name: ${provider}\nkind: model-provider\nversion: "1.0.0"\n` },
      { path: `${directory}/__init__.py`, content: source },
    ],
  };
}
