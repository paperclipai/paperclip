import {
  ANTIGRAVITY_GENERATED_MODEL_CATALOG,
  agentHarnessType,
  formatAntigravityModelId,
  parseAntigravityModelId,
  resolveFrontierModel,
  selectSupportedReasoningEffort,
  type AntigravityModelLevel,
  type ModelCatalogEntry,
  type TaskModelOverrideInput,
  type TaskReasoningEffort,
} from "@paperclipai/shared";
import { codexLocalReasoningEffortsForModel, DEFAULT_CODEX_LOCAL_MODEL } from "@paperclipai/adapter-codex-local";
import { claudeLocalReasoningEffortsForModel, resolveClaudeModel } from "@paperclipai/adapter-claude-local";
import { grokLocalReasoningEffortsForModel, DEFAULT_GROK_LOCAL_MODEL } from "@paperclipai/adapter-grok-local";
import { listAdapterModels } from "../adapters/registry.js";
import { unprocessable } from "../errors.js";

export interface AgentModelRuntimeTarget {
  adapterType: string;
  adapterConfig?: Record<string, unknown> | null;
  runtimeConfig?: Record<string, unknown> | null;
}

export interface AgentModelRuntimeSummary {
  harness: string;
  model: string | null;
  reasoningEffort: string | null;
}

export type TaskModelAssigneeAdapterOverrides = {
  adapterConfig: Record<string, unknown>;
};

