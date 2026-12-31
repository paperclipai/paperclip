import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  approvals,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import type { SuccessfulRunHandoffState } from "@paperclipai/shared";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";

export const blockedInboxGraphIssueSelection = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  priority: issues.priority,
  projectId: issues.projectId,
  goalId: issues.goalId,
  parentId: issues.parentId,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationState: issues.conversationState,
  // `classifyIssueGraphLiveness` only inspects `executionPolicy` when an uncancelled
  // issue has a scheduled monitor (`monitorNextCheckAt IS NOT NULL`), and only
  // inspects `executionState` for `in_review` participants or scheduled monitors.
  // Conditional SQL projections skip detoasting JSONB columns on all other rows.
  executionPolicy: sql<Record<string, unknown> | null>`case
    when ${issues.status} <> 'cancelled' and ${issues.monitorNextCheckAt} is not null
    then ${issues.executionPolicy}
    else null
  end`,
  executionState: sql<Record<string, unknown> | null>`case
    when ${issues.status} = 'in_review'
      or (${issues.status} <> 'cancelled' and ${issues.monitorNextCheckAt} is not null)
    then ${issues.executionState}
    else null
  end`,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  originKind: issues.originKind,
  originId: issues.originId,
  updatedAt: issues.updatedAt,
} as const;

export function buildBlockedInboxCountIssueSelection(includeFullDescription: boolean) {
  return {
    id: issues.id,
    companyId: issues.companyId,
    identifier: issues.identifier,
    title: issues.title,
    description: includeFullDescription
      ? issues.description
      : sql<string | null>`null`,
    status: issues.status,
    priority: issues.priority,
    parentId: issues.parentId,
    executionRunId: issues.executionRunId,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    originKind: issues.originKind,
    originId: issues.originId,
    monitorNextCheckAt: issues.monitorNextCheckAt,
    hiddenAt: issues.hiddenAt,
    createdAt: issues.createdAt,
    updatedAt: issues.updatedAt,
  } as const;
}

