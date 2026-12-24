import { RENDERED_TASK_MARKDOWN_KEYS } from "../lib/task-markdown-context.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { invalidatePendingPreparationContinuationCache } from "./deferred-execution-notifications.js";
import { notifyNativeStatusReassessment } from "./native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "./unsafe-workspace-export-notifications.js";
import { notifyInstructionCollection } from "./instruction-collection-notifications.js";
import { notifyExecutionRunWork } from "./execution-control-notifications.js";
import { hasRequiredWorkspaceRecovery, preserveWorkspaceRestoreRecoveryMetadata, LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";
import { hasUnrestoredRemoteWorkspace, preserveLegacyWorkspaceRestoreSources, type LegacyWorkspaceRestoreSource } from "./legacy-workspace-restore-recovery.js";
import { isPreDispatchReviewWaitVerified } from "./pre-dispatch-review-wait.js";
import { isPreDispatchExecutionWaitVerified } from "./pre-dispatch-execution-wait.js";
import { REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE, REMOTE_WORKSPACE_RESTORE_FAILED_CODE } from "./remote-workspace-transport.js";
import { REUSABLE_SANDBOX_RESUME_FAILED_CODE } from "./reusable-sandbox-resume-error.js";
import { PLUGIN_WORKER_UNAVAILABLE_CODE } from "./plugin-worker-unavailable-error.js";
import { WORKSPACE_RUNTIME_UNAVAILABLE_CODE, WORKSPACE_RUNTIME_UPDATING_CODE, WORKSPACE_STORAGE_INCOMPLETE_CODE, WORKSPACE_STORAGE_PENDING_CODE } from "./workspace-provider-failure.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "./environment-provider-unavailable-error.js";
import { REPOSITORY_CATALOG_UNAVAILABLE_CODE } from "./repository-catalog-unavailable-error.js";
import { REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE } from "./repository-busy-error.js";
import { MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE } from "./managed-project-auth-check-unavailable-error.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { normalizeMaxTurnStopReason } from "./heartbeat-stop-metadata.js";
import { claimedAdapterType, hasConversationContinuationPolicy } from "./conversation-continuation.js";
import { isClaudeCodeVersionFailure } from "./claude-code-version-failure.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { executionStartedEventPredicate, isPreDispatchResourceWait } from "./pre-dispatch-execution-evidence.js";
import { readRunCancellation } from "./run-cancellation.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { executionFailureRetryCount } from "./execution-recovery-attempt.js";
import { isReplacedPreparation } from "./server-replacement-interruption.js";
import { logActivity } from "./activity-log.js";
import { isSupersededConversationRun } from "./agent-conversations.js";
import { issueService } from "./issues.js";
import { isInterruptedNativePreparation, isInterruptedNativePreparationCandidate } from "./cancelled-native-startup.js";
import { hasVerifiedWorkspaceRepair } from "./workspace-recovery-receipt.js";
import { recordLegacyShutdownBeforeDispatch, SERVER_SHUTDOWN_INTERRUPTED_CODE } from "./legacy-shutdown-before-dispatch.js";

type Run = typeof heartbeatRuns.$inferSelect;
export const UNRESTORED_FILES_NEXT_ACTION = "The task's saved files could not be put back after the run stopped. "
  + "They are kept where they were and are not applied. Press Retry to continue from the last saved version in a new workspace.";
export const LEGACY_RECOVERY_CAUSE = "legacy_execution_requires_reconciliation";
export const LEGACY_DISPOSITION_SUPPRESSION_KEY = "legacyDispositionDispatchSuppression";
type SuppressionRun = Pick<Run, "runtimeMode" | "status" | "errorCode" | "resultJson"> &
  Partial<Pick<Run, "id" | "controllerBootId" | "processPid" | "processGroupId" | "executionStage" | "runnerProfileJson">>;

export function isSuppressedLegacyDispositionDispatch(run: SuppressionRun): boolean {
  const proof = run.runnerProfileJson?.[LEGACY_DISPOSITION_SUPPRESSION_KEY] as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled"
    && run.errorCode === "legacy_disposition_repair_suppressed"
    && run.resultJson?.workspaceRestoreFailure !== "restore_unsafe_archive"
    && typeof run.id === "string" && typeof run.controllerBootId === "string"
    && run.processPid === null && run.processGroupId === null
    && (run.executionStage === "dispatching" || run.executionStage === "settled")
    && proof?.version === 1 && proof.runId === run.id && proof.controllerBootId === run.controllerBootId
    && proof.providerDispatchStarted === false && typeof proof.reason === "string" && proof.reason.length > 0;
}

const unusedReconciliationContextKeys = [
  "executionContinuation", "paperclipWake", "paperclipWakeComment",
  ...RENDERED_TASK_MARKDOWN_KEYS, "paperclipTaskAssignment", "paperclipTaskAssignmentCompact",
  "paperclipWorkspace", "paperclipEnvironment", "paperclipContinuationSummary",
] as const;

export const legacyReconciliationRunFields = {
  ...getTableColumns(heartbeatRuns),
  contextSnapshot: sql<Run["contextSnapshot"]>`case
    when jsonb_typeof(${heartbeatRuns.contextSnapshot}) = 'object'
      then ${heartbeatRuns.contextSnapshot} - ARRAY[${sql.join(unusedReconciliationContextKeys.map(key => sql`${key}`), sql`, `)}]::text[]
    else ${heartbeatRuns.contextSnapshot} end`,
  runnerProfileJson: sql<Run["runnerProfileJson"]>`case
    when ${heartbeatRuns.runtimeMode} = 'native' and jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object'
      then ${heartbeatRuns.runnerProfileJson} - 'nativeExecutionInput'
    else ${heartbeatRuns.runnerProfileJson} end`,
};

/** Error families describe availability, not whether earlier actions happened. */
export function legacyExecutionNeedsReconciliation(
  run: SuppressionRun & Partial<Pick<Run, "scheduledRetryAttempt" | "scheduledRetryReason" | "contextSnapshot" | "controllerBootId" | "controllerProcess">>,
): boolean {
  if (
    run.runtimeMode === "native" ||
    !["failed", "timed_out", "interrupted", "cancelled"].includes(run.status)
  )
    return false;
  // A fresh model turn cannot repair or verify unrestored files.
  if (run.resultJson?.workspaceRestoreFailure === "restore_unsafe_archive" || hasRequiredWorkspaceRecovery(run.resultJson)) return true;
  if (isSuppressedLegacyDispositionDispatch(run)) return false;
  // Both Claude engines return this from preflight, before any provider actions.
  if (isClaudeCodeVersionFailure(run)) return false;
  // A fresh conversation turn lets the agent decide what remains. The retry
  // scheduler, not an action-outcome hold, owns the automatic attempt limit.
  if (hasConversationContinuationPolicy(run.resultJson)) return false;
  // Productive turn-budget continuation is not a failed provider session.
  if (normalizeMaxTurnStopReason(run.resultJson?.stopReason) ?? normalizeMaxTurnStopReason(run.errorCode)) return false;
  const evidence = run.resultJson?.executionRecovery as
    Record<string, unknown> | undefined;
  if (run.status === "cancelled" && evidence?.kind === "interrupted"
      && evidence.providerStopped === true && evidence.sessionPreserved === true
      && evidence.actionOutcomes === "settled"
      && (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state === "acknowledged") return false;
  // Waiting for a subscription or workspace precedes provider execution. It is
  // a resource wait, not a failed provider attempt or permission to replay work.
  if (isPreDispatchResourceWait(run)) return false;
  // Setup owns the bounded retry budget for temporary workspace scans. Its
  // exhaustion needs workspace repair, not reconciliation of provider actions
  // that the bootstrap evidence proves never started. Keep unknown outcomes held.
  if ((run.errorCode === "workspace_git_scan_timeout" || run.errorCode === "workspace_git_scan_saturated"
      || run.errorCode === REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE || run.errorCode === REUSABLE_SANDBOX_RESUME_FAILED_CODE
      || run.errorCode === REMOTE_WORKSPACE_RESTORE_FAILED_CODE || run.errorCode === PLUGIN_WORKER_UNAVAILABLE_CODE
      || run.errorCode === WORKSPACE_STORAGE_PENDING_CODE || run.errorCode === WORKSPACE_STORAGE_INCOMPLETE_CODE
      || run.errorCode === WORKSPACE_RUNTIME_UPDATING_CODE || run.errorCode === WORKSPACE_RUNTIME_UNAVAILABLE_CODE
      || run.errorCode === RUNNER_REVISION_MISMATCH_CODE || run.errorCode === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE
      || run.errorCode === REPOSITORY_CATALOG_UNAVAILABLE_CODE || run.errorCode === MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE
      || run.errorCode === REPOSITORY_BUSY_CODE || run.errorCode === REPOSITORY_NOT_WRITABLE_CODE) &&
      evidence?.kind === "bootstrap" && evidence.providerWorkStarted === false) return false;
  // A server restart or replacement stopped this setup before dispatch: no
  // provider action happened, so there is nothing to reconcile. Its
  // continuation is bounded by the server-restart lane, not the failure count.
  if (isReplacedPreparation({ ...run, controllerBootId: run.controllerBootId ?? null })) return false;
  if (executionFailureRetryCount(run) >= 2) return true;
  return !(
    evidence?.kind === "bootstrap" && evidence.providerWorkStarted === false
  );
}

/** Admission-wait receipts are only exempt after retained execution evidence agrees.
 * The synchronous classifier stays conservative for callers without a DB proof. */
export async function legacyExecutionNeedsReconciliationWithEvidence(db: Db, run: Run): Promise<boolean> {
  if (await isInterruptedNativePreparation(db, run)) return false;
  return await hasUnrestoredRemoteWorkspace(db, run) ||
    (legacyExecutionNeedsReconciliation(run) && !(await isPreDispatchReviewWaitVerified(db, run))
      && !(await isPreDispatchExecutionWaitVerified(db, run)));
}

async function findRecordedLegacyDecision(db: Db, run: Run, taskId: string, resultJson: Run["resultJson"]) {
  const [reconciled] = await db.select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, run.companyId),
      eq(issueRecoveryActions.sourceIssueId, taskId),
      eq(issueRecoveryActions.status, "resolved"),
      ...(hasRequiredWorkspaceRecovery(resultJson) ? [
        sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
      ] : []),
      or(
        sql`${issueRecoveryActions.evidence}->'executionReconciliation'->>'runId' = ${run.id}`,
        and(
          sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
          sql`exists (
            select 1 from heartbeat_runs successor
            where successor.id = ${canonicalExecutionUuid(sql`${issueRecoveryActions.evidence}->'explicitUserContinuation'->>'runId'`)}
              and successor.company_id = ${run.companyId} and successor.agent_id = ${run.agentId}
              and coalesce(successor.native_issue_id::text, successor.issue_id::text,
                successor.context_snapshot->>'issueId') = ${taskId}
              and successor.context_snapshot->>'previousRunId' = ${issueRecoveryActions.evidence}->'explicitUserContinuation'->>'previousRunId'
              and successor.context_snapshot->'explicitUserContinuation'->>'previousRunId' = ${issueRecoveryActions.evidence}->'explicitUserContinuation'->>'previousRunId'
              and successor.context_snapshot->'explicitUserContinuation'->>'commentId' is not distinct from
                ${issueRecoveryActions.evidence}->'explicitUserContinuation'->>'commentId'
          )`,
        ),
        and(
          sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
          or(sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
            sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`),
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
        ),
        and(
          eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE),
          eq(issueRecoveryActions.fingerprint, `legacy-execution:${run.id}`),
          sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
        ),
      ),
    )).limit(1);
  return reconciled ?? null;
}

function decisionOwner(task: typeof issues.$inferSelect, run: Run, retainedLeaseCount: number) {
  const review = task.status === "in_review" ? parseIssueExecutionState(task.executionState) : null;
  const isCurrentReviewer = review?.status === "pending" &&
    review.currentParticipant?.type === "agent" && review.currentParticipant.agentId === run.agentId;
  const owns = !isSupersededConversationRun(task, run) &&
    (task.assigneeAgentId === run.agentId || isCurrentReviewer) &&
    (!["done", "cancelled"].includes(task.status) || retainedLeaseCount > 0);
  return { owns, isCurrentReviewer };
}

/** Persist the failed legacy run, owned lock release and operator decision together. */
export async function terminalizeLegacyExecution(input: {
  db: Db;
  run: Run;
  status: string;
  patch?: Partial<typeof heartbeatRuns.$inferInsert>;
  fromStatuses?: string[];
  reconcileIfNeeded?: boolean;
  writeConditions?: SQL[];
  /** Adapter settlement records a copy-back failure before host finalization. */
  recordRestoreFailureOnly?: boolean;
  workspaceRestoreSource?: LegacyWorkspaceRestoreSource;
}) {
  const { db, run, status } = input;
  let patch = input.patch;
  const issueId =
    run.nativeIssueId ?? run.issueId ??
    (typeof run.contextSnapshot?.issueId === "string"
      ? run.contextSnapshot.issueId
      : null);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`,
    );
    const [task] = issueId
      ? await tx
          .select()
          .from(issues)
          .where(
            and(eq(issues.companyId, run.companyId), eq(issues.id, issueId)),
          )
          .for("update")
      : [];
    const [current] = await tx.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
      runtimeMode: heartbeatRuns.runtimeMode, status: heartbeatRuns.status,
      resultJson: heartbeatRuns.resultJson, executionStatusDeliveryId: heartbeatRuns.executionStatusDeliveryId,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId),
    )).for("update");
    if (!current || (current.runtimeMode !== "legacy" && !(input.recordRestoreFailureOnly && current.runtimeMode === "native")) ||
        (!input.recordRestoreFailureOnly && !(input.fromStatuses ?? [run.status]).includes(current.status))) return null;
    if (!input.recordRestoreFailureOnly && current.status === status && Object.keys(patch ?? {}).length === 0
        && !hasWorkspaceRestoreFailure(current.resultJson) && !hasRequiredWorkspaceRecovery(current.resultJson)
        && task?.executionRunId !== run.id && task?.checkoutRunId !== run.id) {
      const [unchanged] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
      if (input.reconcileIfNeeded && !(await legacyExecutionNeedsReconciliationWithEvidence(tx as unknown as Db, unchanged)))
        return unchanged;
      if (!task || !decisionOwner(task, unchanged, 0).owns) return unchanged;
      if (await findRecordedLegacyDecision(tx as unknown as Db, run, task.id, unchanged.resultJson)) return unchanged;
    }
    if (patch?.resultJson !== undefined) patch = { ...patch,
      resultJson: preserveWorkspaceRestoreRecoveryMetadata(current.resultJson,
        input.recordRestoreFailureOnly ? { ...current.resultJson, ...patch.resultJson } : patch.resultJson),
    };
    if (issueId) await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: current.companyId, issueId });
    await notifyInstructionCollection(tx, { companyId: current.companyId, runId: current.id });
    await notifyExecutionRunWork(tx, { companyId: current.companyId, runId: current.id });
    let [updated] = await tx
      .update(heartbeatRuns)
      .set({
        status: input.recordRestoreFailureOnly ? current.status : status,
        ...patch,
        executionStatusDeliveryId: input.recordRestoreFailureOnly || current.status !== status || Object.keys(patch ?? {}).length > 0
          ? randomUUID() : current.executionStatusDeliveryId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(heartbeatRuns.id, run.id),
          eq(heartbeatRuns.companyId, run.companyId),
          eq(heartbeatRuns.status, current.status),
          ...(input.writeConditions ?? []),
        ),
      )
      .returning();
    if (!updated) return null;
    // A graceful shutdown that stopped setup before adapter admission did no
    // provider work: certify it here, under the run lock, so the process-loss
    // retry resumes it instead of parking it for reconciliation.
    if (!input.recordRestoreFailureOnly && current.status === "running" && updated.status === "interrupted"
        && updated.errorCode === SERVER_SHUTDOWN_INTERRUPTED_CODE)
      updated = await recordLegacyShutdownBeforeDispatch(tx as unknown as Db, updated) ?? updated;
    const retainedLeaseIds = await preserveLegacyWorkspaceRestoreSources(tx as unknown as Db,
      input.recordRestoreFailureOnly ? { ...updated, status: "failed" } : updated, input.workspaceRestoreSource);
    if (retainedLeaseIds.length) {
      const retainedResult = {
        ...updated.resultJson,
        workspaceRestoreRecovery: { schema: LEGACY_WORKSPACE_RECOVERY_SCHEMA, leaseIds: [...retainedLeaseIds].sort() },
      };
      const [retained] = await tx.update(heartbeatRuns).set({
        resultJson: retainedResult,
        executionStatusDeliveryId: randomUUID(),
      }).where(and(eq(heartbeatRuns.id, updated.id), eq(heartbeatRuns.companyId, updated.companyId),
        sql`${heartbeatRuns.resultJson} is distinct from ${JSON.stringify(retainedResult)}::jsonb`)).returning();
      if (retained) updated = retained;
    }
    const needsRecovery = input.recordRestoreFailureOnly
      ? retainedLeaseIds.length > 0 || hasRequiredWorkspaceRecovery(updated.resultJson)
      : !input.reconcileIfNeeded || await legacyExecutionNeedsReconciliationWithEvidence(tx as unknown as Db, updated);
    if (!needsRecovery) return updated;
    if (!input.recordRestoreFailureOnly && task && (task.executionRunId === run.id || task.checkoutRunId === run.id)) {
      await notifyNativeStatusReassessment(tx, { companyId: task.companyId, issueId: task.id });
    }
    if (!input.recordRestoreFailureOnly && task?.executionRunId === run.id)
      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
        })
        .where(eq(issues.id, task.id));
    if (!input.recordRestoreFailureOnly && task?.checkoutRunId === run.id)
      await tx
        .update(issues)
        .set({ checkoutRunId: null })
        .where(eq(issues.id, task.id));
    if (task && hasRequiredWorkspaceRecovery(updated.resultJson)) {
      // File recovery belongs to this exact source, even if cancellation let a
      // newer owner or conversation generation start before copy-back settled.
      // A resolved no-replay hold can coexist with another active incident; the
      // one-active-action index must never make us supersede either obligation.
      const fingerprint = `${run.runtimeMode === "native" ? "native-workspace" : "legacy-execution"}:${run.id}`;
      const [existing] = await tx.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, task.id),
        eq(issueRecoveryActions.fingerprint, fingerprint),
      )).orderBy(desc(issueRecoveryActions.createdAt)).limit(1).for("update");
      const decision = existing?.evidence.executionReconciliation as Record<string, unknown> | undefined;
      if (hasRequiredWorkspaceRecovery(existing?.evidence) && decision?.runId === run.id) return updated;
      // The stranded sweep revisits this terminal run every pass. The hold
      // already records this exact no-replay decision, or a fresh continuation
      // already took it over: rewriting it would only churn its timestamps and
      // reset a coalesced continuation's delivery state.
      const recorded = existing?.evidence.automaticRecovery as Record<string, unknown> | undefined;
      const continuation = existing?.evidence.freshContinuation as Record<string, unknown> | undefined;
      if (existing && (continuation?.sourceRunId === run.id || (existing.status === "resolved"
        && recorded?.runId === run.id && recorded.replay === "blocked"
        && existing.evidence.workspaceRestoreFailure === updated.resultJson!.workspaceRestoreFailure
        && JSON.stringify(existing.evidence.workspaceRestoreRecovery) === JSON.stringify(updated.resultJson!.workspaceRestoreRecovery))))
        return updated;
      const now = new Date();
      const evidence = {
        ...existing?.evidence,
        runId: run.id,
        originalFailureCode: updated.errorCode,
        workspaceRestoreFailure: updated.resultJson!.workspaceRestoreFailure,
        workspaceRestoreRecovery: updated.resultJson!.workspaceRestoreRecovery,
        executionReconciliation: undefined,
        continuationDelivery: "invalidated",
        automaticRecovery: { policy: "preserve_without_replay_v1", runId: run.id, replay: "blocked",
          actionOutcome: "unknown", recordedAt: now.toISOString() },
      };
      const values = { status: "resolved", outcome: "blocked", ownerType: "board", ownerAgentId: null,
        ownerUserId: null, returnOwnerAgentId: null, evidence, resolvedAt: now, updatedAt: now,
        wakePolicy: null, monitorPolicy: null,
        nextAction: UNRESTORED_FILES_NEXT_ACTION,
      };
      if (existing) await tx.update(issueRecoveryActions).set(values).where(eq(issueRecoveryActions.id, existing.id));
      else await tx.insert(issueRecoveryActions).values({ ...values, companyId: run.companyId,
        sourceIssueId: task.id, kind: "active_run_watchdog",
        cause: run.runtimeMode === "native" ? "native_continuation_requires_reconciliation" : LEGACY_RECOVERY_CAUSE,
        fingerprint, attemptCount: 1 });
      return updated;
    }
    const owner = task ? decisionOwner(task, updated, retainedLeaseIds.length) : null;
    if (task && owner?.owns) {
      const { isCurrentReviewer } = owner;
      // Periodic stranded-work checks may revisit this terminal run before its
      // reconciled or explicitly requested continuation is dispatched. Preserve
      // its recorded decision instead of creating another hold. The explicit
      // receipt must identify an actual successor under the same task/agent;
      // retained user intent remains authoritative after that successor finishes.
      const reconciled = await findRecordedLegacyDecision(tx as unknown as Db, run, task.id, updated.resultJson);
      if (reconciled) return updated;
      await issueRecoveryActionService(tx as unknown as Db).upsertSourceScoped({
        companyId: run.companyId,
        sourceIssueId: task.id,
        kind: "active_run_watchdog",
        ownerType: "board",
        returnOwnerAgentId: task.assigneeAgentId,
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${run.id}`,
        evidence: {
          runId: run.id,
          ...(isCurrentReviewer ? { reviewParticipantAgentId: run.agentId } : {}),
          originalFailureCode: updated.errorCode,
          ...(hasWorkspaceRestoreFailure(updated.resultJson) ? { workspaceRestoreFailure: updated.resultJson!.workspaceRestoreFailure } : {}),
          ...(hasRequiredWorkspaceRecovery(updated.resultJson) ? { workspaceRestoreRecovery: updated.resultJson!.workspaceRestoreRecovery } : {}),
          adapterRecovery: "unsupported_or_unknown",
          attempt: executionFailureRetryCount(run) + 1,
        },
        nextAction: hasRequiredWorkspaceRecovery(updated.resultJson)
          || hasWorkspaceRestoreFailure(updated.resultJson) ? UNRESTORED_FILES_NEXT_ACTION
          : "The run stopped before it finished, and Paperclip cannot tell which of its last actions took effect. "
            + "Press Retry to continue the task in a fresh run; the agent checks those actions before repeating any.",
        maxAttempts: 3,
        wakePolicy: null,
        supersedeOnIdentityChange: true,
      });
    }
    return updated;
  });
}

export async function settleInterruptedNativeBootstrap(
  db: Db, input: { run: Run; providerDispatchStarted: boolean;
    /** Owner proof that authorized this settle, recorded in the activity log. */
    proof?: string;
    /** Called inside the transaction with the number of holds this call resolved. */
    onHoldsResolved?: (count: number) => void },
): Promise<Run | null> {
  if (input.providerDispatchStarted) return null;
  const issueId = input.run.contextSnapshot?.issueId;
  if (typeof issueId !== "string") return null;
  return db.transaction(async tx => {
    const [task] = await tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, input.run.companyId))).for("update");
    const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId))).for("update");
    if (!task || !run || !isInterruptedNativePreparationCandidate(run) ||
        run.contextSnapshot?.issueId !== task.id ||
        // A spent failure budget keeps the hold, except for a preparation that
        // a server replacement stopped: it never failed, and its continuation
        // uses the bounded server-restart lane (holds saved by older releases).
        executionFailureRetryCount(run) >= 2 && !isReplacedPreparation(run)) return null;
    if (hasWorkspaceRestoreFailure(run.resultJson) && !await hasVerifiedWorkspaceRepair(tx as unknown as Db, run)) return null;
    const [native] = await tx.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)).limit(1);
    const [lease] = await tx.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
      or(isNull(environmentLeases.releasedAt), eq(environmentLeases.status, "pending_cleanup"), eq(environmentLeases.cleanupStatus, "failed")),
    )).limit(1);
    if (native || lease) return null;
    const holds = await tx.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, task.id),
      eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE), eq(issueRecoveryActions.fingerprint, `legacy-execution:${run.id}`),
      sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
      sql`not (${issueRecoveryActions.evidence} ? 'executionReconciliation')`,
      sql`coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
      or(inArray(issueRecoveryActions.status, ["active", "escalated"]), and(
        eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "blocked"),
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'policy' = 'preserve_without_replay_v1'`,
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
      )),
    )).for("update");
    const ownedBlock = holds.map(hold => hold.evidence.nativeBootstrapFailureBlock as Record<string, unknown> | undefined)
      .find(receipt => receipt?.runId === run.id && receipt.statusVersion === task.statusVersion &&
        ["todo", "in_progress", "in_review"].includes(String(receipt.previousStatus)));
    if (task.status === "blocked" && ownedBlock && task.assigneeAgentId === run.agentId &&
        !isSupersededConversationRun(task, run) && !task.executionRunId && !task.checkoutRunId) {
      // Restore only the unchanged projection made by this exact incident.
      // The issue service still enforces dependency/assignee readiness. Human
      // reblocks, reassignment and conversation resets invalidate this receipt.
      await issueService(tx as unknown as Db).update(task.id, { status: String(ownedBlock.previousStatus) }, tx);
    }
    const now = new Date();
    const [settled] = await tx.update(heartbeatRuns).set({ resultJson: { ...run.resultJson,
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: now.toISOString() },
    }, updatedAt: now }).where(eq(heartbeatRuns.id, run.id)).returning();
    if (holds.length) {
      invalidatePendingPreparationContinuationCache(task.companyId);
      await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: task.companyId, issueId: task.id });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.workspaceRecovery);
    }
    const resolved = holds.length ? await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "false_positive",
      resolutionNote: "The interrupted preparation has no provider execution and its cleanup is complete.",
      resolvedAt: now, updatedAt: now,
      // An automatic disposition may already have resolved the incident but
      // left replay blocked. Preserve its history while correcting that verdict.
      evidence: sql`jsonb_set(${issueRecoveryActions.evidence}, '{automaticRecovery,replay}', '"allowed"'::jsonb, false) ||
        ${JSON.stringify({ bootstrapPreparationSettledAt: now.toISOString(), bootstrapPreparationContinuation: "pending" })}::jsonb`,
    }).where(inArray(issueRecoveryActions.id, holds.map(hold => hold.id))).returning({ id: issueRecoveryActions.id }) : [];
    if (resolved.length) await logActivity(tx as unknown as Db, { companyId: run.companyId, actorType: "system", actorId: "system",
      action: "issue.recovery_action_resolved", entityType: "issue", entityId: task.id, agentId: run.agentId, runId: run.id,
      details: { reason: "native_bootstrap_stopped_before_provider", recoveryActionIds: resolved.map(r => r.id),
        ...(input.proof ? { ownerProof: input.proof } : {}) },
    });
    input.onHoldsResolved?.(resolved.length);
    return settled;
  });
}

/** The source stays discoverable until normal admission records a successor.
 * Known admission gates wait for eligibility events; unresolved writes retain
 * the pending delivery deadline. Concurrent successful delivery never regresses. */
export async function recordInterruptedPreparationContinuation(db: Db, run: Pick<Run, "id" | "companyId">,
  state: "deferred" | "delivered" | "delegated" | "exhausted" | "blocked", successorRunId?: string) {
  return db.transaction(async tx => {
    const actions = await tx.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.fingerprint, `legacy-execution:${run.id}`),
      sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
      sql`${issueRecoveryActions.evidence}->>'bootstrapPreparationSettledAt' is not null`,
    )).for("update");
    const pending = actions.filter(action =>
      !["delivered", "delegated", "exhausted", "blocked"].includes(String(action.evidence.bootstrapPreparationContinuation))
      && action.evidence.bootstrapPreparationContinuation !== state);
    if (!pending.length) return;
    invalidatePendingPreparationContinuationCache(run.companyId);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.workspaceRecovery);
    for (const action of pending) await tx.update(issueRecoveryActions).set({ updatedAt: new Date(), evidence: {
      ...action.evidence, bootstrapPreparationContinuation: state,
      ...(successorRunId ? { bootstrapPreparationContinuationRunId: successorRunId } : {}),
    } }).where(eq(issueRecoveryActions.id, action.id));
  });
}

/**
 * The executor that owned a cancelled legacy run proves that its gated
 * dispatch never entered the adapter. Such a Stop (for example a subtree pause
 * during workspace preparation) left no provider actions to reconcile, so the
 * hold that terminalization conservatively recorded is a false positive. Every
 * retained execution reference must agree; otherwise the hold stays in force.
 */
export async function settleCancelledLegacyPreparation(
  db: Db, input: { run: Run; providerDispatchStarted: boolean },
): Promise<Run | null> {
  if (input.providerDispatchStarted || input.run.runtimeMode !== "legacy" || input.run.status !== "cancelled") return null;
  const issueId = input.run.issueId ?? input.run.contextSnapshot?.issueId;
  if (typeof issueId !== "string") return null;
  return db.transaction(async tx => {
    const [task] = await tx.select().from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, input.run.companyId))).for("update");
    // The dispatch gate writes this marker under the same run lock before
    // calling the adapter. A prior owner's local flag cannot disprove handoff.
    const [run] = await tx.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId),
        sql`${heartbeatRuns.usageJson}#>'{budgetDispatch,handedOffAt}' is null`)).for("update");
    const recovery = run?.resultJson?.executionRecovery as Record<string, unknown> | undefined;
    // Only a requested Stop qualifies, and only while it is still classified as
    // an unknown outcome: existing wait or bootstrap receipts already decide it.
    if (!task || !run || run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.finishedAt
        || readRunCancellation(run.resultJson)?.expected !== true || recovery !== undefined
        || !legacyExecutionNeedsReconciliation(run)
        || run.processPid || run.processGroupId || run.processStartedAt || run.sessionIdAfter
        || run.nativeIssueId || run.nativeSessionId
        || hasWorkspaceRestoreFailure(run.resultJson) || hasRequiredWorkspaceRecovery(run.resultJson)
        || run.runnerProfileJson?.nativeExecutionInput != null) return null;
    const [native] = await tx.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
      .where(and(eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id))).limit(1);
    const leases = await tx.select().from(environmentLeases)
      .where(and(eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    const [execution] = await tx.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id), executionStartedEventPredicate(),
    )).limit(1);
    if (native || execution || leases.some(lease => lease.provider === "local"
      ? !lease.releasedAt || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed"
      : !hasRemoteTerminationReceipt(lease))) return null;
    const now = new Date();
    const cancellation = readRunCancellation(run.resultJson);
    const operatorStop = cancellation?.source === "operator" && cancellation.initiator.type === "user";
    const [settled] = await tx.update(heartbeatRuns).set({ resultJson: { ...run.resultJson,
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: now.toISOString() },
      // The preparation owner has unwound and every execution reference agrees.
      // Confirm the user's Stop; system cancellations keep their delivery path.
      ...(operatorStop ? { executionCancellation: {
        ...(run.resultJson?.executionCancellation as Record<string, unknown> | undefined),
        state: "acknowledged", proof: "preparation_settled", acknowledgedAt: now.toISOString(),
      } } : {}),
    }, updatedAt: now }).where(eq(heartbeatRuns.id, run.id)).returning();
    // The automatic disposition may already have closed the incident with
    // replay blocked, and moved the task to blocked. Correct both verdicts.
    const holds = await tx.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, task.id),
      eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE), eq(issueRecoveryActions.fingerprint, `legacy-execution:${run.id}`),
      sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`,
      sql`not (${issueRecoveryActions.evidence} ? 'executionReconciliation')`,
      or(inArray(issueRecoveryActions.status, ["active", "escalated"]), and(
        eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "blocked"),
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'policy' = 'preserve_without_replay_v1'`,
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
      )),
    )).for("update");
    const ownedBlock = holds.map(hold => hold.evidence.legacyCancellationBlock as Record<string, unknown> | undefined)
      .find(receipt => receipt?.runId === run.id && receipt.statusVersion === task.statusVersion &&
        ["todo", "in_progress", "in_review"].includes(String(receipt.previousStatus)));
    if (task.status === "blocked" && ownedBlock && task.assigneeAgentId === run.agentId &&
        !isSupersededConversationRun(task, run) && !task.executionRunId && !task.checkoutRunId) {
      // Restore only the unchanged projection made by this exact incident.
      await issueService(tx as unknown as Db).update(task.id, { status: String(ownedBlock.previousStatus) }, tx);
    }
    const resolved = holds.length ? await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "false_positive",
      resolutionNote: "The run was stopped before its adapter started; there are no provider actions to reconcile.",
      resolvedAt: now, updatedAt: now,
      // A verified operator Stop no longer needs a recovery notice. System
      // cancellations still use this metadata to deliver pending saved input.
      evidence: operatorStop ? sql`${issueRecoveryActions.evidence} - 'automaticRecovery'`
        : sql`case when ${issueRecoveryActions.evidence} ? 'automaticRecovery'
          then jsonb_set(${issueRecoveryActions.evidence}, '{automaticRecovery,replay}', '"allowed"'::jsonb, false)
          else ${issueRecoveryActions.evidence} end`,
    }).where(inArray(issueRecoveryActions.id, holds.map(hold => hold.id))).returning({ id: issueRecoveryActions.id }) : [];
    if (resolved.length) {
      await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: run.companyId, issueId: task.id });
      await logActivity(tx as unknown as Db, { companyId: run.companyId, actorType: "system", actorId: "system",
        action: "issue.recovery_action_resolved", entityType: "issue", entityId: task.id, agentId: run.agentId, runId: run.id,
        details: { reason: "legacy_cancelled_before_adapter", recoveryActionIds: resolved.map(r => r.id) },
      });
    }
    return settled;
  });
}

/** Capture the required-file obligation before unrelated host writes. Keeps
 * execution ownership while the adapter's host finalization is still running. */
export async function recordLegacyWorkspaceRestoreFailure(db: Db, run: Run, evidence: Record<string, unknown>, source?: LegacyWorkspaceRestoreSource) {
  if (run.runtimeMode !== "legacy" || !hasWorkspaceRestoreFailure(evidence)) return;
  return recordRequiredWorkspaceRestoreFailure(db, run, evidence, source);
}

export async function recordRequiredWorkspaceRestoreFailure(db: Db, run: Run, evidence: Record<string, unknown>, source?: LegacyWorkspaceRestoreSource) {
  if (!hasWorkspaceRestoreFailure(evidence)) return;
  return terminalizeLegacyExecution({ db, run, status: run.status,
    recordRestoreFailureOnly: true, patch: { resultJson: evidence }, workspaceRestoreSource: source,
  });
}
