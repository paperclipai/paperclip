import { and, desc, eq, inArray, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias, union } from "drizzle-orm/pg-core";
import {
  agentWakeupRequests,
  companies,
  connectionIntentDeliveries,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
  nativeRunFinalizations,
  statusDecisions,
  type Db,
} from "@paperclipai/db";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import { LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER } from "@paperclipai/adapter-claude-local";
import { isAiAuthenticationFailure } from "./ai-auth-failure.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";
import { authorizationService } from "./authorization.js";
import { ENVIRONMENT_PROVIDER_WAIT_KEY, ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON } from "./environment-provider-wait.js";
import { isRestoreHoldCandidateRecoveryAction, restoreHoldCandidateSql } from "./execution-blocker.js";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { NATIVE_SESSION_CLEANUP_QUARANTINED } from "./native-runtime/completed-turn-cleanup.js";
import {
  exhaustedNativeFinalizationJoinedSql,
  savedResultRetryPendingJoinedSql,
} from "./native-runtime/exhausted-finalization-retry.js";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "./native-runtime/native-agent-blocker.js";
import { runStopPresentationFieldsJson } from "./run-cancellation.js";
import { taskAttemptCondition } from "./task-retry-eligibility.js";
import { taskWorkspaceProjectRequirements } from "./task-workspace-access.js";

export function boundedJsonString(value: SQL, limit: number) {
  return sql<string | null>`case when jsonb_typeof(${value}) = 'string' then left(${value} #>> '{}', ${limit}) else null end`;
}

/**
 * Loads the latest observed run per requested issue for `taskInterruptionPresentations`.
 *
 * Uses a direct `issues.execution_run_id` live-owner join followed by chained
 * `LEFT JOIN LATERAL` probes (`native` -> `first_class` -> `legacy`) bounded by
 * `created_at >= coalesce(prior.created_at, '-infinity'::timestamptz)` so
 * PostgreSQL pushes the timestamp floor into `heartbeat_runs_company_issue_created_idx`
 * and `heartbeat_runs_company_ctx_issue_created_idx` instead of scanning every
 * historical native run on those indexes. Also consolidates the 5 correlated
 * `native_run_finalizations` and 2 predecessor subqueries into single `LEFT JOIN`s,
 * and extracts `result_json` in one `jsonb_to_record` pass only for statuses or
 * liveness states that consult it (skipping TOAST reads for healthy succeeded,
 * running, and queued runs).
 */
const INTERRUPTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type LoadLatestInterruptionRunsOptions = {
  terminalIssueIds?: ReadonlySet<string>;
  blockedIssueIds?: ReadonlySet<string>;
};

