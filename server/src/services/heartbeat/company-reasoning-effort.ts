import { claudeLocalReasoningEffortsForModel, DEFAULT_CLAUDE_LOCAL_MODEL } from "@paperclipai/adapter-claude-local";
import { codexLocalReasoningEffortsForModel, DEFAULT_CODEX_LOCAL_MODEL } from "@paperclipai/adapter-codex-local";
import { grokLocalReasoningEffortsForModel } from "@paperclipai/adapter-grok-local";
import { agentHarnessType, effortRank, MODEL_ROUTER_EFFORT_ORDER } from "@paperclipai/shared";

const effortKeys = ["modelReasoningEffort", "reasoningEffort", "effort", "thinking", "variant"];

/** Fill the adapter's effort field after the run's explicit overrides have resolved. */
export function withCompanyReasoningEffort(
  adapterType: string,
  config: Record<string, unknown>,
  companyEffort: string | null | undefined,
): Record<string, unknown> {
  if (!companyEffort || !MODEL_ROUTER_EFFORT_ORDER.some((value) => value === companyEffort) || effortKeys.some((key) => {
    const value = config[key];
    return typeof value === "string" && value.trim() !== "";
  })) return config;

  const harness = agentHarnessType(adapterType, config);
  const model = typeof config.model === "string" ? config.model : "";
  let field: string;
  let allowed: readonly string[];
  switch (harness) {
    case "codex_local":
      field = "modelReasoningEffort";
      allowed = codexLocalReasoningEffortsForModel(model || DEFAULT_CODEX_LOCAL_MODEL);
      break;
    case "claude_local":
      field = adapterType === "paperclip_runner" ? "modelReasoningEffort" : "effort";
      allowed = claudeLocalReasoningEffortsForModel(model || DEFAULT_CLAUDE_LOCAL_MODEL);
      break;
    case "grok_local":
      field = "reasoningEffort";
      allowed = grokLocalReasoningEffortsForModel(model);
      break;
    case "kimi_local":
      field = "effort";
      allowed = ["low", "high", "max"];
      if (companyEffort === "medium") return { ...config, [field]: "high" };
      break;
    case "pi_local":
      if (adapterType === "paperclip_runner") return config;
      field = "thinking";
      allowed = ["minimal", "low", "medium", "high", "xhigh"];
      break;
    case "opencode_local":
      field = "variant";
      allowed = MODEL_ROUTER_EFFORT_ORDER.slice(0, -1);
      break;
    default:
      return config;
  }

  const effort = [...allowed].reverse().find((value) => effortRank(value) <= effortRank(companyEffort)) ?? allowed[0];
  return effort ? { ...config, [field]: effort } : config;
}
