import type { UsageSummary } from "@paperclipai/adapter-utils";

export type ModelUsage = {
  model: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
};

export type UsageSnapshot = Map<string, ModelUsage>;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function readUsageSnapshot(conversation: unknown): UsageSnapshot {
  const snapshot: UsageSnapshot = new Map();
  const stats = asRecord(asRecord(conversation)?.stats);
  const usageToMetrics = asRecord(stats?.usage_to_metrics);
  if (!usageToMetrics) return snapshot;
  for (const [usageId, raw] of Object.entries(usageToMetrics)) {
    const metrics = asRecord(raw);
    if (!metrics) continue;
    const tokens = asRecord(metrics.accumulated_token_usage) ?? {};
    const model =
      (typeof metrics.model_name === "string" && metrics.model_name.trim()) ||
      (typeof tokens.model === "string" && tokens.model.trim()) ||
      usageId;
    snapshot.set(usageId, {
      model,
      promptTokens: asCount(tokens.prompt_tokens),
      completionTokens: asCount(tokens.completion_tokens),
      cacheReadTokens: asCount(tokens.cache_read_tokens),
      cacheWriteTokens: asCount(tokens.cache_write_tokens),
      costUsd: asCount(metrics.accumulated_cost),
    });
  }
  return snapshot;
}

function toUsageSummary(entry: Omit<ModelUsage, "model">): UsageSummary {
  const cachedInputTokens = Math.min(entry.cacheReadTokens, entry.promptTokens);
  return {
    inputTokens: entry.promptTokens - cachedInputTokens,
    outputTokens: entry.completionTokens,
    cachedInputTokens,
    cacheWriteTokens: entry.cacheWriteTokens,
  };
}

export type RunUsage = {
  usage: UsageSummary;
  usageByModel: Array<{ model: string; usage: UsageSummary; costUsd: number }>;
  costUsd: number;
  model: string | null;
};

export function diffUsage(before: UsageSnapshot, after: UsageSnapshot): RunUsage {
  const byModel = new Map<string, Omit<ModelUsage, "model">>();
  for (const [usageId, current] of after) {
    const previous = before.get(usageId);
    const delta = {
      promptTokens: Math.max(0, current.promptTokens - (previous?.promptTokens ?? 0)),
      completionTokens: Math.max(0, current.completionTokens - (previous?.completionTokens ?? 0)),
      cacheReadTokens: Math.max(0, current.cacheReadTokens - (previous?.cacheReadTokens ?? 0)),
      cacheWriteTokens: Math.max(0, current.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0)),
      costUsd: Math.max(0, current.costUsd - (previous?.costUsd ?? 0)),
    };
    if (delta.promptTokens + delta.completionTokens === 0 && delta.costUsd === 0) continue;
    const sum = byModel.get(current.model);
    byModel.set(current.model, sum
      ? {
          promptTokens: sum.promptTokens + delta.promptTokens,
          completionTokens: sum.completionTokens + delta.completionTokens,
          cacheReadTokens: sum.cacheReadTokens + delta.cacheReadTokens,
          cacheWriteTokens: sum.cacheWriteTokens + delta.cacheWriteTokens,
          costUsd: sum.costUsd + delta.costUsd,
        }
      : delta);
  }
  const usageByModel = [...byModel.entries()].map(([model, entry]) => ({
    model,
    usage: toUsageSummary(entry),
    costUsd: entry.costUsd,
  }));
  const usage = usageByModel.reduce<UsageSummary>(
    (total, entry) => ({
      inputTokens: total.inputTokens + entry.usage.inputTokens,
      outputTokens: total.outputTokens + entry.usage.outputTokens,
      cachedInputTokens: (total.cachedInputTokens ?? 0) + (entry.usage.cachedInputTokens ?? 0),
      cacheWriteTokens: (total.cacheWriteTokens ?? 0) + (entry.usage.cacheWriteTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
  );
  const costUsd = usageByModel.reduce((total, entry) => total + entry.costUsd, 0);
  const model = usageByModel.length > 0
    ? [...usageByModel].sort((a, b) => b.usage.outputTokens - a.usage.outputTokens)[0]!.model
    : null;
  return { usage, usageByModel, costUsd, model };
}
