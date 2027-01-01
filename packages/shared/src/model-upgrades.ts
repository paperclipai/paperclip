/**
 * "Clearly upgrade" model recommendation engine.
 *
 * Self-maintaining design:
 * 1. Routine version bumps require zero changes here. As soon as an adapter's
 *    model list (or live provider discovery) includes a newer version in the
 *    same model class (e.g. claude-opus-5-6, gpt-6.3-sol, grok-4.8,
 *    gemini-3.9-flash), `resolveModelUpgrade` recommends it automatically.
 * 2. Cross-class retirements (e.g. OpenAI retiring bare `gpt-5.4`/`gpt-5.5` in
 *    favor of the `gpt-*-sol` class) bridge to the target *class* rather than a
 *    hardcoded version, so they keep tracking the newest release in that class.
 * 3. `MODEL_UPGRADE_EXCLUSIONS` lets maintainers temporarily hold back a
 *    specific model ID if it has a known downside (pricing spike, regression,
 *    or unmet CLI floor) without changing any parsing logic.
 */

import { parseAntigravityModelId } from "./antigravity-models.js";

export interface ModelCatalogEntry {
  id: string;
  label?: string;
}

export type ModelUpgradeReason = "newer_version" | "retired_replacement";

export interface ModelUpgradeRecommendation {
  currentModel: string;
  recommendedModel: string;
  recommendedLabel: string;
  familyKey: string;
  reason: ModelUpgradeReason;
}

export interface ParsedModelClass {
  /** Normalized route prefix before the model slug (e.g. `openrouter/anthropic/` or `bedrock`). */
  routeScope: string;
  /** Model class identifier (e.g. `claude:opus`, `openai:gpt-sol`, `google:gemini-flash`, `xai:grok`). */
  familyKey: string;
  /** Variant qualifier that must match to avoid capability regressions (e.g. `[1m]`, `high`, `customtools`). */
  variantKey: string;
  major: number;
  minor: number;
  stability: "stable" | "preview";
  /** True when the ID is a dated snapshot (`-20250929`) or Bedrock revision (`-v1:0`). */
  pinned: boolean;
  /** Snapshot date as YYYYMMDD, or 0 if unpinned. */
  snapshot: number;
}

/**
 * Floating aliases that already resolve to a provider's moving target.
 * Never suggest upgrading these to a pinned version.
 */
const FLOATING_MODEL_ALIASES: ReadonlySet<string> = new Set([
  "auto",
  "default",
  "grok-build",
  "codex-mini-latest",
  "kimi-code/kimi-for-coding",
]);

/**
 * Models intentionally excluded from being recommended as a "clear upgrade"
 * (for example, if a newly listed model has a major pricing increase, known
 * regression, or CLI floor not yet met by the default runner).
 */
export const MODEL_UPGRADE_EXCLUSIONS: ReadonlySet<string> = new Set([
  // Add model IDs here with a brief reason and issue link when holding back a release.
]);

/**
 * Cross-class retirement bridges. Map a retired model's normalized slug to the
 * active target *class* (not a hardcoded version), so recommendations keep
 * advancing automatically as the target class ships newer versions.
 */
const RETIRED_CLASS_BRIDGES: Readonly<Record<string, string>> = {
  "gpt-5.5": "openai:gpt-sol",
  "gpt-5.4": "openai:gpt-sol",
  "gpt-5": "openai:gpt-sol",
  "gpt-5.4-mini": "openai:gpt-luna",
  "gpt-5-mini": "openai:gpt-luna",
};

/**
 * Supported model ID aliases normalized before class resolution.
 * Matches adapter-level alias normalization (e.g. Codex `gpt-5.6` -> `gpt-5.6-sol`).
 */
const MODEL_UPGRADE_ALIASES: Readonly<Record<string, string>> = {
  "gpt-5.6": "gpt-5.6-sol",
};

const CLAUDE_FAMILIES = "fable|mythos|opus|sonnet|haiku";
const CLAUDE_MODERN_RE = new RegExp(`^claude-(${CLAUDE_FAMILIES})-(\\d+)(?:[.-](\\d+))?$`);
const CLAUDE_LEGACY_RE = new RegExp(`^claude-(\\d+)(?:[.-](\\d+))?-(${CLAUDE_FAMILIES})$`);
const OPENAI_GPT_TIER_RE = /^gpt-(\d+)(?:\.(\d+))?-(astra|sol|luna|terra|mini|nano|codex)$/;
const OPENAI_GPT_BARE_RE = /^gpt-(\d+)(?:\.(\d+))?$/;
const OPENAI_O_SERIES_RE = /^o(\d+)(?:-(mini|pro))?$/;
const GEMINI_RE = /^gemini-(\d+)(?:\.(\d+))?-(pro|flash-lite|flash|neon|carbon|hydrogen|argon)$/;
const GROK_RE = /^grok-(\d+)(?:\.(\d+))?(?:-(mini|fast|vision))?$/;

