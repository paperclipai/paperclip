import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { and, eq, exists, gt, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { inUuidArray } from "../database-id-filter.js";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./heartbeat/terminal-status.js";

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[]): Promise<string | null> {
  if (!agentIds.length) return null;
  const now = new Date();
  const leaseStillBlocksRun = or(
    and(isNull(environmentLeases.releasedAt),
      sql`not (coalesce(${environmentLeases.status}, '') = 'retained' and coalesce(${environmentLeases.cleanupStatus}, '') = 'success')`),
    eq(environmentLeases.status, "pending_cleanup"),
    eq(environmentLeases.cleanupStatus, "failed"),
  );
  const blockingRunConditions = and(
    inUuidArray(heartbeatRuns.agentId, agentIds),
    or(
      notInArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
      isNotNull(heartbeatRuns.processPid),
      isNotNull(heartbeatRuns.processGroupId),
      gt(heartbeatRuns.controllerLeaseExpiresAt, now),
      exists(db.select({ id: environmentLeases.id }).from(environmentLeases)
        .where(and(
          eq(environmentLeases.heartbeatRunId, heartbeatRuns.id),
          or(
            leaseStillBlocksRun,
            and(eq(heartbeatRuns.status, "cancelled"), isNotNull(environmentLeases.provider),
              sql`${environmentLeases.provider} <> 'local'`),
          ),
        ))),
      exists(db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
        .where(and(
          eq(nativeRunFinalizations.runId, heartbeatRuns.id),
          or(isNotNull(nativeRunFinalizations.leaseOwner), eq(heartbeatRuns.status, "cancelled")),
        ))),
      and(
        eq(heartbeatRuns.status, "cancelled"),
        isNotNull(heartbeatRuns.startedAt),
        or(
          sql`${heartbeatRuns.runtimeMode} <> 'legacy'`,
          sql`coalesce(${heartbeatRuns.resultJson}->'executionCancellation'->>'state', '') <> 'acknowledged'`,
        ),
      ),
    ),
  );
  const runs = await db.select({
    id: heartbeatRuns.id,
    companyId: heartbeatRuns.companyId,
    status: heartbeatRuns.status,
    startedAt: heartbeatRuns.startedAt,
    finishedAt: heartbeatRuns.finishedAt,
    runtimeMode: heartbeatRuns.runtimeMode,
    runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
    errorCode: heartbeatRuns.errorCode,
    error: heartbeatRuns.error,
    resultJson: heartbeatRuns.resultJson,
    runnerProfileJson: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.runnerProfileJson} is null then null else jsonb_build_object(
      'adapterDispatch', ${heartbeatRuns.runnerProfileJson}->'adapterDispatch',
      'nativeExecutionInput', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput',
      'nativeWorkspaceSync', ${heartbeatRuns.runnerProfileJson}->'nativeWorkspaceSync',
      'remoteWorkspace', ${heartbeatRuns.runnerProfileJson}->'remoteWorkspace'
    ) end`,
    contextSnapshot: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.contextSnapshot} is null then null else jsonb_build_object(
      'issueId', ${heartbeatRuns.contextSnapshot}->'issueId',
      'connectionIntentResolution', ${heartbeatRuns.contextSnapshot}->'connectionIntentResolution',
      'source', ${heartbeatRuns.contextSnapshot}->'source',
      'interactionKind', ${heartbeatRuns.contextSnapshot}->'interactionKind',
      'interactionStatus', ${heartbeatRuns.contextSnapshot}->'interactionStatus',
      'mutation', ${heartbeatRuns.contextSnapshot}->'mutation',
      'interactionId', ${heartbeatRuns.contextSnapshot}->'interactionId'
    ) end`,
    processPid: heartbeatRuns.processPid,
    processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt,
    sessionIdAfter: heartbeatRuns.sessionIdAfter,
    issueId: heartbeatRuns.issueId,
    nativeIssueId: heartbeatRuns.nativeIssueId,
    nativeSessionId: heartbeatRuns.nativeSessionId,
    executionStage: heartbeatRuns.executionStage,
    controllerBootId: heartbeatRuns.controllerBootId,
    controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
    controllerProcess: heartbeatRuns.controllerProcess,
    runnerInstanceId: heartbeatRuns.runnerInstanceId,
  }).from(heartbeatRuns).where(blockingRunConditions);
  const blockingRunIdList = runs.map(run => run.id);
  const agentIdMetadataMatch = sql`${environmentLeases.metadata}->>'agentId' = any(${sql.param(agentIds)}::text[])`;
  const [runLeasesRows, unlinkedAgentLeases, liveAgentLeases] = await Promise.all([
    blockingRunIdList.length > 0
      ? db.select().from(environmentLeases).where(inUuidArray(environmentLeases.heartbeatRunId, blockingRunIdList))
      : Promise.resolve([]),
    db.select().from(environmentLeases).where(and(
      isNull(environmentLeases.heartbeatRunId),
      agentIdMetadataMatch,
      leaseStillBlocksRun,
    )),
    db.select().from(environmentLeases).where(and(
      sql`${environmentLeases.status} not in ('released', 'expired', 'failed')`,
      agentIdMetadataMatch,
      leaseStillBlocksRun,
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
  const coordinators = blockingRunIdList.length > 0
    ? await db.select().from(nativeRunFinalizations).where(inUuidArray(nativeRunFinalizations.runId, blockingRunIdList))
    : [];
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
        !(run.executionStage === "settled" && !await runUsedConversationAdapter(db, run)) &&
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
