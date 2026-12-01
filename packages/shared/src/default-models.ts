import { z } from "zod";
import { agentHarnessType } from "./agent-runner.js";
import type { AiAuthMethod, AiConnectionBinding, AiProvider } from "./ai-connections.js";

/**
 * Company default models. "everyday" is the model new agents and hires get;
 * "light" is for built-in helper agents (such as the Summarizer) and small
 * background jobs. Only the newest models are offered; older ones are flagged.
 */
export const DEFAULT_MODEL_CATEGORIES = ["everyday", "light"] as const;
export type DefaultModelCategory = (typeof DEFAULT_MODEL_CATEGORIES)[number];

export interface CurrentAgentModel {
  id: string;
  label: string;
  aiProvider: Extract<AiProvider, "openai" | "anthropic">;
  /** Paperclip Runner profile the model runs on. */
  runner: { provider: "codex" } | { provider: "acpx"; acpxAgent: "claude" };
}

export const CURRENT_AGENT_MODELS: readonly CurrentAgentModel[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", aiProvider: "openai", runner: { provider: "codex" } },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", aiProvider: "anthropic", runner: { provider: "acpx", acpxAgent: "claude" } },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", aiProvider: "anthropic", runner: { provider: "acpx", acpxAgent: "claude" } },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", aiProvider: "anthropic", runner: { provider: "acpx", acpxAgent: "claude" } },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", aiProvider: "anthropic", runner: { provider: "acpx", acpxAgent: "claude" } },
];

/** Models no agent may be configured with, in any harness. */
export const BLOCKED_AGENT_MODELS = ["gpt-6.1-sol"] as const;

export const DEFAULT_MODEL_FALLBACKS: Record<DefaultModelCategory, string> = {
  everyday: "gpt-6.2-sol",
  light: "claude-haiku-5-5",
};

/** Drops an OpenCode/OpenRouter style "vendor/" prefix and surrounding space. */
export function normalizeAgentModelId(model: unknown): string {
  if (typeof model !== "string") return "";
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function currentAgentModel(model: unknown): CurrentAgentModel | null {
  const id = normalizeAgentModelId(model);
  return CURRENT_AGENT_MODELS.find((candidate) => candidate.id === id) ?? null;
}

export function isBlockedAgentModel(model: unknown): boolean {
  const id = normalizeAgentModelId(model);
  return (BLOCKED_AGENT_MODELS as readonly string[]).includes(id);
}

/**
 * True for an OpenAI GPT or Anthropic Claude model that is not one of the
 * newest models. Other families (Grok, Gemini, OpenRouter catalog models) are
 * not judged here.
 */
export function isOutdatedAgentModel(model: unknown): boolean {
  const id = normalizeAgentModelId(model);
  if (!id || currentAgentModel(id)) return false;
  return /^(gpt-|claude-)/.test(id);
}

/**
 * The entries a model picker shows: outdated and blocked GPT/Claude models are
 * hidden, except the one the agent is set to now, which stays with a marked label
 * so the picker still shows what is configured. Other families pass through.
 */
export function pickerAgentModels<T extends { id: string; label: string }>(models: readonly T[], selected?: string | null): T[] {
  const selectedId = normalizeAgentModelId(selected);
  return models.flatMap((model) => {
    const id = normalizeAgentModelId(model.id);
    const blocked = isBlockedAgentModel(id);
    if (!blocked && !isOutdatedAgentModel(id)) return [model];
    if (!selectedId || id !== selectedId) return [];
    return [{ ...model, label: `${model.label} (${blocked ? "not allowed" : "outdated"})` }];
  });
}

export const BLOCKED_AGENT_MODEL_MESSAGE = "gpt-6.1-sol is not allowed. Use gpt-6.2-sol or another current model.";

export const updateCompanyDefaultModelSchema = z.object({
  category: z.enum(DEFAULT_MODEL_CATEGORIES),
  connectionId: z.string().uuid(),
  grantId: z.string().uuid(),
  model: z.string().trim().min(1).max(256),
}).strict().superRefine((value, ctx) => {
  if (!currentAgentModel(value.model) || value.model !== normalizeAgentModelId(value.model)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["model"], message: "Choose one of the current models" });
  }
});
export type UpdateCompanyDefaultModel = z.infer<typeof updateCompanyDefaultModelSchema>;

export interface CompanyDefaultModel {
  category: DefaultModelCategory;
  /** Null until someone picks a connection for this row. */
  connectionId: string | null;
  grantId: string | null;
  aiProvider: AiProvider | null;
  model: string;
  configured: boolean;
}

export interface DefaultModelConnectionChoice {
  connectionId: string;
  grantId: string;
  name: string;
  aiProvider: AiProvider;
  method: AiAuthMethod;
  status: "connected" | "needs_attention" | "expired" | "revoked";
  /** Current models this connection can run. */
  models: string[];
}

export interface DefaultModelAgentUsage {
  id: string;
  name: string;
  model: string | null;
  builtIn: boolean;
  outdated: boolean;
  /** The default row this agent currently matches, if any. */
  category: DefaultModelCategory | null;
}

export interface CompanyDefaultModelsView {
  canManage: boolean;
  defaults: CompanyDefaultModel[];
  connections: DefaultModelConnectionChoice[];
  agents: DefaultModelAgentUsage[];
  models: CurrentAgentModel[];
}

/** A resolved default with a usable shared connection. */
export interface ResolvedDefaultModel {
  category: DefaultModelCategory;
  model: string;
  binding: Extract<AiConnectionBinding, { mode: "shared" }> | null;
}

function nonEmpty(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function harnessForModel(model: CurrentAgentModel) {
  return model.runner.provider === "codex" ? "codex_local" : "claude_local";
}

/**
 * Applies a company default to a new agent's requested configuration. The
 * default never overrides an explicit model, and never switches the harness
 * the caller picked: it only fills the model (and the shared connection, when
 * none was given) for a matching harness. Returns null when it does not apply.
 */
export function applyDefaultModelToNewAgent(
  input: { adapterType: string; adapterConfig?: Record<string, unknown> | null; runtimeConfig?: Record<string, unknown> | null },
  resolved: ResolvedDefaultModel,
): { adapterType: string; adapterConfig: Record<string, unknown>; runtimeConfig: Record<string, unknown> } | null {
  const adapterConfig = { ...(input.adapterConfig ?? {}) };
  if (nonEmpty(adapterConfig.model)) return null;
  const model = currentAgentModel(resolved.model);
  if (!model) return null;
  const wanted = harnessForModel(model);
  const runnerWithoutProvider = input.adapterType === "paperclip_runner" && adapterConfig.provider === undefined;
  if (!runnerWithoutProvider && agentHarnessType(input.adapterType, adapterConfig) !== wanted) return null;
  if (input.adapterType === "paperclip_runner") Object.assign(adapterConfig, model.runner);
  adapterConfig.model = model.id;
  const runtimeConfig = { ...(input.runtimeConfig ?? {}) };
  const requestedBinding = runtimeConfig.aiConnection as { provider?: unknown } | undefined;
  if (requestedBinding && requestedBinding.provider !== model.aiProvider) return null;
  if (!requestedBinding && resolved.binding) runtimeConfig.aiConnection = { ...resolved.binding };
  return { adapterType: input.adapterType, adapterConfig, runtimeConfig };
}