export async function loadLatestInterruptionRuns(
  db: Db,
  companyId: string,
  ids: readonly string[],
  options?: LoadLatestInterruptionRunsOptions,
) {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return [];

  const uuidTexts = uniqueIds.map((id) => (INTERRUPTION_UUID_RE.test(id) ? id : ""));
  const activeFlags = uniqueIds.map((id) => (options?.terminalIssueIds?.has(id) ? "0" : "1"));
  const blockedFlags = uniqueIds.map((id) => (options?.blockedIssueIds?.has(id) ? "1" : "0"));

  const requested = sql`unnest(${sql.param(uniqueIds)}::text[], ${sql.param(uuidTexts)}::text[], ${sql.param(activeFlags)}::text[], ${sql.param(blockedFlags)}::text[]) as requested_interruption_issues(requested_issue_id, requested_uuid_text, is_active_flag, is_blocked_flag)`;
  const requestedIssueId = sql<string>`"requested_interruption_issues"."requested_issue_id"`;
  const requestedUuid = sql<string | null>`nullif("requested_interruption_issues"."requested_uuid_text", '')::uuid`;
  const requestedIsActive = sql<boolean>`"requested_interruption_issues"."is_active_flag" = '1'`;
  const requestedIsBlocked = sql<boolean>`"requested_interruption_issues"."is_blocked_flag" = '1'`;

  const reqIssue = alias(issues, "req_interruption_issue");
  const ownerRun = alias(heartbeatRuns, "owner_interruption_run");
  const predecessorRun = alias(heartbeatRuns, "predecessor_interruption_run");
  const nrf = alias(nativeRunFinalizations, "nrf_interruption");

  const ownerMatchesIssue = or(
    eq(ownerRun.nativeIssueId, requestedUuid),
    and(isNull(ownerRun.nativeIssueId), eq(ownerRun.issueId, requestedUuid)),
    and(
      isNull(ownerRun.nativeIssueId),
      isNull(ownerRun.issueId),
      sql`${ownerRun.contextSnapshot}->>'issueId' = ${requestedIssueId}`,
    ),
  );

  const nativeCandidate = db
    .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(and(
      sql`${ownerRun.id} is null`,
      sql`${requestedUuid} is not null`,
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.nativeIssueId, requestedUuid),
      taskAttemptCondition(),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .as("native_interruption_run");

  const firstClassCandidate = db
    .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(and(
      sql`${ownerRun.id} is null`,
      sql`${requestedUuid} is not null`,
      eq(heartbeatRuns.companyId, companyId),
      isNull(heartbeatRuns.nativeIssueId),
      eq(heartbeatRuns.issueId, requestedUuid),
      sql`${heartbeatRuns.createdAt} >= coalesce(${nativeCandidate.createdAt}, '-infinity'::timestamptz)`,
      sql`(${nativeCandidate.id} is null or (${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${nativeCandidate.createdAt}, ${nativeCandidate.id}))`,
      taskAttemptCondition(),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .as("first_class_interruption_run");

  const bestPriorId = sql`coalesce(${firstClassCandidate.id}, ${nativeCandidate.id})`;
  const bestPriorCreatedAt = sql`coalesce(${firstClassCandidate.createdAt}, ${nativeCandidate.createdAt})`;

  const legacyCandidate = db
    .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, status: heartbeatRuns.status })
    .from(heartbeatRuns)
    .where(and(
      sql`${ownerRun.id} is null`,
      eq(heartbeatRuns.companyId, companyId),
      isNull(heartbeatRuns.nativeIssueId),
      isNull(heartbeatRuns.issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${requestedIssueId}`,
      sql`${heartbeatRuns.createdAt} >= coalesce(${bestPriorCreatedAt}, '-infinity'::timestamptz)`,
      sql`(${bestPriorId} is null or (${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${bestPriorCreatedAt}, ${bestPriorId}))`,
      taskAttemptCondition(),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .as("legacy_interruption_run");

  const selectedRunId = sql<string>`coalesce(${ownerRun.id}, ${legacyCandidate.id}, ${firstClassCandidate.id}, ${nativeCandidate.id})`;
  const selectedRunStatus = sql<string>`coalesce(${ownerRun.status}, ${legacyCandidate.status}, ${firstClassCandidate.status}, ${nativeCandidate.status})`;
  const activeSelectedRunId = sql<string | null>`case when ${requestedIsActive} then ${selectedRunId} else null end`;

  const needsResultJson = sql`(${heartbeatRuns.id} is not null and (${heartbeatRuns.status} in ('failed', 'cancelled', 'timed_out', 'interrupted', 'scheduled_retry') or ${heartbeatRuns.livenessState} = 'blocked'))`;
  const rjTable = sql`jsonb_to_record(case when ${needsResultJson} and jsonb_typeof(${heartbeatRuns.resultJson}) = 'object' then ${heartbeatRuns.resultJson} else null end) as rj(
    "cancellation" jsonb,
    "executionCancellation" jsonb,
    "configurationIncomplete" jsonb,
    "claudeCodeEngine" jsonb,
    "requiredClaudeCodeVersion" jsonb,
    "detectedClaudeCodeVersion" jsonb,
    "stopReason" jsonb,
    "timeoutSource" jsonb,
    "timeoutFired" jsonb,
    "projectAccessDenied" jsonb,
    "cancelledByActorType" jsonb,
    "cancelledByUserId" jsonb,
    "queuedCommentInterruptQueueId" jsonb,
    "nativeCancellation" jsonb,
    "providerFailure" jsonb,
    "setupCommandFailure" jsonb,
    "workspaceRestoreFailure" jsonb,
    "workspaceRestoreRecovery" jsonb
  )`;
  const rjCol = (name: string) => sql.raw(`"rj"."${name}"`);

  const predNeedsProvider = sql`${heartbeatRuns.status} = 'scheduled_retry' and ${rjCol("providerFailure")} is null and ${predecessorRun.id} is not null`;
  const predNeedsSetup = sql`${heartbeatRuns.status} = 'scheduled_retry' and ${rjCol("setupCommandFailure")} is null and ${predecessorRun.id} is not null and ${predecessorRun.errorCode} = 'setup_failed'`;
  const predRjTable = sql`jsonb_to_record(case when (${predNeedsProvider} or ${predNeedsSetup}) and jsonb_typeof(${predecessorRun.resultJson}) = 'object' then ${predecessorRun.resultJson} else null end) as pred_rj(
    "providerFailure" jsonb,
    "setupCommandFailure" jsonb
  )`;

  const agentBlockerDecision = db
    .select({ runId: statusDecisions.runId })
    .from(statusDecisions)
    .where(and(
      requestedIsBlocked,
      sql`${reqIssue.id} is not null`,
      sql`${heartbeatRuns.id} is not null`,
      sql`${heartbeatRuns.status} = 'succeeded'`,
      eq(statusDecisions.companyId, heartbeatRuns.companyId),
      eq(statusDecisions.issueId, reqIssue.id),
      eq(statusDecisions.runId, heartbeatRuns.id),
      eq(statusDecisions.reasonCode, NATIVE_AGENT_BLOCKER_HANDOFF_CODE),
      sql`${statusDecisions.applicationState} = 'applied'`,
    ))
    .limit(1)
    .as("agent_blocker_decision");

  const liveOwnerStop = db
    .select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions)
    .where(and(
      sql`${heartbeatRuns.id} is not null`,
      sql`${heartbeatRuns.status} in ('running', 'queued')`,
      sql`${reqIssue.id} is not null`,
      eq(issueRecoveryActions.companyId, heartbeatRuns.companyId),
      eq(issueRecoveryActions.sourceIssueId, reqIssue.id),
      sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
      sql`${issueRecoveryActions.cause} = 'native_workspace_finalization_owner_unverified'`,
      sql`${issueRecoveryActions.ownerType} = 'board'`,
      sql`${issueRecoveryActions.evidence}->>'runId' = ${heartbeatRuns.id}::text`,
      sql`${issueRecoveryActions.evidence}->'workspaceOwnerStop' is null`,
      sql`coalesce(${issueRecoveryActions.evidence}#>>'{workspaceOwnerRecovery,state}', '') <> 'resuming'`,
    ))
    .limit(1)
    .as("live_owner_stop");

  return db
    .select({
      issueId: requestedIssueId,
      id: selectedRunId,
      status: selectedRunStatus,
      createdAt: heartbeatRuns.createdAt,
      finishedAt: heartbeatRuns.finishedAt,
      agentId: heartbeatRuns.agentId,
      companyId: heartbeatRuns.companyId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      runtimeMode: sql<string | undefined>`${heartbeatRuns.runtimeMode}`.mapWith((value) => (value == null ? undefined : String(value))),
      startedAt: heartbeatRuns.startedAt,
      processPid: heartbeatRuns.processPid,
      processGroupId: heartbeatRuns.processGroupId,
      error: sql<string | null>`case when ${heartbeatRuns.errorCode} = 'setup_failed'
        and ${heartbeatRuns.error} = 'Project is outside this low-trust boundary.'
        or ${heartbeatRuns.errorCode} = 'workspace_validation_failed'
        -- A setup command failure recorded before setupCommandFailure existed: only its fixed message shape.
        or ${heartbeatRuns.errorCode} = 'setup_failed'
          and ${heartbeatRuns.error} ~ '^(Execution workspace provision|Workspace seed|Runtime provision) command "'
        then ${heartbeatRuns.error}
        when ${heartbeatRuns.errorCode} = 'claude_cli_version_incompatible'
          and ${heartbeatRuns.error} like ${`%${LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER}%`}
          then ${LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER}
        else null end`,
      errorCode: heartbeatRuns.errorCode,
      claudeExecutionPolicy: sql<unknown>`case when ${heartbeatRuns.errorCode} = 'claude_cli_version_incompatible'
        then ${heartbeatRuns.contextSnapshot}->'executionPolicy' end`,
      livenessState: heartbeatRuns.livenessState,
      scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
      // The model this run asked the provider for; configuration, not provider text.
      // Saved fields only, so quarantines written by earlier releases read the same.
      completedTurnCleanup: sql<boolean>`case when ${heartbeatRuns.runtimeMode} = 'native' and ${heartbeatRuns.status} = 'failed'
        and ${heartbeatRuns.errorCode} = ${NATIVE_SESSION_CLEANUP_QUARANTINED}
        then coalesce(${heartbeatRuns.runnerProfileJson}#>>'{sessionCheckpoint,identity,runId}' = ${heartbeatRuns.id}::text
          and ${heartbeatRuns.runnerProfileJson}#>>'{sessionCheckpoint,terminal,turnTerminalState}' = 'completed'
          and coalesce(jsonb_typeof(${heartbeatRuns.runnerProfileJson}#>'{sessionCheckpoint,activeTurnId}'), 'null') = 'null', false)
        else false end`,
      rejectedModel: sql<string | null>`case when ${heartbeatRuns.errorCode} = 'native_provider_model_rejected'
        then ${boundedJsonString(sql`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'provider'->'model'`, 200)} end`,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      environmentProviderWaitName: sql<string | null>`case when ${heartbeatRuns.scheduledRetryReason} = ${ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON}
        then ${boundedJsonString(sql`${heartbeatRuns.contextSnapshot}->${ENVIRONMENT_PROVIDER_WAIT_KEY}->'environmentName'`, 200)} end`,
      // Candidate only: the coordinator also pushes nextAttemptAt forward while
      // it defers an ineligible run. The scheduler's own admission check in Wave 2
      // decides whether this resume is real.
      nativeResumeAt: sql<Date | null>`case when ${heartbeatRuns.runtimeMode} = 'native' and ${heartbeatRuns.status} = 'failed'
        and ${nrf.runId} is not null and ${nrf.resultId} is null and ${nrf.phase} = 'retryable_failure'
        then case when ${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null
          and ${heartbeatRuns.runnerProfileJson}->'legacyWorkspaceRecoveryMigration' is null
          then ${nrf.nextAttemptAt} end end`.mapWith((value) => (value == null ? null : new Date(value))),
      nativeFailedAt: sql<Date | null>`case when ${nrf.phase} = 'terminal_failure' then ${nrf.updatedAt} end`
        .mapWith((value) => (value == null ? null : new Date(value))),
      providerRecoveryAt: sql<Date | null>`case when ${heartbeatRuns.runtimeMode} = 'native' and ${heartbeatRuns.status} = 'failed'
        and ${nrf.phase} = 'terminal_failure' and ${nrf.failureCode} = 'native_provider_terminal_failed'
        and ${nrf.resultId} is null and ${nrf.leaseOwner} is null
        and coalesce(${nrf.failureDetail}->>'successorRunId', '') = ''
        then ${nrf.updatedAt} end`.mapWith((value) => (value == null ? null : new Date(value))),
      nativeFinalizationRetry: exhaustedNativeFinalizationJoinedSql(nrf),
      nativeFinalizationRetryPending: savedResultRetryPendingJoinedSql(nrf),
      // The run whose resultJson supplied providerFailure. A scheduled retry
      // shows its predecessor's reason, so redaction must use that run's registry.
      providerFailureRunId: sql<string>`case when ${heartbeatRuns.status} = 'scheduled_retry' and ${heartbeatRuns.retryOfRunId} is not null
        and ${rjCol("providerFailure")} is null
        then ${heartbeatRuns.retryOfRunId} else ${selectedRunId} end`,
      // The run whose resultJson supplied setupCommandFailure (a scheduled retry shows its predecessor's).
      setupFailureRunId: sql<string>`case when ${heartbeatRuns.status} = 'scheduled_retry' and ${heartbeatRuns.retryOfRunId} is not null
        and ${rjCol("setupCommandFailure")} is null
        then ${heartbeatRuns.retryOfRunId} else ${selectedRunId} end`,
      agentBlockerHandoff: sql<boolean>`${agentBlockerDecision.runId} is not null`,
      liveOwnerStopRequired: sql<boolean>`${liveOwnerStop.id} is not null`,
      redactionRegistry: sql<unknown>`case when ${needsResultJson}
        then ${heartbeatRuns.contextSnapshot}->'paperclipSecretRedactions'
        else null end`,
      predecessorRedactionRegistry: sql<unknown>`case when (${predNeedsProvider} or ${predNeedsSetup})
        then ${predecessorRun.contextSnapshot}->'paperclipSecretRedactions'
        else null end`,
      resultJson: sql<Record<string, unknown>>`case when ${needsResultJson} then ${runStopPresentationFieldsJson(rjCol("cancellation"), rjCol("executionCancellation"))} || jsonb_build_object(
        'configurationIncomplete', ${rjCol("configurationIncomplete")},
        'claudeCodeEngine', ${boundedJsonString(rjCol("claudeCodeEngine"), 3)},
        'requiredClaudeCodeVersion', ${boundedJsonString(rjCol("requiredClaudeCodeVersion"), 32)},
        'detectedClaudeCodeVersion', ${boundedJsonString(rjCol("detectedClaudeCodeVersion"), 32)},
        'stopReason', ${boundedJsonString(rjCol("stopReason"), 80)},
        'timeoutSource', ${boundedJsonString(rjCol("timeoutSource"), 80)},
        'timeoutFired', coalesce(${rjCol("timeoutFired")} = 'true'::jsonb, false),
        'projectAccessDenied', ${rjCol("projectAccessDenied")},
        'cancelledByActorType', ${boundedJsonString(rjCol("cancelledByActorType"), 32)},
        'cancelledByUserId', ${boundedJsonString(rjCol("cancelledByUserId"), 160)},
        'queuedCommentInterruptQueueId', ${boundedJsonString(rjCol("queuedCommentInterruptQueueId"), 160)},
        'nativeCancellation', jsonb_build_object(
          'schema', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'schema'`, 64)},
          'runId', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'runId'`, 160)},
          'companyId', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'companyId'`, 160)},
          'issueId', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'issueId'`, 160)},
          'scope', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'scope'`, 32)},
          'reasonCode', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'reasonCode'`, 64)},
          'dispatchState', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'dispatchState'`, 32)},
          'dispatched', coalesce(${rjCol("nativeCancellation")}->'dispatched' = 'true'::jsonb, false),
          'intentAuditId', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'intentAuditId'`, 160)},
          'acknowledgementAuditId', ${boundedJsonString(sql`${rjCol("nativeCancellation")}->'acknowledgementAuditId'`, 160)}),
        'providerFailure', coalesce(${rjCol("providerFailure")}, case when ${predNeedsProvider} then "pred_rj"."providerFailure" end),
        'setupCommandFailure', coalesce(${rjCol("setupCommandFailure")}, case when ${predNeedsSetup} then "pred_rj"."setupCommandFailure" end),
        'workspaceRestoreFailure', ${rjCol("workspaceRestoreFailure")},
        'workspaceRestoreRecovery', ${rjCol("workspaceRestoreRecovery")}
      ) else '{}'::jsonb end`.as("result_json"),
    })
    .from(requested)
    .leftJoin(reqIssue, and(eq(reqIssue.companyId, companyId), eq(reqIssue.id, requestedUuid)))
    .leftJoin(
      ownerRun,
      and(
        eq(ownerRun.companyId, companyId),
        eq(ownerRun.id, reqIssue.executionRunId),
        sql`${ownerRun.status} in ('queued', 'running')`,
        ownerMatchesIssue,
        taskAttemptCondition({
          status: sql`${ownerRun.status}`,
          startedAt: sql`${ownerRun.startedAt}`,
          errorCode: sql`${ownerRun.errorCode}`,
        }),
      ),
    )
    .leftJoinLateral(nativeCandidate, sql`true`)
    .leftJoinLateral(firstClassCandidate, sql`true`)
    .leftJoinLateral(legacyCandidate, sql`true`)
    .leftJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.id, activeSelectedRunId),
      ),
    )
    .leftJoin(
      nrf,
      and(
        sql`${heartbeatRuns.id} is not null`,
        sql`${heartbeatRuns.runtimeMode} = 'native'`,
        sql`${heartbeatRuns.status} not in ('running', 'queued')`,
        eq(nrf.companyId, heartbeatRuns.companyId),
        eq(nrf.runId, heartbeatRuns.id),
      ),
    )
    .leftJoin(
      predecessorRun,
      and(
        sql`${heartbeatRuns.id} is not null`,
        sql`${heartbeatRuns.status} = 'scheduled_retry'`,
        sql`${heartbeatRuns.retryOfRunId} is not null`,
        eq(predecessorRun.companyId, heartbeatRuns.companyId),
        eq(predecessorRun.id, heartbeatRuns.retryOfRunId),
      ),
    )
    .leftJoin(sql`lateral ${rjTable}`, sql`true`)
    .leftJoin(sql`lateral ${predRjTable}`, sql`true`)
    .leftJoinLateral(agentBlockerDecision, sql`true`)
    .leftJoinLateral(liveOwnerStop, sql`true`)
    .where(sql`${selectedRunId} is not null`)
    .orderBy(requestedIssueId);
}

