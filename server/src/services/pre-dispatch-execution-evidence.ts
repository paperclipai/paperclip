import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";
import { readRunCancellation } from "./run-cancellation.js";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import { canonicalExecutionUuid } from "./execution-identity.js";

export type HeartbeatRunSqlAlias = "newer" | "held" | "heartbeat_runs" | "lr" | "r";

export const PRE_DISPATCH_RESOURCE_WAIT_SPECS = [
  { kind: "workspace_wait", errorCodes: ["workspace_busy"] },
  { kind: "agent_directory_wait", errorCodes: ["agent_directory_busy"] },
  { kind: "ai_connection_wait", errorCodes: ["ai_connection_busy", "ai_connection_pool_exhausted", "provider_limit_wait"] },
] as const;

export function isPreDispatchResourceWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && evidence?.providerWorkStarted === false &&
    PRE_DISPATCH_RESOURCE_WAIT_SPECS.some(spec =>
      evidence.kind === spec.kind && (spec.errorCodes as readonly string[]).includes(run.errorCode ?? ""));
}

/** SQL twin of `isPreDispatchResourceWait` for run-superseding and continuation lookups. */
export function preDispatchResourceWaitSql(alias: HeartbeatRunSqlAlias): SQL {
  const specSql = PRE_DISPATCH_RESOURCE_WAIT_SPECS.map(spec => {
    const codes = spec.errorCodes.map(code => `'${code}'`).join(", ");
    return `(${alias}.error_code in (${codes}) and ${alias}.result_json#>>'{executionRecovery,kind}' = '${spec.kind}')`;
  }).join(" or ");
  return sql.raw(`coalesce(
    ${alias}.runtime_mode = 'legacy'
    and ${alias}.status = 'cancelled'
    and ${alias}.result_json#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb
    and (${specSql}),
    false
  )`);
}

export function isAgentDirectoryPreparationWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  const cancellation = run.resultJson?.cancellation as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.errorCode === "agent_directory_busy"
    && evidence?.kind === "agent_directory_wait" && evidence.providerWorkStarted === false
    && cancellation?.source === "control_plane" && cancellation.expected === true;
}

export function agentDirectoryPreparationWaitPredicate() {
  return sql`(${heartbeatRuns.runtimeMode} = 'legacy' and ${heartbeatRuns.status} = 'cancelled'
    and ${heartbeatRuns.errorCode} = 'agent_directory_busy'
    and ${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'agent_directory_wait'
    and ${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{cancellation,source}' = 'control_plane'
    and ${heartbeatRuns.resultJson}#>'{cancellation,expected}' = 'true'::jsonb)`;
}

/** The control plane cancels a run that is still waiting, for example a
 * scheduled retry superseded by a task change. This row check only selects a
 * candidate cheaply; `unclaimedControlPlaneCancellationPredicate` (with the
 * chain rule) plus `noRetainedExecutionPredicate` is the proof. */
export function isUnclaimedControlPlaneCancellationCandidate(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const cancellation = readRunCancellation(run.resultJson);
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.errorCode === "cancelled" &&
    cancellation?.source === "control_plane" && cancellation.expected && cancellation.initiator.type === "system";
}

/** A retry continues its chain, so its own missing execution evidence is not
 * enough. Terminalization records a reconciliation hold on any predecessor
 * whose outcome is unknown, and the scheduler refuses to retry such a run.
 * The chain is settled when the predecessor exists and carries no such hold
 * that is still effective or was superseded. A row with retry metadata whose
 * predecessor was deleted fails closed. Workspace-wait retries keep their own
 * proof (`isCancelledNativeStartup`). */
export function settledRetryPredecessorPredicate() {
  return sql`(case when ${heartbeatRuns.retryOfRunId} is null
    then ${heartbeatRuns.scheduledRetryAttempt} = 0 and ${heartbeatRuns.scheduledRetryReason} is null
    else coalesce(${heartbeatRuns.scheduledRetryReason}, '') <> 'workspace_busy'
      and exists (select 1 from heartbeat_runs predecessor
        where predecessor.company_id = ${heartbeatRuns.companyId} and predecessor.id = ${heartbeatRuns.retryOfRunId}
          and predecessor.agent_id = ${heartbeatRuns.agentId} and predecessor.finished_at is not null)
      and not exists (select 1 from ${issueRecoveryActions}
        where ${issueRecoveryActions.companyId} = ${heartbeatRuns.companyId}
          and coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')
            = ${heartbeatRuns.retryOfRunId}::text
          and (${effectiveReconciliationHoldPredicate()}
            -- A newer hold superseded this one; the predecessor's obligation was not settled.
            or (${inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES])}
              and ${issueRecoveryActions.status} = 'cancelled' and ${issueRecoveryActions.outcome} = 'cancelled')))
    end)`;
}

