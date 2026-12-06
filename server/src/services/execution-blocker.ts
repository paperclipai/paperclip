import { isPreDispatchReviewWait, neverStartedDispatchCancellationPredicate } from "./pre-dispatch-review-wait.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { preDispatchExecutionWaitRecoveryActionPredicate } from "./pre-dispatch-execution-wait.js";
import { effectiveReconciliationHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import { legacyShutdownBeforeDispatchCondition } from "./legacy-shutdown-before-dispatch.js";
import { and, desc, eq, gt, inArray, isNotNull, isNull, not, or, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { CONVERSATION_ADAPTER_TYPES, CONVERSATION_CONTINUATION_POLICY, conversationRecoveryActionPredicate, getConversationOwnershipBlocker } from "./conversation-continuation.js";
import { z } from "zod";
import { agentWakeupRequests, chatConversations, chatEndpoints, environmentLeases, executionWorkspaces, executionWorkspaceSnapshots, heartbeatRunEvents, heartbeatRuns, issueComments, issues, issueRecoveryActions, nativeRunFinalizations, nativeRunResults, toolConnections, workspaceOperations, type Db } from "@paperclipai/db";
import { canContinueCancelledRun, readRunCancellation } from "./run-cancellation.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { heldRetryOffersRetry, taskAttemptCondition } from "./task-retry-eligibility.js";
import { queuedCommentIdsFromWakePayload } from "./issue-queued-comment-queue.js";
import { readRemoteWorkspaceAuthority, readRunFailureCause, remoteWorkspaceRunReferenceSchema, withoutSqlStatementText, type ExecutionBlocker } from "@paperclipai/shared";
import { hasRequiredWorkspaceRecovery, LEGACY_WORKSPACE_RECOVERY_SCHEMA, nativeRunHasNoWorkspaceAccess } from "./workspace-restore-recovery-state.js";
import { NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES, unreconciledNativeExportPredicate } from "./native-runtime/native-workspace-reconstruction.js";
import { hasRecoveredCleanupStopReceipt, hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { readNativeWorkspaceSyncReference } from "./native-runtime/native-workspace-sync.js";
import { hasVerifiedWorkspaceRepair, readWorkspaceRecovery, recoveredWorkMessage, savedWorkOffersRetry, workspaceRecoveryDisplay } from "./workspace-recovery-receipt.js";
import { REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA } from "./remote-workspace-epoch-abandonment.js";
import { readUnchangedBaseline } from "./remote-workspace-unchanged-baseline.js";
import { readProcessStartedAt } from "./hot-restart.js";
import { nativeManualAdmissionHeldRunIds } from "./native-runtime/native-runner-ownership.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { NATIVE_CLEANUP_SETTLING_MESSAGE, NATIVE_SESSION_CLEANUP_QUARANTINED } from "./native-runtime/completed-turn-cleanup.js";
import { EXECUTION_FINALIZATION_DEADLINE_EXCEEDED, EXECUTION_FINALIZATION_DEADLINE_MESSAGE } from "./execution-control-deadline.js";
import { NATIVE_HUMAN_SELF_HANDOFF_KEY } from "./native-runtime/native-human-self-handoff.js";

const blockerContextKeys = ["issueId", "taskId", "source", "connectionIntentResolution",
  "interactionKind", "interactionStatus", "mutation", "interactionId"] as const;
const blockerProfileKeys = ["adapterDispatch", "nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace", "legacyWorkspaceRecoveryMigration", "finalizedWorkspaceRecoveryMigration"] as const;
const blockerContextColumn = sql<Record<string, unknown> | null>`case
  when ${heartbeatRuns.contextSnapshot} is null then null else (
    select coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
      then ${heartbeatRuns.contextSnapshot} else '{}'::jsonb end) as field(key, value)
    where field.key in (${sql.join(blockerContextKeys.map(key => sql`${key}`), sql`, `)})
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
    where field.key in (${sql.join(blockerProfileKeys.map(key => sql`${key}`), sql`, `)})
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

/**
 * Batched cleanup-pending check for a set of predecessor runs in one company.
 * Preserves the exact admission predicate used by `hasPendingRunCleanup` without
 * issuing 3 queries per predecessor run.
 */
export async function pendingRunCleanupRunIds(
  db: Db,
  companyId: string,
  runIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(runIds)];
  const pending = new Set<string>();
  if (uniqueIds.length === 0) return pending;

  // Read manual-admission holds (delegating to the canonical helper) and
  // recovery-cleanup stop leases in one parallel wave instead of per run.
  const [heldRunIds, recoveryLeases] = await Promise.all([
    nativeManualAdmissionHeldRunIds(db, companyId, uniqueIds),
    db.select()
      .from(environmentLeases)
      .where(and(
        eq(environmentLeases.companyId, companyId),
        inArray(environmentLeases.heartbeatRunId, uniqueIds),
        sql`${environmentLeases.metadata}->'workspaceRecoveryCleanup' is not null`,
      )),
  ]);
  for (const runId of heldRunIds) pending.add(runId);

  const remaining = uniqueIds.filter((id) => !pending.has(id));
  if (remaining.length === 0) return pending;

  // Recovery saved the files and re-stopped this sandbox before queueing its
  // destroy. That destroy is resource cleanup, not a live owner of the run.
  const recoveredStopped = recoveryLeases
    .filter(hasRecoveredCleanupStopReceipt)
    .map((lease) => lease.id);

  // A missing predecessor row owns nothing: deleting a run nulls its leases'
  // run reference and removes its finalization coordinator. Failing closed on
  // absence stranded the successor with no next action (invariants 3 and 7).
  const rows = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.id, remaining),
      sql`(
        ${heartbeatRuns.runnerProfileJson}->>'nativeWorkspaceFinalizationOwner' IS NOT NULL
        OR EXISTS (SELECT 1 FROM ${environmentLeases}
          WHERE ${environmentLeases.companyId} = ${companyId} AND ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
            ${recoveredStopped.length ? sql`AND ${environmentLeases.id}::text NOT IN (${sql.join(recoveredStopped.map((id) => sql`${id}`), sql`, `)})` : sql``}
            AND (( ${environmentLeases.releasedAt} IS NULL AND NOT COALESCE(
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
                  AND ${environmentLeases.cleanupStatus} = 'success'), false))))
        OR EXISTS (SELECT 1 FROM ${nativeRunFinalizations}
          WHERE ${nativeRunFinalizations.companyId} = ${companyId} AND ${nativeRunFinalizations.runId} = ${heartbeatRuns.id}
            AND (${nativeRunFinalizations.leaseOwner} IS NOT NULL
              OR ${nativeRunFinalizations.phase} NOT IN ('committed', 'applied', 'terminal_failure')))
      )`,
    ));
  for (const row of rows) pending.add(row.id);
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
const localConversationAdaptersSql = sql.join(
  CONVERSATION_ADAPTER_TYPES
    .filter((adapterType) => adapterType !== "hermes_gateway")
    .map((adapterType) => sql.raw(`'${adapterType.replaceAll("'", "''")}'`)),
  sql`, `,
);
const conversationContinuationPolicySql = sql.raw(`'${CONVERSATION_CONTINUATION_POLICY.replaceAll("'", "''")}'`);
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Resolved recovery bookkeeping can still carry an effective no-replay hold. */
export function executionBlockerPredicate() {
  return and(
    not(conversationRecoveryActionPredicate()!),
    not(preDispatchExecutionWaitRecoveryActionPredicate()),
    // Holds saved before shutdown certified pre-dispatch interruptions carry
    // the same row proof; they have no unknown outcome to reconcile.
    sql`not (${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation' and exists (
      select 1 from ${heartbeatRuns}
      where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
        and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
        and ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
        and ${legacyShutdownBeforeDispatchCondition()}
        and coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
        and ${issueRecoveryActions.evidence}->'workspaceRestoreRecovery' is null
    ))`,
    sql`not (${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation' and exists (
      select 1 from ${heartbeatRuns}
      where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
        and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
        and ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
        and (${heartbeatRuns.issueId} is null or ${heartbeatRuns.issueId} = ${issueRecoveryActions.sourceIssueId})
        and ${neverStartedDispatchCancellationPredicate()}
        and ${heartbeatRuns.errorCode} <> 'issue_continuation_waiting_on_review'
        and coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
        and coalesce(${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema', '') <> ${legacyWorkspaceRecoverySchemaSql}
    ))`,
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
  sql.join(prefixes.map(prefix => sql`starts_with(${eventType}, ${prefix})`), sql` or `);
const anyType = (eventType: SQL, types: readonly string[]) =>
  sql`${eventType} in (${sql.join(types.map(type => sql`${type}`), sql`, `)})`;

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
          or work.event_type in ('adapter.invoke', ${PROCESS_START_REQUESTED}, ${PROCESS_IDENTITY_RECORDED})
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

function indexedCompletedWorkspaceRecoveryCondition(
  sourceRunId: SQL,
  sourceRunUuid: SQL,
  operationIds: SQL,
  options?: { copybackOnly?: boolean },
) {
  const phasePredicate = options?.copybackOnly
    ? sql`op.phase = 'workspace_recovery'`
    : sql`op.phase in ('workspace_recovery', 'workspace_recovery_snapshot')`;
  return and(
    sql`${issueRecoveryActions.evidence}#>>'{systemRecovery,schema}' = 'paperclip.system-recovery.v1'`,
    sql`${issueRecoveryActions.evidence}#>>'{systemRecovery,policyVersion}' = '1'`,
    sql`${issueRecoveryActions.evidence}#>>'{systemRecovery,sourceRunId}' = ${sourceRunId}`,
    sql`${issueRecoveryActions.evidence}#>>'{systemRecovery,state}' = 'complete'`,
    sql`${issueRecoveryActions.evidence}#>>'{workspaceRecovery,schema}' = 'paperclip.workspace-recovery.v1'`,
    sql`${issueRecoveryActions.evidence}#>>'{workspaceRecovery,runId}' = ${sourceRunId}`,
    sql`${issueRecoveryActions.evidence}#>>'{workspaceRecovery,status}' = 'recovered'`,
    sql`jsonb_array_length(${operationIds}) > 0`,
    sql`not exists (select 1 from jsonb_array_elements_text(${operationIds}) saved(id) where not exists (
      select 1 from ${workspaceOperations} op where op.company_id = ${issueRecoveryActions.companyId}
        and op.issue_id = ${issueRecoveryActions.sourceIssueId} and op.heartbeat_run_id = ${sourceRunUuid}
        and op.id = ${canonicalExecutionUuid(sql`saved.id`)} and op.status = 'succeeded'
        and op.metadata->>'recoveryActionId' = ${issueRecoveryActions.id}::text
        and ${phasePredicate}))`,
    sql`exists (select 1 from ${workspaceOperations} op where op.company_id = ${issueRecoveryActions.companyId}
      and op.issue_id = ${issueRecoveryActions.sourceIssueId} and op.heartbeat_run_id = ${sourceRunUuid}
      and op.phase = 'workspace_finalize' and op.status = 'succeeded'
      and op.metadata->>'owningService' = 'workspace_recovery'
      and op.metadata->'preservationOperationIds' = ${operationIds})`,
  );
}

/**
 * A file-preservation hold binds a newer task owner only until automatic
 * recovery saved the stopped run's files. That owner's turn is a fresh
 * assignment, not a replay: the stopped run's unknown outcomes stay with its
 * own agent, which keeps the hold. A Stop fenced before any provider turn, or a
 * shutdown that interrupted preparation before any provider work, has no
 * unknown outcome, so its hold releases for the same agent too. The proof is
 * the durable completed-recovery receipt bound to this action, so later reuse
 * of the workspace by the current owner (new epoch, writer or snapshot) cannot
 * re-arm the hold. A person who received the task through the stopped run's
 * own recorded hand-off is released the same way.
 */
export function restoreHoldReleasedForCurrentOwnerPredicate() {
  const sourceRunId = sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`;
  const sourceRunUuid = canonicalExecutionUuid(sourceRunId);
  const operationIds = sql`case when jsonb_typeof(${issueRecoveryActions.evidence}#>'{systemRecovery,preservationOperationIds}') = 'array'
    then ${issueRecoveryActions.evidence}#>'{systemRecovery,preservationOperationIds}' else '[]'::jsonb end`;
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
    indexedCompletedWorkspaceRecoveryCondition(sourceRunId, sourceRunUuid, operationIds, { copybackOnly: true }),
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
function ownNativeResumePredicate(runId: string) {
  return sql`coalesce((${issueRecoveryActions.status} = 'active'
    and ${issueRecoveryActions.wakePolicy}->>'kind' = 'resume_native_run'
    and ${issueRecoveryActions.wakePolicy}->>'runId' = ${runId}
    and ${issueRecoveryActions.evidence}->>'runId' = ${runId}), false)`;
}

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

function processMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isGuid(value: unknown): value is string {
  return z.string().guid().safeParse(value).success;
}

function compareDescByCreatedAtId(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0);
}

const LOCAL_CONVERSATION_ADAPTER_SET: ReadonlySet<string> = new Set(
  CONVERSATION_ADAPTER_TYPES.filter((adapterType) => adapterType !== "hermes_gateway"),
);

/**
 * Batched conversation-ownership check preserving exact `getConversationOwnershipBlocker`
 * semantics across multiple issues using index-backed `UNION ALL` plus targeted indexed
 * `heartbeat_run_events` and `environment_leases` lookups (no Hashed SubPlan Seq Scans).
 */
async function listExecutionOwnershipBlockers(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
): Promise<Map<string, ExecutionBlocker>> {
  const uniqueIds = [...new Set(issueIds)];
  const result = new Map<string, ExecutionBlocker>();
  if (!uniqueIds.length) return result;
  const uuidIssueIds = uniqueIds.filter((id) => CANONICAL_UUID_RE.test(id));
  const commonWhere = and(
    eq(heartbeatRuns.companyId, companyId),
    sql`${heartbeatRuns.runtimeMode} = 'legacy'`,
    sql`${heartbeatRuns.status} in ('failed', 'timed_out', 'interrupted', 'cancelled')`,
    or(
      sql`${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType' in (${localConversationAdaptersSql})`,
      sql`${heartbeatRuns.resultJson}->>'conversationContinuation' = ${conversationContinuationPolicySql}`,
      sql`${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType' is null`,
    ),
  );
  const ownershipResultJson = sql<Record<string, unknown> | null>`case when ${heartbeatRuns.resultJson} is null then null else jsonb_build_object(
    'conversationContinuation', ${heartbeatRuns.resultJson}->'conversationContinuation',
    'workspaceRestoreFailure', ${heartbeatRuns.resultJson}->'workspaceRestoreFailure',
    'workspaceRestoreRecovery', ${heartbeatRuns.resultJson}->'workspaceRestoreRecovery') end`;
  const baseFields = {
    id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, createdAt: heartbeatRuns.createdAt,
    processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt, resultJson: ownershipResultJson.as("ownership_result_json"),
    claimedAdapterType: sql<string | null>`${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType'`.as("claimed_adapter_type"),
  };
  const ctxBranch = db
    .select({ issueId: sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`.as("ownership_issue_id"), ...baseFields })
    .from(heartbeatRuns)
    .where(and(commonWhere, isNull(heartbeatRuns.nativeIssueId), inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`, uniqueIds)));
  const rawCandidates = uuidIssueIds.length
    ? await unionAll(
        db.select({ issueId: sql<string>`${heartbeatRuns.nativeIssueId}::text`.as("ownership_issue_id"), ...baseFields })
          .from(heartbeatRuns).where(and(commonWhere, inArray(heartbeatRuns.nativeIssueId, uuidIssueIds))),
        ctxBranch,
      )
    : await ctxBranch;
  if (!rawCandidates.length) return result;

  const isDirectConversationRun = (row: (typeof rawCandidates)[number]) =>
    (row.claimedAdapterType !== null && LOCAL_CONVERSATION_ADAPTER_SET.has(row.claimedAdapterType))
    || row.resultJson?.conversationContinuation === CONVERSATION_CONTINUATION_POLICY;
  const ambiguousRunIds = [...new Set(rawCandidates.flatMap((row) => (isDirectConversationRun(row) ? [] : [row.id])))];
  const invokeRunIds = ambiguousRunIds.length
    ? new Set((await db.selectDistinct({ runId: heartbeatRunEvents.runId }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.companyId, companyId),
        inArray(heartbeatRunEvents.runId, ambiguousRunIds),
        sql`${heartbeatRunEvents.eventType} = 'adapter.invoke'`,
        sql`${heartbeatRunEvents.payload}->>'adapterType' in (${localConversationAdaptersSql})`,
      ))).map((row) => row.runId))
    : new Set<string>();
  const candidates = rawCandidates.filter((row) => isDirectConversationRun(row) || invokeRunIds.has(row.id));
  if (!candidates.length) return result;

  const candidateRunIds = [...new Set(candidates.map((row) => row.id))];
  const leaseRows = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId), inArray(environmentLeases.heartbeatRunId, candidateRunIds),
  ));
  const leasesByRun = new Map<string, typeof leaseRows>();
  const activeLeaseRunIds = new Set<string>();
  for (const lease of leaseRows) {
    if (!lease.heartbeatRunId) continue;
    const list = leasesByRun.get(lease.heartbeatRunId) ?? [];
    list.push(lease);
    leasesByRun.set(lease.heartbeatRunId, list);
    if (lease.releasedAt === null || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed") {
      activeLeaseRunIds.add(lease.heartbeatRunId);
    }
  }

  const byIssue = new Map<string, typeof candidates>();
  for (const candidate of candidates) {
    const list = byIssue.get(candidate.issueId) ?? [];
    list.push(candidate);
    byIssue.set(candidate.issueId, list);
  }
  for (const [issueId, list] of byIssue) {
    list.sort(compareDescByCreatedAtId);
    for (const run of list) {
      if (hasRequiredWorkspaceRecovery(run.resultJson)) {
        const leases = leasesByRun.get(run.id) ?? [];
        const retainedIds = (run.resultJson!.workspaceRestoreRecovery as { leaseIds?: unknown }).leaseIds;
        const remoteLeases = leases.filter((lease) => lease.provider !== "local");
        const remoteStopped = Array.isArray(retainedIds) && retainedIds.length > 0
          && retainedIds.every((id) => typeof id === "string" && remoteLeases.some((lease) => lease.id === id && hasRemoteTerminationReceipt(lease)))
          && remoteLeases.every(hasRemoteTerminationReceipt);
        if (!remoteStopped) {
          result.set(issueId, {
            recoveryActionId: null, runId: run.id, agentId: run.agentId, cause: "execution_owner_active",
            nextAction: "The retained workspace environment has not confirmed that it stopped. Wait for cleanup before continuing this task.",
          });
          break;
        }
        if (leases.every((lease) => lease.provider !== "local")) continue;
      }
      let pidAlive = run.processPid !== null && processMayBeAlive(run.processPid);
      if (pidAlive && run.processStartedAt) {
        const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
        if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) pidAlive = false;
      }
      const groupAlive = run.processGroupId !== null && processMayBeAlive(-run.processGroupId);
      if (pidAlive || groupAlive || activeLeaseRunIds.has(run.id)) {
        result.set(issueId, {
          recoveryActionId: null, runId: run.id, agentId: run.agentId, cause: "execution_owner_active",
          nextAction: pidAlive || groupAlive
            ? "The previous provider process is still running. Stop it before continuing this task."
            : "The previous execution has not released its environment lease. Wait for cleanup before continuing this task.",
        });
        break;
      }
    }
  }
  return result;
}