export type ActiveInterruptionContextAndGates = {
  agentRows: Array<{ id: string; status: string; pauseReason: string | null; adapterType: string }>;
  projectRows: Array<{ id: string; pausedAt: Date | null; pauseReason: string | null }>;
  pausedIssueIds: string[];
  approvalIssueIds: string[];
  questionIssueIds: string[];
  company: { status: string; pauseReason: string | null } | null;
};

export async function loadActiveInterruptionContextAndGates(
  db: Db,
  companyId: string,
  params: {
    activeIds: readonly string[];
    agentIds: readonly string[];
    projectIds: readonly string[];
  },
): Promise<ActiveInterruptionContextAndGates> {
  if (!params.activeIds.length) {
    return {
      agentRows: [],
      projectRows: [],
      pausedIssueIds: [],
      approvalIssueIds: [],
      questionIssueIds: [],
      company: null,
    };
  }
  const agentsSubquery = params.agentIds.length
    ? sql<Array<{ id: string; status: string; pauseReason: string | null; adapterType: string }>>`coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', "agents"."id",
          'status', "agents"."status",
          'pauseReason', "agents"."pause_reason",
          'adapterType', "agents"."adapter_type"
        ))
        from "agents"
        where "agents"."company_id" = "companies"."id"
          and "agents"."id" = any(${sql.param([...params.agentIds])}::uuid[])
      ), '[]'::jsonb)`
    : sql<Array<{ id: string; status: string; pauseReason: string | null; adapterType: string }>>`'[]'::jsonb`;

  const projectsSubquery = params.projectIds.length
    ? sql<Array<{ id: string; pausedAt: string | null; pauseReason: string | null }>>`coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', "projects"."id",
          'pausedAt', "projects"."paused_at",
          'pauseReason', "projects"."pause_reason"
        ))
        from "projects"
        where "projects"."company_id" = "companies"."id"
          and "projects"."id" = any(${sql.param([...params.projectIds])}::uuid[])
      ), '[]'::jsonb)`
    : sql<Array<{ id: string; pausedAt: string | null; pauseReason: string | null }>>`'[]'::jsonb`;

  const activeIdsParam = sql.param([...params.activeIds]);

  const [row] = await db
    .select({
      companyStatus: companies.status,
      companyPauseReason: companies.pauseReason,
      agentRows: agentsSubquery,
      projectRows: projectsSubquery,
      pausedIssueIds: sql<string[]>`coalesce((
        select jsonb_agg("issue_tree_hold_members"."issue_id")
        from "issue_tree_hold_members"
        inner join "issue_tree_holds"
          on "issue_tree_holds"."company_id" = "issue_tree_hold_members"."company_id"
          and "issue_tree_holds"."id" = "issue_tree_hold_members"."hold_id"
        where "issue_tree_hold_members"."company_id" = "companies"."id"
          and "issue_tree_hold_members"."issue_id" = any(${activeIdsParam}::uuid[])
          and "issue_tree_holds"."status" = 'active'
          and "issue_tree_holds"."mode" = 'pause'
      ), '[]'::jsonb)`,
      approvalIssueIds: sql<string[]>`coalesce((
        select jsonb_agg("issue_approvals"."issue_id")
        from "issue_approvals"
        inner join "approvals"
          on "approvals"."company_id" = "issue_approvals"."company_id"
          and "approvals"."id" = "issue_approvals"."approval_id"
        where "issue_approvals"."company_id" = "companies"."id"
          and "issue_approvals"."issue_id" = any(${activeIdsParam}::uuid[])
          and "approvals"."status" in ('pending', 'revision_requested')
      ), '[]'::jsonb)`,
      questionIssueIds: sql<string[]>`coalesce((
        select jsonb_agg(distinct "issue_thread_interactions"."issue_id")
        from "issue_thread_interactions"
        where "issue_thread_interactions"."company_id" = "companies"."id"
          and "issue_thread_interactions"."issue_id" = any(${activeIdsParam}::uuid[])
          and "issue_thread_interactions"."kind" = 'ask_user_questions'
          and "issue_thread_interactions"."status" = 'pending'
          and ${activeIssueInteractionCondition()}
      ), '[]'::jsonb)`,
    })
    .from(companies)
    .where(eq(companies.id, companyId));

  if (!row) {
    return {
      agentRows: [],
      projectRows: [],
      pausedIssueIds: [],
      approvalIssueIds: [],
      questionIssueIds: [],
      company: null,
    };
  }
  return {
    agentRows: Array.isArray(row.agentRows) ? row.agentRows : [],
    projectRows: Array.isArray(row.projectRows)
      ? row.projectRows.map((project) => ({
          id: project.id,
          pausedAt: project.pausedAt ? new Date(project.pausedAt) : null,
          pauseReason: project.pauseReason,
        }))
      : [],
    pausedIssueIds: Array.isArray(row.pausedIssueIds) ? row.pausedIssueIds : [],
    approvalIssueIds: Array.isArray(row.approvalIssueIds) ? row.approvalIssueIds : [],
    questionIssueIds: Array.isArray(row.questionIssueIds) ? row.questionIssueIds : [],
    company: { status: row.companyStatus, pauseReason: row.companyPauseReason },
  };
}

