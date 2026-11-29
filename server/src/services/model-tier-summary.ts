import { and, eq, inArray, sql } from "drizzle-orm";
import { chatConversations, chatEndpoints, costEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  MODEL_TIER_ESCALATED_ERROR_CODE,
  MODEL_TIERS,
  modelTierRank,
  readModelTierSelection,
  type ModelTier,
  type ModelTierSelection,
} from "@paperclipai/shared";

const PULL_REQUEST_THREAD = /^github:([^:]+):([1-9][0-9]*)(?::rc:[1-9][0-9]*)?$/;

type TierTotals = { prs: number; runs: number; tokens: number };

export type ModelTierSummaryItem = {
  issueId: string;
  repository: string | null;
  pullNumber: number | null;
  url: string | null;
  tier: ModelTier;
  startedOn: ModelTier;
  escalated: boolean;
  runs: number;
  reasons: string[];
};

export type ModelTierSummary = {
  from: string;
  to: string;
  pullRequests: number;
  byTier: Record<ModelTier, TierTotals>;
  escalations: number;
  untieredRuns: number;
  untieredTokens: number;
  tokensByModel: Record<string, number>;
  items: ModelTierSummaryItem[];
};

type TieredRun = { id: string; issueId: string; startedAt: Date; selection: ModelTierSelection; escalatedHere: boolean };

function emptyTotals(): Record<ModelTier, TierTotals> {
  return { low: { prs: 0, runs: 0, tokens: 0 }, high: { prs: 0, runs: 0, tokens: 0 }, max: { prs: 0, runs: 0, tokens: 0 } };
}

function reasonLabels(selection: ModelTierSelection): string[] {
  return [...new Set(selection.reasons.map((reason) => `${reason.signal}:${reason.category}`))].slice(0, 8);
}

/**
 * Which model tier each pull request the agent reviewed in the window ran on, read from the runs' saved tiers
 * and the usage records of those runs. A pull request counts once, on the highest tier any of its runs used.
 */
export async function modelTierSummary(db: Db, input: { companyId: string; agentId: string; from: Date; to: Date }): Promise<ModelTierSummary> {
  const runs = await db
    .select({
      id: heartbeatRuns.id,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) >= ${input.from.toISOString()}::timestamptz`,
      sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) < ${input.to.toISOString()}::timestamptz`,
    ));

  const tiered: TieredRun[] = [];
  const untieredRunIds: string[] = [];
  for (const run of runs) {
    const selection = readModelTierSelection(run.contextSnapshot);
    const issueId = typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null;
    if (!selection || !issueId) {
      untieredRunIds.push(run.id);
      continue;
    }
    tiered.push({
      id: run.id,
      issueId,
      startedAt: run.startedAt ?? run.createdAt,
      selection,
      escalatedHere: run.errorCode === MODEL_TIER_ESCALATED_ERROR_CODE,
    });
  }

  const tokensByRun = new Map<string, number>();
  const tokensByModel: Record<string, number> = {};
  const runIds = runs.map((run) => run.id);
  if (runIds.length > 0) {
    const usage = await db
      .select({
        runId: costEvents.heartbeatRunId,
        model: costEvents.model,
        tokens: sql<number>`sum(${costEvents.inputTokens} + ${costEvents.cachedInputTokens} + ${costEvents.outputTokens})`.mapWith(Number),
      })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, input.companyId), inArray(costEvents.heartbeatRunId, runIds)))
      .groupBy(costEvents.heartbeatRunId, costEvents.model);
    for (const row of usage) {
      if (!row.runId) continue;
      tokensByRun.set(row.runId, (tokensByRun.get(row.runId) ?? 0) + row.tokens);
      tokensByModel[row.model] = (tokensByModel[row.model] ?? 0) + row.tokens;
    }
  }

  const issueIds = [...new Set(tiered.map((run) => run.issueId))];
  const threads = issueIds.length > 0
    ? await db
        .select({ issueId: chatConversations.issueId, externalThreadId: chatConversations.externalThreadId })
        .from(chatConversations)
        .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
        .where(and(
          eq(chatConversations.companyId, input.companyId),
          inArray(chatConversations.issueId, issueIds),
          eq(chatEndpoints.provider, "github"),
        ))
    : [];
  const threadByIssue = new Map(threads.map((thread) => [thread.issueId, thread.externalThreadId]));

  const byTier = emptyTotals();
  const items: ModelTierSummaryItem[] = [];
  for (const issueId of issueIds) {
    const issueRuns = tiered.filter((run) => run.issueId === issueId).sort((left, right) => left.startedAt.getTime() - right.startedAt.getTime());
    const top = issueRuns.reduce((best, run) => (modelTierRank(run.selection.tier) > modelTierRank(best.selection.tier) ? run : best));
    const match = PULL_REQUEST_THREAD.exec(threadByIssue.get(issueId) ?? "");
    items.push({
      issueId,
      repository: match ? match[1]! : null,
      pullNumber: match ? Number(match[2]) : null,
      url: match ? `https://github.com/${match[1]}/pull/${match[2]}` : null,
      tier: top.selection.tier,
      startedOn: issueRuns[0]!.selection.tier,
      escalated: issueRuns.some((run) => run.escalatedHere || run.selection.source === "escalation"),
      runs: issueRuns.length,
      reasons: reasonLabels(top.selection),
    });
    byTier[top.selection.tier].prs += 1;
  }
  for (const run of tiered) {
    byTier[run.selection.tier].runs += 1;
    byTier[run.selection.tier].tokens += tokensByRun.get(run.id) ?? 0;
  }

  items.sort((left, right) => modelTierRank(right.tier) - modelTierRank(left.tier) || (left.url ?? "").localeCompare(right.url ?? ""));
  return {
    from: input.from.toISOString(),
    to: input.to.toISOString(),
    pullRequests: items.length,
    byTier: Object.fromEntries(MODEL_TIERS.map((tier) => [tier, byTier[tier]])) as Record<ModelTier, TierTotals>,
    escalations: tiered.filter((run) => run.escalatedHere).length,
    untieredRuns: untieredRunIds.length,
    untieredTokens: untieredRunIds.reduce((total, id) => total + (tokensByRun.get(id) ?? 0), 0),
    tokensByModel,
    items,
  };
}
