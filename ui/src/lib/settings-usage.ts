import type { CostByProviderModel, ProviderQuotaResult } from "@paperclipai/shared";
import { formatTokens, providerDisplayName } from "./utils";

export function currentWeekRange(): { from: string; to: string } {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon, 0, 0, 0, 0);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6, 23, 59, 59, 999);
  return { from: mon.toISOString(), to: sun.toISOString() };
}

export interface ProviderWeekUsage {
  runs: number;
  tokens: number;
  costCents: number;
}

/** Runs, tokens and spend per provider, from the by-provider cost rows. */
export function summarizeUsageByProvider(rows: readonly CostByProviderModel[] | undefined): Map<string, ProviderWeekUsage> {
  const map = new Map<string, ProviderWeekUsage>();
  for (const row of rows ?? []) {
    const current = map.get(row.provider) ?? { runs: 0, tokens: 0, costCents: 0 };
    current.runs += row.apiRunCount + row.subscriptionRunCount;
    current.tokens += row.inputTokens + row.cachedInputTokens + row.outputTokens;
    current.costCents += row.costCents;
    map.set(row.provider, current);
  }
  return map;
}

/** "7 runs this week · 238k tokens", or "No runs this week". */
export function describeWeekUsage(usage: ProviderWeekUsage | undefined): string {
  if (!usage || (usage.runs === 0 && usage.tokens === 0)) return "No runs this week";
  const runs = `${usage.runs} ${usage.runs === 1 ? "run" : "runs"} this week`;
  return usage.tokens > 0 ? `${runs} · ${formatTokens(usage.tokens)} tokens` : runs;
}

/**
 * A short reset time for a meter row: "in 38m" or "in 5h" inside a day,
 * otherwise the weekday and hour, like "Thu 1pm".
 */
export function formatResetShort(resetsAt: string | null | undefined, now: Date = new Date()): string | null {
  if (!resetsAt) return null;
  const at = new Date(resetsAt);
  if (Number.isNaN(at.getTime())) return null;
  const diffMs = at.getTime() - now.getTime();
  if (diffMs <= 0) return "now";
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `in ${Math.max(minutes, 1)}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  const weekday = at.toLocaleString("en-US", { weekday: "short" });
  const hour = at.getHours();
  const minute = at.getMinutes();
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const suffix = hour < 12 ? "am" : "pm";
  return `${weekday} ${h12}${minute ? `:${String(minute).padStart(2, "0")}` : ""}${suffix}`;
}

export function quotaAccountTitle(account: Pick<ProviderQuotaResult, "accountLabel" | "provider">): string {
  return account.accountLabel ?? providerDisplayName(account.provider);
}

export const USAGE_HOT_PERCENT = 90;

/** The most-used window at or over the hot line, across every account. */
export function hottestQuotaWindow(accounts: readonly ProviderQuotaResult[] | undefined) {
  let hottest: { account: ProviderQuotaResult; label: string; usedPercent: number; resetsAt: string | null } | null = null;
  for (const account of accounts ?? []) {
    for (const window of account.windows) {
      if (window.usedPercent == null || window.usedPercent < USAGE_HOT_PERCENT) continue;
      if (!hottest || window.usedPercent > hottest.usedPercent) {
        hottest = { account, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt };
      }
    }
  }
  return hottest;
}
