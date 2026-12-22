import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agentWakeupRequests, heartbeatRuns } from "@paperclipai/db";
import type { SuccessfulRunHandoffState } from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";

export const SUCCESSFUL_RUN_HANDOFF_LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
export const SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"] as const;
export const SUCCESSFUL_RUN_HANDOFF_ACTIONS = [
  "issue.successful_run_handoff_required",
  "issue.successful_run_handoff_resolved",
  "issue.successful_run_handoff_escalated",
] as const;

/**
 * Literal SQL status predicate matching the `agent_wakeup_requests` active-wake
 * partial indexes (`status IN ('queued', 'deferred_issue_execution', 'claimed')`).
 * Emitting literals instead of `inArray` parameters lets PostgreSQL prove
 * partial-index eligibility even under generic prepared plans.
 */
export function activeWakeupRequestStatusCondition() {
  return sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution', 'claimed')`;
}

/**
 * Literal SQL status predicate for live runs (`status IN ('queued', 'running',
 * 'scheduled_retry')`). Emitting literals lets PostgreSQL keep accurate
 * selectivity and prove partial-index eligibility under generic prepared plans
 * instead of falling back to historical `context_snapshot` run scans.
 */
export function activeHeartbeatRunStatusCondition() {
  return sql`${heartbeatRuns.status} IN ('queued', 'running', 'scheduled_retry')`;
}

/**
 * Literal SQL action predicate for successful-run handoff activity entries,
 * enabling partial-index matching under both custom and generic prepared plans.
 */
export function successfulRunHandoffActionCondition() {
  return sql`${activityLog.action} IN (
    'issue.successful_run_handoff_required',
    'issue.successful_run_handoff_resolved',
    'issue.successful_run_handoff_escalated'
  )`;
}

export type LatestSuccessfulRunHandoffActivityRow = {
  entityId: string;
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};

/**
 * Fetches at most the single latest handoff activity row per issue using
 * `DISTINCT ON (entity_id)` and literal `entity_type`/`action` predicates so
 * historical handoff rows are dropped in PostgreSQL and partial-index scans
 * remain eligible under generic prepared plans.
 */
export async function selectLatestSuccessfulRunHandoffActivityRows(
  dbOrTx: Pick<Db, "select"> & Partial<Pick<Db, "selectDistinctOn">>,
  companyId: string,
  issueIds: readonly string[],
): Promise<LatestSuccessfulRunHandoffActivityRow[]> {
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return [];
  const fields = {
    entityId: activityLog.entityId,
    action: activityLog.action,
    agentId: activityLog.agentId,
    runId: activityLog.runId,
    details: activityLog.details,
    createdAt: activityLog.createdAt,
  };
  const query = typeof dbOrTx.selectDistinctOn === "function"
    ? dbOrTx.selectDistinctOn([activityLog.entityId], fields)
    : dbOrTx.select(fields);
  return query
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        sql`${activityLog.entityType} = 'issue'`,
        inArray(activityLog.entityId, uniqueIssueIds),
        successfulRunHandoffActionCondition(),
      ),
    )
    .orderBy(
      activityLog.entityId,
      desc(activityLog.createdAt),
      desc(activityLog.id),
    ) as Promise<LatestSuccessfulRunHandoffActivityRow[]>;
}

const heartbeatRunIssueId = sql<string>`coalesce(
  ${heartbeatRuns.contextSnapshot} ->> 'issueId',
  ${heartbeatRuns.contextSnapshot} ->> 'taskId'
)`;

const wakeRequestIssueId = sql<string>`coalesce(
  ${agentWakeupRequests.payload} ->> 'issueId',
  ${agentWakeupRequests.payload} ->> 'taskId',
  ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
  ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
)`;

export async function hydrateSuccessfulRunHandoffLiveness(
  dbOrTx: any,
  companyId: string,
  states: Map<string, SuccessfulRunHandoffState>,
) {
  const unresolvedIssueIds = [...states.entries()]
    .filter(([, state]) => state.state === "required" || state.state === "escalated")
    .map(([issueId]) => issueId);
  if (unresolvedIssueIds.length === 0) return states;

  const [activeRuns, activeWakes] = await Promise.all([
    dbOrTx
      .select({ id: heartbeatRuns.id, issueId: heartbeatRunIssueId })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        activeHeartbeatRunStatusCondition(),
        inArray(heartbeatRunIssueId, unresolvedIssueIds),
      )),
    dbOrTx
      .select({ issueId: wakeRequestIssueId })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        activeWakeupRequestStatusCondition(),
        or(
          inArray(sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`, unresolvedIssueIds),
          and(
            sql`(${agentWakeupRequests.payload} ->> 'issueId') IS NULL`,
            inArray(
              sql<string>`coalesce(
                ${agentWakeupRequests.payload} ->> 'taskId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
              )`,
              unresolvedIssueIds,
            ),
          ),
        ),
      )),
  ]);

  const liveRunByIssueId = new Map<string, string>();
  for (const row of activeRuns as Array<{ id: string; issueId: string | null }>) {
    if (row.issueId && !liveRunByIssueId.has(row.issueId)) liveRunByIssueId.set(row.issueId, row.id);
  }
  const liveWakeIssueIds = new Set(
    (activeWakes as Array<{ issueId: string | null }>)
      .map((row) => row.issueId)
      .filter((issueId): issueId is string => Boolean(issueId)),
  );

  for (const issueId of unresolvedIssueIds) {
    const state = states.get(issueId);
    if (!state) continue;
    const liveRunId = liveRunByIssueId.get(issueId);
    states.set(issueId, {
      ...state,
      hasLiveContinuation: Boolean(liveRunId || liveWakeIssueIds.has(issueId)),
      ...(liveRunId ? { liveRunId } : {}),
    });
  }

  return states;
}

export async function resolveRequiredSuccessfulRunHandoffOnValidPath(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    issueIdentifier: string | null;
    agentId: string;
    runId: string;
    skipReason: string;
  },
) {
  const latestHandoff = await db
    .select({ action: activityLog.action, runId: activityLog.runId, details: activityLog.details })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, input.companyId),
      sql`${activityLog.entityType} = 'issue'`,
      eq(activityLog.entityId, input.issueId),
      successfulRunHandoffActionCondition(),
    ))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (latestHandoff?.action !== "issue.successful_run_handoff_required") return false;

  const details = latestHandoff.details && typeof latestHandoff.details === "object"
    ? latestHandoff.details as Record<string, unknown>
    : {};
  const sourceRunId = [details.sourceRunId, details.source_run_id, details.resumeFromRunId]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim() ?? latestHandoff.runId;
  await logActivity(db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "heartbeat",
    agentId: input.agentId,
    runId: input.runId,
    action: "issue.successful_run_handoff_resolved",
    entityType: "issue",
    entityId: input.issueId,
    details: {
      label: "Successful run handoff continuation confirmed",
      sourceRunId,
      resolvedByRunId: input.runId,
      resolvedBySkipReason: input.skipReason,
      issue: { id: input.issueId, identifier: input.issueIdentifier },
    },
  });
  return true;
}