export type BlockedInboxCandidateIssueRow = {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  parentId: string | null;
  executionRunId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  originKind: string;
  originId: string | null;
  monitorNextCheckAt: Date | null;
  hiddenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type BlockedInboxActiveWakeFact = {
  id: string;
  companyId: string;
  issueId: string | null;
  payloadIssueId: string | null;
  recoveryActionId: string | null;
  agentId: string;
  status: string;
  runId: string | null;
};

const activeRunIssueIdExpr = sql<string | null>`coalesce(
  ${heartbeatRuns.nativeIssueId}::text,
  ${heartbeatRuns.issueId}::text,
  ${heartbeatRuns.contextSnapshot} ->> 'issueId',
  ${heartbeatRuns.contextSnapshot} ->> 'taskId'
)`;

/**
 * Loads active (`queued`, `deferred_issue_execution`, `claimed`) wake requests
 * matching `sortedCandidateIssueIds` (plus null-`issueId` and recovery wakes)
 * using monotonic B-tree `= ANY` index scans and bitwise index reconstruction so
 * `agent_wakeup_requests.payload` is never projected or detoasted for standard
 * issue wakes and bind parameter count stays O(1) (`2` params total).
 */
export async function loadBlockedInboxActiveWakes(
  dbOrTx: any,
  companyId: string,
  sortedCandidateIssueIds: readonly string[],
): Promise<BlockedInboxActiveWakeFact[]> {
  const parseJsonArray = <T>(raw: unknown): T[] => {
    if (Array.isArray(raw)) return raw as T[];
    if (typeof raw === "string") return JSON.parse(raw) as T[];
    return [];
  };

  const [bundle] = await dbOrTx
    .select({
      rows: sql<unknown>`(
        with _candidate_arr as materialized (
          select ${sql.param([...sortedCandidateIssueIds])}::text[] as "ids"
        ),
        _active_recovery_wakes as materialized (
          select
            ${agentWakeupRequests.id} as "id",
            ${agentWakeupRequests.companyId} as "companyId",
            coalesce(
              ${agentWakeupRequests.payload} ->> 'issueId',
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            ) as "issueId",
            ${agentWakeupRequests.payload} ->> 'issueId' as "payloadIssueId",
            ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
            ${agentWakeupRequests.agentId} as "agentId",
            ${agentWakeupRequests.status} as "status",
            ${agentWakeupRequests.runId} as "runId"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'recoveryActionId') is not null
          order by (${agentWakeupRequests.payload} ->> 'recoveryActionId') asc
        ),
        _matched_candidate_wakes as materialized (
          select
            matched."id",
            matched."companyId",
            matched."agentId",
            matched."status",
            matched."runId"
          from _candidate_arr a
          cross join lateral (
            select
              ${agentWakeupRequests.id} as "id",
              ${agentWakeupRequests.companyId} as "companyId",
              ${agentWakeupRequests.agentId} as "agentId",
              ${agentWakeupRequests.status} as "status",
              ${agentWakeupRequests.runId} as "runId"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') = any(a."ids")
            offset 0
          ) matched
          where coalesce(array_length(a."ids", 1), 0) > 0
        ),
        _candidate_ord as materialized (
          select
            u.idx::int as "idx",
            u.issue_id as "issueId"
          from _candidate_arr a
          cross join lateral unnest(a."ids") with ordinality as u(issue_id, idx)
          where exists (select 1 from _matched_candidate_wakes)
        ),
        _wake_bit_planes as materialized (
          select
            (1 << b.bit) as "bitVal",
            array(
              select co."issueId"
              from _candidate_ord co
              where ((co."idx" - 1) & (1 << b.bit)) <> 0
              order by co."idx" asc
            ) as "sliceIds"
          from _candidate_arr a
          cross join generate_series(0, 30) as b(bit)
          where exists (select 1 from _matched_candidate_wakes)
            and (1 << b.bit) < coalesce(array_length(a."ids", 1), 0)
        ),
        _wake_bit_hits as materialized (
          select
            hit."id",
            sum(bp."bitVal")::int as "idxOffset"
          from _wake_bit_planes bp
          cross join lateral (
            select ${agentWakeupRequests.id} as "id"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') = any(bp."sliceIds")
            offset 0
          ) hit
          where coalesce(array_length(bp."sliceIds", 1), 0) > 0
          group by hit."id"
        ),
        _combined_wakes as (
          select distinct on (w."id")
            w."id",
            w."companyId",
            w."issueId",
            w."payloadIssueId",
            w."recoveryActionId",
            w."agentId",
            w."status",
            w."runId"
          from (
            select
              mw."id",
              mw."companyId",
              co."issueId" as "issueId",
              co."issueId" as "payloadIssueId",
              rec."recoveryActionId" as "recoveryActionId",
              mw."agentId",
              mw."status",
              mw."runId"
            from _matched_candidate_wakes mw
            left join _wake_bit_hits bh on bh."id" = mw."id"
            inner join _candidate_ord co on co."idx" = 1 + coalesce(bh."idxOffset", 0)
            left join _active_recovery_wakes rec on rec."id" = mw."id"
            union all
            select
              rec."id",
              rec."companyId",
              rec."issueId",
              rec."payloadIssueId",
              rec."recoveryActionId",
              rec."agentId",
              rec."status",
              rec."runId"
            from _active_recovery_wakes rec
            union all
            select
              ${agentWakeupRequests.id} as "id",
              ${agentWakeupRequests.companyId} as "companyId",
              coalesce(
                ${agentWakeupRequests.payload} ->> 'taskId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
              ) as "issueId",
              null::text as "payloadIssueId",
              ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
              ${agentWakeupRequests.agentId} as "agentId",
              ${agentWakeupRequests.status} as "status",
              ${agentWakeupRequests.runId} as "runId"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') is null
          ) w
          order by w."id"
        )
        select coalesce(json_agg(t), '[]'::json)
        from _combined_wakes t
      )`,
    })
    .from(sql`(select 1) as _blocked_inbox_active_wakes`);

  return parseJsonArray<BlockedInboxActiveWakeFact>(bundle?.rows);
}

/**
 * Single-query handoff lookup using literal `entity_type = 'issue'` and literal
 * handoff `action IN (...)` predicates so PostgreSQL matches partial index
 * `activity_log_company_issue_handoff_idx` under both `auto` and
 * `force_generic_plan`, with `SELECT DISTINCT ON (entity_id)` and zero
 * `activity_log.details` JSONB projection.
 */
export async function loadBlockedInboxLatestHandoffMap(
  dbOrTx: any,
  companyId: string,
  issueIds: readonly string[],
): Promise<Map<string, Pick<SuccessfulRunHandoffState, "state" | "required" | "createdAt">>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const states = new Map<string, Pick<SuccessfulRunHandoffState, "state" | "required" | "createdAt">>();
  if (uniqueIssueIds.length === 0) return states;

  const rows = (await dbOrTx
    .selectDistinctOn([activityLog.entityId], {
      entityId: activityLog.entityId,
      action: activityLog.action,
      createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        sql`${activityLog.entityType} = 'issue'`,
        sql`${activityLog.action} in (
          'issue.successful_run_handoff_required',
          'issue.successful_run_handoff_resolved',
          'issue.successful_run_handoff_escalated'
        )`,
        sql`${activityLog.entityId} = any(${sql.param(uniqueIssueIds)}::text[])`,
      ),
    )
    .orderBy(
      activityLog.entityId,
      sql`${activityLog.createdAt} desc nulls first`,
      sql`${activityLog.id} desc nulls first`,
    )) as Array<{ entityId: string; action: string; createdAt: Date }>;

  for (const row of rows) {
    const state =
      row.action === "issue.successful_run_handoff_required"
        ? "required"
        : row.action === "issue.successful_run_handoff_resolved"
          ? "resolved"
          : row.action === "issue.successful_run_handoff_escalated"
            ? "escalated"
            : null;
    if (!state) continue;
    states.set(row.entityId, {
      state,
      required: state === "required",
      createdAt: row.createdAt,
    });
  }
  return states;
}