const BEDROCK_PREFIX_RE = /^(?:(?:us|eu|apac|global|jp|au|us-gov)\.)?anthropic\./;

function stripRoutePrefix(raw: string): { routeScope: string; slug: string } {
  const lower = raw.trim().toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  if (slashIdx !== -1) {
    const prefix = lower.slice(0, slashIdx + 1);
    const rest = lower.slice(slashIdx + 1);
    if (BEDROCK_PREFIX_RE.test(rest)) {
      return { routeScope: `${prefix}bedrock:`, slug: rest.replace(BEDROCK_PREFIX_RE, "") };
    }
    return { routeScope: prefix, slug: rest };
  }
  if (BEDROCK_PREFIX_RE.test(lower)) {
    return { routeScope: "bedrock:", slug: lower.replace(BEDROCK_PREFIX_RE, "") };
  }
  return { routeScope: "", slug: lower };
}

export function classifyModelForUpgrade(
  modelId: string,
  options?: { antigravityCatalog?: "server" | "account" },
): ParsedModelClass | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (FLOATING_MODEL_ALIASES.has(lower)) return null;

  const { routeScope, slug: initialSlug } = stripRoutePrefix(trimmed);
  let slug = MODEL_UPGRADE_ALIASES[initialSlug] ?? initialSlug;
  if (!slug || FLOATING_MODEL_ALIASES.has(slug)) return null;

  const variantParts: string[] = [];

  if (slug.endsWith("[1m]")) {
    variantParts.push("[1m]");
    slug = slug.slice(0, -"[1m]".length);
  }

  let pinned = false;
  let snapshot = 0;

  const bedrockRev = slug.match(/^(.*)-v\d+(?::\d+)?$/);
  if (bedrockRev) {
    slug = bedrockRev[1]!;
    pinned = true;
  }

  const dated = slug.match(/^(.*)-(\d{8})$/);
  if (dated) {
    slug = dated[1]!;
    pinned = true;
    snapshot = Number(dated[2]);
  }

  if (slug.endsWith("-latest")) {
    slug = slug.slice(0, -"-latest".length);
  }

  if (slug.endsWith("-customtools")) {
    variantParts.push("customtools");
    slug = slug.slice(0, -"-customtools".length);
  }

  let stability: "stable" | "preview" = "stable";
  if (slug.endsWith("-preview")) {
    stability = "preview";
    slug = slug.slice(0, -"-preview".length);
  }

  // Antigravity thinking-level suffix on Gemini models (e.g. gemini-3.8-flash-high).
  // Reuse parseAntigravityModelId so legacy account IDs (e.g. gemini-3.5-flash-low -> medium)
  // preserve their true thinking level rather than silently downgrading.
  if (slug.startsWith("gemini-")) {
    const agVariant = parseAntigravityModelId(slug, {
      catalog: options?.antigravityCatalog ?? "server",
    });
    if (agVariant) {
      slug = agVariant.familyId;
      variantParts.push(`level:${agVariant.level}${agVariant.effortSuffix ? "-effort" : ""}`);
    }
  }

  const variantKey = variantParts.sort().join("|");

  const claudeModern = slug.match(CLAUDE_MODERN_RE);
  if (claudeModern) {
    return {
      routeScope,
      familyKey: `claude:${claudeModern[1]!}`,
      variantKey,
      major: Number(claudeModern[2]),
      minor: Number(claudeModern[3] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  const claudeLegacy = slug.match(CLAUDE_LEGACY_RE);
  if (claudeLegacy) {
    return {
      routeScope,
      familyKey: `claude:${claudeLegacy[3]!}`,
      variantKey,
      major: Number(claudeLegacy[1]),
      minor: Number(claudeLegacy[2] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  const gptTier = slug.match(OPENAI_GPT_TIER_RE);
  if (gptTier) {
    return {
      routeScope,
      familyKey: `openai:gpt-${gptTier[3]!}`,
      variantKey,
      major: Number(gptTier[1]),
      minor: Number(gptTier[2] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  const gptBare = slug.match(OPENAI_GPT_BARE_RE);
  if (gptBare) {
    return {
      routeScope,
      familyKey: "openai:gpt",
      variantKey,
      major: Number(gptBare[1]),
      minor: Number(gptBare[2] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  const oSeries = slug.match(OPENAI_O_SERIES_RE);
  if (oSeries) {
    return {
      routeScope,
      familyKey: oSeries[2] ? `openai:o-${oSeries[2]}` : "openai:o",
      variantKey,
      major: Number(oSeries[1]),
      minor: 0,
      stability,
      pinned,
      snapshot,
    };
  }

  const gemini = slug.match(GEMINI_RE);
  if (gemini) {
    return {
      routeScope,
      familyKey: `google:gemini-${gemini[3]!}`,
      variantKey,
      major: Number(gemini[1]),
      minor: Number(gemini[2] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  const grok = slug.match(GROK_RE);
  if (grok) {
    return {
      routeScope,
      familyKey: grok[3] ? `xai:grok-${grok[3]}` : "xai:grok",
      variantKey,
      major: Number(grok[1]),
      minor: Number(grok[2] ?? 0),
      stability,
      pinned,
      snapshot,
    };
  }

  return null;
}

function compareModelVersions(a: Pick<ParsedModelClass, "major" | "minor">, b: Pick<ParsedModelClass, "major" | "minor">): number {
  return a.major - b.major || a.minor - b.minor;
}

function isBetterCandidate(candidate: ParsedModelClass, best: ParsedModelClass): boolean {
  const versionDiff = compareModelVersions(candidate, best);
  if (versionDiff !== 0) return versionDiff > 0;
  // Prefer stable over preview at the same version
  if (candidate.stability !== best.stability) return candidate.stability === "stable";
  // Prefer unpinned alias over dated/revisioned snapshot
  if (candidate.pinned !== best.pinned) return !candidate.pinned;
  // Prefer newer snapshot date
  return candidate.snapshot > best.snapshot;
}

/**
 * Determine if `currentModel` has a clear, no-downside upgrade in `availableModels`.
 *
 * Rules:
 * - Same route scope (direct stays direct, Bedrock stays Bedrock, OpenRouter stays OpenRouter).
 * - Same model class (`claude:opus`, `openai:gpt-sol`, `google:gemini-flash`, `xai:grok`, etc.)
 *   unless `currentModel` has an explicit cross-class retirement bridge.
 * - Same capability/variant qualifiers (`[1m]`, thinking level, `customtools`).
 * - Never pushes a stable model onto a `-preview` release.
 * - Never recommends excluded models (`MODEL_UPGRADE_EXCLUSIONS`).
 * - Always picks the newest qualifying model present in `availableModels`.
 */
export function resolveModelUpgrade(
  currentModel: string | null | undefined,
  availableModels: readonly ModelCatalogEntry[],
  options?: { exclusions?: ReadonlySet<string>; antigravityCatalog?: "server" | "account" },
): ModelUpgradeRecommendation | null {
  const normalizedCurrent = typeof currentModel === "string" ? currentModel.trim() : "";
  if (!normalizedCurrent || availableModels.length === 0) return null;

  const classifyOptions = options?.antigravityCatalog
    ? { antigravityCatalog: options.antigravityCatalog }
    : undefined;
  const parsedCurrent = classifyModelForUpgrade(normalizedCurrent, classifyOptions);
  if (!parsedCurrent) return null;

  const exclusions = options?.exclusions ?? MODEL_UPGRADE_EXCLUSIONS;
  const { slug: currentSlug } = stripRoutePrefix(normalizedCurrent);
  const bridgedFamily = RETIRED_CLASS_BRIDGES[currentSlug];
  const targetFamily = bridgedFamily ?? parsedCurrent.familyKey;
  const isBridged = Boolean(bridgedFamily);

  let bestEntry: ModelCatalogEntry | null = null;
  let bestParsed: ParsedModelClass | null = null;

  for (const entry of availableModels) {
    const candidateId = entry.id.trim();
    if (!candidateId || candidateId === normalizedCurrent) continue;
    if (exclusions.has(candidateId.toLowerCase())) continue;

    const { slug: candidateSlug } = stripRoutePrefix(candidateId);
    // Never recommend upgrading into a retired model.
    if (Object.prototype.hasOwnProperty.call(RETIRED_CLASS_BRIDGES, candidateSlug)) continue;

    const parsedCandidate = classifyModelForUpgrade(candidateId, classifyOptions);
    if (!parsedCandidate) continue;
    if (parsedCandidate.routeScope !== parsedCurrent.routeScope) continue;
    if (parsedCandidate.familyKey !== targetFamily) continue;
    if (parsedCandidate.variantKey !== parsedCurrent.variantKey) continue;

    // Never push a stable model onto a preview release.
    if (parsedCurrent.stability === "stable" && parsedCandidate.stability === "preview") {
      continue;
    }

    if (!isBridged) {
      const versionDiff = compareModelVersions(parsedCandidate, parsedCurrent);
      const previewToStable = versionDiff === 0
        && parsedCurrent.stability === "preview"
        && parsedCandidate.stability === "stable";
      if (versionDiff < 0 || (versionDiff === 0 && !previewToStable)) {
        continue;
      }
    }

    if (!bestParsed || isBetterCandidate(parsedCandidate, bestParsed)) {
      bestEntry = entry;
      bestParsed = parsedCandidate;
    }
  }

  if (!bestEntry || !bestParsed) return null;

  return {
    currentModel: normalizedCurrent,
    recommendedModel: bestEntry.id.trim(),
    recommendedLabel: bestEntry.label?.trim() || bestEntry.id.trim(),
    familyKey: targetFamily,
    reason: isBridged ? "retired_replacement" : "newer_version",
  };
}
