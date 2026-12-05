import { describe, expect, it } from "vitest";
import { priceCodexReceipt } from "./codex-pricing.js";

describe("Codex API pricing", () => {
  it("estimates GPT-6.2 Sol direct API usage with the published rate", () => {
    const priced = priceCodexReceipt({
      complete: true,
      provider: "openai",
      biller: "openai",
      billingType: "api",
      usageBasis: "per_run",
      model: "gpt-6.2-sol",
      usage: { inputTokens: 1000, cachedInputTokens: 2000, outputTokens: 100 },
    });
    expect(priced.costStatus).toBe("estimated");
    expect(Number(priced.costUsdExact)).toBeCloseTo(0.0032, 8);
    expect(priced.pricingProvenance).toMatchObject({
      source: "rate_card",
      version: "openai-gpt-6.2-2026-12-04",
      inputCentsPerMillion: "200.0000000",
      cachedInputCentsPerMillion: "10.0000000",
      cacheWriteCentsPerMillion: "250.0000000",
      outputCentsPerMillion: "1000.0000000",
    });
  });

  it.each([
    [{ serviceTier: "fast" }, 0.0064],
    [{ contextTier: "long" as const }, 0.0059],
  ])("applies the documented tier to GPT-6.2 Sol usage", (pricingContext, expected) => {
    const priced = priceCodexReceipt({
      complete: true,
      provider: "openai",
      biller: "openai",
      billingType: "api",
      usageBasis: "per_run",
      model: "gpt-6.2-sol",
      usage: { inputTokens: 1000, cachedInputTokens: 2000, outputTokens: 100 },
      pricingContext,
    });
    expect(Number(priced.costUsdExact)).toBeCloseTo(expected, 8);
  });

  it("leaves subscription and unsupported tier usage unchanged", () => {
    const receipt = {
      complete: true,
      provider: "openai",
      biller: "openai",
      billingType: "subscription" as const,
      usageBasis: "per_run" as const,
      model: "gpt-6.2-sol",
      usage: { inputTokens: 1000, outputTokens: 100 },
    };
    expect(priceCodexReceipt(receipt)).toEqual(receipt);
    const unknownTier = { ...receipt, billingType: "api" as const, pricingContext: { serviceTier: "ultrafast" } };
    expect(priceCodexReceipt(unknownTier)).toEqual(unknownTier);
  });
});
