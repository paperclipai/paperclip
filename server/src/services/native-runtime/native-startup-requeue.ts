import { and, eq, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, nativeRunnerCheckpoints, type Db } from "@paperclipai/db";
import { readRunCancellation } from "../run-cancellation.js";
import { hasRemoteTerminationReceipt } from "../remote-execution-termination.js";
import { hasRequiredWorkspaceRecovery } from "../workspace-restore-recovery-state.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { hasNativeExecutionStartEvidence } from "./native-restart-recovery.js";
import { nativeSessionProviderEvidence } from "./native-session-resume.js";
import { NATIVE_STARTUP_CLEANUP_PENDING, readNativeStartupCleanup, type NativeStartupCleanup } from "./native-startup-cleanup.js";

export const NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON = "Native startup timed out; cancelling and verifying cleanup";

type Run = typeof heartbeatRuns.$inferSelect;
type Lease = typeof environmentLeases.$inferSelect;

const PERSON_OR_POLICY_STOP_KEYS = ["cancelledByActorType", "cancelledByUserId", "cancelledByAgentId", "interruptedByActorType",
  "interruptedByActorId", "queuedCommentInterruptQueueId", "pauseStop", "reassignmentStopRequested"] as const;
const UNSETTLED_PROFILE_KEYS = ["remoteWorkspace", "nativeWorkspaceSync", "nativeWorkspaceFinalizationOwner",
  "nativeControllerRecovery"] as const;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function endedOnlyByStartupTimeout(run: Run): NativeStartupCleanup | null {
  const marker = readNativeStartupCleanup(run);
  const result = object(run.resultJson);
  const profile = object(run.runnerProfileJson);
  const cancellation = readRunCancellation(run.resultJson);
  const nativeCancellation = result.nativeCancellation;
  return marker?.state === "complete" && run.status === "cancelled" && run.runtimeMode === "native" && run.errorCode === "cancelled" &&
    run.scopeKind === "issue" && run.issueId !== null && run.nativeIssueId === run.issueId &&
    run.processPid === null && run.processGroupId === null && run.processStartedAt === null && run.sessionIdAfter === null &&
    !isNativeRunnerOwnershipHeld(run) &&
    cancellation?.source === "control_plane" && cancellation.initiator.type === "system" &&
    cancellation.reason === NATIVE_STARTUP_TIMEOUT_CANCELLATION_REASON &&
    PERSON_OR_POLICY_STOP_KEYS.every(key => result[key] === undefined || result[key] === null) &&
    object(result.startupCancellation).budgetEnforcement === undefined &&
    (nativeCancellation === undefined || object(nativeCancellation).scope === "run") &&
    result.workspaceRestoreFailure === undefined && !hasRequiredWorkspaceRecovery(run.resultJson) &&
    UNSETTLED_PROFILE_KEYS.every(key => profile[key] === undefined || profile[key] === null) ? marker : null;
}

function inheritedCheckpoint(run: Run): boolean {
  const checkpoint = object(object(run.runnerProfileJson).sessionCheckpoint);
  return object(checkpoint.identity).runId === run.id && checkpoint.cursor === null;
}

async function keepsPredecessorSession(tx: Db, run: Run, lease: Lease): Promise<boolean> {
  const metadata = object(lease.metadata);
  if (metadata.portableTaskPredecessor !== undefined || metadata.portableTaskPreviousLeaseId !== undefined) return false;
  if (metadata.runnerTaskReused !== true) return metadata.runnerTaskIdentity === undefined;
  const identity = object(metadata.runnerTaskIdentity);
  const previousLeaseId = metadata.runnerTaskPreviousLeaseId;
  if (metadata.runnerTaskSessionRetained !== true || typeof identity.runId !== "string" || identity.runId === run.id ||
      typeof previousLeaseId !== "string") return false;
  const [previous] = await tx.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, run.companyId),
    eq(environmentLeases.id, previousLeaseId))).for("update");
  if (!previous || previous.heartbeatRunId !== identity.runId || previous.providerLeaseId !== lease.providerLeaseId ||
      previous.issueId !== lease.issueId || !hasRemoteTerminationReceipt(previous)) return false;
  await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
    runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true })}::jsonb`, updatedAt: new Date() })
    .where(eq(environmentLeases.id, previous.id));
  await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
    runnerTaskSessionRetained: false, runnerTaskSessionReturnedTo: previous.id })}::jsonb`, updatedAt: new Date() })
    .where(eq(environmentLeases.id, lease.id));
  return true;
}

export async function prepareNativeStartupRequeue(db: Db, input: { companyId: string; runId: string }):
  Promise<{ forceFreshSession: boolean } | null> {
  const [binding] = await db.select({ issueId: nativeRunFinalizations.issueId }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, input.runId)));
  if (!binding) return null;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, binding.issueId))).for("update");
    const [owner] = await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, input.runId)).for("update");
    const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.id, input.runId))).for("update");
    const marker = run ? endedOnlyByStartupTimeout(run) : null;
    if (!owner || !run || !marker || owner.resultId || owner.issueId !== run.nativeIssueId ||
        owner.failureCode !== NATIVE_STARTUP_CLEANUP_PENDING || owner.controllerGeneration !== marker.controllerGeneration ||
        owner.attempt !== marker.attempt || owner.leaseOwner !== marker.leaseOwner) return null;
    const [lease] = await tx.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, run.companyId),
      eq(environmentLeases.id, marker.leaseId))).for("update");
    if (!lease || lease.heartbeatRunId !== run.id || lease.providerLeaseId !== marker.taskId || !hasRemoteTerminationReceipt(lease)) return null;
    const scope = { companyId: run.companyId, runId: run.id };
    const [result] = await tx.select({ id: nativeRunResults.id }).from(nativeRunResults).where(and(
      eq(nativeRunResults.companyId, scope.companyId), eq(nativeRunResults.runId, scope.runId))).limit(1);
    const [checkpoint] = await tx.select({ runId: nativeRunnerCheckpoints.runId }).from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, scope.companyId), eq(nativeRunnerCheckpoints.runId, scope.runId))).limit(1);
    if (result || checkpoint || await hasNativeExecutionStartEvidence(tx, run) ||
        (await nativeSessionProviderEvidence(tx, [run.id])).has(run.id)) return null;
    const keepsSession = lease.metadata?.runnerTaskSessionReturnedTo !== undefined || await keepsPredecessorSession(tx, run, lease);
    await tx.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson}, '{nativeStartupCleanup,beforeProviderWork}', 'true'::jsonb)`,
      updatedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    return { forceFreshSession: !keepsSession || !inheritedCheckpoint(run) };
  });
}