/**
 * Batched `hasVerifiedWorkspaceRepair` across multiple runs in 1–2 parallel DB waves,
 * preserving exact `verifiedWorkspaceRepairReceipt`, `isAbandonedPreparedRemoteWorkspace`,
 * and `isReleasedUnchangedRemoteWorkspace` semantics.
 */
async function verifiedWorkspaceRepairRunIds(
  db: Db,
  companyId: string,
  runs: readonly BlockerRun[],
  knownActionsById: ReadonlyMap<string, BlockerAction>,
): Promise<Set<string>> {
  const verified = new Set<string>();
  if (!runs.length) return verified;

  const parsedRuns = runs.map((run) => {
    const issueId = run.nativeIssueId ?? run.issueId ?? run.contextSnapshot?.issueId;
    const reference = readNativeWorkspaceSyncReference(run.runnerProfileJson?.nativeWorkspaceSync);
    const parsedRemote = remoteWorkspaceRunReferenceSchema.safeParse(run.runnerProfileJson?.remoteWorkspace);
    const remote = parsedRemote.success && parsedRemote.data.state === "saved" ? parsedRemote.data : null;
    const invalidOrConflict = (run.runnerProfileJson?.remoteWorkspace != null && !parsedRemote.success) || Boolean(reference && parsedRemote.success);
    const runMarker = run.runnerProfileJson?.[reference?.state === "finalized" ? "finalizedWorkspaceRecoveryMigration" : "legacyWorkspaceRecoveryMigration"] as { workspaceId?: unknown } | undefined;
    const needsMigrationCheck = !invalidOrConflict && typeof issueId === "string" && (
      reference?.state === "prepared"
      || (reference?.state === "finalized" && run.runnerProfileJson?.finalizedWorkspaceRecoveryMigration != null)
      || (!reference && !parsedRemote.success && run.runnerProfileJson?.legacyWorkspaceRecoveryMigration != null));
    const migrationWorkspaceId = reference?.workspaceId ?? (typeof runMarker?.workspaceId === "string" ? runMarker.workspaceId : null);
    const needsNativeCopyback = !invalidOrConflict && typeof issueId === "string" && !remote && reference?.state === "finalized" && Boolean(reference.finalHostSha256);
    const needsRemoteSaved = !invalidOrConflict && typeof issueId === "string" && remote !== null;
    const needsAbandonedCheck = run.runnerProfileJson?.nativeWorkspaceSync == null && parsedRemote.success && parsedRemote.data.state === "prepared";
    const needsReleasedUnchangedCheck = run.runnerProfileJson?.nativeWorkspaceSync == null && parsedRemote.success && parsedRemote.data.state === "saved" && Boolean(parsedRemote.data.snapshotId);
    return { run, issueId, reference, parsedRemote, remote, runMarker, needsMigrationCheck, migrationWorkspaceId, needsNativeCopyback, needsRemoteSaved, needsAbandonedCheck, needsReleasedUnchangedCheck };
  });

  const workspaceIds = [...new Set(parsedRuns.flatMap((e) => [
    ...(e.needsMigrationCheck && isGuid(e.migrationWorkspaceId) ? [e.migrationWorkspaceId] : []),
    ...((e.needsRemoteSaved || e.needsAbandonedCheck || e.needsReleasedUnchangedCheck) && e.parsedRemote.success && isGuid(e.parsedRemote.data.workspaceId) ? [e.parsedRemote.data.workspaceId] : []),
  ]))];
  const recoveryOpRunIds = [...new Set(parsedRuns.flatMap((e) => (e.needsNativeCopyback || e.needsRemoteSaved ? [e.run.id] : [])))];
  const snapshotIds = [...new Set(parsedRuns.flatMap((e) => (e.needsRemoteSaved && e.remote?.snapshotId && isGuid(e.remote.snapshotId) ? [e.remote.snapshotId] : [])))];

  const [workspaceRows, recoveryOpRows, snapshotRows] = await Promise.all([
    workspaceIds.length ? db.select({ id: executionWorkspaces.id, metadata: executionWorkspaces.metadata }).from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, workspaceIds))) : [],
    recoveryOpRunIds.length ? db.select({ id: workspaceOperations.id, issueId: workspaceOperations.issueId, heartbeatRunId: workspaceOperations.heartbeatRunId, metadata: workspaceOperations.metadata }).from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.heartbeatRunId, recoveryOpRunIds),
      sql`${workspaceOperations.phase} = 'workspace_recovery'`, sql`${workspaceOperations.status} = 'succeeded'`,
    )) : [],
    snapshotIds.length ? db.select().from(executionWorkspaceSnapshots).where(and(
      eq(executionWorkspaceSnapshots.companyId, companyId), inArray(executionWorkspaceSnapshots.id, snapshotIds),
      sql`${executionWorkspaceSnapshots.status} = 'committed'`,
    )) : [],
  ]);

  const workspacesById = new Map(workspaceRows.map((row) => [row.id, row]));
  const snapshotsById = new Map(snapshotRows.map((row) => [row.id, row]));
  const recoveryOpsByRun = new Map<string, typeof recoveryOpRows>();
  for (const op of recoveryOpRows) {
    if (!op.heartbeatRunId) continue;
    const list = recoveryOpsByRun.get(op.heartbeatRunId) ?? [];
    list.push(op);
    recoveryOpsByRun.set(op.heartbeatRunId, list);
  }

  type ReceiptCandidate = {
    run: BlockerRun; issueId: string; recoveryActionId: string; needsSnapshotProof: boolean;
    remote?: NonNullable<(typeof parsedRuns)[number]["remote"]>; snapshot?: typeof executionWorkspaceSnapshots.$inferSelect;
  };
  const migrationFallbackRuns: BlockerRun[] = [];
  const receiptCandidates: ReceiptCandidate[] = [];

  for (const e of parsedRuns) {
    if (e.needsMigrationCheck && e.migrationWorkspaceId) {
      if (readRemoteWorkspaceAuthority(workspacesById.get(e.migrationWorkspaceId)?.metadata)) {
        migrationFallbackRuns.push(e.run);
        continue;
      }
      if (e.reference?.state === "finalized" && e.runMarker != null) continue;
    }
    if (typeof e.issueId !== "string") continue;
    if (e.needsNativeCopyback && e.reference) {
      const ref = e.reference;
      const op = (recoveryOpsByRun.get(e.run.id) ?? []).find((row) =>
        row.issueId === e.issueId && row.metadata?.leaseId === ref.leaseId && row.metadata?.providerLeaseId === ref.providerLeaseId
        && row.metadata?.descriptorSha256 === ref.descriptorSha256 && row.metadata?.finalHostSha256 === ref.finalHostSha256);
      if (op && typeof op.metadata?.recoveryActionId === "string") {
        receiptCandidates.push({ run: e.run, issueId: e.issueId, recoveryActionId: op.metadata.recoveryActionId, needsSnapshotProof: false });
      }
    } else if (e.needsRemoteSaved && e.remote) {
      const remote = e.remote;
      const proof = (recoveryOpsByRun.get(e.run.id) ?? []).find((row) => row.issueId === e.issueId && row.metadata?.snapshotId === remote.snapshotId)?.metadata;
      if (!proof || typeof proof.recoveryActionId !== "string") continue;
      const authority = readRemoteWorkspaceAuthority(workspacesById.get(remote.workspaceId)?.metadata);
      if (!authority || authority.dirty || authority.writerRunId || authority.epoch !== remote.epoch || authority.snapshotId !== remote.snapshotId
          || proof.storage !== "remote_workspace" || proof.leaseId !== remote.leaseId || proof.providerLeaseId !== remote.providerLeaseId || proof.epoch !== remote.epoch) continue;
      const snapshot = remote.snapshotId ? snapshotsById.get(remote.snapshotId) : undefined;
      if (!snapshot || snapshot.executionWorkspaceId !== remote.workspaceId || snapshot.sha256 !== proof.sha256 || snapshot.generation !== proof.generation) continue;
      receiptCandidates.push({
        run: e.run, issueId: e.issueId, recoveryActionId: proof.recoveryActionId, remote, snapshot,
        needsSnapshotProof: snapshot.epoch !== remote.epoch || snapshot.sourceRunId !== e.run.id,
      });
    }
  }

  const snapshotProofCandidates = receiptCandidates.filter((c) => c.needsSnapshotProof);
  const snapshotProofRunIds = [...new Set(snapshotProofCandidates.map((c) => c.run.id))];
  const snapshotProofWorkspaceIds = [...new Set(snapshotProofCandidates.flatMap((c) => (c.remote ? [c.remote.workspaceId] : [])))];
  const missingActionIds = [...new Set(receiptCandidates.flatMap((c) => (!knownActionsById.has(c.recoveryActionId) && isGuid(c.recoveryActionId) ? [c.recoveryActionId] : [])))];

  const [snapshotOps, deletedSnapshots, extraActions, migrationResults] = await Promise.all([
    snapshotProofRunIds.length ? db.select({
      id: workspaceOperations.id, heartbeatRunId: workspaceOperations.heartbeatRunId, issueId: workspaceOperations.issueId,
      executionWorkspaceId: workspaceOperations.executionWorkspaceId, phase: workspaceOperations.phase,
      status: workspaceOperations.status, metadata: workspaceOperations.metadata,
    }).from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.heartbeatRunId, snapshotProofRunIds),
      sql`${workspaceOperations.phase} in ('remote_workspace_restore', 'remote_workspace_snapshot')`,
    )) : [],
    snapshotProofRunIds.length && snapshotProofWorkspaceIds.length ? db.select({
      executionWorkspaceId: executionWorkspaceSnapshots.executionWorkspaceId, sourceOperationId: executionWorkspaceSnapshots.sourceOperationId,
      sourceRunId: executionWorkspaceSnapshots.sourceRunId, epoch: executionWorkspaceSnapshots.epoch,
      parentSnapshotId: executionWorkspaceSnapshots.parentSnapshotId, generation: executionWorkspaceSnapshots.generation,
      objectKey: executionWorkspaceSnapshots.objectKey, sha256: executionWorkspaceSnapshots.sha256, byteSize: executionWorkspaceSnapshots.byteSize,
      key: executionWorkspaceSnapshots.key, manifestDigest: executionWorkspaceSnapshots.manifestDigest, metadata: executionWorkspaceSnapshots.metadata,
    }).from(executionWorkspaceSnapshots).where(and(
      eq(executionWorkspaceSnapshots.companyId, companyId), inArray(executionWorkspaceSnapshots.executionWorkspaceId, snapshotProofWorkspaceIds),
      inArray(executionWorkspaceSnapshots.sourceRunId, snapshotProofRunIds), sql`${executionWorkspaceSnapshots.status} = 'deleted'`,
    )) : [],
    missingActionIds.length ? db.select({ id: issueRecoveryActions.id, sourceIssueId: issueRecoveryActions.sourceIssueId, evidence: issueRecoveryActions.evidence })
      .from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.id, missingActionIds))) : [],
    migrationFallbackRuns.length ? Promise.all(migrationFallbackRuns.map(async (run) => [run.id, await hasVerifiedWorkspaceRepair(db, run)] as const)) : [],
  ]);

  const migrationFallbackSet = new Set(migrationFallbackRuns.map((run) => run.id));
  for (const [runId, ok] of migrationResults) if (ok) verified.add(runId);

  const snapshotOpsByRun = new Map<string, typeof snapshotOps>();
  for (const op of snapshotOps) {
    if (!op.heartbeatRunId) continue;
    const list = snapshotOpsByRun.get(op.heartbeatRunId) ?? [];
    list.push(op);
    snapshotOpsByRun.set(op.heartbeatRunId, list);
  }
  const deletedSnapshotsByOp = new Map<string, typeof deletedSnapshots>();
  for (const snap of deletedSnapshots) {
    const list = deletedSnapshotsByOp.get(snap.sourceOperationId) ?? [];
    list.push(snap);
    deletedSnapshotsByOp.set(snap.sourceOperationId, list);
  }
  const extraActionsById = new Map(extraActions.map((action) => [action.id, action]));

  for (const candidate of receiptCandidates) {
    if (candidate.needsSnapshotProof && candidate.remote && candidate.snapshot) {
      const { run, issueId, remote, snapshot } = candidate;
      const runOps = snapshotOpsByRun.get(run.id) ?? [];
      let reuseOk = false;
      if (remote.state === "saved" && remote.snapshotId === snapshot.id && snapshot.companyId === companyId
          && snapshot.executionWorkspaceId === remote.workspaceId && ["committed", "superseded"].includes(snapshot.status)
          && snapshot.objectKey?.startsWith(`${companyId}/workspace-snapshots/${remote.workspaceId}/${snapshot.id}/`)
          && snapshot.key && snapshot.sha256 && snapshot.manifestDigest && snapshot.byteSize) {
        const matches: Array<{ metadata: Record<string, unknown> | null; generation: number }> = [];
        for (const op of runOps) {
          const cleanup = op.metadata?.exportCleanup as Record<string, unknown> | undefined;
          if (op.issueId !== issueId || op.executionWorkspaceId !== remote.workspaceId || op.phase !== "remote_workspace_snapshot"
              || op.status !== "succeeded" || op.metadata?.boundary !== "final" || op.metadata?.epoch == null
              || String(op.metadata.epoch) !== String(remote.epoch) || op.metadata?.parentSnapshotId !== snapshot.id
              || op.metadata?.snapshotId !== snapshot.id || op.metadata?.reusedSnapshotId !== snapshot.id || op.metadata?.sha256 !== snapshot.sha256
              || cleanup?.leaseId !== remote.leaseId || cleanup?.providerLeaseId !== remote.providerLeaseId || cleanup?.remoteCwd !== remote.remoteCwd) continue;
          for (const del of deletedSnapshotsByOp.get(op.id) ?? []) {
            const uploads = del.metadata?.uploads;
            if (del.executionWorkspaceId === remote.workspaceId && del.sourceRunId === run.id && del.epoch === remote.epoch
                && del.parentSnapshotId === snapshot.id && del.objectKey === null && del.sha256 === null && del.byteSize === null
                && del.key === null && del.manifestDigest === null && (uploads == null || (Array.isArray(uploads) && uploads.length === 0))) {
              matches.push({ metadata: op.metadata, generation: del.generation });
            }
          }
        }
        const [receipt] = matches.length === 1 ? matches : [];
        const work = receipt?.metadata?.saveWork as Record<string, unknown> | undefined;
        reuseOk = Boolean(receipt && receipt.generation > snapshot.generation && receipt.metadata?.generation === receipt.generation
          && work && typeof work === "object" && !Array.isArray(work)
          && work.schema === "paperclip.remote-workspace-save-work.v1" && work.unknown === false
          && Array.isArray(work.activeIds) && work.activeIds.length === 0
          && typeof work.quiescedAt === "string" && Number.isFinite(Date.parse(work.quiescedAt)));
      }
      let unchangedOk = false;
      if (!reuseOk && remote.state === "saved" && remote.snapshotId === snapshot.id && snapshot.companyId === companyId
          && snapshot.executionWorkspaceId === remote.workspaceId && ["committed", "superseded"].includes(snapshot.status) && snapshot.sha256) {
        const recovery = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
        if (run.executionStage === "preparing" && recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false
            && !runOps.some((op) => op.phase === "remote_workspace_snapshot")) {
          unchangedOk = runOps.filter((op) => {
            const cleanup = op.metadata?.exportCleanup as Record<string, unknown> | undefined;
            return op.status === "succeeded" && op.issueId === issueId && op.executionWorkspaceId === remote.workspaceId
              && op.metadata?.epoch === remote.epoch && op.metadata?.snapshotId === snapshot.id
              && cleanup?.leaseId === remote.leaseId && cleanup?.providerLeaseId === remote.providerLeaseId && cleanup?.remoteCwd === remote.remoteCwd;
          }).length === 1;
        }
      }
      if (!reuseOk && !unchangedOk) continue;
    }
    const action = knownActionsById.get(candidate.recoveryActionId) ?? extraActionsById.get(candidate.recoveryActionId);
    if (!action || action.sourceIssueId !== candidate.issueId) continue;
    const state = readWorkspaceRecovery(action.evidence ?? null);
    if (state?.runId === candidate.run.id && state.status === "recovered") verified.add(candidate.run.id);
  }

  for (const e of parsedRuns) {
    if (verified.has(e.run.id) || migrationFallbackSet.has(e.run.id) || !e.parsedRemote.success) continue;
    const ref = e.parsedRemote.data;
    const workspace = workspacesById.get(ref.workspaceId);
    if (e.needsAbandonedCheck) {
      const authority = readRemoteWorkspaceAuthority(workspace?.metadata);
      const receipts = Array.isArray(workspace?.metadata?.remoteWorkspaceAbandonedEpochs)
        ? workspace!.metadata!.remoteWorkspaceAbandonedEpochs as Array<Record<string, unknown>> : [];
      if (authority && authority.epoch > ref.epoch && authority.writerRunId !== e.run.id && receipts.some((receipt) => {
        const loc = receipt?.location as Record<string, unknown> | undefined;
        return receipt?.schema === REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA && receipt.runId === e.run.id && receipt.epoch === ref.epoch
          && loc?.leaseId === ref.leaseId && loc?.providerLeaseId === ref.providerLeaseId && loc?.remoteCwd === ref.remoteCwd;
      })) {
        verified.add(e.run.id);
        continue;
      }
    }
    if (e.needsReleasedUnchangedCheck) {
      const baseline = readUnchangedBaseline(workspace?.metadata);
      if (baseline?.releasedAt && baseline.runId === e.run.id && baseline.epoch === ref.epoch && baseline.snapshotId === ref.snapshotId) {
        verified.add(e.run.id);
      }
    }
  }
  return verified;
}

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
  const coordinators = await db.select().from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, companyId),
    inArray(nativeRunFinalizations.runId, [...new Set(cancelledCandidates.map((run) => run.id))]),
  ));
  const coordinatorByRun = new Map(coordinators.map((row) => [row.runId, row]));
  await Promise.all(cancelledCandidates.map(async (run) => {
    if (await isCancelledNativeStartup(db, run, coordinatorByRun.get(run.id))) retryable.add(run.id);
  }));
  return retryable;
}

