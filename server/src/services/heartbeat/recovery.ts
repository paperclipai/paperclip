import { settleOwnableKind } from "../recovery/ownership-invariant-report.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./terminal-status.js";
import { isRunHandedOffForShutdown, markRunHandedOffForShutdown } from "./shutdown-handoff.js";
import { ORPHANED_RUN_LEASE_FAILURE_REASON } from "../environment-run-lease-settlement.js";
import { ENVIRONMENT_LEASE_CONTROLLER_KEY } from "../environment-lease-controller.js";
import { leaseReleaseRetryDueAt, readLeaseReleaseDeferral } from "../environment-lease-release-deferral.js";
import { readNativeStartupCleanup, readNativeStartupContext } from "../native-runtime/native-startup-cleanup.js";
import { legacyWorkspaceRecoveryNotMigrated } from "../legacy-workspace-recovery-migration.js";
import { pendingFailedNativeRetryCancellationCondition } from "../native-runtime/native-cancellation-request.js";
import { notifyLiveRunRecovery } from "../live-run-recovery-notifications.js";
import { registerLiveRecoveryWork } from "./live-recovery-work.js";
import { noteReattachRunsClaimed, notifyReattachHandOver } from "./reattach-phase.js";
import { NATIVE_RETAINED_OWNER_WAIT } from "../native-runtime/native-controller-recovery.js";
import { nativeEnvironmentSettlementDisposition, nativeEnvironmentSettlementWork } from "../native-runtime/native-environment-settlement-work.js";
import { nativeWorkspaceFinalizationWork } from "../native-runtime/native-workspace-finalization-work.js";
import { attemptNativeWorkspaceFinalization } from "../native-runtime/native-workspace-finalizer.js";
import { retainedNativeSessionCleanupWork } from "../native-runtime/retained-native-session-cleanup-work.js";
import { reconcileRetainedNativeSessionCleanups } from "../native-runtime/retained-native-session-cleanup.js";
import { createScheduledRetryCancellationRecovery } from "./scheduled-retry-cancellation.js";
import {
  PENDING_CLEANUP_ATTEMPTS_METADATA_KEY,
  PENDING_CLEANUP_SWEEP_ATTEMPT_CAP,
  pendingCleanupAttemptsSql,
  pendingCleanupDeadlineSql,
  pendingCleanupMetadataObjectSql,
  recoveredCleanupFirstAttemptSql,
} from "../environment-cleanup-state.js";
import { currentControllerProcess, readControllerProcess } from "../controller-process-identity.js";
import { writeEnvironmentCleanup } from "../environment-cleanup-notifications.js";
import { startNativeSessionExecutionLeaseRenewal, type NativeExecutionLeaseRenewal } from "../native-runtime/native-execution-lease.js";
import type { WorkspaceWorkers } from "../plugin-workspaces.js";
import { listExpiredNativeRunnerAuthorities } from "../native-runtime/native-runner-checkpoint.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { preserveWorkspaceRestoreRecoveryMetadataSql } from "../legacy-workspace-restore-recovery.js";
import { preserveCancelledNativeWorkspaces, preserveOrphanedNativeWorkspace } from "../native-runtime/native-failed-workspace-recovery.js";
import { nativeWorkspaceExportPendingForLease, pendingNativeWorkspaceFinalizationCondition } from "../native-runtime/native-workspace-finalization-state.js";
import { expireAbandonedWorkspaceFileHoldsWhenDue, parkAbandonedWorkspaceFilesLease, recordAbandonedWorkspaceFilesRemoved } from "../remote-workspace-abandoned-files-hold.js";
import { stopWarmSandboxesPastWindowWhenDue } from "../warm-sandbox-expiry.js";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import {
  hasStopOnlyCleanup,
  settleStopOnlyCleanup,
} from "../sandbox-stop-and-retain.js";
import { discoverSettledNativeRunProcesses, inheritedLocalExecutionsStopped, inspectSettledNativeRunProcess, PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, recordNativeLocalProcessStopInTransaction, retryPendingSettledNativeRunProcesses } from "../native-local-process-stop.js";
import { checkReusedRunnerStops } from "./reused-runner-stop-checks.js";
import { portableTaskPreparationLeaseId } from "../plugin-task-ownership.js";
import { retireInheritedRemoteRunnerIdentity } from "../native-runtime/native-inherited-runner-retry.js";
import {
  LEGACY_LIVE_OWNER_SETTLE_GRACE_MS,
  handoffLegacyControllerPreparation,
  legacyControllerBootId,
  liveLegacyControllerExpiresAt,
  proveLegacyController,
  revokeExpiredLegacyControllerWithState,
} from "../legacy-controller-lease.js";
import { proveOwnerGone } from "../owner-proof.js";
import { preparingControllerOwnerStamp } from "../native-runtime/native-owner-stamps.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";
import { readEnvironmentStopFailure, type PluginEnvironmentStopFailure } from "@paperclipai/plugin-sdk";
import { runUsedConversationAdapter } from "../conversation-continuation.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../legacy-execution-recovery.js";
import { reconcileRetainedWorkspaces } from "../workspace-recovery.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { sweepOrphanedRunScratch, type RunScratchSweepRunState } from "../run-scratch.js";
import { isHeartbeatRunTerminalStatus } from "./run-lifecycle.js";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import {
  claimNativeRestartRecoveries,
  closeIdleWarmNativeSessionsForRestart,
  parkIdleWarmNativeSessionsForShutdown,
  currentNativeControllerIdentity,
  dispatchNativeSessionResumptions,
  detachNativeSessionsForRestart,
  isNativeSessionId,
  NATIVE_RESTART_RECOVERY_FAILED,
  readNativeWorkspaceSyncReference,
  type NativeRestartRecoveryClaim,
  reconcileNativeFinalizations,
  reconcileRetainedNativeSessionCleanup,
} from "../native-runtime/index.js";
import { NATIVE_ATTACHMENT_SHUTDOWN_WAIT_MS, settleNativeRunAttachments } from "../native-runtime/native-run-attachments.js";
import { settleUnstartedNativeSessionResume } from "../native-runtime/native-failed-run-owner-release.js";
import { runningProcesses } from "../../adapters/index.js";
import { parseObject } from "../../adapters/utils.js";
import {
  isNativeRunnerOwnershipHeld,
  NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE,
} from "../native-runtime/native-runner-ownership.js";
import { performance } from "node:perf_hooks";
import { buildProcessLossDiagnostic } from "../process-loss-diagnostics.js";
import { logActivity, persistActivity } from "../activity-log.js";
import { proveRunProcessGone } from "../run-process-owner.js";
import { LEGACY_HOST_FALLBACK_EVENT } from "../native-runtime/native-restart-recovery.js";
import { releaseRuntimeServicesForRun } from "../workspace-runtime.js";
import { isProcessGroupAlive } from "../local-service-supervisor.js";
import {
  findMissingHotRestartSnapshotRunIds,
  readHotRestartIntent,
  removeHotRestartIntent,
  shouldHonorHotRestartIntentForProcess,
  writeHotRestartReport,
  writeHotRestartShutdownSnapshot,
  type HotRestartIntentRun,
  type HotRestartReportRun,
} from "../hot-restart.js";
import { serverVersion } from "../../version.js";
import { adapterExecutionControls, waitForAdapterStop } from "../adapter-execution-control.js";
import { allowLegacyShutdownWorkspaceCleanup, beginLegacyShutdownWorkspaceSettlement, finishLegacyShutdownWorkspaceSettlement, maintainLegacyShutdownWorkspaceSettlement, sweepLegacyShutdownWorkspaceSettlements } from "../legacy-shutdown-workspace-settlement.js";

import type { environmentService } from "../environments.js";
import type { environmentRuntimeService, ProviderResourceDisposition } from "../environment-runtime.js";
import type { agentInstructionWorkingCopyService } from "../agent-instruction-working-copies.js";
import type { createHeartbeatRunState } from "./run-state.js";
import { failedRunRetryBudgetSpent, type HeartbeatRetryDependencies, type createHeartbeatRetries } from "./retries.js";
import { serverRestartBudgetSpent } from "../execution-recovery-attempt.js";
import type { CancelRunOptions } from "./run-control.js";
import { requestRestartInterruptedTurnRetry } from "./restart-interrupted-turn.js";
import { isYieldingRunStarts, RUN_START_YIELD_RECHECK_MS } from "../run-start-handover.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type HeartbeatRetries = ReturnType<typeof createHeartbeatRetries>;

const activeRecoveryRunColumns = {
  ...getTableColumns(heartbeatRuns),
  contextSnapshot: sql<Record<string, unknown> | null>`jsonb_build_object(
    'wakeReason', ${heartbeatRuns.contextSnapshot} -> 'wakeReason',
    'issueId', ${heartbeatRuns.contextSnapshot} -> 'issueId',
    'nativeQuestionCancellation', ${heartbeatRuns.contextSnapshot} -> 'nativeQuestionCancellation'
  )`.as("contextSnapshot"),
  runnerProfileJson: sql<Record<string, unknown> | null>`jsonb_build_object(
    'nativeStartupContext', ${heartbeatRuns.runnerProfileJson} -> 'nativeStartupContext',
    'nativeWorkspaceSync', ${heartbeatRuns.runnerProfileJson} -> 'nativeWorkspaceSync',
    'remoteWorkspace', ${heartbeatRuns.runnerProfileJson} -> 'remoteWorkspace'
  )`.as("runnerProfileJson"),
  stdoutExcerpt: sql<string | null>`NULL`.as("stdoutExcerpt"),
  stderrExcerpt: sql<string | null>`NULL`.as("stderrExcerpt"),
} as const;

/** Recovery owns reconciliation; the service retains execution and lifecycle effects. */
export interface HeartbeatRecoveryDependencies extends Omit<Pick<HeartbeatRetryDependencies,
  "getAgent" | "appendRunEvent" | "setRunStatusIfRunning" |
  "setWakeupStatus" | "releaseIssueExecutionAndPromote" | "finalizeAgentStatus">, "releaseIssueExecutionAndPromote"> {
  releaseIssueExecutionAndPromote: (
    run: Pick<HeartbeatRun, "id" | "companyId">,
    options?: { suppressImmediateRecovery?: boolean },
  ) => Promise<unknown>;
  enterShutdown: () => void;
  getRun: (runId: string, options?: Parameters<ReturnType<typeof createHeartbeatRunState>["getRun"]>[1]) => Promise<
    Awaited<ReturnType<ReturnType<typeof createHeartbeatRunState>["getRun"]>> | null
  >;
  getRunWorkspaceSettlement: ReturnType<typeof createHeartbeatRunState>["getRunWorkspaceSettlement"];
  environmentRuntime: ReturnType<typeof environmentRuntimeService>;
  pluginWorkerManager?: WorkspaceWorkers;
  environmentsSvc: Pick<ReturnType<typeof environmentService>, "getById" | "getLeaseById" | "releaseLease">;
  instructionCopies: Pick<ReturnType<typeof agentInstructionWorkingCopyService>, "recoverStopped" | "recoverCaptured">;
  runtimeEnv: Record<string, string | undefined>;
  // Preserve the module-wide sets shared by scheduler and route service instances.
  activeRunExecutions: Set<string>;
  activeRunExecutionPromises: Set<Promise<void>>;
  scheduleBoundedRetryForRun: HeartbeatRetries["scheduleBoundedRetryForRun"];
  scheduleInteractionContinuationInfrastructureRetryIfEligible: HeartbeatRetries["scheduleInteractionContinuationInfrastructureRetryIfEligible"];
  timerClaimWasFirstHeartbeat: HeartbeatRetries["timerClaimWasFirstHeartbeat"];
  executeRun: (runId: string, options?: {
    nativeLeaseOwner?: string;
    nativeResumeClaim?: { leaseOwner: string; attempt: number };
    nativeRestartRecovery?: NativeRestartRecoveryClaim;
    portablePreparationLeaseId?: string;
    onNativeExecutionLeaseAcquired?: () => Promise<void>;
  }) => Promise<void>;
  scheduleNativeSessionResumeDispatch: (runId: string, nextAttemptAt: Date, mode?: "restart") => void;
  cancelHeartbeatNativeRun: (input: {
    db: Db; runId: string; reason: string; runtimeMode: string | null;
  }) => Promise<unknown>;
  terminateHeartbeatRunProcess: (input: {
    pid: number | null | undefined;
    processGroupId: number | null | undefined;
    graceMs?: number;
  }) => Promise<void>;
  setRunStatus: (runId: string, status: string, patch?: Partial<typeof heartbeatRuns.$inferInsert>) => Promise<HeartbeatRun | null>;
  setRunStatusFromLive: (runId: string, status: string, fromStatuses: string[], patch?: Partial<typeof heartbeatRuns.$inferInsert>,
    failureReport?: undefined, cancellationCondition?: SQL, options?: { onlyWhileNativeLeaseLapsed?: true }) => Promise<{
    updated: boolean;
    run: HeartbeatRun | null;
  }>;
  mergeRunStopMetadataForAgent: (
    agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">,
    outcome: "succeeded" | "interrupted" | "failed" | "cancelled" | "timed_out",
    options?: {
      resultJson?: Record<string, unknown> | null;
      conversationContinuationEligible?: boolean;
      errorCode?: string | null;
      errorMessage?: string | null;
    },
  ) => Record<string, unknown> | null;
  classifyAndPersistRunLiveness: (run: HeartbeatRun, resultJson?: Record<string, unknown> | null) => Promise<HeartbeatRun | null>;
  releaseEnvironmentLeasesForRun: (input: {
    runId: string;
    companyId: string;
    agentId: string;
    status: string | null | undefined;
    failureReason?: string | null;
    providerResourceDisposition?: ProviderResourceDisposition;
    respectCleanupDeadlines?: boolean;
    deferProviderCleanup?: boolean;
  }) => Promise<void>;
  acknowledgeRemoteStop: (runId: string, companyId: string) => Promise<void>;
  resumeRemoteStopComments: (run: HeartbeatRun) => Promise<void>;
  dispatchPendingNativeStatusWakeups: () => Promise<unknown>;
  cancelRunInternal: (runId: string, reason?: string, options?: Pick<CancelRunOptions, "resultJson" | "expectedStatus" | "errorCode" | "nativeStopRecovery" | "suppressImmediateRecovery">) => Promise<unknown>;
  startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
}

export const DETACHED_PROCESS_ERROR_CODE = "process_detached";

const NATIVE_OWNERSHIP_UNVERIFIED_MESSAGE =
  "Native execution ownership could not be verified; automatic recovery is blocked";

const EARLY_NATIVE_HAND_OFF_DRAIN_WAIT_MS = 30_000;

// The reaper sweeps at most this many pending_cleanup leases per tick.
const PENDING_CLEANUP_SWEEP_PAGE_SIZE = 20;
// An environment delete tries each of that environment's cleanups once, from
// one snapshot, so the request does not stop after a sweep page.
const ENVIRONMENT_CLEANUP_RETRY_LIMIT = 1_000;

const pendingCleanupAttemptsInFlight = new Set<string>();

// The reaper stores its retry state in the lease metadata (the attempt cap and
// count key live in environment-cleanup-state.ts).
const PENDING_CLEANUP_CAP_WARNED_METADATA_KEY = "pendingCleanupRetryCapWarned";

// The reaper sweeps at most this many orphaned active leases per tick.
const ORPHANED_ACTIVE_LEASE_SWEEP_PAGE_SIZE = 20;

// One recovery call settles at most this many terminal runs' active leases.
const ORPHANED_RUN_LEASE_PAGE_SIZE = 100;

// A provider or plugin destroy rejection can carry a bearer credential, a
// signed URL, or provider response detail in its name, code, message, cause, or
// stack. The exception fields cross the server boundary, so they are not a
// trusted enum. The pending_cleanup sweep logs never read these fields. Each
// catch site logs a constant, locally generated `errorKind` instead, plus at most
// the closed stop-failure reason that `readEnvironmentStopFailure` validates.
const PENDING_CLEANUP_RETRY_ERROR_KIND = "destroy_failed";

const PENDING_CLEANUP_TERMINAL_STOP_ERROR_KIND = "provider_stop_terminal";

const PENDING_CLEANUP_SWEEP_ERROR_KIND = "sweep_failed";

const ORPHANED_ACTIVE_LEASE_SWEEP_ERROR_KIND = "orphaned_active_lease_sweep_failed";

function pendingCleanupRetryDueSql(explicitRetry = false) {
  return sql`case
    when ${explicitRetry} and coalesce(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') != 'true' then true
    else ${pendingCleanupDeadlineSql()} <= ${Date.now()} end`;
}

// Read the stored cap-warned flag as a safe boolean, directly in SQL. A
// malformed value reads as false, so the boolean cast never throws.
function pendingCleanupCapWarnedSql() {
  return sql`coalesce(
    case
      when jsonb_typeof(${environmentLeases.metadata} -> ${PENDING_CLEANUP_CAP_WARNED_METADATA_KEY}) = 'boolean'
        then (${environmentLeases.metadata} ->> ${PENDING_CLEANUP_CAP_WARNED_METADATA_KEY})::boolean
      else false
    end,
    false
  )`;
}

export const CANCELLABLE_HEARTBEAT_RUN_STATUSES = [
  "queued",
  "running",
  "scheduled_retry",
] as const;

const NATIVE_QUESTION_CANCELLATION_CONTEXT_KEY = "nativeQuestionCancellation";

export { HEARTBEAT_RUN_TERMINAL_STATUSES };

const SESSIONED_LOCAL_ADAPTERS = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "hermes_local",
  "kimi_local",
  "opencode_local",
  "pi_local",
]);

function isTrackedLocalChildProcessAdapter(adapterType: string) {
  return SESSIONED_LOCAL_ADAPTERS.has(adapterType);
}

// A positive liveness check means some process currently owns the PID.
// On Linux, PIDs can be recycled, so this is a best-effort signal rather
// than proof that the original child is still alive.
export function isProcessAlive(pid: number | null | undefined) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    return false;
  }
}

function buildProcessLossMessage(
  run: {
    processPid: number | null;
    processGroupId: number | null;
  },
  options?: { descendantOnly?: boolean },
) {
  if (options?.descendantOnly && run.processGroupId) {
    return `Process lost -- parent pid ${run.processPid ?? "unknown"} exited, but descendant process group ${run.processGroupId} was still alive and was terminated`;
  }
  if (run.processPid) {
    return `Process lost -- child pid ${run.processPid} is no longer running`;
  }
  if (run.processGroupId) {
    return `Process lost -- process group ${run.processGroupId} is no longer running`;
  }
  return "Process lost -- server may have restarted";
}

