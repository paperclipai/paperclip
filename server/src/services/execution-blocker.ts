import { isPreDispatchReviewWait } from "./pre-dispatch-review-wait.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { preDispatchExecutionWaitRecoveryActionPredicate } from "./pre-dispatch-execution-wait.js";
import { effectiveReconciliationHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import {
  classifyCandidateAction,
  executionBlockerRowCandidateSql,
  isOwnNativeResume,
  legacyShutdownBeforeDispatchExclusionSql,
  neverStartedDispatchCancellationExclusionSql,
  verifyCandidateRecoveryActions,
} from "./execution-blocker-candidates.js";
import { and, desc, eq, not, or, sql, type SQL } from "drizzle-orm";
import { preparedStatement, preparedStatements } from "./prepared-statements.js";
import { conversationRecoveryActionPredicate, getConversationOwnershipBlocker, listConversationOwnershipBlockers } from "./conversation-continuation.js";
import { agentWakeupRequests, chatConversations, chatEndpoints, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issues, issueRecoveryActions, nativeRunFinalizations, nativeRunResults, toolConnections, workspaceOperations, type Db } from "@paperclipai/db";
import { canContinueCancelledRun, readRunCancellation } from "./run-cancellation.js";
import { cancelledNativeStartupRunIds } from "./cancelled-native-startup.js";
import { heldRetryOffersRetry, resolveHeldTaskRetryRefusals } from "./task-retry-eligibility.js";
import { readRunFailureCause, withoutSqlStatementText, type ExecutionBlocker } from "@paperclipai/shared";
import { hasRequiredWorkspaceRecovery, LEGACY_WORKSPACE_RECOVERY_SCHEMA, nativeRunHasNoWorkspaceAccess } from "./workspace-restore-recovery-state.js";
import { NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES, unreconciledNativeExportPredicate } from "./native-runtime/native-workspace-reconstruction.js";
import {
  hasRecoveredCleanupStopReceipt,
  hasRemoteTerminationReceipt,
  hasStoppedEphemeralPluginTaskCleanupReceipt,
  remoteExecutionHasStopped,
} from "./remote-execution-termination.js";
import { inUuidArray } from "../database-id-filter.js";
import { readNativeWorkspaceSyncReference } from "./native-runtime/native-workspace-sync.js";
import { completedWorkspaceRecoveryCondition, recoveredWorkMessage, savedWorkOffersRetry, verifiedWorkspaceRepairRunIds, workspaceRecoveryDisplay } from "./workspace-recovery-receipt.js";
import { nativeManualAdmissionHoldMatches } from "./native-runtime/native-runner-ownership.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { NATIVE_CLEANUP_SETTLING_MESSAGE, NATIVE_SESSION_CLEANUP_QUARANTINED } from "./native-runtime/completed-turn-cleanup.js";
import { EXECUTION_FINALIZATION_DEADLINE_EXCEEDED, EXECUTION_FINALIZATION_DEADLINE_MESSAGE } from "./execution-control-deadline.js";
import { NATIVE_HUMAN_SELF_HANDOFF_KEY } from "./native-runtime/native-human-self-handoff.js";
import { withoutSupersededLostFilesHolds } from "./superseded-lost-files-hold.js";

const sqlStringList = (values: readonly string[]) =>
  sql.join(values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`)), sql`, `);
const sqlStringLiteral = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);

const blockerContextKeys = ["issueId", "taskId", "source", "connectionIntentResolution",
  "interactionKind", "interactionStatus", "mutation", "interactionId"] as const;
const blockerProfileKeys = ["adapterDispatch", "nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace", "legacyWorkspaceRecoveryMigration", "finalizedWorkspaceRecoveryMigration"] as const;
const blockerContextKeysSql = sqlStringList(blockerContextKeys);
const blockerProfileKeysSql = sqlStringList(blockerProfileKeys);
const blockerContextColumn = sql<Record<string, unknown> | null>`case
  when ${heartbeatRuns.contextSnapshot} is null then null else (
    select coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
      then ${heartbeatRuns.contextSnapshot} else '{}'::jsonb end) as field(key, value)
    where field.key in (${blockerContextKeysSql})
  ) end`;
const blockerProfileColumn = sql<Record<string, unknown> | null>`case
  when ${heartbeatRuns.runnerProfileJson} is null then null else (
    select coalesce(jsonb_object_agg(field.key, case field.key
      when 'adapterDispatch' then jsonb_build_object('adapterType', field.value->'adapterType')
      when 'nativeExecutionInput' then case when jsonb_typeof(field.value) = 'object' then (
        select coalesce(jsonb_object_agg(input_field.key, input_field.value), '{}'::jsonb)
        from jsonb_each(field.value) as input_field(key, value)
        where input_field.key in ('schema', 'binding', 'provider', 'workspace')
      ) else field.value end
      else field.value end), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object'
      then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) as field(key, value)
    where field.key in (${blockerProfileKeysSql})
  ) end`;
const blockerRunFields = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  agentId: heartbeatRuns.agentId,
  status: heartbeatRuns.status,
  startedAt: heartbeatRuns.startedAt,
  finishedAt: heartbeatRuns.finishedAt,
  error: heartbeatRuns.error,
  errorCode: heartbeatRuns.errorCode,
  issueId: heartbeatRuns.issueId,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  nativeSessionId: heartbeatRuns.nativeSessionId,
  runtimeMode: heartbeatRuns.runtimeMode,
  runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
  driverKind: heartbeatRuns.driverKind,
  processPid: heartbeatRuns.processPid,
  processGroupId: heartbeatRuns.processGroupId,
  processStartedAt: heartbeatRuns.processStartedAt,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  controllerBootId: heartbeatRuns.controllerBootId,
  controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  executionStage: heartbeatRuns.executionStage,
  resultJson: heartbeatRuns.resultJson,
  contextSnapshot: blockerContextColumn,
  runnerProfileJson: blockerProfileColumn,
};

/** Appended when the person can retry the stopped run on this task. */
export const EXECUTION_BLOCKER_PERSON_RETRY_ACTION =
  "A person can use Retry on this task, or send it a new message, to continue once the previous execution has stopped. Agents cannot retry it for them.";

/** SQL predicate for environment leases whose runtime or cleanup ownership has not settled. */
function uncleanedEnvironmentLeaseCondition() {
  return sql`((${environmentLeases.releasedAt} IS NULL AND NOT COALESCE(
      ${environmentLeases.status} = 'retained' AND ${environmentLeases.leasePolicy} = 'reuse_by_environment'
        AND ${environmentLeases.cleanupStatus} = 'success', false))
    OR ${environmentLeases.status} IN ('active', 'pending_cleanup') OR ${environmentLeases.cleanupStatus} = 'failed'
    OR COALESCE(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') <> 'false'
    OR (${heartbeatRuns.runtimeMode} = 'native' AND NOT COALESCE(
      (${environmentLeases.status} IN ('released', 'expired', 'failed')
        AND ${environmentLeases.releasedAt} IS NOT NULL AND (${environmentLeases.cleanupStatus} = 'success'
          OR (${environmentLeases.cleanupStatus} IS NULL AND (
            (${environmentLeases.provider} = 'local' AND ${environmentLeases.providerLeaseId} IS NULL)
            OR (${environmentLeases.provider} = 'ssh' AND ${environmentLeases.metadata}->>'driver' = 'ssh'
              AND ${environmentLeases.providerLeaseId} LIKE 'ssh://%')))))
      OR (${environmentLeases.status} = 'retained' AND ${environmentLeases.leasePolicy} = 'reuse_by_environment'
        AND ${environmentLeases.cleanupStatus} = 'success'), false)))`;
}

/**
 * Batched cleanup-pending check for predecessor runs in one company. Preserves the
 * `hasPendingRunCleanup` predicate in one fixed-arity SQL pass without `SELECT *`.
 */
export async function pendingRunCleanupRunIds(
  db: Db, companyId: string, runIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(runIds)], pending = new Set<string>();
  if (uniqueIds.length === 0) return pending;

  type ProjectedLease = {
    id: string; companyId: string; heartbeatRunId: string | null; leasePolicy: string; status: string;
    releasedAt: unknown; cleanupStatus: string | null; provider: string | null; providerLeaseId: string | null;
    metadata: Record<string, unknown> | null;
  };
  type ProjectedManualHoldOwner = Parameters<typeof nativeManualAdmissionHoldMatches>[1];

  const uncleanedLeaseSql = uncleanedEnvironmentLeaseCondition();
  const directPendingSql = sql`(EXISTS (SELECT 1 FROM ${nativeRunFinalizations}
      WHERE ${nativeRunFinalizations.companyId} = ${companyId} AND ${nativeRunFinalizations.runId} = ${heartbeatRuns.id}
        AND (${nativeRunFinalizations.leaseOwner} IS NOT NULL
          OR ${nativeRunFinalizations.phase} NOT IN ('committed', 'applied', 'terminal_failure')))
    OR ${heartbeatRuns.runnerProfileJson}->>'nativeWorkspaceFinalizationOwner' IS NOT NULL)`;
  const manualHoldWhereSql = sql`${heartbeatRuns.runtimeMode} = 'native'
    AND ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} AND ${nativeRunFinalizations.runId} = ${heartbeatRuns.id}
    AND ${nativeRunFinalizations.issueId} = ${heartbeatRuns.nativeIssueId} AND ${nativeRunFinalizations.phase} = 'terminal_failure'
    AND ${nativeRunFinalizations.failureCode} IN ('native_restart_recovery_blocked', 'native_retry_cancelled')
    AND ${nativeRunFinalizations.resultId} IS NULL`;
  const leaseExistsSql = sql`EXISTS (SELECT 1 FROM ${environmentLeases}
    WHERE ${environmentLeases.companyId} = ${companyId} AND ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id} AND ${uncleanedLeaseSql})`;

  // Missing or clean predecessor rows return 0 rows (invariants 3 and 7).
  const rows = await db.execute<{
    id: string; directPending: boolean; uncleanedLeases: ProjectedLease[]; manualHold: ProjectedManualHoldOwner | null;
  }>(sql`
    SELECT ${heartbeatRuns.id} AS id, (${directPendingSql}) AS "directPending",
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', ${environmentLeases.id}, 'companyId', ${environmentLeases.companyId},
          'heartbeatRunId', ${environmentLeases.heartbeatRunId}, 'leasePolicy', ${environmentLeases.leasePolicy},
          'status', ${environmentLeases.status}, 'releasedAt', ${environmentLeases.releasedAt},
          'cleanupStatus', ${environmentLeases.cleanupStatus}, 'provider', ${environmentLeases.provider},
          'providerLeaseId', ${environmentLeases.providerLeaseId},
          'metadata', jsonb_strip_nulls(jsonb_build_object(
            'workspaceRecoveryCleanup', ${environmentLeases.metadata}->'workspaceRecoveryCleanup',
            'runnerTaskLease', ${environmentLeases.metadata}->'runnerTaskLease',
            'runnerTaskExecutionStopped', ${environmentLeases.metadata}->'runnerTaskExecutionStopped',
            'remoteExecutionTermination', ${environmentLeases.metadata}->'remoteExecutionTermination'))))
        FROM ${environmentLeases} WHERE ${environmentLeases.companyId} = ${companyId}
          AND ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id} AND ${uncleanedLeaseSql}), '[]'::jsonb) AS "uncleanedLeases",
      (SELECT jsonb_build_object(
          'runId', ${nativeRunFinalizations.runId}, 'companyId', ${nativeRunFinalizations.companyId},
          'issueId', ${nativeRunFinalizations.issueId}, 'phase', ${nativeRunFinalizations.phase},
          'resultId', ${nativeRunFinalizations.resultId}, 'failureCode', ${nativeRunFinalizations.failureCode},
          'failureDetail', jsonb_build_object('systemRecovery', ${nativeRunFinalizations.failureDetail}->'systemRecovery'))
        FROM ${nativeRunFinalizations} WHERE ${manualHoldWhereSql} LIMIT 1) AS "manualHold"
    FROM ${heartbeatRuns} WHERE ${heartbeatRuns.companyId} = ${companyId} AND ${inUuidArray(heartbeatRuns.id, uniqueIds)}
      AND (${directPendingSql} OR ${leaseExistsSql} OR EXISTS (SELECT 1 FROM ${nativeRunFinalizations} WHERE ${manualHoldWhereSql}))`);

  const manualHoldChecks: string[] = [];
  for (const row of rows) {
    if (row.directPending) { pending.add(row.id); continue; }
    const hasBlockingLease = (row.uncleanedLeases ?? []).some(
      (lease) => !(hasRecoveredCleanupStopReceipt(lease) || hasStoppedEphemeralPluginTaskCleanupReceipt(lease)),
    );
    if (hasBlockingLease) pending.add(row.id);
    else if (row.manualHold && nativeManualAdmissionHoldMatches({ companyId, runId: row.id }, row.manualHold)) manualHoldChecks.push(row.id);
  }
  if (manualHoldChecks.length > 0) {
    const stillHeld = await Promise.all(manualHoldChecks.map(async (id) => (await remoteExecutionHasStopped(db, companyId, id)) ? null : id));
    for (const runId of stillHeld) if (runId) pending.add(runId);
  }
  return pending;
}

export async function hasPendingRunCleanup(db: Db, companyId: string, runId: string): Promise<boolean> {
  return (await pendingRunCleanupRunIds(db, companyId, [runId])).has(runId);
}

const restoreHoldCausesSql = sql.join(
  NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES.map((cause) => sql.raw(`'${cause.replaceAll("'", "''")}'`)),
  sql`, `,
);
const legacyWorkspaceRecoverySchemaSql = sql.raw(`'${LEGACY_WORKSPACE_RECOVERY_SCHEMA.replaceAll("'", "''")}'`);

