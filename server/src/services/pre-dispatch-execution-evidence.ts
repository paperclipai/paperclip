import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";
import { readRunCancellation } from "./run-cancellation.js";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import type { ScheduledRetryGateErrorCode } from "../modules/run-dispatch/index.js";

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

const scheduledRetryGateSuppressions = {
  agent_not_invokable: true,
  heartbeat_wake_on_demand_disabled: true,
  budget_blocked: true,
  issue_not_found: true,
  issue_reassigned: true,
  issue_cancelled: true,
  issue_terminal_status: true,
  issue_not_in_progress: true,
  issue_execution_lock_changed: true,
  issue_blocked: true,
  issue_review_participant_changed: true,
  issue_paused: true,
  issue_dependencies_blocked: true,
  issue_disposition_repair_superseded: true,
  issue_waiting_for_response: true,
} satisfies Record<ScheduledRetryGateErrorCode, boolean>;
const scheduledRetryGateSuppressionCodes = Object.entries(scheduledRetryGateSuppressions)
  .filter(([, exempt]) => exempt).map(([errorCode]) => errorCode);

export function isSuppressedScheduledRetryCandidate(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "scheduledRetryAt" | "usageJson" | "resultJson">): boolean {
  const dispatch = run.usageJson?.budgetDispatch as Record<string, unknown> | undefined;
  const recovery = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && run.scheduledRetryAt !== null &&
    scheduledRetryGateSuppressionCodes.includes(run.errorCode ?? "") &&
    dispatch?.handedOffAt == null && recovery?.providerWorkStarted !== true;
}

export function suppressedScheduledRetryPredicate() {
  return sql`(${inArray(heartbeatRuns.errorCode, scheduledRetryGateSuppressionCodes)}
    and ${heartbeatRuns.scheduledRetryAt} is not null
    and ${heartbeatRuns.usageJson}#>'{budgetDispatch,handedOffAt}' is null
    and coalesce(${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}', 'false'::jsonb) = 'false'::jsonb
    and ${settledRetryPredecessorPredicate()})`;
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
