import { centsToUsd, unitsToCents, usdToCents, usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";

type RateTuple = readonly [input: string, cachedInput: string, cacheWrite: string | null, output: string];

type RateCard = {
  effectiveFrom: string | null;
  rates: RateTuple;
  version: string;
};

const SOURCE = "https://cloud.google.com/vertex-ai/generative-ai/pricing";

export const VERTEX_GEMINI_RATE_CARDS: Readonly<Record<string, readonly RateCard[]>> = Object.freeze({
  "gemini-4-neon": [{ effectiveFrom: null, rates: ["3.3", "0.165", "4.125", "16.5"], version: "vertex-standard-2026-12-06" }],
  "gemini-4-hydrogen": [{ effectiveFrom: null, rates: ["1.65", "0.0825", "2.0625", "8.25"], version: "vertex-standard-2026-12-06" }],
  "gemini-4-argon": [
    { effectiveFrom: null, rates: ["2.2", "0.11", null, "11"], version: "vertex-standard-2026-12-06" },
    { effectiveFrom: "2026-12-01", rates: ["4.4", "0.22", null, "22"], version: "vertex-standard-2026-12-06" },
  ],
  "gemini-4-carbon": [
    { effectiveFrom: null, rates: ["2.2", "0.11", null, "11"], version: "vertex-standard-2026-12-06" },
    { effectiveFrom: "2026-12-01", rates: ["4.4", "0.22", null, "22"], version: "vertex-standard-2026-12-06" },
  ],
  "gemini-3.8-flash": [
    { effectiveFrom: null, rates: ["0.825", "0.0825", null, "4.125"], version: "vertex-standard-2026-12-06" },
    { effectiveFrom: "2027-01-01", rates: ["1.65", "0.165", null, "8.25"], version: "vertex-standard-2026-12-06" },
  ],
});

function normalizeVertexGeminiModelId(model: string): string {
  return model.trim().toLowerCase().replace(/^google-vertex\//, "");
}

function resolveVertexGeminiRateCard(model: string | null | undefined, at: Date): RateCard | null {
  if (!model) return null;
  const normalized = normalizeVertexGeminiModelId(model);
  if (!normalized || !Object.hasOwn(VERTEX_GEMINI_RATE_CARDS, normalized)) return null;
  const day = at.toISOString().slice(0, 10);
  const cards = VERTEX_GEMINI_RATE_CARDS[normalized];
  return [...cards].reverse().find(card => card.effectiveFrom === null || card.effectiveFrom <= day) ?? cards[0];
}

export function priceVertexGeminiReceipt(receipt: AdapterUsageCheckpoint, at: Date = new Date()): AdapterUsageCheckpoint {
  const card = resolveVertexGeminiRateCard(receipt.model, at);
  if (!receipt.complete || !receipt.usage || receipt.usageBasis !== "per_run"
    || receipt.provider !== "google-vertex" || receipt.biller !== "google-vertex"
    || !["api", "metered_api"].includes(receipt.billingType ?? "")
    || !card || receipt.usageByModel?.length
    || receipt.costUsd != null || receipt.costUsdExact != null || receipt.cacheAdjustedCostUsd != null
    || (receipt.pricingContext?.serviceTier && !["standard", "default"].includes(receipt.pricingContext.serviceTier))) return receipt;
  const usage = receipt.usage;
  if (usage.cacheWriteTokens === undefined || usage.cachedInputTokens === undefined) return receipt;
  const [input, cachedInput, cacheWrite, output] = card.rates;
  if (cacheWrite === null && usage.cacheWriteTokens > 0) return receipt;
  const counts = [usage.inputTokens - usage.cacheWriteTokens, usage.cachedInputTokens, usage.cacheWriteTokens, usage.outputTokens];
  if (counts.some(count => !Number.isSafeInteger(count) || count < 0)) return receipt;
  const rates = [input, cachedInput, cacheWrite ?? "0", output];
  const numerator = counts.reduce((total, count, index) => total + BigInt(count) * usdToUnits(rates[index]), 0n);
  return { ...receipt, costUsdExact: centsToUsd(unitsToCents((numerator + 500_000n) / 1_000_000n)), costStatus: "estimated",
    pricingProvenance: {
      source: "rate_card", version: card.version,
      evidence: `${SOURCE}; standard non-global endpoint rate used (global is 10% lower); ${card.effectiveFrom ? `rates effective ${card.effectiveFrom}; ` : ""}not an invoice`
        + (receipt.pricingProvenance?.evidence ? `; ${receipt.pricingProvenance.evidence}` : ""),
      inputCentsPerMillion: usdToCents(input),
      cachedInputCentsPerMillion: usdToCents(cachedInput),
      ...(cacheWrite === null ? {} : { cacheWriteCentsPerMillion: usdToCents(cacheWrite) }),
      outputCentsPerMillion: usdToCents(output), serviceTier: "standard",
    },
  };
}
