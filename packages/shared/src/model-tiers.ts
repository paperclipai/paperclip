import { z } from "zod";

export const MODEL_TIERS = ["low", "high", "max"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/** Engines that can run a tier, with the adapter key that holds their reasoning effort. */
export const MODEL_TIER_EFFORT_KEYS = {
  claude_local: "effort",
  codex_local: "modelReasoningEffort",
} as const;
export type ModelTierAdapterType = keyof typeof MODEL_TIER_EFFORT_KEYS;

/** Saved on a run's context: the tier it runs on and why. Retries copy it, so a retry keeps its tier. */
export const MODEL_TIER_SELECTION_CONTEXT_KEY = "modelTierSelection";
/** Written by the reviewer's escalate_review call; the run then ends and is retried on the requested tier. */
export const MODEL_TIER_ESCALATION_CONTEXT_KEY = "modelTierEscalation";
export const MODEL_TIER_ESCALATED_ERROR_CODE = "model_tier_escalated";
export const MODEL_TIER_ESCALATION_RETRY_REASON = "model_tier_escalation";
/** At most two escalations for one review: low to high, then high to max. */
export const MODEL_TIER_MAX_ESCALATIONS = 2;

const tierModelSchema = z.object({
  model: z.string().trim().min(1).max(256),
  effort: z.string().trim().min(1).max(32).optional(),
}).strict();

const adapterTiersSchema = z.object({
  low: tierModelSchema,
  high: tierModelSchema,
  max: tierModelSchema.optional(),
}).strict();

export const agentModelTiersConfigSchema = z.object({
  enabled: z.boolean(),
  adapters: z.object({
    claude_local: adapterTiersSchema.optional(),
    codex_local: adapterTiersSchema.optional(),
  }).strict(),
}).strict();
export type AgentModelTiersConfig = z.infer<typeof agentModelTiersConfigSchema>;
export type AdapterModelTiers = z.infer<typeof adapterTiersSchema>;
export type TierModel = z.infer<typeof tierModelSchema>;

export const modelTierReasonSchema = z.object({
  signal: z.enum(["size", "sensitive", "side_effect", "path_rule", "unverified", "escalation"]),
  category: z.string().min(1).max(64),
  detail: z.string().max(500),
  files: z.array(z.string().max(1024)).max(10),
}).strict();
export type ModelTierReason = z.infer<typeof modelTierReasonSchema>;

export const modelTierSelectionSchema = z.object({
  tier: z.enum(MODEL_TIERS),
  source: z.enum(["rules", "escalation", "scoring_unavailable"]),
  reasons: z.array(modelTierReasonSchema).max(40),
  /** Commit the rules scored, and the earlier reviewed commit when only a push was scored. */
  scoredHeadSha: z.string().max(64).nullable(),
  scoredBaseSha: z.string().max(64).nullable(),
  escalations: z.number().int().min(0).max(MODEL_TIER_MAX_ESCALATIONS),
  decidedAt: z.string().datetime(),
}).strict();
export type ModelTierSelection = z.infer<typeof modelTierSelectionSchema>;

export const modelTierEscalationSchema = z.object({
  tier: z.enum(["high", "max"]),
  reason: z.string().trim().min(20).max(600),
  requestedAt: z.string().datetime(),
}).strict();
export type ModelTierEscalation = z.infer<typeof modelTierEscalationSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function modelTierRank(tier: ModelTier): number {
  return MODEL_TIERS.indexOf(tier);
}

export function higherModelTier(left: ModelTier, right: ModelTier): ModelTier {
  return modelTierRank(left) >= modelTierRank(right) ? left : right;
}

/** Returns the enabled tier config, or null when it is absent, disabled or invalid. */
export function readAgentModelTiers(runtimeConfig: unknown): AgentModelTiersConfig | null {
  if (!isRecord(runtimeConfig) || runtimeConfig.modelTiers === undefined) return null;
  const parsed = agentModelTiersConfigSchema.safeParse(runtimeConfig.modelTiers);
  return parsed.success && parsed.data.enabled ? parsed.data : null;
}

/** The tiers for the engine a run executes on, or null when that engine has none. */
export function modelTiersForAdapter(config: AgentModelTiersConfig | null, adapterType: string): AdapterModelTiers | null {
  if (!config || !(adapterType in MODEL_TIER_EFFORT_KEYS)) return null;
  return config.adapters[adapterType as ModelTierAdapterType] ?? null;
}

/** A missing max tier runs on the high model. */
export function tierModelFor(tiers: AdapterModelTiers, tier: ModelTier): TierModel {
  return tier === "max" ? tiers.max ?? tiers.high : tiers[tier];
}

export function readModelTierSelection(contextSnapshot: unknown): ModelTierSelection | null {
  if (!isRecord(contextSnapshot)) return null;
  const parsed = modelTierSelectionSchema.safeParse(contextSnapshot[MODEL_TIER_SELECTION_CONTEXT_KEY]);
  return parsed.success ? parsed.data : null;
}

export function readModelTierEscalation(contextSnapshot: unknown): ModelTierEscalation | null {
  if (!isRecord(contextSnapshot)) return null;
  const parsed = modelTierEscalationSchema.safeParse(contextSnapshot[MODEL_TIER_ESCALATION_CONTEXT_KEY]);
  return parsed.success ? parsed.data : null;
}