const executionReconciliationCausesSql = sql.join(
  EXECUTION_RECONCILIATION_CAUSES.map((cause) => sql.raw(`'${cause.replaceAll("'", "''")}'`)),
  sql`, `,
);

/** A reconciliation hold that still blocks execution: open, or resolved with
 * automatic replay blocked. Shared by the task blocker and the retry-chain proof. */
export function effectiveReconciliationHoldPredicate() {
  return and(
    sql`${issueRecoveryActions.cause} in (${executionReconciliationCausesSql})`,
    or(
      sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
      sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
    ),
  )!;
}

/** SQL proof for `isUnclaimedControlPlaneCancellationCandidate`. Callers add
 * `noRetainedExecutionPredicate` for the run's own execution evidence. */
export function unclaimedControlPlaneCancellationPredicate() {
  return sql`(${heartbeatRuns.errorCode} = 'cancelled'
    and ${heartbeatRuns.resultJson}#>>'{cancellation,source}' = 'control_plane'
    and ${heartbeatRuns.resultJson}#>'{cancellation,expected}' = 'true'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{cancellation,initiator,type}' = 'system'
    and ${settledRetryPredecessorPredicate()})`;
}

export function executionStartedEventPredicate() {
  return or(isNotNull(heartbeatRunEvents.sourceEventId), inArray(heartbeatRunEvents.eventType,
    ["adapter.invoke", PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "harness.ready", "session.started",
      "session.resumed", "session.updated", "turn.started", "provider.event", "provider.rpc_result", "tool.execution.started"]));
}

/** Both dispatch cancellation policies require this same retained-evidence
 * proof. Each caller still owns its terminal status and admission receipt. */
export function noRetainedExecutionPredicate() {
  return and(
    isNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.runtimeModeResolvedAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    isNull(heartbeatRuns.controllerBootId), isNull(heartbeatRuns.controllerLeaseExpiresAt), isNull(heartbeatRuns.executionStage),
    sql`coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
    sql`coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  );
}

export const QUEUED_REASSIGNMENT_OUTCOME = { kind: "queued_reassignment", actionOutcome: "not_performed" } as const;