/** Resolved recovery bookkeeping can still carry an effective no-replay hold. */
export function executionBlockerPredicate() {
  return and(
    not(conversationRecoveryActionPredicate()!),
    not(preDispatchExecutionWaitRecoveryActionPredicate()),
    not(legacyShutdownBeforeDispatchExclusionSql()),
    not(neverStartedDispatchCancellationExclusionSql()),
    or(unreconciledNativeExportPredicate(), effectiveReconciliationHoldPredicate()),
  );
}

export function nativeExecutionRecoveryActionPredicate() {
  return sql`exists (select 1 from ${heartbeatRuns}
    where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
      and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
      and ${heartbeatRuns.runtimeMode} = 'native')`;
}

// Exact runner startup lifecycle events (event-v3 schema): they open no turn.
// Every other runner-sourced event counts as provider work, so a new, unlisted
// or turn-scoped event (for example workspace.diff.recorded or a session goal)
// keeps the hold (fail closed). Server-side records without a source event
// (spans, process identity, lifecycle) count only when they name turn or
// provider work.
export const PROVIDER_STARTUP_EVENT_TYPES = ["harness.starting", "harness.ready", "harness.diagnostic", "harness.exited",
  "session.starting", "session.started", "session.resuming", "session.resumed", "session.reconciled", "session.updated",
  "session.capabilities.updated", "session.closed", "session.failed", "workspace.ready", "runtime.phase.changed",
  "runtime.activity.recorded", "provider.notice.recorded", "auth.credentials.updated", "run.attached", "run.detached",
  "mcp_app.discovered", "mcp_app.initializing", "mcp_app.ready", "mcp_app.resource.resolved",
  "mcp_app.host_context.changed", "mcp_app.teardown", "mcp_app.failed"] as const;
const SERVER_TURN_WORK_EVENT_PREFIXES = ["turn.", "item.", "tool.", "semantic_tool.", "run.result."] as const;
const SERVER_TURN_WORK_EVENT_TYPES = ["provider.event", "provider.rpc_result"] as const;

const anyPrefix = (eventType: SQL, prefixes: readonly string[]) =>
  sql.join(prefixes.map(prefix => sql`starts_with(${eventType}, ${sqlStringLiteral(prefix)})`), sql` or `);
const anyType = (eventType: SQL, types: readonly string[]) =>
  sql`${eventType} in (${sqlStringList(types)})`;

/** SQL truth for an event row (alias columns) that may prove provider turn work. */
export function providerTurnWorkEventCondition(eventType: SQL, sourceEventId: SQL) {
  return sql`((${sourceEventId} is not null and not ${anyType(eventType, PROVIDER_STARTUP_EVENT_TYPES)})
    or ${anyType(eventType, SERVER_TURN_WORK_EVENT_TYPES)} or ${anyPrefix(eventType, SERVER_TURN_WORK_EVENT_PREFIXES)})`;
}

/**
 * A Stop that the native startup owner fenced before it published a provider
 * handle proves that no provider turn ran. The run's own durable record must
 * agree: no turn, tool or provider event and no native result. `stopped` is
 * the SQL alias of the stopped run.
 */
