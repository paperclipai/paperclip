import type { UsageSummary } from "@paperclipai/adapter-utils";

export interface CopilotUsageReport {
  usage: UsageSummary;
  nanoAiu: number | null;
  premiumRequestCost: number | null;
}

interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const NANO_AIU_PER_CREDIT = 1_000_000_000;

const PROVIDER_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["claude-", "anthropic"],
  ["gpt-", "openai"],
  ["gemini-", "google"],
  ["grok-", "xai"],
  ["mai-", "microsoft"],
];

export function inferCopilotProvider(model: string | null | undefined): string {
  const id = (model ?? "").trim().toLowerCase();
  if (/^o\d/.test(id)) return "openai";
  return PROVIDER_PREFIXES.find(([prefix]) => id.startsWith(prefix))?.[1] ?? "github";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readModelUsage(metrics: unknown): ModelUsage {
  const usage = asRecord(asRecord(metrics).usage);
  return {
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    cacheReadTokens: count(usage.cacheReadTokens),
    cacheWriteTokens: count(usage.cacheWriteTokens),
  };
}

export function parseCopilotUsageFile(raw: string): CopilotUsageReport | null {
  let file: Record<string, unknown>;
  try {
    file = asRecord(JSON.parse(raw));
  } catch {
    return null;
  }

  const totals: ModelUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const metrics of Object.values(asRecord(file.modelMetrics))) {
    const usage = readModelUsage(metrics);
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cacheReadTokens += usage.cacheReadTokens;
    totals.cacheWriteTokens += usage.cacheWriteTokens;
  }
  if (totals.inputTokens === 0 && totals.outputTokens === 0) return null;

  const nanoAiu = count(file.totalNanoAiu);
  const premiumRequestCost =
    typeof file.totalPremiumRequestCost === "number" && Number.isFinite(file.totalPremiumRequestCost)
      ? file.totalPremiumRequestCost
      : null;
  return {
    usage: {
      inputTokens: Math.max(0, totals.inputTokens - totals.cacheReadTokens),
      cachedInputTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      outputTokens: totals.outputTokens,
    },
    nanoAiu: nanoAiu > 0 ? nanoAiu : null,
    premiumRequestCost,
  };
}

export function copilotAiCredits(report: Pick<CopilotUsageReport, "nanoAiu">): number | null {
  return report.nanoAiu === null ? null : report.nanoAiu / NANO_AIU_PER_CREDIT;
}

export function copilotUsageSince(current: CopilotUsageReport, before: CopilotUsageReport | null): CopilotUsageReport {
  if (!before) return current;
  const since = (now: number, then: number) => (now >= then ? now - then : now);
  const sinceOrNull = (now: number | null, then: number | null) =>
    now === null ? null : then === null ? now : since(now, then);
  return {
    usage: {
      inputTokens: since(current.usage.inputTokens, before.usage.inputTokens),
      cachedInputTokens: since(current.usage.cachedInputTokens ?? 0, before.usage.cachedInputTokens ?? 0),
      cacheWriteTokens: since(current.usage.cacheWriteTokens ?? 0, before.usage.cacheWriteTokens ?? 0),
      outputTokens: since(current.usage.outputTokens, before.usage.outputTokens),
    },
    nanoAiu: sinceOrNull(current.nanoAiu, before.nanoAiu),
    premiumRequestCost: sinceOrNull(current.premiumRequestCost, before.premiumRequestCost),
  };
}

export function readSavedCopilotUsage(raw: unknown): CopilotUsageReport | null {
  const saved = asRecord(raw);
  const usage = asRecord(saved.usage);
  const tokenFields = [usage.inputTokens, usage.cachedInputTokens, usage.cacheWriteTokens, usage.outputTokens];
  if (!tokenFields.every(isCount)) return null;
  const nullableCount = (value: unknown) => (isCount(value) ? value : null);
  return {
    usage: {
      inputTokens: usage.inputTokens as number,
      cachedInputTokens: usage.cachedInputTokens as number,
      cacheWriteTokens: usage.cacheWriteTokens as number,
      outputTokens: usage.outputTokens as number,
    },
    nanoAiu: nullableCount(saved.nanoAiu),
    premiumRequestCost: nullableCount(saved.premiumRequestCost),
  };
}