export async function loadAdmissionWaits(
  db: Db,
  companyId: string,
  startingIssueIdsWithoutRun: readonly string[],
  wakeIssue: SQL<string>,
  reasonSql: SQL<string | null>,
) {
  if (!startingIssueIdsWithoutRun.length) return [];
  return db
    .selectDistinctOn([wakeIssue], {
      issueId: wakeIssue,
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      reason: reasonSql,
      agentId: agentWakeupRequests.agentId,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(wakeIssue, [...startingIssueIdsWithoutRun]),
    ))
    .orderBy(wakeIssue, desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id));
}

export type RetryDependencies = {
  count: number;
  blocked: boolean;
  cancelled: boolean;
  savingFilesOnly: boolean;
};

export type BatchedRecoveryActionRow = {
  sourceIssueId: string;
  status: string;
  cause: string;
  ownerType: string;
  ownerUserId: string | null;
  updatedAt: Date;
  runId: string | null;
  sourceRunId: string | null;
  continuationDelivery: string | null;
  continuationRunId: string | null;
  hasSystemRecovery: boolean;
  systemRecovery: unknown;
  systemRecoveryState: string | null;
  systemRecoveryActiveAt: unknown;
  hasReplayBlocked: boolean;
  hasFreshContinuation: boolean;
  hasFreshSettlement: boolean;
  hasFreshCheck: boolean;
  freshSchema: string | null;
  freshRecordedAt: string | null;
  hasExecutionReconciliation: boolean;
  reconciledRunId: string | null;
  checkKind: string | null;
  nextCheckAt: string | null;
  hasOwnerGoneOrExplicit: boolean;
  hasWorkspaceOwnerStop: boolean;
  workspaceOwnerRecoveryState: string | null;
  workspaceRestoreFailure: string | null;
  workspaceRestoreRecoverySchema: string | null;
};

