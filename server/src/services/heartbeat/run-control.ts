import { inTextArray, inUuidArray, isCanonicalUuid, textAsUuid } from "../../database-id-filter.js";
import { externalChatRetryOwnerId } from "../../modules/external-agents/index.js";
import { preparedStatement } from "../prepared-statements.js";
import { executionRecoveryWait, writeDeferredExecutionWait } from "../deferred-execution-wait.js";
import type { DeferredReceiptRecoveryOptions } from "../deferred-execution-notifications.js";
import { observeStoppedWorkspaceRecovery } from "../workspace-recovery.js";
import { notifyScheduledRetryCancellation } from "../scheduled-retry-cancellation-notifications.js";
import { notifyChatInboundWakeNotices } from "../chat-inbound-wake-notice-notifications.js";
import { resumeDeferredChatWake } from "../durable-chat-wakeup.js";
import { notifyEnvironmentCleanup } from "../environment-cleanup-notifications.js";
import { readNativeStopExecutionEvidence } from "./native-stop-evidence-read.js";
import { LEASE_RELEASE_DEFERRAL_KEY, nativeRunNeverLaunchedRunner, readLeaseReleaseDeferral,
  settleUnchangedNativeWorkspace, wakeStoppingAgentLifecycle, nextLeaseReleaseTriggers, nextLeaseReleaseBootIds, nextLeaseReleaseRetryAt,
  type LeaseReleaseDeferral } from "../environment-lease-release-deferral.js";
import { pendingFailedNativeRetryCancellationCondition } from "../native-runtime/native-cancellation-request.js";
import { readTaskRetryIntent, reconcileTaskChatRetryReceipts } from "../task-retry.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, readNativeLocalProcessStop, recordedLocalExecutionStopped } from "../native-local-process-stop.js";
import { isHeartbeatRunTerminalStatus } from "./run-lifecycle.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import { reapRunDescendants } from "./run-descendant-reaper.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "../heartbeat-run-status-payload.js";
import { publishLiveEvent } from "../live-events.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "./queue.js";
import { CANCELLABLE_HEARTBEAT_RUN_STATUSES } from "./recovery.js";
import {
  type WakeupOptions,
} from "./run-preparation.js";
import { preserveWorkspaceRestoreRecoveryMetadataSql } from "../legacy-workspace-restore-recovery.js";
import { nativeRunHasNoWorkspaceAccess } from "../workspace-restore-recovery-state.js";
import { preserveNativeFailedWorkspace } from "../native-runtime/native-failed-workspace-recovery.js";
import { NativeWorkspaceFinalizationBusyError } from "../native-runtime/native-workspace-finalization-ownership.js";
import { readNativeWorkspaceSyncReference } from "../native-runtime/native-workspace-sync.js";
import { isProviderAccessRecoverySuppressed } from "../ai-auth-failure.js";
import {
  nativeRetryCancellationCommitCondition,
  nativeRetryCancellationEligible,
  claimCancellationRequest,
  interruptedDuetStop,
  rethrowNativeCancellationLockConflict,
} from "../native-runtime/native-cancellation-request.js";
import {
  canContinueCancelledRun,
  readRunCancellation,
  requestedRunCancellation,
  userStopBoundaryAt,
} from "../run-cancellation.js";
import { settleSlackConversation } from "../slack-conversation-lifecycle.js";
import { readQueuedInteractionResponse } from "../queued-interaction-response.js";
import {
  isAcknowledgedNativeStop,
  acknowledgedNativeApiStopExecutionHasStopped,
  acknowledgedNativeStopExecutionHasStopped,
} from "../acknowledged-native-stop.js";
import { completeTerminatedRemoteNativeSessionCleanup } from "../../vendor/paperclip-runner/index.js";
import {
  hasRemoteTerminationReceipt,
  remoteExecutionHasStopped,
  stoppedRemoteCleanupScopes,
} from "../remote-execution-termination.js";
import {
  admitExplicitNativeContinuation,
  isUserCommentContinuationReason,
} from "../explicit-native-continuation.js";
import { undeliveredLegacyUserCommentIds } from "../queued-comment-delivery.js";
import { isCancelledNativeStartup, isInterruptedNativePreparation } from "../cancelled-native-startup.js";
import { settleInterruptedNativeBootstrap, recordInterruptedPreparationContinuation } from "../legacy-execution-recovery.js";
import {
  executionBlockerPredicate,
  getExecutionBlocker,
} from "../execution-blocker.js";
import {
  CONVERSATION_CONTINUATION_POLICY,
  runUsedConversationAdapter,
  hasConversationContinuationPolicy,
} from "../conversation-continuation.js";
import {
  abortRunPreparation,
  adapterExecutionControls,
  captureAdapterStopOwnership,
  reportAdapterStopIfUnsettled,
  waitForAdapterStop,
} from "../adapter-execution-control.js";
import { AdapterStopTimeoutError } from "../adapter-stop-timeout.js";
import { isTransientLockContention, postgresErrorCode } from "../transient-lock-contention.js";
import { pendingBudgetRunCancellationPredicate, pendingBudgetRunIdsForScopeQuery } from "./budget-cancellation.js";
import { notifyBudgetStopsSettled } from "../budget-resume-continuation.js";
import { withBudgetSpan } from "../budget-tracing.js";
import { reportServerError } from "../../error-reporter.js";
import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  isNotNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  type EnvironmentLeaseStatus,
} from "@paperclipai/shared";
import {
  agents,
  agentWakeupRequests,
  browserUseRuns,
  browserUseSessions,
  companies,
  environmentLeases,
  heartbeatRuns,
  heartbeatRunEvents,
  issueComments,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  projects,
  teamMembers,
} from "@paperclipai/db";
import {
  conflict,
  HttpError,
  notFound,
} from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import {
  queuedCommentIdsFromWakePayload,
  withQueuedCommentIdsInWakePayload,
  withQueuedCommentIdsInRunContext,
} from "../issue-queued-comment-queue.js";
import {
  cancelNativeSession,
  closeWarmNativeSessionsForEnvironment,
} from "../native-runtime/index.js";
import { getNativeSessionSteeringState, steerNativeSession } from "../native-runtime/native-session-executor.js";
import { currentControllerBootId } from "../controller-process-identity.js";
import {
  peerIpcConfigured,
  registerPeerTopicHandler,
  sendToPeer,
  type PeerIpcService,
  type PeerSendResult,
} from "../peer-ipc.js";
import { runningProcesses } from "../../adapters/index.js";
import { parseObject } from "../../adapters/utils.js";
import { resumePreservedResultFinalization } from "../preserved-result-finalization.js";
import { isNativeRunnerOwnershipHeld, nativeManualAdmissionOwnerColumns, nativeRunnerOwnershipNotHeldCondition } from "../native-runtime/native-runner-ownership.js";
import { readNativeStartupCleanup, acknowledgeNativeStartupCleanup } from "../native-runtime/native-startup-cleanup.js";
import { prepareNativeStartupRequeue } from "../native-runtime/native-startup-requeue.js";
import { INTERRUPTED_PREPARATION_RETRY_REASON } from "../execution-recovery-attempt.js";
import {
  withCurrentBudgetEnforcement,
  type BudgetEnforcementScope,
} from "../budgets.js";
import { terminateLocalService } from "../local-service-supervisor.js";
import { deriveCommentId } from "../../modules/run-dispatch/index.js";
import { WakeQueueApplicationError } from "../../modules/wake-queue/index.js";
import { isUuidLike } from "@paperclipai/shared";
import {
  type ProviderResourceDisposition,
} from "../environment-runtime.js";

import type { createHeartbeatRunState } from "./run-state.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type { createHeartbeatRetries, HeartbeatRetryDependencies } from "./retries.js";
import type { createHeartbeatQueue } from "./queue.js";
import type { createHeartbeatRecovery } from "./recovery.js";
import type { createWakeQueue, PostCommitEffect as WakeQueuePostCommitEffect } from "../../modules/wake-queue/index.js";
import type { environmentRunOrchestrator } from "../environment-run-orchestrator.js";

type ProcessRunCancellationSettlement = {
  settled: Promise<void>;
  failed: boolean;
  error?: unknown;
};

// This bounds external Stop concurrency across scopes and heartbeat service
// instances sharing a database. Durable cancellation rows own recovery.
const budgetStopDeliveryLimits = new WeakMap<Db, { active: number; waiting: Array<() => void> }>();

async function withBudgetStopDelivery<T>(db: Db, work: () => Promise<T>): Promise<T> {
  let limit = budgetStopDeliveryLimits.get(db);
  if (!limit) {
    limit = { active: 0, waiting: [] };
    budgetStopDeliveryLimits.set(db, limit);
  }
  if (limit.active >= 4) await new Promise<void>(resolve => limit.waiting.push(resolve));
  else limit.active += 1;
  try {
    return await withBudgetSpan("budget.cancellation.deliver", work);
  } finally {
    const next = limit.waiting.shift();
    if (next) next();
    else limit.active -= 1;
  }
}

/** `preservePauseDeferred`: the stop comes from a pause, which keeps the
 * messages it deferred for delivery once the pause lifts. */
export type StopInvocationOptions = { preservePauseDeferred?: boolean; trigger?: string };

/** Cancellation shares executor ownership and delegates lifecycle and admission effects. */

export interface HeartbeatRunControlDependencies extends Pick<ReturnType<typeof createHeartbeatRunState>,
  "getRun" | "getAgent" | "getRunCleanupState" | "getRunExecutionWait">,
  Pick<ReturnType<typeof createHeartbeatLifecycle>,
    "mergeRunStopMetadataForAgent" | "setRunStatusFromLive" | "setRunStatus" | "setWakeupStatus" | "appendRunEvent">,
  Pick<HeartbeatRetryDependencies, "finalizeAgentStatus"> {
  verifyStartupCleanup?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>;
  options: {
    closeWarmNativeSessionsForRun?: (input: {
      runId: string;
      reason: string;
    }) => Promise<{ closed: number; busy: number; failed: number }>;
    peerIpc?: PeerIpcService;
    localBootId?: string;
  };
  envOrchestrator: Pick<ReturnType<typeof environmentRunOrchestrator>, "releaseForRun">;
  enqueueWakeup: ReturnType<typeof createHeartbeatQueue>["enqueueWakeup"];
  startNextQueuedRunForAgent: ReturnType<typeof createHeartbeatQueue>["startNextQueuedRunForAgent"];
  sweepPendingCleanupLeases: ReturnType<typeof createHeartbeatRecovery>["sweepPendingCleanupLeases"];
  timerClaimWasFirstHeartbeat: ReturnType<typeof createHeartbeatRetries>["timerClaimWasFirstHeartbeat"];
  scheduleBoundedRetry: ReturnType<typeof createHeartbeatRetries>["scheduleBoundedRetry"];
  wakeQueue: Pick<ReturnType<typeof createWakeQueue>, "releaseIssueExecution">;
  applyWakeQueuePostCommitEffects: (effects: WakeQueuePostCommitEffect[]) => Promise<void>;
  getSchedulingSuppression: () => Promise<{ suppressed: boolean }>;
  // Scheduler and route service instances must retain the same in-process barriers.
  activeRunExecutions: Set<string>;
  processRunCancellationSettlements: Map<string, ProcessRunCancellationSettlement>;
  failedProcessRunCancellations: Map<string, ProcessRunCancellationSettlement>;
}

export function leaseReleaseStatusForRunStatus(
  status: string | null | undefined,
): Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed"> {
  if (status === "cancelled") return "expired";
  return status === "failed" || status === "timed_out" ? "failed" : "released";
}

export function providerResourceDispositionForTerminalRun(
  desired: ProviderResourceDisposition | undefined,
  status: string | null | undefined,
): ProviderResourceDisposition | undefined {
  if (desired !== "keep_running") return desired;
  return status === "succeeded" ? desired : "stop_and_retain";
}

export async function terminateHeartbeatRunProcess(input: {
  pid: number | null | undefined;
  processGroupId: number | null | undefined;
  graceMs?: number;
  signal?: NodeJS.Signals;
}) {
  const pid = input.pid ?? null;
  const processGroupId = input.processGroupId ?? null;
  if (typeof pid !== "number" && typeof processGroupId !== "number") return;

  await terminateLocalService(
    {
      pid:
        typeof pid === "number" && Number.isInteger(pid) && pid > 0
          ? pid
          : (processGroupId ?? 0),
      processGroupId:
        typeof processGroupId === "number" &&
        Number.isInteger(processGroupId) &&
        processGroupId > 0
          ? processGroupId
          : null,
    },
    { forceAfterMs: input.graceMs, signal: input.signal },
  );
}

export async function cancelHeartbeatNativeRun(input: {
  db: Db;
  runId: string;
  reason: string;
  runtimeMode: string | null;
  cancellationRequestId?: string;
  /** See CancelRunOptions.nativeStopRecovery. */
  localExecutorExitedBeforeDispatch?: boolean;
  /** See CancelRunOptions.nativeStopRecovery. */
  localExecutorExitedBeforeProviderTurn?: boolean;
  cancel?: (
    runId: string,
    reason: string,
    options: { db: Db; scope: "run"; cancellationRequestId?: string; localExecutorExitedBeforeDispatch?: boolean;
      localExecutorExitedBeforeProviderTurn?: boolean },
  ) => Promise<{ decision: unknown | null; auditId: string | null }>;
}) {
  if (input.runtimeMode !== "native") {
    return { decision: null, auditId: null };
  }
  const options = {
    db: input.db,
    scope: "run" as const,
    ...(input.cancellationRequestId ? { cancellationRequestId: input.cancellationRequestId } : {}),
    ...(input.localExecutorExitedBeforeDispatch ? { localExecutorExitedBeforeDispatch: true } : {}),
    ...(input.localExecutorExitedBeforeProviderTurn ? { localExecutorExitedBeforeProviderTurn: true } : {}),
  };
  const cancellation = input.cancel
    ? await input.cancel(input.runId, input.reason, options)
    : await cancelNativeSession(input.runId, input.reason, options);
  if (!cancellation.decision || !cancellation.auditId) {
    throw new Error("native_cancellation_outcome_not_audited");
  }
  return cancellation;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export const PEER_IPC_TOPIC_RUN_CONTROL = "run-control";
const PEER_RUN_CONTROL_NATIVE_AWAIT_MS = 250;

export type PeerRunControlAction = "cancel" | "steer" | "steer-probe" | "interrupt";

export type PeerRunControlMessage =
  | {
      action: "cancel" | "interrupt";
      runId: string;
      companyId: string;
      reason: string;
      errorCode?: string;
      cancellationRequestId?: string;
      terminationGraceMs?: number;
    }
  | {
      action: "steer";
      runId: string;
      companyId: string;
      messageId: string;
      message: string;
      timeoutMs?: number;
    }
  | {
      action: "steer-probe";
      runId: string;
      companyId: string;
    };

export type PeerRunControlDeliveryResult = {
  action: PeerRunControlAction;
  runId: string;
  delivered: boolean;
  abortedPreparation?: boolean;
  abortedAdapter?: boolean;
  signalledProcess?: boolean;
  cancelledNative?: boolean;
  steeredTurnId?: string;
  steeringDisposition?: "available" | "unsupported" | "temporarily_unavailable";
  ignoredReason?: string;
};

export async function resolveRunControllerBootId(
  db: Db,
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    "id" | "companyId" | "runtimeMode" | "controllerBootId" | "controllerProcess"
  >,
): Promise<string | null> {
  const direct = readNonEmptyString(run.controllerBootId);
  if (direct) return direct.trim();
  const processBootId = readNonEmptyString(parseObject(run.controllerProcess).bootId);
  if (processBootId) return processBootId.trim();
  if (run.runtimeMode === "native") {
    const [coordinator] = await db
      .select({ controllerBootId: nativeRunFinalizations.controllerBootId })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.companyId, run.companyId),
          eq(nativeRunFinalizations.runId, run.id),
        ),
      )
      .limit(1);
    const nativeBootId = readNonEmptyString(coordinator?.controllerBootId);
    if (nativeBootId) return nativeBootId.trim();
  }
  return null;
}

