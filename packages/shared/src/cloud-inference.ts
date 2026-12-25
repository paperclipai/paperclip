import { z } from "zod";
import { AI_PROVIDERS, type AiAuthMethod, type AiProvider } from "./ai-connections.js";

const CLOUD_TRIAL_AUTH_METHODS = ["subscription", "api_key"] as const;

export const CLOUD_TRIAL_EXHAUSTED_ERROR_CODE = "cloud_trial_exhausted" as const;
export const CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE = "cloud_trial_work_requires_model" as const;
export const CLOUD_TRIAL_DEFAULT_LIMIT_USD_CENTS = 100 as const;

export const ONBOARDING_FLOW_FLAG_KEY = "onboarding-flow" as const;
export const DEFAULT_ONBOARDING_VARIANT = "baseline" as const;
export const FREE_INFERENCE_ONBOARDING_VARIANT = "free_inference_1" as const;
export type OnboardingVariant = string;

export function normalizeOnboardingVariant(raw?: string | null): OnboardingVariant {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : DEFAULT_ONBOARDING_VARIANT;
}

export function isFreeInferenceOnboardingVariant(variant?: string | null): boolean {
  return normalizeOnboardingVariant(variant) === FREE_INFERENCE_ONBOARDING_VARIANT;
}

export const CLOUD_TRIAL_GATE_REASONS = ["exhausted", "work_requires_model"] as const;
export type CloudTrialGateReason = (typeof CLOUD_TRIAL_GATE_REASONS)[number];

/**
 * Canonical starter-trial model normalizer used across onboarding seed, UI,
 * and server proxy/key-store so every layer agrees on the `openrouter/` prefix.
 * Returns `null` when no trial model was supplied by the active trial plugin
 * or deployment configuration (fail-closed; no hardcoded model default).
 */
export function resolveCloudTrialModel(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("openrouter/") ? trimmed : `openrouter/${trimmed}`;
}

export const CLOUD_TRIAL_INFERENCE_STATUSES = [
  "unavailable",
  "not_issued",
  "active",
  "exhausted",
  "disabled",
  "ineligible",
  "migrated",
] as const;
export type CloudTrialInferenceState = (typeof CLOUD_TRIAL_INFERENCE_STATUSES)[number];

export interface CloudTrialBlockedRunSummary {
  runId: string;
  agentId: string;
  issueId: string | null;
  failedAt: string;
}

export interface CloudTrialHeldIssueSummary {
  id: string;
  identifier: string | null;
  title: string;
  assigneeAgentId: string | null;
  heldAt: string;
}

export interface TrialMigrationModelOption {
  provider: string;
  model: string;
  adapterType?: string;
  runnerProvider?: string;
  acpxAgent?: string;
  label?: string;
}

export interface CloudTrialInferenceStatus {
  enabled: boolean;
  /** Assigned onboarding experiment variant ("baseline", "free_inference_1", or future variants). */
  onboardingVariant: OnboardingVariant;
  provider: "openrouter";
  status: CloudTrialInferenceState;
  reason?: string;
  /** Active connect-model gate reason, or null when unblocked. */
  gateReason: CloudTrialGateReason | null;
  /** True when trial-only LLM/chat runs are blocked until the user connects a model provider. */
  llmBlocked: boolean;
  /** Issue IDs created while on trial-only inference whose execution is held until model connection. */
  heldIssueIds: string[];
  /** Human-readable summaries of held tasks/subtasks for modal copy. */
  heldIssues: CloudTrialHeldIssueSummary[];
  limitUsdCents: number;
  spentUsdCents: number;
  remainingUsdCents: number;
  defaultModel: string | null;
  /** Optional plugin-supplied migration target model options per AI provider. */
  migrationTargetModels?: TrialMigrationModelOption[];
  /** Whether the requesting user has permission to migrate all trial agents in this company. */
  canMigrate: boolean;
  /** Non-terminated agents in this company currently configured to use Cloud starter inference. */
  trialAgentIds: string[];
  /** Human-readable summaries of trial-bound agents for modal copy. */
  trialAgents: Array<{
    id: string;
    name: string;
    role: string;
    title: string | null;
  }>;
  /** Most recent run blocked by trial exhaustion, if any. */
  blockedRun: CloudTrialBlockedRunSummary | null;
}

export const migrateCloudTrialAgentsSchema = z
  .object({
    connectionId: z.string().uuid(),
    grantId: z.string().uuid(),
    provider: z.enum(AI_PROVIDERS),
    method: z.enum(CLOUD_TRIAL_AUTH_METHODS),
    ownership: z.enum(["personal", "shared"]).default("personal"),
    model: z.string().trim().min(1).max(200).optional(),
    agentIds: z.array(z.string().uuid()).max(200).optional(),
    resumeBlockedWork: z.boolean().default(true),
  })
  .strict();

export type MigrateCloudTrialAgentsInput = z.infer<typeof migrateCloudTrialAgentsSchema>;

export const cloudTrialTelemetryEventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("onboarding_exposure"),
    surface: z.enum(["onboarding_wizard", "onboarding_seed"]).default("onboarding_wizard"),
  }).strict(),
  z.object({
    event: z.literal("modal_shown"),
    trialAgentCount: z.number().int().nonnegative().max(1000),
    gateReason: z.enum(CLOUD_TRIAL_GATE_REASONS).optional(),
  }).strict(),
]);

export type CloudTrialTelemetryEventInput = z.infer<typeof cloudTrialTelemetryEventSchema>;