const RECONCILIATION_CAUSE_SET: ReadonlySet<string> = new Set<string>(EXECUTION_RECONCILIATION_CAUSES);
const SYSTEM_RECOVERY_ACTIVE_STATES: ReadonlySet<string> = new Set(["scheduled", "running", "awaiting_evidence"]);
const SYSTEM_RECOVERY_TERMINAL_STATES: ReadonlySet<string> = new Set(["complete", "exhausted"]);

export async function loadBatchedRecoveryActions(
  db: Db,
  companyId: string,
  params: {
    runPairs: ReadonlyArray<{ issueId: string; runId: string }>;
    restoreHoldIssueIds: readonly string[];
    unfinishedPairs: ReadonlyArray<{ issueId: string; runId: string }>;
    queuedContinuationPairs: ReadonlyArray<{ issueId: string; runId: string }>;
  },
): Promise<BatchedRecoveryActionRow[]> {
  const branches = [];

  if (params.runPairs.length) {
    const pairIssueIds = [...new Set(params.runPairs.map((pair) => pair.issueId))];
    const pairRunIds = [...new Set(params.runPairs.map((pair) => pair.runId))];
    branches.push(
      db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, pairIssueIds),
          inArray(sql<string>`(${issueRecoveryActions.evidence}->>'runId')`, pairRunIds),
        )),
    );
  }

  if (params.restoreHoldIssueIds.length) {
    branches.push(
      db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, [...params.restoreHoldIssueIds]),
          restoreHoldCandidateSql(),
        )),
    );
  }

  if (params.unfinishedPairs.length) {
    const unfinishedIssueIds = [...new Set(params.unfinishedPairs.map((pair) => pair.issueId))];
    const unfinishedRunIds = [...new Set(params.unfinishedPairs.map((pair) => pair.runId))];
    branches.push(
      db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, unfinishedIssueIds),
          sql`${issueRecoveryActions.evidence}->>'runId' is null`,
          inArray(sql<string>`${issueRecoveryActions.evidence}->>'sourceRunId'`, unfinishedRunIds),
        )),
    );
  }

  if (params.queuedContinuationPairs.length) {
    const queuedIssueIds = [...new Set(params.queuedContinuationPairs.map((pair) => pair.issueId))];
    const queuedRunIds = [...new Set(params.queuedContinuationPairs.map((pair) => pair.runId))];
    branches.push(
      db
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, queuedIssueIds),
          inArray(sql<string>`${issueRecoveryActions.evidence}->>'continuationRunId'`, queuedRunIds),
        )),
    );
  }

  if (!branches.length) return [];

  const matchedQuery = branches.length === 1
    ? branches[0]!
    : union(branches[0]!, branches[1]!, ...branches.slice(2));
  const matched = db.$with("matched_recovery_actions").as(matchedQuery);

  return db
    .with(matched)
    .select({
      sourceIssueId: issueRecoveryActions.sourceIssueId,
      status: issueRecoveryActions.status,
      cause: issueRecoveryActions.cause,
      ownerType: issueRecoveryActions.ownerType,
      ownerUserId: issueRecoveryActions.ownerUserId,
      updatedAt: issueRecoveryActions.updatedAt,
      runId: sql<string | null>`${issueRecoveryActions.evidence}->>'runId'`,
      sourceRunId: sql<string | null>`${issueRecoveryActions.evidence}->>'sourceRunId'`,
      continuationDelivery: sql<string | null>`${issueRecoveryActions.evidence}->>'continuationDelivery'`,
      continuationRunId: sql<string | null>`${issueRecoveryActions.evidence}->>'continuationRunId'`,
      hasSystemRecovery: sql<boolean>`${issueRecoveryActions.evidence} ? 'systemRecovery'`,
      systemRecovery: sql<unknown>`${issueRecoveryActions.evidence}->'systemRecovery'`,
      systemRecoveryState: sql<string | null>`${issueRecoveryActions.evidence}#>>'{systemRecovery,state}'`,
      systemRecoveryActiveAt: sql<unknown>`${issueRecoveryActions.evidence}->'systemRecoveryActiveAt'`,
      hasReplayBlocked: sql<boolean>`coalesce(${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked', false)`,
      hasFreshContinuation: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuation'`,
      hasFreshSettlement: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuationSettlement'`,
      hasFreshCheck: sql<boolean>`${issueRecoveryActions.evidence} ? 'freshContinuationCheck'`,
      freshSchema: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,schema}'`,
      freshRecordedAt: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}'`,
      hasExecutionReconciliation: sql<boolean>`${issueRecoveryActions.evidence} ? 'executionReconciliation'`,
      reconciledRunId: sql<string | null>`${issueRecoveryActions.evidence}#>>'{executionReconciliation,runId}'`,
      checkKind: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuationCheck,kind}'`,
      nextCheckAt: sql<string | null>`${issueRecoveryActions.evidence}#>>'{freshContinuationCheck,nextCheckAt}'`,
      hasOwnerGoneOrExplicit: sql<boolean>`${issueRecoveryActions.evidence} ?| array['ownerGoneAttestation', 'explicitUserContinuation']`,
      hasWorkspaceOwnerStop: sql<boolean>`${issueRecoveryActions.evidence}->'workspaceOwnerStop' is not null`,
      workspaceOwnerRecoveryState: sql<string | null>`${issueRecoveryActions.evidence}#>>'{workspaceOwnerRecovery,state}'`,
      workspaceRestoreFailure: sql<string | null>`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure'`,
      workspaceRestoreRecoverySchema: sql<string | null>`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema'`,
    })
    .from(matched)
    .innerJoin(
      issueRecoveryActions,
      and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.id, matched.id),
      ),
    )
    .orderBy(issueRecoveryActions.sourceIssueId, desc(issueRecoveryActions.createdAt));
}