export function stoppedBeforeProviderTurnCondition() {
  return sql`(stopped.status = 'cancelled' and stopped.runtime_mode = 'native'
    and stopped.result_json->'nativeCancellation'->>'schema' = 'paperclip.native-cancellation.v1'
    and stopped.result_json->'nativeCancellation'->>'runId' = stopped.id::text
    and stopped.result_json->'nativeCancellation'->>'scope' = 'run'
    and stopped.result_json->'nativeCancellation'->>'dispatchState' = 'acknowledged'
    and stopped.result_json->'nativeCancellation'->'beforeProviderTurn' = 'true'::jsonb
    and not exists (select 1 from ${heartbeatRunEvents} work
      where work.company_id = stopped.company_id and work.run_id = stopped.id
        and ${providerTurnWorkEventCondition(sql`work.event_type`, sql`work.source_event_id`)})
    and not exists (select 1 from ${nativeRunResults} result
      where result.company_id = stopped.company_id and result.run_id = stopped.id))`;
}

export function interruptedPreparationBeforeProviderWorkCondition() {
  return sql`(stopped.status = 'interrupted' and stopped.runtime_mode = 'legacy'
    and stopped.runtime_mode_resolved_at is null and stopped.execution_stage = 'preparing'
    and stopped.runner_profile_json#>>'{adapterDispatch,adapterType}' = 'paperclip_runner'
    and stopped.runner_profile_json->'nativeExecutionInput' is null
    and stopped.process_pid is null and stopped.process_group_id is null and stopped.process_started_at is null
    and stopped.session_id_after is null and stopped.native_issue_id is null and stopped.native_session_id is null
    and (stopped.controller_lease_expires_at is null or stopped.controller_lease_expires_at <= now())
    and (stopped.runner_profile_json->'remoteWorkspace' is null or exists (
      select 1 from jsonb_array_elements_text(case when jsonb_typeof(${issueRecoveryActions.evidence}#>'{systemRecovery,preservationOperationIds}') = 'array'
        then ${issueRecoveryActions.evidence}#>'{systemRecovery,preservationOperationIds}' else '[]'::jsonb end) saved(id)
      join ${workspaceOperations} op on op.id = ${canonicalExecutionUuid(sql`saved.id`)}
      where op.company_id = stopped.company_id and op.heartbeat_run_id = stopped.id and op.status = 'succeeded'
        and op.metadata->>'snapshotId' = stopped.runner_profile_json#>>'{remoteWorkspace,snapshotId}'))
    and coalesce(stopped.result_json#>'{executionRecovery,providerWorkStarted}', 'false'::jsonb) = 'false'::jsonb
    and case when stopped.result_json->'cancellation' is null then stopped.error_code = 'server_shutdown_interrupted'
      else stopped.result_json#>>'{cancellation,initiator,type}' = 'system'
        and coalesce(stopped.result_json#>>'{cancellation,source}', '') <> 'operator'
        and (stopped.result_json#>>'{cancellation,source}' = 'shutdown'
          or stopped.result_json#>'{cancellation,expected}' = 'false'::jsonb) end
    and not exists (select 1 from ${heartbeatRunEvents} work
      where work.company_id = stopped.company_id and work.run_id = stopped.id
        and (work.source_event_id is not null
          or work.event_type in ('adapter.invoke', ${sqlStringLiteral(PROCESS_START_REQUESTED)}, ${sqlStringLiteral(PROCESS_IDENTITY_RECORDED)})
          or ${providerTurnWorkEventCondition(sql`work.event_type`, sql`work.source_event_id`)}))
    and not exists (select 1 from ${nativeRunFinalizations} coordinator
      where coordinator.company_id = stopped.company_id and coordinator.run_id = stopped.id)
    and not exists (select 1 from ${nativeRunResults} result
      where result.company_id = stopped.company_id and result.run_id = stopped.id)
    and not exists (select 1 from ${environmentLeases} lease
      where lease.company_id = stopped.company_id and lease.heartbeat_run_id = stopped.id
        and not coalesce(lease.released_at is not null and lease.cleanup_status = 'success'
          and lease.status in ('released', 'expired', 'failed')
          and coalesce(lease.metadata->>'pendingCleanupInFlight', 'false') = 'false'
          and (lease.provider = 'local' or (
            lease.metadata#>>'{remoteExecutionTermination,schema}' = 'paperclip.remote-termination.v1'
            and lease.metadata#>>'{remoteExecutionTermination,companyId}' = lease.company_id::text
            and lease.metadata#>>'{remoteExecutionTermination,runId}' = stopped.id::text
            and lease.metadata#>>'{remoteExecutionTermination,leaseId}' = lease.id::text
            and lease.metadata#>>'{remoteExecutionTermination,provider}' = lease.provider
            and lease.metadata#>>'{remoteExecutionTermination,providerLeaseId}' = lease.provider_lease_id
            and lease.metadata#>>'{remoteExecutionTermination,state}' in ('stopped', 'destroyed'))), false)))`;
}

export function restoreHoldReleasedForCurrentOwnerPredicate() {
  const sourceRunId = sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`;
  const sourceRunUuid = canonicalExecutionUuid(sourceRunId);
  // JSON reads are NULL for other holds. Callers negate this predicate, so it
  // must be strictly true or false: NOT NULL would hide unrelated blockers.
  return sql`coalesce((${and(
    sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${legacyWorkspaceRecoverySchemaSql}`,
    sql`coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
    sql`exists (select 1 from ${heartbeatRuns} stopped
      join ${issues} task on task.company_id = stopped.company_id and task.id = ${issueRecoveryActions.sourceIssueId}
      where stopped.company_id = ${issueRecoveryActions.companyId}
        and stopped.id = ${sourceRunUuid}
        and stopped.status in ('failed', 'timed_out', 'interrupted', 'cancelled')
        and stopped.finished_at is not null
        and ((task.assignee_agent_id is not null
          and ((task.assignee_agent_id <> stopped.agent_id
            and not coalesce(task.status = 'in_review'
              and task.execution_state->>'status' = 'pending'
              and task.execution_state->'currentParticipant'->>'type' = 'agent'
              and task.execution_state->'currentParticipant'->>'agentId' = stopped.agent_id::text, false))
            or ${stoppedBeforeProviderTurnCondition()} or ${interruptedPreparationBeforeProviderWorkCondition()}))
          -- The stopped run handed this task to the person who owns it now
          -- (its own recorded hand-off). Its remaining outcomes were never
          -- that person's work; once its files are saved, the hold releases.
          or (task.assignee_agent_id is null and task.assignee_user_id is not null
            and jsonb_typeof(stopped.result_json->'${sql.raw(NATIVE_HUMAN_SELF_HANDOFF_KEY)}') = 'object'
            and stopped.result_json->'${sql.raw(NATIVE_HUMAN_SELF_HANDOFF_KEY)}'->>'issueId' = task.id::text
            and stopped.result_json->'${sql.raw(NATIVE_HUMAN_SELF_HANDOFF_KEY)}'->>'assigneeUserId' = task.assignee_user_id)))`,
    // Copyback put the files back into the task workspace that the new owner
    // reuses. A snapshot-only save needs an explicit fresh-workspace request
    // to attach it, so requiring `phase = 'workspace_recovery'` on each unique
    // preservation operation ID proves both completion and copyback-only phase
    // using the `(company_id, heartbeat_run_id, started_at)` index.
    completedWorkspaceRecoveryCondition(sourceRunId, { copybackOnly: true }),
  )}), false)`;
}

/**
 * The coordinator's own scheduled resume of one native run: the active action
 * that its failure wrote for that run and whose wake policy resumes that same
 * run. It is the authority for that resume, not a hold against it. A saved
 * governed wait whose shutdown confirmation is still pending records a
 * reconciliation cause here, and its same-run resume is what settles it.
 * Strictly true or false, because callers negate it.
 */
const NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSE_SET: ReadonlySet<string> = new Set(
  NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES,
);

/**
 * Strict superset pre-filter aligned with `restoreHoldPredicate()`.
 * Kept beside `restoreHoldPredicate()` so adding a restore-hold branch cannot drift.
 */
export function isRestoreHoldCandidateRecoveryAction(row: {
  cause: string;
  workspaceRestoreFailure: string | null;
  workspaceRestoreRecoverySchema: string | null;
}): boolean {
  return (
    NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSE_SET.has(row.cause) ||
    row.workspaceRestoreFailure === "restore_unsafe_archive" ||
    row.workspaceRestoreRecoverySchema === LEGACY_WORKSPACE_RECOVERY_SCHEMA
  );
}

/**
 * SQL superset matching `isRestoreHoldCandidateRecoveryAction` so batched
 * recovery-action queries filter out unrelated historical rows without
 * drifting from `restoreHoldPredicate()`.
 */
export function restoreHoldCandidateSql() {
  return or(
    sql`${issueRecoveryActions.cause} in (${restoreHoldCausesSql})`,
    sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
    sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${legacyWorkspaceRecoverySchemaSql}`,
  )!;
}

