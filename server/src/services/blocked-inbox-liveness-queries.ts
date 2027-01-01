import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  activityLog,
  approvals,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import type { SuccessfulRunHandoffState } from "@paperclipai/shared";
import { buildBlockedInboxActiveWakesBucketBitPlaneCtesSql } from "./active-wakeup-bucket-bitplanes.js";
import type { BlockerAttentionGraphNode } from "./issue-blocker-attention-probe.js";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";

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
  executionRunId: issues.executionRunId,
  executionWorkspaceId: issues.executionWorkspaceId,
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

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === "string") return JSON.parse(raw) as T[];
  return [];
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    return JSON.parse(raw) as Record<string, unknown>;
  }
  return {};
}

function toDateValue(raw: Date | string): Date {
  return raw instanceof Date ? raw : new Date(raw);
}

function buildHandoffMapFromRows(
  rows: ReadonlyArray<{ entityId: string; action: string; createdAt: Date | string }>,
): Map<string, Pick<SuccessfulRunHandoffState, "state" | "required" | "createdAt">> {
  const states = new Map<string, Pick<SuccessfulRunHandoffState, "state" | "required" | "createdAt">>();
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
      createdAt: toDateValue(row.createdAt),
    });
  }
  return states;
}

/**
 * Loads active (`queued`, `deferred_issue_execution`, `claimed`) wake requests
 * matching `sortedCandidateIssueIds` (plus null-`issueId` and recovery wakes)
 * using 32-UUID bucket range pruning and 5-bit occupied-bucket B-tree `= ANY`
 * index reconstruction so `agent_wakeup_requests.payload` is never projected or
 * detoasted for standard issue wakes and bind parameter count stays O(1) (`2` params total).
 */
export async function loadBlockedInboxActiveWakes(
  dbOrTx: any,
  companyId: string,
  sortedCandidateIssueIds: readonly string[],
): Promise<BlockedInboxActiveWakeFact[]> {
  const [bundle] = await dbOrTx
    .select({
      rows: sql<unknown>`(
        with _candidate_arr as materialized (
          select ${sql.param([...sortedCandidateIssueIds])}::text[] as "ids"
        ),
        ${buildBlockedInboxActiveWakesBucketBitPlaneCtesSql(companyId)}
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
  if (uniqueIssueIds.length === 0) return new Map();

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

  return buildHandoffMapFromRows(rows);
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

export async function loadMissingExplicitBlockerCandidatesById(
  dbOrTx: any,
  companyId: string,
  missingIds: readonly string[],
): Promise<BlockerAttentionGraphNode[]> {
  const uniqueIds = [...new Set(missingIds)];
  if (uniqueIds.length === 0) return [];
  return (await dbOrTx
    .select({
      id: issues.id,
      companyId: issues.companyId,
      parentId: issues.parentId,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      executionRunId: issues.executionRunId,
      executionWorkspaceId: issues.executionWorkspaceId,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param(uniqueIds)}::uuid[])`,
        sql`(${issues.status} <> 'done' or ${issues.executionWorkspaceId} is not null)`,
      ),
    )) as BlockerAttentionGraphNode[];
}

/**
 * Loads company-scoped liveness facts needed by `listIssueBlockedInboxAttentionWithFacts`
 * in 3 bounded parallel queries (a single 6-way JSON bundle for runs, retries, pending
 * interactions, pending approvals, active recovery actions, open non-hidden harness children,
 * and reachable missing explicit blocker candidates — capped to <= 9 bind parameters — alongside
 * the dedicated index-tuned active-wake bit-plane query and `DISTINCT ON` handoff lookup).
 */
