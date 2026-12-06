import { describe, expect, it } from "vitest";
import { usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { VERTEX_GEMINI_RATE_CARDS, priceVertexGeminiReceipt } from "./vertex-gemini-pricing.js";

// Token counts from one OpenCode 1.18.34 turn on google-vertex/gemini-4-hydrogen:
// 11664 input, 5 output and 218 reasoning tokens (the runner folds reasoning into output).
const receipt: AdapterUsageCheckpoint = { complete: true, usageBasis: "per_run", provider: "google-vertex", biller: "google-vertex",
  billingType: "metered_api", model: "google-vertex/gemini-4-hydrogen", costUsd: null, costStatus: "unpriced",
  usage: { inputTokens: 11664, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 223 } };
const december = new Date("2026-12-06T08:00:00Z");

describe("Vertex AI Gemini receipt pricing", () => {
  it("prices Gemini 4 Hydrogen at the standard non-global rate and labels it an estimate", () => {
    const priced = priceVertexGeminiReceipt(receipt, december);
    expect(priced.costUsdExact).toBe("0.021085350");
    expect(priced.costStatus).toBe("estimated");
    expect(priced.model).toBe("google-vertex/gemini-4-hydrogen");
    expect(priced.pricingProvenance).toMatchObject({ source: "rate_card", version: "vertex-standard-2026-12-06", serviceTier: "standard",
      inputCentsPerMillion: "165.0000000", cachedInputCentsPerMillion: "8.2500000", cacheWriteCentsPerMillion: "206.2500000", outputCentsPerMillion: "825.0000000" });
    expect(priced.pricingProvenance?.evidence).toContain("non-global endpoint rate");
    expect(priced.usage).toBe(receipt.usage);
    expect(receipt.costStatus).toBe("unpriced");
  });
  it("prices cache reads and writes, and accepts an unprefixed model ID", () => {
    const priced = priceVertexGeminiReceipt({ ...receipt, model: "gemini-4-neon",
      usage: { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 } }, december);
    // No uncached input; one million each of cache read (0.165), cache write (4.125) and output (16.5).
    expect(priced.costUsdExact).toBe("20.790000000");
  });
  it("uses the rates in force on the given day", () => {
    const flash = { ...receipt, model: "google-vertex/gemini-3.8-flash", usage: { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 } };
    expect(priceVertexGeminiReceipt(flash, december).costUsdExact).toBe("4.950000000");
    expect(priceVertexGeminiReceipt(flash, new Date("2027-01-01T00:00:00Z")).costUsdExact).toBe("9.900000000");
    const argon = { ...flash, model: "google-vertex/gemini-4-argon" };
    expect(priceVertexGeminiReceipt(argon, new Date("2026-11-30T23:59:59Z")).costUsdExact).toBe("13.200000000");
    expect(priceVertexGeminiReceipt(argon, december).costUsdExact).toBe("26.400000000");
  });
  it("keeps every later card at or above the card it replaces", () => {
    for (const cards of Object.values(VERTEX_GEMINI_RATE_CARDS)) {
      expect(cards[0].effectiveFrom).toBeNull();
      for (let index = 1; index < cards.length; index += 1) {
        expect(cards[index].effectiveFrom! > (cards[index - 1].effectiveFrom ?? "")).toBe(true);
        cards[index].rates.forEach((rate, field) => {
          const previous = cards[index - 1].rates[field];
          if (rate !== null && previous !== null) expect(usdToUnits(rate)).toBeGreaterThanOrEqual(usdToUnits(previous));
        });
      }
    }
  });
  it.each([
    { complete: false }, { billingType: "unknown" }, { billingType: "subscription_included" },
    { provider: "google" }, { biller: "google" }, { model: "google-vertex/gemini-4-unknown" }, { model: "google/gemini-4-hydrogen" },
    { model: "openrouter/google/gemini-4-hydrogen" }, { model: "constructor" }, { model: "__proto__" },
    { usageBasis: "session_cumulative" }, { costUsd: 0.12 }, { costUsdExact: "0.12" }, { cacheAdjustedCostUsd: 0.12 },
    { pricingContext: { serviceTier: "priority" } }, { usageByModel: [{ model: "other", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 1 }] },
    { usage: undefined }, { usage: { inputTokens: 1, outputTokens: 1 } },
    { usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 2, cachedInputTokens: 0 } },
    // Flash has no cache-write rate, so a receipt that reports cache writes stays unpriced.
    { model: "google-vertex/gemini-3.8-flash", usage: { inputTokens: 10, outputTokens: 1, cacheWriteTokens: 2, cachedInputTokens: 0 } },
  ] as Partial<AdapterUsageCheckpoint>[])("preserves incomplete, incompatible or already priced receipts: %j", override => {
    const original = { ...receipt, ...override };
    expect(priceVertexGeminiReceipt(original, december)).toBe(original);
  });
});