export function restoreHoldPredicate() {
  return or(
    unreconciledNativeExportPredicate(),
    sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
    sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${legacyWorkspaceRecoverySchemaSql}`,
  );
}

const blockerIssueFields = {
  id: issues.id, companyId: issues.companyId,
  conversationAgentId: issues.conversationAgentId, conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
  status: issues.status, assigneeAgentId: issues.assigneeAgentId, statusVersion: issues.statusVersion,
  executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId,
};

type BlockerIssue = Pick<typeof issues.$inferSelect, keyof typeof blockerIssueFields>;
type BlockerAction = typeof issueRecoveryActions.$inferSelect;
type BlockerRun = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "status" | "startedAt" | "finishedAt" | "error" | "errorCode" |
  "issueId" | "nativeIssueId" | "nativeSessionId" | "runtimeMode" | "runtimeModeResolvedAt" |
  "driverKind" | "processPid" | "processGroupId" | "processStartedAt" | "sessionIdAfter" |
  "controllerBootId" | "controllerLeaseExpiresAt" | "executionStage" | "resultJson" |
  "contextSnapshot" | "runnerProfileJson">;
type BlockerChatBinding = {
  state: string;
  endpointStatus: string | null;
  connectionStatus: string | null;
  connectionEnabled: boolean | null;
};

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isGuid(value: unknown): value is string {
  return typeof value === "string" && GUID_RE.test(value);
}

function mayHaveCompletedRestoreRelease(action: BlockerAction): boolean {
  const ev = action.evidence;
  if (ev.workspaceRestoreFailure === "restore_unsafe_archive") return false;
  const wrr = ev.workspaceRestoreRecovery as Record<string, unknown> | null | undefined;
  if (!wrr || typeof wrr !== "object" || wrr.schema !== LEGACY_WORKSPACE_RECOVERY_SCHEMA) return false;
  const sr = ev.systemRecovery as Record<string, unknown> | null | undefined;
  if (!sr || typeof sr !== "object" || sr.schema !== "paperclip.system-recovery.v1" || sr.state !== "complete") return false;
  if (sr.policyVersion !== 1 && sr.policyVersion !== "1") return false;
  if (!Array.isArray(sr.preservationOperationIds) || sr.preservationOperationIds.length === 0) return false;
  const wr = ev.workspaceRecovery as Record<string, unknown> | null | undefined;
  if (!wr || typeof wr !== "object" || wr.schema !== "paperclip.workspace-recovery.v1" || wr.status !== "recovered") return false;
  const sourceRunId = ev.runId ?? ev.sourceRunId;
  if (!isGuid(sourceRunId)) return false;
  return sr.sourceRunId === sourceRunId && wr.runId === sourceRunId;
}

function classifyBlockerCandidate(action: BlockerAction) {
  const meta = classifyCandidateAction(action);
  if (!meta.needsRestoreReleaseCheck || mayHaveCompletedRestoreRelease(action)) return meta;
  return {
    ...meta,
    needsRestoreReleaseCheck: false,
    needsSqlVerification: meta.isExportCause || meta.isLegacyReconciliation,
  };
}

async function listExecutionOwnershipBlockers(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
): Promise<Map<string, ExecutionBlocker>> {
  const ownership = await listConversationOwnershipBlockers(db, companyId, issueIds);
  const result = new Map<string, ExecutionBlocker>();
  for (const [issueId, blocker] of ownership) {
    result.set(issueId, { ...blocker, recoveryActionId: null });
  }
  return result;
}

const cancelledNativeFinalizationsStatement = preparedStatement((db: Db) =>
  db
    .select()
    .from(nativeRunFinalizations)
    .where(and(
      eq(nativeRunFinalizations.companyId, sql.placeholder("companyId")),
      sql`${nativeRunFinalizations.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_cancelled_native_finalizations"),
);

async function canRetryStoppedRunIds(db: Db, companyId: string, runs: readonly BlockerRun[]): Promise<Set<string>> {
  const retryable = new Set<string>();
  const cancelledCandidates: BlockerRun[] = [];
  for (const run of runs) {
    if (run.errorCode === "native_session_cleanup_quarantined") continue;
    if (["failed", "timed_out"].includes(run.status) || canContinueCancelledRun(run)) { retryable.add(run.id); continue; }
    if (run.status === "cancelled" && run.finishedAt && !run.processPid && !run.processGroupId && !run.processStartedAt && !run.sessionIdAfter) {
      cancelledCandidates.push(run);
    }
  }
  if (!cancelledCandidates.length) return retryable;
  const coordinators = await cancelledNativeFinalizationsStatement(db).execute({
    companyId,
    runIds: [...new Set(cancelledCandidates.map((run) => run.id))],
  });
  const coordinatorByRun = new Map(coordinators.map((row) => [row.runId, row]));
  for (const runId of await cancelledNativeStartupRunIds(db, companyId, cancelledCandidates, coordinatorByRun)) {
    retryable.add(runId);
  }
  return retryable;
}

function projectExecutionBlocker(input: {
  action: BlockerAction; restoreHold: BlockerAction | undefined; conversation: BlockerIssue | undefined;
  run: BlockerRun | undefined; runId: string | null; withoutWorkspace: boolean; workspaceRepairRequired: boolean;
  workspaceRecoveryState: ExecutionBlocker["workspaceRecovery"]; canReconstructWorkspace: boolean;
  reconstructionPending: boolean; savedMessageCount: number; eligibleContinuation: boolean;
  recoveredFailure: boolean; canRetry: boolean; chatBinding: BlockerChatBinding | undefined; heldRefusal: string | undefined;
}): ExecutionBlocker {
  const {
    action, restoreHold, conversation, run, runId, withoutWorkspace, workspaceRepairRequired,
    workspaceRecoveryState, canReconstructWorkspace, reconstructionPending, savedMessageCount,
    eligibleContinuation, recoveredFailure, canRetry, chatBinding, heldRefusal,
  } = input;
  const cancellation = run ? readRunCancellation(run.resultJson) : null;
  const runError = run && canRetry && isPreDispatchReviewWait(run)
    ? "Waiting for review; this continuation never started."
    : run?.errorCode === NATIVE_SESSION_CLEANUP_QUARANTINED ? NATIVE_CLEANUP_SETTLING_MESSAGE
    : run?.errorCode === EXECUTION_FINALIZATION_DEADLINE_EXCEEDED ? EXECUTION_FINALIZATION_DEADLINE_MESSAGE
    : cancellation?.reason ?? (run?.status === "cancelled"
      ? "Execution was cancelled; its source was not recorded."
      : run?.error ? withoutSqlStatementText(run.error, readRunFailureCause(run.resultJson)) : run?.error);
  const retryOffered = canRetry && (!chatBinding || recoveredFailure) && heldRetryOffersRetry(heldRefusal);
  const workspaceRecovery = workspaceRecoveryState?.status === "recovered"
    ? { ...workspaceRecoveryState, message: recoveredWorkMessage(run?.status, retryOffered) }
    : workspaceRecoveryState && { ...workspaceRecoveryState, canRetry: workspaceRecoveryState.canRetry && retryOffered };
  let nextAction = action.status === "active" && action.cause === EXECUTION_FINALIZATION_DEADLINE_EXCEEDED
    ? EXECUTION_FINALIZATION_DEADLINE_MESSAGE : action.nextAction;
  if (canRetry && heldRetryOffersRetry(heldRefusal) && !eligibleContinuation) nextAction += ` ${EXECUTION_BLOCKER_PERSON_RETRY_ACTION}`;
  if (chatBinding && !restoreHold) {
    if (chatBinding.state === "endpoint_removed" || !chatBinding.endpointStatus || chatBinding.endpointStatus === "archived") {
      nextAction = "This chat connection was removed. Inspect the stopped run and create a new task to continue the work.";
    } else if (chatBinding.state === "unavailable" || !["active", "verifying"].includes(chatBinding.endpointStatus) ||
        chatBinding.connectionStatus !== "active" || !chatBinding.connectionEnabled) {
      nextAction = "This chat connection is unavailable. Restore access in Apps or create a new task to continue the work.";
    } else {
      nextAction = "Send a new chat message to continue this conversation.";
    }
  } else if (!restoreHold && run?.status === "cancelled" && !eligibleContinuation && !canRetry && action.cause === "legacy_execution_requires_reconciliation") {
    nextAction += " Inspect the run before sending a new message to request continuation.";
  }
  if (withoutWorkspace && (restoreHold || run?.status === "cancelled") && !run?.resultJson?.externalWorkspaceInspection) {
    nextAction = run?.driverKind === "grok_bot_mcp"
      ? "Inspect this Bot in Grok Bot, then clear the recovery hold and verify the connection in the agent's Runtime settings before assigning more work."
      : "Inspect the stopped work in the external agent and its connection before requesting continuation.";
  }
  if (run?.resultJson?.externalWorkspaceInspection && !restoreHold) {
    nextAction = "Verify the Grok connection, then send a new message to continue. The stopped work will not be replayed.";
  }
  return {
    recoveryActionId: action.id, runId, agentId: run?.agentId ?? null, cause: action.cause,
    nextAction: workspaceRecovery?.message ?? (reconstructionPending ? "Continuation from saved sources is queued and waiting for execution checks." : nextAction),
    ...(workspaceRecovery ? { workspaceRecovery } : {}),
    runStatus: run?.status ?? null, runError: runError?.slice(0, 1024) ?? null,
    canContinue: eligibleContinuation && !chatBinding, canRetry: retryOffered,
    ...(restoreHold ? { workspaceRepairRequired, canRecordWorkspaceRepair: workspaceRepairRequired && hasRequiredWorkspaceRecovery(action.evidence) } : {}),
    savedMessageCount,
    ...(canReconstructWorkspace ? { canReconstructWorkspace, workspaceRecoveryStatusVersion: conversation!.statusVersion } : {}),
    ...(reconstructionPending ? { workspaceReconstructionPending: true } : {}),
  };
}

export async function getExecutionOwnershipBlocker(db: Db, companyId: string, issueId: string): Promise<ExecutionBlocker | null> {
  const ownership = await getConversationOwnershipBlocker(db, companyId, issueId);
  return ownership ? { ...ownership, recoveryActionId: null } : null;
}

export type ListExecutionBlockersOptions = {
  /** Pre-fetched locked issues keyed by issueId. */
  lockedIssues?: ReadonlyMap<string, BlockerIssue>;
  /** Optional per-issue conversation reset comment IDs (e.g. for `/new` commands). */
  conversationResetCommentIds?: ReadonlyMap<string, string>;
  /** The native run being dispatched; its own scheduled resume does not block it. */
  resumingNativeRunId?: string | null;
  recoveryHoldOnly?: boolean;
  /** Only evaluate issues carrying an active restore hold (skipping fallback non-restore-hold action lookups). */
  restoreHoldsOnly?: boolean;
};

type CandidateRecoveryActionShape = "single_all" | "multi_all" | "single_restore" | "multi_restore";
type SingleOrMultiShape = "single" | "multi";

const wakeIssueSql = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
const chatBindingSelectFields = {
  issueId: chatConversations.issueId,
  state: chatConversations.state,
  endpointStatus: chatEndpoints.status,
  connectionStatus: toolConnections.status,
  connectionEnabled: toolConnections.enabled,
};

const candidateRecoveryActionsStatements = preparedStatements((db: Db, shape: CandidateRecoveryActionShape) => {
  const isSingle = shape === "single_all" || shape === "single_restore";
  const restoreOnly = shape === "single_restore" || shape === "multi_restore";
  return db
    .select()
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, sql.placeholder("companyId")),
      isSingle
        ? eq(issueRecoveryActions.sourceIssueId, sql.placeholder("issueId"))
        : sql`${issueRecoveryActions.sourceIssueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      ...(restoreOnly ? [restoreHoldCandidateSql()] : []),
      executionBlockerRowCandidateSql(),
    ))
    .orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id))
    .prepare(`exec_blocker_candidate_actions_${shape}`);
});

const blockerIssuesStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select(blockerIssueFields)
    .from(issues)
    .where(and(
      eq(issues.companyId, sql.placeholder("companyId")),
      shape === "single"
        ? eq(issues.id, sql.placeholder("issueId"))
        : sql`${issues.id} = any(${sql.placeholder("issueIds")}::uuid[])`,
    ))
    .prepare(`exec_blocker_issues_${shape}`),
);

const blockerWakeupsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select({
      id: agentWakeupRequests.id,
      issueId: wakeIssueSql,
      reason: agentWakeupRequests.reason,
      runId: agentWakeupRequests.runId,
      requestedAt: agentWakeupRequests.requestedAt,
      commentId: sql<string | null>`${agentWakeupRequests.payload}->>'commentId'`,
      wakeCommentId: sql<string | null>`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeCommentId}'`,
      wakeCommentIds: sql<unknown>`${agentWakeupRequests.payload}#>'{_paperclipWakeContext,wakeCommentIds}'`,
      taskRetrySourceRunId: sql<string | null>`${agentWakeupRequests.payload}#>>'{taskRetry,sourceRunId}'`,
      executionWaitReason: sql<string | null>`${agentWakeupRequests.payload}#>>'{executionWait,reason}'`,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      shape === "single"
        ? eq(wakeIssueSql, sql.placeholder("issueId"))
        : sql`${wakeIssueSql} = any(${sql.placeholder("issueIds")}::text[])`,
    ))
    .prepare(`exec_blocker_wakeups_${shape}`),
);

const blockerRunsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  db
    .select(blockerRunFields)
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      shape === "single"
        ? eq(heartbeatRuns.id, sql.placeholder("runId"))
        : sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
    ))
    .prepare(`exec_blocker_runs_${shape}`),
);

const blockerChatBindingsStatements = preparedStatements((db: Db, shape: SingleOrMultiShape) =>
  shape === "single"
    ? db
        .select(chatBindingSelectFields)
        .from(chatConversations)
        .leftJoin(chatEndpoints, and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.id, chatConversations.endpointId)))
        .leftJoin(toolConnections, and(eq(toolConnections.companyId, sql.placeholder("companyId")), eq(toolConnections.id, chatEndpoints.connectionId)))
        .where(and(eq(chatConversations.companyId, sql.placeholder("companyId")), eq(chatConversations.issueId, sql.placeholder("issueId"))))
        .limit(1)
        .prepare("exec_blocker_chat_bindings_single")
    : db
        .selectDistinctOn([chatConversations.issueId], chatBindingSelectFields)
        .from(chatConversations)
        .leftJoin(chatEndpoints, and(eq(chatEndpoints.companyId, sql.placeholder("companyId")), eq(chatEndpoints.id, chatConversations.endpointId)))
        .leftJoin(toolConnections, and(eq(toolConnections.companyId, sql.placeholder("companyId")), eq(toolConnections.id, chatEndpoints.connectionId)))
        .where(and(
          eq(chatConversations.companyId, sql.placeholder("companyId")),
          sql`${chatConversations.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
        ))
        .orderBy(chatConversations.issueId)
        .prepare("exec_blocker_chat_bindings_multi"),
);

const blockerResetCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      authorUserId: issueComments.authorUserId,
      deletedAt: issueComments.deletedAt,
      body: issueComments.body,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_reset_comments"),
);

const blockerBoundaryCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      createdAt: issueComments.createdAt,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_boundary_comments"),
);

const blockerNativeRunsStatement = preparedStatement((db: Db) =>
  db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
    ))
    .prepare("exec_blocker_native_runs"),
);

const blockerExportLeasesStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: environmentLeases.id,
      companyId: environmentLeases.companyId,
      heartbeatRunId: environmentLeases.heartbeatRunId,
      provider: environmentLeases.provider,
      providerLeaseId: environmentLeases.providerLeaseId,
      releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus,
      status: environmentLeases.status,
      metadata: sql<Record<string, unknown> | null>`case when ${environmentLeases.metadata} is null then null else jsonb_build_object(
        'remoteExecutionTermination', ${environmentLeases.metadata}->'remoteExecutionTermination'
      ) end`,
    })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, sql.placeholder("companyId")),
      sql`${environmentLeases.id} = any(${sql.placeholder("leaseIds")}::uuid[])`,
    ))
    .prepare("exec_blocker_export_leases"),
);

const blockerSavedCommentsStatement = preparedStatement((db: Db) =>
  db
    .select({ id: issueComments.id, issueId: issueComments.issueId })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, sql.placeholder("companyId")),
      sql`${issueComments.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      sql`${issueComments.id} = any(${sql.placeholder("commentIds")}::uuid[])`,
      sql`${issueComments.authorType} = 'user'`,
      sql`${issueComments.deletedAt} is null`,
      sql`not exists (select 1 from (
        select consumed.context_snapshot->>'issueId' as issue_id,
          consumed.context_snapshot->>'wakeCommentId' as comment_id,
          consumed.context_snapshot->'wakeCommentIds' as comment_ids
        from ${heartbeatRuns} consumed where consumed.company_id = ${sql.placeholder("companyId")}
          and consumed.context_snapshot->>'issueId' = any(${sql.placeholder("issueIdTexts")}::text[])
          and not (consumed.status = 'cancelled' and consumed.started_at is null)
        offset 0
      ) consumed where consumed.issue_id = ${issueComments.issueId}::text
        and (consumed.comment_id = ${issueComments.id}::text
          or consumed.comment_ids @> jsonb_build_array(${issueComments.id}::text)))`,
    ))
    .prepare("exec_blocker_saved_comments"),
);