/**
 * Index-backed batched latest attempt run lookup matching `heldTaskRetryRefusals`
 * without casting `issue_id`/`native_issue_id` or scanning the company run timeline.
 */
async function loadLatestAttemptRunIdsForIssues(db: Db, companyId: string, issueIds: readonly string[]): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(issueIds)];
  const latestByIssue = new Map<string, string>();
  if (!uniqueIds.length) return latestByIssue;
  const requested = sql`unnest(${sql.param(uniqueIds)}::text[]) as req_attempt_issues(issue_id)`;
  const reqIssueId = sql<string>`"req_attempt_issues"."issue_id"`;
  const reqUuid = canonicalExecutionUuid(reqIssueId);
  const byIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(sql`${reqUuid} is not null`, eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, reqUuid), taskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_issue");
  const byNativeIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(sql`${reqUuid} is not null`, eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, reqUuid), taskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_native");
  const byCtxIssueId = db.select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${reqIssueId}`, taskAttemptCondition()))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1).as("latest_attempt_by_ctx");
  const rows = await db.select({
    issueId: reqIssueId, issueRunId: byIssueId.id, issueRunCreatedAt: byIssueId.createdAt,
    nativeRunId: byNativeIssueId.id, nativeRunCreatedAt: byNativeIssueId.createdAt,
    ctxRunId: byCtxIssueId.id, ctxRunCreatedAt: byCtxIssueId.createdAt,
  }).from(requested).leftJoinLateral(byIssueId, sql`true`).leftJoinLateral(byNativeIssueId, sql`true`).leftJoinLateral(byCtxIssueId, sql`true`);
  for (const row of rows) {
    const candidates = [
      row.issueRunId && row.issueRunCreatedAt ? { id: row.issueRunId, createdAt: row.issueRunCreatedAt } : null,
      row.nativeRunId && row.nativeRunCreatedAt ? { id: row.nativeRunId, createdAt: row.nativeRunCreatedAt } : null,
      row.ctxRunId && row.ctxRunCreatedAt ? { id: row.ctxRunId, createdAt: row.ctxRunCreatedAt } : null,
    ].filter((c): c is { id: string; createdAt: Date } => c !== null);
    if (!candidates.length) continue;
    candidates.sort(compareDescByCreatedAtId);
    latestByIssue.set(row.issueId, candidates[0]!.id);
  }
  return latestByIssue;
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
  const uniqueIds = [...new Set(issueIds)];
  const result = new Map<string, ExecutionBlocker | null>(uniqueIds.map((id) => [id, null]));
  if (!uniqueIds.length) return result;

  const wakeIssue = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
  const loadRestoreHolds = () => db.selectDistinctOn([issueRecoveryActions.sourceIssueId]).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.sourceIssueId, uniqueIds),
    restoreHoldCandidateSql(), executionBlockerPredicate(), not(restoreHoldReleasedForCurrentOwnerPredicate()), restoreHoldPredicate(),
  )).orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id));
  const loadIssues = (ids: readonly string[]) => {
    const missing = ids.filter((id) => { const l = options?.lockedIssues?.get(id); return !(l && l.id === id && l.companyId === companyId); });
    return missing.length ? db.select(blockerIssueFields).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, missing))) : Promise.resolve([] as BlockerIssue[]);
  };
  const loadWakeups = (ids: readonly string[]) => ids.length ? db.select({
    id: agentWakeupRequests.id, issueId: wakeIssue, reason: agentWakeupRequests.reason, runId: agentWakeupRequests.runId, requestedAt: agentWakeupRequests.requestedAt,
    payload: agentWakeupRequests.payload,
    taskRetrySourceRunId: sql<string | null>`${agentWakeupRequests.payload}#>>'{taskRetry,sourceRunId}'`,
    executionWaitReason: sql<string | null>`${agentWakeupRequests.payload}#>>'{executionWait,reason}'`,
  }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`, inArray(wakeIssue, [...ids]),
  )) : Promise.resolve([]);
  const loadRuns = (runIds: readonly string[]) => runIds.length
    ? db.select(blockerRunFields).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, [...runIds])))
    : Promise.resolve([] as BlockerRun[]);

  const conversationByIssue = new Map<string, BlockerIssue>();
  for (const id of uniqueIds) {
    const locked = options?.lockedIssues?.get(id);
    if (locked && locked.id === id && locked.companyId === companyId) conversationByIssue.set(id, locked);
  }

  let restoreHoldByIssue: Map<string, BlockerAction>;
  let actionByIssue: Map<string, BlockerAction>;
  let runById: Map<string, BlockerRun>;
  let wakeupRows: Awaited<ReturnType<typeof loadWakeups>>;

  if (options?.restoreHoldsOnly) {
    const restoreHoldRows = await loadRestoreHolds();
    if (!restoreHoldRows.length) return result;
    restoreHoldByIssue = new Map(restoreHoldRows.map((row) => [row.sourceIssueId, row]));
    const heldIssueIds = restoreHoldRows.map((row) => row.sourceIssueId);
    const heldRunIds = [...new Set(restoreHoldRows.flatMap((row) => { const c = row.evidence.runId ?? row.evidence.sourceRunId; return isGuid(c) ? [c] : []; }))];
    const [issueRows, ownershipByIssue, runRows, fetchedWakeups] = await Promise.all([
      loadIssues(heldIssueIds),
      options.recoveryHoldOnly ? Promise.resolve(new Map<string, ExecutionBlocker>()) : listExecutionOwnershipBlockers(db, companyId, heldIssueIds),
      loadRuns(heldRunIds),
      loadWakeups(heldIssueIds),
    ]);
    for (const row of issueRows) conversationByIssue.set(row.id, row);
    actionByIssue = new Map();
    for (const row of restoreHoldRows) {
      const ownership = ownershipByIssue.get(row.sourceIssueId);
      if (ownership) result.set(row.sourceIssueId, ownership);
      else actionByIssue.set(row.sourceIssueId, row);
    }
    runById = new Map(runRows.map((row) => [row.id, row]));
    wakeupRows = fetchedWakeups;
  } else {
    const [restoreHoldRows, issueRows, ownershipByIssue] = await Promise.all([
      loadRestoreHolds(),
      loadIssues(uniqueIds),
      options?.recoveryHoldOnly ? Promise.resolve(new Map<string, ExecutionBlocker>()) : listExecutionOwnershipBlockers(db, companyId, uniqueIds),
    ]);
    for (const row of issueRows) conversationByIssue.set(row.id, row);
    restoreHoldByIssue = new Map(restoreHoldRows.map((row) => [row.sourceIssueId, row]));

    const resetPairs = uniqueIds.flatMap((id) => {
      const commentId = options?.conversationResetCommentIds?.get(id);
      return !restoreHoldByIssue.has(id) && conversationByIssue.get(id)?.conversationAgentId && commentId ? [{ issueId: id, commentId }] : [];
    });
    const boundaryPairs = uniqueIds.flatMap((id) => {
      const conv = conversationByIssue.get(id);
      return !restoreHoldByIssue.has(id) && !ownershipByIssue.has(id) && conv?.conversationAgentId && conv.conversationBoundaryCommentId
        ? [{ issueId: id, commentId: conv.conversationBoundaryCommentId }] : [];
    });
    const [resetComments, boundaryComments] = await Promise.all([
      resetPairs.length ? db.select({ id: issueComments.id, issueId: issueComments.issueId, authorUserId: issueComments.authorUserId, deletedAt: issueComments.deletedAt, body: issueComments.body })
        .from(issueComments).where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, [...new Set(resetPairs.map((p) => p.issueId))]), inArray(issueComments.id, [...new Set(resetPairs.map((p) => p.commentId))]))) : [],
      boundaryPairs.length ? db.select({ id: issueComments.id, issueId: issueComments.issueId, createdAt: issueComments.createdAt })
        .from(issueComments).where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, [...new Set(boundaryPairs.map((p) => p.issueId))]), inArray(issueComments.id, [...new Set(boundaryPairs.map((p) => p.commentId))]))) : [],
    ]);
    const resetCommentByKey = new Map(resetComments.map((c) => [`${c.issueId}:${c.id}`, c]));
    const boundaryByKey = new Map(boundaryComments.map((c) => [`${c.issueId}:${c.id}`, c.createdAt]));
    const resetIssueIds = new Set(resetPairs.flatMap((p) => {
      const cmd = resetCommentByKey.get(`${p.issueId}:${p.commentId}`);
      return cmd?.authorUserId && !cmd.deletedAt && cmd.body.trim() === "/new" ? [p.issueId] : [];
    }));

    actionByIssue = new Map();
    const unboundedFallbackIds: string[] = [];
    const boundedFallbackEntries: Array<{ issueId: string; boundaryCreatedAt: Date }> = [];
    for (const id of uniqueIds) {
      if (resetIssueIds.has(id)) continue;
      const ownership = ownershipByIssue.get(id);
      if (ownership) { result.set(id, ownership); continue; }
      const hold = restoreHoldByIssue.get(id);
      if (hold) { actionByIssue.set(id, hold); continue; }
      const conv = conversationByIssue.get(id);
      const boundaryCreatedAt = conv?.conversationAgentId && conv.conversationBoundaryCommentId ? boundaryByKey.get(`${id}:${conv.conversationBoundaryCommentId}`) : undefined;
      if (boundaryCreatedAt) boundedFallbackEntries.push({ issueId: id, boundaryCreatedAt });
      else unboundedFallbackIds.push(id);
    }

    const ownResumeGuard = options?.resumingNativeRunId ? not(ownNativeResumePredicate(options.resumingNativeRunId)) : undefined;
    const [unboundedActions, boundedActions] = await Promise.all([
      unboundedFallbackIds.length ? db.selectDistinctOn([issueRecoveryActions.sourceIssueId]).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.sourceIssueId, unboundedFallbackIds),
        executionBlockerPredicate(), not(restoreHoldReleasedForCurrentOwnerPredicate()), ownResumeGuard,
      )).orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id)) : [],
      boundedFallbackEntries.length ? (() => {
        const boundaryTable = sql`unnest(${sql.param(boundedFallbackEntries.map((e) => e.issueId))}::uuid[], ${sql.param(boundedFallbackEntries.map((e) => e.boundaryCreatedAt.toISOString()))}::text[]) as boundary_issues(issue_id, boundary_at)`;
        return db.selectDistinctOn([issueRecoveryActions.sourceIssueId], { action: issueRecoveryActions })
          .from(issueRecoveryActions).innerJoin(boundaryTable, eq(issueRecoveryActions.sourceIssueId, sql`"boundary_issues"."issue_id"`))
          .where(and(
            eq(issueRecoveryActions.companyId, companyId), executionBlockerPredicate(), not(restoreHoldReleasedForCurrentOwnerPredicate()),
            or(gt(issueRecoveryActions.createdAt, sql`"boundary_issues"."boundary_at"::timestamptz`), nativeExecutionRecoveryActionPredicate()), ownResumeGuard,
          )).orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id));
      })() : [],
    ]);
    for (const action of unboundedActions) actionByIssue.set(action.sourceIssueId, action);
    for (const row of boundedActions) actionByIssue.set(row.action.sourceIssueId, row.action);

    const fallbackActionIds = [...actionByIssue.keys()];
    if (!fallbackActionIds.length) return result;
    const actionRunIds = [...new Set([...actionByIssue.values()].flatMap((a) => { const c = a.evidence.runId ?? a.evidence.sourceRunId; return isGuid(c) ? [c] : []; }))];
    const [runRows, fetchedWakeups] = await Promise.all([loadRuns(actionRunIds), loadWakeups(fallbackActionIds)]);
    runById = new Map(runRows.map((row) => [row.id, row]));
    wakeupRows = fetchedWakeups;
  }

  const actionIssueIds = [...actionByIssue.keys()];
  if (!actionIssueIds.length) return result;
  const knownActionsById = new Map([...actionByIssue.values()].map((action) => [action.id, action]));
  const savedIdsByIssue = new Map<string, Set<string>>();
  const wakeupsByIssue = new Map<string, typeof wakeupRows>();
  for (const entry of wakeupRows) {
    const list = wakeupsByIssue.get(entry.issueId) ?? [];
    list.push(entry);
    wakeupsByIssue.set(entry.issueId, list);
    const context = entry.payload?._paperclipWakeContext as Record<string, unknown> | undefined;
    for (const id of [...queuedCommentIdsFromWakePayload(entry.payload), entry.payload?.commentId, context?.wakeCommentId]) {
      if (!isGuid(id)) continue;
      const set = savedIdsByIssue.get(entry.issueId) ?? new Set<string>();
      set.add(id);
      savedIdsByIssue.set(entry.issueId, set);
    }
  }

  const issueContexts = actionIssueIds.map((issueId) => {
    const action = actionByIssue.get(issueId)!;
    const restoreHold = restoreHoldByIssue.get(issueId);
    const conversation = conversationByIssue.get(issueId);
    const rawRunId = action.evidence.runId ?? action.evidence.sourceRunId;
    const runId = isGuid(rawRunId) ? rawRunId : null;
    const run = runId ? runById.get(runId) : undefined;
    const withoutWorkspace = Boolean(run?.driverKind === "grok_bot_mcp" && nativeRunHasNoWorkspaceAccess(run));
    const exportSource = ["native_workspace_sync_out_unrecoverable", "native_workspace_sync_out_retry_exhausted"].includes(action.cause)
      ? readNativeWorkspaceSyncReference(run?.runnerProfileJson?.nativeWorkspaceSync) : null;
    return { issueId, action, restoreHold, conversation, runId, run, withoutWorkspace, exportSource };
  });

  const runsNeedingRepairCheck = [...new Map(issueContexts.flatMap((c) => (c.restoreHold && !c.withoutWorkspace && c.run ? [[c.run.id, c.run] as const] : []))).values()];
  const exportLeaseIds = [...new Set(issueContexts.flatMap((c) => (c.exportSource && isGuid(c.exportSource.leaseId) ? [c.exportSource.leaseId] : [])))];
  const savedIssueIds = [...savedIdsByIssue.keys()];
  const allSavedCommentIds = [...new Set([...savedIdsByIssue.values()].flatMap((set) => [...set]))];

  const [verifiedRepairRunIds, exportLeaseRows, savedCommentRows] = await Promise.all([
    verifiedWorkspaceRepairRunIds(db, companyId, runsNeedingRepairCheck, knownActionsById),
    exportLeaseIds.length ? db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId), inArray(environmentLeases.id, exportLeaseIds))) : [],
    allSavedCommentIds.length ? db.select({ id: issueComments.id, issueId: issueComments.issueId }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), inArray(issueComments.issueId, savedIssueIds), inArray(issueComments.id, allSavedCommentIds),
      sql`${issueComments.authorType} = 'user'`, sql`${issueComments.deletedAt} is null`,
      sql`not exists (select 1 from (
        select consumed.context_snapshot->>'issueId' as issue_id,
          consumed.context_snapshot->>'wakeCommentId' as comment_id,
          consumed.context_snapshot->'wakeCommentIds' as comment_ids
        from ${heartbeatRuns} consumed where consumed.company_id = ${companyId}
          and ${inArray(sql<string>`consumed.context_snapshot->>'issueId'`, savedIssueIds)}
          and not (consumed.status = 'cancelled' and consumed.started_at is null)
        offset 0
      ) consumed where consumed.issue_id = ${issueComments.issueId}::text
        and (consumed.comment_id = ${issueComments.id}::text
          or consumed.comment_ids @> jsonb_build_array(${issueComments.id}::text)))`,
    )) : [],
  ]);

  const exportLeasesById = new Map(exportLeaseRows.map((lease) => [lease.id, lease]));
  const savedCountByIssue = new Map<string, number>();
  for (const row of savedCommentRows) {
    if (savedIdsByIssue.get(row.issueId)?.has(row.id)) savedCountByIssue.set(row.issueId, (savedCountByIssue.get(row.issueId) ?? 0) + 1);
  }

  const evaluated = issueContexts.map((ctx) => {
    const workspaceRepairRequired = Boolean(ctx.restoreHold && !ctx.withoutWorkspace && (!ctx.run || !verifiedRepairRunIds.has(ctx.run.id)));
    const workspaceRecoveryState = workspaceRecoveryDisplay(ctx.action.evidence, ctx.runId);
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
    const recoveredFailure = Boolean(ctx.restoreHold && savedWorkOffersRetry(workspaceRecoveryState, ctx.run?.status, workspaceRepairRequired, ctx.action.evidence));
    const canRetryCandidate = Boolean((!ctx.restoreHold || recoveredFailure) && ctx.run && ctx.conversation?.assigneeAgentId === ctx.run.agentId
      && !["done", "cancelled"].includes(ctx.conversation.status));
    return { ...ctx, workspaceRepairRequired, workspaceRecoveryState, canReconstructWorkspace, reconstructionPending, eligibleContinuation, recoveredFailure, canRetryCandidate };
  });

  const retryableRunIds = await canRetryStoppedRunIds(db, companyId,
    [...new Map(evaluated.flatMap((c) => (c.canRetryCandidate && c.run ? [[c.run.id, c.run] as const] : []))).values()]);

  const chatBindingIssueIds: string[] = [];
  const heldRefusalCandidates = new Map<string, { sourceRunId: string; reason: string }>();
  for (const ctx of evaluated) {
    const canRetry = ctx.canRetryCandidate && Boolean(ctx.run && retryableRunIds.has(ctx.run.id));
    if (ctx.eligibleContinuation || canRetry) chatBindingIssueIds.push(ctx.issueId);
    if (!canRetry) continue;
    let latest: (typeof wakeupRows)[number] | undefined;
    for (const wake of wakeupsByIssue.get(ctx.issueId) ?? []) {
      if (wake.reason !== "task_retry" || wake.runId !== null || wake.executionWaitReason === null) continue;
      if (!latest || wake.requestedAt > latest.requestedAt || (wake.requestedAt.getTime() === latest.requestedAt.getTime() && wake.id > latest.id)) latest = wake;
    }
    if (latest?.executionWaitReason && latest.taskRetrySourceRunId) {
      heldRefusalCandidates.set(ctx.issueId, { sourceRunId: latest.taskRetrySourceRunId, reason: latest.executionWaitReason });
    }
  }

  const [chatBindingRows, latestAttemptRunByIssue] = await Promise.all([
    chatBindingIssueIds.length ? db.selectDistinctOn([chatConversations.issueId], {
      issueId: chatConversations.issueId, state: chatConversations.state, endpointStatus: chatEndpoints.status,
      connectionStatus: toolConnections.status, connectionEnabled: toolConnections.enabled,
    }).from(chatConversations)
      .leftJoin(chatEndpoints, and(eq(chatEndpoints.companyId, companyId), eq(chatEndpoints.id, chatConversations.endpointId)))
      .leftJoin(toolConnections, and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, chatEndpoints.connectionId)))
      .where(and(eq(chatConversations.companyId, companyId), inArray(chatConversations.issueId, chatBindingIssueIds)))
      .orderBy(chatConversations.issueId) : [],
    heldRefusalCandidates.size ? loadLatestAttemptRunIdsForIssues(db, companyId, [...heldRefusalCandidates.keys()]) : Promise.resolve(new Map<string, string>()),
  ]);

  const chatBindingByIssue = new Map<string, BlockerChatBinding>();
  for (const row of chatBindingRows) {
    if (!chatBindingByIssue.has(row.issueId)) {
      chatBindingByIssue.set(row.issueId, { state: row.state, endpointStatus: row.endpointStatus, connectionStatus: row.connectionStatus, connectionEnabled: row.connectionEnabled });
    }
  }

  for (const ctx of evaluated) {
    const canRetry = ctx.canRetryCandidate && Boolean(ctx.run && retryableRunIds.has(ctx.run.id));
    const refusal = heldRefusalCandidates.get(ctx.issueId);
    const heldRefusal = refusal && refusal.sourceRunId === latestAttemptRunByIssue.get(ctx.issueId) ? refusal.reason : undefined;
    result.set(ctx.issueId, projectExecutionBlocker({
      action: ctx.action, restoreHold: ctx.restoreHold, conversation: ctx.conversation, run: ctx.run, runId: ctx.runId,
      withoutWorkspace: ctx.withoutWorkspace, workspaceRepairRequired: ctx.workspaceRepairRequired,
      workspaceRecoveryState: ctx.workspaceRecoveryState, canReconstructWorkspace: ctx.canReconstructWorkspace,
      reconstructionPending: ctx.reconstructionPending, savedMessageCount: savedCountByIssue.get(ctx.issueId) ?? 0,
      eligibleContinuation: ctx.eligibleContinuation, recoveredFailure: ctx.recoveredFailure,
      canRetry, chatBinding: chatBindingByIssue.get(ctx.issueId), heldRefusal,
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