export async function loadCoveredBlockedExternalWaitDescriptions(
  dbOrTx: any,
  companyId: string,
  coveredBlockedIssueIds: readonly string[],
): Promise<Array<{ id: string; description: string | null }>> {
  if (coveredBlockedIssueIds.length === 0) return [];
  return (await dbOrTx
    .select({
      id: issues.id,
      description: issues.description,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param([...coveredBlockedIssueIds])}::uuid[])`,
        isNotNull(issues.description),
        sql`position('external' in lower(${issues.description})) > 0`,
      ),
    )) as Array<{ id: string; description: string | null }>;
}

export async function loadBlockedExternalWaitDescriptionPreviews(
  dbOrTx: any,
  companyId: string,
  blockedIssueIds: readonly string[],
  maxChars: number,
): Promise<Array<{ id: string; description: string | null }>> {
  if (blockedIssueIds.length === 0) return [];
  const previewExpr = sql<string>`substring(${issues.description} from 1 for ${maxChars})`;
  return (await dbOrTx
    .select({
      id: issues.id,
      description: previewExpr,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.status, "blocked"),
        sql`${issues.id} = any(${sql.param([...blockedIssueIds])}::uuid[])`,
        isNotNull(issues.description),
        sql`position('external' in lower(${previewExpr})) > 0`,
      ),
    )) as Array<{ id: string; description: string | null }>;
}

export async function loadBlockedInboxCompanyLivenessFacts(
  dbOrTx: any,
  companyId: string,
  sortedCandidateWakeIssueIds: readonly string[],
  rowIssueIds: readonly string[],
) {
  const [
    activeRunRows,
    wakeRows,
    scheduledRetryRows,
    interactionRows,
    approvalRows,
    activeRecoveryActionRows,
    openHarnessChildrenRows,
    handoffMap,
  ] = await Promise.all([
    dbOrTx
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        issueId: activeRunIssueIdExpr,
        recoveryActionId: sql<string | null>`case
          when exists (
            select 1
            from ${issueRecoveryActions}
            where ${issueRecoveryActions.companyId} = ${companyId}
              and ${issueRecoveryActions.status} in ('active', 'escalated')
              and ${issueRecoveryActions.ownerAgentId} is not null
              and ${issueRecoveryActions.ownerUserId} is null
              and not (${issueRecoveryActions.status} = 'escalated' and ${issueRecoveryActions.ownerType} = 'board')
          )
          then ${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'
          else null
        end`,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.status} in ('queued', 'running')`,
        ),
      ),
    sortedCandidateWakeIssueIds.length === 0
      ? Promise.resolve([] as BlockedInboxActiveWakeFact[])
      : loadBlockedInboxActiveWakes(dbOrTx, companyId, sortedCandidateWakeIssueIds),
    dbOrTx
      .select({
        companyId: heartbeatRuns.companyId,
        issueId: activeRunIssueIdExpr,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.status} = 'scheduled_retry'`,
        ),
      ),
    dbOrTx
      .select({
        id: issueThreadInteractions.id,
        issueId: issueThreadInteractions.issueId,
        kind: issueThreadInteractions.kind,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        createdAt: issueThreadInteractions.createdAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          sql`${issueThreadInteractions.status} = 'pending'`,
          reviewCoverageInteractionCondition(),
        ),
      ),
    dbOrTx
      .select({
        approvalId: approvals.id,
        issueId: issueApprovals.issueId,
        status: approvals.status,
        createdAt: approvals.createdAt,
      })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(
        and(
          eq(issueApprovals.companyId, companyId),
          eq(approvals.companyId, companyId),
          sql`${approvals.status} in ('pending', 'revision_requested')`,
        ),
      ),
    dbOrTx
      .select({
        id: issueRecoveryActions.id,
        companyId: issueRecoveryActions.companyId,
        sourceIssueId: issueRecoveryActions.sourceIssueId,
        status: issueRecoveryActions.status,
        ownerType: issueRecoveryActions.ownerType,
        ownerAgentId: issueRecoveryActions.ownerAgentId,
        ownerUserId: issueRecoveryActions.ownerUserId,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
        ),
      ),
    dbOrTx
      .select({
        id: issues.id,
        parentId: issues.parentId,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          isNotNull(issues.parentId),
          isNull(issues.hiddenAt),
          isNotNull(issues.harnessKind),
          sql`${issues.status} not in ('done', 'cancelled')`,
        ),
      ),
    loadBlockedInboxLatestHandoffMap(dbOrTx, companyId, rowIssueIds),
  ]);

  return {
    activeRunRows: activeRunRows as Array<{
      id: string;
      companyId: string;
      issueId: string | null;
      recoveryActionId: string | null;
      agentId: string | null;
      status: string;
    }>,
    wakeRows,
    scheduledRetryRows: scheduledRetryRows as Array<{
      companyId: string;
      issueId: string | null;
      agentId: string | null;
      status: string;
    }>,
    interactionRows: interactionRows as Array<{
      id: string;
      issueId: string;
      kind: string;
      continuationPolicy: string;
      createdAt: Date;
    }>,
    approvalRows: approvalRows as Array<{
      approvalId: string;
      issueId: string;
      status: string;
      createdAt: Date;
    }>,
    activeRecoveryActionRows: activeRecoveryActionRows as Array<{
      id: string;
      companyId: string;
      sourceIssueId: string;
      status: string;
      ownerType: string;
      ownerAgentId: string | null;
      ownerUserId: string | null;
    }>,
    openHarnessChildrenRows: openHarnessChildrenRows as Array<{
      id: string;
      parentId: string | null;
    }>,
    handoffMap,
  };
}
