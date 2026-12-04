import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { notifyNativeFinalizationWork } from "../native-finalization-notifications.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { LEGACY_WORKSPACE_RECOVERY_KEY } from "../workspace-restore-recovery-state.js";
import { activeNativeExecutionRunIds } from "./native-active-runs.js";
import { hasRequiredWorkspaceRecovery, nativeRunHasNoWorkspaceAccess } from "../workspace-restore-recovery-state.js";
import { preserveNativeFailedWorkspace } from "./native-failed-workspace-recovery.js";
import { readNativeWorkspaceSyncReference } from "./native-workspace-sync.js";

export async function retireSupersededNativeRetry(db: Db, input: {
  run: typeof heartbeatRuns.$inferSelect;
  coordinator: typeof nativeRunFinalizations.$inferSelect;
  issueExecutionRunId: string | null;
  now: Date;
}): Promise<boolean> {
  const { run, coordinator, now } = input;
  if (run.runtimeMode !== "native" || run.status !== "failed" || !run.startedAt || !run.finishedAt
    || run.processPid !== null || run.processGroupId !== null
    || coordinator.phase !== "retryable_failure" || coordinator.resultId || coordinator.leaseOwner
    || coordinator.companyId !== run.companyId || coordinator.issueId !== run.nativeIssueId
    || coordinator.runId !== run.id || input.issueExecutionRunId === run.id
    || run.runnerProfileJson?.nativeWorkspaceFinalizationOwner || nativeRunHasNoWorkspaceAccess(run)) return false;
  const reference = readNativeWorkspaceSyncReference(run.runnerProfileJson?.nativeWorkspaceSync);
  if (reference?.state !== "prepared") return false;

  const [successor] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.nativeIssueId, coordinator.issueId),
    eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.runtimeMode, "native"),
    eq(heartbeatRuns.status, "succeeded"), eq(heartbeatRuns.nativePhase, "committed"),
    gt(heartbeatRuns.startedAt, run.finishedAt), isNotNull(heartbeatRuns.finishedAt),
    sql`${heartbeatRuns.contextSnapshot}->>'previousRunId' = ${run.id}`,
    sql`nullif(${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId', '') is not null`,
  )).orderBy(desc(heartbeatRuns.startedAt)).limit(1);
  if (!successor) return false;
  const [source] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.id, reference.leaseId), eq(environmentLeases.companyId, run.companyId),
    eq(environmentLeases.heartbeatRunId, run.id), eq(environmentLeases.issueId, coordinator.issueId),
    eq(environmentLeases.providerLeaseId, reference.providerLeaseId),
    sql`${environmentLeases.metadata}->>'remoteCwd' = ${reference.remoteCwd}`,
    sql`(${environmentLeases.executionWorkspaceId} is null or ${environmentLeases.executionWorkspaceId}::text = ${reference.workspaceId})`,
  )).limit(1);
  if (!source) return false;

  await notifyExecutionRunWork(db, { companyId: run.companyId, runId: run.id });
  await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", nextAttemptAt: null,
    leaseExpiresAt: null, controlDeadlineAt: null, recoveryState: "blocked",
    failureCode: "native_retry_superseded", failureDetail: { ...coordinator.failureDetail,
      reason: "completed_explicit_retry", successorRunId: successor.id }, updatedAt: now,
  }).where(eq(nativeRunFinalizations.runId, run.id));
  const [retired] = await db.update(heartbeatRuns).set({ nativePhase: "terminal_failure",
    nativePhaseUpdatedAt: now, updatedAt: now,
  }).where(eq(heartbeatRuns.id, run.id)).returning();
  const preserved = await preserveNativeFailedWorkspace(db, retired!);
  if (!preserved || !hasRequiredWorkspaceRecovery(preserved.resultJson)) {
    throw new Error("superseded_native_retry_preservation_not_recorded");
  }
  return true;
}

/**
 * A run failed while its controller still held the finalization claim
 * (`observed`), and the task has since moved on: its lock left this run and a
 * newer run of the task exists. When nothing here can verify that controller
 * stopped (it ran in another process space), the expired-owner pass holds the
 * task for the board and restart recovery stops at "the task's lock moved",
 * so the claim never settles and the hold never clears: automatic continuation
 * and the user's Retry are refused indefinitely.
 *
 * After the same bounded wait that ends any run whose lapsed controller cannot
 * be verified (measured from the lease lapse), the claim is retired. The run
 * keeps its own failure; the task's lock and the newer run are untouched; the
 * hold naming this run is released. No turn starts here: the task continues
 * through its normal paths (newer run's recovery, Retry, assigned work).
 */
