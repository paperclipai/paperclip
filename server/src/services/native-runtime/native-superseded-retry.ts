import { and, desc, eq, exists, gt, isNotNull, ne, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { hasRequiredWorkspaceRecovery, nativeRunHasNoWorkspaceAccess } from "../workspace-restore-recovery-state.js";
import { nativeEffectiveRunTerminalStateSql } from "./native-accepted-outcome.js";
import { preserveNativeFailedWorkspace } from "./native-failed-workspace-recovery.js";
import { readNativeWorkspaceSyncReference } from "./native-workspace-sync.js";

/** Read retry progress in one snapshot. The task decision commits before
 * projectCommittedRun writes the final status and wakes execution control. */
export async function nativeTaskRetryProgress(db: Pick<Db, "select">, run: typeof heartbeatRuns.$inferSelect, issueId: string) {
  if (!run.finishedAt || run.runtimeMode !== "native" || run.nativeIssueId !== issueId) return null;
  const projected = sql<boolean>`coalesce(${and(eq(heartbeatRuns.status, "succeeded"),
    eq(heartbeatRuns.nativePhase, "committed"), isNotNull(heartbeatRuns.finishedAt))}, false)`;
  const committedSuccess = exists(db.select({ id: nativeRunResults.id }).from(nativeRunFinalizations)
    .innerJoin(nativeRunResults, and(eq(nativeRunResults.companyId, run.companyId), eq(nativeRunResults.issueId, issueId),
      eq(nativeRunResults.runId, nativeRunFinalizations.runId), eq(nativeRunResults.id, nativeRunFinalizations.resultId)))
    .where(and(eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.issueId, issueId),
      eq(nativeRunFinalizations.runId, heartbeatRuns.id), eq(nativeRunFinalizations.phase, "committed"),
      eq(nativeRunResults.schemaStatus, "accepted"), eq(nativeEffectiveRunTerminalStateSql(nativeRunResults.resultJson), "succeeded"))));
  const [successor] = await db.select({ id: heartbeatRuns.id, projected }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.nativeIssueId, issueId),
    eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.runtimeMode, "native"),
    gt(heartbeatRuns.startedAt, run.finishedAt),
    or(projected, eq(heartbeatRuns.status, "running"),
      and(ne(heartbeatRuns.status, "cancelled"), committedSuccess)),
    sql`${heartbeatRuns.contextSnapshot}->>'previousRunId' = ${run.id}`,
    sql`nullif(${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId', '') is not null`,
  )).orderBy(desc(projected), desc(heartbeatRuns.startedAt)).limit(1);
  return successor ?? null;
}

export async function retireSupersededNativeRetry(db: Db, input: {
  run: typeof heartbeatRuns.$inferSelect;
  coordinator: typeof nativeRunFinalizations.$inferSelect;
  issueExecutionRunId: string | null;
  now: Date;
}): Promise<typeof heartbeatRuns.$inferSelect | null> {
  const { run, coordinator, now } = input;
  if (run.runtimeMode !== "native" || run.status !== "failed" || !run.startedAt || !run.finishedAt
    || run.processPid !== null || run.processGroupId !== null
    || coordinator.phase !== "retryable_failure" || coordinator.resultId || coordinator.leaseOwner
    || coordinator.companyId !== run.companyId || coordinator.issueId !== run.nativeIssueId
    || coordinator.runId !== run.id || input.issueExecutionRunId === run.id
    || run.runnerProfileJson?.nativeWorkspaceFinalizationOwner || nativeRunHasNoWorkspaceAccess(run)) return null;
  const reference = readNativeWorkspaceSyncReference(run.runnerProfileJson?.nativeWorkspaceSync);
  if (reference?.state !== "prepared") return null;

  const successor = await nativeTaskRetryProgress(db, run, coordinator.issueId);
  if (!successor?.projected) return null;
  const [source] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.id, reference.leaseId), eq(environmentLeases.companyId, run.companyId),
    eq(environmentLeases.heartbeatRunId, run.id), eq(environmentLeases.issueId, coordinator.issueId),
    eq(environmentLeases.providerLeaseId, reference.providerLeaseId),
    sql`${environmentLeases.metadata}->>'remoteCwd' = ${reference.remoteCwd}`,
    sql`(${environmentLeases.executionWorkspaceId} is null or ${environmentLeases.executionWorkspaceId}::text = ${reference.workspaceId})`,
  )).limit(1);
  if (!source) return null;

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
  return preserved;
}