export function deriveRecoveryActionViews(params: {
  recoveryRows: readonly BatchedRecoveryActionRow[];
  runIds: readonly string[];
  recoveringRunIds: readonly string[];
  queuedContinuationIds: readonly string[];
  unfinishedRuns: ReadonlyArray<{
    issueId: string;
    id: string;
    agentId: string;
    finishedAt: Date | null;
    assigneeAgentId: string | null;
  }>;
  approvalsSet: ReadonlySet<string>;
  questionsSet: ReadonlySet<string>;
  retryWaitSourceRunByIssue: ReadonlyMap<string, string | null | undefined>;
}) {
  const {
    recoveryRows,
    runIds,
    recoveringRunIds,
    queuedContinuationIds,
    unfinishedRuns,
    approvalsSet,
    questionsSet,
    retryWaitSourceRunByIssue,
  } = params;
  const runIdSet = new Set(runIds);
  const recoveringRunIdSet = new Set(recoveringRunIds);
  const queuedContinuationIdSet = new Set(queuedContinuationIds);

  const actionMap = new Map<string, Pick<typeof issueRecoveryActions.$inferSelect, "updatedAt" | "evidence">>();
  for (const row of recoveryRows) {
    if (!row.hasSystemRecovery || !row.runId || !runIdSet.has(row.runId)) continue;
    if (!actionMap.has(row.sourceIssueId)) {
      actionMap.set(row.sourceIssueId, {
        updatedAt: row.updatedAt,
        evidence: {
          systemRecovery: row.systemRecovery,
          ...(row.systemRecoveryActiveAt !== null ? { systemRecoveryActiveAt: row.systemRecoveryActiveAt } : {}),
        },
      });
    }
  }

  const freshRows = recoveryRows
    .filter((row) => row.runId && runIdSet.has(row.runId) && (row.hasFreshSettlement || row.hasFreshCheck))
    .map((row) => ({
      issueId: row.sourceIssueId,
      runId: row.runId!,
      delivery: row.continuationDelivery,
      recorded: row.hasFreshContinuation,
      status: row.status,
      schema: row.freshSchema,
      recordedAt: row.freshRecordedAt,
      reconciledRunId: row.reconciledRunId,
      checkKind: row.checkKind,
      nextCheckAt: row.nextCheckAt,
    }));

  const dispositionRows = recoveryRows
    .filter((row) =>
      row.runId && runIdSet.has(row.runId)
      && (row.status === "active" || row.status === "escalated")
      && row.ownerType === "system"
      && RECONCILIATION_CAUSE_SET.has(row.cause)
      && row.ownerUserId === null
      && !row.hasSystemRecovery
      && !row.hasExecutionReconciliation
      && !row.hasFreshContinuation
      && !row.hasFreshCheck
      && !row.hasOwnerGoneOrExplicit,
    )
    .map((row) => ({ issueId: row.sourceIssueId, runId: row.runId!, updatedAt: row.updatedAt }));

  const handedToPerson = new Set(
    recoveringRunIdSet.size === 0
      ? []
      : recoveryRows
          .filter((row) =>
            row.runId && recoveringRunIdSet.has(row.runId)
            && (row.hasOwnerGoneOrExplicit
              || !["exact_recovery_pending", "backoff"].includes(row.checkKind ?? "exact_recovery_pending")),
          )
          .map((row) => row.sourceIssueId),
  );

  const waitingContinuationRunIds = new Set(
    queuedContinuationIdSet.size === 0
      ? []
      : recoveryRows
          .filter((row) =>
            row.hasFreshContinuation
            && row.continuationDelivery === "delivered"
            && row.continuationRunId && queuedContinuationIdSet.has(row.continuationRunId),
          )
          .map((row) => row.continuationRunId!),
  );

  const ownerStopRequired = new Set(
    recoveryRows
      .filter((row) =>
        row.cause === "native_workspace_finalization_owner_unverified"
        && row.ownerType === "board"
        && (row.status === "active" || row.status === "escalated")
        && row.runId && runIdSet.has(row.runId)
        && !row.hasWorkspaceOwnerStop
        && (row.workspaceOwnerRecoveryState ?? "") !== "resuming",
      )
      .map((row) => `${row.sourceIssueId}:${row.runId}`),
  );

  const recoveryRowsByIssue = new Map<string, BatchedRecoveryActionRow[]>();
  for (const row of recoveryRows) {
    const list = recoveryRowsByIssue.get(row.sourceIssueId);
    if (list) list.push(row);
    else recoveryRowsByIssue.set(row.sourceIssueId, [row]);
  }
  const continuationCandidateRuns = unfinishedRuns.filter((run) =>
    run.finishedAt !== null
    && run.assigneeAgentId !== null
    && run.agentId === run.assigneeAgentId
    && !approvalsSet.has(run.issueId)
    && !questionsSet.has(run.issueId)
    && retryWaitSourceRunByIssue.get(run.issueId) !== run.id
    && (recoveryRowsByIssue.get(run.issueId) ?? []).some((row) =>
      (row.runId ?? row.sourceRunId) === run.id
      && RECONCILIATION_CAUSE_SET.has(row.cause)
      && row.ownerUserId === null
      && !row.hasExecutionReconciliation
      && !row.hasFreshContinuation
      && (row.checkKind ?? "exact_recovery_pending") === "exact_recovery_pending"
      && (row.hasReplayBlocked
        || ((row.status === "active" || row.status === "escalated")
          && row.systemRecoveryState !== null
          && SYSTEM_RECOVERY_TERMINAL_STATES.has(row.systemRecoveryState))
        || (row.systemRecoveryState !== null && SYSTEM_RECOVERY_ACTIVE_STATES.has(row.systemRecoveryState))),
    ),
  );

  const restoreHoldCandidateIssueIds = new Set(
    recoveryRows
      .filter((row) => isRestoreHoldCandidateRecoveryAction(row))
      .map((row) => row.sourceIssueId),
  );

  const unreconciledHoldRunKeys = new Set(
    recoveryRows
      .filter((row) => {
        const targetRunId = row.runId ?? row.sourceRunId;
        if (!targetRunId || !runIdSet.has(targetRunId)) return false;
        if (row.hasExecutionReconciliation) return false;
        if (row.status !== "active" && row.status !== "escalated" && !row.hasReplayBlocked) return false;
        const aiOwnedCause =
          row.cause === "configuration_incomplete"
          || row.cause === "stranded_assigned_issue"
          || row.cause === "native_provider_terminal_failed"
          || isAiAuthenticationFailure(row.cause);
        return row.hasReplayBlocked || !aiOwnedCause;
      })
      .map((row) => `${row.sourceIssueId}:${row.runId ?? row.sourceRunId}`),
  );

  return {
    actionMap,
    freshRows,
    dispositionRows,
    handedToPerson,
    waitingContinuationRunIds,
    ownerStopRequired,
    continuationCandidateRuns,
    restoreHoldCandidateIssueIds,
    unreconciledHoldRunKeys,
  };
}

