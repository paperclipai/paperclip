import { sql } from "drizzle-orm";
import {
  agentConfigRevisions,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  assets,
  authUsers,
  chatActions,
  companies,
  companyMemberships,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issueRequirementLinks,
  issueTreeHolds,
  issues,
  projectWorkspaces,
  type Db,
} from "@paperclipai/db";
import { retryIdempotentDatabaseOperation } from "../../database-retry.js";

const NATIVE_PROVIDER_LIMIT_WINDOW_MS = 24 * 60 * 60_000;
const PROVIDER_LIMIT_EVIDENCE_ERROR_CODES_SQL = sql`('native_provider_usage_limit', 'provider_quota')`;
const PROVIDER_LIMIT_EVIDENCE_CATEGORIES_SQL = sql`('rate_limit', 'quota_exhausted')`;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export interface WarmAttemptWave1SidecarResult {
  wakeupRequest: {
    id: string;
    companyId: string;
    agentId: string;
    runId: string | null;
    idempotencyKey: string | null;
    requestedByActorType: string | null;
    requestedByActorId: string | null;
    reason: string | null;
    payload: Record<string, unknown> | null;
  } | null;
  wakeupActionIsFailedRunRetry: boolean;
  latestAgentConfigRevision: {
    id: string;
    changedKeys: string[];
    createdAt: Date;
  } | null;
  hasProviderLimitEvidence: boolean;
  hasCompanyPauseHolds: boolean;
  hasDependencyCandidates: boolean;
  hasExplicitFreshRecoveryAction: boolean;
  hasCleanActiveIssueWorkspace: boolean;
  runtimeContentDeleted: boolean;
  taskSessionContentDeleted: boolean;
  taskSessionContainsUndoneTurn: boolean;
  agentOrgAssignable: boolean;
  wakeAttachments: Array<{
    id: string;
    issueCommentId: string | null;
    filename: string | null;
    contentType: string | null;
    byteSize: number | null;
  }>;
  companyIssuePrefix: string | null;
  verifiedResponsibleUserMembership: {
    userId: string;
    membershipRole: string;
  } | null;
  effectiveWorkspaceProjectId: string | null;
  selectedSourceWorkspace: {
    id: string;
    companyId: string;
    projectId: string;
  } | null;
  hasIssueLevelAttachments: boolean;
  preloadedPluginLeaseRows?: import("../environment-runtime.js").PreloadedPluginTaskLeaseCandidates;
}

