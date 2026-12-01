import { describe, expect, it } from "vitest";
import { dashboardCostLabel, runCost } from "./dashboard-cost";

describe("run cost", () => {
  it("shows a dash for usage without a price and preserves a real zero", () => {
    const pending = runCost({ costUsd: 0, usageJson: { inputTokens: 30, costStatus: "unpriced" } });
    expect(pending.unpriced).toBe(true);
    expect(dashboardCostLabel(pending)).toBe("—");
    expect(dashboardCostLabel(runCost({ costUsd: null, usageJson: null }))).toBe("$0.00");
    expect(dashboardCostLabel(runCost({ costUsd: 0, usageJson: { inputTokens: 30, costStatus: "reported" } }))).toBe("$0.00");
    expect(dashboardCostLabel(runCost({ costUsd: null, usageJson: { inputTokens: 30, billingType: "subscription_included" } }))).toBe("$0.00");
  });

  it("uses the available exact price and hides cost for redacted runs", () => {
    const run = { costUsd: 0, usageJson: { inputTokens: 30, costUsdExact: "0.031" } };
    expect(dashboardCostLabel(runCost(run))).toBe("$0.03");
    expect(dashboardCostLabel(runCost({ ...run, redacted: true }))).toBe("—");
  });
});