export async function filterAdmittedNativeResumes(params: {
  db: Db;
  companyId: string;
  resumeCandidates: Array<{ id: string; nativeResumeAt: Date | null }>;
  awaitsExactRemoteResume: (
    issue: Pick<typeof issues.$inferSelect, "status" | "executionRunId">,
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "processPid" | "processGroupId">,
    coordinator: Pick<typeof nativeRunFinalizations.$inferSelect, "failureDetail">,
  ) => boolean;
}): Promise<void> {
  const { db, companyId, resumeCandidates, awaitsExactRemoteResume } = params;
  if (!resumeCandidates.length) return;
  const { readNativeSessionResumptionAgent } = await import("./native-runtime/native-session-resumption-admission.js");
  const candidateIds = resumeCandidates.map((run) => run.id);
  const [fullRuns, coordinators] = await Promise.all([
    db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, candidateIds))),
    db.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, companyId),
      inArray(nativeRunFinalizations.runId, candidateIds),
    )),
  ]);
  const issueIds = [...new Set(fullRuns.flatMap((run) => (run.nativeIssueId ? [run.nativeIssueId] : [])))];
  const issueRows = issueIds.length
    ? await db.select().from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)))
    : [];
  const runById = new Map(fullRuns.map((run) => [run.id, run]));
  const coordinatorByRun = new Map(coordinators.map((row) => [row.runId, row]));
  const issueById = new Map(issueRows.map((row) => [row.id, row]));
  for (let start = 0; start < resumeCandidates.length; start += 4) {
    await Promise.all(resumeCandidates.slice(start, start + 4).map(async (candidate) => {
      const run = runById.get(candidate.id);
      const issue = run?.nativeIssueId ? issueById.get(run.nativeIssueId) : undefined;
      const coordinator = coordinatorByRun.get(candidate.id);
      const admitted = run && issue && coordinator
        && (awaitsExactRemoteResume(issue, run, coordinator)
          || await readNativeSessionResumptionAgent(db, { issue, run, coordinator }).catch(() => null));
      if (!admitted) candidate.nativeResumeAt = null;
    }));
  }
}

export async function clearUnheldDecisionWaits(
  db: Db,
  companyId: string,
  decisionWaits: Array<{
    id: string;
    issueId: string;
    requestedByActorId: string | null;
    sourceRunId: string | null;
    executionWaitReason: string | null;
  }>,
): Promise<void> {
  if (!decisionWaits.length) return;
  const { pendingContinuationDecisionWaits } = await import("./explicit-native-continuation.js");
  const held = await pendingContinuationDecisionWaits(
    db,
    companyId,
    decisionWaits.flatMap((wait) => (wait.requestedByActorId
      ? [{ id: wait.id, issueId: wait.issueId, actorId: wait.requestedByActorId, taskRetrySourceRunId: wait.sourceRunId }]
      : [])),
  );
  for (const wait of decisionWaits) {
    if (!held.has(wait.id)) wait.executionWaitReason = null;
  }
}

export async function loadRetryDependencyMap(
  db: Db,
  companyId: string,
  retryIssueIds: readonly string[],
): Promise<Map<string, RetryDependencies>> {
  const map = new Map<string, RetryDependencies>();
  if (!retryIssueIds.length) return map;
  const { issueService } = await import("./issues.js");
  const readiness = await issueService(db).listDependencyReadiness(companyId, [...retryIssueIds]);
  const blockerIds = [...new Set([...readiness.values()].flatMap((row) => row.unresolvedBlockerIssueIds))];
  const statusRows = blockerIds.length
    ? await db.select({ id: issues.id, status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, blockerIds)))
    : [];
  const statusById = new Map(statusRows.map((row) => [row.id, row.status]));
  for (const [waitingIssueId, row] of readiness) {
    const blockerList = [...new Set(row.unresolvedBlockerIssueIds)];
    if (!blockerList.length) continue;
    const statuses = blockerList.map((id) => statusById.get(id));
    const saving = new Set(row.pendingFinalizeBlockerIssueIds);
    map.set(waitingIssueId, {
      count: blockerList.length,
      blocked: statuses.includes("blocked"),
      cancelled: statuses.includes("cancelled"),
      savingFilesOnly: blockerList.every((id) => saving.has(id)),
    });
  }
  return map;
}

export async function loadWaitingOnBlockers(
  db: Db,
  companyId: string,
  settledIssueIds: readonly string[],
): Promise<Set<string>> {
  const set = new Set<string>();
  if (!settledIssueIds.length) return set;
  const { issueService } = await import("./issues.js");
  const readiness = await issueService(db).listDependencyReadiness(companyId, [...settledIssueIds]);
  for (const [waitingIssueId, row] of readiness) {
    if (row.unresolvedBlockerIssueIds.length) set.add(waitingIssueId);
  }
  return set;
}

export async function loadDeniedProjectAccess(
  db: Db,
  companyId: string,
  deniedIssues: ReadonlyArray<{ id: string; assigneeAgentId: string | null }>,
): Promise<{
  requirements: Map<string, { projectIds: string[]; available: boolean }>;
  currentAccess: Map<string, boolean>;
}> {
  const currentAccess = new Map<string, boolean>();
  if (!deniedIssues.length) {
    return { requirements: new Map(), currentAccess };
  }
  const requirements = await taskWorkspaceProjectRequirements(db, companyId, deniedIssues.map((issue) => issue.id));
  const deniedByAgent = new Map<string, Set<string>>();
  for (const issue of deniedIssues) {
    const reqIds = deniedByAgent.get(issue.assigneeAgentId!) ?? new Set<string>();
    for (const projectId of requirements.get(issue.id)?.projectIds ?? []) reqIds.add(projectId);
    if (reqIds.size) deniedByAgent.set(issue.assigneeAgentId!, reqIds);
  }
  const authorization = authorizationService(db);
  await Promise.all([...deniedByAgent].map(async ([agentId, reqIds]) => {
    const targetProjectIds = [...reqIds];
    const decisions = await authorization.decideReads(
      { type: "agent", agentId, companyId, source: "agent_key" },
      targetProjectIds.map((projectId) => ({ type: "project" as const, companyId, projectId })),
    );
    targetProjectIds.forEach((projectId, index) => currentAccess.set(`${agentId}:${projectId}`, decisions[index]?.allowed === true));
  }));
  return { requirements, currentAccess };
}

export async function loadInterruptWaits(
  db: Db,
  companyId: string,
  interruptQueueIds: readonly string[],
  wakeIssue: SQL<string>,
  queuedInterruptRequestedAt: SQL<string | null>,
) {
  if (!interruptQueueIds.length) return [];
  return db.select({
    issueId: wakeIssue,
    id: agentWakeupRequests.id,
    requestedAt: agentWakeupRequests.requestedAt,
    queuedInterruptRequestedAt,
  })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.id, [...interruptQueueIds]),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      sql`${agentWakeupRequests.payload}#>>'{queuedCommentInterrupt,actorId}' is not null`,
    ));
}