export async function loadBlockedInboxCompanyLivenessFacts(
  dbOrTx: any,
  companyId: string,
  sortedCandidateWakeIssueIds: readonly string[],
  rowIssueIds: readonly string[],
  options?: {
    missingExplicitBlockerIds?: readonly string[];
  },
) {
  const uniqueMissingBlockerIds = [...new Set(options?.missingExplicitBlockerIds ?? [])];

  const extraExplicitBlockersJsonExpr =
    uniqueMissingBlockerIds.length === 0
      ? sql`'[]'::json`
      : sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              bi.id as "id",
              bi.company_id as "companyId",
              bi.parent_id as "parentId",
              bi.identifier as "identifier",
              bi.title as "title",
              bi.status as "status",
              bi.execution_run_id as "executionRunId",
              bi.execution_workspace_id as "executionWorkspaceId",
              bi.assignee_agent_id as "assigneeAgentId",
              bi.assignee_user_id as "assigneeUserId"
            from ${issues} bi
            where bi.company_id = ${companyId}::uuid
              and bi.id = any(${sql.param(uniqueMissingBlockerIds)}::uuid[])
              and (
                bi.status <> 'done'
                or bi.execution_workspace_id is not null
              )
          ) t
        )`;

  const [bundleRows, wakeRows, handoffMap] = await Promise.all([
    dbOrTx
      .select({
        bundle: sql<unknown>`(
          with _active_recovery_actions as materialized (
            select
              ${issueRecoveryActions.id} as "id",
              ${issueRecoveryActions.companyId} as "companyId",
              ${issueRecoveryActions.sourceIssueId} as "sourceIssueId",
              ${issueRecoveryActions.status} as "status",
              ${issueRecoveryActions.ownerType} as "ownerType",
              ${issueRecoveryActions.ownerAgentId} as "ownerAgentId",
              ${issueRecoveryActions.ownerUserId} as "ownerUserId"
            from ${issueRecoveryActions}
            where ${issueRecoveryActions.companyId} = ${companyId}
              and ${issueRecoveryActions.status} in ('active', 'escalated')
          ),
          _has_agent_recovery as materialized (
            select exists (
              select 1
              from _active_recovery_actions ara
              where ara."ownerAgentId" is not null
                and ara."ownerUserId" is null
                and not (ara."status" = 'escalated' and ara."ownerType" = 'board')
            ) as "active"
          )
          select json_build_object(
            'activeRunRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from (
                select
                  ${heartbeatRuns.id} as "id",
                  ${heartbeatRuns.companyId} as "companyId",
                  ${activeRunIssueIdExpr} as "issueId",
                  case
                    when (select "active" from _has_agent_recovery)
                      then ${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'
                    else null
                  end as "recoveryActionId",
                  ${heartbeatRuns.agentId} as "agentId",
                  ${heartbeatRuns.status} as "status"
                from ${heartbeatRuns}
                where ${heartbeatRuns.companyId} = ${companyId}
                  and ${heartbeatRuns.status} in ('queued', 'running')
              ) t
            ),
            'scheduledRetryRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from (
                select
                  ${heartbeatRuns.companyId} as "companyId",
                  ${activeRunIssueIdExpr} as "issueId",
                  ${heartbeatRuns.agentId} as "agentId",
                  ${heartbeatRuns.status} as "status"
                from ${heartbeatRuns}
                where ${heartbeatRuns.companyId} = ${companyId}
                  and ${heartbeatRuns.status} = 'scheduled_retry'
              ) t
            ),
            'interactionRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from (
                select
                  ${issueThreadInteractions.id} as "id",
                  ${issueThreadInteractions.issueId} as "issueId",
                  ${issueThreadInteractions.kind} as "kind",
                  ${issueThreadInteractions.continuationPolicy} as "continuationPolicy",
                  ${issueThreadInteractions.createdAt} as "createdAt"
                from ${issueThreadInteractions}
                where ${issueThreadInteractions.companyId} = ${companyId}
                  and ${issueThreadInteractions.status} = 'pending'
                  and ${reviewCoverageInteractionCondition()}
              ) t
            ),
            'approvalRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from (
                select
                  ap.id as "approvalId",
                  ia.issue_id as "issueId",
                  ap.status as "status",
                  ap.created_at as "createdAt"
                from ${issueApprovals} ia
                inner join ${approvals} ap on ia.approval_id = ap.id
                where ia.company_id = ${companyId}::uuid
                  and ap.company_id = ${companyId}::uuid
                  and ap.status in ('pending', 'revision_requested')
              ) t
            ),
            'activeRecoveryActionRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from _active_recovery_actions t
            ),
            'openHarnessChildrenRows',
            (
              select coalesce(json_agg(t), '[]'::json)
              from (
                select
                  ${issues.id} as "id",
                  ${issues.companyId} as "companyId",
                  ${issues.parentId} as "parentId",
                  ${issues.identifier} as "identifier",
                  ${issues.title} as "title",
                  ${issues.status} as "status",
                  ${issues.executionRunId} as "executionRunId",
                  ${issues.executionWorkspaceId} as "executionWorkspaceId",
                  ${issues.assigneeAgentId} as "assigneeAgentId",
                  ${issues.assigneeUserId} as "assigneeUserId"
                from ${issues}
                where ${issues.companyId} = ${companyId}
                  and ${issues.parentId} is not null
                  and ${issues.hiddenAt} is null
                  and ${issues.harnessKind} is not null
                  and ${issues.status} not in ('done', 'cancelled')
              ) t
            ),
            'extraExplicitBlockerCandidateRows',
            ${extraExplicitBlockersJsonExpr}
          )
        )`,
      })
      .from(sql`(select 1) as _blocked_inbox_liveness_bundle`),
    sortedCandidateWakeIssueIds.length === 0
      ? Promise.resolve([] as BlockedInboxActiveWakeFact[])
      : loadBlockedInboxActiveWakes(dbOrTx, companyId, sortedCandidateWakeIssueIds),
    loadBlockedInboxLatestHandoffMap(dbOrTx, companyId, rowIssueIds),
  ]);

  const parsed = parseJsonRecord(bundleRows?.[0]?.bundle);

  const rawInteractions = parseJsonArray<{
    id: string;
    issueId: string;
    kind: string;
    continuationPolicy: string;
    createdAt: Date | string;
  }>(parsed.interactionRows);

  const rawApprovals = parseJsonArray<{
    approvalId: string;
    issueId: string;
    status: string;
    createdAt: Date | string;
  }>(parsed.approvalRows);

  return {
    activeRunRows: parseJsonArray<{
      id: string;
      companyId: string;
      issueId: string | null;
      recoveryActionId: string | null;
      agentId: string | null;
      status: string;
    }>(parsed.activeRunRows),
    wakeRows,
    scheduledRetryRows: parseJsonArray<{
      companyId: string;
      issueId: string | null;
      agentId: string | null;
      status: string;
    }>(parsed.scheduledRetryRows),
    interactionRows: rawInteractions.map((entry) => ({
      ...entry,
      createdAt: toDateValue(entry.createdAt),
    })),
    approvalRows: rawApprovals.map((entry) => ({
      ...entry,
      createdAt: toDateValue(entry.createdAt),
    })),
    activeRecoveryActionRows: parseJsonArray<{
      id: string;
      companyId: string;
      sourceIssueId: string;
      status: string;
      ownerType: string;
      ownerAgentId: string | null;
      ownerUserId: string | null;
    }>(parsed.activeRecoveryActionRows),
    openHarnessChildrenRows: parseJsonArray<BlockerAttentionGraphNode>(
      parsed.openHarnessChildrenRows,
    ),
    extraExplicitBlockerCandidateRows: parseJsonArray<BlockerAttentionGraphNode>(
      parsed.extraExplicitBlockerCandidateRows,
    ),
    handoffMap,
  };
}
