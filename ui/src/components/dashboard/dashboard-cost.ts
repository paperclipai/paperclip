import type { HeartbeatRun, IssueCostSummary } from "@paperclipai/shared";
import { formatCents } from "@/lib/utils";

export const NO_PRICE_YET = "No price yet";

function hasTokenUsage(usage: Record<string, unknown> | null | undefined): boolean {
  return ["inputTokens", "cachedInputTokens", "outputTokens", "totalTokens"]
    .some((key) => Number(usage?.[key] ?? 0) > 0);
}

export function taskCost(cost: IssueCostSummary | undefined) {
  if (!cost) return { cents: null, unpriced: false };
  const cents = Number(cost.costCentsExact ?? cost.costCents);
  const unpriced = cents === 0 && (cost.unpricedEventCount === undefined
    ? hasTokenUsage({ inputTokens: cost.inputTokens, cachedInputTokens: cost.cachedInputTokens, outputTokens: cost.outputTokens })
    : cost.unpricedEventCount > 0);
  return { cents, unpriced };
}

export function runCost(run: Pick<HeartbeatRun, "costUsd" | "usageJson" | "redacted">) {
  if (run.redacted) return { cents: null, unpriced: false };
  const usage = run.usageJson;
  if (usage?.billingType === "subscription_included") return { cents: 0, unpriced: false };
  const reportedUsd = usage?.costUsdExact ?? usage?.cacheAdjustedCostUsd ?? run.costUsd ?? usage?.costUsd;
  const usd = reportedUsd == null ? null : Number(reportedUsd);
  const usablePrice = usd !== null && Number.isFinite(usd) && usd >= 0;
  const zeroWithoutPrice = usd === 0 && (usage?.costStatus === "unpriced" || usage?.costStatus == null);
  const unpriced = hasTokenUsage(usage) && (!usablePrice || zeroWithoutPrice);
  return { cents: usablePrice ? usd * 100 : 0, unpriced };
}

export function dashboardCostLabel({ cents, unpriced }: { cents: number | null; unpriced: boolean }) {
  return cents === null || unpriced ? "—" : formatCents(cents);
}
