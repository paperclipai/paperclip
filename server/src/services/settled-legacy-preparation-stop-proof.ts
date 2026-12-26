import { and } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { readRunCancellation } from "./run-cancellation.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "status" | "finishedAt" | "runtimeMode" | "resultJson" | "runnerProfileJson" |
  "processPid" | "processGroupId" | "processStartedAt" | "sessionIdAfter" | "nativeIssueId" | "nativeSessionId" |
  "controllerLeaseExpiresAt">;
type Coordinator = typeof nativeRunFinalizations.$inferSelect;
type Lease = typeof environmentLeases.$inferSelect;

const NATIVE_PROFILE_KEYS = ["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace",
  "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"] as const;

function hasSettledPreparationReceipt(run: Run): boolean {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.finishedAt) return false;
  if (run.processPid || run.processGroupId || run.processStartedAt || run.sessionIdAfter ||
      run.nativeIssueId || run.nativeSessionId) return false;
  if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return false;
  const receipt = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  if (receipt?.kind !== "bootstrap" || receipt.providerWorkStarted !== false ||
      typeof receipt.preparationSettledAt !== "string") return false;
  if (readRunCancellation(run.resultJson)?.expected !== true) return false;
  if (hasWorkspaceRestoreFailure(run.resultJson) || hasRequiredWorkspaceRecovery(run.resultJson)) return false;
  return !NATIVE_PROFILE_KEYS.some(key => run.runnerProfileJson?.[key] != null);
}

function leaseStopped(lease: Lease): boolean {
  return lease.metadata?.pendingCleanupInFlight !== true && (lease.provider === "local"
    ? Boolean(lease.releasedAt) && lease.status !== "pending_cleanup" && lease.cleanupStatus !== "failed"
    : hasRemoteTerminationReceipt(lease));
}

export async function settledCancelledLegacyPreparationRunIds(
  db: Db, runs: Run[], coordinators: Pick<Coordinator, "runId">[], leases: Lease[],
): Promise<Set<string>> {
  const blocked = new Set<string | null>(coordinators.map(row => row.runId));
  for (const lease of leases) if (!leaseStopped(lease)) blocked.add(lease.heartbeatRunId);
  const candidates = runs.filter(run => !blocked.has(run.id) && hasSettledPreparationReceipt(run));
  const settled = new Set(candidates.map(run => run.id));
  if (!settled.size) return settled;
  const executed = await db.selectDistinct({ runId: heartbeatRunEvents.runId }).from(heartbeatRunEvents).where(and(
    inUuidArray(heartbeatRunEvents.companyId, [...new Set(candidates.map(run => run.companyId))]),
    inUuidArray(heartbeatRunEvents.runId, [...settled]),
    executionStartedEventPredicate(),
  ));
  for (const { runId } of executed) settled.delete(runId);
  return settled;
}
