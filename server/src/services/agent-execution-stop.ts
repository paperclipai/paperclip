import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { inUuidArray } from "../database-id-filter.js";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { legacyControllerBootId } from "./legacy-controller-lease.js";

type PriorBootLegacyRun = {
  runtimeMode: string;
  status: string;
  finishedAt: Date | null;
  processPid: number | null;
  processGroupId: number | null;
  controllerBootId: string | null;
  controllerLeaseExpiresAt: Date | null;
  resultJson: Record<string, unknown> | null;
};

/**
 * Runs cancelled before the Hermes adapter reported `executionCancellation`
 * can stay in `executionStage = "dispatching"` after a server restart. They
 * hold no proof that the remote run ended: `cancellation` and
 * `reassignmentStopConfirmed` record only that Paperclip asked for a stop. No
 * proof can arrive later either, and without this exception their agent could
 * never finish pausing.
 *
 * Accept such a run only a full day after it was cancelled. This is a safety
 * margin, not proof: it assumes that no remote run outlives its Stop by a day.
 *
 * A run with an `executionCancellation` entry or a `status` in its result comes
 * from an adapter that answered, so this exception never covers it. The caller
 * still accepts a confirmed stop, or the `settled` stage that Paperclip sets once
 * the adapter has returned, even if Hermes did not confirm the stop.
 * The `status` check matters for adapter versions that reported an unconfirmed
 * stop only as `status: "cancellation_unconfirmed"`, without an entry.
 */
const UNREPORTED_LEGACY_STOP_WAIT_MS = 24 * 60 * 60 * 1_000;

export function hasExpiredPriorBootLegacyStopProof(
  run: PriorBootLegacyRun,
  currentBootId: string,
  now: Date,
): boolean {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.finishedAt) {
    return false;
  }
  if (run.processPid || run.processGroupId) return false;
  if (
    !run.controllerBootId ||
    run.controllerBootId === currentBootId ||
    !run.controllerLeaseExpiresAt ||
    run.controllerLeaseExpiresAt > now
  ) {
    return false;
  }
  const result = run.resultJson;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (result.executionCancellation || typeof result.status === "string") return false;
  if (now.getTime() - run.finishedAt.getTime() < UNREPORTED_LEGACY_STOP_WAIT_MS) return false;
  if (result.reassignmentStopConfirmed === true) return true;
  const cancellation = result.cancellation;
  return (
    Boolean(cancellation) &&
    typeof cancellation === "object" &&
    !Array.isArray(cancellation) &&
    (cancellation as Record<string, unknown>).source === "control_plane" &&
    (cancellation as Record<string, unknown>).expected === true
  );
}

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[]): Promise<string | null> {
  if (!agentIds.length) return null;
  const runs = await db.select().from(heartbeatRuns).where(inUuidArray(heartbeatRuns.agentId, agentIds));
  const runIdList = runs.map(run => run.id);
  const agentIdMetadataMatch = sql`${environmentLeases.metadata}->>'agentId' = any(${sql.param(agentIds)}::text[])`;
  const [runLeasesRows, unlinkedAgentLeases, liveAgentLeases] = await Promise.all([
    runIdList.length > 0
      ? db.select().from(environmentLeases).where(inUuidArray(environmentLeases.heartbeatRunId, runIdList))
      : Promise.resolve([]),
    db.select().from(environmentLeases).where(and(
      isNull(environmentLeases.heartbeatRunId),
      agentIdMetadataMatch,
    )),
    db.select().from(environmentLeases).where(and(
      sql`${environmentLeases.status} not in ('released', 'expired', 'failed')`,
      agentIdMetadataMatch,
    )),
  ]);
  const leasesById = new Map<string, (typeof runLeasesRows)[number]>();
  for (const lease of [...runLeasesRows, ...unlinkedAgentLeases, ...liveAgentLeases]) {
    leasesById.set(lease.id, lease);
  }
  const leases = [...leasesById.values()];
  const deferred = leases.find(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata));
  if (deferred) return `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "environment_lease_unreleased";
  const coordinators = runIdList.length > 0
    ? await db.select().from(nativeRunFinalizations).where(inUuidArray(nativeRunFinalizations.runId, runIdList))
    : [];
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "native_finalization_owned";
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "native_controller_alive";
  }
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "run_controller_lease_held";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    if (runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      if (run.status === "cancelled" && !runLeases.every(hasRemoteTerminationReceipt)) return "remote_stop_unconfirmed";
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "run_process_alive";
    if (run.status !== "cancelled" || !run.startedAt) continue;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return "native_stop_unproven";
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        !(
          (run.executionStage === "settled" ||
            hasExpiredPriorBootLegacyStopProof(run, legacyControllerBootId, now)) &&
          !await runUsedConversationAdapter(db, run)
        ) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return "legacy_stop_unproven";
  }
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
