import { centsToUsd, unitsToCents, usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";

type RateTuple = readonly [input: string, cachedInput: string, cacheWrite1h: string, output: string];

type RateCard = {
  rates: RateTuple;
  version: string;
};

type AnthropicModelFamily = "fable" | "mythos" | "opus" | "sonnet" | "haiku";

const RATE_CARDS: Record<string, RateCard> = {
  // Fable / Mythos
  "claude-fable-5-2": { rates: ["8", "0.2", "16", "40"], version: "anthropic-standard-2026-12-03" },
  "claude-fable-5-1": { rates: ["10", "0.25", "20", "50"], version: "anthropic-standard-2026-12-03" },
  "claude-fable-5": { rates: ["10", "1", "20", "50"], version: "anthropic-standard-2026-12-03" },
  "claude-mythos-5-2": { rates: ["8", "0.2", "16", "40"], version: "anthropic-standard-2026-12-03" },
  "claude-mythos-5-1": { rates: ["10", "0.25", "20", "50"], version: "anthropic-standard-2026-12-03" },
  "claude-mythos-5": { rates: ["10", "1", "20", "50"], version: "anthropic-standard-2026-12-03" },
  // Opus
  "claude-opus-5-5": { rates: ["4", "0.2", "8", "20"], version: "anthropic-standard-2026-10-12" },
  "claude-opus-5": { rates: ["5", "0.5", "10", "25"], version: "anthropic-standard-2026-12-03" },
  "claude-opus-4-8": { rates: ["5", "0.5", "10", "25"], version: "anthropic-standard-2026-12-03" },
  "claude-opus-4-7": { rates: ["5", "0.5", "10", "25"], version: "anthropic-standard-2026-12-03" },
  "claude-opus-4-6": { rates: ["5", "0.5", "10", "25"], version: "anthropic-standard-2026-12-03" },
  "claude-opus-4-5": { rates: ["5", "0.5", "10", "25"], version: "anthropic-standard-2026-12-03" },
  // Sonnet
  "claude-sonnet-5-5": { rates: ["2", "0.1", "4", "10"], version: "anthropic-standard-2026-12-03" },
  "claude-sonnet-5": { rates: ["2", "0.2", "4", "10"], version: "anthropic-standard-2026-10-07" },
  "claude-sonnet-4-6": { rates: ["3", "0.3", "6", "15"], version: "anthropic-standard-2026-12-03" },
  "claude-sonnet-4-5": { rates: ["1.5", "0.15", "3", "7.5"], version: "anthropic-standard-2026-12-03" },
  // Haiku
  "claude-haiku-5-5": { rates: ["0.5", "0.05", "1", "2.5"], version: "anthropic-standard-2026-12-03" },
  "claude-haiku-4-5": { rates: ["1", "0.1", "2", "5"], version: "anthropic-standard-2026-12-03" },
};

const ANTHROPIC_FAMILY_RE = /^claude-(fable|mythos|opus|sonnet|haiku)(?:[-@].*)?$/;

function normalizeAnthropicModelId(model: string): string {
  return model.trim().toLowerCase().replace(/\[1m\]$/, "");
}

function anthropicModelFamily(normalizedModel: string): AnthropicModelFamily | null {
  const match = ANTHROPIC_FAMILY_RE.exec(normalizedModel);
  return (match?.[1] as AnthropicModelFamily | undefined) ?? null;
}

function maxRateString(a: string, b: string): string {
  return usdToUnits(b) > usdToUnits(a) ? b : a;
}

const FAMILY_MAX_RATE_CARDS: Record<AnthropicModelFamily, RateCard> = (() => {
  const result = {} as Record<AnthropicModelFamily, RateCard>;
  for (const [modelId, card] of Object.entries(RATE_CARDS)) {
    const family = anthropicModelFamily(modelId);
    if (!family) continue;
    const existing = result[family];
    if (!existing) {
      result[family] = {
        rates: [card.rates[0], card.rates[1], card.rates[2], card.rates[3]],
        version: `anthropic-${family}-family-max-2026-12-03`,
      };
    } else {
      existing.rates = [
        maxRateString(existing.rates[0], card.rates[0]),
        maxRateString(existing.rates[1], card.rates[1]),
        maxRateString(existing.rates[2], card.rates[2]),
        maxRateString(existing.rates[3], card.rates[3]),
      ];
    }
  }
  return result;
})();

function resolveAnthropicRateCard(model: string | null | undefined): { card: RateCard; fallbackFamily: AnthropicModelFamily | null } | null {
  if (!model) return null;
  const normalized = normalizeAnthropicModelId(model);
  if (!normalized) return null;
  if (Object.hasOwn(RATE_CARDS, normalized)) {
    return { card: RATE_CARDS[normalized], fallbackFamily: null };
  }
  const family = anthropicModelFamily(normalized);
  if (family && Object.hasOwn(FAMILY_MAX_RATE_CARDS, family)) {
    return { card: FAMILY_MAX_RATE_CARDS[family], fallbackFamily: family };
  }
  return null;
}

/** A complete token receipt can receive an explicit estimate, never an invoice
 * claim. ACP aggregates cache writes without TTL; conservatively price them at
 * the documented one-hour rate rather than silently assume five-minute writes.
 * Unknown models in a known Claude family default to the most expensive rate
 * card in that family so budgets stay conservative rather than hard-stopping on
 * unpriced usage. */
export function priceAnthropicReceipt(receipt: AdapterUsageCheckpoint): AdapterUsageCheckpoint {
  const resolved = resolveAnthropicRateCard(receipt.model);
  if (!receipt.complete || !receipt.usage || receipt.usageBasis !== "per_run"
    || receipt.provider !== "anthropic" || receipt.biller !== "anthropic"
    || !["api", "metered_api"].includes(receipt.billingType ?? "")
    || !resolved || receipt.usageByModel?.length
    || receipt.costUsd != null || receipt.costUsdExact != null || receipt.cacheAdjustedCostUsd != null
    || (receipt.pricingContext?.serviceTier && !["standard", "default"].includes(receipt.pricingContext.serviceTier))) return receipt;
  const { card, fallbackFamily } = resolved;
  const usage = receipt.usage;
  if (usage.cacheWriteTokens === undefined || usage.cachedInputTokens === undefined) return receipt;
  const counts = [usage.inputTokens - usage.cacheWriteTokens, usage.cachedInputTokens, usage.cacheWriteTokens, usage.outputTokens];
  if (counts.some(count => !Number.isSafeInteger(count) || count < 0)) return receipt;
  const numerator = counts.reduce((total, count, index) => total + BigInt(count) * usdToUnits(card.rates[index]), 0n);
  const fallbackNote = fallbackFamily
    ? `; exact rate card unavailable for ${receipt.model}, conservative ${fallbackFamily}-family maximum rate used`
    : "";
  return { ...receipt, costUsdExact: centsToUsd(unitsToCents((numerator + 500_000n) / 1_000_000n)), costStatus: "estimated",
    pricingProvenance: {
      source: "rate_card", version: card.version,
      evidence: "https://platform.claude.com/docs/en/about-claude/pricing; standard global API pricing assumed; cache-write TTL unavailable, one-hour upper rate used"
        + fallbackNote
        + "; not an invoice"
        + (receipt.pricingProvenance?.evidence ? `; ${receipt.pricingProvenance.evidence}` : ""),
      inputCentsPerMillion: (usdToUnits(card.rates[0]) / 10_000_000n).toString(),
      cachedInputCentsPerMillion: (usdToUnits(card.rates[1]) / 10_000_000n).toString(),
      cacheWriteCentsPerMillion: (usdToUnits(card.rates[2]) / 10_000_000n).toString(),
      outputCentsPerMillion: (usdToUnits(card.rates[3]) / 10_000_000n).toString(), serviceTier: "standard",
    },
  };
}
