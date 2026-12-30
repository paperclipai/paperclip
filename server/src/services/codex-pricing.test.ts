import { describe, expect, it } from "vitest";
import { priceCodexReceipt } from "./codex-pricing.js";

const MTOK = 1_000_000;

describe("priceCodexReceipt", () => {
  it("prices gpt-5.6-sol at OpenAI's published standard rates", () => {
    const priced = priceCodexReceipt({
      complete: true,
      provider: "openai",
      biller: "openai",
      billingType: "api",
      usageBasis: "per_run",
      model: "gpt-5.6-sol",
      usage: { inputTokens: 2 * MTOK, cacheWriteTokens: MTOK, cachedInputTokens: MTOK, outputTokens: MTOK },
    });
    // $5 input + $0.50 cached input + $6.25 cache write + $30 output
    expect(Number(priced.costUsdExact)).toBe(41.75);
  });
});
