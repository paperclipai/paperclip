import { WORKSPACE_RESTORE_FAILURE_CODES } from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  index,
  integer,
  bigint,
  boolean,
  check,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { agents } from "./agents.js";
import { agentWakeupRequests } from "./agent_wakeup_requests.js";
import { issues } from "./issues.js";

// Literal allowlist shared by bounded projections and the matching partial index.
// Constants are quoted here so PostgreSQL can prove the index predicate even
// when callers use prepared statements.
export const workspaceRestoreFailureCodesSql = sql.join(
  WORKSPACE_RESTORE_FAILURE_CODES.map(code => sql.raw(`'${code.replaceAll("'", "''")}'`)),
  sql`, `,
);

export const heartbeatRuns = pgTable(
  "heartbeat_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    agentId: uuid("agent_id").notNull().references(() => agents.id),
    scopeKind: text("scope_kind")
      .$type<"company" | "issue">()
      .notNull()
      .default("company"),
    issueId: uuid("issue_id").references((): AnyPgColumn => issues.id, { onDelete: "set null" }),
    invocationSource: text("invocation_source").notNull().default("on_demand"),
    triggerDetail: text("trigger_detail"),
    status: text("status").notNull().default("queued"),
    responsibleUserId: text("responsible_user_id"),
    // The service validates the company/run boundary; avoid a cyclic schema import.
    activeIdentityContextId: uuid("active_identity_context_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Set only after provider execution settles; never a timeout on thinking.
    executionControlDeadlineAt: timestamp("execution_control_deadline_at", { withTimezone: true }),
    // Transactional delivery marker. Null on historical rows; publication never replays provider work.
    executionStatusDeliveryId: uuid("execution_status_delivery_id"),
    error: text("error"),
    wakeupRequestId: uuid("wakeup_request_id").references(() => agentWakeupRequests.id),
    exitCode: integer("exit_code"),
    signal: text("signal"),
    costAccountingPending: boolean("cost_accounting_pending").notNull().default(false),
    costAccountedAt: timestamp("cost_accounted_at", { withTimezone: true }),
    accountingProjectionVersion: text("accounting_projection_version"),
    accountingLastAttemptAt: timestamp("accounting_last_attempt_at", { withTimezone: true }),
    accountingLastError: text("accounting_last_error"),
    accountingAttemptCount: integer("accounting_attempt_count").notNull().default(0),
    usageJson: jsonb("usage_json").$type<Record<string, unknown>>(),
    resultJson: jsonb("result_json").$type<Record<string, unknown>>(),
    runtimeMode: text("runtime_mode").notNull().default("legacy"),
    runtimeModeResolverVersion: text("runtime_mode_resolver_version"),
    runtimeModeReason: text("runtime_mode_reason"),
    runtimeModeResolvedAt: timestamp("runtime_mode_resolved_at", { withTimezone: true }),
    runnerProfileJson: jsonb("runner_profile_json").$type<Record<string, unknown>>(),
    runnerInstanceId: uuid("runner_instance_id"),
    nativeSessionId: uuid("native_session_id"),
    nativeIssueId: uuid("native_issue_id"),
    driverKind: text("driver_kind"),
    driverVersion: text("driver_version"),
    completionContractId: uuid("completion_contract_id"),
    completionContractSha256: text("completion_contract_sha256"),
    nextEventSeq: bigint("next_event_seq", { mode: "number" }).notNull().default(1),
    // Per native source instance, the highest source sequence below which the
    // run stores every event: {"<source instance id>": <seq>}. The append that
    // reserves the sequence keeps it, so an in-order event needs no count of
    // the run's events. It is a lower bound: a missing or stale entry (rows
    // saved before it existed, or by a writer that does not keep it) makes the
    // next out-of-order append recount the source's events from the table.
    nativeSourceCursors: jsonb("native_source_cursors").$type<Record<string, number>>(),
    nativePhase: text("native_phase"),
    nativePhaseUpdatedAt: timestamp("native_phase_updated_at", { withTimezone: true }),
    sessionIdBefore: text("session_id_before"),
    sessionIdAfter: text("session_id_after"),
    logStore: text("log_store"),
    logRef: text("log_ref"),
    logBytes: bigint("log_bytes", { mode: "number" }),
    logSha256: text("log_sha256"),
    logCompressed: boolean("log_compressed").notNull().default(false),
    stdoutExcerpt: text("stdout_excerpt"),
    stderrExcerpt: text("stderr_excerpt"),
    errorCode: text("error_code"),
    externalRunId: text("external_run_id"),
    // Legacy controller lease. A PID alone is not an identity across containers.
    controllerBootId: uuid("controller_boot_id"),
    controllerLeaseExpiresAt: timestamp("controller_lease_expires_at", { withTimezone: true }),
    // Server process that claimed the legacy controller lease ({bootId, pid,
    // hostHash, processStartedAt}). It names the controller only while its
    // bootId equals controller_boot_id; revocation swaps the boot id, so a
    // revoked lease never keeps it. Null on rows saved before it existed.
    controllerProcess: jsonb("controller_process").$type<Record<string, unknown>>(),
    executionStage: text("execution_stage"),
    processPid: integer("process_pid"),
    processGroupId: integer("process_group_id"),
    processStartedAt: timestamp("process_started_at", { withTimezone: true }),
    // PID space of processPid (controller-process-identity hostHash), or
    // "remote" for a sandbox PID. Null on rows saved before it existed.
    processHostHash: text("process_host_hash"),
    legacyProcessSettlement: jsonb("legacy_process_settlement").$type<Record<string, unknown>>(),
    lastOutputAt: timestamp("last_output_at", { withTimezone: true }),
    lastOutputSeq: integer("last_output_seq").notNull().default(0),
    lastOutputStream: text("last_output_stream"),
    lastOutputBytes: bigint("last_output_bytes", { mode: "number" }),
    retryOfRunId: uuid("retry_of_run_id").references((): AnyPgColumn => heartbeatRuns.id, {
      onDelete: "set null",
    }),
    // Legacy: no writer since process loss moved onto the durable failure
    // retry budget (contextSnapshot.executionRetryAccounting). Kept so rows and
    // readers from earlier releases stay valid; never gate retries on it.
    processLossRetryCount: integer("process_loss_retry_count").notNull().default(0),
    scheduledRetryAt: timestamp("scheduled_retry_at", { withTimezone: true }),
    scheduledRetryAttempt: integer("scheduled_retry_attempt").notNull().default(0),
    scheduledRetryReason: text("scheduled_retry_reason"),
    issueCommentStatus: text("issue_comment_status").notNull().default("not_applicable"),
    issueCommentSatisfiedByCommentId: uuid("issue_comment_satisfied_by_comment_id"),
    issueCommentRetryQueuedAt: timestamp("issue_comment_retry_queued_at", { withTimezone: true }),
    livenessState: text("liveness_state"),
    livenessReason: text("liveness_reason"),
    continuationAttempt: integer("continuation_attempt").notNull().default(0),
    lastUsefulActionAt: timestamp("last_useful_action_at", { withTimezone: true }),
    nextAction: text("next_action"),
    contextSnapshot: jsonb("context_snapshot").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    nativeUnpresentedResponseIdx: index("heartbeat_runs_native_unpresented_response_idx")
      .on(table.companyId, table.nativeIssueId, table.id)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.status} in ('succeeded', 'failed', 'timed_out') AND ${table.finishedAt} is not null AND jsonb_typeof(${table.resultJson} #> '{presentationDecision,commentId}') is distinct from 'string'`),
    nativeSucceededUnpresentedResponseIdx: index("heartbeat_runs_native_succeeded_unpresented_idx")
      .on(table.companyId, table.nativeIssueId, table.id)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.status} = 'succeeded' AND ${table.finishedAt} is not null AND ${table.nativeIssueId} is not null AND jsonb_typeof(${table.resultJson} #> '{presentationDecision,commentId}') is distinct from 'string' AND coalesce(${table.resultJson} #> '{presentationDecision,commentAction}', '"create"'::jsonb) = '"create"'::jsonb AND ${table.resultJson} #>> '{responsePublication,state}' is distinct from 'failed' AND ${table.contextSnapshot}->'skipIssueComment' is distinct from 'true'::jsonb`)
      .concurrently(),
    cancelledWorkspacePreservationIdx: index("heartbeat_runs_cancelled_workspace_preservation_idx").on(table.id, table.companyId)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.status} = 'cancelled'
        AND ${table.runnerProfileJson}->'nativeWorkspaceSync'->>'state' = 'prepared'
        AND ${table.resultJson}->'nativeCancellation'->>'dispatchState' = 'acknowledged'
        AND (${table.resultJson}->'workspaceRestoreRecovery'->>'schema' = 'paperclip.workspace-restore-recovery.v1'
          AND ${table.resultJson}->>'workspaceRestoreFailure' IN (${workspaceRestoreFailureCodesSql})) IS NOT TRUE`),
    retainedRecoveryAdoptionIdx: index("heartbeat_runs_retained_recovery_adoption_idx")
      .on(table.id).where(sql`${table.resultJson}->'workspaceRestoreRecovery'->>'schema' = 'paperclip.workspace-restore-recovery.v1'
        and not (coalesce(${table.resultJson}, '{}'::jsonb) ? 'systemRecoveryAdoption')
        and ${table.status} in ('failed', 'interrupted', 'timed_out', 'cancelled', 'succeeded')`),
    scopeBindingCheck: check(
      "heartbeat_runs_scope_binding_check",
      sql`(${table.scopeKind} = 'company' AND ${table.issueId} IS NULL)
        OR ${table.scopeKind} = 'issue'`,
    ),
    scheduledRetryCancellationIdx: index("heartbeat_runs_scheduled_retry_cancellation_idx").on(table.id)
      .where(sql`${table.status} = 'scheduled_retry' and jsonb_typeof(${table.resultJson}->'startupCancellation') = 'object'`),
    // Committed budget Stops that are not delivered yet. The predicate must stay
    // identical to `pendingBudgetRunCancellationPredicate` in the server, so the
    // budget worker, run control, and the idle check read only these few rows
    // instead of every run's result JSON.
    pendingBudgetCancellationIdx: index("heartbeat_runs_pending_budget_cancellation_idx")
      .on(table.companyId)
      .where(sql`jsonb_typeof(${table.resultJson}->'startupCancellation'->'budgetEnforcement') = 'object'
        and ${table.resultJson}->'startupCancellation'->'budgetEnforcement'->>'deliveredAt' is null`)
      .concurrently(),
    // Runs a dispatch gate refused for a pause; that hold's release resumes them.
    treeHoldSuppressionIdx: index("heartbeat_runs_tree_hold_suppression_idx")
      .on(table.companyId, sql`(${table.resultJson}->'treeHoldSuppression'->>'holdId')`)
      .where(sql`${table.status} = 'cancelled' and ${table.resultJson} ? 'treeHoldSuppression'`),
    // The `legacy_controller_lease` ownership kind (reconciler listing and
    // settle watch): outstanding legacy controller leases of running runs.
    legacyControllerLeaseIdx: index("heartbeat_runs_legacy_controller_lease_idx")
      .on(table.controllerLeaseExpiresAt)
      .where(sql`${table.runtimeMode} = 'legacy' AND ${table.status} = 'running' AND ${table.controllerBootId} is not null`),
    // Runs woken by one chat comment. Not partial: the planner ignores the
    // expression statistics of a partial index and would then walk the run
    // history by creation time to satisfy `order by created_at limit 1`.
    companyWakeCommentIdx: index("heartbeat_runs_company_wake_comment_idx")
      .on(table.companyId, sql`(${table.contextSnapshot}->>'wakeCommentId')`)
      .concurrently(),
    queuedCreatedIdx: index("heartbeat_runs_queued_created_idx").on(table.companyId, table.createdAt, table.id)
      .where(sql`${table.status} = 'queued'`).concurrently(),
    costAccountingPendingIdx: index("heartbeat_runs_cost_accounting_pending_idx").on(table.updatedAt, table.id).where(sql`${table.costAccountingPending} = true`),
    costDataQualityIdx: index("heartbeat_runs_cost_data_quality_idx")
      .on(table.companyId, sql`coalesce(${table.finishedAt}, ${table.createdAt}) desc`, table.id)
      .where(sql`${table.costAccountingPending} = true and ${table.status} in ('succeeded','failed','timed_out','cancelled','interrupted')`),
    executionStatusDeliveryIdx: index("heartbeat_runs_execution_status_delivery_idx")
      .on(table.executionStatusDeliveryId).where(sql`${table.executionStatusDeliveryId} is not null`),
    executionControlDeadlineIdx: index("heartbeat_runs_execution_control_deadline_idx")
      .on(table.executionControlDeadlineAt).where(sql`${table.executionControlDeadlineAt} is not null`),
    nativeReplacementPredecessorUq: uniqueIndex("heartbeat_runs_native_replacement_predecessor_uq")
      .on(table.companyId, table.retryOfRunId)
      .where(sql`${table.scheduledRetryReason} = 'native_safe_replacement'`),
    companyNativeIssueRunUq: unique("heartbeat_runs_company_native_issue_id_uq").on(
      table.companyId,
      table.nativeIssueId,
      table.id,
    ),
    companyNativeIssueRunContractUq: unique(
      "heartbeat_runs_company_native_issue_contract_id_uq",
    ).on(
      table.companyId,
      table.nativeIssueId,
      table.id,
      table.completionContractId,
    ),
    companyAgentStartedIdx: index("heartbeat_runs_company_agent_started_idx").on(
      table.companyId,
      table.agentId,
      table.startedAt,
    ),
    companyNativeWorkspaceIdx: index("heartbeat_runs_company_native_workspace_idx")
      .on(table.companyId, sql`(${table.runnerProfileJson}->'nativeWorkspaceSync'->>'workspaceId')`)
      .concurrently(),
    // Runs of one native session. Retention, recovery and resume reads filter
    // by company and session; without this they walk the agent's run history.
    companyNativeSessionIdx: index("heartbeat_runs_company_native_session_idx")
      .on(table.companyId, table.nativeSessionId)
      .where(sql`${table.nativeSessionId} is not null`)
      .concurrently(),
    companyIssueCreatedIdx: index("heartbeat_runs_company_issue_created_idx").on(
      table.companyId,
      table.issueId,
      table.createdAt,
    ),
    companyResponsibleUserIdx: index("heartbeat_runs_company_responsible_user_idx").on(
      table.companyId,
      table.responsibleUserId,
      table.createdAt,
    ),
    companyLivenessIdx: index("heartbeat_runs_company_liveness_idx").on(
      table.companyId,
      table.livenessState,
      table.createdAt,
    ),
    companyStatusLastOutputIdx: index("heartbeat_runs_company_status_last_output_idx").on(
      table.companyId,
      table.status,
      table.lastOutputAt,
    ),
    companyStatusProcessStartedIdx: index("heartbeat_runs_company_status_process_started_idx").on(
      table.companyId,
      table.status,
      table.processStartedAt,
    ),
    companyFinishedIdx: index("heartbeat_runs_company_finished_idx").on(table.companyId, table.finishedAt.desc())
      .where(sql`${table.finishedAt} is not null`).concurrently(),
    settledProcessIdentityIdx: index("heartbeat_runs_settled_process_identity_idx")
      .on(table.processHostHash, table.companyId, table.id)
      .where(sql`${table.runtimeMode} = 'native' and ${table.status} in ('failed', 'cancelled', 'timed_out', 'interrupted')
        and ${table.finishedAt} is not null
        and (${table.processPid} is not null or ${table.processGroupId} is not null or ${table.processStartedAt} is not null)`)
      .concurrently(),
    pendingApiStopIdx: index("heartbeat_runs_pending_api_stop_idx").on(table.companyId, table.id)
      .where(sql`${table.status} = 'cancelled' and ${table.driverKind} = 'cursor_cloud_api'
        and (${table.resultJson}->'executionCancellation'->>'state') = 'requested'`)
      .concurrently(),
    companyCreatedAtDescIdx: index("heartbeat_runs_company_created_at_desc_idx").on(
      table.companyId,
      table.createdAt.desc(),
    ),
    // Inbox recovery checks look for a newer successful or running attempt on the same task.
    attentionResumedIdx: index("heartbeat_runs_attention_resumed_idx")
      .on(table.companyId, sql`coalesce(${table.issueId}::text, ${table.nativeIssueId}::text,
        ${table.contextSnapshot}->>'issueId', ${table.contextSnapshot}->>'taskId')`, table.createdAt)
      .where(sql`${table.status} in ('running', 'succeeded')`)
      .concurrently(),
    attentionHistoryIdx: index("heartbeat_runs_attention_history_idx")
      .on(table.companyId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.status} in ('failed', 'timed_out') or ${table.errorCode} = 'provider_limit_wait'`)
      .concurrently(),
    companyCtxIssueCreatedIdx: index("heartbeat_runs_company_ctx_issue_created_idx").on(
      table.companyId,
      sql`(${table.contextSnapshot} ->> 'issueId')`,
      table.createdAt.desc(),
    ),
    companyCtxTaskCreatedIdx: index("heartbeat_runs_company_ctx_task_created_idx").on(
      table.companyId,
      sql`(${table.contextSnapshot} ->> 'taskId')`,
      table.createdAt.desc(),
    ),
    companyCtxTaskKeyCreatedIdx: index("heartbeat_runs_company_ctx_taskkey_created_idx").on(
      table.companyId,
      sql`(${table.contextSnapshot} ->> 'taskKey')`,
      table.createdAt.desc(),
    ),
    // Runs that recorded an execution workspace in their legacy context. Workspace
    // activity and cleanup checks probe it instead of decoding every run context.
    // Partial, so it serves only queries that repeat the predicate and never
    // competes with other company-scoped indexes.
    companyCtxExecutionWorkspaceIdx: index("heartbeat_runs_company_ctx_execution_workspace_idx")
      .on(table.companyId, sql`(${table.contextSnapshot} ->> 'executionWorkspaceId')`)
      .where(sql`${table.contextSnapshot} ? 'executionWorkspaceId'`)
      .concurrently(),
    companyCtxPaperclipIssueCreatedIdx: index("heartbeat_runs_company_ctx_paperclip_issue_created_idx")
      .on(table.companyId, sql`(${table.contextSnapshot} -> 'paperclipIssue' ->> 'id')`, table.createdAt.desc())
      .concurrently(),
    // Match creation provenance precedence, including empty legacy IDs.
    companyOriginIssueIdx: index("heartbeat_runs_company_origin_issue_idx")
      .on(table.companyId, sql`coalesce(
        ${table.nativeIssueId}::text,
        nullif(${table.contextSnapshot}->>'issueId', ''),
        nullif(${table.contextSnapshot}->>'taskId', ''),
        nullif(${table.contextSnapshot}->>'taskKey', '')
      )`)
      .concurrently(),
    companyAgentUnkeyedCreatedIdx: index("heartbeat_runs_company_agent_unkeyed_created_idx")
      .on(table.companyId, table.agentId, table.createdAt.desc())
      .where(sql`coalesce(${table.contextSnapshot} ->> 'issueId', ${table.contextSnapshot} ->> 'taskId', '') = ''`)
      .concurrently(),
    companyNativeIssueCreatedIdx: index("heartbeat_runs_company_native_issue_created_idx")
      .on(table.companyId, table.nativeIssueId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.nativeIssueId} IS NOT NULL`)
      .concurrently(),
    companyLiveCtxIssueIdx: index("heartbeat_runs_company_live_ctx_issue_idx")
      .on(table.companyId, sql`(coalesce(${table.contextSnapshot} ->> 'issueId', ${table.contextSnapshot} ->> 'taskId'))`)
      .where(sql`${table.status} IN ('queued', 'running', 'scheduled_retry')`)
      .concurrently(),
    companyContextIssueCreatedIdx: index("heartbeat_runs_company_context_issue_created_idx")
      .on(
        table.companyId,
        sql`(coalesce(${table.contextSnapshot}->>'issueId', ${table.contextSnapshot}->>'taskId'))`,
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .concurrently(),
    legacyInterruptQueueIdx: index("heartbeat_runs_legacy_interrupt_queue_idx")
      .on(
        table.companyId,
        sql`(${table.resultJson} ->> 'queuedCommentInterruptQueueId')`,
        table.agentId,
      )
      .where(
        sql`${table.runtimeMode} = 'legacy' AND ${table.status} = 'cancelled' AND (${table.resultJson} ->> 'queuedCommentInterruptQueueId') IS NOT NULL`,
      )
      .concurrently(),
    nativeQuestionCancellationIdx: index("heartbeat_runs_native_question_cancellation_idx")
      .on(table.id, table.companyId)
      .where(sql`${table.contextSnapshot} -> 'nativeQuestionCancellation' IS NOT NULL AND ${table.status} IN ('queued', 'running', 'scheduled_retry', 'failed')`)
      .concurrently(),
    nativeWorkspaceSyncPreparedIdx: index("heartbeat_runs_native_workspace_sync_prepared_idx")
      .on(table.id)
      .where(sql`${table.runnerProfileJson}->'nativeWorkspaceSync'->>'state' = 'prepared'`)
      .concurrently(),
    remoteWorkspacePreparedIdx: index("heartbeat_runs_remote_workspace_prepared_idx")
      .on(table.id)
      .where(sql`${table.runnerProfileJson}->'remoteWorkspace'->>'state' = 'prepared'`)
      .concurrently(),
    wakeCommentIdsGinIdx: index("heartbeat_runs_wake_comment_ids_gin_idx")
      .using("gin", sql`(${table.contextSnapshot} -> 'wakeCommentIds')`)
      .where(sql`jsonb_typeof(${table.contextSnapshot} -> 'wakeCommentIds') = 'array'`)
      .concurrently(),
    scheduledRetryDueIdx: index("heartbeat_runs_scheduled_retry_due_idx")
      .on(table.scheduledRetryAt, table.createdAt, table.id)
      .where(sql`${table.status} = 'scheduled_retry' and jsonb_typeof(${table.resultJson}->'startupCancellation') is distinct from 'object'`)
      .concurrently(),
    agentActiveStatusIdx: index("heartbeat_runs_agent_active_status_idx")
      .on(table.agentId, table.status, table.createdAt.desc(), table.startedAt.desc())
      .where(sql`${table.status} IN ('queued', 'running')`)
      .concurrently(),
    companyBoundIssueUpdatedIdx: index("heartbeat_runs_company_bound_issue_updated_idx")
      .on(
        table.companyId,
        sql`(coalesce(${table.nativeIssueId}::text, ${table.issueId}::text, case when jsonb_typeof(${table.contextSnapshot}->'issueId') = 'string' then nullif(btrim(${table.contextSnapshot}->>'issueId'), '') end, case when jsonb_typeof(${table.contextSnapshot}->'taskId') = 'string' then nullif(btrim(${table.contextSnapshot}->>'taskId'), '') end))`,
        table.updatedAt.desc(),
      )
      .where(
        sql`coalesce(${table.nativeIssueId}::text, ${table.issueId}::text, case when jsonb_typeof(${table.contextSnapshot}->'issueId') = 'string' then nullif(btrim(${table.contextSnapshot}->>'issueId'), '') end, case when jsonb_typeof(${table.contextSnapshot}->'taskId') = 'string' then nullif(btrim(${table.contextSnapshot}->>'taskId'), '') end) is not null`,
      )
      .concurrently(),
    companyCostPendingIdx: index("heartbeat_runs_company_cost_pending_idx")
      .on(table.companyId, table.agentId)
      .where(sql`${table.costAccountingPending} = true`)
      .concurrently(),
    companyLateReceiptPendingIdx: index("heartbeat_runs_company_late_receipt_pending_idx")
      .on(table.companyId, table.agentId)
      .where(sql`(${table.usageJson}->>'accountingLateReceiptPending') = 'true'`)
      .concurrently(),
    companyRetryOfIdx: index("heartbeat_runs_company_retry_of_idx")
      .on(table.companyId, table.retryOfRunId)
      .where(sql`${table.retryOfRunId} IS NOT NULL`)
      .concurrently(),
    companyRetryOfActiveIdx: index("heartbeat_runs_company_retry_of_active_idx")
      .on(table.companyId, table.retryOfRunId)
      .where(sql`${table.status} IN ('scheduled_retry', 'queued') AND ${table.retryOfRunId} IS NOT NULL`)
      .concurrently(),
    companyRevisionWaitRetryOfIdx: index("heartbeat_runs_company_revision_wait_retry_of_idx")
      .on(
        table.companyId,
        table.retryOfRunId,
        table.agentId,
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`${table.scheduledRetryReason} = 'runner_revision_wait' AND ${table.retryOfRunId} IS NOT NULL`)
      .concurrently(),
    companyLiveRecoveryActionIdx: index("heartbeat_runs_company_live_recovery_action_idx")
      .on(table.companyId, sql`(${table.contextSnapshot} ->> 'recoveryActionId')`)
      .where(sql`${table.status} IN ('queued', 'running') AND (${table.contextSnapshot} ->> 'recoveryActionId') IS NOT NULL`)
      .concurrently(),
    companyActiveStatusCreatedIdx: index("heartbeat_runs_company_active_status_created_idx")
      .on(
        table.companyId,
        sql`(CASE WHEN ${table.status} = 'running' THEN 0 ELSE 1 END)`,
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`${table.status} IN ('queued', 'running')`)
      .concurrently(),
    companyAgentCreatedIdIdx: index("heartbeat_runs_company_agent_created_id_idx")
      .on(
        table.companyId,
        table.agentId,
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .concurrently(),
    companyIdAgentResponsibleUserIdx: index("heartbeat_runs_company_id_agent_responsible_user_idx")
      .on(
        table.agentId,
        table.companyId,
        table.id,
        table.responsibleUserId,
      )
      .concurrently(),
    // Partial indexes for run-secret-redaction lookups so prepareRedactorForIssues
    // and valuesForIssue only touch runs that actually have registered secrets,
    // avoiding TOAST detoasts of context_snapshot on normal runs.
    companyCtxIssueSecretRedactionsIdx: index("heartbeat_runs_company_ctx_issue_secret_redactions_idx")
      .on(table.companyId, sql`(${table.contextSnapshot} ->> 'issueId')`)
      .where(
        sql`CASE WHEN jsonb_typeof(${table.contextSnapshot} -> 'paperclipSecretRedactions') = 'array' THEN jsonb_array_length(${table.contextSnapshot} -> 'paperclipSecretRedactions') > 0 ELSE false END`,
      )
      .concurrently(),
    companyLegacyIssueSecretRedactionsIdx: index("heartbeat_runs_company_legacy_issue_secret_redactions_idx")
      .on(table.companyId, sql`(${table.contextSnapshot} -> 'paperclipIssue' ->> 'id')`)
      .where(
        sql`CASE WHEN jsonb_typeof(${table.contextSnapshot} -> 'paperclipSecretRedactions') = 'array' THEN jsonb_array_length(${table.contextSnapshot} -> 'paperclipSecretRedactions') > 0 ELSE false END`,
      )
      .concurrently(),
    // Unscoped partial index for `scheduled_retry` ownership reconciliation and
    // native finalization candidate scans (disjoint from queued/running indexes).
    scheduledRetryIdIdx: index("heartbeat_runs_scheduled_retry_id_idx")
      .on(table.id)
      .where(sql`${table.status} = 'scheduled_retry'`)
      .concurrently(),
    // Ownership reconciliation: `legacy_interrupted_preparation_hold` settling kind.
    legacyInterruptedPrepIdx: index("heartbeat_runs_legacy_interrupted_prep_idx")
      .on(table.id)
      .where(sql`${table.status} IN ('interrupted', 'failed') AND ${table.runtimeMode} = 'legacy' AND ${table.runtimeModeResolvedAt} IS NULL AND ${table.executionStage} = 'preparing'`)
      .concurrently(),
    // Ownership reconciliation: `native_completed_turn_cleanup_hold` settling kind.
    completedTurnCleanupQuarantinedIdx: index("heartbeat_runs_completed_turn_cleanup_quarantined_idx")
      .on(table.id, table.companyId)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.status} = 'failed' AND ${table.errorCode} = 'native_session_cleanup_quarantined'`)
      .concurrently(),
    // Ownership invariant I3 (`checkAdmissionIndependence`) keyset scan on runs.
    admissionRefusalUpdatedIdx: index("heartbeat_runs_admission_refusal_updated_idx")
      .on(table.updatedAt, table.id)
      .where(sql`${table.status} IN ('cancelled', 'failed') AND (${table.error} IS NOT NULL OR (${table.resultJson}->>'admissionBlockReason') IS NOT NULL)`)
      .concurrently(),
    // Native finalization reconciler candidate scans: recent committed runs and
    // terminal-status anomalies (disjoint from queued/running/scheduled_retry indexes).
    nativeFinishedAtIdx: index("heartbeat_runs_native_finished_at_idx")
      .on(table.finishedAt, table.id)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.finishedAt} IS NOT NULL`)
      .concurrently(),
    nativeNonSettledTerminalIdx: index("heartbeat_runs_native_non_settled_terminal_idx")
      .on(table.id)
      .where(sql`${table.runtimeMode} = 'native' AND ${table.status} NOT IN ('queued', 'running', 'scheduled_retry') AND (${table.finishedAt} IS NULL OR ${table.status} NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out'))`)
      .concurrently(),
  }),
);