function readHotRestartAdoptionMetadata(
  resultJson: Record<string, unknown> | null | undefined,
) {
  const result = parseObject(resultJson);
  const hotRestart = parseObject(result.hotRestart);
  if (hotRestart.adopted !== true || typeof hotRestart.adoptedAt !== "string")
    return null;
  return hotRestart;
}

function mergeHotRestartAdoptionResultJson(
  resultJson: Record<string, unknown> | null | undefined,
  input: {
    adoptedAt: Date;
    previousServerPid: number;
    newServerPid: number;
    previousServerVersion: string | null;
    newServerVersion: string;
    processPid: number | null;
    processGroupId: number | null;
  },
) {
  const result = parseObject(resultJson);
  const existing = parseObject(result.hotRestart);
  return {
    ...result,
    hotRestart: {
      ...existing,
      adopted: true,
      adoptedAt: input.adoptedAt.toISOString(),
      previousServerPid: input.previousServerPid,
      newServerPid: input.newServerPid,
      previousServerVersion: input.previousServerVersion,
      newServerVersion: input.newServerVersion,
      processPid: input.processPid,
      processGroupId: input.processGroupId,
    },
  };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Restart recovery shares the service lifecycle callbacks and execution ownership. */
export function createHeartbeatRecovery(db: Db, dependencies: HeartbeatRecoveryDependencies) {
  const runsHandedOffByThisController = new Set<string>();
  const markHandedOffByThisController = (runId: string) => {
    runsHandedOffByThisController.add(runId);
    markRunHandedOffForShutdown(runId);
  };
  const {
    enterShutdown,
    scheduleBoundedRetryForRun,
    appendRunEvent,
    environmentRuntime,
    scheduleNativeSessionResumeDispatch,
    getRun,
    getRunWorkspaceSettlement,
    executeRun,
    activeRunExecutionPromises,
    cancelHeartbeatNativeRun,
    terminateHeartbeatRunProcess,
    setRunStatusIfRunning,
    mergeRunStopMetadataForAgent,
    setWakeupStatus,
    classifyAndPersistRunLiveness,
    releaseEnvironmentLeasesForRun,
    releaseIssueExecutionAndPromote,
    finalizeAgentStatus,
    timerClaimWasFirstHeartbeat,
    environmentsSvc,
    acknowledgeRemoteStop,
    resumeRemoteStopComments,
    setRunStatusFromLive,
    instructionCopies,
    dispatchPendingNativeStatusWakeups,
    runtimeEnv,
    cancelRunInternal,
    activeRunExecutions,
    setRunStatus,
    getAgent,
    scheduleInteractionContinuationInfrastructureRetryIfEligible,
    startNextQueuedRunForAgent,
  } = dependencies;
  const scheduledRetryCancellation = createScheduledRetryCancellationRecovery(db, cancelRunInternal);

  async function enqueueProcessLossRetry(
    run: typeof heartbeatRuns.$inferSelect,
    agent: typeof agents.$inferSelect,
    now: Date,
  ) {
    // Completion deliveries own their durable bounded retry and reply identity.
    // A second process-loss retry would compete for the same outbox input.
    if (run.contextSnapshot?.wakeReason === CHAT_COMPLETION_WAKE_REASON &&
        Array.isArray(run.contextSnapshot?.chatCompletionDeliveryIds)) return null;
    // Native sessions have their own fenced same-run controller. Legacy
    // bootstrap recovery shares the durable delay and incident counter with
    // transient retries; process loss must not open a second retry budget.
    if (run.runtimeMode === "native" || await legacyExecutionNeedsReconciliationWithEvidence(db, run))
      return null;
    const scheduled = await scheduleBoundedRetryForRun(run, agent, { now });
    return scheduled.outcome === "scheduled" ? scheduled.run : null;
  }

  function toHotRestartIntentRun(input: {
    run: typeof heartbeatRuns.$inferSelect;
    adapterType: string;
  }): HotRestartIntentRun {
    const context = parseObject(input.run.contextSnapshot);
    return {
      runId: input.run.id,
      companyId: input.run.companyId,
      agentId: input.run.agentId,
      adapterType: input.adapterType,
      status: input.run.status,
      processPid: input.run.processPid ?? null,
      processGroupId: input.run.processGroupId ?? null,
      issueId: readNonEmptyString(context.issueId),
      runtimeMode: input.run.runtimeMode,
      nativeSessionId: input.run.nativeSessionId,
      runnerInstanceId: input.run.runnerInstanceId,
      processStartedAt: input.run.processStartedAt?.toISOString() ?? null,
    };
  }

  function isServerStdioBoundHotRestartRun(input: {
    run: typeof heartbeatRuns.$inferSelect;
    adapterType: string;
    adapterConfig: unknown;
  }) {
    const context = parseObject(input.run.contextSnapshot);
    if (
      context.processTopology === "server_stdio" ||
      context.executionEngine === "acp"
    ) {
      return true;
    }
    if (
      context.processTopology === "detached" ||
      context.executionEngine === "cli"
    ) {
      return false;
    }
    if (
      !["claude_local", "codex_local", "gemini_local"].includes(
        input.adapterType,
      )
    ) {
      return false;
    }
    return (
      readNonEmptyString(parseObject(input.adapterConfig).engine) !== "cli"
    );
  }

  async function prepareHotRestartShutdown(
    signal: "SIGINT" | "SIGTERM",
    now = new Date(),
    abort?: AbortSignal,
  ) {
    enterShutdown();
    const idleSessions = await closeIdleWarmNativeSessionsForRestart();
    if (idleSessions.failed > 0) {
      logger.warn({ idleSessions }, "idle native session cleanup failed before controller shutdown");
    }
    abort?.throwIfAborted();
    let intent: Awaited<ReturnType<typeof readHotRestartIntent>>;
    try {
      intent = await readHotRestartIntent();
    } catch (err) {
      logger.warn(
        { err },
        "failed to read hot-restart intent; falling back to normal shutdown drain",
      );
      return {
        mode: "read_error" as const,
        skipDrain: false as const,
        activeRunIds: [] as string[],
      };
    }

    if (!intent)
      return {
        mode: "not_requested" as const,
        skipDrain: false as const,
        activeRunIds: [] as string[],
      };
    if (intent.drainRequired)
      return {
        mode: "drain_required" as const,
        skipDrain: false as const,
        activeRunIds: [] as string[],
      };
    if (!shouldHonorHotRestartIntentForProcess(intent)) {
      logger.warn(
        { expectedPid: intent.previousServerPid, currentPid: process.pid },
        "hot-restart intent targets a different server pid; falling back to normal shutdown drain",
      );
      return {
        mode: "pid_mismatch" as const,
        skipDrain: false as const,
        activeRunIds: [] as string[],
      };
    }

    const activeRuns = await db
      .select({
        run: heartbeatRuns,
        adapterType: agents.adapterType,
        adapterConfig: agents.adapterConfig,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(eq(heartbeatRuns.status, "running"));
    abort?.throwIfAborted();
    const snapshotRuns = activeRuns.map(toHotRestartIntentRun);
    const intentWithVersion = {
      ...intent,
      previousServerVersion: intent.previousServerVersion ?? serverVersion,
    };

    const serverStdioRuns = activeRuns.filter(isServerStdioBoundHotRestartRun);
    if (serverStdioRuns.length > 0) {
      const activeServerStdioRunIds = serverStdioRuns.map(({ run }) => run.id);
      await writeHotRestartShutdownSnapshot({
        intent: intentWithVersion,
        signal,
        activeRuns: snapshotRuns,
        drainReason: "active_acp_run",
        drainRunIds: activeServerStdioRunIds,
        capturedAt: now,
      });

      logger.warn(
        {
          signal,
          previousServerPid: intent.previousServerPid,
          activeRunIds: snapshotRuns.map((run) => run.runId),
          activeServerStdioRunIds,
          drainReason: "active_acp_run",
        },
        "server-stdio agent run prevents hot-restart adoption; using graceful drain and retry",
      );

      return {
        mode: "acp_drain_required" as const,
        skipDrain: false as const,
        activeRunIds: snapshotRuns.map((run) => run.runId),
        activeAcpRunIds: activeServerStdioRunIds,
        drainRunIds: activeServerStdioRunIds,
        drainReason: "active_acp_run" as const,
      };
    }

    await writeHotRestartShutdownSnapshot({
      intent: intentWithVersion,
      signal,
      activeRuns: snapshotRuns,
      capturedAt: now,
    });
    for (const { run } of activeRuns) {
      abort?.throwIfAborted();
      await appendRunEvent(run, {
        eventType: "lifecycle",
        stream: "system",
        level: "info",
        message:
          "Hot restart requested; leaving child process alive for startup adoption",
        payload: {
          signal,
          previousServerPid: intent.previousServerPid,
          previousServerVersion: intentWithVersion.previousServerVersion,
          processPid: run.processPid ?? null,
          processGroupId: run.processGroupId ?? null,
        },
      });
    }

    const nativeRunIds = activeRuns
      .filter(
        ({ run, adapterType }) =>
          adapterType === "paperclip_runner" &&
          isNativeSessionId(run.nativeSessionId),
      )
      .map(({ run }) => run.id);
    abort?.throwIfAborted();
    for (const runId of nativeRunIds) markHandedOffByThisController(runId);
    const detachedNativeSessions =
      await detachNativeSessionsForRestart(nativeRunIds);

    logger.info(
      {
        signal,
        previousServerPid: intent.previousServerPid,
        activeRunIds: snapshotRuns.map((run) => run.runId),
        detachedNativeSessions,
      },
      "hot-restart shutdown snapshot captured; skipping graceful run drain",
    );

    return {
      mode: "hot_restart" as const,
      skipDrain: true as const,
      activeRunIds: snapshotRuns.map((run) => run.runId),
    };
  }

  async function reconcileHotRestartAdoption(now = new Date()) {
    let intent: Awaited<ReturnType<typeof readHotRestartIntent>>;
    try {
      intent = await readHotRestartIntent();
    } catch (err) {
      logger.warn(
        { err },
        "failed to read hot-restart intent on startup; skipping adoption",
      );
      return {
        mode: "read_error" as const,
        adoptedRunIds: [] as string[],
        finalizedWhileDownRunIds: [] as string[],
        lostRunIds: [] as string[],
        skippedRunIds: [] as string[],
      };
    }
    if (!intent) {
      return {
        mode: "not_requested" as const,
        adoptedRunIds: [] as string[],
        finalizedWhileDownRunIds: [] as string[],
        lostRunIds: [] as string[],
        skippedRunIds: [] as string[],
      };
    }

    if (!intent.shutdownSnapshot) {
      const log = intent.drainRequired
        ? logger.info.bind(logger)
        : logger.warn.bind(logger);
      log(
        {
          previousServerPid: intent.previousServerPid,
          preflightActiveRunIds: intent.preflightActiveRunIds,
          drainReason: intent.drainReason ?? null,
        },
        intent.drainRequired
          ? "drain-required restart intent has no adoption snapshot"
          : "hot-restart intent present but shutdown snapshot is missing; no runs can be adopted",
      );
    }
    const candidates = intent.shutdownSnapshot?.activeRuns ?? [];
    const missingSnapshotRunIds = findMissingHotRestartSnapshotRunIds(intent);
    const reconciliationRunIds = [
      ...new Set([
        ...candidates.map((run) => run.runId),
        ...missingSnapshotRunIds,
      ]),
    ];
    const currentRows =
      reconciliationRunIds.length > 0
        ? await db
            .select({
              run: heartbeatRuns,
              adapterType: agents.adapterType,
            })
            .from(heartbeatRuns)
            .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
            .where(inArray(heartbeatRuns.id, reconciliationRunIds))
        : [];
    const currentByRunId = new Map(currentRows.map((row) => [row.run.id, row]));

    const reportRuns: HotRestartReportRun[] = [];
    const adoptedRunIds: string[] = [];
    const finalizedWhileDownRunIds: string[] = [];
    const lostRunIds: string[] = [];
    const skippedRunIds: string[] = [];

    const classify = (
      candidate: HotRestartIntentRun,
      classification: HotRestartReportRun["classification"],
      reason: string,
      patch?: Partial<HotRestartIntentRun>,
    ) => {
      const run = {
        ...candidate,
        ...patch,
        classification,
        reason,
      } satisfies HotRestartReportRun;
      reportRuns.push(run);
      if (classification === "adopted") adoptedRunIds.push(candidate.runId);
      else if (classification === "finalized_while_down")
        finalizedWhileDownRunIds.push(candidate.runId);
      else if (classification === "lost") lostRunIds.push(candidate.runId);
      else skippedRunIds.push(candidate.runId);
    };

    for (const runId of missingSnapshotRunIds) {
      const current = currentByRunId.get(runId);
      if (!current) {
        finalizedWhileDownRunIds.push(runId);
        continue;
      }

      const candidate = toHotRestartIntentRun(current);
      if (current.run.status !== "running") {
        classify(
          candidate,
          "finalized_while_down",
          `run_status_${current.run.status}`,
        );
      } else {
        classify(candidate, "lost", "missing_shutdown_snapshot");
      }
    }

    if (lostRunIds.length > 0) {
      logger.error(
        { previousServerPid: intent.previousServerPid, lostRunIds },
        "hot-restart shutdown snapshot omitted live preflight runs; reporting them as lost",
      );
    }

    for (const candidate of candidates) {
      const current = currentByRunId.get(candidate.runId);
      if (!current) {
        classify(candidate, "finalized_while_down", "run_row_missing");
        continue;
      }

      const { run, adapterType } = current;
      const patch = {
        adapterType,
        status: run.status,
        processPid: run.processPid ?? candidate.processPid,
        processGroupId: run.processGroupId ?? candidate.processGroupId,
      };

      if (run.status !== "running") {
        classify(
          candidate,
          "finalized_while_down",
          `run_status_${run.status}`,
          patch,
        );
        continue;
      }

      const hasSelectiveAcpDrain =
        intent.drainReason === "active_acp_run" &&
        (intent.drainRunIds?.length ?? 0) > 0;
      if (
        hasSelectiveAcpDrain &&
        intent.drainRunIds?.includes(candidate.runId)
      ) {
        // A selective ACP drain is expected to persist a terminal row before
        // the new server starts. If the process was terminated but that write
        // failed, surface the run as lost instead of hiding it as an expected
        // drain skip.
        classify(candidate, "lost", "selective_drain_not_finalized", patch);
        continue;
      }
      if (intent.drainRequired && !hasSelectiveAcpDrain) {
        classify(candidate, "skipped", "drain_required", patch);
        continue;
      }

      if (run.runtimeMode === "native" && adapterType === "paperclip_runner") {
        classify(candidate, "skipped", "native_restart_recovery_owned", patch);
        continue;
      }

      if (!isTrackedLocalChildProcessAdapter(adapterType)) {
        classify(
          candidate,
          "skipped",
          "adapter_not_local_child_process",
          patch,
        );
        continue;
      }

      const processPid = run.processPid ?? candidate.processPid;
      const processGroupId = run.processGroupId ?? candidate.processGroupId;
      if (!processPid && !processGroupId) {
        classify(candidate, "lost", "missing_process_metadata", patch);
        continue;
      }
      // The shared prover decides. Only a proven-gone child is lost; an
      // unprovable one is never released, so it stays adopted and the
      // active-execution reaper keeps holding it (Stop is its operator action).
      const processProof = await proveRunProcessGone({ processPid, processGroupId,
        processStartedAt: run.processStartedAt, processHostHash: run.processHostHash }, "hot_restart_adoption_marker");
      if (!processProof || processProof.verdict === "gone") {
        classify(candidate, "lost", "process_not_alive", patch);
        continue;
      }

      const resultJson = mergeHotRestartAdoptionResultJson(
        parseObject(run.resultJson),
        {
          adoptedAt: now,
          previousServerPid: intent.previousServerPid,
          newServerPid: process.pid,
          previousServerVersion: intent.previousServerVersion,
          newServerVersion: serverVersion,
          processPid,
          processGroupId,
        },
      );
      const updated = await db
        .update(heartbeatRuns)
        .set({
          resultJson: preserveWorkspaceRestoreRecoveryMetadataSql(resultJson, true),
          error:
            run.errorCode === DETACHED_PROCESS_ERROR_CODE ? null : run.error,
          errorCode:
            run.errorCode === DETACHED_PROCESS_ERROR_CODE
              ? null
              : run.errorCode,
          updatedAt: now,
        })
        .where(
          and(
            eq(heartbeatRuns.id, run.id),
            eq(heartbeatRuns.status, "running"),
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? null);

      if (!updated) {
        const latest = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, run.id))
          .then((rows) => rows[0] ?? null);
        if (latest && latest.status !== "running") {
          classify(
            candidate,
            "finalized_while_down",
            `run_status_${latest.status}`,
            patch,
          );
        } else {
          classify(candidate, "lost", "adoption_update_not_applied", patch);
        }
        continue;
      }

      await appendRunEvent(updated, {
        eventType: "lifecycle",
        stream: "system",
        level: "info",
        message: "Adopted live child process after hot restart",
        payload: {
          previousServerPid: intent.previousServerPid,
          newServerPid: process.pid,
          previousServerVersion: intent.previousServerVersion,
          newServerVersion: serverVersion,
          processPid,
          processGroupId,
        },
      });
      classify(
        candidate,
        "adopted",
        processProof.reason === "process_group_alive" ? "process_group_alive" : "process_pid_alive",
        patch,
      );
    }

    const report = await writeHotRestartReport({
      version: 1,
      requestedAt: intent.requestedAt,
      completedAt: now.toISOString(),
      drainRequired: intent.drainRequired,
      drainReason:
        intent.drainReason ?? (intent.drainRequired ? "requested" : null),
      previousServerPid: intent.previousServerPid,
      newServerPid: process.pid,
      previousServerVersion: intent.previousServerVersion,
      newServerVersion: serverVersion,
      adoptedRunIds,
      finalizedWhileDownRunIds,
      lostRunIds,
      skippedRunIds,
      runs: reportRuns,
    });
    await removeHotRestartIntent(undefined, intent);

    logger.info(
      {
        previousServerPid: report.previousServerPid,
        newServerPid: report.newServerPid,
        adoptedRunIds,
        finalizedWhileDownRunIds,
        lostRunIds,
        missingSnapshotRunIds,
        skippedRunIds,
      },
      "hot-restart adoption report written",
    );

    return {
      mode: "reported" as const,
      adoptedRunIds,
      finalizedWhileDownRunIds,
      lostRunIds,
      skippedRunIds,
    };
  }

  async function recoverNativeRunsAfterRestart(now = new Date(), runIds?: string[], options?: { skipDelegatedWork?: boolean; trigger?: "same_run_retry" }) {
    // A hard kill cannot release its accepted results the way a graceful drain
    // does. The shared ownership path settles each lease whose controller is
    // proven gone, so the finalization below settles it now instead of after
    // lease expiry. The periodic reconciler pass covers any it misses.
    const releasedResults = await settleOwnableKind(db, "native_accepted_result_lease", { now, runIds,
      skipRunIds: activeRunExecutions });
    for (const released of releasedResults) {
      if (!released.runId) continue;
      const run = await getRun(released.runId).catch(() => null);
      if (run) await appendRunEvent(run, { eventType: "native.recovery.transition", stream: "system", level: "info",
        message: "Server restart released the accepted native result of a stopped controller for finalization",
        payload: { restartKind: "hard", runnerDisposition: "awaiting_result_finalization", reason: released.reason },
      }).catch(error => logger.warn({ err: error, runId: released.runId }, "failed to record released native result lease"));
    }
    // Finalizer and cleanup leases of a stopped holder, so the finalization
    // and cleanup below run now. A failure is retried by the reconciler pass.
    for (const kind of ["native_finalizer_lease", "native_cleanup_lease"]) {
      await settleOwnableKind(db, kind, { now, runIds })
        .catch(error => logger.warn({ err: error, kind }, "failed to settle native token leases at restart"));
    }
    if (!runIds && !options?.skipDelegatedWork) {
      await reconcileRetainedWorkspaces(db, environmentRuntime, resumeRemoteStopComments);
      await reconcileNativeFinalizations(db, undefined, {
        environmentRuntime,
        pluginWorkerManager: dependencies.pluginWorkerManager,
        onWorkspaceSettled: settleRecoveredNativeWorkspace,
      });
      await preserveCancelledNativeWorkspaces(db);
      scheduleRetainedNativeSessionCleanup();
    }
    const intent = await readHotRestartIntent().catch((error) => {
      logger.warn(
        { err: error },
        "failed to read hot-restart intent before native startup recovery",
      );
      return null;
    });
    const restartKind = intent ? ("hot" as const) : ("hard" as const);
    const previousStartedAt = intent?.previousServerStartedAt
      ? new Date(intent.previousServerStartedAt)
      : null;
    const scheduledNativeRetries = await db
      .select({
        runId: nativeRunFinalizations.runId,
        nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
        recoveryState: nativeRunFinalizations.recoveryState,
      })
      .from(nativeRunFinalizations)
      .innerJoin(
        heartbeatRuns,
        eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      )
      .where(
        and(
          runIds ? inArray(nativeRunFinalizations.runId, runIds) : undefined,
          eq(heartbeatRuns.runtimeMode, "native"),
          inArray(heartbeatRuns.status, ["running", "failed"]),
          isNull(nativeRunFinalizations.resultId),
          eq(nativeRunFinalizations.phase, "retryable_failure"),
          legacyWorkspaceRecoveryNotMigrated(),
          or(gt(nativeRunFinalizations.nextAttemptAt, now), eq(nativeRunFinalizations.failureCode, NATIVE_RETAINED_OWNER_WAIT)),
        ),
      );
    for (const scheduled of scheduledNativeRetries) {
      if (scheduled.nextAttemptAt) {
        if (scheduled.recoveryState === "bootstrap_incomplete") {
          scheduleNativeSessionResumeDispatch(
            scheduled.runId,
            scheduled.nextAttemptAt,
            "restart",
          );
        } else {
          scheduleNativeSessionResumeDispatch(
            scheduled.runId,
            scheduled.nextAttemptAt,
          );
        }
      }
    }
    const preparationRenewals = new Map<string, NativeExecutionLeaseRenewal>();
    try {
      const dispositions = await claimNativeRestartRecoveries({
        onClaim: (claim, scope) => {
          if (!scope.remote) return;
          // Start before the rest of the batch or its event writes can delay dispatch.
          preparationRenewals.set(claim.runId, startNativeSessionExecutionLeaseRenewal({
            db, ...scope, runId: claim.runId, leaseOwner: claim.leaseOwner,
            attempt: claim.providerAttempt,
            onLost: () => detachNativeSessionsForRestart([claim.runId], claim.leaseOwner),
          }));
        },
        db,
        liveRunExecutions: activeRunExecutions,
        handedOffForShutdown: isRunHandedOffForShutdown,
        handedOffByThisController: runId => runsHandedOffByThisController.has(runId),
        runIds,
        restartKind,
        recoveryRequestId: intent?.recoveryRequestId ?? null,
        coordinatedPreviousController: intent
          ? {
              pid: intent.previousServerPid,
              processStartedAt:
                previousStartedAt && !Number.isNaN(previousStartedAt.getTime())
                  ? previousStartedAt
                  : null,
            }
          : null,
        now,
      });

      const claims = dispositions.filter(
        (disposition): disposition is NativeRestartRecoveryClaim =>
          disposition.kind === "reattach_existing_runner" ||
          disposition.kind === "reattach_remote_runner" ||
          disposition.kind === "resume_dead_runner" ||
          disposition.kind === "bootstrap_incomplete",
      );
      if (options?.trigger !== "same_run_retry") noteReattachRunsClaimed(claims.map(claim => claim.runId));
      for (const disposition of dispositions) {
        if (disposition.kind === "settle_local_stop") {
          try {
            await cancelRunInternal(disposition.runId, "Recovered durable native run cancellation", {
              expectedStatus: "running", nativeStopRecovery: { exitedBeforeDispatch: false }, suppressImmediateRecovery: true,
            });
          } catch (err) {
            logger.warn({ err, runId: disposition.runId }, "Failed to settle a local Stop after restart");
            if (disposition.retryAt) scheduleNativeSessionResumeDispatch(disposition.runId, disposition.retryAt, "restart");
          }
          continue;
        }
        if ((disposition.kind === "awaiting_evidence" || disposition.kind === "blocked") && disposition.retryAt) {
          scheduleNativeSessionResumeDispatch(disposition.runId, disposition.retryAt, "restart");
        }
        // No ownership decision was made for a locked row. Writing an event
        // would wait on that same row and defeat the non-blocking startup scan.
        if (disposition.kind === "awaiting_evidence" && disposition.reason === "recovery_rows_busy") continue;
        if (disposition.kind === "blocked" && disposition.transitionUnchanged) continue;
        // Claims are already committed and must still dispatch, so one failed
        // audit write cannot stop the rest of the batch.
        const auditFailed = (error: unknown) => {
          logger.warn({ err: error, runId: disposition.runId }, "failed to record native restart recovery transition");
          return null;
        };
        const run = await getRun(disposition.runId).catch(auditFailed);
        if (run) {
          const isClaim =
            disposition.kind === "reattach_existing_runner" ||
            disposition.kind === "reattach_remote_runner" ||
            disposition.kind === "resume_dead_runner" ||
            disposition.kind === "bootstrap_incomplete";
          await appendRunEvent(run, {
            eventType: "native.recovery.transition",
            stream: "system",
            level: (disposition.kind === "blocked" && disposition.reason !== "unclaimed_failed_predecessor_settled")
              || (disposition.kind === "awaiting_evidence"
                && disposition.reason === NATIVE_RESTART_RECOVERY_FAILED) ? "warn" : "info",
            message:
              disposition.kind === "reattach_existing_runner" ||
              disposition.kind === "reattach_remote_runner"
                ? options?.trigger === "same_run_retry" ? "Reattaching to the existing remote runner to resume this run" : "Recovering the existing native runner process after server restart"
                : disposition.kind === "resume_dead_runner"
                  ? "Resuming the durable native provider session after runner process loss"
                  : disposition.kind === "bootstrap_incomplete"
                    ? "Restarting an incomplete native runner bootstrap on the same heartbeat run"
                    : disposition.kind === "awaiting_evidence" && disposition.reason === NATIVE_RESTART_RECOVERY_FAILED
                      ? "Native restart recovery failed for this run and will retry"
                    : disposition.kind === "awaiting_evidence"
                      ? "Native restart recovery is waiting for safe ownership evidence"
                      : disposition.kind === "already_finalized"
                        ? "Native restart recovery found an already-finalized result"
                        : disposition.reason === "native_startup_cleanup_pending"
                          ? "Native startup timed out; cancellation and verified cleanup are queued"
                          : disposition.reason === "unclaimed_failed_predecessor_settled"
                            ? "Native restart recovery settled an unclaimed failed predecessor so its successor can start"
                            : "Native restart recovery blocked ambiguous or conflicting ownership",
            payload: {
              restartKind: isClaim ? disposition.restartKind : restartKind, ...(options?.trigger ? { trigger: options.trigger } : {}),
              recoveryRequestId: isClaim
                ? disposition.recoveryRequestId
                : (intent?.recoveryRequestId ?? null),
              runnerDisposition: disposition.kind,
              ...(isClaim
                ? {
                    controllerGeneration: disposition.controllerGeneration,
                    providerAttempt: disposition.providerAttempt,
                  }
                : { reason: disposition.reason }),
              ...(disposition.kind === "reattach_existing_runner"
                ? {
                    processPid: disposition.process.pid,
                    processGroupId: disposition.process.processGroupId,
                    processStartedAt: disposition.process.startedAt,
                  }
                : {}),
            },
          }).catch(auditFailed);
        }
      }
      for (const claim of claims) {
        const preparationRenewal = preparationRenewals.get(claim.runId);
        const execution = executeRun(claim.runId, {
          nativeLeaseOwner: claim.leaseOwner,
          nativeRestartRecovery: claim,
          ...(preparationRenewal ? { onNativeExecutionLeaseAcquired: () => preparationRenewal.stop() } : {}),
        }).catch((error) => {
          logger.error(
            { err: error, runId: claim.runId, disposition: claim.kind },
            "native restart recovery execution failed",
          );
        }).then(async () => { await requestRestartInterruptedTurnRetry(db, claim); }).catch((error) => {
          // The failed run keeps its visible Retry; only the automatic request is lost.
          logger.warn({ err: error, runId: claim.runId }, "restart-interrupted turn Retry request failed");
        }).finally(() => preparationRenewal?.stop().catch(() => undefined));
        // The executor releases preparation only after acquiring its own renewal.
        // The finalizer above also covers exits before execution can acquire it.
        preparationRenewals.delete(claim.runId);
        activeRunExecutionPromises.add(execution);
        void execution.finally(() =>
          activeRunExecutionPromises.delete(execution),
        );
      }

      return {
        restartKind,
        claims,
        dispositions,
        scheduledRetryRunIds: scheduledNativeRetries.map((entry) => entry.runId),
        awaitingEvidenceRunIds: dispositions
          .filter((entry) => entry.kind === "awaiting_evidence")
          .map((entry) => entry.runId),
        blockedRunIds: dispositions
          .filter((entry) => entry.kind === "blocked")
          .map((entry) => entry.runId),
      };
    } finally {
      // A failed scan or audit write must not keep abandoned claims alive.
      await Promise.all([...preparationRenewals.values()].map(renewal => renewal.stop().catch(() => undefined)));
    }
  }

  const nativeRunsHandedOffEarly = new Map<string, Promise<boolean>>();

  async function settleEarlyNativeHandOff(runId: string, handOff: Promise<boolean>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([handOff, new Promise<"unfinished">(resolve => {
        timer = setTimeout(() => resolve("unfinished"), EARLY_NATIVE_HAND_OFF_DRAIN_WAIT_MS);
        timer.unref?.();
      })]);
      if (outcome === "unfinished") {
        logger.warn({ runId, waitedMs: EARLY_NATIVE_HAND_OFF_DRAIN_WAIT_MS },
          "early native run hand-off is unfinished at the shutdown drain; the drain hands it off");
      }
      return outcome === true;
    } finally {
      clearTimeout(timer);
    }
  }

  async function suspendNativeRunForShutdown(run: typeof heartbeatRuns.$inferSelect, signal: "SIGINT" | "SIGTERM",
    now: Date, controllerBootId: string, timing?: { detachMs: number; transactionMs: number }) {
    const [owner] = await db.select({ bootId: nativeRunFinalizations.controllerBootId })
      .from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id));
    if (owner?.bootId && owner.bootId !== controllerBootId) return false;
    // A graceful shutdown relinquishes controller authority just like a
    // hot restart. Leaving the old event consumer attached lets its
    // finalizer interrupt/suspend Claude while the next server is adopting
    // the same turn.
    markHandedOffByThisController(run.id);
    const detachStartedAt = performance.now();
    await settleNativeRunAttachments(NATIVE_ATTACHMENT_SHUTDOWN_WAIT_MS, run.id);
    await detachNativeSessionsForRestart([run.id]);
    if (timing) timing.detachMs = Math.round(performance.now() - detachStartedAt);
    const recoveryHistoryEntry = JSON.stringify({
      at: now.toISOString(),
      restartKind: "graceful",
      disposition: "restart_suspended",
      reason: signal,
      processPid: run.processPid,
      processStartedAt: run.processStartedAt?.toISOString() ?? null,
    });
    // An accepted result needs finalization, not a runner reattach. Its
    // execution lease must still be released: the detached executor will
    // not finalize, and the next controller's reconciler skips leased rows.
    // A finalizer lease belongs to finalization already in progress here.
    const transactionStartedAt = performance.now();
    const released = await db.transaction(async tx => {
      await notifyLiveRunRecovery(tx, { companyId: run.companyId, runId: run.id });
      await notifyReattachHandOver(tx, run.id);
      return tx.update(nativeRunFinalizations).set({
        leaseExpiresAt: sql`case when ${nativeRunFinalizations.resultId} is not null
          and ${nativeRunFinalizations.leaseOwner} like 'native-finalizer:%'
          then ${nativeRunFinalizations.leaseExpiresAt} else ${now.toISOString()}::timestamptz end`,
        recoveryState: sql`case when ${nativeRunFinalizations.resultId} is null
          then 'awaiting_runner_reattach' else ${nativeRunFinalizations.recoveryState} end`,
        recoveryHistory: sql`(
          select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
          from jsonb_array_elements(
            coalesce(${nativeRunFinalizations.recoveryHistory}, '[]'::jsonb)
            || jsonb_build_array(${recoveryHistoryEntry}::jsonb)
          ) with ordinality as history(item, ordinal)
          where ordinal > greatest(
            jsonb_array_length(
              coalesce(${nativeRunFinalizations.recoveryHistory}, '[]'::jsonb)
              || jsonb_build_array(${recoveryHistoryEntry}::jsonb)
            ) - 20,
            0
          )
        )`,
        updatedAt: now,
      })
      .where(
        and(
          eq(nativeRunFinalizations.runId, run.id),
          owner?.bootId ? eq(nativeRunFinalizations.controllerBootId, owner.bootId)
            : isNull(nativeRunFinalizations.controllerBootId),
        ),
      )
      .returning({ resultId: nativeRunFinalizations.resultId, leaseOwner: nativeRunFinalizations.leaseOwner });
    });
    if (timing) timing.transactionMs = Math.round(performance.now() - transactionStartedAt);
    const resultAccepted = Boolean(released[0]?.resultId);
    const finalizerHeld = resultAccepted && Boolean(released[0]?.leaseOwner?.startsWith("native-finalizer:"));
    await appendRunEvent(run, {
      eventType: "native.recovery.transition",
      stream: "system",
      level: "info",
      message: finalizerHeld
        ? "Server shutdown kept the in-progress finalizer lease of the accepted native result"
        : resultAccepted
          ? "Server shutdown released the accepted native result for finalization by the next controller"
          : "Server shutdown suspended native controller ownership without cancelling provider work",
      payload: {
        restartKind: "graceful",
        signal,
        runnerDisposition: finalizerHeld ? "finalizer_in_progress"
          : resultAccepted ? "awaiting_result_finalization" : "awaiting_runner_reattach",
        processPid: run.processPid,
        processGroupId: run.processGroupId,
        processStartedAt: run.processStartedAt?.toISOString() ?? null,
        retryRunCreated: false,
      },
    });
    return true;
  }

  async function handOffNativeRunsForShutdown(signal: "SIGINT" | "SIGTERM", now = new Date()) {
    const startedAt = performance.now();
    const elapsed = (from: number) => Math.round(performance.now() - from);
    const idleParking = parkIdleWarmNativeSessionsForShutdown().then(idleSessions => {
      if (idleSessions.closed > 0 || idleSessions.failed > 0) {
        logger.info({ signal, idleSessions, durationMs: elapsed(startedAt) }, "parked idle native sessions at shutdown start");
      }
    }, err => { logger.warn({ err, signal }, "early idle native session parking failed; the shutdown sweep retries it"); });
    const intent = await readHotRestartIntent().catch(() => null);
    const intentReadMs = elapsed(startedAt);
    if (intent && !intent.drainRequired && shouldHonorHotRestartIntentForProcess(intent)) {
      await idleParking;
      return [];
    }
    const identityStartedAt = performance.now();
    const nativeController = await currentNativeControllerIdentity();
    const controllerIdentityMs = elapsed(identityStartedAt);
    const selectStartedAt = performance.now();
    const liveRuns = await db.select({ run: heartbeatRuns }).from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(and(eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
        eq(agents.adapterType, "paperclip_runner")));
    const selectMs = elapsed(selectStartedAt);
    const handedOff: string[] = [];
    let maxDetachMs = 0, maxTransactionMs = 0, failed = 0;
    await Promise.allSettled(liveRuns.map(async ({ run }) => {
      if (isNativeRunnerOwnershipHeld(run) || nativeRunsHandedOffEarly.has(run.id)) return;
      const timing = { detachMs: 0, transactionMs: 0 };
      const handOff = suspendNativeRunForShutdown(run, signal, now, nativeController.bootId, timing).catch(error => {
        failed += 1;
        logger.warn({ err: error, runId: run.id }, "early native run hand-off failed; the shutdown drain retries it");
        return false;
      });
      nativeRunsHandedOffEarly.set(run.id, handOff);
      const suspended = await handOff;
      maxDetachMs = Math.max(maxDetachMs, timing.detachMs);
      maxTransactionMs = Math.max(maxTransactionMs, timing.transactionMs);
      if (suspended) handedOff.push(run.id);
      else if (nativeRunsHandedOffEarly.get(run.id) === handOff) nativeRunsHandedOffEarly.delete(run.id);
    }));
    logger.info({ signal, liveRuns: liveRuns.length, handedOff: handedOff.length, failed, intentReadMs,
      controllerIdentityMs, selectMs, maxDetachMs, maxTransactionMs, totalMs: elapsed(startedAt) },
    "native run shutdown hand-off phase timings");
    await idleParking;
    return handedOff;
  }

  async function drainRunningRunsForShutdown(
    signal: "SIGINT" | "SIGTERM",
    now = new Date(),
    runIds: readonly string[] | null = null,
  ) {
    const selectedRunIds = runIds ? [...new Set(runIds)] : null;
    if (selectedRunIds?.length === 0) {
      return {
        interrupted: 0,
        interruptedRunIds: [],
        retryRunIds: [],
        restartSuspendedRunIds: [],
      };
    }
    const activeRuns = await db
      .select({
        run: heartbeatRuns,
        agent: agents,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(
        selectedRunIds
          ? and(
              eq(heartbeatRuns.status, "running"),
              inArray(heartbeatRuns.id, selectedRunIds),
            )
          : eq(heartbeatRuns.status, "running"),
      );

    const interruptedRunIds: string[] = [];
    const retryRunIds: string[] = [];
    const restartSuspendedRunIds: string[] = [];
    const nativeController = await currentNativeControllerIdentity();

    const settlementDeadline = new Date(Date.now() + 30_000);
    const settlements = await Promise.allSettled(activeRuns.map(async ({ run, agent }) => {
      // Shutdown owns only this boot's legacy executions. Expired foreign
      // owners belong to the reaper, not another container's drain.
      if (run.runtimeMode === "legacy" && run.controllerBootId &&
          run.controllerBootId !== legacyControllerBootId) return;
      if (isNativeRunnerOwnershipHeld(run)) return;
      if (
        run.runtimeMode === "native" &&
        agent.adapterType === "paperclip_runner"
      ) {
        const earlyHandOff = nativeRunsHandedOffEarly.get(run.id);
        if (earlyHandOff && await settleEarlyNativeHandOff(run.id, earlyHandOff)) {
          restartSuspendedRunIds.push(run.id);
          return;
        }
        if (await suspendNativeRunForShutdown(run, signal, now, nativeController.bootId)) restartSuspendedRunIds.push(run.id);
        return;
      }
      if (agent.adapterType === "paperclip_runner" && run.runtimeMode === "legacy" && run.scopeKind === "issue" &&
          run.issueId && run.executionStage === "preparing" && run.controllerBootId === legacyControllerBootId &&
          await handoffLegacyControllerPreparation(db, run, portableTaskPreparationLeaseId(db, run),
            () => markHandedOffByThisController(run.id))) {
        restartSuspendedRunIds.push(run.id);
        return;
      }
      const message = `Interrupted by graceful server shutdown (${signal})`;
      const running = runningProcesses.get(run.id);
      const control = run.runtimeMode === "legacy" ? adapterExecutionControls.get(run.id) : undefined;
      if (control) await beginLegacyShutdownWorkspaceSettlement(db, run, settlementDeadline);
      try {
        if (run.runtimeMode === "native") {
          await cancelHeartbeatNativeRun({
            db,
            runId: run.id,
            reason: message,
            runtimeMode: run.runtimeMode,
          });
        }
        if (running && !control) {
          await terminateHeartbeatRunProcess({
            pid: running.child.pid,
            processGroupId: running.processGroupId,
            graceMs: Math.max(1, running.graceSec) * 1000,
          });
        }
      } finally {
        if (!control && runningProcesses.get(run.id) === running) runningProcesses.delete(run.id);
      }

      const persistedCancellationResult =
        run.runtimeMode === "native"
          ? await getRun(run.id).then((current) =>
              parseObject(current?.resultJson),
            )
          : parseObject(run.resultJson);

      const interruptedStatus = await setRunStatusIfRunning(
        run.id,
        "interrupted",
        {
          finishedAt: now,
          error: message,
          errorCode: "server_shutdown_interrupted",
          signal,
          resultJson: mergeRunStopMetadataForAgent(agent, "interrupted", {
            conversationContinuationEligible: await runUsedConversationAdapter(db, run),
            resultJson: persistedCancellationResult,
            errorCode: "server_shutdown_interrupted",
            errorMessage: message,
          }),
        },
      );
      if (interruptedStatus.updated && interruptedStatus.run) interruptedRunIds.push(run.id);
      const finishInterruptedRun = async () => {
        if (control) {
          await control.settled;
          await finishLegacyShutdownWorkspaceSettlement(db, run);
        }
        if (!interruptedStatus.updated || !interruptedStatus.run) {
          if (control) {
            const current = await getRun(run.id, { includeExecutionEvidence: true });
            if (current && HEARTBEAT_RUN_TERMINAL_STATUSES.some(status => status === current.status)) {
              await releaseEnvironmentLeasesForRun({ runId: current.id, companyId: current.companyId,
                agentId: current.agentId, status: current.status, failureReason: current.error ?? undefined });
            }
          }
          return;
        }
        // Settlement can save restore-failure evidence after the shutdown CAS.
        let interrupted = (control && await getRun(run.id, { includeExecutionEvidence: true })) ?? interruptedStatus.run;
        await setWakeupStatus(run.wakeupRequestId, "cancelled", {
          finishedAt: now,
          error: null,
        });
        interrupted =
          (await classifyAndPersistRunLiveness(
            interrupted,
            parseObject(interrupted.resultJson),
          )) ?? interrupted;

        await releaseEnvironmentLeasesForRun({
          runId: interrupted.id,
          companyId: interrupted.companyId,
          agentId: interrupted.agentId,
          status: interrupted.status,
          failureReason: interrupted.error ?? undefined,
        });

        const retry = await enqueueProcessLossRetry(interrupted, agent, now);
        if (!retry) {
          await releaseIssueExecutionAndPromote(interrupted);
        } else {
          retryRunIds.push(retry.id);
        }

        await appendRunEvent(interrupted, {
          eventType: "lifecycle",
          stream: "system",
          level: "warn",
          message,
          payload: {
            signal,
            ...(run.processPid ? { processPid: run.processPid } : {}),
            ...(run.processGroupId ? { processGroupId: run.processGroupId } : {}),
            ...(retry ? { retryRunId: retry.id } : {}),
          },
        });

        await finalizeAgentStatus(run.agentId, "interrupted", message, {
          wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
        });
      };
      if (!control) {
        await finishInterruptedRun();
        return;
      }
      const stopRenewing = maintainLegacyShutdownWorkspaceSettlement(db, run);
      control.controller.abort(new Error(message));
      const settlement = finishInterruptedRun().finally(stopRenewing);
      const tracked = settlement.catch(() => {
        logger.warn({ runId: run.id, errorKind: "shutdown_settlement_failed" }, "Shutdown workspace settlement failed; durable cleanup protection remains in place");
      });
      activeRunExecutionPromises.add(tracked);
      void tracked.finally(() => activeRunExecutionPromises.delete(tracked));
      try {
        await waitForAdapterStop(settlement, Math.max(1, settlementDeadline.getTime() - Date.now()), {
          runId: run.id, adapterType: agent.adapterType, runtimeMode: run.runtimeMode, abortRequested: true,
        }, control);
      } catch {
        logger.warn({ runId: run.id }, "Shutdown workspace settlement continues in the finalizer drain");
      }
    }));
    for (const [index, settlement] of settlements.entries()) {
      if (settlement.status === "rejected") logger.warn({ runId: activeRuns[index]!.run.id,
        errorKind: "shutdown_settlement_failed" }, "Shutdown settlement failed; durable cleanup protection remains in place");
    }

    if (interruptedRunIds.length > 0) {
      logger.warn(
        {
          signal,
          interrupted: interruptedRunIds.length,
          interruptedRunIds,
          retryRunIds,
        },
        "interrupted running heartbeat runs for graceful shutdown",
      );
    }

    return {
      interrupted: interruptedRunIds.length,
      interruptedRunIds,
      retryRunIds,
      restartSuspendedRunIds,
    };
  }

  // The accounting-only service has no scheduler lease. Its shutdown path may
  // therefore settle only work this process started or currently controls;
  // old unstamped legacy rows remain for their actual owner or the reaper.
  async function drainLocallyOwnedRunsForShutdown(
    signal: "SIGINT" | "SIGTERM",
    now = new Date(),
    runIds: readonly string[] | null = null,
  ) {
    const locallyOwned = new Set([
      ...activeRunExecutions,
      ...runningProcesses.keys(),
      ...adapterExecutionControls.keys(),
      ...runsHandedOffByThisController,
    ]);
    const candidates = runIds ?? [...locallyOwned];
    return drainRunningRunsForShutdown(signal, now, candidates.filter(runId => locallyOwned.has(runId)));
  }

  // Clamp the stored attempt count to the range [0, cap]. The SQL reader
  // `pendingCleanupAttemptsSql` clamps to the same range, so both readers yield
  // the same value for every input. The claim predicate compares the two values,
  // so this alignment lets the claim match for a malformed lease.
  function readPendingCleanupRetryAttempts(
    metadata: Record<string, unknown>,
  ): number {
    const value = metadata[PENDING_CLEANUP_ATTEMPTS_METADATA_KEY];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      return 0;
    return Math.min(Math.floor(value), PENDING_CLEANUP_SWEEP_ATTEMPT_CAP);
  }

  // Atomically claim one retry attempt on a pending_cleanup lease. The update
  // only matches when the lease is still pending_cleanup and its stored attempt
  // count still equals `expectedAttempts`. Two concurrent sweeps read the same
  // count, but Postgres serializes the two updates on the row and only the first
  // matches the guard. The loser gets zero rows and skips the lease. The persisted in-flight deadline also prevents a later tick
  // from starting another attempt while this one is still running.
  // Returns the attempt identity only for the sweep that won the claim.
  //
  // The update patches cleanup ownership fields without writing a copied
  // metadata object, so a concurrent write to an unrelated metadata key
  // survives. The guard reads the stored count through the safe SQL reader, so a
  // malformed value never throws.
  async function claimPendingCleanupRetryAttempt(
    leaseId: string,
    expectedAttempts: number,
    manualAttempt?: { previousId: unknown },
  ): Promise<string | null> {
    const now = new Date();
    const attemptId = randomUUID();
    const controller = await currentControllerProcess();
    const claimed = await db
      .update(environmentLeases)
      .set({
        metadata: sql`jsonb_set(${pendingCleanupMetadataObjectSql()}, array[${PENDING_CLEANUP_ATTEMPTS_METADATA_KEY}], to_jsonb(${expectedAttempts + 1}::int), true)
          || ${JSON.stringify({ ...(manualAttempt ? { pendingCleanupManualAttemptId: randomUUID() } : {}),
            pendingCleanupAttemptId: attemptId, pendingCleanupInFlight: true,
            pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000,
            pendingCleanupController: { ...controller, attemptId, countedAttempt: true },
          })}::jsonb`,
        lastUsedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(environmentLeases.id, leaseId),
          eq(environmentLeases.status, "pending_cleanup"),
          sql`${pendingCleanupAttemptsSql()} = ${expectedAttempts}`,
          manualAttempt ? sql`coalesce(${environmentLeases.metadata}->'pendingCleanupManualAttemptId', 'null'::jsonb) is not distinct from ${JSON.stringify(manualAttempt.previousId ?? null)}::jsonb` : undefined,
          pendingCleanupRetryDueSql(Boolean(manualAttempt)),
        ),
      )
      .returning({ id: environmentLeases.id });
    return claimed.length > 0 ? attemptId : null;
  }

  // Atomically claim the one-time cap warning for a lease. The update only
  // matches when the lease is still pending_cleanup, its stored attempt count is
  // at or above the cap or the provider reported a terminal stop failure, and it
  // has not yet carried the warned flag. Two concurrent sweeps that both reach
  // the cap race here, but only one update sets the flag and returns a row. The
  // loser skips the warning. This keeps the warning to one log line per lease.
  //
  // The status and cap predicates are the last line of defense. They stop a warn
  // flag write to a lease that left pending_cleanup or dropped below the cap
  // between the read and this claim. The update writes only the warned key with
  // `jsonb_set`, so a concurrent write to an unrelated metadata key survives.
  async function claimPendingCleanupCapWarning(
    leaseId: string,
    terminalProviderFailure = false,
  ): Promise<boolean> {
    const now = new Date();
    const claimed = await db
      .update(environmentLeases)
      .set({
        metadata: sql`jsonb_set(${pendingCleanupMetadataObjectSql()}, array[${PENDING_CLEANUP_CAP_WARNED_METADATA_KEY}], to_jsonb(true), true)`,
        updatedAt: now,
      })
      .where(
        and(
          eq(environmentLeases.id, leaseId),
          eq(environmentLeases.status, "pending_cleanup"),
          terminalProviderFailure ? undefined : sql`${pendingCleanupAttemptsSql()} >= ${PENDING_CLEANUP_SWEEP_ATTEMPT_CAP}`,
          sql`${pendingCleanupCapWarnedSql()} = false`,
        ),
      )
      .returning({ id: environmentLeases.id });
    return claimed.length > 0;
  }

  // Defer a pending_cleanup lease whose provider plugin is not ready this tick.
  // The sweep reads one page of the lowest-attempt, oldest rows. A lease that
  // the sweep only skips keeps its old `updatedAt` and zero attempts, so it
  // would refill the page on every tick and starve ready leases behind it. The
  // defer bumps `updatedAt` to now and, when `deferMs > 0`, sets a future
  // `pendingCleanupRetryAfterMs` deadline so `pendingCleanupRetryDueSql`
  // excludes the deferred lease until the cooldown elapses — letting ready
  // higher-attempt leases take page slots without consuming a finite retry.
  async function deferPendingCleanupLease(leaseId: string, deferMs = 0): Promise<void> {
    const now = new Date();
    const retryAfterMs = deferMs > 0 ? now.getTime() + Math.min(deferMs, 30 * 60_000) : null;
    await db
      .update(environmentLeases)
      .set(retryAfterMs !== null
        ? {
            updatedAt: now,
            metadata: sql`jsonb_set(${pendingCleanupMetadataObjectSql()}, '{pendingCleanupRetryAfterMs}', to_jsonb(${retryAfterMs}::bigint), true)`,
          }
        : { updatedAt: now })
      .where(
        and(
          eq(environmentLeases.id, leaseId),
          eq(environmentLeases.status, "pending_cleanup"),
        ),
      );
  }

  // Move a guarded orphan candidate to the back of the sweep order. The
  // shared-resource guard below can skip a row on every tick as long as the
  // other owner stays live, retained, or pending cleanup. The select orders
  // by `updatedAt` ascending and takes only the oldest page, so an untouched
  // skipped row keeps refilling that same page and blocks every row behind
  // it. The bump pushes the row past the fixed-size page, so the next tick
  // reaches the rows behind it. It costs the row one extra backoff wait,
  // which is safe because the guard means a physical sandbox still exists.
  // Where the next unscoped orphaned run-lease page starts, per company scope.
  const orphanRunLeaseCursors = new Map<string, string>();

  async function deferOrphanedActiveLease(leaseId: string): Promise<void> {
    const now = new Date();
    await db
      .update(environmentLeases)
      .set({ updatedAt: now })
      .where(
        and(
          eq(environmentLeases.id, leaseId),
          eq(environmentLeases.status, "active"),
        ),
      );
  }

  async function retryTerminalRunLeaseRelease(lease: typeof environmentLeases.$inferSelect,
    localRuns: { has(runId: string): boolean }, onDeferredDeadline?: (at: number) => void): Promise<boolean> {
    if (!lease.heartbeatRunId || localRuns.has(lease.heartbeatRunId)) return false;
    const deferral = readLeaseReleaseDeferral(lease.metadata);
    const dueAt = deferral ? leaseReleaseRetryDueAt(deferral) : Number.NaN;
    if (deferral && dueAt > Date.now()) {
      onDeferredDeadline?.(dueAt);
      return false;
    }
    const [run] = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status, error: heartbeatRuns.error, runtimeMode: heartbeatRuns.runtimeMode,
      controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, lease.heartbeatRunId), eq(heartbeatRuns.companyId, lease.companyId)));
    if (!run || !HEARTBEAT_RUN_TERMINAL_STATUSES.some(status => status === run.status)) return false;
    if (!deferral && !(run.runtimeMode === "native" && run.status === "cancelled")) return false;
    const [owner] = await db.select({ leaseOwner: nativeRunFinalizations.leaseOwner, leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt })
      .from(nativeRunFinalizations).where(and(eq(nativeRunFinalizations.runId, run.id), eq(nativeRunFinalizations.companyId, run.companyId)));
    const heldUntil = Math.max(run.controllerLeaseExpiresAt?.getTime() ?? 0,
      owner?.leaseOwner ? owner.leaseExpiresAt?.getTime() ?? 0 : 0);
    if (heldUntil > Date.now()) {
      onDeferredDeadline?.(heldUntil);
      return false;
    }
    await releaseEnvironmentLeasesForRun({ runId: run.id, companyId: run.companyId, agentId: run.agentId,
      status: run.status, failureReason: run.error ?? undefined,
      providerResourceDisposition: deferral ? deferral.providerResourceDisposition ?? undefined : "destroy" });
    const [after] = await db.select({ status: environmentLeases.status, metadata: environmentLeases.metadata })
      .from(environmentLeases).where(eq(environmentLeases.id, lease.id));
    if (after?.status !== "active") return true;
    const next = readLeaseReleaseDeferral(after.metadata);
    if (next) onDeferredDeadline?.(Date.parse(next.retryAt));
    return false;
  }

  // A run's active lease outlives a crash between the terminal run write and
  // the lease release, or a release that skipped the lease (for example when
  // its environment row is gone). No production query finds such a lease by
  // its run again. The shared ownership path settles it once its holder is
  // proven gone: the stamped lease holder, or this process when it is not
  // executing the run (`environment-run-lease-settlement.ts`). Proof replaces
  // the earlier "run terminal plus five minutes" release.
  //
  // Workspace preservation is a separate obligation and runs first: a lease
  // whose native workspace export is still pending is preserved, never
  // released, while its run is not executing here.
  //
  // A run-less (login, probe, harness verification) lease is settled by the
  // shared ownership path once its stamped holder is proven gone. Only a
  // legacy row saved before holders were stamped keeps the idle backoff below.
  async function sweepOrphanedActiveLeases(opts: {
    /** Idle time before a run-less (login/probe) lease is recovered. */
    backoffMs: number;
    companyId?: string;
    leaseId?: string;
    onDeferredDeadline?: (at: number) => void;
  }): Promise<{ recovered: number }> {
    const localRuns = { has: (runId: string) => activeRunExecutions.has(runId)
      || adapterExecutionControls.has(runId) || runningProcesses.has(runId) };
    let recovered = 0;

    // One bounded page per call. An unscoped call continues after the last
    // page it read, so leases kept by a live holder or another obligation
    // never block the leases behind them.
    const cursorKey = opts.leaseId ? null : opts.companyId ?? "*";
    const after = cursorKey === null ? undefined : orphanRunLeaseCursors.get(cursorKey);
    const scoped = await db
      .select({ lease: environmentLeases })
      .from(environmentLeases)
      .leftJoin(heartbeatRuns, eq(environmentLeases.heartbeatRunId, heartbeatRuns.id))
      .where(and(
        sql`${environmentLeases.status} = 'active'`,
        opts.companyId ? eq(environmentLeases.companyId, opts.companyId) : undefined,
        opts.leaseId ? eq(environmentLeases.id, opts.leaseId) : undefined,
        after ? gt(environmentLeases.id, after) : undefined,
        isNotNull(environmentLeases.heartbeatRunId),
        or(isNull(heartbeatRuns.id), inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES])),
      ))
      .orderBy(asc(environmentLeases.id))
      .limit(ORPHANED_RUN_LEASE_PAGE_SIZE);
    if (cursorKey !== null) {
      if (scoped.length < ORPHANED_RUN_LEASE_PAGE_SIZE) orphanRunLeaseCursors.delete(cursorKey);
      else orphanRunLeaseCursors.set(cursorKey, scoped[scoped.length - 1]!.lease.id);
    }
    const LOCAL_EXECUTION_LEASE_RETRY_MS = 5_000;
    for (const { lease } of scoped) {
      if (lease.heartbeatRunId && localRuns.has(lease.heartbeatRunId)) {
        // The run is already terminal, but this process's executor is still
        // unwinding. Schedule a short re-check so any lease that survives
        // teardown is settled once the executor leaves `localRuns`.
        opts.onDeferredDeadline?.(Date.now() + LOCAL_EXECUTION_LEASE_RETRY_MS);
        continue;
      }
      if (lease.heartbeatRunId
        && await nativeWorkspaceExportPendingForLease(db, lease)
        && await preserveOrphanedNativeWorkspace(db, lease, { onDeferredDeadline: opts.onDeferredDeadline })) recovered += 1;
    }
    for (const { lease } of scoped) {
      if (await retryTerminalRunLeaseRelease(lease, localRuns, opts.onDeferredDeadline)) recovered += 1;
    }

    const runIds = [...new Set(scoped.flatMap(({ lease }) => lease.heartbeatRunId ? [lease.heartbeatRunId] : []))];
    if (runIds.length > 0) {
      const settled = await settleOwnableKind(db, "environment_run_lease_active", {
        runIds, skipRunIds: localRuns, currentProcessIdle: true,
      });
      recovered += settled.filter(record => scoped.some(({ lease }) => lease.id === record.recordId)).length;
      // A lease kept for a live holder needs no timer here: the holder releases
      // it, and the ownership settle watch re-proves holders that might die
      // without a signal. A lease kept by another obligation waits for that
      // obligation's own signal.
    }

    const cutoff = new Date(Date.now() - opts.backoffMs);
    const runless = await db
      .select({ lease: environmentLeases })
      .from(environmentLeases)
      .where(and(
        sql`${environmentLeases.status} = 'active'`,
        opts.companyId ? eq(environmentLeases.companyId, opts.companyId) : undefined,
        opts.leaseId ? eq(environmentLeases.id, opts.leaseId) : undefined,
        isNull(environmentLeases.heartbeatRunId),
        sql`not (coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${ENVIRONMENT_LEASE_CONTROLLER_KEY})`,
        lte(environmentLeases.updatedAt, cutoff),
      ))
      .orderBy(asc(environmentLeases.updatedAt))
      .limit(ORPHANED_ACTIVE_LEASE_SWEEP_PAGE_SIZE);
    for (const { lease } of runless) {
      if (!(await allowLegacyShutdownWorkspaceCleanup(db, lease))) {
        if (!opts.leaseId) await deferOrphanedActiveLease(lease.id);
        continue;
      }
      // A provider resource id names one physical sandbox. A different lease
      // row can still hold that same resource in a live status, so this sweep
      // must not tear down a sandbox that a different lease still owns.
      if (lease.provider && lease.providerLeaseId) {
        const [otherOwner] = await db
          .select({ id: environmentLeases.id })
          .from(environmentLeases)
          .where(and(
            ne(environmentLeases.id, lease.id),
            eq(environmentLeases.provider, lease.provider),
            eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
            inArray(environmentLeases.status, ["active", "retained", "pending_cleanup"]),
          ))
          .limit(1);
        if (otherOwner) {
          // Defer this row so the fixed-size page reaches the rows behind it.
          if (!opts.leaseId) await deferOrphanedActiveLease(lease.id);
          continue;
        }
      }
      // Keep the row's existing updatedAt value, so the pending_cleanup sweep
      // can accept the same row in this same tick.
      const flipped = await writeEnvironmentCleanup(db, tx => tx
        .update(environmentLeases)
        .set({ status: "pending_cleanup", failureReason: ORPHANED_RUN_LEASE_FAILURE_REASON })
        .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active")))
        .returning({ id: environmentLeases.id }), { companyId: lease.companyId, leaseId: lease.id });
      if (flipped.length > 0) recovered += 1;
    }

    return { recovered };
  }

  // Retry the leases stranded in "pending_cleanup". A failed destroy leaves a
  // lease in that state forever without this sweep. The reaper tick runs the
  // sweep. The backoff equals the reaper staleness threshold, so a lease waits
  // for that period between attempts. The sweep reads and writes the attempt
  // count in the lease metadata. It warns once when a lease reaches the attempt
  // threshold, then continues with slower retries. Live attempts renew their
  // cleanup claim; after controller loss, exact-resource destruction may repeat.
  async function sweepPendingCleanupLeases(opts?: {
    backoffMs?: number;
    /** One cleanup attempt per explicit user Retry, for this failed run only.
     * A later user Retry may bypass the cooldown after a provider failure,
     * but cannot take over an in-flight cleanup attempt.
     */
    explicitRetry?: { companyId: string; runId: string; actorId: string; reason?: "retry_failed_run" | "queued_comment_interrupt" };
    /** One cleanup attempt per lease of this environment, for an operator who
     * asked to delete it with its sandboxes. It bypasses the cooldown in the
     * same way as `explicitRetry`, and never takes over an in-flight attempt. */
    environmentRetry?: { environmentId: string; actorId: string };
  }): Promise<{
    swept: number;
    destroyed: number;
    capped: number;
  }> {
    const backoffMs = opts?.backoffMs ?? 0;
    const now = new Date();
    const cutoff = new Date(now.getTime() - backoffMs);
    const manualRetry = Boolean(opts?.explicitRetry || opts?.environmentRetry);

    let deferredFlushFailed = false;
    // Flush the in-process orphan-cleanup buffer first. A failed acquire buffers
    // an orphan there when every synchronous pending-cleanup write failed after a
    // failed teardown. The flush re-inserts each buffered record, so a durable
    // `pending_cleanup` row lands once the database recovers. The flush runs
    // before the read below, so this same tick tears down a freshly-landed row.
    try {
      const flushed = manualRetry ? null : await environmentRuntime.flushDeferredOrphanCleanups?.();
      if (flushed && (flushed.recovered > 0 || flushed.pending > 0)) {
        logger.info(
          { recovered: flushed.recovered, pending: flushed.pending },
          "flushed the in-process orphan sandbox cleanup buffer to the database",
        );
      }
    } catch {
      // A flush failure never stops the sweep. The buffer keeps the orphan for a
      // later tick, and the database rows below still need this sweep. The caught
      // exception never enters the log, because a write error can carry a
      // credential in its message, code, cause, or stack.
      logger.warn("orphan sandbox cleanup buffer flush failed; cleanup will retry");
      deferredFlushFailed = true;
    }

    // A teardown claim whose claimant process is proven gone ends its fence
    // now, through the shared ownership path. A claim held as a fence (another
    // host, or a claimant without a process stamp) waits for its deadline.
    await settleOwnableKind(db, "environment_teardown_claim").catch(() => {
      logger.warn({ errorKind: "teardown_claim_settle_failed" }, "teardown claim settle failed; a later sweep retries");
    });

    if (!manualRetry) await expireAbandonedWorkspaceFileHoldsWhenDue(db).catch(() => {
      logger.warn({ errorKind: "abandoned_workspace_files_expiry_failed" }, "abandoned workspace file expiry failed; a later sweep retries");
    });
    // A warm sandbox whose warm window ended is handed to the stop-only cleanup
    // here, so the rows read below already include its first stop.
    if (!manualRetry) await stopWarmSandboxesPastWindowWhenDue(db).catch(() => {
      logger.warn({ errorKind: "warm_sandbox_expiry_failed" }, "warm sandbox expiry failed; a later sweep retries");
    });

    const rows = await db
      .select()
      .from(environmentLeases)
      .where(
        and(
          sql`${environmentLeases.status} = 'pending_cleanup'`,
          opts?.explicitRetry ? eq(environmentLeases.companyId, opts.explicitRetry.companyId) : undefined,
          opts?.explicitRetry ? eq(environmentLeases.heartbeatRunId, opts.explicitRetry.runId) : undefined,
          opts?.environmentRetry ? eq(environmentLeases.environmentId, opts.environmentRetry.environmentId) : undefined,
          pendingCleanupRetryDueSql(manualRetry),
          backoffMs > 0 ? or(lte(environmentLeases.updatedAt, cutoff), recoveredCleanupFirstAttemptSql()) : undefined,
        ),
      )
      .orderBy(asc(pendingCleanupAttemptsSql()), asc(environmentLeases.updatedAt))
      .limit(opts?.environmentRetry ? ENVIRONMENT_CLEANUP_RETRY_LIMIT : PENDING_CLEANUP_SWEEP_PAGE_SIZE);

    const deferMs = backoffMs > 0 ? Math.min(backoffMs, 30 * 60_000) : 0;
    let destroyed = 0;
    let capped = 0;
    for (const row of rows) {
      if (pendingCleanupAttemptsInFlight.has(row.id)) continue;
      if (!hasStopOnlyCleanup(row) && await parkAbandonedWorkspaceFilesLease(db, row, ["pending_cleanup"])) continue;
      if (!hasStopOnlyCleanup(row) && await nativeWorkspaceExportPendingForLease(db, row)) {
        await deferPendingCleanupLease(row.id, deferMs);
        continue;
      }
      if (!(await allowLegacyShutdownWorkspaceCleanup(db, row))) {
        await deferPendingCleanupLease(row.id, deferMs);
        continue;
      }
      const metadata = { ...(row.metadata ?? {}) } as Record<string, unknown>;
      const attempts = readPendingCleanupRetryAttempts(metadata);

      const environment = row.environmentId
        ? await environmentsSvc.getById(row.environmentId)
        : null;
      const lease = await environmentsSvc.getLeaseById(row.id);
      if (!lease) continue;

      // An orphan ephemeral lease keeps its provider, its provider lease id, and
      // its sandbox config in the lease row. A failed acquire records it, and its
      // environment row may be gone or foreign-bound. A reuse_by_environment lease
      // whose environment a delete removed keeps the same recorded data, because
      // the schema sets the environment reference to null on delete and preserves
      // the row. Both leases tear down from the recorded lease data through
      // `retryPendingSandboxTeardown`, which never reads the environment row. So
      // the sweep uses that path whenever the lease is an orphan ephemeral lease
      // or its environment row is gone. A reuse_by_environment lease whose
      // environment still exists tears down through `destroyRunLease`. That
      // path uses the provider and configuration recorded on the lease first;
      // the environment is lifecycle context and only a legacy fallback.
      const isOrphanEphemeralLease = lease.leasePolicy === "ephemeral";
      const useRecordedTeardown = isOrphanEphemeralLease || !environment || hasStopOnlyCleanup(lease) ||
        (metadata.driver === "plugin" && metadata.pluginLeaseCleanupMethod === "release");

      // Do not consume a finite cleanup attempt while the provider plugin is
      // briefly unavailable. A plugin worker restart, a plugin reload, or a
      // plugin reinstall makes the provider unavailable for a short window. The
      // plugin can be missing or not ready in that window. A teardown then throws,
      // and the atomic claim below would count that throw against the cap, so a
      // long restart or reload could exhaust the retries and strand a live
      // sandbox. So probe the provider first, and defer the lease this tick when
      // the provider is not ready. The sweep preserves the pending_cleanup row,
      // and a later sweep retries after the provider recovers. The probe reports
      // ready only for a permanent condition (a missing provider string, a
      // built-in provider, or no worker manager), so a genuine teardown failure
      // still runs, throws, and counts toward the cap. A runtime with no probe
      // method treats the lease as ready, so the sweep keeps its earlier
      // behavior.
      const workerReady = environmentRuntime.isPendingCleanupWorkerReady
        ? await environmentRuntime.isPendingCleanupWorkerReady({
            environment,
            lease,
          })
        : true;
      if (!workerReady) {
        // Defer the unavailable lease past the current cooldown so it does not
        // refill every sweep page ahead of ready higher-attempt leases. This
        // consumes no finite retry attempt.
        await deferPendingCleanupLease(row.id, deferMs);
        continue;
      }

      // Atomically claim the attempt before the retry. Only the winning sweep
      // increments the count and tears the sandbox down, so an overlapping sweep
      // cannot start another attempt while this one holds the cleanup lease.
      // The deadline survives a server restart; the counter saturates at the
      // escalation threshold while attempt identities remain unique.
      const claimed = await claimPendingCleanupRetryAttempt(row.id, attempts,
        manualRetry ? { previousId: metadata.pendingCleanupManualAttemptId } : undefined);
      if (!claimed) continue;
      pendingCleanupAttemptsInFlight.add(row.id);
      lease.metadata = { ...lease.metadata, pendingCleanupAttemptId: claimed };
      let activeRenewal: Promise<void> | null = null;
      let providerStopFailure: PluginEnvironmentStopFailure | null = null;
      const renewal = setInterval(() => {
        if (activeRenewal) return;
        activeRenewal = db.update(environmentLeases).set({
          metadata: sql`jsonb_set(${pendingCleanupMetadataObjectSql()}, '{pendingCleanupLeaseExpiresAtMs}', to_jsonb(${Date.now() + 15 * 60_000}::bigint))`,
        }).where(and(eq(environmentLeases.id, row.id), eq(environmentLeases.status, "pending_cleanup"),
          sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${claimed}`,
          sql`${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true'`))
          .then(() => {})
          .catch(() => logger.warn({ leaseId: row.id }, "cleanup ownership renewal failed"))
          .finally(() => { activeRenewal = null; });
      }, 30_000);
      renewal.unref();

      try {
        if (opts?.explicitRetry) await logActivity(db, {
          companyId: row.companyId, actorType: "user", actorId: opts.explicitRetry.actorId,
          action: "environment_lease.cleanup_retried", entityType: "environment_lease", entityId: row.id,
          runId: opts.explicitRetry.runId, details: { attempt: attempts + 1, reason: opts.explicitRetry.reason ?? "retry_failed_run" },
        });
        else if (opts?.environmentRetry) await logActivity(db, {
          companyId: row.companyId, actorType: "user", actorId: opts.environmentRetry.actorId,
          action: "environment_lease.cleanup_retried", entityType: "environment_lease", entityId: row.id,
          runId: row.heartbeatRunId ?? undefined, details: { attempt: attempts + 1, reason: "environment_deleted" },
        });
        if (useRecordedTeardown) {
          // Tear the sandbox down from the recorded provider config and the
          // cleanup-authorized secret versions. Preserve any provider receipt;
          // a completed retry must grant the same evidence as initial cleanup.
          const receipt = await environmentRuntime.retryPendingSandboxTeardown({
            environment,
            lease,
          });
          const released = hasStopOnlyCleanup(lease)
            ? await settleStopOnlyCleanup(db, lease, { attemptId: claimed, receipt })
            : await environmentsSvc.releaseLease(lease.id, "expired", {
            expectedPendingCleanupAttemptId: claimed,
            cleanupStatus: "success",
            failureReason: "pending_cleanup_retry",
            remoteExecutionTermination: remoteTerminationReceipt(lease, receipt),
          });
          if (released) {
            destroyed += 1;
            await recordAbandonedWorkspaceFilesRemoved(db, row);
          }
        } else if (environment) {
          const result = await environmentRuntime.destroyRunLease({
            environment,
            lease,
            failureReason: "pending_cleanup_retry",
          });
          if (result && result.status !== "pending_cleanup") {
            destroyed += 1;
            if (result.cleanupStatus === "success") await recordAbandonedWorkspaceFilesRemoved(db, row);
          }
        }
      } catch (error) {
        providerStopFailure = readEnvironmentStopFailure(error);
        // The recorded-data teardown throws on failure, so revert the lease to
        // pending_cleanup for a later sweep. The claimed attempt still counts
        // for backoff, so requests stay bounded. The `destroyRunLease`
        // path reverts the lease itself, so this revert only runs for the
        // recorded-data teardown path.
        if (useRecordedTeardown) {
          await environmentsSvc.releaseLease(lease.id, "pending_cleanup", {
            expectedPendingCleanupAttemptId: claimed,
            cleanupStatus: "failed",
            failureReason: "pending_cleanup_retry",
          });
        }
        // Log a constant errorKind only. The exception can carry a credential in
        // its name, code, message, cause, or stack, so the sweep reads only the
        // closed, validated provider stop-failure reason from it.
        logger.warn(
          {
            errorKind: providerStopFailure?.terminal
              ? PENDING_CLEANUP_TERMINAL_STOP_ERROR_KIND : PENDING_CLEANUP_RETRY_ERROR_KIND,
            ...(providerStopFailure ? { providerStopFailure: providerStopFailure.reason } : {}),
            leaseId: row.id,
            environmentId: row.environmentId,
            attempts: attempts + 1,
          },
          "pending_cleanup lease retry failed",
        );
      } finally {
        clearInterval(renewal);
        // A hung renewal must not retain process-local cleanup ownership.
        // Late renewals are attempt-fenced and never write the retry cooldown.
        pendingCleanupAttemptsInFlight.delete(row.id);
      }
      const escalated = attempts + 1 >= PENDING_CLEANUP_SWEEP_ATTEMPT_CAP || providerStopFailure?.terminal === true;
      if (escalated) {
        capped += 1;
        // Warn once, then continue automatic cleanup with backoff. The atomic claim
        // keeps the warning to one log line even when two sweeps overlap.
        if (metadata[PENDING_CLEANUP_CAP_WARNED_METADATA_KEY] !== true) {
          const warned = await claimPendingCleanupCapWarning(row.id, providerStopFailure?.terminal === true);
          if (warned) {
            logger.warn(
              { leaseId: row.id, environmentId: row.environmentId, attempts,
                ...(providerStopFailure?.terminal ? { providerStopFailure: providerStopFailure.reason } : {}) },
              "environment lease needs operator attention; automatic cleanup continues with backoff",
            );
          }
        }
      }
      // Persist the cooldown independently of process memory. A crash before
      // this write leaves the bounded in-flight lease for a later sweep.
      await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
        metadata: sql`${pendingCleanupMetadataObjectSql()} || ${JSON.stringify({
          pendingCleanupInFlight: false,
          pendingCleanupRetryAfterMs: Date.now() + (escalated
            ? 30 * 60_000 : Math.min(30 * 60_000, Math.max(30_000, backoffMs))),
        })}::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id),
        sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${claimed}`)), { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined });
      if (lease.heartbeatRunId) {
        // Delivery failure must not revert successful provider cleanup. A new
        // message can still use the persisted receipt on its next admission.
        await (async () => {
          await acknowledgeRemoteStop(lease.heartbeatRunId!, lease.companyId);
          const run = await getRun(lease.heartbeatRunId!);
          if (run) {
            await resumeRemoteStopComments(run);
            await startNextQueuedRunForAgent(run.agentId);
          }
        })().catch(() => logger.warn({ leaseId: lease.id }, "could not reconsider messages after cleanup retry"));
      }
    }

    if (deferredFlushFailed) throw new Error("Deferred orphan cleanup flush failed");
    return { swept: rows.length, destroyed, capped };
  }

  async function nativeProcessIsLocal(run: HeartbeatRun) {
    const profile = parseObject(run.runnerProfileJson);
    if (profile.nativeWorkspaceSync != null || profile.remoteWorkspace != null) return false;
    const [identity] = await db.select({
      eventType: heartbeatRunEvents.eventType,
      agentId: heartbeatRunEvents.agentId,
      payload: heartbeatRunEvents.payload,
    }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, run.companyId),
      eq(heartbeatRunEvents.runId, run.id),
      isNull(heartbeatRunEvents.sourceEventId),
      inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED]),
    )).orderBy(desc(heartbeatRunEvents.seq)).limit(1);
    const recorded = identity?.payload;
    if (identity?.eventType !== PROCESS_IDENTITY_RECORDED || identity.agentId !== run.agentId ||
        recorded?.targetKind !== "local" || recorded.hostname !== os.hostname() ||
        recorded.processPid !== run.processPid || recorded.processGroupId !== run.processGroupId ||
        !run.processStartedAt || recorded.processStartedAt !== run.processStartedAt.toISOString()) return false;
    const leases = await db.select({ provider: environmentLeases.provider }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
    ));
    return leases.every(lease => lease.provider === "local");
  }

  async function markNativeOwnershipUnverified(
    run: typeof heartbeatRuns.$inferSelect,
    evidence: {
      reason:
        | "live_process_identifier"
        | "observed_owner_unverified"
        | "adopted_runner_authentication_timeout"
        | "native_chat_workspace_scope_mismatch";
      processPidAlive?: boolean;
      processGroupAlive?: boolean;
      /**
       * The orphan sweep acted on a lapsed executor lease it read earlier. The
       * owner may have taken that lease back since (host sleep), so mark only
       * while it is still lapsed, under the coordinator lock.
       */
      leaseLapsed?: boolean;
    },
  ) {
    const durableOwnershipHold =
      evidence.reason === "adopted_runner_authentication_timeout" ||
      evidence.reason === "native_chat_workspace_scope_mismatch";
    if (
      run.errorCode === NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE &&
      run.error === NATIVE_OWNERSHIP_UNVERIFIED_MESSAGE &&
      (!durableOwnershipHold || isNativeRunnerOwnershipHeld(run))
    )
      return run;
    const blockedStatus = run.status === "failed" ? "failed" : "running";
    const blockedPatch = {
      error: NATIVE_OWNERSHIP_UNVERIFIED_MESSAGE,
      errorCode: NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE,
      ...(durableOwnershipHold
        ? {
            nativePhase: "terminal_failure",
            nativePhaseUpdatedAt: new Date(),
          }
        : {}),
    };
    const blockedWrite = evidence.leaseLapsed
      ? await setRunStatusFromLive(run.id, blockedStatus, [blockedStatus], blockedPatch,
        undefined, undefined, { onlyWhileNativeLeaseLapsed: true })
      : await setRunStatusFromLive(run.id, blockedStatus, [blockedStatus], blockedPatch);
    if (!blockedWrite.updated || !blockedWrite.run) {
      return blockedWrite.run ?? run;
    }
    const blocked = blockedWrite.run;
    await appendRunEvent(blocked, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: NATIVE_OWNERSHIP_UNVERIFIED_MESSAGE,
      payload: {
        reason: evidence.reason,
        ...(evidence.processPidAlive === true ? { processPidAlive: true } : {}),
        ...(evidence.processGroupAlive === true
          ? { processGroupAlive: true }
          : {}),
      },
    });
    return blocked;
  }

  async function settleRecoveredNativeEnvironment(input: {
    runId: string;
    companyId: string;
    agentId: string;
    succeeded: boolean;
  }, onlyTerminal = false) {
    const settledRun = await getRunWorkspaceSettlement(input.runId);
    if (!settledRun || onlyTerminal && !["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(settledRun.status)) return;
    await releaseEnvironmentLeasesForRun({
      runId: input.runId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: settledRun?.status,
      failureReason: settledRun?.error ?? undefined,
      providerResourceDisposition: nativeEnvironmentSettlementDisposition(settledRun, input.succeeded),
      ...(onlyTerminal ? { respectCleanupDeadlines: true } : {}),
    });
  }

  const nativeEnvironmentSettlement = nativeEnvironmentSettlementWork(db, input => settleRecoveredNativeEnvironment(input, true));

  async function settleRecoveredNativeWorkspace(input: {
    runId: string; companyId: string; agentId: string; succeeded: boolean;
  }, options?: { skipEnvironmentSettlement?: boolean }) {
    if (!options?.skipEnvironmentSettlement) await settleRecoveredNativeEnvironment(input);
    const settledRun = await getRun(input.runId);
    await releaseRuntimeServicesForRun(input.runId).catch(() => undefined);
    await finalizeAgentStatus(
      input.agentId,
      input.succeeded ? "succeeded" : "failed",
      input.succeeded
        ? null
        : (settledRun?.error ?? "native_workspace_sync_out_failed"),
      {
        wasFirstHeartbeat: settledRun
          ? timerClaimWasFirstHeartbeat(settledRun)
          : undefined,
      },
    ).catch(() => undefined);
  }

  function cleanupRetainedNativeSession(input: { companyId: string; runId: string }) {
    const operation = reconcileRetainedNativeSessionCleanup(db, input);


    const tracked = operation.then(() => undefined, () => undefined);
    activeRunExecutionPromises.add(tracked);
    void tracked.then(() => activeRunExecutionPromises.delete(tracked));
    return operation;
  }
  const retainedNativeCleanup = retainedNativeSessionCleanupWork(db, cleanupRetainedNativeSession);
  const nativeWorkspaceFinalization = nativeWorkspaceFinalizationWork(db, {
    environmentRuntime, pluginWorkerManager: dependencies.pluginWorkerManager,
    onWorkspaceSettled: settleRecoveredNativeWorkspace,
    attempt: input => {
      const operation = attemptNativeWorkspaceFinalization(input);
      const tracked = operation.then(() => undefined, () => undefined);
      activeRunExecutionPromises.add(tracked);
      void tracked.then(() => activeRunExecutionPromises.delete(tracked));
      return operation;
    },
  });

  function scheduleRetainedNativeSessionCleanup() {
    // The per-database sweep joins startup and periodic callers. One bounded
    // control-only repair must not hold up unrelated provider ingress or the
    // entire orphan reaper, but shutdown must still await its physical owner.
    const cleanup = reconcileRetainedNativeSessionCleanups(db, {
      cleanup: cleanupRetainedNativeSession,
      onError: (error, runId) => {
        logger.warn(
          { err: error, runId },
          "retained native session cleanup failed",
        );
      },
    })
      .then(() => undefined)
      .catch((error) => {
        logger.warn({ err: error }, "retained native cleanup discovery failed");
      });
    activeRunExecutionPromises.add(cleanup);
    void cleanup.finally(() => activeRunExecutionPromises.delete(cleanup));
  }

  type RecoveryScope = {
    companyId?: string;
    runId?: string;
    onDeferredDeadline?: (at: number) => void;
    onError?: (error: unknown) => void;
  };

  async function resumeRetryableNativeProcessSessions(scope: RecoveryScope = {}, beforeDispatch?: () => Promise<void>) {
    const now = new Date();
    // Retryable runs can retain process identifiers from the failed attempt.
    // Only verified local identities may be checked and cleared on this host.
    // Due remote retries re-enter the existing restart-recovery owner, which
    // verifies the saved checkpoint, controller lease, and remote target.
    const retryableNativeProcesses = await db
      .select({ run: heartbeatRuns, nextAttemptAt: nativeRunFinalizations.nextAttemptAt })
      .from(heartbeatRuns)
      .innerJoin(
        nativeRunFinalizations,
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      )
      .where(
        and(
          scope.companyId ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
          scope.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
          inArray(heartbeatRuns.status, ["running", "failed"]),
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(nativeRunFinalizations.phase, "retryable_failure"),
          isNull(nativeRunFinalizations.resultId),
          legacyWorkspaceRecoveryNotMigrated(),
          sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null`,
        ),
      );
    const claimableNativeRunIds = new Set<string>();
    const remoteRetryRunIds: string[] = [];
    const inheritedStops = await inheritedLocalExecutionsStopped(db, retryableNativeProcesses.map(({ run }) => run)
      .filter(run => {
        const profile = parseObject(run.runnerProfileJson);
        return !isNativeRunnerOwnershipHeld(run) && profile.nativeWorkspaceSync == null && profile.remoteWorkspace == null;
      }));
    const reusedRunnerStops = await checkReusedRunnerStops(retryableNativeProcesses
      .filter(({ run, nextAttemptAt }) => inheritedStops.has(run.id) && !(nextAttemptAt && nextAttemptAt > now) &&
        !activeRunExecutions.has(run.id) && !runningProcesses.has(run.id))
      .map(({ run }) => run));
    for (const { run, nextAttemptAt } of retryableNativeProcesses) {
      if (isNativeRunnerOwnershipHeld(run)) continue;
      if (!run.processPid && !run.processGroupId) {
        claimableNativeRunIds.add(run.id);
        continue;
      }
      const inheritedStop = inheritedStops.has(run.id);
      if (!await nativeProcessIsLocal(run)) {
        if (nextAttemptAt && nextAttemptAt > now) continue;
        if (activeRunExecutions.has(run.id) || runningProcesses.has(run.id)) continue;
        const profile = parseObject(run.runnerProfileJson);
        if (profile.nativeWorkspaceSync != null || profile.remoteWorkspace != null) {
          // A continuation that never started its own runner holds only its
          // predecessor's identity: resume it the way its failed attempt ran.
          const retirement = await retireInheritedRemoteRunnerIdentity(db, run.id);
          if (retirement === "retired") claimableNativeRunIds.add(run.id);
          // A lock or database error is not evidence: retry on the next sweep.
          else if (retirement === "transient") scope.onDeferredDeadline?.(Date.now() + 30_000);
          else remoteRetryRunIds.push(run.id);
        } else {
          const [taskLease] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
            eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
            sql`${environmentLeases.metadata}->>'runnerTaskLease' = 'true'`,
          )).limit(1);
          if (taskLease) remoteRetryRunIds.push(run.id);
          else if (!inheritedStop) scope.onDeferredDeadline?.(Date.now() + 30_000);
        }
        if (!inheritedStop) continue;
      }
      const processPidAlive =
        !!run.processPid && isProcessAlive(run.processPid);
      const processGroupAlive =
        !!run.processGroupId && isProcessGroupAlive(run.processGroupId);
      if (processPidAlive || processGroupAlive) {
        await markNativeOwnershipUnverified(run, {
          reason: "live_process_identifier",
          processPidAlive,
          processGroupAlive,
        });
        scope.onDeferredDeadline?.(Date.now() + 30_000);
        continue;
      }
      if (inheritedStop) {
        if (!reusedRunnerStops.stopped.has(run.id)) {
          scope.onDeferredDeadline?.(reusedRunnerStops.recheckAt.get(run.id) ?? Date.now() + 30_000);
          continue;
        }
      }
      const cleared = await db.transaction(async tx => {
        const cleared = await tx
          .update(heartbeatRuns)
          .set({
            processPid: null,
            processGroupId: null,
            processStartedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(heartbeatRuns.id, run.id),
              eq(heartbeatRuns.runtimeMode, "native"),
              eq(heartbeatRuns.nextEventSeq, run.nextEventSeq),
              run.processPid === null
                ? isNull(heartbeatRuns.processPid)
                : eq(heartbeatRuns.processPid, run.processPid),
              run.processGroupId === null
                ? isNull(heartbeatRuns.processGroupId)
                : eq(heartbeatRuns.processGroupId, run.processGroupId),
              run.processStartedAt === null
                ? isNull(heartbeatRuns.processStartedAt)
                : eq(heartbeatRuns.processStartedAt, run.processStartedAt),
            ),
          )
          .returning({ id: heartbeatRuns.id })
          .then((rows) => rows[0] ?? null);
        if (cleared) await recordNativeLocalProcessStopInTransaction(tx as unknown as Db, run);
        return cleared;
      });
      if (cleared) claimableNativeRunIds.add(cleared.id);
    }

    await beforeDispatch?.();
    if (isYieldingRunStarts()) {
      if (remoteRetryRunIds.length || claimableNativeRunIds.size) scope.onDeferredDeadline?.(Date.now() + RUN_START_YIELD_RECHECK_MS);
      return new Set<string>();
    }

    const remoteRetryClaims = remoteRetryRunIds.length
      ? (await recoverNativeRunsAfterRestart(now, remoteRetryRunIds, { skipDelegatedWork: true, trigger: "same_run_retry" })).claims
      : [];

    // An explicit result-less retryable failure resumes on the original run.
    // The database lease is claimed before dispatch so concurrent service
    // instances cannot open competing recoveries; executeRun receives the exact
    // claimed owner. Expired `observed` ownership never enters this set.
    const nativeResumeClaims =
      claimableNativeRunIds.size === 0
        ? []
        : await dispatchNativeSessionResumptions({
            db,
            runnerInstanceId:
              runtimeEnv.PAPERCLIP_INSTANCE_ID?.trim() || "paperclip-heartbeat",
            now,
            runIds: [...claimableNativeRunIds],
            deferIneligible: !scope.runId,
            onError: scope.onError,
            dispatch: (claim) => {
              const execution = executeRun(claim.runId, {
                nativeLeaseOwner: claim.leaseOwner,
                nativeResumeClaim: { leaseOwner: claim.leaseOwner, attempt: claim.attempt },
              }).catch((error) => {
                logger.error(
                  { err: error, runId: claim.runId },
                  "persisted native session resume failed",
                );
              }).finally(() => settleUnstartedNativeSessionResume(db, claim));
              activeRunExecutionPromises.add(execution);
              void execution.finally(() =>
                activeRunExecutionPromises.delete(execution),
              );
            },
          }).catch((error) => {
            scope.onError?.(error);
            logger.warn(
              { err: error },
              "failed to claim persisted native session resumptions",
            );
            return [];
          });
    const resumedRunIds = new Set(
      [...nativeResumeClaims, ...remoteRetryClaims].map((claim) => claim.runId),
    );

    return resumedRunIds;
  }

  async function recoverQuestionCancellationRequests(scope: RecoveryScope = {}) {
    // A terminal issue transition writes this intent in the same transaction
    // that closes the question's task, even when its card is retained. Consume
    // it before generic orphan recovery so a restart preserves cancellation.
    const cancellationRequests = await db
      .select({
        id: heartbeatRuns.id,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          scope.companyId ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
          scope.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
          or(inArray(heartbeatRuns.status, [
            ...CANCELLABLE_HEARTBEAT_RUN_STATUSES,
          ]), pendingFailedNativeRetryCancellationCondition()),
          sql`${heartbeatRuns.contextSnapshot} -> ${NATIVE_QUESTION_CANCELLATION_CONTEXT_KEY} is not null`,
        ),
      );
    for (const request of cancellationRequests) {
      const marker = parseObject(
        parseObject(request.contextSnapshot)[
          NATIVE_QUESTION_CANCELLATION_CONTEXT_KEY
        ],
      );
      const issueId = readNonEmptyString(marker.issueId);
      const issueStatus = readNonEmptyString(marker.issueStatus);
      const interactionId = readNonEmptyString(marker.interactionId);
      const kind = readNonEmptyString(marker.kind);
      const reason =
        kind === "interaction_withdrawn"
          ? "Question withdrawn while waiting for operator input"
          : kind === "interaction_cancelled"
            ? "Cancelled while waiting for operator input"
            : "Task closed while waiting for operator input";
      try {
        await cancelRunInternal(request.id, reason, {
          resultJson: {
            ...(kind === "interaction_withdrawn" && interactionId
              ? { withdrawnInteractionId: interactionId }
              : {}),
            ...(kind === "interaction_cancelled" && interactionId
              ? { cancelledInteractionId: interactionId }
              : {}),
            ...((!kind || kind === "issue_terminal") && issueStatus
              ? { cancelledByIssueStatus: issueStatus }
              : {}),
            ...(issueId ? { cancelledIssueId: issueId } : {}),
          },
        });
      } catch (err) {
        scope.onError?.(err);
        // Keep the marker intact for the next startup/periodic sweep.
        logger.warn(
          { err, runId: request.id },
          "native question cancellation recovery attempt failed",
        );
      }
    }

  }

  async function readActiveRecoverySettlement(run: Pick<HeartbeatRun, "id" | "companyId">) {
    const [settlement] = await db.select({
      contextSnapshot: heartbeatRuns.contextSnapshot,
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
      adapterConfig: agents.adapterConfig,
    }).from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)))
      .limit(1);
    return settlement ?? null;
  }

  async function recoverActiveExecutions(scope: RecoveryScope = {}, options: {
    staleThresholdMs?: number; resumedRunIds?: Set<string>; deferEnvironmentCleanup?: boolean;
    suppressQueueDispatch?: boolean;
  } = {}) {
    const now = new Date();
    const staleThresholdMs = options.staleThresholdMs ?? 5 * 60_000;
    const resumedRunIds = options.resumedRunIds ?? new Set<string>();
    // Find all runs stuck in "running" state (queued runs are legitimately waiting; resumeQueuedRuns handles them)
    const activeRuns = await db
      .select({
        run: activeRecoveryRunColumns,
        adapterType: agents.adapterType,
        nativeCoordinatorPhase: nativeRunFinalizations.phase,
        nativeRecoveryState: nativeRunFinalizations.recoveryState,
        nativeControllerBootId: nativeRunFinalizations.controllerBootId,
        nativeControllerPid: nativeRunFinalizations.controllerPid,
        nativeControllerProcessStartedAt:
          nativeRunFinalizations.controllerProcessStartedAt,
        nativeControllerLeaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
        nativeLeaseOwner: nativeRunFinalizations.leaseOwner,
        nativeControllerGeneration: nativeRunFinalizations.controllerGeneration,
        nativeAttempt: nativeRunFinalizations.attempt,
        nativeResultId: nativeRunFinalizations.resultId,
        nativeWorkspaceFinalizationPending: pendingNativeWorkspaceFinalizationCondition(db),
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
      .leftJoin(
        nativeRunFinalizations,
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      )
      .where(and(eq(heartbeatRuns.status, "running"),
        scope.companyId ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
        scope.runId ? eq(heartbeatRuns.id, scope.runId) : undefined));

    // Between runtime selection and the executor's claim, a native run's
    // coordinator names no controller and holds no lease, and its legacy lease
    // is stopped. Two servers serve together during every upgrade: a run the
    // other server is preparing is not ours to recover or to mark unverified.
    // Its recorded server process proves the owner alive. The run stays with
    // that owner until the owner claims it, stops (then it is recovered like
    // any run whose controller is gone), or does not claim it within the grace.
    const preparingOwnerAlive = new Set<string>();
    for (const { run, nativeCoordinatorPhase, nativeControllerBootId, nativeLeaseOwner } of activeRuns) {
      if (run.runtimeMode !== "native" || nativeCoordinatorPhase !== "observed" || nativeControllerBootId
        || nativeLeaseOwner || activeRunExecutions.has(run.id) || runningProcesses.has(run.id)) continue;
      const owner = readControllerProcess(run.controllerProcess);
      if (!owner || owner.bootId === legacyControllerBootId) continue;
      const preparingSince = (run.nativePhaseUpdatedAt ?? run.updatedAt).getTime();
      const ownerClaimsBy = preparingSince + LEGACY_LIVE_OWNER_SETTLE_GRACE_MS;
      if (now.getTime() >= ownerClaimsBy) continue;
      if ((await proveOwnerGone(preparingControllerOwnerStamp(owner))).verdict !== "alive") continue;
      preparingOwnerAlive.add(run.id);
      scope.onDeferredDeadline?.(Math.min(ownerClaimsBy, Date.now() + 30_000));
    }

    // Reuse the orphan sweep's active-run inventory. Only an expired, untracked
    // controller creates recovery work; idle sweeps add no checkpoint query.
    const expiredNativeRunIds = activeRuns.filter(({ run, nativeCoordinatorPhase, nativeControllerLeaseExpiresAt }) =>
      run.runtimeMode === "native" && nativeCoordinatorPhase === "observed"
      && (!nativeControllerLeaseExpiresAt || nativeControllerLeaseExpiresAt <= now)
      && !isNativeRunnerOwnershipHeld(run) && !preparingOwnerAlive.has(run.id)
      && !activeRunExecutions.has(run.id) && !runningProcesses.has(run.id),
    ).map(({ run }) => run.id);
    const earlyStartupRunIds = activeRuns.filter(row => expiredNativeRunIds.includes(row.run.id) &&
      readNativeStartupContext(row.run, { leaseOwner: row.nativeLeaseOwner, controllerGeneration: row.nativeControllerGeneration ?? 0,
        attempt: row.nativeAttempt ?? 0, resultId: row.nativeResultId })).map(row => row.run.id);
    const remoteRecoveryRunIds = new Set([...earlyStartupRunIds, ...await listExpiredNativeRunnerAuthorities(db, now, expiredNativeRunIds)]);
    // Startup fencing establishes ownership but must not resume a provider
    // turn before readiness. Residual recovery owns native restart dispatch
    // once the server is ready.
    if (remoteRecoveryRunIds.size && !options.suppressQueueDispatch) {
      const recovery = await recoverNativeRunsAfterRestart(now, [...remoteRecoveryRunIds]);
      for (const claim of recovery.claims) resumedRunIds.add(claim.runId);
      // An ownership wait without its own retry (the departing server is
      // still alive) is looked at again; the run stays listed until a claim.
      if (recovery.dispositions.some(entry => entry.kind === "awaiting_evidence" && !entry.retryAt))
        scope.onDeferredDeadline?.(Date.now() + 30_000);
    } else if (remoteRecoveryRunIds.size) {
      scope.onDeferredDeadline?.(Date.now() + 30_000);
    }

    const monitorIssueIds = [
      ...new Set(
        activeRuns.flatMap(({ run }) => {
          const runContext = parseObject(run.contextSnapshot);
          if (readNonEmptyString(runContext.wakeReason) !== "issue_monitor_due")
            return [];
          const issueId = readNonEmptyString(runContext.issueId);
          return issueId ? [issueId] : [];
        }),
      ),
    ];
    const monitorIssues =
      monitorIssueIds.length > 0
        ? await db
            .select({
              id: issues.id,
              companyId: issues.companyId,
              monitorNextCheckAt: issues.monitorNextCheckAt,
            })
            .from(issues)
            .where(inArray(issues.id, monitorIssueIds))
        : [];
    const monitorNextCheckAtByIssue = new Map(
      monitorIssues.map((issue) => [
        `${issue.companyId}:${issue.id}`,
        issue.monitorNextCheckAt,
      ]),
    );

    const reaped: string[] = [];
    const currentNativeController = await currentNativeControllerIdentity();

    for (const {
      run,
      adapterType,
      nativeCoordinatorPhase,
      nativeRecoveryState,
      nativeControllerBootId,
      nativeControllerPid,
      nativeControllerProcessStartedAt,
      nativeControllerLeaseExpiresAt,
      nativeResultId,
      nativeWorkspaceFinalizationPending,
    } of activeRuns) {
      if (run.runtimeMode === "native" && readNativeStartupCleanup(run)) continue;
      if (run.runtimeMode === "legacy" && isRunHandedOffForShutdown(run.id)) continue;
      if (parseObject(run.contextSnapshot).nativeQuestionCancellation) continue;
      // Native recovery owns these dispositions. Its writes happened after this
      // inventory was read; do not reap or overwrite them using the old row.
      if (remoteRecoveryRunIds.has(run.id)) continue;
      // Another live server is still preparing this run (see above).
      if (preparingOwnerAlive.has(run.id)) continue;
      // Authentication timeout requires an explicit ownership resolution, not
      // repeated reattachment or a process-gone guess on subsequent sweeps.
      if (isNativeRunnerOwnershipHeld(run)) continue;
      // The accepted result, not a missing provider process, owns this suffix.
      // The reconciler above either finishes it, records a bounded failure, or
      // preserves its explicit physical-copyback hold. Keep its source lease.
      // Startup fencing intentionally skips the reconciler so readiness does
      // not wait on workspace exports. Its narrower pass must retain the same
      // ownership boundary: a persisted accepted result is never process loss.
      if (nativeWorkspaceFinalizationPending || (options.suppressQueueDispatch && nativeResultId)) continue;
      const nativeRun = run.runtimeMode === "native";
      const nativeLocalProcess = nativeRun && !!(run.processPid || run.processGroupId) &&
        await nativeProcessIsLocal(run);
      const nativeProcessPidAlive =
        nativeLocalProcess && !!run.processPid && isProcessAlive(run.processPid);
      const nativeProcessGroupAlive =
        nativeLocalProcess &&
        !!run.processGroupId &&
        isProcessGroupAlive(run.processGroupId);
      const coordinatorOwnedByCurrentController =
        nativeRun &&
        nativeControllerBootId === currentNativeController.bootId &&
        nativeControllerPid === currentNativeController.pid &&
        nativeControllerProcessStartedAt?.getTime() ===
          currentNativeController.processStartedAt.getTime() &&
        !!nativeControllerLeaseExpiresAt &&
        nativeControllerLeaseExpiresAt.getTime() > now.getTime();
      const locallyTracked =
        runningProcesses.has(run.id) ||
        activeRunExecutions.has(run.id) ||
        coordinatorOwnedByCurrentController;
      if (nativeRun && !locallyTracked && nativeControllerBootId && nativeControllerPid
        && nativeControllerProcessStartedAt && nativeControllerLeaseExpiresAt && nativeControllerLeaseExpiresAt > now) {
        scope.onDeferredDeadline?.(nativeControllerLeaseExpiresAt.getTime());
        continue;
      }
      if (
        nativeRun &&
        ([
          "awaiting_evidence",
          "awaiting_runner_reattach",
          "resuming_session",
          "bootstrap_incomplete",
        ].includes(nativeRecoveryState ?? "") ||
          nativeCoordinatorPhase === "retryable_failure")
      ) {
        if (nativeControllerLeaseExpiresAt && nativeControllerLeaseExpiresAt > now)
          scope.onDeferredDeadline?.(nativeControllerLeaseExpiresAt.getTime());
        continue;
      }
      const observedOwnerUnverified =
        nativeRun &&
        (nativeCoordinatorPhase === "observed" ||
          (nativeCoordinatorPhase === null &&
            run.nativePhase === "observed")) &&
        !resumedRunIds.has(run.id) &&
        !locallyTracked;
      // Persisted numeric process identifiers prove only that some process is
      // alive, not that Paperclip still owns it. Likewise an observed native
      // coordinator without a live in-process execution has no durable proof
      // that its prior provider owner stopped. Keep both cases running but
      // blocked: never signal, finalize, or retry them automatically. This gate
      // intentionally precedes resumedRunIds so a claim cannot bypass the
      // ownership check.
      if (
        !locallyTracked &&
        (nativeProcessPidAlive ||
          nativeProcessGroupAlive ||
          observedOwnerUnverified)
      ) {
        await markNativeOwnershipUnverified(run, {
          reason:
            nativeProcessPidAlive || nativeProcessGroupAlive
              ? "live_process_identifier"
              : "observed_owner_unverified",
          processPidAlive: nativeProcessPidAlive,
          processGroupAlive: nativeProcessGroupAlive,
          // Read as lapsed (or unset): its owner may take it back before this write.
          leaseLapsed: nativeRun && !(nativeControllerLeaseExpiresAt && nativeControllerLeaseExpiresAt > now),
        });
        if (nativeControllerLeaseExpiresAt && nativeControllerLeaseExpiresAt > now)
          scope.onDeferredDeadline?.(nativeControllerLeaseExpiresAt.getTime());
        continue;
      }
      if (nativeRun && !locallyTracked && (run.processPid || run.processGroupId) && !nativeLocalProcess) continue;
      if (resumedRunIds.has(run.id)) continue;
      if (locallyTracked) {
        if (!activeRunExecutions.has(run.id) && !runningProcesses.has(run.id) && nativeControllerLeaseExpiresAt)
          scope.onDeferredDeadline?.(nativeControllerLeaseExpiresAt.getTime());
        continue;
      }
      // The shared prover (Phase 2): a controller of another boot whose
      // recorded process is proven gone holds no lease and needs no age guard.
      const legacyControllerProof = run.runtimeMode === "legacy" && run.controllerBootId !== legacyControllerBootId
        ? await proveLegacyController(run) : null;
      const legacyControllerGone = legacyControllerProof?.verdict === "gone";
      const legacyLease = await liveLegacyControllerExpiresAt(db, run);
      if (legacyLease && !(legacyControllerGone
        && (await settleOwnableKind(db, "legacy_controller_lease", { runIds: [run.id] })).length > 0)) {
        scope.onDeferredDeadline?.(legacyLease.getTime()); continue;
      }
      // The lease lapsed, but its owner is another server process that is
      // proven alive: two servers serve together during every upgrade, and a
      // slow database can hold a renewal past the lease. The owner stops and
      // settles its own run (controller_lease_lost, in the uncharged
      // preparation lane). Declaring it lost here would race that owner and
      // charge the failure budget. Recover it only once the owner is gone, or
      // when it has not settled the run within the grace.
      if (!legacyLease && legacyControllerProof?.verdict === "alive" && run.controllerLeaseExpiresAt) {
        const ownerSettlesBy = run.controllerLeaseExpiresAt.getTime() + LEGACY_LIVE_OWNER_SETTLE_GRACE_MS;
        if (now.getTime() < ownerSettlesBy) {
          scope.onDeferredDeadline?.(Math.min(ownerSettlesBy, Date.now() + 30_000));
          continue;
        }
      }

      // A legacy controller proves it is alive only by renewing its lease, and
      // the check above found no live lease (a missing expiry also lands here;
      // revocation below then refuses the row). When the lease belongs to a
      // previous boot, setup never reached adapter dispatch, and no process
      // was recorded, the owner is gone and no provider work can be running:
      // recover now instead of waiting for the age threshold. A dispatched
      // adapter (for example a remote HTTP request) keeps the age guard. The
      // stage is rechecked from the state committed with the revocation below.
      const priorBootSetupExpired =
        run.runtimeMode === "legacy" &&
        run.executionStage === "preparing" &&
        !!run.controllerBootId &&
        run.controllerBootId !== legacyControllerBootId &&
        !run.processPid &&
        !run.processGroupId;
      const currentAdapterTracksLocalChild =
        isTrackedLocalChildProcessAdapter(adapterType);
      const tracksLegacyLocalChild =
        run.runtimeMode !== "native" && currentAdapterTracksLocalChild;
      // Native runner processes also persist child metadata, but they must not
      // inherit legacy retry or termination authority. Use their PID/group only
      // for a read-only liveness check so a lost in-memory handle cannot cause
      // overlapping provider/tool execution while that child is still alive.
      const checksPersistedChildLiveness =
        nativeRun ? nativeLocalProcess : currentAdapterTracksLocalChild;
      // A legacy child is judged by the shared owner prover, with the stamp the
      // orphan sweep and the ownership report read. A proven-gone child needs
      // no age guard. An unprovable one (another PID space, a sandbox, or an
      // ephemeral server's pre-#19871 row) is never released here; Stop is its
      // operator action.
      // Any recorded child is proven, whatever the adapter: a run handed over
      // by the orphan sweep (for example the `process` adapter) must never be
      // released while its child may still work.
      const legacyProcessProof = !nativeRun && (checksPersistedChildLiveness || run.processPid != null || run.processGroupId != null)
        ? await proveRunProcessGone(run, "legacy_run_process") : null;
      // Apply staleness threshold to avoid false positives
      if (staleThresholdMs > 0 && !priorBootSetupExpired && !legacyControllerGone && legacyProcessProof?.verdict !== "gone") {
        const refTime = run.updatedAt ? new Date(run.updatedAt).getTime() : 0;
        if (now.getTime() - refTime < staleThresholdMs) {
          scope.onDeferredDeadline?.(refTime + staleThresholdMs);
          continue;
        }
      }

      const processPidAlive = nativeRun
        ? checksPersistedChildLiveness && !!run.processPid && isProcessAlive(run.processPid)
        : !!legacyProcessProof && legacyProcessProof.verdict !== "gone";
      const processGroupAlive =
        nativeRun &&
        checksPersistedChildLiveness &&
        !!run.processGroupId &&
        isProcessGroupAlive(run.processGroupId);
      if (
        (nativeRun ? processPidAlive || processGroupAlive : legacyProcessProof?.verdict === "alive") &&
        readHotRestartAdoptionMetadata(parseObject(run.resultJson))
      ) {
        scope.onDeferredDeadline?.(Date.now() + 30_000);
        continue;
      }
      if (processPidAlive || processGroupAlive) {
        if (run.errorCode !== DETACHED_PROCESS_ERROR_CODE) {
          const detachedMessage = legacyProcessProof?.verdict === "unprovable"
            ? `Lost in-memory process handle, and cannot prove child pid ${run.processPid ?? run.processGroupId} stopped (${legacyProcessProof.reason}); stop the run to release it`
            : processPidAlive && legacyProcessProof?.reason !== "process_group_alive"
              ? `Lost in-memory process handle, but child pid ${run.processPid} is still alive`
              : `Lost in-memory process handle, but persisted process group ${run.processGroupId} is still alive`;
          // Only a run that is still running: a Stop or the stale-lock sweep may
          // have finished it since this pass read it, and that outcome stands.
          const detachedWrite = await setRunStatusFromLive(run.id, "running", ["running"], {
            error: detachedMessage,
            errorCode: DETACHED_PROCESS_ERROR_CODE,
          });
          const detachedRun = detachedWrite.updated ? detachedWrite.run : null;
          if (detachedRun) {
            await appendRunEvent(detachedRun, {
              eventType: "lifecycle",
              stream: "system",
              level: "warn",
              message: detachedMessage,
              payload: {
                processPid: run.processPid ?? null,
                processGroupId: run.processGroupId ?? null,
                ownedProcessHandle: false,
              },
            });
          }
        }
        scope.onDeferredDeadline?.(Date.now() + 30_000);
        continue;
      }

      const runContext = parseObject(run.contextSnapshot);
      const monitorIssueId = readNonEmptyString(runContext.issueId);
      const monitorNextCheckAt = monitorIssueId
        ? monitorNextCheckAtByIssue.get(`${run.companyId}:${monitorIssueId}`)
        : undefined;
      const monitorDispatchLostWithoutFutureWake =
        readNonEmptyString(runContext.wakeReason) === "issue_monitor_due" &&
        monitorNextCheckAt !== undefined &&
        (!monitorNextCheckAt || monitorNextCheckAt.getTime() <= now.getTime());
      const reclaimPortablePreparation = priorBootSetupExpired && adapterType === "paperclip_runner" && run.scopeKind === "issue" && run.issueId
        ? portableTaskPreparationLeaseId(db, run) : undefined;
      // Do not claim an unlaunched portable preparation during startup
      // fencing. Claiming replaces its prior boot ID, while this pass is not
      // allowed to dispatch it; that would make the residual owner unable to
      // reclaim the preserved task after readiness.
      if (options.suppressQueueDispatch && reclaimPortablePreparation) {
        const [portablePreparation] = await db.select({ leaseId: reclaimPortablePreparation })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)))
          .limit(1);
        if (portablePreparation?.leaseId) {
          scope.onDeferredDeadline?.(Date.now() + 30_000);
          continue;
        }
      }
      const revokedState = await revokeExpiredLegacyControllerWithState(db, run, reclaimPortablePreparation);
      if (!revokedState) continue;
      if (revokedState.portablePreparationLeaseId) {
        // Startup fencing proves that the prior controller stopped, but it
        // must not resume portable preparation or start provider work before
        // readiness. The residual recovery owner will resume this lease later.
        if (options.suppressQueueDispatch) {
          scope.onDeferredDeadline?.(Date.now() + 30_000);
          continue;
        }
        const execution = executeRun(run.id, { portablePreparationLeaseId: revokedState.portablePreparationLeaseId }).catch(error => {
          logger.error({ err: error, runId: run.id }, "portable task preparation recovery failed");
        });
        activeRunExecutionPromises.add(execution);
        void execution.finally(() => activeRunExecutionPromises.delete(execution));
        continue;
      }
      // The scan snapshot can predate a child the old controller saved just
      // before it died. The child checks above used that snapshot, so a proven
      // gone controller is never enough here: when revocation reports a child
      // the snapshot did not, re-check on the next pass from the fresh row.
      if (legacyControllerGone && ((revokedState.processPid ?? null) !== (run.processPid ?? null)
        || (revokedState.processGroupId ?? null) !== (run.processGroupId ?? null))) {
        scope.onDeferredDeadline?.(Date.now() + 1_000);
        continue;
      }
      // The earlier snapshot may predate a final renewal that admitted the
      // adapter. Revocation leaves a fresh foreign lease, so a later pass
      // applies the age guard to that dispatched run.
      if (priorBootSetupExpired && !legacyControllerGone && staleThresholdMs > 0 && (revokedState.executionStage !== "preparing"
        || revokedState.processPid || revokedState.processGroupId)) {
        const refTime = run.updatedAt ? new Date(run.updatedAt).getTime() : 0;
        scope.onDeferredDeadline?.(Math.max(refTime + staleThresholdMs, Date.now() + 60_000));
        continue;
      }
      const settlement = await readActiveRecoverySettlement(run);
      if (!settlement) continue;
      const settledRun = { ...run, contextSnapshot: settlement.contextSnapshot, runnerProfileJson: settlement.runnerProfileJson };
      // A legacy controller persists "dispatching" in the same lease renewal
      // that admits the adapter. An expired lease that is still "preparing"
      // proves setup stopped before provider work.
      // Use the state committed with the revocation, not the earlier snapshot:
      // the old controller may have dispatched before its lease expired.
      // The revocation matched the snapshot's boot ID before replacing it.
      const restartInterruptedBeforeDispatch =
        run.runtimeMode === "legacy" &&
        revokedState.executionStage === "preparing" &&
        !!run.controllerBootId &&
        !revokedState.processPid &&
        !revokedState.processGroupId;
      // The run's owner was another server boot: a restart or replacement
      // ended it, not the agent's work. Its continuation uses the
      // server-restart lane (scheduleBoundedRetryForRun), never the failure
      // budget, and a conversation adapter continues with a fresh turn.
      const controllerReplaced = run.runtimeMode === "legacy" && !!run.controllerBootId
        && run.controllerBootId !== legacyControllerBootId;
      const conversationContinuationEligible = await runUsedConversationAdapter(db, settledRun);
      const shouldRetry =
        // Process loss spends the durable failure retry budget that
        // enqueueProcessLossRetry schedules against. Checking it here
        // keeps "retrying once" honest and lets an exhausted chain fall
        // through to the interaction continuation path below.
        // A conversation run that a restart ended draws on the server-restart
        // bound only. Other adapters keep the failure budget: a spent one
        // holds them for reconciliation (legacyExecutionNeedsReconciliation).
        // A setup that a restart stopped before dispatch did no provider work,
        // so it continues in the same lane whatever the adapter, when the row
        // names its owner process (isReplacedPreparation).
        !(controllerReplaced && (conversationContinuationEligible
          || restartInterruptedBeforeDispatch && readControllerProcess(run.controllerProcess) !== null)
          ? serverRestartBudgetSpent(settledRun, now) : failedRunRetryBudgetSpent(settledRun)) &&
        ((tracksLegacyLocalChild &&
          (!!run.processPid || !!run.processGroupId)) ||
          restartInterruptedBeforeDispatch ||
          monitorDispatchLostWithoutFutureWake ||
          (controllerReplaced && conversationContinuationEligible));
      const baseMessage = buildProcessLossMessage(settledRun);
      const processLossDiagnostic = buildProcessLossDiagnostic({
        run: settledRun,
        nowMs: Date.now(),
        observerStartedAtMs: performance.timeOrigin,
        checksPersistedChildLiveness,
        retryEligible: shouldRetry,
        controllerReplaced,
      });

      const failureWrite = await setRunStatusFromLive(
        run.id,
        "failed",
        ["running"],
        {
          error: shouldRetry ? `${baseMessage}; retrying once` : baseMessage,
          errorCode: "process_lost",
          finishedAt: now,
          ...(restartInterruptedBeforeDispatch && legacyControllerGone ? { controllerLeaseExpiresAt: now } : {}),
          resultJson: (() => {
            const result = mergeRunStopMetadataForAgent(
              { adapterType, adapterConfig: settlement.adapterConfig },
              "failed",
              {
                conversationContinuationEligible,
                resultJson: {
                  ...parseObject(run.resultJson),
                  processLossDiagnostic,
                  ...(restartInterruptedBeforeDispatch
                    ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }
                    : {}),
                },
                errorCode: "process_lost",
                errorMessage: shouldRetry
                  ? `${baseMessage}; retrying once`
                  : baseMessage,
              },
            );
            return result;
          })(),
        },
      );
      if (!failureWrite.updated || !failureWrite.run) continue;
      // Counted by the release that removes the pre-#19871 fallback. It never
      // holds the settle back.
      if (legacyProcessProof?.legacyHostFallback) {
        await persistActivity(db, { companyId: run.companyId, actorType: "system", actorId: "orphan-reaper",
          action: LEGACY_HOST_FALLBACK_EVENT, entityType: "heartbeat_run", entityId: run.id, runId: run.id,
          agentId: run.agentId, details: { reason: "process_lost", source: "active_execution_recovery" } })
          .catch(error => logger.error({ err: error, runId: run.id }, "failed to record the legacy host fallback event"));
      }
      let finalizedRun: typeof heartbeatRuns.$inferSelect | null =
        failureWrite.run;
      await setWakeupStatus(run.wakeupRequestId, "failed", {
        finishedAt: now,
        error: shouldRetry ? `${baseMessage}; retrying once` : baseMessage,
      });
      if (!finalizedRun) finalizedRun = await getRun(run.id);
      if (!finalizedRun) continue;
      finalizedRun =
        (await classifyAndPersistRunLiveness(
          finalizedRun,
          parseObject(finalizedRun.resultJson),
        )) ?? finalizedRun;
      await releaseEnvironmentLeasesForRun({
        runId: finalizedRun.id,
        companyId: finalizedRun.companyId,
        agentId: finalizedRun.agentId,
        status: finalizedRun.status,
        failureReason: finalizedRun.error ?? undefined,
        ...(options.deferEnvironmentCleanup ? { deferProviderCleanup: true } : {}),
      });

      let retriedRun: typeof heartbeatRuns.$inferSelect | null = null;
      const retryAgent = await getAgent(run.agentId);
      if (shouldRetry) {
        if (retryAgent) {
          retriedRun = await enqueueProcessLossRetry(
            finalizedRun,
            retryAgent,
            now,
          );
        }
      } else if (retryAgent) {
        const scheduled =
          await scheduleInteractionContinuationInfrastructureRetryIfEligible(
            finalizedRun,
            retryAgent,
          );
        retriedRun = scheduled?.outcome === "scheduled" ? scheduled.run : null;
      }

      if (!retriedRun) {
        // Fencing-only startup must still release the durable issue claim, but
        // its release effects must not promote queued work before readiness.
        if (options.suppressQueueDispatch) {
          await releaseIssueExecutionAndPromote(finalizedRun, {
            suppressImmediateRecovery: true,
          });
        } else {
          await releaseIssueExecutionAndPromote(finalizedRun);
        }
      }

      await appendRunEvent(finalizedRun, {
        eventType: "lifecycle",
        stream: "system",
        level: "error",
        message: shouldRetry
          ? `${baseMessage}; queued retry ${retriedRun?.id ?? ""}`.trim()
          : baseMessage,
        payload: {
          ...(run.processPid ? { processPid: run.processPid } : {}),
          ...(run.processGroupId ? { processGroupId: run.processGroupId } : {}),
          ...(retriedRun ? { retryRunId: retriedRun.id } : {}),
        },
      });

      await finalizeAgentStatus(run.agentId, "failed", baseMessage, {
        wasFirstHeartbeat: timerClaimWasFirstHeartbeat(settledRun),
      });
      // Scheduler-disabled startup is fencing only. It may settle a dead
      // controller, but must not turn that settlement into new provider work.
      if (!options.suppressQueueDispatch) await startNextQueuedRunForAgent(run.agentId);
      runningProcesses.delete(run.id);
      reaped.push(run.id);
    }

    if (reaped.length > 0) {
      logger.warn(
        { reapedCount: reaped.length, runIds: reaped },
        "reaped orphaned heartbeat runs",
      );
    }

    return reaped;
  }

  let settledProcessesDiscovered = false;

  async function reapOrphanedRuns(opts?: { staleThresholdMs?: number; startupFencingOnly?: boolean; skipNativeStatusWakeIntents?: boolean; skipScheduledRetryCancellation?: boolean; skipCapturedInstructionCommit?: boolean; skipInstructionDirectoryCleanup?: boolean; skipStoppedInstructionCollection?: boolean; skipCancelledWorkspacePreservation?: boolean; skipObsoletePolicyReviews?: boolean; skipAutomaticCompletionReviews?: boolean; skipUnsafeWorkspaceExports?: boolean; skipNativePendingEffects?: boolean; skipNativeResponsePresentation?: boolean; skipNativeReviewResponse?: boolean; skipNativeStatusReassessment?: boolean; skipRetainedNativeSessionCleanup?: boolean; skipNativeWorkspaceFinalization?: boolean; skipNativeResultCommit?: boolean; skipNativeRunProjection?: boolean; skipNativeRecoveryNotices?: boolean; skipExternalConversationSettlement?: boolean; skipExternalAgentSettlement?: boolean; skipNativeEnvironmentSettlement?: boolean }) {
    const staleThresholdMs = opts?.staleThresholdMs ?? 0;
    if (opts?.startupFencingOnly) {
      const reaped = await recoverActiveExecutions({}, {
        staleThresholdMs,
        deferEnvironmentCleanup: true,
        suppressQueueDispatch: true,
      });
      return { reaped: reaped.length, runIds: reaped };
    }
    if (!opts?.skipCancelledWorkspacePreservation) await preserveCancelledNativeWorkspaces(db);
    const now = new Date();
    if (!opts?.skipScheduledRetryCancellation) await scheduledRetryCancellation.sweep();
    // Recovery never launches a provider or infers stopped ownership from
    // terminal status. Uncaptured local copies require durable stop evidence.
    if (!opts?.skipStoppedInstructionCollection) await instructionCopies.recoverStopped().catch(error => {
      logger.warn({ err: error }, "failed to recover stopped instruction copies");
    });
    await instructionCopies.recoverCaptured({ skipCommit: opts?.skipCapturedInstructionCommit, skipDirectoryCleanup: opts?.skipInstructionDirectoryCleanup }).catch(error => {
      logger.warn({ err: error }, "failed to retry captured instruction revisions");
    });

    await sweepOrphanedRunScratch({
      resolveRunStates: async (runIds) => {
        // Markers are untrusted: only well-formed UUIDs reach the query.
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const validIds = runIds.filter((id) => uuid.test(id));
        // A run absent from this database may belong to another instance sharing the temp root.
        const states = new Map<string, RunScratchSweepRunState>(runIds.map((id) => [id, "unknown"]));
        if (validIds.length === 0) return states;
        const rows = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
          .from(heartbeatRuns).where(inArray(heartbeatRuns.id, validIds));
        for (const row of rows) states.set(row.id, isHeartbeatRunTerminalStatus(row.status) ? "terminal" : "active");
        return states;
      },
    }).then((swept) => {
      if (swept.removed.length > 0) logger.info({ removed: swept.removed.length, truncated: swept.truncated }, "swept orphaned run scratch directories");
    }).catch(error => {
      logger.warn({ err: error }, "failed to sweep orphaned run scratch directories");
    });

    // Complete persisted native results before generic orphan recovery. The
    // reconciler reads the durable workspace barrier and persisted runtime
    // mode, never the current feature flag.
    await reconcileNativeFinalizations(db, undefined, {
      skipObsoletePolicyReviews: opts?.skipObsoletePolicyReviews,
      skipAutomaticCompletionReviews: opts?.skipAutomaticCompletionReviews,
      skipUnsafeWorkspaceExports: opts?.skipUnsafeWorkspaceExports,
      skipNativePendingEffects: opts?.skipNativePendingEffects,
      skipNativeResponsePresentation: opts?.skipNativeResponsePresentation,
      skipNativeReviewResponse: opts?.skipNativeReviewResponse,
      skipNativeStatusReassessment: opts?.skipNativeStatusReassessment,
      skipNativeWorkspaceFinalization: opts?.skipNativeWorkspaceFinalization,
      skipNativeResultCommit: opts?.skipNativeResultCommit,
      skipNativeRunProjection: opts?.skipNativeRunProjection,
      skipExternalConversationSettlement: opts?.skipExternalConversationSettlement,
      skipExternalAgentSettlement: opts?.skipExternalAgentSettlement,
      skipNativeRecoveryNotices: opts?.skipNativeRecoveryNotices,
      environmentRuntime,
      pluginWorkerManager: dependencies.pluginWorkerManager,
      onWorkspaceSettled: input => settleRecoveredNativeWorkspace(input, {
        skipEnvironmentSettlement: opts?.skipNativeEnvironmentSettlement,
      }),
    }).catch((error) => {
      logger.warn(
        { err: error },
        "failed to reconcile persisted native finalizations before orphan reaping",
      );
    });
    if (!opts?.skipRetainedNativeSessionCleanup) scheduleRetainedNativeSessionCleanup();
    await reconcileRetainedWorkspaces(db, environmentRuntime, resumeRemoteStopComments);
    if (!opts?.skipNativeStatusWakeIntents) await dispatchPendingNativeStatusWakeups().catch((error) => {
      logger.warn(
        { err: error },
        "failed to dispatch persisted native status wake intents before orphan reaping",
      );
    });

    const resumedRunIds = await resumeRetryableNativeProcessSessions({}, async () => {
    const executingRun = (runId: string) => activeRunExecutions.has(runId) || runningProcesses.has(runId);
    if (!settledProcessesDiscovered) {
      settledProcessesDiscovered = await discoverSettledNativeRunProcesses(db, { skip: executingRun }).then(() => true, (error) => {
        logger.warn({ err: error }, "failed to discover settled native process identities");
        return false;
      });
    } else {
      await retryPendingSettledNativeRunProcesses(db, { skip: executingRun }).catch((error) => {
        logger.warn({ err: error }, "failed to retry settled native process identity release");
      });
    }

    });

    await recoverQuestionCancellationRequests();
    const reaped = await recoverActiveExecutions({}, { staleThresholdMs, resumedRunIds });

    // Recover an active lease whose run already ended before the same-tick
    // pending_cleanup sweep, so this tick can stop the recovered sandbox.
    // Isolate the sweep so its failure never hides the reaper result.
    let recoveredActiveLeases = 0;
    try {
      await sweepLegacyShutdownWorkspaceSettlements(db);
      const orphanedActiveLeaseSweep = await sweepOrphanedActiveLeases({
        backoffMs: staleThresholdMs,
      });
      recoveredActiveLeases = orphanedActiveLeaseSweep.recovered;
      if (orphanedActiveLeaseSweep.recovered > 0) {
        logger.warn(
          { recovered: orphanedActiveLeaseSweep.recovered },
          "recovered orphaned active environment leases",
        );
      }
    } catch {
      // Log a constant errorKind only. The exception can carry a credential in
      // its name, code, message, cause, or stack, so the sweep never reads it.
      logger.error(
        { errorKind: ORPHANED_ACTIVE_LEASE_SWEEP_ERROR_KIND },
        "orphaned active environment lease sweep failed",
      );
    }

    if (reaped.length > 0 || recoveredActiveLeases > 0) try {
      const sweep = await sweepPendingCleanupLeases({
        backoffMs: staleThresholdMs,
      });
      if (sweep.destroyed > 0 || sweep.capped > 0) {
        logger.warn(
          {
            destroyed: sweep.destroyed,
            capped: sweep.capped,
            swept: sweep.swept,
          },
          "swept pending_cleanup environment leases",
        );
      }
    } catch {
      // Log a constant errorKind only. The exception can carry a credential in
      // its name, code, message, cause, or stack, so the sweep never reads it.
      logger.error(
        { errorKind: PENDING_CLEANUP_SWEEP_ERROR_KIND },
        "pending_cleanup lease sweep failed",
      );
    }

    await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(() => new Set([
      ...activeRunExecutions, ...runningProcesses.keys(), ...adapterExecutionControls.keys(),
    ])).catch(() => {
      logger.error({ errorKind: "agent_status_reconciliation_failed" }, "stranded agent status repair failed");
    });

    return { reaped: reaped.length, runIds: reaped };
  }

  function registerResidualRecoveryWork(coordinator: Parameters<typeof registerLiveRecoveryWork>[1],
    canRun: () => boolean, enabled: () => Promise<boolean>) {
    return registerLiveRecoveryWork(db, coordinator, {
      native: scope => resumeRetryableNativeProcessSessions(scope),
      question: recoverQuestionCancellationRequests,
      active: scope => recoverActiveExecutions(scope),
      settled: async scope => {
        if (!scope.runId || activeRunExecutions.has(scope.runId) || runningProcesses.has(scope.runId)
          || adapterExecutionControls.has(scope.runId)) {
          scope.onDeferredDeadline(Date.now() + 30_000);
          return "deferred";
        }
        const { outcome, remoteStop } = await inspectSettledNativeRunProcess(db, scope.runId, scope);
        if (outcome !== "pending" && remoteStop) await acknowledgeRemoteStop(scope.runId, scope.companyId);
        return outcome;
      },
      orphanLease: scope => sweepOrphanedActiveLeases({ ...scope, backoffMs: 5 * 60_000 }),
      shutdown: scope => sweepLegacyShutdownWorkspaceSettlements(db, new Date(), scope),
      agent: scope => createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(() => new Set([
        ...activeRunExecutions, ...runningProcesses.keys(), ...adapterExecutionControls.keys(),
      ]), scope),
      enabled,
    }, canRun);
  }

  return {
    registerResidualRecoveryWork,
    registerRetainedNativeSessionCleanupWork: retainedNativeCleanup.register,
    registerNativeWorkspaceFinalizationWork: nativeWorkspaceFinalization.register,
    registerNativeEnvironmentSettlementWork: nativeEnvironmentSettlement.register,
    registerScheduledRetryCancellationWork: scheduledRetryCancellation.register,
    sweepPendingCleanupLeases,
    markNativeOwnershipUnverified,
    prepareHotRestartShutdown,
    reconcileHotRestartAdoption,
    recoverNativeRunsAfterRestart,
    reapOrphanedRuns,
    resumeRetryableNativeProcessSessions,
    recoverQuestionCancellationRequests,
    recoverActiveExecutions,
    sweepOrphanedActiveLeases,
    drainRunningRunsForShutdown,
    drainLocallyOwnedRunsForShutdown,
    handOffNativeRunsForShutdown,
  };
}