export async function notifyPeerRunControl(
  db: Db,
  targetBootId: string,
  message: PeerRunControlMessage,
  options: { peerIpc?: PeerIpcService; localBootId?: string; timeoutMs?: number } = {},
): Promise<PeerSendResult<PeerRunControlDeliveryResult>> {
  const localBootId = options.localBootId ?? options.peerIpc?.localBootId ?? currentControllerBootId();
  if (!targetBootId || targetBootId === localBootId) {
    return { ok: false, bootId: targetBootId, reason: "self" };
  }
  const send = options.peerIpc
    ? options.peerIpc.sendToPeer.bind(options.peerIpc)
    : sendToPeer;
  return await send<PeerRunControlDeliveryResult>(
    db,
    targetBootId,
    PEER_IPC_TOPIC_RUN_CONTROL,
    message,
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
  );
}

function parsePeerRunControlMessage(payload: unknown): PeerRunControlMessage | null {
  const record = parseObject(payload);
  const action = readNonEmptyString(record.action);
  const runId = readNonEmptyString(record.runId);
  const companyId = readNonEmptyString(record.companyId);
  if (!action || !runId || !companyId) return null;
  if (action === "cancel" || action === "interrupt") {
    const reason = readNonEmptyString(record.reason) ?? "Cancelled by control plane";
    const errorCode = readNonEmptyString(record.errorCode) ?? undefined;
    const cancellationRequestId = readNonEmptyString(record.cancellationRequestId) ?? undefined;
    const terminationGraceMs =
      typeof record.terminationGraceMs === "number" && Number.isFinite(record.terminationGraceMs)
        ? record.terminationGraceMs
        : undefined;
    return {
      action,
      runId,
      companyId,
      reason,
      ...(errorCode ? { errorCode } : {}),
      ...(cancellationRequestId ? { cancellationRequestId } : {}),
      ...(terminationGraceMs !== undefined ? { terminationGraceMs } : {}),
    };
  }
  if (action === "steer") {
    const messageId = readNonEmptyString(record.messageId);
    const message = readNonEmptyString(record.message);
    if (!messageId || !message) return null;
    const timeoutMs =
      typeof record.timeoutMs === "number" && Number.isFinite(record.timeoutMs)
        ? Math.max(50, Math.min(10_000, Math.trunc(record.timeoutMs)))
        : undefined;
    return {
      action: "steer",
      runId,
      companyId,
      messageId,
      message,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  if (action === "steer-probe") {
    return {
      action: "steer-probe",
      runId,
      companyId,
    };
  }
  return null;
}

function hasPersistedCancellationState(
  run: Pick<typeof heartbeatRuns.$inferSelect, "status" | "resultJson">,
): boolean {
  if (run.status === "cancelled") return true;
  const result = parseObject(run.resultJson);
  if (Object.keys(parseObject(result.cancellation)).length > 0) return true;
  if (Object.keys(parseObject(result.startupCancellation)).length > 0) return true;
  if (Object.keys(parseObject(result.nativeCancellation)).length > 0) return true;
  const execCancelState = readNonEmptyString(parseObject(result.executionCancellation).state);
  return execCancelState === "requested" || execCancelState === "acknowledged";
}

export type RegisterPeerRunControlHandlerOptions = {
  peerIpc?: PeerIpcService;
  terminateProcess?: typeof terminateHeartbeatRunProcess;
  cancelNative?: (
    runId: string,
    reason: string,
    options: { db: Db; scope: "run"; cancellationRequestId?: string },
  ) => Promise<unknown>;
  steerNative?: typeof steerNativeSession;
  probeSteeringState?: typeof getNativeSessionSteeringState;
  onLocalRunControl?: (
    message: PeerRunControlMessage,
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "status" | "runtimeMode">,
  ) => Promise<boolean | void> | boolean | void;
};

/**
 * Registers the `"run-control"` peer IPC topic handler so an owning worker
 * immediately interrupts its live in-memory child handle / adapter / native
 * session or delivers same-turn steering after durable DB state is committed.
 */
export function registerPeerRunControlHandler(
  db: Db,
  options: RegisterPeerRunControlHandlerOptions = {},
): () => void {
  const register = options.peerIpc
    ? options.peerIpc.registerTopicHandler.bind(options.peerIpc)
    : registerPeerTopicHandler;
  const terminateProcess = options.terminateProcess ?? terminateHeartbeatRunProcess;
  const cancelNative = options.cancelNative ?? ((runId, reason, opts) => cancelNativeSession(runId, reason, opts));
  const steerNative = options.steerNative ?? steerNativeSession;
  const probeSteeringState = options.probeSteeringState ?? getNativeSessionSteeringState;

  return register<unknown, PeerRunControlDeliveryResult>(PEER_IPC_TOPIC_RUN_CONTROL, async (payload) => {
    const message = parsePeerRunControlMessage(payload);
    if (!message) {
      return { action: "cancel", runId: "", delivered: false, ignoredReason: "invalid_payload" };
    }

    const [run] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
        runtimeMode: heartbeatRuns.runtimeMode,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, message.runId), eq(heartbeatRuns.companyId, message.companyId)))
      .limit(1);

    if (!run) {
      return { action: message.action, runId: message.runId, delivered: false, ignoredReason: "run_not_found" };
    }

    if (message.action === "steer-probe") {
      if (run.status !== "running") {
        return {
          action: "steer-probe",
          runId: message.runId,
          delivered: true,
          steeringDisposition: "temporarily_unavailable",
        };
      }
      const state = await probeSteeringState(message.runId).catch(() => ({
        disposition: "temporarily_unavailable" as const,
      }));
      return {
        action: "steer-probe",
        runId: message.runId,
        delivered: true,
        steeringDisposition: state.disposition,
      };
    }

    if (message.action === "steer") {
      if (run.status !== "running") {
        return { action: "steer", runId: message.runId, delivered: false, ignoredReason: "run_not_running" };
      }
      if (options.onLocalRunControl) {
        const customHandled = await options.onLocalRunControl(message, run);
        if (customHandled === true) {
          return { action: "steer", runId: message.runId, delivered: true };
        }
      }
      try {
        const steered = await steerNative({
          runId: message.runId,
          correlationId: message.messageId,
          message: message.message,
          timeoutMs: message.timeoutMs ?? 1_000,
        });
        return {
          action: "steer",
          runId: message.runId,
          delivered: true,
          steeredTurnId: steered.turnId,
        };
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "steer_failed";
        logger.debug({ err: error, runId: message.runId, code }, "peer run-control steer was not delivered locally");
        return {
          action: "steer",
          runId: message.runId,
          delivered: false,
          ignoredReason: code,
        };
      }
    }

    // Authoritative durable DB check: refuse to interrupt a run unless the
    // caller persisted cancellation state in Postgres first.
    if (!hasPersistedCancellationState(run)) {
      return {
        action: message.action,
        runId: message.runId,
        delivered: false,
        ignoredReason: "cancellation_not_persisted",
      };
    }

    const abortedPreparation = abortRunPreparation(message.runId, message.reason);

    let abortedAdapter = false;
    const control = adapterExecutionControls.get(message.runId);
    if (control && !control.controller.signal.aborted) {
      control.controller.abort(new Error(message.reason));
      abortedAdapter = true;
    }

    let signalledProcess = false;
    const running = runningProcesses.get(message.runId);
    if (running) {
      const graceMs =
        message.terminationGraceMs !== undefined && Number.isFinite(message.terminationGraceMs)
          ? Math.max(100, Math.min(30_000, Math.trunc(message.terminationGraceMs)))
          : Math.max(1, running.graceSec) * 1000;
      signalledProcess = true;
      // terminateHeartbeatRunProcess delivers the OS signal synchronously on entry
      // before awaiting exit/SIGKILL escalation; do not block the IPC response on graceMs.
      void terminateProcess({
        pid: running.child.pid,
        processGroupId: running.processGroupId,
        graceMs,
      }).catch((err) => {
        logger.warn({ err, runId: message.runId }, "peer run-control process termination failed");
      });
    }

    let cancelledNative = false;
    if (run.runtimeMode === "native") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const nativePromise = cancelNative(message.runId, message.reason, {
          db,
          scope: "run",
          ...(message.cancellationRequestId ? { cancellationRequestId: message.cancellationRequestId } : {}),
        }).then(
          () => {
            cancelledNative = true;
          },
          (err) => {
            logger.debug({ err, runId: message.runId }, "peer run-control native cancellation did not settle immediately");
          },
        );
        await Promise.race([
          nativePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PEER_RUN_CONTROL_NATIVE_AWAIT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    let customDelivered = false;
    if (options.onLocalRunControl) {
      customDelivered = (await options.onLocalRunControl(message, run)) === true;
    }

    return {
      action: message.action,
      runId: message.runId,
      delivered: abortedPreparation || abortedAdapter || signalledProcess || cancelledNative || customDelivered,
      abortedPreparation,
      abortedAdapter,
      signalledProcess,
      cancelledNative,
    };
  });
}

export async function steerRunViaPeer(
  db: Db,
  input: {
    runId: string;
    companyId: string;
    messageId: string;
    message: string;
    timeoutMs?: number;
    peerIpc?: PeerIpcService;
    localBootId?: string;
    steerNative?: typeof steerNativeSession;
    remoteOnly?: boolean;
  },
): Promise<{ delivered: boolean; routedToPeer: boolean; turnId?: string; reason?: string }> {
  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      runtimeMode: heartbeatRuns.runtimeMode,
      controllerBootId: heartbeatRuns.controllerBootId,
      controllerProcess: heartbeatRuns.controllerProcess,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
    .limit(1);

  if (!run || run.status !== "running") {
    return { delivered: false, routedToPeer: false, reason: "run_not_running" };
  }

  const localBootId = input.localBootId ?? input.peerIpc?.localBootId ?? currentControllerBootId();
  const ownerBootId = await resolveRunControllerBootId(db, run);
  if (ownerBootId && ownerBootId !== localBootId) {
    const sent = await notifyPeerRunControl(
      db,
      ownerBootId,
      {
        action: "steer",
        runId: run.id,
        companyId: run.companyId,
        messageId: input.messageId,
        message: input.message,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      },
      { peerIpc: input.peerIpc, localBootId, timeoutMs: input.timeoutMs },
    );
    if (!sent.ok) {
      return { delivered: false, routedToPeer: true, reason: sent.reason };
    }
    return {
      delivered: sent.result?.delivered === true,
      routedToPeer: true,
      ...(sent.result?.steeredTurnId ? { turnId: sent.result.steeredTurnId } : {}),
      ...(sent.result?.ignoredReason ? { reason: sent.result.ignoredReason } : {}),
    };
  }

  if (input.remoteOnly) {
    return { delivered: false, routedToPeer: false, reason: "local_owner" };
  }

  const steerNative = input.steerNative ?? steerNativeSession;
  try {
    const steered = await steerNative({
      runId: run.id,
      correlationId: input.messageId,
      message: input.message,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return { delivered: true, routedToPeer: false, turnId: steered.turnId };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "steer_failed";
    return { delivered: false, routedToPeer: false, reason: code };
  }
}

export type CancelRunOptions = {
    beforeNativeCancellationFence?: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<void>;
    /** Cancel only the run in the state the caller authorized. */
    expectedStatus?: "scheduled_retry" | "running";
    budgetEnforcement?: BudgetEnforcementScope;
    /** Optional board request identity, atomically reserved for native Stop. */
    cancellationRequestId?: string;
    cancellationRequestedByUserId?: string | null;
    errorCode?: string;
    resultJson?: Record<string, unknown>;
    eventMessage?: string;
    eventPayload?: Record<string, unknown>;
    /** Per-call graceful process shutdown window, bounded to a safe range. */
    terminationGraceMs?: number;
    /** Caller is immediately scheduling an explicit successor path. */
    suppressImmediateRecovery?: boolean;
    /** Settle a durable Stop. Only a fresh executor that exited before dispatch,
     * or one whose startup the Stop aborted before any provider turn while this
     * process still coordinates the run, can acknowledge it without waiting for
     * another controller. */
    nativeStopRecovery?: { exitedBeforeDispatch: boolean; exitedBeforeProviderTurn?: boolean };
  };

/** The same durable fence protects both individual Stop and budget fan-out.
 * It records intent only; provider termination still needs its own receipt. */
function runCancellationFenceSql(input: {
  cancellation: ReturnType<typeof requestedRunCancellation>;
  errorCode: string;
  attribution?: Pick<Record<string, unknown>, "cancelledByActorType" | "cancelledByUserId">;
  reassignmentStopRequested?: boolean;
  preserveCancellation?: boolean;
  budgetEnforcement?: BudgetEnforcementScope;
}) {
  const cancellation = JSON.stringify(input.cancellation);
  const startupCancellation = sql`jsonb_build_object(
    'requestedAt', ${new Date().toISOString()}::text,
    'errorCode', ${input.errorCode}::text,
    'beforeNativeSelection', ${heartbeatRuns.runtimeMode} = 'legacy'
      and ${heartbeatRuns.runtimeModeResolvedAt} is null
      and ${heartbeatRuns.executionStage} = 'preparing'
      and coalesce(${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType' = 'paperclip_runner', false)
  )`;
  let startupFence = input.preserveCancellation
    ? sql`coalesce(${heartbeatRuns.resultJson}->'startupCancellation', ${startupCancellation})`
    : startupCancellation;
  if (input.budgetEnforcement) {
    const intent = JSON.stringify({ companyId: input.budgetEnforcement.companyId,
      scopeType: input.budgetEnforcement.scopeType, scopeId: input.budgetEnforcement.scopeId,
      policyId: input.budgetEnforcement.enforcement?.policyId, version: input.budgetEnforcement.enforcement?.version,
      createdBefore: input.budgetEnforcement.createdBefore?.toISOString() });
    startupFence = sql`${startupFence} || jsonb_build_object('budgetEnforcement',
      coalesce(nullif(${heartbeatRuns.resultJson}->'startupCancellation'->'budgetEnforcement', 'null'::jsonb), ${intent}::jsonb))`;
  }
  return sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ||
    ${JSON.stringify(input.attribution ?? {})}::jsonb ||
    ${JSON.stringify(input.reassignmentStopRequested ? { reassignmentStopRequested: true } : {})}::jsonb ||
    jsonb_build_object('cancellation', ${input.preserveCancellation
      ? sql`coalesce(${heartbeatRuns.resultJson}->'cancellation', ${cancellation}::jsonb)`
      : sql`${cancellation}::jsonb`}) ||
    jsonb_build_object('startupCancellation', ${startupFence})`;
}

/** Run control binds cancellation, resource release, and saved-input resumption. */
const releaseSourceRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      errorCode: heartbeatRuns.errorCode,
      livenessState: heartbeatRuns.livenessState,
      resultJson: sql<Record<string, unknown>>`jsonb_build_object(
        'configurationIncomplete', ${heartbeatRuns.resultJson}->'configurationIncomplete',
        'providerFailure', ${heartbeatRuns.resultJson}->'providerFailure'
      )`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, sql.placeholder("runId")),
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
    ))
    .prepare("heartbeat_run_control_release_source"),
);

const releaseCompletedRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextIssueId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'issueId'`,
      contextTaskId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'taskId'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, sql.placeholder("runId")),
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
    ))
    .prepare("heartbeat_run_control_release_completed"),
);