export interface MigratedCloudTrialAgentSummary {
  agentId: string;
  name: string;
  adapterType: string;
  runnerProvider?: string;
  acpxAgent?: string;
  model: string;
}

export interface MigrateCloudTrialAgentsResult {
  migratedCount: number;
  agents: MigratedCloudTrialAgentSummary[];
  resumedRunIds: string[];
  resumedIssueId: string | null;
  resumedIssueIds: string[];
}

export interface CloudTrialMigrationTarget {
  adapterType: string;
  runnerProvider?: string;
  acpxAgent?: string;
  model: string;
}

export type CloudTrialMigrationTargetOverrides = Partial<
  Record<AiProvider, Partial<CloudTrialMigrationTarget>>
>;

const cloudTrialMigrationTargetOverrideSchema = z
  .object({
    adapterType: z.string().trim().min(1).max(100).optional(),
    runnerProvider: z.string().trim().min(1).max(100).optional(),
    acpxAgent: z.string().trim().min(1).max(100).optional(),
    model: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/**
 * Parses deployment-owned migration target overrides from a JSON string
 * (e.g. `PAPERCLIP_CLOUD_TRIAL_MIGRATION_TARGETS`). Fails closed to `{}` on
 * invalid input so a malformed env value never crashes startup.
 */
export function parseCloudTrialMigrationTargetsEnv(
  raw?: string | null,
): CloudTrialMigrationTargetOverrides {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: CloudTrialMigrationTargetOverrides = {};
    for (const provider of AI_PROVIDERS) {
      const candidate = (parsed as Record<string, unknown>)[provider];
      if (!candidate) continue;
      const validated = cloudTrialMigrationTargetOverrideSchema.safeParse(candidate);
      if (validated.success) {
        result[provider] = validated.data;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Converts plugin-supplied `migrationTargetModels` into per-provider
 * `CloudTrialMigrationTargetOverrides` recognized by
 * `defaultMigrationTargetForProvider`. First valid entry per provider wins.
 */
export function migrationTargetOverridesFromOptions(
  options?: readonly TrialMigrationModelOption[] | null,
): CloudTrialMigrationTargetOverrides {
  if (!options || options.length === 0) return {};
  const knownProviders = new Set<string>(AI_PROVIDERS);
  const result: CloudTrialMigrationTargetOverrides = {};
  for (const option of options) {
    const provider = option.provider?.trim();
    const model = option.model?.trim();
    if (!provider || !model || !knownProviders.has(provider)) continue;
    const aiProvider = provider as AiProvider;
    if (result[aiProvider]) continue;
    const adapterType = option.adapterType?.trim();
    const runnerProvider = option.runnerProvider?.trim();
    const acpxAgent = option.acpxAgent?.trim();
    result[aiProvider] = {
      model,
      ...(adapterType ? { adapterType } : {}),
      ...(runnerProvider ? { runnerProvider } : {}),
      ...(acpxAgent ? { acpxAgent } : {}),
    };
  }
  return result;
}

function defaultMigrationHarnessForProvider(
  provider: AiProvider,
): Omit<CloudTrialMigrationTarget, "model"> {
  switch (provider) {
    case "openai":
      return {
        adapterType: "paperclip_runner",
        runnerProvider: "codex",
      };
    case "anthropic":
      return {
        adapterType: "paperclip_runner",
        runnerProvider: "claude",
      };
    case "google":
      return {
        adapterType: "paperclip_runner",
        runnerProvider: "acpx",
        acpxAgent: "antigravity",
      };
    case "xai":
      return {
        adapterType: "grok_local",
      };
    case "openrouter":
      return {
        adapterType: "paperclip_runner",
        runnerProvider: "opencode",
      };
    case "github":
      return {
        adapterType: "paperclip_runner",
        runnerProvider: "acpx",
        acpxAgent: "copilot",
      };
  }
}

/**
 * Maps a newly connected user AI provider to the runner harness + model used
 * when migrating agents off starter inference. Core carries no hardcoded vendor
 * model catalog: the model must come from `overrideModel`, the active
 * `ai.trial.provide` plugin's `migrationTargetModels` / `defaultModel`, or
 * `configuredTargets` (e.g. `PAPERCLIP_CLOUD_TRIAL_MIGRATION_TARGETS`).
 * Returns `null` when no target model is supplied (fail-closed).
 */
export function defaultMigrationTargetForProvider(
  provider: AiProvider,
  _method: AiAuthMethod,
  overrideModel?: string,
  configuredTargets?: CloudTrialMigrationTargetOverrides,
): CloudTrialMigrationTarget | null {
  const customModel = overrideModel?.trim() || undefined;
  const configured = configuredTargets?.[provider];
  const model = (customModel ?? configured?.model?.trim()) || undefined;
  if (!model) {
    return null;
  }

  const base = defaultMigrationHarnessForProvider(provider);
  return {
    adapterType: configured?.adapterType ?? base.adapterType,
    ...(configured?.runnerProvider !== undefined
      ? { runnerProvider: configured.runnerProvider }
      : base.runnerProvider !== undefined
        ? { runnerProvider: base.runnerProvider }
        : {}),
    ...(configured?.acpxAgent !== undefined
      ? { acpxAgent: configured.acpxAgent }
      : base.acpxAgent !== undefined
        ? { acpxAgent: base.acpxAgent }
        : {}),
    model,
  };
}

export function isAgentUsingCloudTrialInference(runtimeConfig: unknown): boolean {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) {
    return false;
  }
  return (runtimeConfig as Record<string, unknown>).cloudTrialInference === true;
}