export function queuedReassignmentNeverStartedPredicate(requireReceipt = true) {
  const result = heartbeatRuns.resultJson;
  const issueId = canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`);
  return sql`coalesce((
    ${heartbeatRuns.runtimeMode} = 'legacy' AND ${heartbeatRuns.status} = 'cancelled'
    AND ${heartbeatRuns.finishedAt} IS NOT NULL AND ${heartbeatRuns.errorCode} = 'issue_reassigned'
    AND ${heartbeatRuns.error} = 'Cancelled before issue reassignment'
    AND ${issueId} IS NOT NULL AND (${heartbeatRuns.issueId} IS NULL OR ${heartbeatRuns.issueId} = ${issueId})
    AND ${result}->'reassignmentStopRequested' = 'true'::jsonb
    AND ${result}->'reassignmentStopConfirmed' = 'true'::jsonb
    AND ${canonicalExecutionUuid(sql`${result}->>'issueMutationStopId'`)} IS NOT NULL
    AND ${result}#>>'{startupCancellation,errorCode}' = 'issue_reassigned'
    AND ${result}#>'{startupCancellation,beforeNativeSelection}' = 'false'::jsonb
    AND (
      coalesce(${result}#>>'{executionCancellation,state}', 'requested') = 'requested'
      OR (${result}#>>'{executionCancellation,state}' = 'acknowledged'
        AND ${result}#>>'{executionCancellation,proof}' = 'cancelled_before_start'
        AND ${result}->'executionRecovery' = '{"kind":"bootstrap","providerWorkStarted":false}'::jsonb)
    )
    AND (NOT (${result} ? 'executionRecovery')
      OR ${result}->'executionRecovery' = '{"kind":"bootstrap","providerWorkStarted":false}'::jsonb)
    AND ${result}#>>'{cancellation,source}' = 'control_plane'
    AND ${result}#>'{cancellation,expected}' = 'true'::jsonb
    AND ${result}#>>'{cancellation,initiator,type}' = 'system'
    AND ${result}#>>'{cancellation,reason}' = ${heartbeatRuns.error}
    AND coalesce(${result}->>'stopReason', 'cancelled') IN ('cancelled', 'issue_reassigned')
    AND coalesce(${result}->>'timeoutSource', 'default') IN ('default', 'config')
    AND coalesce(jsonb_typeof(${result}->'effectiveTimeoutSec'), 'number') = 'number'
    AND coalesce(jsonb_typeof(${result}->'effectiveTimeoutMs'), 'number') = 'number'
    AND coalesce(jsonb_typeof(${result}->'timeoutConfigured'), 'boolean') = 'boolean'
    AND coalesce(${result}->>'timeoutFired', 'false') = 'false'
    AND ${heartbeatRuns.lastOutputSeq} = 0 AND ${heartbeatRuns.usageJson} IS NULL
    AND ${heartbeatRuns.logBytes} IS NULL AND ${heartbeatRuns.externalRunId} IS NULL
    AND ${heartbeatRuns.stdoutExcerpt} IS NULL AND ${heartbeatRuns.stderrExcerpt} IS NULL
    AND ${heartbeatRuns.lastOutputAt} IS NULL AND ${heartbeatRuns.logRef} IS NULL
    AND (${result} - ARRAY['reassignmentStopRequested', 'reassignmentStopConfirmed',
      'issueMutationStopId', 'startupCancellation', 'executionCancellation', 'executionRecovery', 'cancellation',
      'stopReason', 'timeoutSource', 'effectiveTimeoutSec', 'effectiveTimeoutMs', 'timeoutConfigured', 'timeoutFired',
      'preDispatchReassignment']) = '{}'::jsonb
    AND ${noRetainedExecutionPredicate()}
    AND ${heartbeatRuns.sessionIdBefore} IS NULL AND ${heartbeatRuns.controllerProcess} IS NULL
    AND ${heartbeatRuns.processHostHash} IS NULL AND ${heartbeatRuns.legacyProcessSettlement} IS NULL
    AND ${settledRetryPredecessorPredicate()}
    AND (${heartbeatRuns.retryOfRunId} IS NULL OR EXISTS (SELECT 1 FROM heartbeat_runs predecessor
      WHERE predecessor.company_id = ${heartbeatRuns.companyId} AND predecessor.id = ${heartbeatRuns.retryOfRunId}
        AND predecessor.context_snapshot->>'issueId' = ${issueId}::text))
    ${requireReceipt ? sql`AND (
      ${result}->'preDispatchReassignment' = ${JSON.stringify(QUEUED_REASSIGNMENT_OUTCOME)}::jsonb
      OR EXISTS (SELECT 1 FROM ${heartbeatRunEvents}
        WHERE ${heartbeatRunEvents.companyId} = ${heartbeatRuns.companyId}
          AND ${heartbeatRunEvents.runId} = ${heartbeatRuns.id}
          AND ${heartbeatRunEvents.agentId} = ${heartbeatRuns.agentId}
          AND ${heartbeatRunEvents.eventType} = 'lifecycle' AND ${heartbeatRunEvents.stream} = 'system'
          AND ${heartbeatRunEvents.level} = 'info'
          AND ${heartbeatRunEvents.sourceEventId} IS NULL AND ${heartbeatRunEvents.sourceInstanceId} IS NULL
          AND ${heartbeatRunEvents.sourceSeq} IS NULL AND ${heartbeatRunEvents.sourcePayloadSha256} IS NULL
          AND ${heartbeatRunEvents.message} = 'run cancelled before issue reassignment'
          AND ${heartbeatRunEvents.payload} = jsonb_build_object('issueId', ${issueId}::text,
            'cancellation', ${result}->'cancellation'))
    )` : sql``}
  ), false)`;
}

export function queuedReassignmentHoldPredicate() {
  return sql`(${issueRecoveryActions.kind} = 'active_run_watchdog'
    AND ${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation'
    AND ${issueRecoveryActions.fingerprint} = 'legacy-execution:' || ${heartbeatRuns.id}::text
    AND ${issueRecoveryActions.evidence}->>'runId' = ${heartbeatRuns.id}::text
    AND coalesce(${issueRecoveryActions.evidence}->>'sourceRunId', ${heartbeatRuns.id}::text) = ${heartbeatRuns.id}::text
    AND coalesce(${issueRecoveryActions.evidence}#>>'{automaticRecovery,runId}', ${heartbeatRuns.id}::text) = ${heartbeatRuns.id}::text
    AND ${issueRecoveryActions.evidence}->'executionReconciliation' IS NULL
    AND ${issueRecoveryActions.evidence}->'systemRecovery' IS NULL
    AND ${issueRecoveryActions.evidence}->'workspaceRestoreRecovery' IS NULL
    AND ${issueRecoveryActions.evidence}->'workspaceRestoreFailure' IS NULL
    AND coalesce(${issueRecoveryActions.evidence}->>'continuationDelivery', '') IN ('', 'invalidated')
    AND ${queuedReassignmentNeverStartedPredicate()})`;
}