function parseSidecarDate(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Bundles independent read-only Wave 1 scalar/small-row checks into one single
 * SQL round-trip so Wave 1 stays well under a 10-connection pool budget.
 */
export async function loadWarmAttemptWave1Sidecar(
  db: Db,
  params: {
    companyId: string;
    agentId: string;
    adapterType?: string | null;
    taskKey?: string | null;
    runId: string;
    runResponsibleUserId?: string | null;
    issueId: string | null;
    wakeupRequestId: string | null;
    checkFailedRetry: boolean;
    wakeCommentIds: readonly string[];
    candidateEnvironmentId?: string | null;
    nowMs: number;
  },
): Promise<WarmAttemptWave1SidecarResult> {
  const limitWindowStart = new Date(params.nowMs - NATIVE_PROVIDER_LIMIT_WINDOW_MS).toISOString();
  const commentIds =
    params.issueId && params.wakeCommentIds.length > 0 && params.wakeCommentIds.length <= 8
      ? [...params.wakeCommentIds]
      : [];
  const firstCommentId = commentIds[0] ?? null;
  const commentIdsArraySql =
    commentIds.length > 0
      ? sql`ARRAY[${sql.join(commentIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`
      : sql`ARRAY[]::uuid[]`;

  return retryIdempotentDatabaseOperation(async () => {
    const rows = await db.execute<{
      wakeup_found: boolean;
      wakeup_id: string | null;
      wakeup_company_id: string | null;
      wakeup_agent_id: string | null;
      wakeup_run_id: string | null;
      wakeup_idempotency_key: string | null;
      wakeup_actor_type: string | null;
      wakeup_actor_id: string | null;
      wakeup_reason: string | null;
      wakeup_payload: Record<string, unknown> | null;
      is_failed_retry: boolean;
      rev_id: string | null;
      rev_created_at: Date | string | null;
      rev_changed_keys: unknown;
      has_provider_limit: boolean;
      has_pause_holds: boolean;
      has_dependency_candidates: boolean;
      has_explicit_fresh_recovery: boolean;
      has_clean_active_issue_workspace: boolean;
      runtime_content_deleted: boolean;
      task_session_content_deleted: boolean;
      task_session_undone_turn: boolean;
      agent_org_assignable: boolean;
      wake_attachments: unknown;
      company_issue_prefix: string | null;
      verified_resp_user_id: string | null;
      verified_resp_membership_role: string | null;
      effective_workspace_project_id: string | null;
      selected_source_workspace_id: string | null;
      selected_source_project_id: string | null;
      has_issue_level_attachments: boolean;
      plugin_lease_env_id: string | null;
      plugin_lease_driver_key: string | null;
      plugin_lease_items: unknown;
    }>(sql`
      WITH RECURSIVE wakeup_req AS (
        SELECT
          awr.id::text AS id,
          awr.company_id::text AS company_id,
          awr.agent_id::text AS agent_id,
          awr.run_id::text AS run_id,
          awr.idempotency_key,
          awr.requested_by_actor_type,
          awr.requested_by_actor_id,
          awr.reason,
          awr.payload,
          ${
            params.checkFailedRetry
              ? sql`coalesce((SELECT ca.kind = 'failed_run_retry' FROM ${chatActions} ca WHERE ca.id = awr.id LIMIT 1), false)`
              : sql`false`
          } AS is_failed_retry
        FROM ${agentWakeupRequests} awr
        WHERE ${
          params.wakeupRequestId
            ? sql`awr.id = ${params.wakeupRequestId}::uuid AND awr.company_id = ${params.companyId}::uuid`
            : sql`false`
        }
        LIMIT 1
      ),
      latest_rev AS (
        SELECT
          acr.id::text AS id,
          acr.created_at,
          acr.changed_keys
        FROM ${agentConfigRevisions} acr
        WHERE acr.company_id = ${params.companyId}::uuid
          AND acr.agent_id = ${params.agentId}::uuid
        ORDER BY acr.created_at DESC, acr.id DESC
        LIMIT 1
      ),
      task_sess AS (
        SELECT
          ats.last_run_id,
          ats.updated_at,
          coalesce(
            (
              SELECT saved_run.created_at
              FROM ${heartbeatRuns} saved_run
              WHERE ats.last_run_id IS NOT NULL
                AND saved_run.id = ats.last_run_id
                AND saved_run.company_id = ${params.companyId}::uuid
            ),
            ats.updated_at
          ) AS saved_at
        FROM ${agentTaskSessions} ats
        WHERE ${
          params.adapterType && params.taskKey
            ? sql`ats.company_id = ${params.companyId}::uuid AND ats.agent_id = ${params.agentId}::uuid AND ats.adapter_type = ${params.adapterType} AND ats.task_key = ${params.taskKey}`
            : sql`false`
        }
        LIMIT 1
      ),
      chain(id, reports_to, status, depth, path) AS (
        SELECT a.id, a.reports_to, a.status, 1, ARRAY[a.id]
        FROM ${agents} a
        WHERE a.company_id = ${params.companyId}::uuid
          AND a.id = ${params.agentId}::uuid
        UNION ALL
        SELECT mgr.id, mgr.reports_to, mgr.status, chain.depth + 1, chain.path || mgr.id
        FROM chain
        JOIN ${agents} mgr
          ON mgr.id = chain.reports_to
         AND mgr.company_id = ${params.companyId}::uuid
        WHERE chain.reports_to IS NOT NULL
          AND chain.depth < 32
          AND NOT (mgr.id = ANY(chain.path))
      ),
      org_chain AS (
        SELECT
          count(*) > 0
          AND bool_and(status NOT IN ('paused', 'terminated', 'pending_approval'))
          AND coalesce((SELECT reports_to IS NULL FROM chain ORDER BY depth DESC LIMIT 1), false) AS assignable
        FROM chain
      ),
      att AS (
        SELECT coalesce(
          jsonb_agg(
            jsonb_build_object(
              'id', t.id,
              'issueCommentId', t.issue_comment_id,
              'filename', t.filename,
              'contentType', t.content_type,
              'byteSize', t.byte_size
            )
          ),
          '[]'::jsonb
        ) AS items
        FROM (
          SELECT
            ia.id::text AS id,
            ia.issue_comment_id::text AS issue_comment_id,
            a.original_filename AS filename,
            a.content_type AS content_type,
            a.byte_size AS byte_size
          FROM ${issueAttachments} ia
          INNER JOIN ${assets} a
            ON a.id = ia.asset_id
           AND a.company_id = ${params.companyId}::uuid
          INNER JOIN ${issueComments} ic_att
            ON ic_att.id = ia.issue_comment_id
           AND ic_att.company_id = ${params.companyId}::uuid
           AND ic_att.deleted_at IS NULL
          WHERE ${
            params.issueId && commentIds.length > 0
              ? sql`ia.company_id = ${params.companyId}::uuid AND ia.issue_id = ${params.issueId}::uuid AND ia.issue_comment_id = ANY(${commentIdsArraySql})`
              : sql`false`
          }
          ORDER BY ia.created_at DESC, ia.id DESC
          LIMIT 21
        ) t
      ),
      candidate_resp_user AS (
        SELECT coalesce(
          ${readNonEmptyString(params.runResponsibleUserId ?? null)}::text,
          (SELECT requested_by_actor_id FROM wakeup_req WHERE requested_by_actor_type = 'user'),
          ${
            params.issueId && firstCommentId
              ? sql`(SELECT ic.author_user_id FROM ${issueComments} ic WHERE ic.id = ${firstCommentId}::uuid AND ic.company_id = ${params.companyId}::uuid AND ic.issue_id = ${params.issueId}::uuid AND ic.deleted_at IS NULL LIMIT 1)`
              : sql`NULL::text`
          },
          ${
            params.issueId
              ? sql`(SELECT coalesce(i.responsible_user_id, i.created_by_user_id) FROM ${issues} i WHERE i.id = ${params.issueId}::uuid AND i.company_id = ${params.companyId}::uuid LIMIT 1)`
              : sql`NULL::text`
          }
        ) AS user_id
      ),
      verified_resp_membership AS (
        SELECT
          u.id AS user_id,
          cm.membership_role AS membership_role
        FROM candidate_resp_user cru
        INNER JOIN ${authUsers} u
          ON cru.user_id IS NOT NULL
         AND u.id = cru.user_id
        INNER JOIN ${companyMemberships} cm
          ON cm.company_id = ${params.companyId}::uuid
         AND cm.principal_type = 'user'
         AND cm.principal_id = u.id
         AND cm.status = 'active'
        ORDER BY cm.created_at ASC, cm.id ASC
        LIMIT 1
      ),
      ws_scope AS (
        SELECT
          coalesce(i.project_id, ew.project_id, pw.project_id)::text AS effective_project_id,
          pw.id::text AS source_id,
          pw.project_id::text AS source_project_id,
          EXISTS (
            SELECT 1
            FROM ${issueAttachments} ia_top
            WHERE ia_top.company_id = ${params.companyId}::uuid
              AND ia_top.issue_id = i.id
              AND ia_top.issue_comment_id IS NULL
          ) AS has_issue_level_attachments
        FROM ${issues} i
        LEFT JOIN ${executionWorkspaces} ew
          ON ew.company_id = i.company_id
         AND ew.id = i.execution_workspace_id
        LEFT JOIN ${projectWorkspaces} pw
          ON pw.company_id = i.company_id
         AND pw.id = coalesce(ew.project_workspace_id, i.project_workspace_id)
        WHERE ${
          params.issueId
            ? sql`i.id = ${params.issueId}::uuid AND i.company_id = ${params.companyId}::uuid`
            : sql`false`
        }
        LIMIT 1
      ),
      plugin_leases AS (
        SELECT
          e.id::text AS env_id,
          (e.config->>'driverKey') AS driver_key,
          coalesce(
            jsonb_agg(
              jsonb_build_object(
                'id', el.id::text,
                'companyId', el.company_id::text,
                'environmentId', el.environment_id::text,
                'executionWorkspaceId', el.execution_workspace_id::text,
                'issueId', el.issue_id::text,
                'heartbeatRunId', el.heartbeat_run_id::text,
                'status', el.status,
                'leasePolicy', el.lease_policy,
                'provider', el.provider,
                'providerLeaseId', el.provider_lease_id,
                'acquiredAt', el.acquired_at,
                'lastUsedAt', el.last_used_at,
                'expiresAt', el.expires_at,
                'releasedAt', el.released_at,
                'failureReason', el.failure_reason,
                'cleanupStatus', el.cleanup_status,
                'metadata', el.metadata,
                'createdAt', el.created_at,
                'updatedAt', el.updated_at
              )
            ) FILTER (WHERE el.id IS NOT NULL),
            '[]'::jsonb
          ) AS items
        FROM ${environments} e
        LEFT JOIN ${environmentLeases} el
          ON el.company_id = ${params.companyId}::uuid
         AND el.environment_id = e.id
         AND (
           (el.heartbeat_run_id = ${params.runId}::uuid AND el.status = 'active')
           OR (
             el.status IN ('retained', 'pending_cleanup')
             AND el.issue_id = ${params.issueId}::uuid
             AND el.metadata->>'agentId' = ${params.agentId}
             AND el.metadata->>'driverKey' = (e.config->>'driverKey')
             AND el.metadata->'portableTaskSuccessor' IS NULL
           )
         )
        WHERE ${
          params.candidateEnvironmentId &&
          params.issueId &&
          params.adapterType === "paperclip_runner"
            ? sql`e.id = ${params.candidateEnvironmentId}::uuid AND e.driver = 'plugin' AND e.status = 'active' AND coalesce(btrim(e.config->>'driverKey'), '') <> ''`
            : sql`false`
        }
        GROUP BY e.id, e.config->>'driverKey'
      )
      SELECT
        EXISTS (SELECT 1 FROM wakeup_req) AS wakeup_found,
        (SELECT id FROM wakeup_req) AS wakeup_id,
        (SELECT company_id FROM wakeup_req) AS wakeup_company_id,
        (SELECT agent_id FROM wakeup_req) AS wakeup_agent_id,
        (SELECT run_id FROM wakeup_req) AS wakeup_run_id,
        (SELECT idempotency_key FROM wakeup_req) AS wakeup_idempotency_key,
        (SELECT requested_by_actor_type FROM wakeup_req) AS wakeup_actor_type,
        (SELECT requested_by_actor_id FROM wakeup_req) AS wakeup_actor_id,
        (SELECT reason FROM wakeup_req) AS wakeup_reason,
        (SELECT payload FROM wakeup_req) AS wakeup_payload,
        coalesce((SELECT is_failed_retry FROM wakeup_req), ${
          params.checkFailedRetry && params.wakeupRequestId
            ? sql`coalesce((SELECT ca.kind = 'failed_run_retry' FROM ${chatActions} ca WHERE ca.id = ${params.wakeupRequestId}::uuid LIMIT 1), false)`
            : sql`false`
        }) AS is_failed_retry,
        (SELECT id FROM latest_rev) AS rev_id,
        (SELECT created_at FROM latest_rev) AS rev_created_at,
        (SELECT changed_keys FROM latest_rev) AS rev_changed_keys,
        EXISTS (
          SELECT 1
          FROM ${heartbeatRuns} hr
          WHERE hr.company_id = ${params.companyId}::uuid
            AND hr.agent_id = ${params.agentId}::uuid
            AND hr.started_at >= ${limitWindowStart}::timestamptz
            AND hr.id <> ${params.runId}::uuid
            AND (
              hr.error_code IN ${PROVIDER_LIMIT_EVIDENCE_ERROR_CODES_SQL}
              OR (hr.result_json #>> '{providerFailure,category}') IN ${PROVIDER_LIMIT_EVIDENCE_CATEGORIES_SQL}
            )
        ) AS has_provider_limit,
        EXISTS (
          SELECT 1
          FROM ${issueTreeHolds} hold
          WHERE hold.company_id = ${params.companyId}::uuid
            AND hold.status = 'active'
            AND hold.mode = 'pause'
        ) AS has_pause_holds,
        ${
          params.issueId
            ? sql`(
                EXISTS (
                  SELECT 1
                  FROM ${issueRelations} ir
                  WHERE ir.company_id = ${params.companyId}::uuid
                    AND ir.related_issue_id = ${params.issueId}::uuid
                    AND ir.type = 'blocks'
                )
                OR EXISTS (
                  SELECT 1
                  FROM ${issueRequirementLinks} irl
                  WHERE irl.company_id = ${params.companyId}::uuid
                    AND irl.issue_id = ${params.issueId}::uuid
                    AND irl.role = 'blocked_by'
                )
              )`
            : sql`false`
        } AS has_dependency_candidates,
        ${
          params.issueId
            ? sql`EXISTS (
                SELECT 1
                FROM ${issueRecoveryActions} ira
                WHERE ira.company_id = ${params.companyId}::uuid
                  AND ira.source_issue_id = ${params.issueId}::uuid
                  AND (ira.evidence #>> '{explicitUserContinuation,runId}') = ${params.runId}
              )`
            : sql`false`
        } AS has_explicit_fresh_recovery,
        ${
          params.issueId
            ? sql`EXISTS (
                SELECT 1
                FROM ${issues} i
                INNER JOIN ${executionWorkspaces} ew
                  ON ew.company_id = i.company_id
                 AND (
                   ew.id = i.execution_workspace_id
                   OR (i.execution_workspace_id IS NULL AND ew.source_issue_id = i.id)
                 )
                WHERE i.id = ${params.issueId}::uuid
                  AND i.company_id = ${params.companyId}::uuid
                  AND i.workspace_pending_selection IS NULL
                  AND (ew.source_issue_id = i.id OR ew.source_issue_id IS NULL)
                  AND ew.status = 'active'
                  AND (ew.metadata -> 'taskDirectoryRetention') IS NULL
                  AND (ew.metadata -> 'reopenPending') IS NULL
              )`
            : sql`false`
        } AS has_clean_active_issue_workspace,
        EXISTS (
          SELECT 1
          FROM ${agentRuntimeState} ars
          INNER JOIN ${heartbeatRuns} hr_del
            ON hr_del.id = ars.last_run_id
           AND hr_del.company_id = ${params.companyId}::uuid
          WHERE ars.agent_id = ${params.agentId}::uuid
            AND ars.company_id = ${params.companyId}::uuid
            AND ars.session_id IS NOT NULL
            AND (hr_del.result_json ->> 'contentDeletedAt') IS NOT NULL
        ) AS runtime_content_deleted,
        EXISTS (
          SELECT 1
          FROM task_sess ts
          INNER JOIN ${heartbeatRuns} hr_ts_del
            ON hr_ts_del.id = ts.last_run_id
           AND hr_ts_del.company_id = ${params.companyId}::uuid
          WHERE ts.last_run_id IS NOT NULL
            AND (hr_ts_del.result_json ->> 'contentDeletedAt') IS NOT NULL
        ) AS task_session_content_deleted,
        ${
          params.issueId
            ? sql`EXISTS (
                SELECT 1
                FROM task_sess ts
                INNER JOIN ${issueComments} ic_undo
                  ON ic_undo.company_id = ${params.companyId}::uuid
                 AND ic_undo.issue_id = ${params.issueId}::uuid
                 AND ic_undo.undone_at IS NOT NULL
                 AND ic_undo.undone_at >= ts.saved_at
                WHERE EXISTS (
                  SELECT 1
                  FROM ${heartbeatRuns} turn_run
                  WHERE turn_run.company_id = ${params.companyId}::uuid
                    AND turn_run.issue_id = ${params.issueId}::uuid
                    AND turn_run.agent_id = ${params.agentId}::uuid
                    AND turn_run.started_at IS NOT NULL
                    AND (
                      turn_run.id = ic_undo.undone_run_id
                      OR (
                        turn_run.created_at >= ic_undo.created_at
                        AND turn_run.created_at <= ic_undo.undone_at
                      )
                    )
                )
              )`
            : sql`false`
        } AS task_session_undone_turn,
        coalesce((SELECT assignable FROM org_chain), false) AS agent_org_assignable,
        (SELECT items FROM att) AS wake_attachments,
        (SELECT c.issue_prefix FROM ${companies} c WHERE c.id = ${params.companyId}::uuid LIMIT 1) AS company_issue_prefix,
        (SELECT user_id FROM verified_resp_membership) AS verified_resp_user_id,
        (SELECT membership_role FROM verified_resp_membership) AS verified_resp_membership_role,
        (SELECT effective_project_id FROM ws_scope) AS effective_workspace_project_id,
        (SELECT source_id FROM ws_scope) AS selected_source_workspace_id,
        (SELECT source_project_id FROM ws_scope) AS selected_source_project_id,
        coalesce((SELECT has_issue_level_attachments FROM ws_scope), false) AS has_issue_level_attachments,
        (SELECT env_id FROM plugin_leases) AS plugin_lease_env_id,
        (SELECT driver_key FROM plugin_leases) AS plugin_lease_driver_key,
        (SELECT items FROM plugin_leases) AS plugin_lease_items
    `);

    const row = rows[0];
    const parsedAttachments = Array.isArray(row?.wake_attachments)
      ? (row.wake_attachments as Array<{
          id: string;
          issueCommentId: string | null;
          filename: string | null;
          contentType: string | null;
          byteSize: number | null;
        }>)
      : [];
    return {
      wakeupRequest:
        row?.wakeup_found && row.wakeup_id && row.wakeup_company_id && row.wakeup_agent_id
          ? {
              id: row.wakeup_id,
              companyId: row.wakeup_company_id,
              agentId: row.wakeup_agent_id,
              runId: row.wakeup_run_id ?? null,
              idempotencyKey: row.wakeup_idempotency_key ?? null,
              requestedByActorType: row.wakeup_actor_type ?? null,
              requestedByActorId: row.wakeup_actor_id ?? null,
              reason: row.wakeup_reason ?? null,
              payload:
                row.wakeup_payload && typeof row.wakeup_payload === "object" && !Array.isArray(row.wakeup_payload)
                  ? row.wakeup_payload
                  : null,
            }
          : null,
      wakeupActionIsFailedRunRetry: Boolean(row?.is_failed_retry),
      latestAgentConfigRevision: row?.rev_id
        ? {
            id: row.rev_id,
            changedKeys: Array.isArray(row.rev_changed_keys)
              ? row.rev_changed_keys.filter((key): key is string => typeof key === "string")
              : [],
            createdAt:
              row.rev_created_at instanceof Date
                ? row.rev_created_at
                : new Date(String(row.rev_created_at)),
          }
        : null,
      hasProviderLimitEvidence: Boolean(row?.has_provider_limit),
      hasCompanyPauseHolds: Boolean(row?.has_pause_holds),
      hasDependencyCandidates: Boolean(row?.has_dependency_candidates),
      hasExplicitFreshRecoveryAction: Boolean(row?.has_explicit_fresh_recovery),
      hasCleanActiveIssueWorkspace: Boolean(row?.has_clean_active_issue_workspace),
      runtimeContentDeleted: Boolean(row?.runtime_content_deleted),
      taskSessionContentDeleted: Boolean(row?.task_session_content_deleted),
      taskSessionContainsUndoneTurn: Boolean(row?.task_session_undone_turn),
      agentOrgAssignable: Boolean(row?.agent_org_assignable),
      wakeAttachments: parsedAttachments,
      companyIssuePrefix: row?.company_issue_prefix ?? null,
      verifiedResponsibleUserMembership:
        row?.verified_resp_user_id && row?.verified_resp_membership_role
          ? {
              userId: row.verified_resp_user_id,
              membershipRole: row.verified_resp_membership_role,
            }
          : null,
      effectiveWorkspaceProjectId: row?.effective_workspace_project_id ?? null,
      selectedSourceWorkspace:
        row?.selected_source_workspace_id && row?.selected_source_project_id
          ? {
              id: row.selected_source_workspace_id,
              companyId: params.companyId,
              projectId: row.selected_source_project_id,
            }
          : null,
      hasIssueLevelAttachments: Boolean(row?.has_issue_level_attachments),
      ...(row?.plugin_lease_env_id &&
      row.plugin_lease_driver_key &&
      params.issueId &&
      Array.isArray(row.plugin_lease_items)
        ? {
            preloadedPluginLeaseRows: {
              environmentId: row.plugin_lease_env_id,
              issueId: params.issueId,
              agentId: params.agentId,
              driverKey: row.plugin_lease_driver_key,
              heartbeatRunId: params.runId,
              rows: (row.plugin_lease_items as Array<Record<string, unknown>>).map(
                (item) =>
                  ({
                    id: String(item.id),
                    companyId: String(item.companyId),
                    environmentId: String(item.environmentId),
                    executionWorkspaceId:
                      typeof item.executionWorkspaceId === "string"
                        ? item.executionWorkspaceId
                        : null,
                    issueId: typeof item.issueId === "string" ? item.issueId : null,
                    heartbeatRunId:
                      typeof item.heartbeatRunId === "string" ? item.heartbeatRunId : null,
                    status: String(item.status),
                    leasePolicy: String(item.leasePolicy),
                    provider: typeof item.provider === "string" ? item.provider : null,
                    providerLeaseId:
                      typeof item.providerLeaseId === "string" ? item.providerLeaseId : null,
                    acquiredAt: parseSidecarDate(item.acquiredAt) ?? new Date(0),
                    lastUsedAt: parseSidecarDate(item.lastUsedAt) ?? new Date(0),
                    expiresAt: parseSidecarDate(item.expiresAt),
                    releasedAt: parseSidecarDate(item.releasedAt),
                    failureReason:
                      typeof item.failureReason === "string" ? item.failureReason : null,
                    cleanupStatus:
                      typeof item.cleanupStatus === "string" ? item.cleanupStatus : null,
                    metadata:
                      item.metadata &&
                      typeof item.metadata === "object" &&
                      !Array.isArray(item.metadata)
                        ? (item.metadata as Record<string, unknown>)
                        : null,
                    createdAt: parseSidecarDate(item.createdAt) ?? new Date(0),
                    updatedAt: parseSidecarDate(item.updatedAt) ?? new Date(0),
                  }) as typeof environmentLeases.$inferSelect,
              ),
            },
          }
        : {}),
    };
  });
}
