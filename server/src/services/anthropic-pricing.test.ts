import { describe, expect, it } from "vitest";
import { usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import {
  ANTHROPIC_FAMILY_MAX_RATE_CARDS,
  ANTHROPIC_RATE_CARDS,
  anthropicModelFamily,
  priceAnthropicReceipt,
} from "./anthropic-pricing.js";

const receipt: AdapterUsageCheckpoint = { complete: true, usageBasis: "per_run", provider: "anthropic", biller: "anthropic",
  billingType: "metered_api", model: "claude-sonnet-5", costUsd: null, costStatus: "unpriced",
  usage: { inputTokens: 22462, cachedInputTokens: 208218, cacheWriteTokens: 22450, outputTokens: 2450 } };
describe("complete Anthropic receipt pricing", () => {
  it("prices the complete OpenCode Anthropic receipt without changing its model", () => {
    const original = { ...receipt, model: "anthropic/claude-haiku-5-5",
      usage: { inputTokens: 125140, cachedInputTokens: 737221, cacheWriteTokens: 125120, outputTokens: 11293 } };
    const priced = priceAnthropicReceipt(original);
    expect(priced.costStatus).toBe("estimated");
    expect(priced.costUsdExact).toBe("0.190223550");
    expect(priced.model).toBe(original.model);
    expect(priced.pricingProvenance).toMatchObject({ source: "rate_card", version: "anthropic-standard-2026-12-03" });
    expect(original.costStatus).toBe("unpriced");
  });
  it.each([...Object.keys(ANTHROPIC_RATE_CARDS), "claude-sonnet-latest", "claude-fable-5-2[1m]"])(
    "uses the same rates for anthropic/%s as its unprefixed model", model => {
      const expected = priceAnthropicReceipt({ ...receipt, model });
      const priced = priceAnthropicReceipt({ ...receipt, model: `anthropic/${model}` });
      expect(priced.costStatus).toBe("estimated");
      expect(priced.costUsdExact).toBe(expected.costUsdExact);
      expect(priced.pricingProvenance).toMatchObject({
        version: expected.pricingProvenance!.version,
        inputCentsPerMillion: expected.pricingProvenance!.inputCentsPerMillion,
        cachedInputCentsPerMillion: expected.pricingProvenance!.cachedInputCentsPerMillion,
        cacheWriteCentsPerMillion: expected.pricingProvenance!.cacheWriteCentsPerMillion,
        outputCentsPerMillion: expected.pricingProvenance!.outputCentsPerMillion,
      });
      expect(priced.model).toBe(`anthropic/${model}`);
    },
  );
  it.each([
    { provider: "unknown" }, { biller: "openrouter" }, { billingType: "subscription_included" },
    { billingType: "unknown" }, { model: "openrouter/anthropic/claude-haiku-5-5" },
    { model: "other/claude-haiku-5-5" },
  ] as Partial<AdapterUsageCheckpoint>[])("preserves pricing restrictions for prefixed receipts: %j", override => {
    const original = { ...receipt, model: "anthropic/claude-haiku-5-5", ...override };
    expect(priceAnthropicReceipt(original)).toBe(original);
  });
  it("prices Opus 5.5 cache writes at the one-hour upper rate", () => {
    const priced = priceAnthropicReceipt({ ...receipt, model: "claude-opus-5-5" });
    expect(priced.costUsdExact).toBe("0.270291600");
    expect(priced.pricingProvenance).toMatchObject({ version: "anthropic-standard-2026-10-12", inputCentsPerMillion: "400", cachedInputCentsPerMillion: "20", cacheWriteCentsPerMillion: "800", outputCentsPerMillion: "2000" });
    expect(priced.costStatus).toBe("estimated");
  });
  it("prices complete counters conservatively and labels their provenance as an estimate", () => {
    const priced = priceAnthropicReceipt(receipt);
    expect(priced.costUsdExact).toBe("0.155967600");
    expect(priced.costStatus).toBe("estimated");
    expect(priced.pricingProvenance).toMatchObject({ source: "rate_card", version: "anthropic-standard-2026-10-07" });
    expect(priced.pricingProvenance?.evidence).toContain("one-hour upper rate");
    expect(priced.usage).toBe(receipt.usage);
    expect(receipt.costStatus).toBe("unpriced");
  });
  it("keeps a producer's lower-bound note in the rate-card provenance", () => {
    const priced = priceAnthropicReceipt({ ...receipt, pricingProvenance: { source: "unknown", evidence: "observed usage is a lower bound" } });
    expect(priced.pricingProvenance).toMatchObject({ source: "rate_card" });
    expect(priced.pricingProvenance?.evidence).toMatch(/one-hour upper rate used; not an invoice; observed usage is a lower bound$/);
  });
  it("prices Fable 5.2, Sonnet 4.5 standard rates, legacy Opus 4.1, and other shipped Anthropic models", () => {
    const fable52 = priceAnthropicReceipt({ ...receipt, model: "claude-fable-5-2" });
    expect(fable52.costStatus).toBe("estimated");
    expect(fable52.pricingProvenance).toMatchObject({
      source: "rate_card",
      version: "anthropic-standard-2026-12-03",
      inputCentsPerMillion: "800",
      cachedInputCentsPerMillion: "20",
      cacheWriteCentsPerMillion: "1600",
      outputCentsPerMillion: "4000",
    });

    // Long-context [1m] variants are not silently discounted to the base card;
    // they conservatively fall back to the family maximum.
    const fable52Long = priceAnthropicReceipt({ ...receipt, model: "claude-fable-5-2[1m]" });
    expect(fable52Long.pricingProvenance).toMatchObject({
      source: "rate_card",
      version: "anthropic-fable-family-max-2026-12-03",
      inputCentsPerMillion: "1000",
      cachedInputCentsPerMillion: "100",
      cacheWriteCentsPerMillion: "2000",
      outputCentsPerMillion: "5000",
    });

    const sonnet45 = priceAnthropicReceipt({ ...receipt, model: "claude-sonnet-4-5" });
    expect(sonnet45.costStatus).toBe("estimated");
    expect(sonnet45.pricingProvenance).toMatchObject({
      inputCentsPerMillion: "300",
      cachedInputCentsPerMillion: "30",
      cacheWriteCentsPerMillion: "600",
      outputCentsPerMillion: "1500",
    });

    const opus41 = priceAnthropicReceipt({ ...receipt, model: "claude-opus-4-1" });
    expect(opus41.costStatus).toBe("estimated");
    expect(opus41.pricingProvenance).toMatchObject({
      inputCentsPerMillion: "1500",
      cachedInputCentsPerMillion: "150",
      cacheWriteCentsPerMillion: "3000",
      outputCentsPerMillion: "7500",
    });

    for (const [model, input, cached, write, output] of [
      ["claude-opus-5-6", "400", "20", "800", "2000"],
      ["claude-sonnet-5-6", "200", "10", "400", "1000"],
    ]) {
      const priced = priceAnthropicReceipt({ ...receipt, model });
      expect(priced.costStatus).toBe("estimated");
      expect(priced.pricingProvenance).toMatchObject({
        version: "anthropic-standard-2026-12-21",
        inputCentsPerMillion: input,
        cachedInputCentsPerMillion: cached,
        cacheWriteCentsPerMillion: write,
        outputCentsPerMillion: output,
      });
    }

    const sonnet55 = priceAnthropicReceipt({ ...receipt, model: "claude-sonnet-5-5" });
    expect(sonnet55.costStatus).toBe("estimated");
    expect(sonnet55.pricingProvenance).toMatchObject({
      inputCentsPerMillion: "200",
      cachedInputCentsPerMillion: "10",
      cacheWriteCentsPerMillion: "400",
      outputCentsPerMillion: "1000",
    });

    const haiku45 = priceAnthropicReceipt({ ...receipt, model: "claude-haiku-4-5" });
    expect(haiku45.costStatus).toBe("estimated");
    expect(haiku45.pricingProvenance).toMatchObject({
      inputCentsPerMillion: "100",
      cachedInputCentsPerMillion: "10",
      cacheWriteCentsPerMillion: "200",
      outputCentsPerMillion: "500",
    });
  });
  it("prices a dated snapshot id with the rate card of its model", () => {
    const opus45 = priceAnthropicReceipt({ ...receipt, model: "claude-opus-4-5-20251101" });
    expect(opus45.pricingProvenance).toMatchObject({
      version: "anthropic-standard-2026-12-03",
      inputCentsPerMillion: "500",
      cachedInputCentsPerMillion: "50",
      cacheWriteCentsPerMillion: "1000",
      outputCentsPerMillion: "2500",
    });
    expect(opus45.pricingProvenance?.evidence).not.toContain("family maximum");

    const opus41 = priceAnthropicReceipt({ ...receipt, model: "claude-opus-4-1-20250805" });
    expect(opus41.pricingProvenance).toMatchObject({ inputCentsPerMillion: "1500", outputCentsPerMillion: "7500" });

    const long = priceAnthropicReceipt({ ...receipt, model: "claude-opus-4-5-20251101[1m]" });
    expect(long.pricingProvenance).toMatchObject({ version: "anthropic-opus-family-max-2026-12-03" });
  });
  it("keeps every immutable family-max fallback >= every explicit card in its family", () => {
    for (const [modelId, card] of Object.entries(ANTHROPIC_RATE_CARDS)) {
      const family = anthropicModelFamily(modelId);
      expect(family).not.toBeNull();
      const maxCard = ANTHROPIC_FAMILY_MAX_RATE_CARDS[family!];
      for (let i = 0; i < 4; i++) {
        expect(usdToUnits(maxCard.rates[i])).toBeGreaterThanOrEqual(usdToUnits(card.rates[i]));
      }
    }
  });
  it.each([
    { model: "claude-fable-5-9", family: "fable", input: "1000", cached: "100", cacheWrite: "2000", output: "5000" },
    { model: "claude-mythos-6", family: "mythos", input: "1000", cached: "100", cacheWrite: "2000", output: "5000" },
    { model: "claude-opus-6", family: "opus", input: "1500", cached: "150", cacheWrite: "3000", output: "7500" },
    { model: "claude-sonnet-latest", family: "sonnet", input: "300", cached: "30", cacheWrite: "600", output: "1500" },
    { model: "claude-haiku-6", family: "haiku", input: "100", cached: "10", cacheWrite: "200", output: "500" },
  ])("defaults uncataloged $model to the most expensive rate in the $family group", ({ model, family, input, cached, cacheWrite, output }) => {
    const priced = priceAnthropicReceipt({ ...receipt, model });
    expect(priced.costStatus).toBe("estimated");
    expect(priced.pricingProvenance).toMatchObject({
      source: "rate_card",
      version: `anthropic-${family}-family-max-2026-12-03`,
      inputCentsPerMillion: input,
      cachedInputCentsPerMillion: cached,
      cacheWriteCentsPerMillion: cacheWrite,
      outputCentsPerMillion: output,
    });
    expect(priced.pricingProvenance?.evidence).toContain(`exact rate card unavailable for ${model}, conservative ${family}-family maximum rate used`);
  });
  it.each([
    { complete: false }, { billingType: "unknown" }, { billingType: "subscription_included" },
    { provider: "unknown" }, { biller: "aws_bedrock" }, { model: "claude-unknown-1" }, { model: "constructor" }, { model: "toString" }, { model: "__proto__" },
    { usageBasis: "session_cumulative" }, { costUsd: 0.12 }, { costUsdExact: "0.12" }, { cacheAdjustedCostUsd: 0.12 },
    { pricingContext: { serviceTier: "priority" } }, { usageByModel: [{ model: "other", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 1 }] },
    { usage: undefined }, { usage: { inputTokens: 1, outputTokens: 1 } },
    { usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 2, cachedInputTokens: 0 } },
  ] as Partial<AdapterUsageCheckpoint>[])("preserves incomplete, incompatible or already priced receipts: %j", override => {
    const original = { ...receipt, ...override };
    expect(priceAnthropicReceipt(original)).toBe(original);
  });
});
