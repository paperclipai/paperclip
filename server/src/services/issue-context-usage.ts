import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import type { IssueContextUsage } from "@paperclipai/shared";

/**
 * Recent runs of the assignee searched for its newest usage report. The
 * usage lookups use `heartbeat_run_events_usage_item_run_idx`, so they read
 * only the few usage items of these runs.
 */
const RECENT_RUN_LIMIT = 3;

function count(value: unknown): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Matches the predicate of `heartbeat_run_events_usage_item_run_idx`. */
const usageItem = sql`${heartbeatRunEvents.eventType} = 'item.completed' and (${heartbeatRunEvents.payload} -> 'prpEvent' -> 'payload' ->> 'kind') = 'usage'`;
/** Matches the key expression of `heartbeat_run_events_compaction_session_idx`. */
const sessionIdSql = sql<string | null>`(${heartbeatRunEvents.payload} -> 'prpEvent' ->> 'normalizedSessionId')`;

type ContextUsageRow = {
  sessionId: string | null;
  runId: string | null;
  agentId: string | null;
  createdAt: Date | string | null;
  usage: unknown;
  compactions: number | string | null;
};

/**
 * Reads the most recent provider-reported context occupancy for the current
 * agent session on a task. The current session is the one behind the
 * assignee's newest usage report: after a reassignment or a fresh session,
 * older readings are not returned. Returns null until that session reports a
 * context window.
 */
export async function issueContextUsage(
  db: Db,
  companyId: string,
  issue: { id: string; assigneeAgentId: string | null },
): Promise<IssueContextUsage | null> {
  if (!issue.assigneeAgentId) return null;

  // Collapse recent-runs -> newest usage -> optional same-session fallback ->
  // session compaction count into a single round-trip while preserving the
  // exact partial-index predicates (`usage_item_run_idx`, `compaction_session_idx`).
  const rows = await db.execute<ContextUsageRow>(sql`
    with recent_runs as (
      select ${heartbeatRuns.id} as id
      from ${heartbeatRuns}
      where ${heartbeatRuns.companyId} = ${companyId}
        and ${heartbeatRuns.agentId} = ${issue.assigneeAgentId}
        and (${heartbeatRuns.issueId} = ${issue.id} or ${heartbeatRuns.nativeIssueId} = ${issue.id})
      order by ${heartbeatRuns.createdAt} desc, ${heartbeatRuns.id} desc
      limit ${RECENT_RUN_LIMIT}
    ),
    current_usage as (
      select
        ${sessionIdSql} as session_id,
        ${heartbeatRunEvents.runId} as run_id,
        ${heartbeatRunEvents.agentId} as agent_id,
        ${heartbeatRunEvents.createdAt} as created_at,
        (${heartbeatRunEvents.payload} -> 'prpEvent' -> 'payload' -> 'usage') as usage
      from ${heartbeatRunEvents}
      where ${heartbeatRunEvents.companyId} = ${companyId}
        and ${heartbeatRunEvents.runId} in (select id from recent_runs)
        and ${usageItem}
      order by ${heartbeatRunEvents.createdAt} desc, ${heartbeatRunEvents.id} desc
      limit 1
    ),
    fallback_usage as (
      select
        ${heartbeatRunEvents.runId} as run_id,
        ${heartbeatRunEvents.agentId} as agent_id,
        ${heartbeatRunEvents.createdAt} as created_at,
        (${heartbeatRunEvents.payload} -> 'prpEvent' -> 'payload' -> 'usage') as usage
      from ${heartbeatRunEvents}
      where exists (
          select 1 from current_usage
          where current_usage.session_id is not null
            and not coalesce(
              jsonb_typeof(current_usage.usage) = 'object'
              and current_usage.usage ? 'context',
              false
            )
        )
        and ${heartbeatRunEvents.companyId} = ${companyId}
        and ${heartbeatRunEvents.runId} in (select id from recent_runs)
        and ${usageItem}
        and ${sessionIdSql} = (select session_id from current_usage)
        and (${heartbeatRunEvents.payload} -> 'prpEvent' -> 'payload' -> 'usage') ? 'context'
      order by ${heartbeatRunEvents.createdAt} desc, ${heartbeatRunEvents.id} desc
      limit 1
    )
    select
      c.session_id as "sessionId",
      case when jsonb_typeof(c.usage) = 'object' and c.usage ? 'context' then c.run_id else f.run_id end as "runId",
      case when jsonb_typeof(c.usage) = 'object' and c.usage ? 'context' then c.agent_id else f.agent_id end as "agentId",
      case when jsonb_typeof(c.usage) = 'object' and c.usage ? 'context' then c.created_at else f.created_at end as "createdAt",
      case when jsonb_typeof(c.usage) = 'object' and c.usage ? 'context' then c.usage else f.usage end as "usage",
      (
        select count(distinct coalesce(e.payload -> 'prpEvent' -> 'payload' ->> 'compactionId', e.id::text))::int
        from ${heartbeatRunEvents} e
        where e.company_id = ${companyId}
          and e.event_type = 'context.compacted'
          and (e.payload -> 'prpEvent' ->> 'normalizedSessionId') = c.session_id
      ) as "compactions"
    from current_usage c
    left join fallback_usage f on true
    where c.session_id is not null
      and ((jsonb_typeof(c.usage) = 'object' and c.usage ? 'context') or f.run_id is not null)
  `);
  const latest = rows[0];
  if (!latest || !latest.sessionId || !latest.runId || !latest.agentId || !latest.createdAt) return null;

  const usage = record(latest.usage);
  const context = record(usage?.context);
  const usedTokens = count(context?.usedTokens);
  const windowTokens = count(context?.windowTokens);
  if (usedTokens === null || windowTokens === null || windowTokens < 1) return null;

  const total = record(usage?.total);
  const inputTokens = count(total?.inputTokens) ?? 0;
  const cachedInputTokens = count(total?.cacheReadTokens) ?? count(total?.cachedInputTokens) ?? 0;
  const outputTokens = count(total?.outputTokens) ?? 0;
  const costUsd = count(total?.providerCostUsd);
  const observedAt = latest.createdAt instanceof Date
    ? latest.createdAt.toISOString()
    : new Date(String(latest.createdAt)).toISOString();
  return {
    runId: latest.runId,
    agentId: latest.agentId,
    sessionId: latest.sessionId,
    usedTokens,
    windowTokens,
    observedAt,
    totals: inputTokens + outputTokens > 0 ? { inputTokens, cachedInputTokens, outputTokens } : null,
    costUsd: costUsd && costUsd > 0 ? costUsd : null,
    compactions: count(latest.compactions) ?? 0,
  };
}
