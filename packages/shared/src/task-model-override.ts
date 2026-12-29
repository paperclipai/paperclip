import { z } from "zod";
import { parseAntigravityModelId } from "./antigravity-models.js";
import {
  classifyModelForUpgrade,
  MODEL_UPGRADE_EXCLUSIONS,
  type ModelCatalogEntry,
  type ParsedModelClass,
} from "./model-upgrades.js";

export const TASK_MODEL_TIERS = ["default", "frontier"] as const;
export type TaskModelTier = (typeof TASK_MODEL_TIERS)[number];

export const TASK_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type TaskReasoningEffort = (typeof TASK_REASONING_EFFORTS)[number];

export const taskModelOverrideFieldsSchema = {
  model: z.string().trim().min(1).max(256).nullable().optional(),
  modelTier: z.enum(TASK_MODEL_TIERS).nullable().optional(),
  reasoningEffort: z.enum(TASK_REASONING_EFFORTS).nullable().optional(),
};

export const taskModelOverrideSchema = z.object(taskModelOverrideFieldsSchema).strict();
export type TaskModelOverrideInput = z.infer<typeof taskModelOverrideSchema>;

export interface FrontierModelResolution {
  model: string;
  label: string;
  familyKey: string;
}

const EFFORT_ORDER: readonly TaskReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

const ANTIGRAVITY_THINKING_RANK: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  extra_high: 5,
  max: 6,
};

/**
 * Capability rank within each provider family for `modelTier: "frontier"`.
 * Higher rank wins over lower rank; version numbers break ties within the same
 * tier (or promote newer generations in the same provider).
 */
const FAMILY_CAPABILITY_RANK: Readonly<Record<string, number>> = {
  // Anthropic Claude
  "claude:fable": 50,
  "claude:mythos": 45,
  "claude:opus": 40,
  "claude:sonnet": 25,
  "claude:haiku": 10,

  // OpenAI GPT & o-series
  "openai:gpt-astra": 50,
  "openai:o-pro": 42,
  "openai:gpt-sol": 35,
  "openai:gpt": 30,
  "openai:o": 30,
  "openai:gpt-codex": 25,
  "openai:gpt-luna": 20,
  "openai:gpt-terra": 15,
  "openai:o-mini": 12,
  "openai:gpt-mini": 12,
  "openai:gpt-nano": 5,

  // Google Gemini
  "google:gemini-carbon": 50,
  "google:gemini-neon": 40,
  "google:gemini-pro": 35,
  "google:gemini-flash": 20,
  "google:gemini-argon": 15,
  "google:gemini-hydrogen": 10,
  "google:gemini-flash-lite": 5,

  // xAI Grok
  "xai:grok": 40,
  "xai:grok-vision": 30,
  "xai:grok-fast": 20,
  "xai:grok-mini": 10,
};

const RETIRED_FRONTIER_SLUGS = new Set([
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5",
  "gpt-5.4-mini",
  "gpt-5-mini",
]);

function providerPrefixOf(familyKey: string): string {
  const colon = familyKey.indexOf(":");
  return colon === -1 ? familyKey : familyKey.slice(0, colon);
}

function stripSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const slash = lower.lastIndexOf("/");
  return slash === -1 ? lower : lower.slice(slash + 1);
}

function antigravityThinkingRank(modelId: string, catalog?: "server" | "account"): number {
  const slug = stripSlug(modelId);
  if (!slug.startsWith("gemini-")) return 0;
  const parsed =
    catalog === "account"
      ? parseAntigravityModelId(slug, { catalog: "account" })
      : parseAntigravityModelId(slug, { catalog: catalog ?? "server" }) ??
        parseAntigravityModelId(slug, { catalog: "account" });
  return parsed ? (ANTIGRAVITY_THINKING_RANK[parsed.level] ?? 0) : 0;
}

function compareFrontierCandidates(
  a: { parsed: ParsedModelClass; id: string; agThinkingRank: number },
  b: { parsed: ParsedModelClass; id: string; agThinkingRank: number },
): number {
  const rankA = FAMILY_CAPABILITY_RANK[a.parsed.familyKey] ?? 0;
  const rankB = FAMILY_CAPABILITY_RANK[b.parsed.familyKey] ?? 0;
  if (rankA !== rankB) return rankA - rankB;

  if (a.parsed.major !== b.parsed.major) return a.parsed.major - b.parsed.major;
  if (a.parsed.minor !== b.parsed.minor) return a.parsed.minor - b.parsed.minor;

  if (a.agThinkingRank !== b.agThinkingRank) return a.agThinkingRank - b.agThinkingRank;

  // Prefer stable over preview when tier + version match.
  if (a.parsed.stability !== b.parsed.stability) {
    return a.parsed.stability === "stable" ? 1 : -1;
  }
  // Prefer unpinned floating family ID over dated snapshot.
  if (a.parsed.pinned !== b.parsed.pinned) {
    return a.parsed.pinned ? -1 : 1;
  }
  return a.parsed.snapshot - b.parsed.snapshot;
}

