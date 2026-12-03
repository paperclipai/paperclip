import { describe, expect, it } from "vitest";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { priceAnthropicReceipt } from "./anthropic-pricing.js";

const receipt: AdapterUsageCheckpoint = { complete: true, usageBasis: "per_run", provider: "anthropic", biller: "anthropic",
  billingType: "metered_api", model: "claude-sonnet-5", costUsd: null, costStatus: "unpriced",
  usage: { inputTokens: 22462, cachedInputTokens: 208218, cacheWriteTokens: 22450, outputTokens: 2450 } };
describe("complete Anthropic receipt pricing", () => {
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
  it("prices Fable 5.2 (including [1m] suffix) and other shipped Anthropic models", () => {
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

    const fable52Long = priceAnthropicReceipt({ ...receipt, model: "claude-fable-5-2[1m]" });
    expect(fable52Long.costUsdExact).toBe(fable52.costUsdExact);
    expect(fable52Long.pricingProvenance?.version).toBe("anthropic-standard-2026-12-03");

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
  it.each([
    { model: "claude-fable-5-9", family: "fable", input: "1000", cached: "100", cacheWrite: "2000", output: "5000" },
    { model: "claude-mythos-6", family: "mythos", input: "1000", cached: "100", cacheWrite: "2000", output: "5000" },
    { model: "claude-opus-6", family: "opus", input: "500", cached: "50", cacheWrite: "1000", output: "2500" },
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