export function createHeartbeatRunControl(db: Db, dependencies: HeartbeatRunControlDependencies) {
  const {
    getRun,
    getRunCleanupState,
    getRunExecutionWait,
    options,
    envOrchestrator,
    activeRunExecutions,
    enqueueWakeup,
    getAgent,
    sweepPendingCleanupLeases,
    getSchedulingSuppression,
    wakeQueue,
    applyWakeQueuePostCommitEffects,
    processRunCancellationSettlements,
    mergeRunStopMetadataForAgent,
    setRunStatusFromLive,
    failedProcessRunCancellations,
    setWakeupStatus,
    appendRunEvent,
    finalizeAgentStatus,
    timerClaimWasFirstHeartbeat,
    startNextQueuedRunForAgent,
    setRunStatus,
  } = dependencies;

  async function releaseEnvironmentLeasesForRun(input: {
    runId: string;
    companyId: string;
    agentId: string;
    status: string | null | undefined;
    failureReason?: string | null;
    providerResourceDisposition?: ProviderResourceDisposition;
    respectCleanupDeadlines?: boolean;
    trigger?: string;
    nativeLifecycleTelemetry?: {
      provider: string;
      harness: string;
      lifecycleMode: "per_turn" | "warm";
      sandboxResource: "keep_running" | "stop_and_reuse" | "destroy_after_turn";
    };
  }) {
    let leaseOwnerRun = await getRunCleanupState(input.runId);
    if (leaseOwnerRun && isNativeRunnerOwnershipHeld(leaseOwnerRun)) return;
    const cancelledRun = leaseOwnerRun?.runtimeMode === "native" && leaseOwnerRun.status === "cancelled"
      ? await getRun(input.runId) : null;
    if (cancelledRun) leaseOwnerRun = cancelledRun;
    if (leaseOwnerRun && isNativeRunnerOwnershipHeld(leaseOwnerRun)) return;
    // Recovery can finish workspace copy-back outside the executor's finally.
    // Successful copy-back does not earn warm retention for a failed turn.
    const status = leaseOwnerRun?.status ?? input.status;
    let providerResourceDisposition = providerResourceDispositionForTerminalRun(
      input.providerResourceDisposition,
      status,
    );
    let neverLaunched: boolean | undefined;
    const runnerNeverLaunched = async () => neverLaunched ??= leaseOwnerRun?.runtimeMode === "native"
      && isHeartbeatRunTerminalStatus(status) && await nativeRunNeverLaunchedRunner(db, input.runId, input.companyId);
    const defer = (reason: string) => deferEnvironmentLeaseRelease(input, reason, providerResourceDisposition);
    if (cancelledRun?.runtimeMode === "native" && status === "cancelled"
      && readNativeWorkspaceSyncReference(cancelledRun.runnerProfileJson?.nativeWorkspaceSync)?.state === "prepared"
      && !nativeRunHasNoWorkspaceAccess(cancelledRun) && !await runnerNeverLaunched()) {
      let deferral: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await preserveNativeFailedWorkspace(db, cancelledRun, { allowPreterminal: true });
          deferral = null;
          break;
        } catch (error) {
          const busy = error instanceof NativeWorkspaceFinalizationBusyError;
          deferral = busy ? "workspace_owner_active" : "workspace_retention_busy";
          if (!busy || attempt > 0 || !await clearExpiredNativeFinalizationOwner(input.runId, input.companyId)) break;
        }
      }
      if (deferral) {
        // Keep the active source eligible for the bounded retention sweep.
        // Teardown must not release it after retention lost a lock or DB write.
        logger.warn({ runId: input.runId }, "Deferred cancelled workspace teardown until file retention is recorded");
        return await defer(deferral);
      }
      providerResourceDisposition = "stop_and_retain";
    }
    if (providerResourceDisposition === "destroy" && !await runnerNeverLaunched()) {
      const closeResult = await (
        options.closeWarmNativeSessionsForRun ??
        (async ({ runId, reason }) => {
          const activeLeases = await db
            .select({
              environmentId: environmentLeases.environmentId,
              providerLeaseId: environmentLeases.providerLeaseId,
            })
            .from(environmentLeases)
            .where(
              and(
                eq(environmentLeases.companyId, input.companyId),
                eq(environmentLeases.heartbeatRunId, runId),
                eq(environmentLeases.status, "active"),
              ),
            );
          const targets = new Map<string, { environmentId: string; providerLeaseId?: string }>();
          for (const row of activeLeases) {
            if (typeof row.environmentId !== "string" || row.environmentId.length === 0) continue;
            const providerLeaseId = typeof row.providerLeaseId === "string" && row.providerLeaseId.length > 0
              ? row.providerLeaseId
              : undefined;
            const key = `${row.environmentId}\0${providerLeaseId ?? ""}`;
            if (!targets.has(key)) targets.set(key, { environmentId: row.environmentId, providerLeaseId });
          }
          const aggregate = { closed: 0, busy: 0, failed: 0 };
          for (const target of targets.values()) {
            const result = await closeWarmNativeSessionsForEnvironment({
              environmentId: target.environmentId,
              ...(target.providerLeaseId ? { providerLeaseId: target.providerLeaseId } : {}),
              runId,
              reason,
            });
            aggregate.closed += result.closed;
            aggregate.busy += result.busy;
            aggregate.failed += result.failed;
          }
          return aggregate;
        })
      )({
        runId: input.runId,
        reason: "terminal heartbeat run destroyed its environment lease",
      }).catch((err) => {
        logger.warn(
          { err, runId: input.runId },
          "failed to close warm native sessions before environment lease destruction",
        );
        return { closed: 0, busy: 0, failed: 1 };
      });
      // A failed remote checkpoint cannot veto destruction of the isolated
      // sandbox after the run stopped. Provider destruction supplies the exit
      // proof; it does not turn the interrupted checkpoint into a success.
      const remoteLeases = closeResult.failed > 0 && leaseOwnerRun &&
          ["cancelled", "failed", "timed_out", "interrupted"].includes(leaseOwnerRun.status)
        ? await db.select({ provider: environmentLeases.provider }).from(environmentLeases).where(and(
            eq(environmentLeases.companyId, input.companyId),
            eq(environmentLeases.heartbeatRunId, input.runId),
          ))
        : [];
      const canDestroyRemote = remoteLeases.length > 0 &&
        remoteLeases.every(lease => lease.provider && lease.provider !== "local");
      if (closeResult.busy > 0 || (closeResult.failed > 0 && !canDestroyRemote)) {
        logger.warn(
          { runId: input.runId, warmNativeSessions: closeResult },
          "deferred environment lease destruction until warm native sessions close",
        );
        return await defer(closeResult.busy > 0 ? "warm_session_busy" : "warm_session_close_failed");
      }
    }
    const releaseResult = await envOrchestrator
      .releaseForRun({
        heartbeatRunId: input.runId,
        companyId: input.companyId,
        agentId: input.agentId,
        status: leaseReleaseStatusForRunStatus(status),
        failureReason: input.failureReason ?? undefined,
        providerResourceDisposition,
        ...(input.respectCleanupDeadlines ? { respectCleanupDeadlines: true } : {}),
        nativeLifecycleTelemetry: input.nativeLifecycleTelemetry,
      })
      .catch((err) => {
        logger.warn(
          { err, runId: input.runId },
          "failed to release environment leases for heartbeat run",
        );
        return null;
      });
    for (const releaseError of releaseResult?.errors ?? []) {
      logger.warn(
        {
          err: releaseError.error,
          leaseId: releaseError.leaseId,
          runId: input.runId,
        },
        "failed to release environment lease for heartbeat run",
      );
    }
    if (isHeartbeatRunTerminalStatus(status) && (!releaseResult || releaseResult.errors.length > 0)) await defer("release_failed");
    else if (isHeartbeatRunTerminalStatus(status) && leaseOwnerRun?.runtimeMode === "native") await defer("release_skipped");
    if (cancelledRun && neverLaunched
      && readNativeWorkspaceSyncReference(cancelledRun.runnerProfileJson?.nativeWorkspaceSync)?.state === "prepared") {
      await settleUnchangedNativeWorkspace(db, input.runId, input.companyId).catch(() => {
        logger.warn({ runId: input.runId }, "could not record that a stopped run left no files to recover");
      });
    }
    if (isHeartbeatRunTerminalStatus(status) && releaseResult?.released.length) await wakeAgentAfterRunLeasesSettled(input).catch(() => {
      logger.warn({ runId: input.runId }, "could not wake the agent's stop after its run leases settled");
    });
    await acknowledgeRemoteStop(input.runId, input.companyId);
  }

  async function wakeAgentAfterRunLeasesSettled(input: { runId: string; companyId: string; agentId: string }) {
    const [unsettled] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId),
      inArray(environmentLeases.status, ["active", "pending_cleanup"]))).limit(1);
    if (!unsettled) await db.transaction(tx => wakeStoppingAgentLifecycle(tx as unknown as Db, input.agentId));
  }

  async function clearExpiredNativeFinalizationOwner(runId: string, companyId: string) {
    const cleared = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.companyId, companyId),
        isNotNull(nativeRunFinalizations.leaseOwner), lte(nativeRunFinalizations.leaseExpiresAt, new Date()),
        isNull(nativeRunFinalizations.resultId),
        sql`exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.id} = ${runId}
          and ${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.status} = 'cancelled')`))
      .returning({ runId: nativeRunFinalizations.runId });
    return cleared.length > 0;
  }

  async function deferEnvironmentLeaseRelease(input: { runId: string; companyId: string; trigger?: string }, reason: string,
    providerResourceDisposition: ProviderResourceDisposition | undefined) {
    const leases = await Promise.resolve().then(() => db.select({ id: environmentLeases.id, metadata: environmentLeases.metadata })
      .from(environmentLeases).where(and(eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.heartbeatRunId, input.runId), eq(environmentLeases.status, "active"))))
      .catch(() => {
        logger.warn({ runId: input.runId, reason }, "could not record a deferred environment lease release");
        return [];
      });
    for (const lease of leases) {
      const previous = readLeaseReleaseDeferral(lease.metadata);
      const attempts = (previous?.attempts ?? 0) + 1;
      const deferral: LeaseReleaseDeferral = { reason, attempts,
        retryAt: nextLeaseReleaseRetryAt(previous, attempts),
        failingSince: previous?.failingSince ?? new Date().toISOString(),
        triggers: nextLeaseReleaseTriggers(previous, input.trigger), attemptedByBootIds: nextLeaseReleaseBootIds(previous),
        providerResourceDisposition: providerResourceDisposition ?? null };
      const recorded = await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.orphanActiveLeases,
          JSON.stringify({ companyId: input.companyId, runId: input.runId, leaseId: lease.id }));
        await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb)
          || ${JSON.stringify({ [LEASE_RELEASE_DEFERRAL_KEY]: deferral })}::jsonb` })
          .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active")));
      }).then(() => true, () => false);
      if (!recorded) {
        logger.warn({ runId: input.runId, leaseId: lease.id, reason }, "could not record a deferred environment lease release");
        continue;
      }
      logger.warn({ runId: input.runId, leaseId: lease.id, reason, attempts, retryAt: deferral.retryAt,
        failingSince: deferral.failingSince }, "deferred environment lease release; a background pass retries it");
    }
  }

  async function acknowledgeRemoteStop(runId: string, companyId: string) {
    // The provider receipt arrives after adapter settlement. A remote ACP child
    // has no host PID, so only this target-aware boundary can acknowledge Stop.
    const state = await getRunCleanupState(runId);
    if (state?.runtimeMode === "native") {
      const scopes = await stoppedRemoteCleanupScopes(db, companyId, runId);
      for (const remoteCleanupScope of scopes ?? []) {
        completeTerminatedRemoteNativeSessionCleanup({ companyId, runId, remoteCleanupScope });
      }
    }
    // Finalization can append a harmless event after proof was read. Retry
    // only a lost API compare-and-set, with fresh complete proof each time.
    for (let attempt = 0; attempt < 3; attempt++) {
      const stopped = state?.status === "cancelled" ? await getRun(runId) : null;
      // Native interrupt acknowledgement is not physical containment. Require
      // exact remote lease teardown, or the API provider's terminal receipt and
      // the local controller's retirement, before publishing shared Stop proof.
      // Keep workspace preservation separate: a stopped provider can still owe files.
      if (stopped?.status === "cancelled" && stopped.companyId === companyId &&
          parseObject(stopped.resultJson?.executionCancellation).state === "requested" &&
          (stopped.runtimeMode === "native" ? isAcknowledgedNativeStop(stopped)
            : stopped.runtimeMode === "legacy" && await runUsedConversationAdapter(db, stopped))) {
        const apiStopped = stopped.runtimeMode === "native" && await acknowledgedNativeApiStopExecutionHasStopped(db, stopped);
        if (!apiStopped && !await remoteExecutionHasStopped(db, companyId, runId)) return;
        const acknowledged = await db.update(heartbeatRuns).set({
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
            executionCancellation: { ...parseObject(stopped.resultJson?.executionCancellation),
              state: "acknowledged", acknowledgedAt: new Date().toISOString(),
              proof: apiStopped ? "provider_api_stop_receipt" : "provider_termination_receipt" },
            ...(stopped.runtimeMode === "legacy" ? { conversationContinuation: CONVERSATION_CONTINUATION_POLICY } : {}),
                   })}::jsonb`,
          updatedAt: new Date(),
        }).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.status, "cancelled"),
          sql`${heartbeatRuns.resultJson}->'executionCancellation'->>'state' = 'requested'`,
          apiStopped ? and(eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.driverKind, "cursor_cloud_api"),
            eq(heartbeatRuns.nextEventSeq, stopped.nextEventSeq),
            eq(heartbeatRuns.agentId, stopped.agentId), eq(heartbeatRuns.nativeIssueId, stopped.nativeIssueId!),
            isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
            eq(heartbeatRuns.nativeSessionId, stopped.nativeSessionId!), eq(heartbeatRuns.runnerInstanceId, stopped.runnerInstanceId!),
            sql`${heartbeatRuns.runnerProfileJson}->'executionPlacement' = ${JSON.stringify({ kind: "provider_api", provider: "cursor_cloud", controller: "paperclip" })}::jsonb`,
            sql`${heartbeatRuns.runnerProfileJson}->>'backend' = 'cursor_cloud_api'`,
            sql`jsonb_build_object(
              'companyId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'companyId',
              'runId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'runId',
              'agentId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'agentId',
              'issueId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'issueId'
            ) = ${JSON.stringify({ companyId, runId, agentId: stopped.agentId, issueId: stopped.nativeIssueId })}::jsonb`,
            sql`jsonb_build_object(
              'normalizedSessionId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'session'->'normalizedSessionId',
              'driverKind', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'session'->'driverKind'
            ) = ${JSON.stringify({ normalizedSessionId: stopped.nativeSessionId, driverKind: "cursor_cloud_api" })}::jsonb`,
            sql`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'provider'->>'kind' = 'cursor_cloud'`,
            sql`not exists (select 1 from ${environmentLeases} where ${environmentLeases.companyId} = ${heartbeatRuns.companyId}
              and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`) : undefined,
          stopped.runtimeMode === "native" ? sql`${heartbeatRuns.resultJson}->'nativeCancellation' = ${JSON.stringify(stopped.resultJson?.nativeCancellation)}::jsonb` : undefined)).returning({ id: heartbeatRuns.id });
        if (acknowledged.length > 0) {
          publishLiveEvent({
            companyId: stopped.companyId,
            type: "heartbeat.run.status",
            payload: buildHeartbeatRunStatusLiveEventPayload(stopped),
          });
        }
        if (!apiStopped || acknowledged.length > 0) return;
      } else return;
    }
  }

  async function resumeRemoteStopComments(run: NonNullable<Awaited<ReturnType<typeof getRunExecutionWait>>>, requestId?: string) {
    if (!isHeartbeatRunTerminalStatus(run.status) || adapterExecutionControls.has(run.id)) return;
    let interruptedPreparation = false;
    if (["interrupted", "failed"].includes(run.status) && run.runtimeMode === "legacy" &&
        !run.runtimeModeResolvedAt && run.executionStage === "preparing") {
      const current = await getRun(run.id, { includeExecutionEvidence: true });
      if (current && await isInterruptedNativePreparation(db, current)) {
        const settled = await settleInterruptedNativeBootstrap(db, { run: current, providerDispatchStarted: false });
        if (settled) { run = settled; interruptedPreparation = true; }
      }
    }
    const [preparationCoordinator] = run.runtimeMode === "legacy" && run.status === "cancelled" && !run.runtimeModeResolvedAt
      ? await db.select().from(nativeRunFinalizations).where(and(
          eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
        )) : [];
    const cancelledPreparation = run.runtimeMode === "legacy" &&
      await isCancelledNativeStartup(db, run, preparationCoordinator);
    if (run.runtimeMode !== "native" && !cancelledPreparation && !interruptedPreparation &&
        parseObject(run.resultJson?.startupCancellation).beforeNativeSelection !== true &&
        !(await remoteExecutionHasStopped(db, run.companyId, run.id)) &&
        !(await recordedLocalExecutionStopped(db, run))) return;
    const issueId = run.nativeIssueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null);
    if (!issueId) return;
    const currentRun = run.runtimeMode === "native" ? await readNativeStopExecutionEvidence(db, run.companyId, run.id) : null;
    const [coordinator] = currentRun ? await db.select({ phase: nativeRunFinalizations.phase,
      leaseOwner: nativeRunFinalizations.leaseOwner }).from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
    )) : [];
    // The ordinary path still enforces task holds, ownership, and native session
    // cleanup before starting a provider.
    const stoppedNativeExecution = currentRun && isAcknowledgedNativeStop(currentRun) &&
      !activeRunExecutions.has(run.id) && !coordinator?.leaseOwner &&
      ["terminal_failure", "applied"].includes(coordinator?.phase ?? "") &&
      await acknowledgedNativeStopExecutionHasStopped(db, currentRun);
    if (stoppedNativeExecution) await observeStoppedWorkspaceRecovery(db, { companyId: run.companyId, issueId, runId: run.id });
    const stoppedNativeContinuation = stoppedNativeExecution && !(await getExecutionBlocker(db, run.companyId, issueId));
    const legacyContinuation = run.runtimeMode === "legacy" &&
      hasConversationContinuationPolicy((await getRunExecutionWait(run.companyId, run.id))?.resultJson) &&
      !(await getExecutionBlocker(db, run.companyId, issueId));
    if (run.runtimeMode !== "native" && run.runtimeMode !== "legacy") return;
    const pending = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      inArray(agentWakeupRequests.requestedByActorType, ["user", "system"]),
      requestId ? eq(agentWakeupRequests.id, requestId) : undefined,
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    )).orderBy(asc(agentWakeupRequests.requestedAt)).limit(50);
    if (interruptedPreparation) {
      if (pending.length || requestId) await recordInterruptedPreparationContinuation(db, run, "delegated");
      else {
        const [task] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
          eq(issues.companyId, run.companyId), eq(issues.id, issueId),
        ));
        if (!(await getSchedulingSuppression()).suppressed && task?.assigneeAgentId === run.agentId &&
            ["todo", "in_progress", "in_review"].includes(task.status)) {
          const retry = await dependencies.scheduleBoundedRetry(run.id);
          await recordInterruptedPreparationContinuation(db, run,
            retry.outcome === "scheduled" ? retry.run.status === "cancelled" ? "blocked" : "delivered"
              : retry.outcome === "retry_exhausted" ? "exhausted" : "deferred",
            retry.outcome === "scheduled" ? retry.run.id : undefined);
        } else await recordInterruptedPreparationContinuation(db, run, "deferred");
      }
    }
    for (const wake of pending) {
      if (wake.idempotencyKey?.startsWith("chat-inbound:")) {
        await resumeDeferredChatWake(db, { companyId: run.companyId, agentId: run.agentId,
          issueId, requestId: wake.id }).catch(() => {
          logger.warn({ requestId: wake.id }, "saved chat source could not resume after cleanup");
        });
        continue;
      }
      if (wake.requestedByActorType !== "user") continue;
      if (readTaskRetryIntent(wake.payload)) { await resumeTaskRetry(wake.companyId, wake.id); continue; }
      let payload = parseObject(wake.payload);
      if (payload.queuedCommentInterrupt) {
        await resumeQueuedCommentInterrupt(wake.companyId, wake.id);
        continue;
      }
      let context = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
      let commentId = deriveCommentId(context, payload);
      let requestedByActorId = wake.requestedByActorId;
      const reason = readNonEmptyString(context.wakeReason) ?? wake.reason;
      if (run.runtimeMode === "native" || cancelledPreparation) {
        const ids = await undeliveredLegacyUserCommentIds(db, run.companyId, issueId, run.agentId,
          queuedCommentIdsFromWakePayload(payload));
        if (!ids.length) continue;
        payload = withQueuedCommentIdsInWakePayload(payload, ids);
        context = withQueuedCommentIdsInRunContext(context, ids);
        commentId = ids.at(-1)!;
        // A coalesced queue can contain several authors. Its saved comments,
        // not the outer wake's first author, authorize the remaining input.
        const [author] = await db.select({ id: issueComments.authorUserId }).from(issueComments).where(and(
          eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId), eq(issueComments.id, commentId),
        ));
        requestedByActorId = author?.id ?? null;
      }
      if (legacyContinuation || stoppedNativeContinuation) {
        if (!commentId || !run.finishedAt || !requestedByActorId ||
            !isUserCommentContinuationReason(reason)) continue;
        const [comment] = await db.select().from(issueComments).where(and(
          eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId),
          sql`${issueComments.id}::text = ${commentId}`, eq(issueComments.authorType, "user"),
          eq(issueComments.authorUserId, requestedByActorId), isNull(issueComments.deletedAt),
          isNull(issueComments.createdByRunId),
          gt(issueComments.createdAt, userStopBoundaryAt(run)!),
        ));
        if (!comment?.body.trim()) continue;
      } else {
        let wait = executionRecoveryWait();
        const admitted = await admitExplicitNativeContinuation({ db, companyId: run.companyId, issueId,
          agentId: run.agentId, actorType: wake.requestedByActorType, actorId: requestedByActorId,
          reason, commentId, successorRunId: randomUUID(), dryRun: true,
          queuedCommentRequestId: wake.id,
          onBlocked: (reason, message) => { wait = { reason, message }; },
        });
        if (!admitted) {
          await writeDeferredExecutionWait(db, { companyId: run.companyId, requestId: wake.id }, wait);
          continue;
        }
      }
      // Re-enter ordinary admission with the original user's authority. It
      // atomically adopts the deferred comments and still applies every gate.
      await enqueueWakeup(run.agentId, { source: wake.source as WakeupOptions["source"], triggerDetail: (wake.triggerDetail ?? undefined) as WakeupOptions["triggerDetail"],
        reason, payload, contextSnapshot: context,
        requestedByActorType: "user", requestedByActorId,
        queuedCommentRequestId: wake.id,
        idempotencyKey: `remote-stop-comment:${run.id}:${wake.id}` }, wake.id);
      break;
    }
  }

  async function resumeQueuedCommentInterrupt(companyId: string, queueId: string, opts?: { retryCleanup?: boolean }) {
    return resumeSavedComments(companyId, queueId, true, opts);
  }

  async function resumeSavedComments(companyId: string, queueId: string, interrupted = false, opts?: { retryCleanup?: boolean }) {
    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.id, queueId), eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
    ));
    if (!wake) return;
    const payload = parseObject(wake.payload);
    let actorId = readNonEmptyString(parseObject(payload.queuedCommentInterrupt).actorId);
    let commentIds = queuedCommentIdsFromWakePayload(payload);
    const issueId = readNonEmptyString(payload.issueId);
    if (!issueId || wake.idempotencyKey?.startsWith("chat-inbound:")) return;
    const response = await readQueuedInteractionResponse(db, companyId, issueId, payload);
    if (!commentIds.length && !response) return;
    // Resolved cards are immutable input. Only an explicit Interrupt click can
    // authorize continuation across a stopped execution; ordinary completion
    // uses normal deferred-wake promotion.
    if (response && !interrupted) return;
    if (!interrupted) {
      commentIds = await undeliveredLegacyUserCommentIds(db, companyId, issueId, wake.agentId, commentIds);
      if (!commentIds.length) return;
      // The queue itself may have begun as a system wake. The saved human
      // comment, not that wake's origin or mutable caller payload, is authority.
      const [comment] = await db.select().from(issueComments).where(and(
        eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
        eq(issueComments.id, commentIds[commentIds.length - 1]!), eq(issueComments.authorType, "user"),
        isNull(issueComments.createdByRunId), isNull(issueComments.deletedAt),
      )).orderBy(desc(issueComments.createdAt)).limit(1);
      if (!comment?.body.trim() || !comment.authorUserId) return;
      actorId = comment.authorUserId;
    }
    if (!actorId) return;
    const agent = await getAgent(wake.agentId);
    if (!agent || agent.companyId !== companyId || (agent.adapterType === "paperclip_runner" && !interrupted && !response?.source.requiresFreshSession)) return;
    const [active] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, wake.agentId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
    )).limit(1);
    if (active) return;
    if (interrupted && opts?.retryCleanup) {
      // Only the HTTP click grants an extra cleanup attempt. Periodic retries
      // reuse the intent to deliver, never a fresh provider teardown budget.
      const sourceRun = await db.transaction(async tx => {
        const [task] = await tx.select().from(issues).where(and(
          eq(issues.companyId, companyId), eq(issues.id, issueId),
        )).for("update");
        const [current] = await tx.select().from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.id, queueId), eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, wake.agentId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
          sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt'->>'actorId' = ${actorId}`,
        ));
        if (!task || task.assigneeAgentId !== wake.agentId || ["done", "cancelled"].includes(task.status) ||
            !current || (!queuedCommentIdsFromWakePayload(current.payload).length &&
              !await readQueuedInteractionResponse(tx as unknown as Db, companyId, issueId, current.payload))) return null;
        const [successor] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, wake.agentId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
          inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
        )).limit(1);
        if (successor) return null;
        const blocker = await getExecutionBlocker(tx as unknown as Db, companyId, issueId);
        const run = blocker?.runId ? await tx.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, blocker.runId),
          eq(heartbeatRuns.agentId, wake.agentId), eq(heartbeatRuns.runtimeMode, "legacy"),
          inArray(heartbeatRuns.status, ["failed", "timed_out", "interrupted", "cancelled"]),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
        )).then(rows => rows[0]) : null;
        if (!run || activeRunExecutions.has(run.id) || adapterExecutionControls.has(run.id)) return null;
        // Older ephemeral leases recorded successful cleanup without a provider
        // receipt. Re-verify them through the recorded teardown path; a timestamp
        // alone never certifies termination. Retained/reusable resources stay put.
        const historical = await tx.select().from(environmentLeases).where(and(
          eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, run.id),
          eq(environmentLeases.leasePolicy, "ephemeral"), isNotNull(environmentLeases.releasedAt),
          inArray(environmentLeases.status, ["released", "expired", "failed"]),
        )).for("update");
        for (const lease of historical) {
          if (!lease.provider || lease.provider === "local" || !lease.providerLeaseId || hasRemoteTerminationReceipt(lease)) continue;
          // Provider resource IDs identify physical sandboxes. A lease in any
          // company can still own this resource; never destroy it on behalf of
          // this company. This existence-only guard exposes no foreign data.
          const [otherOwner] = await tx.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
            ne(environmentLeases.id, lease.id), eq(environmentLeases.provider, lease.provider),
            eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
            or(isNull(environmentLeases.releasedAt), inArray(environmentLeases.status, ["active", "retained", "pending_cleanup"])),
          )).limit(1);
          if (otherOwner) continue;
          await notifyEnvironmentCleanup(tx, { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined });
          await tx.update(environmentLeases).set({ status: "pending_cleanup", updatedAt: new Date() })
            .where(eq(environmentLeases.id, lease.id));
        }
        return run;
      });
      if (sourceRun) await sweepPendingCleanupLeases({ explicitRetry: {
        companyId, runId: sourceRun.id, actorId, reason: "queued_comment_interrupt",
      } });
    }
    const deliveryPayload = response ? { ...payload } : withQueuedCommentIdsInWakePayload(payload, commentIds);
    delete deliveryPayload.queuedCommentInterrupt;
    await enqueueWakeup(wake.agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
      payload: deliveryPayload, contextSnapshot: response
        ? { ...parseObject(payload._paperclipWakeContext), issueId, triggeredBy: "board", actorId,
            responsibleUserId: actorId }
        : withQueuedCommentIdsInRunContext({
            issueId, triggeredBy: "board", actorId, responsibleUserId: actorId,
          }, commentIds),
      requestedByActorType: "user", requestedByActorId: actorId,
      ...(interrupted ? { queuedCommentInterruptId: queueId } : { queuedCommentRequestId: queueId }),
      issueStateGuard: { assigneeAgentId: wake.agentId,
        statuses: ["todo", "in_progress", "in_review", "blocked", ...(interrupted ? ["done"] : [])] },
      idempotencyKey: `queued-comment-${interrupted ? "interrupt" : "delivery"}:${queueId}`,
    }, queueId);
  }

  async function resumeTaskRetry(companyId: string, requestId: string) {
    if ((await getSchedulingSuppression()).suppressed) return;
    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, requestId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"), eq(agentWakeupRequests.reason, "task_retry"),
      eq(agentWakeupRequests.requestedByActorType, "user"),
    ));
    const intent = readTaskRetryIntent(wake?.payload);
    if (intent?.queuedChatRequestId) {
      await reconcileTaskChatRetryReceipts(db, { companyId, requestId });
      return;
    }
    if (!wake || !intent || intent.chatActionId || intent.canonicalIntentId || intent.generationId !== wake.id ||
        intent.actorId !== wake.requestedByActorId) return;
    const issueId = readNonEmptyString(wake.payload?.issueId);
    if (!issueId) return;
    await enqueueWakeup(wake.agentId, { source: "on_demand", triggerDetail: "manual", reason: "task_retry",
      requestedByActorType: "user", requestedByActorId: intent.actorId, taskRetryRequestId: wake.id,
      payload: { issueId }, contextSnapshot: { issueId, triggeredBy: "board", actorId: intent.actorId,
        responsibleUserId: intent.actorId },
      issueStateGuard: { assigneeAgentId: wake.agentId, statuses: ["todo", "in_progress", "in_review", "blocked"] },
      idempotencyKey: `task-retry-dispatch:${wake.id}` }, wake.id);
    // Admission held this Retry because its source run's files are saved and
    // its accepted result can be applied. Apply it now instead of a new turn.
    // One key read after admission; the resumption runs only for a held Retry.
    const [held] = await db.select({ status: agentWakeupRequests.status, payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, wake.id)));
    if (held?.status === "deferred_issue_execution"
      && parseObject(held.payload?.executionWait).reason === "finalizing_saved_result")
      await resumePreservedResultFinalization(db, companyId, intent.sourceRunId);
  }

  async function resumeExecutionWaitComments(scope: DeferredReceiptRecoveryOptions = {}) {
    if ((await getSchedulingSuppression()).suppressed) return;
    await reconcileTaskChatRetryReceipts(db, scope);
    const wakeupPayloadIssueUuidSql = sql`case when (${agentWakeupRequests.payload}->>'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${agentWakeupRequests.payload}->>'issueId')::uuid end`;
    const retries = await db.select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
      .from(agentWakeupRequests).innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
        sql`${issues.id} = ${wakeupPayloadIssueUuidSql}`,
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId)))
      .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
      .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
        scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
        eq(agentWakeupRequests.reason, "task_retry"),
        sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
        sql`${agentWakeupRequests.payload}->'taskRetry'->>'chatActionId' is null`,
        sql`${agentWakeupRequests.payload}->'taskRetry'->>'queuedChatRequestId' is null`,
        notInArray(issues.status, ["done", "cancelled"])))
      .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    for (const retry of retries) {
      await db.update(agentWakeupRequests).set({ updatedAt: new Date() }).where(eq(agentWakeupRequests.id, retry.id));
      await resumeTaskRetry(retry.companyId, retry.id).catch(err => {
        scope.onError?.(err); logger.warn({ err, requestId: retry.id }, "Task retry dispatch deferred");
      });
    }
    const waits = await db.select({
      id: agentWakeupRequests.id,
      companyId: agentWakeupRequests.companyId,
      agentId: agentWakeupRequests.agentId,
      issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'`,
    })
      .from(agentWakeupRequests)
      .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
        sql`${issues.id} = ${wakeupPayloadIssueUuidSql}`,
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId)))
      .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
      .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
        scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
        exists(db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, issues.companyId), eq(issueRecoveryActions.sourceIssueId, issues.id),
        executionBlockerPredicate(),
      ))), sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
        eq(agentWakeupRequests.requestedByActorType, "user"),
        sql`${agentWakeupRequests.payload}->'executionWait' is not null`,
        sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
        lte(agentWakeupRequests.updatedAt, new Date(Date.now() - 30_000)),
        notInArray(issues.status, ["done", "cancelled"])))
      .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    const seen = new Set<string>();
    for (const wake of waits) {
      const issueId = String(wake.issueId);
      if (seen.has(issueId)) continue;
      seen.add(issueId);
      // Advance the cursor even for invalid evidence so one damaged task cannot
      // starve later requests in this bounded scan. Preserve concurrent edits.
      const [claimed] = await db.update(agentWakeupRequests).set({ updatedAt: new Date() }).where(and(
        eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, wake.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        lte(agentWakeupRequests.updatedAt, new Date(Date.now() - 30_000)),
      )).returning({ id: agentWakeupRequests.id });
      if (!claimed) continue;
      // Match normal admission's deterministic current blocker selection. An
      // arbitrary historical action must not choose the retry's source run.
      const blocker = await getExecutionBlocker(db, wake.companyId, issueId);
      const sourceId = blocker?.runId;
      if (!sourceId || !isUuidLike(sourceId)) continue;
      const run = await getRunExecutionWait(wake.companyId, sourceId);
      if (!run || run.companyId !== wake.companyId || run.agentId !== wake.agentId) continue;
      if (canContinueCancelledRun(run)) {
        await resumeSavedComments(wake.companyId, wake.id).catch(err => {
          scope.onError?.(err);
          logger.warn({ err, runId: run.id }, "failed to resume saved input after provider cancellation");
        });
        continue;
      }
      await resumeRemoteStopComments(run, wake.id).catch(err => {
        scope.onError?.(err);
        logger.warn({ err, runId: run.id }, "failed to resume saved execution-wait message");
      });
    }
  }

  async function releaseIssueExecutionAndPromote(
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId">,
    options: { suppressImmediateRecovery?: boolean; resumeStrandedQueue?: boolean; deferredPostCommitEffects?: WakeQueuePostCommitEffect[] } = {},
  ) {
    try {
      const [source] = await releaseSourceRunStatement(db).execute({
        runId: run.id,
        companyId: run.companyId,
      });
      const { postCommitEffects } = await wakeQueue.releaseIssueExecution({
        companyId: run.companyId,
        runId: run.id,
        now: new Date(),
        // A durable authentication card owns recovery. Uncarded auth or access
        // failures also wait for the user instead of triggering immediate retries.
        suppressImmediateRecovery: options.suppressImmediateRecovery || isProviderAccessRecoverySuppressed(source),
        ...(options.resumeStrandedQueue ? { resumeStrandedQueue: true } : {}),
      });
      if (options.deferredPostCommitEffects) {
        options.deferredPostCommitEffects.push(...postCommitEffects);
      } else {
        await applyWakeQueuePostCommitEffects(postCommitEffects);
      }
      const [completed] = await releaseCompletedRunStatement(db).execute({
        runId: run.id,
        companyId: run.companyId,
      });
      const issueId = readNonEmptyString(completed?.contextIssueId)
        ?? readNonEmptyString(completed?.contextTaskId) ?? completed?.nativeIssueId;
      if (completed?.status === "succeeded" && issueId) {
        await settleSlackConversation(db, run.companyId, issueId).catch((err) => {
          logger.warn({ err, runId: run.id }, "Slack conversation settlement deferred to reconciliation");
        });
      }
    } catch (error) {
      if (
        error instanceof WakeQueueApplicationError &&
        error.code === "responsible_user_unresolved"
      ) {
        // Every other `responsible_user_unresolved` HttpError in this file
        // carries `code` inside its own `details`; match that shape here too.
        throw new HttpError(422, error.message, { code: error.code, ...error.details });
      }
      throw error;
    }
  }

  async function listProjectScopedRunIds(companyId: string, projectId: string, createdBefore?: Date, database: Db = db) {
    const runIssueId = sql<
      string | null
    >`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const effectiveProjectId = sql<
      string | null
    >`coalesce(${heartbeatRuns.contextSnapshot} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await database
      .selectDistinctOn([heartbeatRuns.id], { id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(runIssueId)),
        ),
      )
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          createdBefore ? lt(heartbeatRuns.createdAt, createdBefore) : undefined,
          inArray(heartbeatRuns.status, [
            ...CANCELLABLE_HEARTBEAT_RUN_STATUSES,
          ]),
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  async function listProjectScopedWakeupIds(
    companyId: string,
    projectId: string,
    database: Db = db,
  ) {
    const wakeIssueId = sql<
      string | null
    >`${agentWakeupRequests.payload} ->> 'issueId'`;
    const effectiveProjectId = sql<
      string | null
    >`coalesce(${agentWakeupRequests.payload} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await database
      .selectDistinctOn([agentWakeupRequests.id], {
        id: agentWakeupRequests.id,
      })
      .from(agentWakeupRequests)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(wakeIssueId)),
        ),
      )
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
          sql`${agentWakeupRequests.runId} is null`,
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  type TeamBudgetScopeTargets = { agentIds: string[]; projectIds: string[] };

  async function resolveTeamBudgetScopeTargets(
    companyId: string,
    teamId: string,
    database: Db = db,
  ): Promise<TeamBudgetScopeTargets> {
    const [memberAgents, ownedAgents, ownedProjects] = await Promise.all([
      database
        .select({ subjectId: teamMembers.subjectId })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.teamId, teamId),
            eq(teamMembers.subjectType, "agent"),
          ),
        ),
      database
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.ownerTeamId, teamId))),
      database
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.companyId, companyId), eq(projects.ownerTeamId, teamId))),
    ]);
    return {
      agentIds: [...new Set([...memberAgents.map((r) => r.subjectId), ...ownedAgents.map((r) => r.id)])].filter(
        isCanonicalUuid,
      ),
      projectIds: [...new Set(ownedProjects.map((r) => r.id))],
    };
  }

  async function listTeamScopedRunIds(
    companyId: string,
    teamId: string,
    createdBefore?: Date,
    database: Db = db,
    preloadedTargets?: TeamBudgetScopeTargets,
  ) {
    const { agentIds, projectIds } =
      preloadedTargets ?? (await resolveTeamBudgetScopeTargets(companyId, teamId, database));
    if (agentIds.length === 0 && projectIds.length === 0) return [];
    const runIssueId = sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const effectiveProjectId = sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot} ->> 'projectId', ${issues.projectId}::text)`;
    const scopePredicates = [
      ...(agentIds.length > 0 ? [inUuidArray(heartbeatRuns.agentId, agentIds)] : []),
      ...(projectIds.length > 0 ? [inTextArray(effectiveProjectId, projectIds)] : []),
    ];
    const rows = await database
      .selectDistinctOn([heartbeatRuns.id], { id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(runIssueId)),
        ),
      )
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
          createdBefore ? lt(heartbeatRuns.createdAt, createdBefore) : undefined,
          or(...scopePredicates),
        ),
      );
    return rows.map((row) => row.id);
  }

  async function listTeamScopedWakeupIds(
    companyId: string,
    teamId: string,
    database: Db = db,
    preloadedTargets?: TeamBudgetScopeTargets,
  ) {
    const { agentIds, projectIds } =
      preloadedTargets ?? (await resolveTeamBudgetScopeTargets(companyId, teamId, database));
    if (agentIds.length === 0 && projectIds.length === 0) return [];
    const wakeIssueId = sql<string | null>`${agentWakeupRequests.payload} ->> 'issueId'`;
    const effectiveProjectId = sql<string | null>`coalesce(${agentWakeupRequests.payload} ->> 'projectId', ${issues.projectId}::text)`;
    const scopePredicates = [
      ...(agentIds.length > 0 ? [inUuidArray(agentWakeupRequests.agentId, agentIds)] : []),
      ...(projectIds.length > 0 ? [inTextArray(effectiveProjectId, projectIds)] : []),
    ];
    const rows = await database
      .selectDistinctOn([agentWakeupRequests.id], { id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(wakeIssueId)),
        ),
      )
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
          sql`${agentWakeupRequests.runId} is null`,
          or(...scopePredicates),
        ),
      );
    return rows.map((row) => row.id);
  }

  async function cancelPendingWakeupsForBudgetScope(
    scope: BudgetEnforcementScope,
    tx: Db,
    teamTargets?: TeamBudgetScopeTargets,
  ) {
    const now = new Date();
    let wakeupIds: string[] = [];

    if (scope.scopeType === "company") {
      wakeupIds = await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, scope.companyId),
            sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    } else if (scope.scopeType === "agent") {
      wakeupIds = await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, scope.companyId),
            eq(agentWakeupRequests.agentId, scope.scopeId),
            sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    } else if (scope.scopeType === "team") {
      wakeupIds = await listTeamScopedWakeupIds(
        scope.companyId,
        scope.scopeId,
        tx,
        teamTargets,
      );
    } else {
      wakeupIds = await listProjectScopedWakeupIds(
        scope.companyId,
        scope.scopeId,
        tx,
      );
    }

    if (wakeupIds.length === 0) return 0;

    await notifyChatInboundWakeNotices(tx, { companyId: scope.companyId });
    await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: "Cancelled due to budget pause",
        updatedAt: now,
      })
      .where(and(
        inArray(agentWakeupRequests.id, wakeupIds),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
        isNull(agentWakeupRequests.runId),
        scope.createdBefore ? lt(agentWakeupRequests.createdAt, scope.createdBefore) : undefined,
      ));

    return wakeupIds.length;
  }

  function cancellationTerminationGraceMs(
    configuredGraceSec: number,
    requestedGraceMs: number | undefined,
  ) {
    const configuredGraceMs = Math.max(1, configuredGraceSec) * 1000;
    if (requestedGraceMs === undefined || !Number.isFinite(requestedGraceMs)) {
      return configuredGraceMs;
    }
    return Math.max(100, Math.min(30_000, Math.trunc(requestedGraceMs)));
  }

  async function cancelRunInternal(
    runId: string,
    reason = "Cancelled by control plane",
    options: CancelRunOptions = {},
  ) {
    return cancelRun(runId, reason, options);
  }

  async function acknowledgeBudgetCancellation(run: typeof heartbeatRuns.$inferSelect, terminationProof?: string) {
    if (!parseObject(parseObject(run.resultJson?.startupCancellation).budgetEnforcement).scopeType) return;
    const acknowledged = await db.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson},
      '{startupCancellation,budgetEnforcement}', ${heartbeatRuns.resultJson}->'startupCancellation'->'budgetEnforcement'
        || ${JSON.stringify({ deliveredAt: new Date().toISOString(), ...(terminationProof ? { terminationProof } : {}) })}::jsonb)` })
      .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
        pendingBudgetRunCancellationPredicate(),
        terminationProof ? and(eq(heartbeatRuns.status, run.status), eq(heartbeatRuns.nextEventSeq, run.nextEventSeq),
          sql`${heartbeatRuns.processPid} is not distinct from ${run.processPid}`,
          sql`${heartbeatRuns.processGroupId} is not distinct from ${run.processGroupId}`,
          sql`${heartbeatRuns.processStartedAt} is not distinct from ${run.processStartedAt?.toISOString() ?? null}::timestamptz`) : undefined,
      )).returning({ id: heartbeatRuns.id });
    if (terminationProof && !acknowledged.length)
      throw conflict("Execution evidence changed before acknowledging budget Stop", { runId: run.id });
  }

  function hasRecordedStopAcknowledgement(run: typeof heartbeatRuns.$inferSelect) {
    if (parseObject(run.resultJson?.executionCancellation).state === "acknowledged") return true;
    const intent = parseObject(run.resultJson?.nativeCancellation);
    return intent.schema === "paperclip.native-cancellation.v1" && intent.runId === run.id
      && intent.companyId === run.companyId && intent.issueId === run.nativeIssueId
      && intent.scope === "run" && intent.reasonCode === "cancellation_run_only"
      && intent.dispatchState === "acknowledged" && intent.dispatched === true
      && typeof intent.intentAuditId === "string" && typeof intent.acknowledgementAuditId === "string";
  }

  async function completedRunTerminationProof(run: typeof heartbeatRuns.$inferSelect): Promise<string | null> {
    // Logical completion can win the race with queued Stop delivery. It does
    // not prove a provider exited, and an in-process owner must still settle.
    if (!isHeartbeatRunTerminalStatus(run.status) || activeRunExecutions.has(run.id) ||
      runningProcesses.has(run.id) || adapterExecutionControls.has(run.id) || processRunCancellationSettlements.has(run.id)) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
    ));
    if (leases.some(lease => lease.provider !== "local"))
      return leases.every(hasRemoteTerminationReceipt) ? "provider_termination_receipt" : null;
    if (run.processPid || run.processGroupId || run.processStartedAt)
      return await recordedLocalExecutionStopped(db, run) ? "local_process_exit" : null;
    if (await readNativeLocalProcessStop(db, run.companyId, run.id)) return "local_process_stop_receipt";
    // Normal native finalization clears mutable process fields. Rebind the
    // latest server-owned launch identity before checking that exact local
    // process and group. Any newer start invalidates the older observation.
    const [identity] = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
      .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId),
        eq(heartbeatRunEvents.runId, run.id), isNull(heartbeatRunEvents.sourceEventId),
        inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "native.local_process_stopped"])))
      .orderBy(desc(heartbeatRunEvents.seq)).limit(1);
    const recorded = identity?.payload;
    if (identity?.eventType !== PROCESS_IDENTITY_RECORDED || typeof recorded?.processPid !== "number" ||
      !Number.isSafeInteger(recorded.processPid) || recorded.processPid <= 1 ||
      (recorded.processGroupId !== null && (typeof recorded.processGroupId !== "number" ||
        !Number.isSafeInteger(recorded.processGroupId) || recorded.processGroupId <= 1)) ||
      typeof recorded.processStartedAt !== "string") return null;
    const processStartedAt = new Date(recorded.processStartedAt);
    if (Number.isNaN(processStartedAt.getTime())) return null;
    return await recordedLocalExecutionStopped(db, { ...run, processPid: recorded.processPid,
      processGroupId: recorded.processGroupId, processStartedAt }) ? "local_process_exit" : null;
  }

  function deliveredBudgetCancellationResult(run: typeof heartbeatRuns.$inferSelect, deliveredAt: Date) {
    const startup = parseObject(run.resultJson?.startupCancellation);
    const intent = parseObject(startup.budgetEnforcement);
    return intent.scopeType ? { startupCancellation: { ...startup,
      budgetEnforcement: { ...intent, deliveredAt: deliveredAt.toISOString() } } } : {};
  }

  async function settleStartupCleanup(run: { id: string; companyId: string }): Promise<boolean> {
    const scope = { companyId: run.companyId, runId: run.id };
    const requeue = await prepareNativeStartupRequeue(db, scope);
    if (requeue) {
      const refusal = await dependencies.scheduleBoundedRetry(run.id, { retryReason: INTERRUPTED_PREPARATION_RETRY_REASON,
        preserveWakeContext: true, forceFreshSession: requeue.forceFreshSession })
        .then(retry => retry.outcome === "scheduled" ? null : { outcome: retry.outcome }, (err: unknown) => {
          if (err instanceof HttpError && err.status < 500) return { err };
          throw err;
        });
      if (refusal) logger.warn({ runId: run.id, ...refusal }, "a startup that timed out could not be queued again");
    }
    return acknowledgeNativeStartupCleanup(db, scope);
  }

  async function releaseStartupCleanup(run: typeof heartbeatRuns.$inferSelect, reason: string): Promise<void> {
    await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: run.finishedAt ?? new Date(), error: reason });
    await releaseIssueExecutionAndPromote(run);
    await finalizeAgentStatus(run.agentId, "cancelled", undefined, { wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run) });
    await startNextQueuedRunForAgent(run.agentId);
  }

  async function cancelRun(
    runId: string,
    reason: string,
    options: CancelRunOptions,
    committedBudgetCancellation = false,
  ) {
    let run = await getRun(runId);
    if (!run) throw notFound("Heartbeat run not found");
    if (options.expectedStatus && run.status !== options.expectedStatus) return null;


    const attribution = {
      cancelledByActorType: options.resultJson?.cancelledByActorType,
      cancelledByUserId: options.resultJson?.cancelledByUserId,
    };
    const stopIssueId = run.nativeIssueId ?? run.issueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null);
    const revokesTaskRunWrites = options.resultJson?.cancelledByActorType === "user" || options.errorCode === "issue_reassigned";
    if (options.beforeNativeCancellationFence && (run.runtimeMode !== "native" || options.expectedStatus !== "running" ||
      revokesTaskRunWrites || options.cancellationRequestId || options.budgetEnforcement || committedBudgetCancellation || options.nativeStopRecovery)) {
      throw conflict("A conditional native cancellation requires an active run and an independent cancellation request.");
    }
    let cancellationClaimed = false;
    let stopRetryClaimed = false;
    if (stopIssueId && revokesTaskRunWrites) {
      let taskRowLocked = false;
      const applyTaskWriteRevocation = () => db.transaction(async tx => {
        taskRowLocked = false;
        // As in legacy terminalization, wait at most 1s for the task row so a
        // board Stop never queues behind a slow task writer. Later locks keep
        // the transaction's previous timeout.
        const [settings] = await tx.execute(sql`select current_setting('lock_timeout') as lock_timeout`);
        await tx.execute(sql`select set_config('lock_timeout', '1000', true)`);
        await tx.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.companyId, run!.companyId), eq(issues.id, stopIssueId))).for("update");
        taskRowLocked = true;
        await tx.execute(sql`select set_config('lock_timeout', ${String(settings.lock_timeout)}, true)`);
        const [current] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, run!.companyId))).for("update");
        if (!current || (options.expectedStatus && current.status !== options.expectedStatus)) return false;
        const ownerId = attribution.cancelledByActorType === "user" && await externalChatRetryOwnerId(tx, current);
        if (ownerId) {
          throw conflict("This attempt ended before Stop arrived. If a retry is pending, use Stop on that attempt.", {
            code: "chat_retry_stop_target_changed", runId,
            ...(ownerId !== runId ? { retryRunId: ownerId } : {}),
          });
        }
        run = current;
        if (options.cancellationRequestId) {
          run = await claimCancellationRequest(tx as unknown as Db, runId, run!.companyId, options.cancellationRequestId,
            options.cancellationRequestedByUserId ?? null);
          cancellationClaimed = true;
        }
        // Revoke the source's write authority under task -> run lock order
        // before waiting for process/native Stop.
        const currentRun = run!;
        const cancellableStatuses: string[] = options.expectedStatus ? [options.expectedStatus] : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES];
        if (!options.expectedStatus && currentRun.runtimeMode === "native" && currentRun.status === "failed" && currentRun.nativeIssueId) {
          // Failed native runs may still own a retry. As in correlated Stop,
          // lock the coordinator NOWAIT so a coordinator-only writer wins
          // safely instead of deadlocking with its run-row claim.
          const [coordinator] = await tx.select().from(nativeRunFinalizations).where(and(
            eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.companyId, currentRun.companyId),
            eq(nativeRunFinalizations.issueId, currentRun.nativeIssueId))).for("update", { noWait: true }).limit(1);
          stopRetryClaimed = nativeRetryCancellationEligible({ runId, companyId: currentRun.companyId,
            issueId: currentRun.nativeIssueId, resultJson: currentRun.resultJson, requestId: options.cancellationRequestId }, coordinator);
          if (stopRetryClaimed) cancellableStatuses.push("failed");
        }
        const requestedAt = new Date().toISOString();
        const guardedCancellation = options.expectedStatus ? {
          cancellation: (currentRun.resultJson?.startupCancellation ? readRunCancellation(currentRun.resultJson) : null)
            ?? requestedRunCancellation(options.resultJson ?? {}, reason),
          // Promotion must remain fenced after this transaction releases the
          // run lock, before the ordinary Stop path performs its settlement.
          startupCancellation: { requestedAt, beforeNativeSelection: currentRun.runtimeMode === "legacy" && !currentRun.runtimeModeResolvedAt
            && currentRun.executionStage === "preparing" && parseObject(currentRun.runnerProfileJson?.adapterDispatch).adapterType === "paperclip_runner" },
        } : {};
        await notifyScheduledRetryCancellation(tx, { companyId: run!.companyId, runId });
        const [fenced] = await tx.update(heartbeatRuns).set({
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
            ...attribution, executionCancellation: { state: "requested", requestedAt }, ...guardedCancellation,
          })}::jsonb`,
        }).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, run!.companyId),
          inArray(heartbeatRuns.status, cancellableStatuses))).returning();
        if (options.expectedStatus && !fenced) return false;
        if (fenced) run = fenced;
        return true;
      });
      let revocationApplied = false;
      for (let attempt = 0; ; attempt++) {
        const previousRun = run;
        try {
          revocationApplied = await applyTaskWriteRevocation();
          break;
        } catch (error) {
          const code = postgresErrorCode(error);
          const taskRowBusy = code === "55P03" && !taskRowLocked;
          if ((code !== "40P01" && !taskRowBusy) || attempt >= 2) {
            // The task row stayed locked through every attempt. Nothing was
            // committed, so the same Stop can be sent again.
            if (taskRowBusy) {
              throw conflict("The task is busy, so Stop could not finish. Try Stop again.", {
                code: "run_stop_busy", runId,
              });
            }
            rethrowNativeCancellationLockConflict(error);
          }
          // PostgreSQL aborted the entire transaction. Discard its local
          // receipts before re-reading current authority under fresh locks.
          // Provider Stop and publication happen only after this boundary.
          run = previousRun;
          cancellationClaimed = false;
          stopRetryClaimed = false;
          await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
      if (!revocationApplied) return null;
    }
    if (options.cancellationRequestId && !cancellationClaimed) {
      run = await claimCancellationRequest(db, runId, run.companyId, options.cancellationRequestId, options.cancellationRequestedByUserId ?? null);
    }
    // The caller claim checked retry eligibility under both durable row locks.
    // This is only a cancellation candidate: dispatch rechecks the coordinator
    // under lock, and the final CAS requires its own unchanged acknowledged
    // retry fence. Re-reading only retryable_failure here would strand replay.
    const pendingNativeRetry =
      run.runtimeMode === "native" && run.status === "failed" && Boolean(run.nativeIssueId) && (
        stopRetryClaimed || Boolean(options.cancellationRequestId) || await db
          .select(nativeManualAdmissionOwnerColumns)
          .from(nativeRunFinalizations)
          .where(
            and(
              eq(nativeRunFinalizations.runId, run.id),
              eq(nativeRunFinalizations.companyId, run.companyId),
              eq(nativeRunFinalizations.issueId, run.nativeIssueId!),
            ),
          )
          .then(([coordinator]) => nativeRetryCancellationEligible({ runId: run!.id, companyId: run!.companyId,
            issueId: run!.nativeIssueId!, resultJson: run!.resultJson }, coordinator))
      );
    if (
      !pendingNativeRetry &&
      !CANCELLABLE_HEARTBEAT_RUN_STATUSES.includes(
        run.status as (typeof CANCELLABLE_HEARTBEAT_RUN_STATUSES)[number],
      )
    ) {
      if (committedBudgetCancellation) {
        const terminationProof = hasRecordedStopAcknowledgement(run) ? undefined : await completedRunTerminationProof(run);
        if (terminationProof === null) {
          throw conflict("Budget Stop is committed, but provider termination has not been acknowledged", { runId: run.id });
        }
        await acknowledgeBudgetCancellation(run, terminationProof);
      }
      if (run.status === "cancelled") {
        abortRunPreparation(run.id, reason);
      }
      if (run.status === "cancelled" && readNativeStartupCleanup(run)?.state === "complete" && await settleStartupCleanup(run)) {
        await releaseStartupCleanup(run, reason);
      }
      return run;
    }
    let errorCode = options.errorCode ?? "cancelled";
    let cancellation = (options.nativeStopRecovery ? interruptedDuetStop(run) : null) ?? ((options.expectedStatus || committedBudgetCancellation) && run.resultJson?.startupCancellation
      ? readRunCancellation(run.resultJson) : null) ?? requestedRunCancellation(options.resultJson ?? {}, reason);

    const pendingProcessCancellation = processRunCancellationSettlements.get(
      run.id,
    );
    if (pendingProcessCancellation) {
      await pendingProcessCancellation.settled;
      if (pendingProcessCancellation.failed)
        throw pendingProcessCancellation.error;
      return getRun(run.id);
    }
    const running = runningProcesses.get(run.id);
    const stopOwnership =
      run.runtimeMode !== "native"
        ? captureAdapterStopOwnership(run.id)
        : undefined;
    const control = stopOwnership?.control;
    const localBootId = dependencies.options.localBootId ?? dependencies.options.peerIpc?.localBootId ?? currentControllerBootId();
    const peerIpcEnabled = dependencies.options.peerIpc ? dependencies.options.peerIpc.isConfigured() : peerIpcConfigured();
    let remoteOwnerBootId: string | null = null;
    if (run.status === "running" && !running && !control && peerIpcEnabled) {
      try {
        const ownerBootId = await resolveRunControllerBootId(db, run);
        if (ownerBootId && ownerBootId !== localBootId) {
          remoteOwnerBootId = ownerBootId;
        }
      } catch (err) {
        logger.warn({ err, runId: run.id }, "failed to resolve remote controller boot id for run cancellation");
      }
    }
    // Capture the existing adapter owner before waiting on the run lock. Then
    // atomically fence preparation and refresh the selected runtime, so Stop
    // cannot miss a native handoff that won after its first read.
    // Established legacy processes must still be stopped if the database is
    // unavailable. Only native, remote-peer-owned (when cancellation state is
    // not yet persisted), or not-yet-dispatched preparation needs this
    // additional durable fence before its cancellation path.
    const needsRemoteCancellationFence = Boolean(remoteOwnerBootId) && !hasPersistedCancellationState(run);
    if (!committedBudgetCancellation && (options.expectedStatus || options.budgetEnforcement || needsRemoteCancellationFence || (!options.cancellationRequestId && (run.runtimeMode === "native" || (!run.runtimeModeResolvedAt && !running && !control))))) {
      const fence = async (tx: Db) => {
        await notifyScheduledRetryCancellation(tx, { companyId: run!.companyId, runId });
        const [fenced] = await tx.update(heartbeatRuns).set({
          // Record handoff intent before native cancellation can finalize and release
          // the run. Only its audited stop acknowledgement suppresses recovery.
          resultJson: runCancellationFenceSql({ cancellation, errorCode, attribution, preserveCancellation: Boolean(options.nativeStopRecovery),
            reassignmentStopRequested: options.errorCode === "issue_reassigned" && options.resultJson?.reassignmentStopConfirmed === true }),
        }).where(and(eq(heartbeatRuns.id, runId), inArray(heartbeatRuns.status,
          options.expectedStatus ? [options.expectedStatus] : pendingNativeRetry ? [...CANCELLABLE_HEARTBEAT_RUN_STATUSES, "failed"] : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES],
        ))).returning();
        if (!fenced && options.beforeNativeCancellationFence) throw conflict("Run changed before cancellation.");
        return fenced ?? null;
      };
      let fenced: typeof run | null;
      try {
        fenced = options.budgetEnforcement
          ? await withCurrentBudgetEnforcement(db, options.budgetEnforcement, fence)
          : await db.transaction(async tx => {
            await options.beforeNativeCancellationFence?.(tx);
            return fence(tx as unknown as Db);
          });
      } catch (error) {
        stopOwnership?.release();
        throw error;
      }
      if (!fenced) {
        stopOwnership?.release();
        return options.expectedStatus ? null : getRun(runId);
      }
      run = fenced;
      if (!remoteOwnerBootId && run.status === "running" && !running && !control && peerIpcEnabled) {
        try {
          const ownerBootId = await resolveRunControllerBootId(db, run);
          if (ownerBootId && ownerBootId !== localBootId) {
            remoteOwnerBootId = ownerBootId;
          }
        } catch (err) {
          logger.warn({ err, runId: run.id }, "failed to resolve remote controller boot id after cancellation fence");
        }
      }
      if (options.nativeStopRecovery) {
        cancellation = readRunCancellation(run.resultJson) ?? cancellation;
        reason = cancellation.reason;
        errorCode = readNonEmptyString(parseObject(run.resultJson?.startupCancellation).errorCode) ?? errorCode;
      }
    }
    try {
      // Durable cancellation state is now persisted in Postgres (authoritative
      // truth). When another process owns this live run, fire a best-effort
      // peer IPC nudge so the owning worker interrupts its in-memory child
      // handle / adapter / native session immediately.
      if (remoteOwnerBootId) {
        const peerControlAction: "cancel" | "interrupt" =
          errorCode === "operator_interrupted" || Boolean(options.resultJson?.interruptionSource)
            ? "interrupt"
            : "cancel";
        await notifyPeerRunControl(
          db,
          remoteOwnerBootId,
          {
            action: peerControlAction,
            runId: run.id,
            companyId: run.companyId,
            reason,
            errorCode,
            ...(options.cancellationRequestId ? { cancellationRequestId: options.cancellationRequestId } : {}),
            ...(options.terminationGraceMs !== undefined ? { terminationGraceMs: options.terminationGraceMs } : {}),
          },
          { peerIpc: dependencies.options.peerIpc, localBootId },
        ).catch((err) => {
          logger.warn({ err, runId: run.id, targetBootId: remoteOwnerBootId }, "best-effort peer run-control nudge failed");
        });
      }
      let releaseProcessCancellation: (() => void) | undefined;
      const processCancellationSettlement =
        run.runtimeMode !== "native" &&
        !control &&
        running
          ? {
              settled: new Promise<void>((resolve) => {
                releaseProcessCancellation = resolve;
              }),
              failed: false,
              error: undefined as unknown,
            }
          : undefined;
      if (processCancellationSettlement) {
        // No await between joining an existing owner above and registering ours.
        processRunCancellationSettlements.set(
          run.id,
          processCancellationSettlement,
        );
      }
      const stopRequestedAt = Date.now();
      const cancellationOutcome = await (async () => {
        try {
          const agent = await getAgent(run.agentId);
          const resultJson = { ...(agent
            ? {
                ...mergeRunStopMetadataForAgent(agent, "cancelled", {
                  resultJson: parseObject(run.resultJson),
                  errorCode,
                  errorMessage: reason,
                }),
                ...(options.resultJson ?? {}),
              }
            : options.resultJson), cancellation };
          if (control) {
            await db
              .update(heartbeatRuns)
              .set({
                error: reason,
                errorCode,
                // Stop may have read the row before adapter settlement saved
                // a required-copyback receipt. Merge into current database JSON
                // and leave those server-owned fields to the restore recorder.
                resultJson: preserveWorkspaceRestoreRecoveryMetadataSql({
                  ...resultJson,
                  ...(!running ? { executionCancellation: {
                    state: "requested", requestedAt: new Date().toISOString(),
                  } } : {}),
                }, true),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(heartbeatRuns.id, run.id),
                  eq(heartbeatRuns.status, "running"),
                ),
              );
            control.controller.abort(new Error(reason));
          }
          let terminationSettled = false;
          try {
            const startupCleanupRun = run.runtimeMode === "native" ? await getRun(run.id) : null;
            if (startupCleanupRun && readNativeStartupCleanup(startupCleanupRun) && !control && !running && !activeRunExecutions.has(run.id)) {
              if (!dependencies.verifyStartupCleanup) throw conflict("Native startup cleanup worker unavailable");
              await dependencies.verifyStartupCleanup(startupCleanupRun);
            } else {
              try {
                await cancelHeartbeatNativeRun({
                  db,
                  runId: run.id,
                  reason,
                  runtimeMode: run.runtimeMode,
                  ...(options.cancellationRequestId ? { cancellationRequestId: options.cancellationRequestId } : {}),
                  ...(options.nativeStopRecovery?.exitedBeforeDispatch ? { localExecutorExitedBeforeDispatch: true } : {}),
                  ...(options.nativeStopRecovery?.exitedBeforeProviderTurn ? { localExecutorExitedBeforeProviderTurn: true } : {}),
                });
              } catch (error) {
                // The durable Stop intent is recorded, but its owner (a native
                // session still opening, or a remote controller) has not yet
                // acknowledged it. The owner honors it later; answer honestly
                // instead of reporting an internal failure.
                if (error instanceof Error && error.message === "native_cancellation_pending_recovery") {
                  throw conflict("Stop is recorded; the native session is still starting and will stop when it opens.",
                    { code: "native_stop_pending", runId: run.id });
                }
                // The run finished on its remote owner before that owner
                // received this Stop. Answer as Stop on a finished run does.
                if (error instanceof Error && error.message === "native_cancellation_run_settled") {
                  const settled = await getRun(run.id);
                  if (settled && isHeartbeatRunTerminalStatus(settled.status)) return { run: settled, updated: false };
                }
                throw error;
              }
            }
            if (running) {
              await terminateHeartbeatRunProcess({
                pid: running.child.pid,
                processGroupId: running.processGroupId,
                // Codex handles Ctrl-C by cancelling its tool sessions. SIGTERM
                // can leave commands in their separate process groups alive.
                signal: !control && agent?.adapterType === "codex_local" ? "SIGINT" : undefined,
                graceMs: cancellationTerminationGraceMs(
                  running.graceSec,
                  options.terminationGraceMs,
                ),
              });
            }
            // A live in-process executor reaps the run's escaped descendants
            // when it settles. Without one (for example a cancel after a
            // server restart) nothing else will, so reap them here by run id.
            if (run.runtimeMode === "legacy" && !control && !activeRunExecutions.has(run.id)) {
              await reapRunDescendants({
                runId: run.id,
                reason: "run_cancelled",
                ...(running
                  ? { graceMs: cancellationTerminationGraceMs(running.graceSec, options.terminationGraceMs) }
                  : {}),
              });
            }
            terminationSettled = true;
          } finally {
            if (
              (!processCancellationSettlement || terminationSettled) &&
              runningProcesses.get(run.id) === running
            ) {
              runningProcesses.delete(run.id);
            }
          }

          if (control) {
            const stopDiagnostics = {
              runId: run.id,
              adapterType: agent?.adapterType,
              runtimeMode: run.runtimeMode,
              abortRequested: control.controller.signal.aborted,
            };
            try {
              await waitForAdapterStop(control.settled, undefined, stopDiagnostics, control);
            } catch (error) {
              if (!(error instanceof AdapterStopTimeoutError)) throw error;
              // The owned adapter is still settling (for example copying the
              // workspace back) and keeps its Stop proof requirements. Answer
              // this request honestly; report only a Stop that never settles.
              reportAdapterStopIfUnsettled(control.settled, reportServerError, stopDiagnostics, control, {
                stopRequestedAt,
              });
              throw conflict(error.message, { code: "adapter_stop_pending", runId: run.id });
            }
            const stopped = await getRun(run.id);
            if (stopped && isHeartbeatRunTerminalStatus(stopped.status)) {
              if (
                parseObject(stopped.resultJson?.executionCancellation).state !==
                "acknowledged"
              ) {
                throw conflict(
                  "Execution ended, but provider termination could not be verified. Inspect the stopped run before continuing.",
                );
              }
              // The owned adapter already finalized this run and its lifecycle.
              // Do not replay the process cancellation side effects below.
              await acknowledgeBudgetCancellation(stopped);
              return { run: stopped, updated: false };
            }
          }

          const finishedAt = new Date();
          let persistedCancellationRun = run.runtimeMode === "native" ? await getRun(run.id) : null;
          if (persistedCancellationRun && readNativeStartupCleanup(persistedCancellationRun)) {
            if (!dependencies.verifyStartupCleanup) throw conflict("Native startup cleanup worker unavailable");
            await dependencies.verifyStartupCleanup(persistedCancellationRun);
            persistedCancellationRun = await getRun(run.id);
          }
          const persistedCancellationResult = parseObject(persistedCancellationRun?.resultJson);
          return await setRunStatusFromLive(
            run.id,
            "cancelled",
            pendingNativeRetry
              ? [...CANCELLABLE_HEARTBEAT_RUN_STATUSES, "failed"]
              : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES],
            {
              finishedAt,
              error: reason,
              errorCode,
              ...(resultJson ||
              Object.keys(persistedCancellationResult).length > 0
                ? {
                    resultJson: {
                      ...persistedCancellationResult,
                      ...(resultJson ?? {}),
                      // A scheduler placeholder has no process to acknowledge.
                      // Preserve its normal release policy instead of treating
                      // it as an operator stop of provider work.
                      ...(processCancellationSettlement && agent && running && (
                        (Number.isInteger(running.child.pid) && (running.child.pid ?? 0) > 0) ||
                        (Number.isInteger(running.processGroupId) && (running.processGroupId ?? 0) > 0)
                      )
                        ? mergeRunStopMetadataForAgent(agent, "cancelled", {
                            resultJson: {
                              ...resultJson,
                              executionCancellation: { state: "acknowledged", acknowledgedAt: finishedAt.toISOString() },
                            },
                            errorCode, errorMessage: reason,
                          })
                        : {}),
                      // Commit this receipt with the terminal transition. A
                      // crash after provider Stop cannot strand an undispatched
                      // queued run whose normal path needs no process receipt.
                      ...deliveredBudgetCancellationResult(run, finishedAt),
                      // The native cancellation helper may have advanced a durable
                      // pending intent to its acknowledged state after `run` was
                      // first read. Never let that stale snapshot overwrite the
                      // authoritative post-dispatch acknowledgement.
                      ...(Object.hasOwn(
                        persistedCancellationResult,
                        "nativeCancellation",
                      )
                        ? {
                            nativeCancellation:
                              persistedCancellationResult.nativeCancellation,
                          }
                        : {}),
                      ...(Object.hasOwn(persistedCancellationResult, "nativeStartupCleanup")
                        ? { nativeStartupCleanup: persistedCancellationResult.nativeStartupCleanup } : {}),
                    },
                  }
                : {}),
            },
            undefined,
            and(pendingNativeRetry ? nativeRetryCancellationCommitCondition(persistedCancellationResult)
              : persistedCancellationRun && readNativeStartupCleanup(persistedCancellationRun) ? and(nativeRunnerOwnershipNotHeldCondition(),
                sql`not exists (select 1 from ${nativeRunFinalizations} where ${nativeRunFinalizations.runId} = ${run.id} and ${nativeRunFinalizations.resultId} is not null)`)
                : undefined,
              run.runtimeMode === "native" ? sql`coalesce(${heartbeatRuns.resultJson}->'nativeStartupCleanup'->>'state', '') <> 'pending'` : undefined),
          );
        } catch (error) {
          if (processCancellationSettlement) {
            processCancellationSettlement.failed = true;
            processCancellationSettlement.error = error;
            if (activeRunExecutions.has(run.id)) {
              failedProcessRunCancellations.set(
                run.id,
                processCancellationSettlement,
              );
            }
          }
          // Another writer held the task row through every bounded attempt.
          // The terminal write rolled back, so the same Stop can be sent again.
          if (isTransientLockContention(error)) {
            throw conflict("The task is busy, so Stop could not finish. Try Stop again.", {
              code: "run_stop_busy", runId: run.id,
            });
          }
          throw error;
        } finally {
          if (processCancellationSettlement) {
            if (
              processRunCancellationSettlements.get(run.id) ===
              processCancellationSettlement
            ) {
              processRunCancellationSettlements.delete(run.id);
            }
            // Always settle waiters, including termination and DB errors. A
            // failed Stop remains an error to its caller, never a cancellation
            // receipt; the signal-bearing executor may then record failure.
            releaseProcessCancellation?.();
          }
        }
      })();
      const cancelled = cancellationOutcome.run;
      if (cancelled?.status === "cancelled") {
        abortRunPreparation(run.id, reason);
      }

      if (cancellationOutcome.updated && cancelled) {
        if (readNativeStartupCleanup(cancelled)) await settleStartupCleanup(cancelled);
        await setWakeupStatus(run.wakeupRequestId, "cancelled", {
          finishedAt: cancelled.finishedAt ?? new Date(),
          error: reason,
        });
        await appendRunEvent(cancelled, {
          eventType: "lifecycle",
          stream: "system",
          level: readRunCancellation(cancelled.resultJson)?.expected ? "info" : "warn",
          message: options.eventMessage ?? "run cancelled",
          payload: { ...options.eventPayload, cancellation: readRunCancellation(cancelled.resultJson) },
        }).catch((eventErr) => {
          logger.warn(
            { err: eventErr, runId: run.id },
            "failed to append run event for cancellation",
          );
        });
        const hasLiveLocalExecution = Boolean(
          control
          || running
          || activeRunExecutions.has(cancelled.id)
          || adapterExecutionControls.has(cancelled.id)
          || runningProcesses.has(cancelled.id),
        );
        // Only this controller boot can prove from its local execution sets
        // that no startup teardown is still unwinding. A run owned by another
        // boot (even with an expired lease) stays with ownership-based recovery.
        const ownedByThisBoot = cancelled.controllerBootId === legacyControllerBootId;
        if (
          ownedByThisBoot
          && !hasLiveLocalExecution
          && !cancelled.processPid
          && !cancelled.processGroupId
          && !readNativeStartupCleanup(cancelled)
        ) {
          await releaseEnvironmentLeasesForRun({
            runId: cancelled.id,
            companyId: cancelled.companyId,
            agentId: cancelled.agentId,
            status: cancelled.status,
            failureReason: cancelled.error ?? reason,
          });
        }
        await releaseIssueExecutionAndPromote(cancelled, {
          suppressImmediateRecovery: options.suppressImmediateRecovery,
        });
        await finalizeAgentStatus(run.agentId, "cancelled", undefined, {
          wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
        });
        await startNextQueuedRunForAgent(run.agentId);
      }
      return cancelled;
    } finally {
      stopOwnership?.release();
    }
  }

  async function cancelActiveForAgentInternal(
    agentId: string,
    reason = "Cancelled due to agent pause",
    errorCode = "cancelled",
  ) {
    const runs = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, agentId),
          or(inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
            pendingFailedNativeRetryCancellationCondition()),
        ),
      );

    for (const run of runs) await cancelRunInternal(run.id, reason, { errorCode });

    return runs.length;
  }

  async function cancelPendingWakeupsForAgentsInternal(
    agentIds: string[],
    reason: string,
    options: StopInvocationOptions = {},
  ) {
    const uniqueAgentIds = [...new Set(agentIds)].filter(
      (agentId) => agentId.length > 0,
    );
    if (uniqueAgentIds.length === 0) return 0;

    return db.transaction(async tx => {
      const wakeups = await tx
        .select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
        .from(agentWakeupRequests)
        .where(and(
          inArray(agentWakeupRequests.agentId, uniqueAgentIds),
          inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
          isNull(agentWakeupRequests.runId),
          // A pause is temporary: a message it deferred waits for the pause to
          // lift (work-intent outbox), so the pause's own stop keeps it.
          options.preservePauseDeferred ? sql`not (${agentWakeupRequests.status} = 'deferred_issue_execution'
            and coalesce(${agentWakeupRequests.payload}->'executionWait'->>'trigger', '') = 'pause_lifted')` : undefined,
        ));
      if (!wakeups.length) return 0;
      for (const companyId of new Set(wakeups.map(row => row.companyId))) {
        await notifyChatInboundWakeNotices(tx, { companyId });
      }
      const now = new Date();
      const cancelled = await tx.update(agentWakeupRequests).set({
        status: "cancelled", finishedAt: now, error: reason, updatedAt: now,
      }).where(and(
        inArray(agentWakeupRequests.id, wakeups.map(row => row.id)),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
        isNull(agentWakeupRequests.runId),
      )).returning({ id: agentWakeupRequests.id });
      return cancelled.length;
    });
  }

  async function cancelInvocationsForAgentsInternal(
    agentIds: string[],
    reason: string,
    options: StopInvocationOptions = {},
  ) {
    const uniqueAgentIds = [...new Set(agentIds)].filter(
      (agentId) => agentId.length > 0,
    );
    let runsCancelled = 0;
    for (const agentId of uniqueAgentIds) {
      runsCancelled += await cancelActiveForAgentInternal(agentId, reason);
    }
    const wakeupsCancelled = await cancelPendingWakeupsForAgentsInternal(
      uniqueAgentIds,
      reason,
      options,
    );
    return {
      agentIds: uniqueAgentIds,
      runsCancelled,
      wakeupsCancelled,
    };
  }

  async function stopBrowserSessionsForBudgetScope(
    tx: Db,
    scope: BudgetEnforcementScope,
    preloadedTeamTargets?: TeamBudgetScopeTargets,
  ) {
    // Browser work can outlive its terminal parent run. Its admitted project
    // snapshot remains authoritative even if the task moves to another project.
    const activeHold = sql`(select ${browserUseRuns.result}->'paperclipBudgetHold'
      from ${browserUseRuns} where ${browserUseRuns.companyId} = ${browserUseSessions.companyId}
        and ${browserUseRuns.sessionId} = ${browserUseSessions.id}
        and ${browserUseRuns.result}->'paperclipBudgetHold'->>'state' = 'held'
        and ${browserUseRuns.result}->'paperclipBudgetHold'->>'invocationId' = ${browserUseRuns.invocationId}::text
      order by ${browserUseRuns.createdAt} desc, ${browserUseRuns.id} desc limit 1)`;
    const project = sql`case when ${activeHold} ? 'projectId' then ${activeHold}->>'projectId'
      else (select ${issues.projectId}::text from ${issues}
        where ${issues.id} = ${browserUseSessions.issueId} and ${issues.companyId} = ${scope.companyId}) end`;
    let teamScopeFilter: ReturnType<typeof or> | undefined;
    if (scope.scopeType === "team") {
      const { agentIds, projectIds } =
        preloadedTeamTargets ?? (await resolveTeamBudgetScopeTargets(scope.companyId, scope.scopeId, tx));
      if (agentIds.length === 0 && projectIds.length === 0) return;
      const predicates = [
        ...(agentIds.length > 0 ? [inUuidArray(browserUseSessions.agentId, agentIds)] : []),
        ...(projectIds.length > 0 ? [inTextArray(project, projectIds)] : []),
      ];
      teamScopeFilter = or(...predicates);
    }
    const sessions = await tx.select({ id: browserUseSessions.id }).from(browserUseSessions).where(and(
      eq(browserUseSessions.companyId, scope.companyId),
      inArray(browserUseSessions.status, ["starting", "running", "idle", "stopping"]),
      scope.scopeType === "agent" ? eq(browserUseSessions.agentId, scope.scopeId) : undefined,
      scope.scopeType === "project" ? sql`${project} = ${scope.scopeId}` : undefined,
      teamScopeFilter,
      scope.createdBefore ? lt(browserUseSessions.createdAt, scope.createdBefore) : undefined,
    )).for("update");
    if (!sessions.length) return;
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.browser, scope.companyId);
    await tx.update(browserUseSessions).set({ status: "stopping", stopRequested: "end",
      nextPollAt: new Date(), updatedAt: new Date(),
    }).where(and(eq(browserUseSessions.companyId, scope.companyId),
      inArray(browserUseSessions.id, sessions.map(session => session.id))));
  }

  async function cancelBudgetScopeWork(scope: BudgetEnforcementScope) {
    const reason = "Cancelled due to budget pause";
    const newlyFenced = await withCurrentBudgetEnforcement(db, scope, async (tx) => {
      // Queue admission and every selected run lose authority in this commit,
      // before any provider can delay cancellation delivery.
      const teamTargets =
        scope.scopeType === "team"
          ? await resolveTeamBudgetScopeTargets(scope.companyId, scope.scopeId, tx)
          : undefined;
      await cancelPendingWakeupsForBudgetScope(scope, tx, teamTargets);
      await stopBrowserSessionsForBudgetScope(tx, scope, teamTargets);
      const candidates = scope.scopeType === "project"
        ? await listProjectScopedRunIds(scope.companyId, scope.scopeId, scope.createdBefore, tx)
        : scope.scopeType === "team"
          ? await listTeamScopedRunIds(scope.companyId, scope.scopeId, scope.createdBefore, tx, teamTargets)
          : await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, scope.companyId),
            scope.scopeType === "agent" ? eq(heartbeatRuns.agentId, scope.scopeId) : undefined,
            scope.createdBefore ? lt(heartbeatRuns.createdAt, scope.createdBefore) : undefined,
            inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
          )).then((rows) => rows.map((row) => row.id));
      if (!candidates.length) return [];
      await notifyScheduledRetryCancellation(tx, { companyId: scope.companyId });
      return tx.update(heartbeatRuns).set({ resultJson: runCancellationFenceSql({
        cancellation: requestedRunCancellation({}, reason), errorCode: "cancelled", preserveCancellation: true, budgetEnforcement: scope,
      }) }).where(and(eq(heartbeatRuns.companyId, scope.companyId), inArray(heartbeatRuns.id, candidates),
        inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
        scope.createdBefore ? lt(heartbeatRuns.createdAt, scope.createdBefore) : undefined,
      )).returning({ id: heartbeatRuns.id }).then((rows) => rows.map((row) => row.id));
    });
    // A later policy change revokes permission to fence new work, not the Stop
    // already committed for older work. Recovery must deliver those intents.
    const pending = await pendingBudgetRunIdsForScopeQuery(db, scope);
    const runIds = [...new Set([...(newlyFenced ?? []), ...pending.map(run => run.id)])];
    if (!runIds.length) return;
    const failures: unknown[] = [];
    let nextRun = 0;
    await Promise.all(Array.from({ length: Math.min(4, runIds.length) }, async () => {
      while (nextRun < runIds.length) {
        const runId = runIds[nextRun++]!;
        try {
          // The committed intent owns these old runs even if a later budget
          // edit admits new work. Do not revoke or repeat that earlier fence.
          await withBudgetStopDelivery(db, async () => {
            const [attempted] = await db.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson},
              '{startupCancellation,budgetEnforcement,lastAttemptAt}', ${JSON.stringify(new Date().toISOString())}::jsonb)` })
              .where(and(eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.id, runId),
                pendingBudgetRunCancellationPredicate())).returning({ id: heartbeatRuns.id });
            if (attempted) await cancelRun(runId, reason, {}, true);
          });
        } catch (error) {
          failures.push(error);
        }
      }
    }));
    // A resumed budget owes these runs a continuation once their Stop lands.
    await notifyBudgetStopsSettled(db, runIds).catch(error =>
      logger.warn({ err: error, companyId: scope.companyId }, "Budget resume continuation notification deferred"));
    // Drain the batch before rejecting; one failed provider must not prevent
    // the remaining runs from receiving their already-committed Stop.
    if (failures.length) throw new AggregateError(failures, "Budget cancellation delivery remains pending");
  }

  async function interruptRunInternal(
    runId: string,
    reason = "Interrupted by control plane",
    options: CancelRunOptions = {},
  ) {
    return cancelRun(runId, reason, {
      errorCode: "operator_interrupted",
      ...options,
    });
  }

  return {
    cancelBudgetScopeWork,
    releaseIssueExecutionAndPromote,
    releaseEnvironmentLeasesForRun,
    acknowledgeRemoteStop,
    resumeRemoteStopComments,
    cancelRunInternal,
    interruptRunInternal,
    resumeExecutionWaitComments,
    resumeQueuedCommentInterrupt,
    resumeSavedLegacyComments: resumeSavedComments,
    resumeTaskRetry,
    cancelActiveForAgentInternal,
    cancelInvocationsForAgentsInternal,
  };
}