/**
 * Resolve the highest-capability ("frontier") model for an agent from its
 * adapter's available model catalog.
 *
 * Preserves the current model's route scope (direct, Bedrock, OpenRouter) and
 * provider family when `currentModel` is classified; when `currentModel` is
 * omitted or unclassified, selects the highest-ranked model in `availableModels`.
 */
export function resolveFrontierModel(
  currentModel: string | null | undefined,
  availableModels: readonly ModelCatalogEntry[],
  options?: { exclusions?: ReadonlySet<string>; antigravityCatalog?: "server" | "account" },
): FrontierModelResolution | null {
  if (availableModels.length === 0) return null;

  const classifyOptions = options?.antigravityCatalog
    ? { antigravityCatalog: options.antigravityCatalog }
    : undefined;
  const normalizedCurrent = typeof currentModel === "string" ? currentModel.trim() : "";
  const parsedCurrent = normalizedCurrent
    ? classifyModelForUpgrade(normalizedCurrent, classifyOptions)
    : null;
  const targetProvider = parsedCurrent ? providerPrefixOf(parsedCurrent.familyKey) : null;
  const targetRouteScope = parsedCurrent ? parsedCurrent.routeScope : null;
  const exclusions = options?.exclusions ?? MODEL_UPGRADE_EXCLUSIONS;

  let best: { entry: ModelCatalogEntry; parsed: ParsedModelClass; id: string; agThinkingRank: number } | null = null;

  for (const entry of availableModels) {
    const id = entry.id.trim();
    if (!id) continue;
    if (exclusions.has(id.toLowerCase())) continue;
    if (RETIRED_FRONTIER_SLUGS.has(stripSlug(id))) continue;

    const parsed = classifyModelForUpgrade(id, classifyOptions);
    if (!parsed) continue;

    if (targetRouteScope !== null && parsed.routeScope !== targetRouteScope) continue;
    if (targetProvider !== null && providerPrefixOf(parsed.familyKey) !== targetProvider) continue;

    const candidate = {
      entry,
      parsed,
      id,
      agThinkingRank: antigravityThinkingRank(id, options?.antigravityCatalog),
    };
    if (!best || compareFrontierCandidates(candidate, best) > 0) {
      best = candidate;
    }
  }

  if (!best) return null;

  return {
    model: best.id,
    label: best.entry.label?.trim() || best.id,
    familyKey: best.parsed.familyKey,
  };
}

/**
 * Select the best supported reasoning effort from `supportedEfforts`.
 * - If `requested` is provided and supported, returns `requested`.
 * - If `requested` is provided but higher/unsupported, falls back to the
 *   closest supported effort at or below `requested`, or the highest supported.
 * - If `requested` is omitted, returns the highest supported effort.
 */
export function selectSupportedReasoningEffort(
  supportedEfforts: readonly string[],
  requested?: TaskReasoningEffort | null,
): string | null {
  if (supportedEfforts.length === 0) return requested ?? null;

  const normalized = supportedEfforts.map((effort) => effort.trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0) return requested ?? null;

  if (requested) {
    if (normalized.includes(requested)) return requested;
    const requestedIdx = EFFORT_ORDER.indexOf(requested);
    if (requestedIdx >= 0) {
      for (let i = requestedIdx - 1; i >= 0; i--) {
        const candidate = EFFORT_ORDER[i]!;
        if (normalized.includes(candidate)) return candidate;
      }
      for (let i = requestedIdx + 1; i < EFFORT_ORDER.length; i++) {
        const candidate = EFFORT_ORDER[i]!;
        if (normalized.includes(candidate)) return candidate;
      }
    }
  }

  for (let i = EFFORT_ORDER.length - 1; i >= 0; i--) {
    const candidate = EFFORT_ORDER[i]!;
    if (normalized.includes(candidate)) return candidate;
  }

  return normalized[normalized.length - 1] ?? null;
}