export interface ResolvedTaskModelOverride {
  assigneeAdapterOverrides: TaskModelAssigneeAdapterOverrides;
  applied: {
    model: string | null;
    modelTier: "default" | "frontier" | null;
    reasoningEffort: string | null;
  };
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asConfigRecord(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return config && typeof config === "object" && !Array.isArray(config) ? config : {};
}

/**
 * Extract non-sensitive model/harness metadata for `list_agents` and `get_agent`
 * so coordinator agents can inspect teammates' current models before delegating.
 */
export function summarizeAgentModelRuntime(agent: AgentModelRuntimeTarget): AgentModelRuntimeSummary {
  const config = asConfigRecord(agent.adapterConfig);
  const harness = agentHarnessType(agent.adapterType, config);
  const model = readTrimmedString(config.model);
  const reasoningEffort =
    readTrimmedString(config.modelReasoningEffort) ??
    readTrimmedString(config.reasoningEffort) ??
    readTrimmedString(config.effort) ??
    readTrimmedString(config.piThinkingLevel) ??
    readTrimmedString(config.thinking) ??
    readTrimmedString(config.variant) ??
    null;
  return { harness, model, reasoningEffort };
}

function resolveCatalogAdapterType(adapterType: string, config: Record<string, unknown>): string {
  if (adapterType === "cursor_cloud") return "cursor";
  if (adapterType !== "paperclip_runner") return adapterType;
  const provider = readTrimmedString(config.provider);
  const acpxAgent = readTrimmedString(config.acpxAgent);
  if (provider === "acpx") {
    if (acpxAgent === "codex") return "codex_local";
    if (acpxAgent === "grok") return "grok_local";
    if (acpxAgent === "kimi") return "kimi_local";
    if (acpxAgent === "antigravity") return "antigravity";
    if (acpxAgent === "cursor") return "cursor";
    if (acpxAgent === "pi") return "pi_local";
    return "claude_local";
  }
  if (provider === "claude_managed") return "claude_local";
  if (provider === "opencode") return "opencode_local";
  if (provider === "cursor_cloud") return "cursor";
  return "codex_local";
}

function resolveEffortConfigKey(adapterType: string, config: Record<string, unknown>): string | null {
  if (adapterType === "paperclip_runner") {
    const provider = readTrimmedString(config.provider);
    const acpxAgent = readTrimmedString(config.acpxAgent);
    if (provider === "codex" || !provider) return "modelReasoningEffort";
    if (provider === "acpx" && (acpxAgent === "claude" || !acpxAgent)) return "modelReasoningEffort";
    if (provider === "acpx" && acpxAgent === "grok") return "reasoningEffort";
    if (provider === "acpx" && acpxAgent === "pi") return "piThinkingLevel";
    // Antigravity encodes thinking level in Gemini model IDs; Runner OpenCode,
    // Claude Managed, Cursor Cloud, and other ACPX agents do not accept a separate
    // per-task effort key in native provider input.
    return null;
  }
  if (adapterType === "codex_local") return "modelReasoningEffort";
  if (adapterType === "claude_local" || adapterType === "kimi_local") return "effort";
  if (adapterType === "grok_local") return "reasoningEffort";
  if (adapterType === "opencode_local") return "variant";
  if (adapterType === "pi_local") return "thinking";
  return "reasoningEffort";
}

function supportedEffortsForCatalogAdapter(
  catalogAdapter: string,
  model: string | null,
  effortKey: string | null,
): readonly string[] | null {
  if (effortKey === "piThinkingLevel") return ["low", "high", "max"];
  if (effortKey === "thinking") return ["low", "medium", "high", "xhigh"];
  if (!model) return null;
  if (catalogAdapter === "codex_local") return codexLocalReasoningEffortsForModel(model);
  if (catalogAdapter === "claude_local") return claudeLocalReasoningEffortsForModel(model);
  if (catalogAdapter === "grok_local") return grokLocalReasoningEffortsForModel(model);
  return null;
}

const ISSUE_EFFORT_OVERRIDE_KEYS = ["modelReasoningEffort", "reasoningEffort", "thinkingEffort", "effort"] as const;
/** Runner task projection reads these aliases, in this order. */
const RUNNER_EFFORT_ALIAS_KEYS = ["modelReasoningEffort", "reasoningEffort", "effort"] as const;

function plainEnvBindings(config: Record<string, unknown>): Record<string, unknown> {
  const env = asConfigRecord(config.env as Record<string, unknown> | null);
  const plain: Record<string, unknown> = {};
  for (const [key, binding] of Object.entries(env)) {
    if (typeof binding === "string") plain[key] = binding;
    else if (binding && typeof binding === "object" && "type" in binding
      && (binding as { type?: unknown }).type === "plain"
      && typeof (binding as { value?: unknown }).value === "string") {
      plain[key] = (binding as unknown as { value: string }).value;
    }
  }
  return plain;
}

/** The model the run will use, following the harness runtime rules. */
function resolveIssueEffortModel(
  adapterType: string,
  catalogAdapter: string,
  agentConfig: Record<string, unknown>,
  overrideConfig: Record<string, unknown>,
): string | null {
  const model = readTrimmedString(overrideConfig.model) ?? readTrimmedString(agentConfig.model);
  if (catalogAdapter === "grok_local") {
    // Runner Grok runs grok-4.7 when the model is unset or grok-build.
    if (adapterType === "paperclip_runner" && (!model || model === DEFAULT_GROK_LOCAL_MODEL)) return "grok-4.7";
    return model ?? DEFAULT_GROK_LOCAL_MODEL;
  }
  if (catalogAdapter === "claude_local") {
    // ANTHROPIC_MODEL in the agent env decides when no model is set.
    return resolveClaudeModel(model, plainEnvBindings(agentConfig)) || null;
  }
  return model ?? DEFAULT_CODEX_LOCAL_MODEL;
}

/**
 * Refuse an issue effort override that the assignee's harness does not read,
 * or whose value the run model does not support. Without this check the
 * override is stored and the error, or the silent ignore, shows only at run
 * time. Adapters that publish no effort list keep the current behavior.
 * The harness comes from the agent config only: a task cannot change the
 * Runner provider, so a provider field in the override is ignored here too.
 */
export function assertIssueEffortOverrideSupported(
  agent: AgentModelRuntimeTarget,
  overrides: unknown,
): void {
  const overrideConfig = asConfigRecord(
    asConfigRecord(overrides as Record<string, unknown> | null).adapterConfig as Record<string, unknown> | null,
  );
  const presentKeys = ISSUE_EFFORT_OVERRIDE_KEYS.filter((key) => {
    const value = overrideConfig[key];
    return value !== undefined && value !== null && value !== "";
  });
  if (presentKeys.length === 0) return;

  const agentConfig = asConfigRecord(agent.adapterConfig);
  const catalogAdapter = resolveCatalogAdapterType(agent.adapterType, agentConfig);
  if (!["codex_local", "claude_local", "grok_local"].includes(catalogAdapter)) return;

  const acceptedKey = resolveEffortConfigKey(agent.adapterType, agentConfig);
  if (!acceptedKey) return;
  const model = resolveIssueEffortModel(agent.adapterType, catalogAdapter, agentConfig, overrideConfig);
  if (!model) return;
  const supported = supportedEffortsForCatalogAdapter(catalogAdapter, model, acceptedKey) ?? [];

  const fail = (message: string) => {
    throw unprocessable(message, {
      code: "issue_effort_override_unsupported",
      acceptedEffortKey: acceptedKey,
      supportedReasoningEfforts: supported,
      model,
    });
  };

  // Runner accepts the alias keys and reads the first one present.
  const isRunner = agent.adapterType === "paperclip_runner";
  const effectiveKey = isRunner
    ? RUNNER_EFFORT_ALIAS_KEYS.find((key) => presentKeys.includes(key))
    : presentKeys.includes(acceptedKey as typeof ISSUE_EFFORT_OVERRIDE_KEYS[number]) ? acceptedKey : undefined;
  const wrongKeys = presentKeys.filter((key) => isRunner
    ? !(RUNNER_EFFORT_ALIAS_KEYS as readonly string[]).includes(key)
    : key !== acceptedKey);
  if (wrongKeys.length > 0 || !effectiveKey) {
    fail(`assigneeAdapterOverrides.adapterConfig.${wrongKeys[0] ?? presentKeys[0]} is not read by the assignee's ${catalogAdapter} harness; use ${acceptedKey} with one of: ${supported.join(", ") || "(no supported effort for this model)"}`);
  }
  const value = overrideConfig[effectiveKey!];
  // A padded value is stored unchanged and rejected by the harness at run
  // time, so refuse it here instead of comparing the trimmed form.
  if (typeof value !== "string" || value !== value.trim() || !supported.includes(value)) {
    fail(`assigneeAdapterOverrides.adapterConfig.${effectiveKey} value ${JSON.stringify(value)} is not supported for model ${model}; accepted values: ${supported.join(", ") || "(none)"}`);
  }
}

async function listCatalogModelsForAgent(
  catalogAdapter: string,
  listModels: (type: string) => Promise<ModelCatalogEntry[]>,
): Promise<readonly ModelCatalogEntry[]> {
  if (catalogAdapter === "antigravity") {
    return ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.models.map((entry) => ({
      id: entry.id,
      label: entry.label,
    }));
  }
  try {
    const models = await listModels(catalogAdapter);
    if (catalogAdapter === "grok_local") {
      return models.filter((model) => model.id !== "grok-build");
    }
    return models;
  } catch {
    return [];
  }
}

const ANTIGRAVITY_CATALOG_FAMILIES = new Map<
  string,
  (typeof ANTIGRAVITY_GENERATED_MODEL_CATALOG.families)[number]
>(ANTIGRAVITY_GENERATED_MODEL_CATALOG.families.map((family) => [family.id, family] as const));

function canonicalEffortForAntigravityLevel(level: string): string {
  return level === "extra_high" ? "xhigh" : level;
}

function toAntigravityModelLevel(
  effort: TaskReasoningEffort,
  spelling: "server" | "account" | "legacy",
): AntigravityModelLevel {
  if (effort === "xhigh") return "extra_high";
  if (effort === "max" || effort === "ultra") {
    return spelling === "account" ? "max" : "extra_high";
  }
  return effort;
}

const ANTIGRAVITY_LEGACY_FAMILY_LEVELS: Readonly<Record<string, readonly AntigravityModelLevel[]>> = {
  "gemini-3.1-pro": ["low", "high"],
  "gemini-3.5-flash": ["low", "medium", "high"],
};

function resolveAntigravityCatalog(
  config: Record<string, unknown>,
  runtimeConfig: Record<string, unknown>,
): "server" | "account" | null {
  for (const source of [runtimeConfig.aiConnection, config.managedAiConnection]) {
    if (source && typeof source === "object" && !Array.isArray(source)) {
      const record = source as Record<string, unknown>;
      // `responsible_user` bindings carry a legacy wire `method` field, while the
      // user's actual provider default decides api_key vs. subscription at runtime.
      if (readTrimmedString(record.mode) === "responsible_user") continue;
      const method = readTrimmedString(record.method);
      if (method === "subscription") return "account";
      if (method === "api_key") return "server";
    }
  }
  return null;
}

function resolveAntigravityModelForEffort(
  baseModel: string,
  requestedEffort: TaskReasoningEffort,
  catalog: "server" | "account" | null,
): { model: string; appliedEffort: string } | null {
  const parsedAg =
    catalog === "account"
      ? parseAntigravityModelId(baseModel, { catalog: "account" })
      : parseAntigravityModelId(baseModel, { catalog: "server" }) ??
        parseAntigravityModelId(baseModel, { catalog: "account" });
  if (!parsedAg) return null;

  if (parsedAg.spelling === "legacy") {
    const legacyLevels = ANTIGRAVITY_LEGACY_FAMILY_LEVELS[parsedAg.familyId];
    if (legacyLevels && legacyLevels.length > 0) {
      const chosen = selectSupportedReasoningEffort(legacyLevels, requestedEffort);
      if (chosen) {
        try {
          return {
            model: formatAntigravityModelId({ ...parsedAg, level: chosen as AntigravityModelLevel }),
            appliedEffort: canonicalEffortForAntigravityLevel(chosen),
          };
        } catch {
          return null;
        }
      }
    }
  }

  const catalogFamily = ANTIGRAVITY_CATALOG_FAMILIES.get(parsedAg.familyId);
  if (catalogFamily && catalogFamily.levels.length > 0) {
    const levelByCanonicalEffort = new Map<string, string>();
    const supportedEfforts: string[] = [];
    for (const catalogLevel of catalogFamily.levels) {
      const canonical = canonicalEffortForAntigravityLevel(catalogLevel);
      if (!levelByCanonicalEffort.has(canonical)) {
        levelByCanonicalEffort.set(canonical, catalogLevel);
        supportedEfforts.push(canonical);
      }
    }
    const chosenEffort = selectSupportedReasoningEffort(supportedEfforts, requestedEffort);
    const chosenCatalogLevel = chosenEffort ? levelByCanonicalEffort.get(chosenEffort) : null;
    if (chosenEffort && chosenCatalogLevel) {
      return {
        model: `${catalogFamily.id}-${chosenCatalogLevel}${parsedAg.effortSuffix ? "-effort" : ""}`,
        appliedEffort: chosenEffort,
      };
    }
  }

  const level = toAntigravityModelLevel(requestedEffort, parsedAg.spelling);
  try {
    return {
      model: formatAntigravityModelId({ ...parsedAg, level }),
      appliedEffort: canonicalEffortForAntigravityLevel(level),
    };
  } catch {
    // Legacy IDs without a matching target level keep baseModel unchanged.
    return null;
  }
}

/**
 * Resolve a safe per-task model / tier / reasoning-effort override into
 * `IssueAssigneeAdapterOverrides` for the target assignee agent.
 *
 * Security invariant: only writes `model` and the harness-specific reasoning
 * effort key into `adapterConfig` — never `homeMode`, `env`, `provider`, `cwd`,
 * or arbitrary adapter fields.
 */
export async function resolveTaskAssigneeAdapterOverrides(
  agent: AgentModelRuntimeTarget | null | undefined,
  override: TaskModelOverrideInput | null | undefined,
  deps?: { listModels?: (type: string) => Promise<ModelCatalogEntry[]> },
): Promise<ResolvedTaskModelOverride | null> {
  if (!override) return null;
  const explicitModel = readTrimmedString(override.model);
  const requestedTier = override.modelTier ?? null;
  const requestedEffort = override.reasoningEffort ?? null;

  if (!explicitModel && requestedTier !== "frontier" && !requestedEffort) {
    return null;
  }

  const config = asConfigRecord(agent?.adapterConfig);
  const runtimeConfig = asConfigRecord(agent?.runtimeConfig);
  const adapterType = agent?.adapterType ?? "paperclip_runner";
  const catalogAdapter = resolveCatalogAdapterType(adapterType, config);
  const currentModel = readTrimmedString(config.model);

  let resolvedModel: string | null = explicitModel;
  if (!resolvedModel && requestedTier === "frontier") {
    const availableModels = await listCatalogModelsForAgent(
      catalogAdapter,
      deps?.listModels ?? listAdapterModels,
    );
    const frontier = resolveFrontierModel(currentModel, availableModels);
    if (frontier) {
      resolvedModel = frontier.model;
    }
  }

  // Antigravity encodes thinking level directly in Gemini model IDs.
  let appliedAntigravityEffort: string | null = null;
  if (catalogAdapter === "antigravity" && requestedEffort) {
    const baseModel = resolvedModel ?? currentModel;
    if (baseModel) {
      const resolvedAg = resolveAntigravityModelForEffort(
        baseModel,
        requestedEffort,
        resolveAntigravityCatalog(config, runtimeConfig),
      );
      if (resolvedAg) {
        resolvedModel = resolvedAg.model;
        appliedAntigravityEffort = resolvedAg.appliedEffort;
      }
    }
  }

  const effectiveModel = resolvedModel ?? currentModel;
  const effortKey = resolveEffortConfigKey(adapterType, config);
  let resolvedEffort: string | null = null;
  if (effortKey && (requestedEffort || requestedTier === "frontier")) {
    const supportedEfforts = supportedEffortsForCatalogAdapter(catalogAdapter, effectiveModel, effortKey);
    if (supportedEfforts !== null) {
      if (supportedEfforts.length > 0) {
        resolvedEffort = selectSupportedReasoningEffort(supportedEfforts, requestedEffort);
      }
      // Empty supportedEfforts means the model explicitly does not support reasoning effort;
      // omit the effort override rather than saving an unsupported value that would fail startup.
    } else if (requestedEffort) {
      resolvedEffort = requestedEffort;
    } else if (requestedTier === "frontier") {
      resolvedEffort = "high";
    }
  }

  const adapterConfig: Record<string, unknown> = {};
  if (resolvedModel) adapterConfig.model = resolvedModel;
  if (effortKey && resolvedEffort) adapterConfig[effortKey] = resolvedEffort;

  if (Object.keys(adapterConfig).length === 0) return null;

  return {
    assigneeAdapterOverrides: { adapterConfig },
    applied: {
      model: resolvedModel,
      modelTier: requestedTier,
      reasoningEffort: resolvedEffort ?? appliedAntigravityEffort,
    },
  };
}