export async function retireSupersededFailedNativeOwner(db: Db, input: {
  run: typeof heartbeatRuns.$inferSelect;
  coordinator: typeof nativeRunFinalizations.$inferSelect;
  issueExecutionRunId: string | null;
  now: Date;
  boundedWaitMs: number;
  recoveryHistory: SQL;
}): Promise<{ successorRunId: string } | null> {
  const { run, coordinator, now } = input;
  const leaseOwner = coordinator.leaseOwner;
  if (run.runtimeMode !== "native" || run.status !== "failed" || !run.finishedAt
    || coordinator.phase !== "observed" || coordinator.resultId || !leaseOwner
    || leaseOwner.startsWith("native-finalizer:") || leaseOwner.startsWith("native-cleanup:")
    || coordinator.companyId !== run.companyId || coordinator.runId !== run.id
    || input.issueExecutionRunId === run.id
    || !coordinator.leaseExpiresAt || now.getTime() - coordinator.leaseExpiresAt.getTime() < input.boundedWaitMs
    || (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > now)
    || activeNativeExecutionRunIds.has(run.id)
    || run.resultJson?.[LEGACY_WORKSPACE_RECOVERY_KEY] != null) return null;
  // Same exclusions as the expired-owner pass: an unsettled environment lease
  // or a pending Stop belongs to its own settlement path.
  const [heldElsewhere] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, run.id), or(
      sql`exists (select 1 from ${environmentLeases} lease
        where lease.company_id = ${heartbeatRuns.companyId} and lease.heartbeat_run_id = ${heartbeatRuns.id}
          and ((lease.released_at is null and not (lease.status = 'retained' and lease.cleanup_status = 'success'))
            or lease.status = 'pending_cleanup' or lease.cleanup_status = 'failed'))`,
      sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) #>> '{nativeCancellation,dispatchState}' = 'pending'`,
    ))).limit(1);
  if (heldElsewhere) return null;
  const [accepted] = await db.select({ id: nativeRunResults.id }).from(nativeRunResults).where(and(
    eq(nativeRunResults.companyId, run.companyId), eq(nativeRunResults.runId, run.id),
    eq(nativeRunResults.schemaStatus, "accepted"))).limit(1);
  if (accepted) return null;
  const source = sql`(select source.created_at from ${heartbeatRuns} source
    where source.id = ${run.id} and source.company_id = ${run.companyId})`;
  const [newer] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), sql`${heartbeatRuns.id} <> ${run.id}`,
    or(eq(heartbeatRuns.nativeIssueId, coordinator.issueId), eq(heartbeatRuns.issueId, coordinator.issueId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${coordinator.issueId}`),
    or(sql`${heartbeatRuns.createdAt} > ${source}`,
      and(sql`${heartbeatRuns.createdAt} = ${source}`, sql`${heartbeatRuns.id} > ${run.id}`)),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  if (!newer) return null;

  const scope = { companyId: run.companyId, agentId: run.agentId, runId: run.id, issueId: coordinator.issueId };
  await notifyExecutionRunWork(db, scope);
  await notifyNativeFinalizationWork(db, scope);
  // A result-less `observed` owner holds pending cost accounting; settlement releases it.
  await notifyDeliveryWork(db, DELIVERY_QUEUES.accounting, run.companyId);
  const [updated] = await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", leaseOwner: null,
    leaseExpiresAt: null, controlDeadlineAt: null, nextAttemptAt: null, recoveryState: "blocked",
    failureCode: coordinator.failureCode ?? run.errorCode ?? "native_restart_recovery_blocked",
    failureDetail: { ...coordinator.failureDetail, reason: "superseded_failed_owner_retired",
      successorRunId: newer.id, executorStopEvidence: "unverified",
      releasedOwner: { leaseOwner, attempt: coordinator.attempt, controllerGeneration: coordinator.controllerGeneration } },
    recoveryHistory: input.recoveryHistory, updatedAt: now,
  }).where(and(eq(nativeRunFinalizations.runId, run.id), eq(nativeRunFinalizations.phase, "observed"),
    eq(nativeRunFinalizations.leaseOwner, leaseOwner), eq(nativeRunFinalizations.attempt, coordinator.attempt)))
    .returning({ runId: nativeRunFinalizations.runId });
  if (!updated) return null;
  const [retired] = await db.update(heartbeatRuns).set({ nativePhase: "terminal_failure", nativePhaseUpdatedAt: now,
    executionStatusDeliveryId: randomUUID(), updatedAt: now }).where(eq(heartbeatRuns.id, run.id)).returning();
  if (retired) await preserveNativeFailedWorkspace(db, retired);
  await notifyNativeStatusReassessment(db, scope);
  const holds = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, coordinator.issueId),
    inArray(issueRecoveryActions.status, ["active", "escalated"]),
    eq(issueRecoveryActions.cause, "native_restart_recovery_blocked"),
    sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`));
  for (const hold of holds) {
    await issueRecoveryActionService(db).resolveActiveForIssue({ companyId: run.companyId,
      sourceIssueId: coordinator.issueId, actionId: hold.id, status: "resolved", outcome: "cancelled",
      resolutionNote: "This run had already ended and a newer run took over the task. Its old claim was released." }, db);
  }
  return { successorRunId: newer.id };
}