/**
 * Batched execution-blocker resolution for a set of issues in one company.
 * Shares the exact predicates and pure projection with `getExecutionBlocker` so
 * list views and single-task checks stay in 100% parity with O(1) DB waves.
 */
export async function listExecutionBlockersForIssues(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
  options?: ListExecutionBlockersOptions,
): Promise<Map<string, ExecutionBlocker | null>> {
  const uniqueIds = issueIds.length <= 1 ? [...issueIds] : [...new Set(issueIds)];
  const result = new Map<string, ExecutionBlocker | null>(uniqueIds.map((id) => [id, null]));
  if (!uniqueIds.length) return result;

  const loadCandidateRecoveryActions = (restoreOnly: boolean) => {
    if (uniqueIds.length === 1) {
      return candidateRecoveryActionsStatements(db, restoreOnly ? "single_restore" : "single_all").execute({
        companyId,
        issueId: uniqueIds[0]!,
      });
    }
    return candidateRecoveryActionsStatements(db, restoreOnly ? "multi_restore" : "multi_all").execute({
      companyId,
      issueIds: uniqueIds,
    });
  };
  const loadIssues = (ids: readonly string[]) => {
    const missing = ids.filter((id) => { const l = options?.lockedIssues?.get(id); return !(l && l.id === id && l.companyId === companyId); });
    if (!missing.length) return Promise.resolve([] as BlockerIssue[]);
    return missing.length === 1
      ? blockerIssuesStatements(db, "single").execute({ companyId, issueId: missing[0]! })
      : blockerIssuesStatements(db, "multi").execute({ companyId, issueIds: missing });
  };
  const loadWakeups = (ids: readonly string[]) => {
    if (!ids.length) return Promise.resolve([] as Awaited<ReturnType<ReturnType<typeof blockerWakeupsStatements>["execute"]>>);
    return ids.length === 1
      ? blockerWakeupsStatements(db, "single").execute({ companyId, issueId: ids[0]! })
      : blockerWakeupsStatements(db, "multi").execute({ companyId, issueIds: [...ids] });
  };
  const loadRuns = (runIds: readonly string[]) => {
    if (!runIds.length) return Promise.resolve([] as BlockerRun[]);
    return runIds.length === 1
      ? blockerRunsStatements(db, "single").execute({ companyId, runId: runIds[0]! })
      : blockerRunsStatements(db, "multi").execute({ companyId, runIds: [...runIds] });
  };
  const loadChatBindings = (ids: readonly string[]) => {
    if (!ids.length) return Promise.resolve([] as Awaited<ReturnType<ReturnType<typeof blockerChatBindingsStatements>["execute"]>>);
    return ids.length === 1
      ? blockerChatBindingsStatements(db, "single").execute({ companyId, issueId: ids[0]! })
      : blockerChatBindingsStatements(db, "multi").execute({ companyId, issueIds: [...ids] });
  };

  const conversationByIssue = new Map<string, BlockerIssue>();
  if (options?.lockedIssues?.size) {
    for (const id of uniqueIds) {
      const locked = options.lockedIssues.get(id);
      if (locked && locked.id === id && locked.companyId === companyId) conversationByIssue.set(id, locked);
    }
  }

  let restoreHoldByIssue: Map<string, BlockerAction>;
  let actionByIssue: Map<string, BlockerAction>;
  let runById: Map<string, BlockerRun>;
  let wakeupRows: Awaited<ReturnType<typeof loadWakeups>>;
  let chatBindingRows: Awaited<ReturnType<typeof loadChatBindings>>;

  if (options?.restoreHoldsOnly) {
    const candidateActions = await withoutSupersededLostFilesHolds(db, companyId, await loadCandidateRecoveryActions(true));
    if (!candidateActions.length) return result;
    const entries = candidateActions.map((action) => ({ action, meta: classifyBlockerCandidate(action) }));
    const toVerify = entries.filter((entry) => entry.meta.needsSqlVerification);
    const candidateIssueIdSet = new Set<string>();
    const candidateRunIdSet = new Set<string>();
    for (const entry of entries) {
      candidateIssueIdSet.add(entry.action.sourceIssueId);
      const candidateRunId = entry.action.evidence.runId ?? entry.action.evidence.sourceRunId;
      if (isGuid(candidateRunId)) candidateRunIdSet.add(candidateRunId);
    }
    const candidateIssueIds = [...candidateIssueIdSet];
    const [verifiedRows, issueRows, ownershipByIssue, runRows, fetchedWakeups, fetchedChatBindings] = await Promise.all([
      toVerify.length
        ? verifyCandidateRecoveryActions(db, companyId, toVerify, restoreHoldReleasedForCurrentOwnerPredicate)
        : Promise.resolve([] as Array<{ id: string }>),
      loadIssues(candidateIssueIds),
      options.recoveryHoldOnly ? Promise.resolve(new Map<string, ExecutionBlocker>()) : listExecutionOwnershipBlockers(db, companyId, candidateIssueIds),
      loadRuns([...candidateRunIdSet]),
      loadWakeups(candidateIssueIds),
      loadChatBindings(candidateIssueIds),
    ]);
    const sqlVerifiedIds = new Set(verifiedRows.map((row) => row.id));
    restoreHoldByIssue = new Map();
    const restoreHoldRows: BlockerAction[] = [];
    for (const entry of entries) {
      const id = entry.action.sourceIssueId;
      if (restoreHoldByIssue.has(id)) continue;
      if (!entry.meta.needsSqlVerification || sqlVerifiedIds.has(entry.action.id)) {
        restoreHoldByIssue.set(id, entry.action);
        restoreHoldRows.push(entry.action);
      }
    }
    if (!restoreHoldRows.length) return result;
    for (const row of issueRows) conversationByIssue.set(row.id, row);
    actionByIssue = new Map();
    for (const row of restoreHoldRows) {
      const ownership = ownershipByIssue.get(row.sourceIssueId);
      if (ownership) result.set(row.sourceIssueId, ownership);
      else actionByIssue.set(row.sourceIssueId, row);
    }
    runById = new Map(runRows.map((row) => [row.id, row]));
    wakeupRows = fetchedWakeups;
    chatBindingRows = fetchedChatBindings;
  } else {
    const [candidateActions, ownershipByIssue] = await Promise.all([
      loadCandidateRecoveryActions(false).then((actions) => withoutSupersededLostFilesHolds(db, companyId, actions)),
      options?.recoveryHoldOnly ? Promise.resolve(new Map<string, ExecutionBlocker>()) : listExecutionOwnershipBlockers(db, companyId, uniqueIds),
    ]);

    if (!candidateActions.length) {
      if (!ownershipByIssue.size) return result;
      const ownedResetCandidateIds = options?.conversationResetCommentIds?.size
        ? [...ownershipByIssue.keys()].filter((id) => options.conversationResetCommentIds!.has(id))
        : [];
      if (ownedResetCandidateIds.length) {
        for (const row of await loadIssues(ownedResetCandidateIds)) conversationByIssue.set(row.id, row);
      }
      const ownedResetPairs = ownedResetCandidateIds.flatMap((id) => {
        const commentId = options?.conversationResetCommentIds?.get(id);
        return conversationByIssue.get(id)?.conversationAgentId && commentId ? [{ issueId: id, commentId }] : [];
      });
      const resetComments = ownedResetPairs.length
        ? await blockerResetCommentsStatement(db).execute({
            companyId,
            issueIds: [...new Set(ownedResetPairs.map((p) => p.issueId))],
            commentIds: [...new Set(ownedResetPairs.map((p) => p.commentId))],
          })
        : [];
      const resetCommentByKey = new Map(resetComments.map((c) => [`${c.issueId}:${c.id}`, c]));
      const resetIssueIds = new Set(ownedResetPairs.flatMap((p) => {
        const cmd = resetCommentByKey.get(`${p.issueId}:${p.commentId}`);
        return cmd?.authorUserId && !cmd.deletedAt && cmd.body.trim() === "/new" ? [p.issueId] : [];
      }));
      for (const [id, ownership] of ownershipByIssue) {
        if (!resetIssueIds.has(id)) result.set(id, ownership);
      }
      return result;
    }

    const candidatesByIssue = new Map<string, Array<{ action: BlockerAction; meta: ReturnType<typeof classifyBlockerCandidate> }>>();
    const toVerify: Array<{ action: BlockerAction; meta: ReturnType<typeof classifyBlockerCandidate> }> = [];
    for (const action of candidateActions) {
      const id = action.sourceIssueId;
      if (ownershipByIssue.has(id) && !options?.conversationResetCommentIds?.has(id)) continue;
      const entry = { action, meta: classifyBlockerCandidate(action) };
      const list = candidatesByIssue.get(id) ?? [];
      list.push(entry);
      candidatesByIssue.set(id, list);
      if (entry.meta.needsSqlVerification) toVerify.push(entry);
    }

    const neededIssueIdSet = new Set<string>(candidatesByIssue.keys());
    if (options?.conversationResetCommentIds?.size) {
      for (const id of ownershipByIssue.keys()) {
        if (options.conversationResetCommentIds.has(id)) neededIssueIdSet.add(id);
      }
    }
    const [verifiedRows, issueRows] = await Promise.all([
      verifyCandidateRecoveryActions(db, companyId, toVerify, restoreHoldReleasedForCurrentOwnerPredicate),
      loadIssues([...neededIssueIdSet]),
    ]);
    for (const row of issueRows) conversationByIssue.set(row.id, row);

    const resetPairs = [...neededIssueIdSet].flatMap((id) => {
      const commentId = options?.conversationResetCommentIds?.get(id);
      return conversationByIssue.get(id)?.conversationAgentId && commentId ? [{ issueId: id, commentId }] : [];
    });
    const boundaryPairs = [...candidatesByIssue.keys()].flatMap((id) => {
      const conv = conversationByIssue.get(id);
      return !ownershipByIssue.has(id) && conv?.conversationAgentId && conv.conversationBoundaryCommentId
        ? [{ issueId: id, commentId: conv.conversationBoundaryCommentId }] : [];
    });

    const [resetComments, boundaryComments] = await Promise.all([
      resetPairs.length
        ? blockerResetCommentsStatement(db).execute({
            companyId,
            issueIds: [...new Set(resetPairs.map((p) => p.issueId))],
            commentIds: [...new Set(resetPairs.map((p) => p.commentId))],
          })
        : [],
      boundaryPairs.length
        ? blockerBoundaryCommentsStatement(db).execute({
            companyId,
            issueIds: [...new Set(boundaryPairs.map((p) => p.issueId))],
            commentIds: [...new Set(boundaryPairs.map((p) => p.commentId))],
          })
        : [],
    ]);

    const sqlVerifiedIds = new Set(verifiedRows.map((row) => row.id));
    restoreHoldByIssue = new Map();
    for (const [id, entries] of candidatesByIssue) {
      for (const entry of entries) {
        if (!entry.meta.isRestoreHold) continue;
        if (!entry.meta.needsSqlVerification || sqlVerifiedIds.has(entry.action.id)) {
          restoreHoldByIssue.set(id, entry.action);
          break;
        }
      }
    }

    const resetCommentByKey = new Map(resetComments.map((c) => [`${c.issueId}:${c.id}`, c]));
    const boundaryByKey = new Map(boundaryComments.map((c) => [`${c.issueId}:${c.id}`, c.createdAt]));
    const resetIssueIds = new Set(resetPairs.flatMap((p) => {
      if (restoreHoldByIssue.has(p.issueId)) return [];
      const cmd = resetCommentByKey.get(`${p.issueId}:${p.commentId}`);
      return cmd?.authorUserId && !cmd.deletedAt && cmd.body.trim() === "/new" ? [p.issueId] : [];
    }));

    actionByIssue = new Map();
    const boundedChecks: Array<{ issueId: string; boundaryCreatedAt: Date; actions: BlockerAction[] }> = [];
    const preBoundaryRunIds = new Set<string>();
    for (const id of uniqueIds) {
      if (resetIssueIds.has(id)) continue;
      const ownership = ownershipByIssue.get(id);
      if (ownership) { result.set(id, ownership); continue; }
      const hold = restoreHoldByIssue.get(id);
      if (hold) { actionByIssue.set(id, hold); continue; }
      const entries = candidatesByIssue.get(id);
      if (!entries) continue;
      const verifiedActions = entries
        .filter((e) => (!e.meta.needsSqlVerification || sqlVerifiedIds.has(e.action.id)) && !isOwnNativeResume(e.action, options?.resumingNativeRunId))
        .map((e) => e.action);
      if (!verifiedActions.length) continue;
      const conv = conversationByIssue.get(id);
      const boundaryCreatedAt = conv?.conversationAgentId && conv.conversationBoundaryCommentId ? boundaryByKey.get(`${id}:${conv.conversationBoundaryCommentId}`) : undefined;
      if (!boundaryCreatedAt || verifiedActions[0]!.createdAt > boundaryCreatedAt) {
        actionByIssue.set(id, verifiedActions[0]!);
      } else {
        const prefix: BlockerAction[] = [];
        for (const action of verifiedActions) {
          prefix.push(action);
          if (action.createdAt > boundaryCreatedAt) break;
          const runId = action.evidence.runId ?? action.evidence.sourceRunId;
          if (isGuid(runId)) preBoundaryRunIds.add(runId);
        }
        boundedChecks.push({ issueId: id, boundaryCreatedAt, actions: prefix });
      }
    }

    if (boundedChecks.length) {
      const nativeRunRows = preBoundaryRunIds.size
        ? await blockerNativeRunsStatement(db).execute({
            companyId,
            runIds: [...preBoundaryRunIds],
          })
        : [];
      const nativeRunIds = new Set(nativeRunRows.map((row) => row.id));
      for (const check of boundedChecks) {
        for (const action of check.actions) {
          const runId = action.evidence.runId ?? action.evidence.sourceRunId;
          if (action.createdAt > check.boundaryCreatedAt || (isGuid(runId) && nativeRunIds.has(runId))) {
            actionByIssue.set(check.issueId, action);
            break;
          }
        }
      }
    }

    const fallbackActionIds = [...actionByIssue.keys()];
    if (!fallbackActionIds.length) return result;
    const actionRunIdSet = new Set<string>();
    for (const action of actionByIssue.values()) {
      const candidateRunId = action.evidence.runId ?? action.evidence.sourceRunId;
      if (isGuid(candidateRunId)) actionRunIdSet.add(candidateRunId);
    }
    const [runRows, fetchedWakeups, fetchedChatBindings] = await Promise.all([
      loadRuns([...actionRunIdSet]),
      loadWakeups(fallbackActionIds),
      loadChatBindings(fallbackActionIds),
    ]);
    runById = new Map(runRows.map((row) => [row.id, row]));
    wakeupRows = fetchedWakeups;
    chatBindingRows = fetchedChatBindings;
  }

  const actionIssueIds = [...actionByIssue.keys()];
  if (!actionIssueIds.length) return result;
  const knownActionsById = new Map<string, BlockerAction>();
  for (const action of actionByIssue.values()) knownActionsById.set(action.id, action);
  const savedIdsByIssue = new Map<string, Set<string>>();
  const wakeupsByIssue = new Map<string, typeof wakeupRows>();
  const allSavedCommentIdSet = new Set<string>();
  for (const entry of wakeupRows) {
    if (!actionByIssue.has(entry.issueId)) continue;
    const list = wakeupsByIssue.get(entry.issueId) ?? [];
    list.push(entry);
    wakeupsByIssue.set(entry.issueId, list);
    let set = savedIdsByIssue.get(entry.issueId);
    if (Array.isArray(entry.wakeCommentIds)) {
      for (const id of entry.wakeCommentIds) {
        if (!isGuid(id)) continue;
        if (!set) { set = new Set<string>(); savedIdsByIssue.set(entry.issueId, set); }
        set.add(id);
        allSavedCommentIdSet.add(id);
      }
    }
    if (isGuid(entry.commentId)) {
      if (!set) { set = new Set<string>(); savedIdsByIssue.set(entry.issueId, set); }
      set.add(entry.commentId);
      allSavedCommentIdSet.add(entry.commentId);
    }
    if (isGuid(entry.wakeCommentId)) {
      if (!set) { set = new Set<string>(); savedIdsByIssue.set(entry.issueId, set); }
      set.add(entry.wakeCommentId);
      allSavedCommentIdSet.add(entry.wakeCommentId);
    }
  }

  const runsNeedingRepairMap = new Map<string, BlockerRun>();
  const exportLeaseIdSet = new Set<string>();
  const retryableRunCandidatesMap = new Map<string, BlockerRun>();
  const heldRefusalCandidates = new Map<string, { sourceRunId: string; reason: string }>();

  const issueContexts = actionIssueIds.map((issueId) => {
    const action = actionByIssue.get(issueId)!;
    const restoreHold = restoreHoldByIssue.get(issueId);
    const conversation = conversationByIssue.get(issueId);
    const rawRunId = action.evidence.runId ?? action.evidence.sourceRunId;
    const runId = isGuid(rawRunId) ? rawRunId : null;
    const run = runId ? runById.get(runId) : undefined;
    const withoutWorkspace = Boolean(run?.driverKind === "grok_bot_mcp" && nativeRunHasNoWorkspaceAccess(run));
    const exportSource = NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSE_SET.has(action.cause)
      ? readNativeWorkspaceSyncReference(run?.runnerProfileJson?.nativeWorkspaceSync) : null;
    const workspaceRecoveryState = workspaceRecoveryDisplay(action.evidence, runId);
    if (restoreHold && !withoutWorkspace && run) runsNeedingRepairMap.set(run.id, run);
    if (exportSource && isGuid(exportSource.leaseId)) exportLeaseIdSet.add(exportSource.leaseId);
    const ownerCanRetry = Boolean(run && conversation?.assigneeAgentId === run.agentId && !["done", "cancelled"].includes(conversation.status));
    if (ownerCanRetry && run && (!restoreHold || (workspaceRecoveryState != null && (run.status === "failed" || run.status === "timed_out")))) {
      retryableRunCandidatesMap.set(run.id, run);
      if (run.errorCode !== "native_session_cleanup_quarantined") {
        let latest: (typeof wakeupRows)[number] | undefined;
        for (const wake of wakeupsByIssue.get(issueId) ?? []) {
          if (wake.reason !== "task_retry" || wake.runId !== null || wake.executionWaitReason === null) continue;
          if (!latest || wake.requestedAt > latest.requestedAt || (wake.requestedAt.getTime() === latest.requestedAt.getTime() && wake.id > latest.id)) latest = wake;
        }
        if (latest?.executionWaitReason && latest.taskRetrySourceRunId) {
          heldRefusalCandidates.set(issueId, { sourceRunId: latest.taskRetrySourceRunId, reason: latest.executionWaitReason });
        }
      }
    }
    return { issueId, action, restoreHold, conversation, runId, run, withoutWorkspace, exportSource, workspaceRecoveryState };
  });

  const exportLeaseIds = [...exportLeaseIdSet];
  const savedIssueIds = [...savedIdsByIssue.keys()];
  const allSavedCommentIds = [...allSavedCommentIdSet];

  const [verifiedRepairRunIds, exportLeaseRows, savedCommentRows, retryableRunIds, heldRefusalByIssue] = await Promise.all([
    verifiedWorkspaceRepairRunIds(db, companyId, [...runsNeedingRepairMap.values()], knownActionsById),
    exportLeaseIds.length
      ? blockerExportLeasesStatement(db).execute({ companyId, leaseIds: exportLeaseIds })
      : [],
    allSavedCommentIds.length
      ? blockerSavedCommentsStatement(db).execute({
          companyId,
          issueIds: savedIssueIds,
          commentIds: allSavedCommentIds,
          issueIdTexts: savedIssueIds,
        })
      : [],
    canRetryStoppedRunIds(db, companyId, [...retryableRunCandidatesMap.values()]),
    heldRefusalCandidates.size ? resolveHeldTaskRetryRefusals(db, companyId, heldRefusalCandidates) : Promise.resolve(new Map<string, string>()),
  ]);

  const exportLeasesById = new Map(exportLeaseRows.map((lease) => [lease.id, lease]));
  const savedCountByIssue = new Map<string, number>();
  for (const row of savedCommentRows) {
    if (savedIdsByIssue.get(row.issueId)?.has(row.id)) savedCountByIssue.set(row.issueId, (savedCountByIssue.get(row.issueId) ?? 0) + 1);
  }

  const chatBindingByIssue = new Map<string, BlockerChatBinding>();
  for (const row of chatBindingRows) {
    if (!chatBindingByIssue.has(row.issueId)) {
      chatBindingByIssue.set(row.issueId, { state: row.state, endpointStatus: row.endpointStatus, connectionStatus: row.connectionStatus, connectionEnabled: row.connectionEnabled });
    }
  }

  for (const ctx of issueContexts) {
    const workspaceRepairRequired = Boolean(ctx.restoreHold && !ctx.withoutWorkspace && (!ctx.run || !verifiedRepairRunIds.has(ctx.run.id)));
    const leaseCandidate = ctx.exportSource && ctx.run ? exportLeasesById.get(ctx.exportSource.leaseId) : undefined;
    const exportLease = leaseCandidate && ctx.run && ctx.exportSource && leaseCandidate.heartbeatRunId === ctx.run.id
      && leaseCandidate.providerLeaseId === ctx.exportSource.providerLeaseId ? leaseCandidate : undefined;
    const canReconstructWorkspace = Boolean(exportLease && hasRemoteTerminationReceipt(exportLease)
      && (exportLease.metadata?.remoteExecutionTermination as { state?: string } | undefined)?.state === "destroyed"
      && !ctx.action.evidence.executionReconciliation && ctx.conversation && ["blocked", "in_progress"].includes(ctx.conversation.status)
      && !ctx.conversation.executionRunId && !ctx.conversation.checkoutRunId && ctx.conversation.assigneeAgentId === ctx.run?.agentId);
    const reconstructionPending = Boolean(
      (ctx.action.evidence.executionReconciliation as { workspaceReconstruction?: unknown } | undefined)?.workspaceReconstruction
      && ctx.action.evidence.continuationDelivery === "pending");
    const eligibleContinuation = Boolean(!ctx.restoreHold && ctx.run && ctx.conversation?.assigneeAgentId === ctx.run.agentId
      && !["done", "cancelled"].includes(ctx.conversation.status) && canContinueCancelledRun(ctx.run));
    const recoveredFailure = Boolean(ctx.restoreHold && savedWorkOffersRetry(ctx.workspaceRecoveryState, ctx.run?.status, workspaceRepairRequired, ctx.action.evidence));
    const canRetryCandidate = Boolean((!ctx.restoreHold || recoveredFailure) && ctx.run && ctx.conversation?.assigneeAgentId === ctx.run.agentId
      && !["done", "cancelled"].includes(ctx.conversation.status));
    const canRetry = canRetryCandidate && Boolean(ctx.run && retryableRunIds.has(ctx.run.id));
    const heldRefusal = canRetry ? heldRefusalByIssue.get(ctx.issueId) : undefined;
    result.set(ctx.issueId, projectExecutionBlocker({
      action: ctx.action, restoreHold: ctx.restoreHold, conversation: ctx.conversation, run: ctx.run, runId: ctx.runId,
      withoutWorkspace: ctx.withoutWorkspace, workspaceRepairRequired,
      workspaceRecoveryState: ctx.workspaceRecoveryState, canReconstructWorkspace,
      reconstructionPending, savedMessageCount: savedCountByIssue.get(ctx.issueId) ?? 0,
      eligibleContinuation, recoveredFailure,
      canRetry, chatBinding: eligibleContinuation || canRetry ? chatBindingByIssue.get(ctx.issueId) : undefined, heldRefusal,
    }));
  }
  return result;
}

export async function getExecutionBlocker(db: Db, companyId: string, issueId: string, options?: {
  conversationResetCommentId?: string | null;
  /** The current issue row held under this transaction's issue lock. */
  lockedIssue?: BlockerIssue;
  /** The native run being dispatched; its own scheduled resume does not block it. */
  resumingNativeRunId?: string | null;
  recoveryHoldOnly?: boolean;
}): Promise<ExecutionBlocker | null> {
  const lockedIssues = options?.lockedIssue && options.lockedIssue.id === issueId && options.lockedIssue.companyId === companyId
    ? new Map([[issueId, options.lockedIssue]]) : undefined;
  const conversationResetCommentIds = options?.conversationResetCommentId
    ? new Map([[issueId, options.conversationResetCommentId]]) : undefined;
  const blockers = await listExecutionBlockersForIssues(db, companyId, [issueId], {
    lockedIssues, conversationResetCommentIds, resumingNativeRunId: options?.resumingNativeRunId, recoveryHoldOnly: options?.recoveryHoldOnly,
  });
  return blockers.get(issueId) ?? null;
}
