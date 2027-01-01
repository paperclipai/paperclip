import { and, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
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

export type BlockedInboxBlockerNodeFact = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  executionRunId: string | null;
  executionWorkspaceId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

export type BlockedInboxExtraExplicitBlockerFact = BlockedInboxBlockerNodeFact & {
  pendingFinalize: boolean;
};

export type BlockedInboxPreloadedGraphEdge = BlockedInboxExtraExplicitBlockerFact & {
  issueId: string | null;
  blockerIssueId: string;
};

export type BlockedInboxPreloadedGraphResult =
  | { status: "loaded"; edges: BlockedInboxPreloadedGraphEdge[] }
  | { status: "capped" };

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
 * Shared bit-plane active-wake CTE chain assuming `_candidate_arr(ids text[])` is
 * already defined in the enclosing `WITH` clause. Reconstructs matching
 * `payload ->> 'issueId'` values via monotonic B-tree `= ANY` scans without
 * projecting or detoasting `agent_wakeup_requests.payload` on standard issue wakes.
 */
function buildActiveWakesBitPlaneCtesSql(companyId: string, gateOnCandidates = false): SQL {
  const nonEmptyCandidateGuard = gateOnCandidates
    ? sql`and exists (select 1 from _candidate_arr a where coalesce(array_length(a."ids", 1), 0) > 0)`
    : sql``;
  return sql`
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
        ${nonEmptyCandidateGuard}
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
          ${nonEmptyCandidateGuard}
      ) w
      order by w."id"
    )
  `;
}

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
  const [bundle] = await dbOrTx
    .select({
      rows: sql<unknown>`(
        with _candidate_arr as materialized (
          select ${sql.param([...sortedCandidateIssueIds])}::text[] as "ids"
        ),
        ${buildActiveWakesBitPlaneCtesSql(companyId, false)}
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

/**
 * Loads company-scoped liveness facts needed by `listIssueBlockedInboxAttentionWithFacts`
 * in 3 bounded parallel queries (a single 6-way JSON bundle for runs, retries, pending
 * interactions, pending approvals, active recovery actions, open non-hidden harness children,
 * and missing explicit blocker candidates — capped to <= 9 bind parameters — alongside the
 * dedicated index-tuned active-wake bit-plane query and `DISTINCT ON` handoff lookup) instead
 * of fanning out 8–9 separate queries across narrow `web` connection pools.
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
    openHarnessChildrenRows: parseJsonArray<BlockedInboxBlockerNodeFact>(
      parsed.openHarnessChildrenRows,
    ),
    extraExplicitBlockerCandidateRows: parseJsonArray<BlockedInboxBlockerNodeFact>(
      parsed.extraExplicitBlockerCandidateRows,
    ),
    handoffMap,
  };
}

/**
 * Indexes already-loaded company blocker graph facts once so `readIssueBlockerAttentionBatch`
 * receives a `preloadedGraph` with the exact same reachability, pending-finalize semantics,
 * deduplication, sort order, and node/edge cap fallbacks as `readBlockerGraphSingleQuery`
 * without executing recursive `admitted_roots` CTE queries in PostgreSQL.
 */
export function createBlockedInboxPreloadedGraphBuilder(params: {
  companyId: string;
  maxDepth: number;
  maxNodes: number;
  graphIssues: ReadonlyArray<BlockedInboxBlockerNodeFact>;
  openHarnessChildrenRows: ReadonlyArray<BlockedInboxBlockerNodeFact>;
  extraExplicitBlockerRows: ReadonlyArray<BlockedInboxExtraExplicitBlockerFact>;
  graphRelations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>;
}): (roots: ReadonlyArray<{ id: string; companyId: string; status: string }>) => BlockedInboxPreloadedGraphResult {
  const {
    companyId,
    maxDepth,
    maxNodes,
    graphIssues,
    openHarnessChildrenRows,
    extraExplicitBlockerRows,
    graphRelations,
  } = params;

  const blockerNodesById = new Map<string, BlockedInboxExtraExplicitBlockerFact>();
  for (const issue of graphIssues) {
    if (issue.status !== "done") {
      blockerNodesById.set(issue.id, {
        id: issue.id,
        companyId: issue.companyId,
        parentId: issue.parentId,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        executionRunId: issue.executionRunId,
        executionWorkspaceId: issue.executionWorkspaceId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        pendingFinalize: false,
      });
    }
  }
  for (const child of openHarnessChildrenRows) {
    if (child.status !== "done" && child.status !== "cancelled" && !blockerNodesById.has(child.id)) {
      blockerNodesById.set(child.id, {
        ...child,
        pendingFinalize: false,
      });
    }
  }
  for (const extra of extraExplicitBlockerRows) {
    if (!blockerNodesById.has(extra.id)) {
      blockerNodesById.set(extra.id, extra);
    }
  }

  const explicitBlockersByBlockedId = new Map<string, string[]>();
  const seenExplicitPairs = new Set<string>();
  for (const rel of graphRelations) {
    if (rel.blockerIssueId === rel.blockedIssueId) continue;
    if (!blockerNodesById.has(rel.blockerIssueId)) continue;
    const pairKey = `${rel.blockedIssueId}:${rel.blockerIssueId}`;
    if (seenExplicitPairs.has(pairKey)) continue;
    seenExplicitPairs.add(pairKey);
    const list = explicitBlockersByBlockedId.get(rel.blockedIssueId);
    if (list) list.push(rel.blockerIssueId);
    else explicitBlockersByBlockedId.set(rel.blockedIssueId, [rel.blockerIssueId]);
  }

  const openChildrenByParentId = new Map<string, string[]>();
  const seenChildIds = new Set<string>();
  const registerOpenChild = (child: BlockedInboxBlockerNodeFact) => {
    if (!child.parentId || child.id === child.parentId) return;
    if (child.status === "done" || child.status === "cancelled") return;
    if (seenChildIds.has(child.id)) return;
    seenChildIds.add(child.id);
    const list = openChildrenByParentId.get(child.parentId);
    if (list) list.push(child.id);
    else openChildrenByParentId.set(child.parentId, [child.id]);
  };
  for (const issue of graphIssues) registerOpenChild(issue);
  for (const child of openHarnessChildrenRows) registerOpenChild(child);

  const maxEdges = maxNodes * 2;

  return (roots) => {
    const admittedRootIds = roots
      .filter((row) => row.companyId === companyId && row.status === "blocked")
      .slice(0, maxNodes)
      .map((row) => row.id);
    if (admittedRootIds.length === 0) return { status: "loaded", edges: [] };

    const existingNodeIds = new Set(admittedRootIds);
    const baseNodeCount = existingNodeIds.size;
    if (baseNodeCount >= maxNodes) return { status: "capped" };

    const remainingNodes = maxNodes - baseNodeCount;
    const walkRowCap = Math.min(maxNodes, admittedRootIds.length + remainingNodes) + 1;

    let currentLevel = new Set(admittedRootIds);
    let walkRowCount = currentLevel.size;
    if (walkRowCount >= walkRowCap) return { status: "capped" };

    const expandableNodes = new Set<string>();
    for (let depth = 0; depth < maxDepth && currentLevel.size > 0; depth += 1) {
      const nextLevel = new Set<string>();
      for (const nodeId of currentLevel) {
        expandableNodes.add(nodeId);
        for (const blockerId of explicitBlockersByBlockedId.get(nodeId) ?? []) {
          nextLevel.add(blockerId);
        }
        for (const childId of openChildrenByParentId.get(nodeId) ?? []) {
          nextLevel.add(childId);
        }
      }
      walkRowCount += nextLevel.size;
      if (walkRowCount >= walkRowCap) return { status: "capped" };
      currentLevel = nextLevel;
    }

    type InternalEdge = BlockedInboxPreloadedGraphEdge & { edgeKind: 0 | 1 };
    const dedupedByPair = new Map<string, InternalEdge>();
    let rawEdgeCount = 0;

    for (const nodeId of expandableNodes) {
      for (const blockerId of explicitBlockersByBlockedId.get(nodeId) ?? []) {
        const blockerNode = blockerNodesById.get(blockerId);
        if (!blockerNode) continue;
        rawEdgeCount += 1;
        if (rawEdgeCount > maxEdges) return { status: "capped" };
        const key = `${nodeId}:${blockerId}`;
        if (!dedupedByPair.has(key)) {
          dedupedByPair.set(key, {
            ...blockerNode,
            issueId: nodeId,
            blockerIssueId: blockerId,
            edgeKind: 0,
          });
        }
      }
    }

    for (const nodeId of expandableNodes) {
      for (const childId of openChildrenByParentId.get(nodeId) ?? []) {
        const childNode = blockerNodesById.get(childId);
        if (!childNode) continue;
        rawEdgeCount += 1;
        if (rawEdgeCount > maxEdges) return { status: "capped" };
        const key = `${nodeId}:${childId}`;
        if (!dedupedByPair.has(key)) {
          dedupedByPair.set(key, {
            ...childNode,
            pendingFinalize: false,
            issueId: nodeId,
            blockerIssueId: childId,
            edgeKind: 1,
          });
        }
      }
    }

    const sortedEdges = [...dedupedByPair.values()].sort((a, b) => {
      if (a.edgeKind !== b.edgeKind) return a.edgeKind - b.edgeKind;
      const aDoneRank = a.status !== "done" ? 0 : 1;
      const bDoneRank = b.status !== "done" ? 0 : 1;
      if (aDoneRank !== bDoneRank) return aDoneRank - bDoneRank;
      if (a.blockerIssueId !== b.blockerIssueId) {
        return a.blockerIssueId < b.blockerIssueId ? -1 : 1;
      }
      const aIssueId = a.issueId ?? "";
      const bIssueId = b.issueId ?? "";
      return aIssueId < bIssueId ? -1 : aIssueId > bIssueId ? 1 : 0;
    });

    if (sortedEdges.length >= maxEdges) return { status: "capped" };

    const distinctNodeIds = new Set(existingNodeIds);
    const edges: BlockedInboxPreloadedGraphEdge[] = [];
    for (const { edgeKind: _edgeKind, ...edge } of sortedEdges) {
      distinctNodeIds.add(edge.blockerIssueId);
      if (distinctNodeIds.size >= maxNodes) return { status: "capped" };
      edges.push(edge);
    }

    return { status: "loaded", edges };
  };
}