export async function loadPersonRequestedRunIds(
  db: Db,
  companyId: string,
  queuedContinuationIds: readonly string[],
): Promise<Set<string>> {
  if (!queuedContinuationIds.length) return new Set();
  const rows = await db.select({ runId: agentWakeupRequests.runId })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.runId, [...queuedContinuationIds]),
      sql`${agentWakeupRequests.requestedByActorType} = 'user'`,
    ));
  return new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])));
}

export async function loadAgentBlockerHandoffRunIds(
  db: Db,
  companyId: string,
  blockedSucceededEntries: ReadonlyArray<{ issueId: string; runId: string }>,
): Promise<Set<string>> {
  if (!blockedSucceededEntries.length) return new Set();
  const issueIds = [...new Set(blockedSucceededEntries.map((entry) => entry.issueId))];
  const runIds = [...new Set(blockedSucceededEntries.map((entry) => entry.runId))];
  const rows = await db.select({ runId: statusDecisions.runId })
    .from(statusDecisions)
    .where(and(
      eq(statusDecisions.companyId, companyId),
      inArray(statusDecisions.issueId, issueIds),
      inArray(statusDecisions.runId, runIds),
      eq(statusDecisions.reasonCode, NATIVE_AGENT_BLOCKER_HANDOFF_CODE),
      sql`${statusDecisions.applicationState} = 'applied'`,
    ));
  return new Set(rows.map((row) => row.runId));
}

export async function loadWaitingOnOpenSubtasks(
  db: Db,
  companyId: string,
  parentIds: readonly string[],
): Promise<Set<string>> {
  if (!parentIds.length) return new Set();
  const rows = await db.selectDistinct({ parentId: issues.parentId })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      inArray(issues.parentId, [...parentIds]),
      sql`${issues.status} not in ('done', 'cancelled')`,
    ));
  return new Set(rows.flatMap((row) => (row.parentId ? [row.parentId] : [])));
}

export function satisfiedConnectionIntentSql(
  table: Pick<typeof issueThreadInteractions, "kind" | "status" | "payload" | "result">,
  options?: {
    purpose?: "tool" | "channel" | "ai";
    excludeAgentSetup?: boolean;
  },
): SQL {
  const predicates: SQL[] = [
    eq(table.kind, "connection_intent"),
    or(
      eq(table.status, "accepted"),
      and(
        eq(table.status, "expired"),
        sql`${table.result}->>'outcome' = 'expired'`,
        sql`jsonb_typeof(${table.result}->'connectionId') = 'string'`,
        sql`length(${table.result}->>'connectionId') > 0`,
      ),
    )!,
  ];
  if (options?.purpose) {
    predicates.push(sql`${table.payload}->>'purpose' = ${options.purpose}`);
  }
  if (options?.excludeAgentSetup) {
    predicates.push(sql`coalesce(${table.payload}->>'agentSetup', '') <> 'true'`);
  }
  return and(...predicates)!;
}

export function hasUnfinishedRepairedAiRecovery(input: {
  runResultJson?: Record<string, unknown> | null;
  systemState?: string | null;
  restoreHoldCandidate?: boolean;
  hasUnreconciledExecutionHold?: boolean;
  settledDeliveryLeftTaskBlocked?: boolean;
  actionEvidence?: Record<string, unknown> | null;
}): boolean {
  const requiresWorkspaceRecovery =
    hasRequiredWorkspaceRecovery(input.runResultJson)
    || input.runResultJson?.workspaceRestoreFailure === "restore_unsafe_archive";
  if (input.systemState !== undefined && input.systemState !== null && input.systemState !== "complete") {
    return true;
  }
  if (requiresWorkspaceRecovery && input.systemState !== "complete") {
    return true;
  }
  if (input.restoreHoldCandidate || input.hasUnreconciledExecutionHold || input.settledDeliveryLeftTaskBlocked) {
    return true;
  }
  const evidence = input.actionEvidence;
  return Boolean(
    evidence && (
      evidence.workspaceFinalizationBlock
      || evidence.workspaceRestoreFailure
      || evidence.workspaceRestoreRecovery
      || evidence.workspaceRecovery
    ),
  );
}

export async function loadRepairedAiAuthRunKeys(
  db: Db,
  companyId: string,
  candidates: ReadonlyArray<{ issueId: string; runId: string }>,
): Promise<{ repairedRunKeys: Set<string>; settledDeliveredRunKeys: Set<string> }> {
  if (!candidates.length) {
    return { repairedRunKeys: new Set(), settledDeliveredRunKeys: new Set() };
  }
  const issueIds = [...new Set(candidates.map((entry) => entry.issueId))];
  const runIds = [...new Set(candidates.map((entry) => entry.runId))];
  const pendingInteraction = alias(issueThreadInteractions, "pending_ai_connection_intent");
  const rows = await db
    .select({
      issueId: issueThreadInteractions.issueId,
      sourceRunId: issueThreadInteractions.sourceRunId,
      deliveredAt: connectionIntentDeliveries.deliveredAt,
    })
    .from(issueThreadInteractions)
    .leftJoin(
      connectionIntentDeliveries,
      and(
        eq(connectionIntentDeliveries.companyId, issueThreadInteractions.companyId),
        eq(connectionIntentDeliveries.interactionId, issueThreadInteractions.id),
      ),
    )
    .where(and(
      eq(issueThreadInteractions.companyId, companyId),
      inArray(issueThreadInteractions.issueId, issueIds),
      inArray(issueThreadInteractions.sourceRunId, runIds),
      satisfiedConnectionIntentSql(issueThreadInteractions, { purpose: "ai", excludeAgentSetup: true }),
      notExists(
        db
          .select({ one: sql`1` })
          .from(pendingInteraction)
          .where(and(
            eq(pendingInteraction.companyId, issueThreadInteractions.companyId),
            eq(pendingInteraction.issueId, issueThreadInteractions.issueId),
            eq(pendingInteraction.sourceRunId, issueThreadInteractions.sourceRunId),
            eq(pendingInteraction.kind, "connection_intent"),
            eq(pendingInteraction.status, "pending"),
            sql`${pendingInteraction.payload}->>'purpose' = 'ai'`,
          )),
      ),
    ));
  const repairedRunKeys = new Set<string>();
  const settledDeliveredRunKeys = new Set<string>();
  for (const row of rows) {
    if (!row.sourceRunId) continue;
    const key = `${row.issueId}:${row.sourceRunId}`;
    repairedRunKeys.add(key);
    if (row.deliveredAt !== null) {
      settledDeliveredRunKeys.add(key);
    }
  }
  return { repairedRunKeys, settledDeliveredRunKeys };
}
