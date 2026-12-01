import { describe, expect, it } from "vitest";
import type { CostByProviderModel, ProviderQuotaResult } from "@paperclipai/shared";
import {
  describeWeekUsage,
  formatResetShort,
  hottestQuotaWindow,
  quotaAccountTitle,
  summarizeUsageByProvider,
} from "./settings-usage";

function row(provider: string, partial: Partial<CostByProviderModel> = {}): CostByProviderModel {
  return {
    provider,
    biller: provider,
    billingType: "subscription_included",
    model: "m",
    costCents: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    apiRunCount: 0,
    subscriptionRunCount: 0,
    subscriptionCachedInputTokens: 0,
    subscriptionInputTokens: 0,
    subscriptionOutputTokens: 0,
    ...partial,
  };
}

describe("settings usage helpers", () => {
  it("adds runs, tokens and spend per provider across models", () => {
    const map = summarizeUsageByProvider([
      row("anthropic", { subscriptionRunCount: 4, inputTokens: 100_000, outputTokens: 20_000 }),
      row("anthropic", { apiRunCount: 3, cachedInputTokens: 118_000, costCents: 250 }),
      row("openai", { subscriptionRunCount: 1, inputTokens: 900 }),
    ]);
    expect(map.get("anthropic")).toEqual({ runs: 7, tokens: 238_000, costCents: 250 });
    expect(describeWeekUsage(map.get("anthropic"))).toBe("7 runs this week · 238.0k tokens");
    expect(describeWeekUsage(map.get("openai"))).toBe("1 run this week · 900 tokens");
    expect(describeWeekUsage(undefined)).toBe("No runs this week");
  });

  it("formats resets as minutes, hours, or weekday and hour", () => {
    const now = new Date(2026, 11, 1, 9, 0, 0);
    expect(formatResetShort(new Date(2026, 11, 1, 9, 38).toISOString(), now)).toBe("in 38m");
    expect(formatResetShort(new Date(2026, 11, 1, 14, 0).toISOString(), now)).toBe("in 5h");
    expect(formatResetShort(new Date(2026, 11, 3, 13, 0).toISOString(), now)).toBe("Thu 1pm");
    expect(formatResetShort(new Date(2026, 11, 4, 9, 30).toISOString(), now)).toBe("Fri 9:30am");
    expect(formatResetShort(null, now)).toBeNull();
    expect(formatResetShort("not a date", now)).toBeNull();
  });

  it("picks the most-used window at or over 90% and names its account", () => {
    const accounts: ProviderQuotaResult[] = [
      { provider: "openai", ok: true, windows: [{ label: "Week", usedPercent: 91, resetsAt: null, valueLabel: null }] },
      {
        provider: "anthropic",
        accountLabel: "Claude Max",
        ok: true,
        windows: [
          { label: "5 hours", usedPercent: 40, resetsAt: null, valueLabel: null },
          { label: "Week", usedPercent: 96, resetsAt: null, valueLabel: null },
          { label: "Credits", usedPercent: null, resetsAt: null, valueLabel: "$4 left" },
        ],
      },
    ];
    const hottest = hottestQuotaWindow(accounts);
    expect(hottest?.label).toBe("Week");
    expect(hottest?.usedPercent).toBe(96);
    expect(quotaAccountTitle(hottest!.account)).toBe("Claude Max");
    expect(quotaAccountTitle(accounts[0]!)).toBe("OpenAI");
    expect(hottestQuotaWindow([{ provider: "x", ok: true, windows: [{ label: "W", usedPercent: 89, resetsAt: null, valueLabel: null }] }])).toBeNull();
  });
});
