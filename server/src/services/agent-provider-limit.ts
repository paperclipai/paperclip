import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import type { AgentProviderLimit } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../modules/run-dispatch/index.js";

type AgentRef = { id: string; companyId: string };

type ProviderLimitWaitRow = {
  agentId: string;
  heldAt: Date | null;
  resetAt: string | null;
  resetReported: string | null;
  category: string | null;
  quotaScope: string | null;
};

export function deriveAgentProviderLimit(
  rows: readonly ProviderLimitWaitRow[],
  now: Date,
): AgentProviderLimit | null {
  let latest: { resetAt: number; row: ProviderLimitWaitRow } | null = null;
  for (const row of rows) {
    if (row.quotaScope) continue;
    const resetAt = row.resetAt ? Date.parse(row.resetAt) : Number.NaN;
    if (!Number.isFinite(resetAt) || resetAt <= now.getTime()) continue;
    if (!latest || resetAt > latest.resetAt) latest = { resetAt, row };
  }
  if (!latest) return null;
  return {
    resetAt: new Date(latest.resetAt).toISOString(),
    reported: latest.row.resetReported !== "false",
    category: latest.row.category ?? "quota_exhausted",
    since: latest.row.heldAt ? latest.row.heldAt.toISOString() : null,
  };
}

export async function agentProviderLimits(
  db: Db,
  companyId: string,
  rows: readonly AgentRef[],
  now = new Date(),
): Promise<Map<string, AgentProviderLimit | null>> {
  const agentIds = rows.filter((row) => row.companyId === companyId).map((row) => row.id);
  const result = new Map<string, AgentProviderLimit | null>(agentIds.map((id) => [id, null]));
  if (agentIds.length === 0) return result;
  const waitRun = alias(heartbeatRuns, "provider_limit_wait_run");
  const waits = await db
    .select({
      agentId: heartbeatRuns.agentId,
      heldAt: waitRun.finishedAt,
      resetAt: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,resetAt}'`,
      resetReported: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,resetReported}'`,
      category: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,category}'`,
      quotaScope: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,quotaScope}'`,
    })
    .from(heartbeatRuns)
    .innerJoin(waitRun, and(eq(waitRun.id, heartbeatRuns.retryOfRunId), eq(waitRun.companyId, heartbeatRuns.companyId)))
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.agentId, agentIds),
      eq(heartbeatRuns.status, "scheduled_retry"),
      eq(heartbeatRuns.scheduledRetryReason, AI_CONNECTION_POOL_WAIT_RETRY_REASON),
      gt(heartbeatRuns.scheduledRetryAt, now),
      eq(waitRun.errorCode, "provider_limit_wait"),
    ))
    .catch((err: unknown) => {
      logger.warn({ err, companyId }, "provider limit waits unavailable for agent read");
      return [] as ProviderLimitWaitRow[];
    });
  const byAgent = new Map<string, ProviderLimitWaitRow[]>();
  for (const wait of waits) {
    const list = byAgent.get(wait.agentId) ?? [];
    list.push(wait);
    byAgent.set(wait.agentId, list);
  }
  for (const [agentId, agentWaits] of byAgent) {
    result.set(agentId, deriveAgentProviderLimit(agentWaits, now));
  }
  return result;
}
