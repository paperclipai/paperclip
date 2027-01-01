import { needsLegacyGateway } from "../native-runtime/app-tool-contract.js";
import { withRemoteCommandAdapter } from "@paperclipai/adapter-utils/remote-command-environment";
import type { NativeTaskSessionPublicationContext } from "../native-runtime/native-task-session-publication.js";
import { readClaimedNativeStopRecovery } from "../native-runtime/native-cancellation-request.js";
import { readContextCompactionRequest } from "../context-compaction.js";
import { workspaceFinalizationFailureCause } from "../native-runtime/native-workspace-failure.js";
import { readNativePostResultFailureDiagnostic } from "../native-runtime/native-post-result-failure.js";
import { acceptedNativeAdapterResult } from "../native-runtime/native-accepted-result-settlement.js";
import { NativeStartupCleanupPendingError } from "../native-runtime/native-startup-cleanup.js";
import { NativeControllerRecoveryWaitingError } from "../native-runtime/native-controller-recovery.js";
import { describeFailedAttachment } from "../native-runtime/remote-warm-session-recovery.js";

import { usesNativeUsageDelivery } from "../native-runtime/native-usage-accounting.js";
import { readNativeWorkspaceSyncReference } from "../native-runtime/native-workspace-sync.js";
import { INTERACTION_DELIVERY_DENIED, preparedRunInteractionDeliveryDenied } from "../agent-interaction-delivery.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { readRemoteWorkspaceAuthority, saveRemoteWorkspace } from "../remote-workspaces.js";
import { environmentService } from "../environments.js";
import { writeExecutionControl } from "../execution-control-notifications.js";
import { inspectPluginWorkspaceForFinalization, isPluginWorkspaceFinalizationError } from "../native-runtime/native-plugin-workspace-finalization.js";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { drainRunPreparationPhases, measureRunPhase, recordPreDispatchPhase } from "../execution-preparation-timing.js";
import { parseNativeSessionGoalControl } from "./scheduling.js";
import { isHeartbeatRunTerminalStatus } from "./run-lifecycle.js";
import { boundRunIssueId } from "../run-task-binding.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import {
  PAPERCLIP_WAKE_PAYLOAD_KEY,
  configuredPaperclipApiBaseUrl,
  buildPaperclipRuntimeMcpServers,
  createAdapterRuntimeToolAccess,
  paperclipApiBaseUrl,
  createAdapterRuntimeMcpAccess,
  createManagedMcpRunConfig,
  revokeHeartbeatRunGatewayTokens,
} from "./run-preparation.js";
import {
  WorkspaceValidationFailure,
  isWorkspaceValidationFailure,
  fingerprintFinalizeWorkspaceBranchValidation,
  attachPaperclipSessionMetadataToSessionParams,
} from "./workspaces.js";
import { recordLegacyWorkspaceRestoreFailure } from "../legacy-execution-recovery.js";
import { configuredEnvironmentProjection } from "../../vendor/paperclip-runner/index.js";
import { isRemoteSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { observabilitySecretValues } from "@paperclipai/adapter-utils/agent-observability";
import { resolveConfiguredRunnerPublicUrl } from "@paperclipai/adapter-utils/runner-connectivity";
import { buildAgentIdentityEnv } from "@paperclipai/adapter-utils/server-utils";
import { externalObjectService } from "../external-objects.js";
import { isAgentDirectoryCopy } from "../agent-directory-working-copies.js";
import { restoreNativeWorkspaceBestEffort } from "../native-runtime/native-workspace-best-effort.js";
import {
  withNativeWorkspaceFinalizationOwnership,
  NativeWorkspaceFinalizationBusyError,
  NativeWorkspaceFinalizationOwnershipLostError,
  type NativeWorkspaceFinalizationOwnership,
} from "../native-runtime/native-workspace-finalization-ownership.js";
import { createRunUsageRecorder, readAcceptedRunUsageCheckpoint } from "../usage-receipts.js";
import { applyWorkspaceRestoreFailure } from "@paperclipai/adapter-utils/workspace-restore-result";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { isConversation } from "../agent-conversations.js";
import { withAdapterExecutionPhase } from "@paperclipai/adapter-utils/execution-phase";
import { remoteExecutionHasStopped } from "../remote-execution-termination.js";
import { registerAdapterExecutionControl } from "../adapter-execution-control.js";
import { resolveManagedOpenAiBilling } from "@paperclipai/adapter-utils";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  agents as agentsTable,
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issues as issuesTable,
  nativeRunFinalizations,
  workspaceOperations,
} from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "../cache-invalidation-bus.js";
import { conflict } from "../../errors.js";
import { getStartupTraceContext } from "../../instrumentation.js";
import { logger } from "../../middleware/logger.js";
import { reserveLiveNativeFinalization } from "../native-runtime/live-native-finalization.js";
import { reapRunDescendants, trackRunDescendants } from "./run-descendant-reaper.js";
import {
  buildNativeProviderEnvironment,
  executePaperclipNativeSession,
  finalizeNativeRun,
  isRunnerIngressAuthorized,
  materializeLegacyQuestionResponseWakeProjection,
  NativeCancellationPendingRecoveryError,
  NativeControllerDetachedForRestartError,
  recordNativeFinalizationFailure,
} from "../native-runtime/index.js";
import {
  buildNativeHeartbeatPreparationSpans,
  buildNativeWakeIngressSpan,
  type NativeRunHistoricalSpan,
} from "../native-runtime/native-run-trace.js";
import { PROVIDER_TRACE_MAX_BYTES } from "../provider-trace-store.js";
import type { AdapterExecutionResult } from "../../adapters/index.js";
import { createLocalAgentJwt } from "../../agent-auth-jwt.js";
import { parseObject, asNumber } from "../../adapters/utils.js";
import { NativeRunnerOwnershipUnverifiedError } from "../native-runtime/native-runner-ownership.js";
import {
  ensureGitWorktreeBranchCoherent,
  formatManagedGitWorktreeBranchInspection,
  inspectManagedGitWorktreeBranch,
} from "../workspace-runtime.js";
import {
  blockRunnerGoalRecovery,
  failRunnerGoalAction,
  isRunnerGoalActionCompleted,
  settleLiveRunnerGoalBeforeInterrupt,
} from "../runner-goals.js";
import type { Db, agents, executionWorkspaces } from "@paperclipai/db";
import type { AdapterExecutionContext, AdapterRuntimeEvent, ServerAdapterModule } from "../../adapters/index.js";
import type { HeartbeatRuntimeSelectionInput, HeartbeatRuntimeSelectionResult } from "./runtime-selection.js";
import type { createHeartbeatRunState } from "./run-state.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type { createHeartbeatRunControl } from "./run-control.js";
import type { createHeartbeatQueue } from "./queue.js";
import { secretOutputForms, type createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { createRunOutputSecretStore } from "../run-secret-redaction.js";
import { getSecretProvider } from "../../secrets/provider-registry.js";
import { createHash } from "node:crypto";
import type { createAdapterExecutionControl } from "../adapter-execution-control.js";
import type { executionWorkspaceService } from "../execution-workspaces.js";
import type { workspaceOperationService } from "../workspace-operations.js";
import type { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import type { instanceSettingsService } from "../instance-settings.js";
import type { EffectiveRunSessionConfigMetadata } from "./workspaces.js";
import type { ProviderResourceDisposition } from "../environment-runtime.js";
import type { NativeExecutionInput, NativeSessionBackend } from "../../vendor/paperclip-runner/index.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { resolvePluginWorkspaceFinalization } from "../plugin-workspaces.js";
import type { RealizedExecutionWorkspace } from "../workspace-runtime.js";
import type { reserveWarmNativeInstructionDirectory } from "../native-runtime/index.js";
import { readPluginRunnerCodexAuthFile } from "../native-runtime/plugin-runner-credentials.js";

const MANAGED_AI_HOME_ENV_KEYS = ["CODEX_HOME", "GROK_HOME", "GEMINI_HOME", "CLAUDE_CONFIG_DIR", "HERMES_HOME"] as const;

export function resolveManagedAiCredentialHome(
  managedAiRuntime: Pick<NonNullable<HeartbeatRuntimeExecutionInput["config"]["managedAiRuntime"]>, "config"> & { home?: unknown } | undefined,
  provider?: NativeExecutionInput["provider"],
): string | undefined {
  if (!managedAiRuntime) return undefined;
  const env = parseObject(managedAiRuntime.config?.env);
  const preferredKey = provider?.kind === "acpx" && provider.agent === "grok"
    ? "GROK_HOME"
    : provider?.kind === "acpx" && provider.agent === "antigravity"
      ? "GEMINI_HOME"
      : "CODEX_HOME";
  const preferred = env[preferredKey];
  if (typeof preferred === "string" && preferred.trim()) return preferred;
  if (typeof managedAiRuntime.home === "string" && managedAiRuntime.home.trim()) {
    return path.join(managedAiRuntime.home, "provider");
  }
  for (const key of MANAGED_AI_HOME_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

type Selection = HeartbeatRuntimeSelectionInput;
type Selected = Extract<HeartbeatRuntimeSelectionResult, { selected: true }>;
type NativeSessionInput = Parameters<typeof executePaperclipNativeSession>[0];
type RunState = ReturnType<typeof createHeartbeatRunState>;
type Lifecycle = ReturnType<typeof createHeartbeatLifecycle>;

const interactionPermissionHookedDbs = new WeakSet<object>();
const INTERACTION_PERMISSION_WATCHED_TABLES: ReadonlySet<unknown> = new Set([
  agentsTable,
  issuesTable,
  agentWakeupRequests,
  issueComments,
]);
let interactionPermissionMutationGeneration = 0;

// Listen only to the dedicated peer scope so ordinary run/agent/comment writes
// never touch `principal_permission_grants`, `company_memberships`, attention,
// or sidebar caches locally or on peers.
cacheInvalidationBus.subscribe(
  "agent_interaction_permissions",
  () => {
    interactionPermissionMutationGeneration += 1;
  },
  { includeLocal: false },
);

function hasAnyOwnKey(payload: unknown, keys: readonly string[]): boolean {
  if (!payload || typeof payload !== "object") return true;
  if (Array.isArray(payload)) {
    return payload.some((entry) => hasAnyOwnKey(entry, keys));
  }
  return keys.some((key) => Object.hasOwn(payload, key));
}

export function shouldIgnoreInteractionPermissionMutation(input: {
  table: unknown;
  method: "insert" | "update" | "delete";
  payload: unknown;
}): boolean {
  const { table, method, payload } = input;
  if (table === agentsTable) {
    if (method === "insert") return true;
    if (method === "update") return !hasAnyOwnKey(payload, ["permissions"]);
    return false;
  }
  if (table === issuesTable) {
    if (method === "insert") return true;
    if (method === "update") {
      return !hasAnyOwnKey(payload, ["assigneeAgentId", "conversationAgentId"]);
    }
    return false;
  }
  if (table === agentWakeupRequests) {
    if (method === "insert") {
      if (!payload || typeof payload !== "object") return false;
      const rows = Array.isArray(payload) ? payload : [payload];
      return rows.every(
        (row) => !row || typeof row !== "object" || (row as { runId?: unknown }).runId == null,
      );
    }
    if (method === "update") {
      return !hasAnyOwnKey(payload, [
        "runId",
        "payload",
        "requestedByActorType",
        "requestedByActorId",
        "source",
        "reason",
      ]);
    }
    return false;
  }
  if (table === issueComments) {
    if (method === "insert") return true;
    if (method === "update") {
      return !hasAnyOwnKey(payload, [
        "authorAgentId",
        "derivedAuthorAgentId",
        "createdByRunId",
        "authorUserId",
        "body",
        "deletedAt",
      ]);
    }
    return false;
  }
  return true;
}

function ensureInteractionPermissionInvalidationHooks(db: Db): void {
  if (!db || typeof db !== "object") return;
  installDrizzleTableSettlementHooks(db, {
    hookedDbs: interactionPermissionHookedDbs,
    watchedTables: INTERACTION_PERMISSION_WATCHED_TABLES,
    shouldIgnoreMutation: ({ table, method, payload }) =>
      shouldIgnoreInteractionPermissionMutation({ table, method, payload }),
    onSettled: ({ companyId, reason }) => {
      interactionPermissionMutationGeneration += 1;
      publishCacheInvalidation(
        {
          scope: "agent_interaction_permissions",
          ...(companyId ? { companyId } : {}),
          ...(reason ? { reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });
}

export interface PrestartedUserInteractionDeliveryCheck {
  readonly startedGeneration: number;
  readonly promise: Promise<boolean>;
  readonly settle: () => Promise<void>;
}

export function isPrestartedUserInteractionDeliveryCheckValid(
  check: PrestartedUserInteractionDeliveryCheck,
): boolean {
  return check.startedGeneration === interactionPermissionMutationGeneration;
}

export function startFastCommitUserInteractionDeliveryCheck(
  db: Db,
  input: {
    getCurrentRun: () => typeof heartbeatRuns.$inferSelect;
    context: Record<string, unknown>;
    isPureDirectHumanWake: boolean;
  },
): PrestartedUserInteractionDeliveryCheck | null {
  if (!input.isPureDirectHumanWake) return null;
  const currentRun = input.getCurrentRun();
  if (currentRun.processPid) return null;
  ensureInteractionPermissionInvalidationHooks(db);
  const startedGeneration = interactionPermissionMutationGeneration;
  const snapshotRun = {
    ...currentRun,
    contextSnapshot: input.context,
  };
  const promise = preparedRunInteractionDeliveryDenied(db, snapshotRun);
  promise.catch(() => {});
  return {
    startedGeneration,
    promise,
    settle: async () => {
      await promise.catch(() => {});
    },
  };
}

export type RuntimeInteractionDispatchGate = (<T>(
  dispatch: (markDispatchStarted: () => void) => Promise<T>,
) => Promise<{ dispatched: true; resultPromise: Promise<T> } | { dispatched: false }>) & {
  ensureStarted: () => void;
};

export function createRuntimeInteractionDispatchGate(
  db: Db,
  input: {
    run: typeof heartbeatRuns.$inferSelect;
    prestartedInteractionDeniedCheck?: PrestartedUserInteractionDeliveryCheck | null;
    dispatchResolvedInteractionContinuationWithAtomicGate: HeartbeatRuntimeExecutionInput["control"]["dispatchResolvedInteractionContinuationWithAtomicGate"];
    cancelRunInternal: HeartbeatRuntimeExecutionInput["services"]["cancelRunInternal"];
  },
): RuntimeInteractionDispatchGate {
  let prestartedInteractionCheck: PrestartedUserInteractionDeliveryCheck | null =
    input.prestartedInteractionDeniedCheck ?? null;
  const dispatchWithTiming = <T>(
    dispatch: (markDispatchStarted: () => void) => Promise<T>,
  ): Promise<{ dispatched: true; resultPromise: Promise<T> } | { dispatched: false }> => {
    const checkDenied = async () => {
      if (prestartedInteractionCheck) {
        const candidate = prestartedInteractionCheck;
        prestartedInteractionCheck = null;
        if (isPrestartedUserInteractionDeliveryCheckValid(candidate)) {
          const denied = await candidate.promise;
          if (!denied && isPrestartedUserInteractionDeliveryCheckValid(candidate)) {
            return false;
          }
        } else {
          await candidate.settle();
        }
      }
      return preparedRunInteractionDeliveryDenied(db, input.run);
    };
    const handleDenied = async () => {
      await input.cancelRunInternal(input.run.id, "Queued agent input is no longer permitted.", {
        errorCode: INTERACTION_DELIVERY_DENIED,
        suppressImmediateRecovery: true,
      });
    };
    if (input.dispatchResolvedInteractionContinuationWithAtomicGate.length >= 2) {
      return dispatchWithAdmissionTiming(
        input.run.id,
        (providerDispatch) =>
          input.dispatchResolvedInteractionContinuationWithAtomicGate(providerDispatch, {
            checkInteractionDeliveryDenied: checkDenied,
            onInteractionDeliveryDenied: handleDenied,
          }),
        dispatch,
      );
    }
    return (async () => {
      const denied = await checkDenied();
      if (denied) {
        await handleDenied();
        return { dispatched: false as const };
      }
      return dispatchWithAdmissionTiming(
        input.run.id,
        input.dispatchResolvedInteractionContinuationWithAtomicGate,
        dispatch,
      );
    })();
  };
  return Object.assign(dispatchWithTiming, {
    ensureStarted: () => {
      if (prestartedInteractionCheck || input.run.processPid) return;
      ensureInteractionPermissionInvalidationHooks(db);
      const startedGeneration = interactionPermissionMutationGeneration;
      const promise = preparedRunInteractionDeliveryDenied(db, input.run);
      promise.catch(() => {});
      prestartedInteractionCheck = {
        startedGeneration,
        promise,
        settle: async () => {
          await promise.catch(() => {});
        },
      };
    },
  });
}

/** Dispatches a prepared run; admission and terminal run status remain owned by the executor. */
export interface HeartbeatRuntimeExecutionInput {
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  options: {
    nativeSessionBackendFactory?: (execution: NativeExecutionInput, context?: { recoveryPurpose: "execution" | "stop_cleanup" }) => NativeSessionBackend;
    pluginWorkerManager?: PluginWorkerManager;
  };
  task: Pick<Selection["task"], "issueContext" | "context" | "executionContinuation"> & {
    issueRef: (NonNullable<Selection["task"]["issueRef"]> & { projectId: string | null }) | null;
    issueId: string | null;
    taskKey: string | null;
  };
  runtime: Pick<Selected, "nativeExecution" | "nativeRunnerInstanceId" | "pluginTaskDescription" | "toolRefreshOnResume" | "getNativeFreshSessionHandoff"> & {
    brandNewNativeSession?: boolean;
    knownZeroWakeAndIssueAttachments?: boolean;
    nativeRuntimeResolution: Selection["nativeRuntimeResolution"];
    adapter: ServerAdapterModule;
    runtimeForAdapter: AdapterExecutionContext["runtime"];
    getFreshSessionHandoff: AdapterExecutionContext["getFreshSessionHandoff"];
    runOptions: Selection["recovery"];
  };
  workspace: {
    persistedExecutionWorkspace: typeof executionWorkspaces.$inferSelect | null;
    executionWorkspace: RealizedExecutionWorkspace;
    executionTarget: Selection["workspace"]["executionTarget"];
    workspaceOperationRecorder: ReturnType<ReturnType<typeof workspaceOperationService>["createRecorder"]>;
    nativeWorkspaceSync: Selected["nativeWorkspaceSync"];
    workspaceRestoreSource: Parameters<typeof recordLegacyWorkspaceRestoreFailure>[3] | null;
    remoteExecution: unknown;
  };
  config: Pick<Selection["config"], "runtimeConfig" | "resolvedConfig" | "managedAiRuntime"> & {
    resolvedInstanceSettings: { experimental: Pick<Awaited<ReturnType<ReturnType<typeof instanceSettingsService>["getExperimental"]>>, "enableWorkspaceBranchReconcileForward" | "enableWorkspaceDirtyQuarantineRepair"> };
    configuredTaskEnvironment: Parameters<typeof configuredEnvironmentProjection>[0];
    /** Names of configured entries resolved from secrets; values never leave the projection. */
    secretKeys?: ReadonlySet<string>;
    adapterEnv: Parameters<typeof buildNativeProviderEnvironment>[0];
    agentIdentity: AdapterExecutionContext["agentIdentity"];
    observability?: AdapterExecutionContext["observability"];
    runtimeEnv: Selection["runtimeEnv"];
    useHostGitHub: boolean;
    githubSelection: { configured: boolean };
  };
  session: {
    runtimeSessionParamsForAdapter: Record<string, unknown> | null;
    configuredModel: string | null;
    sessionConfigMetadata: EffectiveRunSessionConfigMetadata;
    goalCheckpointSession: { current: { params: Record<string, unknown>; displayId: string } | null };
  };
  instructions: {
    // Instruction callbacks can replace the copy and receipt while a provider is running.
    readonly instructionCopy: Selection["config"]["instructionCopy"];
    getInstructionSave: () => Record<string, unknown> | null;
    nativeInstructionWorkingCopy: () => NativeSessionInput["instructionWorkingCopy"];
    collectStoppedInstructions: AdapterExecutionContext["onProviderStopped"];
    nativeInstructionReservation: Awaited<ReturnType<typeof reserveWarmNativeInstructionDirectory>>;
    releaseInstructionCopy: () => Promise<void>;
  };
  trace: {
    providerTraceCapture: { path: string } | null;
    nativeRunnerPreparationSpans: NonNullable<NativeSessionInput["preparationSpans"]>;
    attestedQuestionResponseAtMs: Parameters<typeof buildNativeWakeIngressSpan>[0]["attestedQuestionResponseAtMs"];
    attemptStartedAtMs: number;
    environmentAcquireStartedAtMs: number;
    environmentRealizeEndedAtMs: number;
  };
  control: {
    executionControl: ReturnType<typeof createAdapterExecutionControl>;
    executionPhaseContext: Parameters<typeof withAdapterExecutionPhase>[0];
    prestartedInteractionDeniedCheck?: PrestartedUserInteractionDeliveryCheck | null;
    dispatchResolvedInteractionContinuationWithAtomicGate: <T>(
      dispatch: (markDispatchStarted: () => void) => Promise<T>,
      gateOptions?: {
        checkInteractionDeliveryDenied?: () => Promise<boolean>;
        onInteractionDeliveryDenied?: () => Promise<void>;
      },
    ) => Promise<
      { dispatched: true; resultPromise: Promise<T> } | { dispatched: false }
    >;
  };
  output: Pick<AdapterExecutionContext, "onLog"> & {
    onPersistedNativeLog?: (cursor: number, chunk: string) => Promise<void>;
    onAdapterEvent: NonNullable<AdapterExecutionContext["onEvent"]>;
    onAdapterEventBatch?: (events: readonly AdapterRuntimeEvent[]) => Promise<void>;
    onAdapterMeta: AdapterExecutionContext["onMeta"];
    identityRedactor: ReturnType<typeof createAgentIdentityRedactor>;
    appendIdentityRedactedLog: AdapterExecutionContext["onLog"];
  };
  services: Pick<RunState, "upsertTaskSession" | "getRun"> &
    Pick<Lifecycle, "persistRunProcessMetadata" | "recordCurrentHeartbeatRunRuntimeProgress"> &
    Pick<ReturnType<typeof createHeartbeatRunControl>, "cancelRunInternal"> &
    Pick<ReturnType<typeof createHeartbeatQueue>, "enqueueWakeup" | "dispatchPendingNativeStatusWakeups"> & {
    executionWorkspacesSvc: Pick<ReturnType<typeof executionWorkspaceService>, "getStoredById">;
    instanceSettings: Pick<ReturnType<typeof instanceSettingsService>, "getExperimental">;
    envOrchestrator: Pick<ReturnType<typeof environmentRunOrchestrator>, "releaseForRun">;
  };
  // Teardown must observe these updates immediately, including when execution later throws.
  effects: {
    onUsageCaptureReady: (persistFailure: () => Promise<void>) => void;
    onNativeDispatchStarted: () => void;
    onTaskSessionPublicationReady: (context: NativeTaskSessionPublicationContext | undefined) => void;
    onLegacyAdapterEntered: () => void;
    onWorkspaceRestoreFailure: (evidence: Record<string, unknown>) => void;
    onProviderResourceDisposition: (disposition: ProviderResourceDisposition) => void;
    onNativeWorkspaceFinalizeScheduled: () => void;
    onNativeSessionResumeScheduled: () => void;
    onNativeOwnershipHeld: () => void;
  };
}

export type HeartbeatRuntimeExecutionResult = { dispatched: false } | {
  dispatched: true;
  adapterResult: AdapterExecutionResult;
};

export class NativeSessionResumeScheduledError extends Error {
  constructor(readonly original: unknown) {
    super("Native session recovery has been scheduled for the same run.");
    this.name = "NativeSessionResumeScheduledError";
  }
}

export class NativeWorkspaceFinalizeScheduledError extends Error {
  constructor(
    readonly original: unknown,
    readonly terminalFailure: boolean,
    readonly reasonCode:
      "workspace_sync_out_failed" | "workspace_sync_out_unrecoverable",
  ) {
    super("Native workspace finalization recovery has been scheduled.");
    this.name = "NativeWorkspaceFinalizeScheduledError";
  }
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export async function dispatchWithAdmissionTiming<T>(
  runId: string,
  admit: (
    providerDispatch: (markDispatchStarted: () => void) => Promise<T>,
  ) => Promise<{ dispatched: true; resultPromise: Promise<T> } | { dispatched: false }>,
  dispatch: (markDispatchStarted: () => void) => Promise<T>,
): Promise<{ dispatched: true; resultPromise: Promise<T> } | { dispatched: false }> {
  const admissionStartedAtMs = Date.now();
  const providerDispatch = AsyncLocalStorage.bind<typeof dispatch>((markDispatchStarted) => {
    recordPreDispatchPhase(runId, {
      name: "execution.dispatch_admission",
      dispatchBoundary: "callback",
      startedAtMs: admissionStartedAtMs,
      endedAtMs: Date.now(),
      outcome: "ok",
    });
    return dispatch(markDispatchStarted);
  });
  return measureRunPhase("execution.dispatch_admission", () => admit(providerDispatch));
}

export function shouldAttachProjectToolsMcpServer(
  executionTarget: { kind?: string; transport?: string } | null | undefined,
): boolean {
  return !isRemoteSandboxExecutionTarget(executionTarget);
}

export function hasVerifiedZeroWakeAndIssueAttachments(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  safeWakeComments: ReadonlyArray<{ id: string }>;
  wave1:
    | {
        hintedIssueId: string | null;
        hintedWakeCommentIds: readonly string[];
        sidecar: {
          wakeAttachments: readonly unknown[];
          hasIssueLevelAttachments: boolean;
        };
      }
    | undefined;
}): boolean {
  const { issueId, context, safeWakeComments, wave1 } = input;
  if (
    !wave1 ||
    !issueId ||
    issueId !== wave1.hintedIssueId ||
    wave1.hintedWakeCommentIds.length > 8 ||
    wave1.sidecar.wakeAttachments.length !== 0 ||
    wave1.sidecar.hasIssueLevelAttachments !== false
  ) {
    return false;
  }
  const coveredIds = new Set(wave1.hintedWakeCommentIds);
  if (!safeWakeComments.every((comment) => coveredIds.has(comment.id))) {
    return false;
  }
  const wakePayload = parseObject(context[PAPERCLIP_WAKE_PAYLOAD_KEY]);
  const wakeComments = Array.isArray(wakePayload.comments) ? wakePayload.comments : [];
  for (const entry of wakeComments) {
    const commentObj = parseObject(entry);
    const id = typeof commentObj.id === "string" && commentObj.id.trim().length > 0 ? commentObj.id.trim() : null;
    if (!id || !coveredIds.has(id)) return false;
    if (Array.isArray(commentObj.attachments) && commentObj.attachments.length > 0) return false;
  }
  return (
    !Array.isArray(wakePayload.attachments) &&
    !Array.isArray(wakePayload.attachmentIds) &&
    !Array.isArray(context.wakeAttachmentIds) &&
    typeof context.attachmentId !== "string"
  );
}

export async function preEncryptOutputSecretRedactionsForContext(
  context: Record<string, unknown>,
  secretSources: readonly string[],
): Promise<boolean> {
  if (Array.isArray(context.paperclipOutputSecretRedactions)) return false;
  const filtered = secretSources.filter((value) => Boolean(value) && secretOutputForms([value]).length > 0);
  if (filtered.length === 0) return false;
  const fingerprints = new Map(
    filtered.map((value) => [createHash("sha256").update(value).digest("hex"), value] as const),
  );
  const provider = getSecretProvider("local_encrypted");
  const entries = await Promise.all(
    [...fingerprints.entries()].map(async ([fingerprintSha256, value]) => {
      const prepared = await provider.createSecret({ value });
      return { fingerprintSha256, material: prepared.material };
    }),
  );
  context.paperclipOutputSecretRedactions = entries;
  return true;
}

function hasAllPreEncryptedOutputSecretsInContext(
  context: Record<string, unknown>,
  outputSecretSources: readonly string[],
): boolean {
  if (outputSecretSources.length === 0) {
    return !Array.isArray(context.paperclipOutputSecretRedactions);
  }
  if (!Array.isArray(context.paperclipOutputSecretRedactions)) return false;
  const existing = new Set<string>();
  for (const item of context.paperclipOutputSecretRedactions) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { fingerprintSha256?: unknown }).fingerprintSha256 === "string"
    ) {
      existing.add((item as { fingerprintSha256: string }).fingerprintSha256);
    }
  }
  if (existing.size !== context.paperclipOutputSecretRedactions.length) return false;
  const required = new Set(
    outputSecretSources
      .filter(Boolean)
      .map((value) => createHash("sha256").update(value).digest("hex")),
  );
  if (existing.size !== required.size) return false;
  for (const fp of required) {
    if (!existing.has(fp)) return false;
  }
  return true;
}

export async function executeHeartbeatRuntime(db: Db, input: HeartbeatRuntimeExecutionInput): Promise<HeartbeatRuntimeExecutionResult> {
  const { run, agent, options } = input;
  const { issueRef, issueContext, context, issueId, taskKey, executionContinuation } = input.task;
  const { nativeRuntimeResolution, nativeExecution, nativeRunnerInstanceId, adapter, runtimeForAdapter, getNativeFreshSessionHandoff, getFreshSessionHandoff, runOptions } = input.runtime;
  const { persistedExecutionWorkspace, executionWorkspace, executionTarget, workspaceOperationRecorder, nativeWorkspaceSync, workspaceRestoreSource, remoteExecution } = input.workspace;
  const remoteWorkspaceAuthority = readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata);
  const { runtimeConfig, resolvedConfig, resolvedInstanceSettings, configuredTaskEnvironment, secretKeys, adapterEnv, agentIdentity, observability, managedAiRuntime, runtimeEnv, useHostGitHub, githubSelection } = input.config;
  const { runtimeSessionParamsForAdapter, configuredModel, sessionConfigMetadata, goalCheckpointSession } = input.session;
  const { nativeInstructionWorkingCopy, collectStoppedInstructions, nativeInstructionReservation, releaseInstructionCopy } = input.instructions;
  const { providerTraceCapture, nativeRunnerPreparationSpans, attestedQuestionResponseAtMs, attemptStartedAtMs, environmentAcquireStartedAtMs, environmentRealizeEndedAtMs } = input.trace;
  const { executionControl, executionPhaseContext, dispatchResolvedInteractionContinuationWithAtomicGate } = input.control;
  const dispatchWithTiming = createRuntimeInteractionDispatchGate(db, {
    run,
    prestartedInteractionDeniedCheck: input.control.prestartedInteractionDeniedCheck ?? null,
    dispatchResolvedInteractionContinuationWithAtomicGate,
    cancelRunInternal: input.services.cancelRunInternal,
  });
  const { identityRedactor, appendIdentityRedactedLog, onLog, onAdapterEvent, onAdapterEventBatch, onAdapterMeta } = input.output;
  const { executionWorkspacesSvc, instanceSettings, envOrchestrator, upsertTaskSession, getRun, cancelRunInternal, enqueueWakeup, persistRunProcessMetadata, recordCurrentHeartbeatRunRuntimeProgress, dispatchPendingNativeStatusWakeups } = input.services;
  // Native finalization notifies the durable status-wake worker on commit.
  // Manual runs still need inline delivery when that scheduler is disabled.
  const dispatchNativeStatusWakeFallback = process.env.HEARTBEAT_SCHEDULER_ENABLED === "false"
    ? dispatchPendingNativeStatusWakeups
    : undefined;
  const localAgentJwtScope =
    issueRef?.workMode === "skill_test"
      ? { kind: "skill_test" as const, issueId: issueRef.id }
      : { kind: "standard" as const };
  const authToken =
    nativeRuntimeResolution.kind === "legacy" &&
    adapter.supportsLocalAgentJwt
      ? createLocalAgentJwt(
          agent.id,
          agent.companyId,
          agent.adapterType,
          run.id,
          run.responsibleUserId,
          localAgentJwtScope,
        )
      : null;
  if (
    nativeRuntimeResolution.kind === "legacy" &&
    adapter.supportsLocalAgentJwt &&
    !authToken
  ) {
    logger.warn(
      {
        companyId: agent.companyId,
        agentId: agent.id,
        runId: run.id,
        adapterType: agent.adapterType,
      },
      "local agent jwt secret missing or invalid; running without injected PAPERCLIP_API_KEY",
    );
  }
  let adapterFinalizeOutcome: "succeeded" | "failed" | null = null;
  let preserveRunGatewayTokens = false;
  let pluginWorkspaceFinalization: Record<string, unknown> | null = null;
  let pluginWorkspaceFinalizationPlan: Awaited<ReturnType<typeof resolvePluginWorkspaceFinalization>>;
  let pluginWorkspaceFinalizationRecord: typeof persistedExecutionWorkspace;
  let pluginWorkspacePlacementFailed = false;
  const inspectFinalizeWorkspaceBranch = async (
    workspaceRecord: typeof persistedExecutionWorkspace,
    plan: Awaited<ReturnType<typeof resolvePluginWorkspaceFinalization>>,
  ) => {
    pluginWorkspaceFinalization = workspaceRecord
      ? await inspectPluginWorkspaceForFinalization(db, options.pluginWorkerManager, workspaceRecord, agent.id, run.id, { taskLease: null, plan })
      : null;
    if (pluginWorkspaceFinalization || readRemoteWorkspaceAuthority(workspaceRecord?.metadata)
      || workspaceRecord?.strategyType !== "git_worktree") return null;

    const worktreePath =
      readNonEmptyString(workspaceRecord.providerRef) ??
      readNonEmptyString(workspaceRecord.cwd) ??
      readNonEmptyString(executionWorkspace.worktreePath) ??
      readNonEmptyString(executionWorkspace.cwd);
    const expectedBranchName =
      readNonEmptyString(workspaceRecord.branchName) ??
      readNonEmptyString(executionWorkspace.branchName);
    if (!worktreePath || !expectedBranchName) return null;

    const inspection = await inspectManagedGitWorktreeBranch({
      worktreePath,
      expectedBranchName,
    });
    return { workspaceRecord, inspection };
  };
  const recordWorkspaceFinalize = async (
    status: "succeeded" | "failed",
    metadata?: Record<string, unknown>,
    restore?: () => Promise<void>,
  ) => {
    if (adapterFinalizeOutcome) return;
    const workspaceRecord = pluginWorkspaceFinalizationRecord ??
      ((status === "succeeded" || persistedExecutionWorkspace?.providerType === "plugin") && persistedExecutionWorkspace?.id
        ? await executionWorkspacesSvc.getStoredById(agent.companyId, persistedExecutionWorkspace.id).catch(error => {
            if (persistedExecutionWorkspace.providerType === "plugin") pluginWorkspacePlacementFailed = true;
            throw error;
          })
        : persistedExecutionWorkspace);
    const plan = pluginWorkspaceFinalizationPlan ??= workspaceRecord
      ? await resolvePluginWorkspaceFinalization(db, workspaceRecord, { runId: run.id, agentId: agent.id })
        .catch(error => { pluginWorkspacePlacementFailed = true; throw error; })
      : undefined;
    if (plan) pluginWorkspaceFinalizationRecord = workspaceRecord;
    const pluginWorkspaceTaskLease = plan?.kind === "finalize" ? plan.taskLease : undefined;
    let pluginWorkspaceFailureError: unknown = null;
    try {
      await workspaceOperationRecorder.recordOperation({
      phase: "workspace_finalize", cwd: executionWorkspace.cwd,
      metadata: { adapterType: agent.adapterType, executionTargetKind: executionTarget?.kind ?? "local",
        ...(pluginWorkspaceTaskLease ? { pluginWorkspaceTaskLease } : {}),
        ...(restore ? { owningService: "native_workspace_finalizer" } : {}), ...metadata },
      run: async () => {
        await restore?.();
        let finalizeBranchMetadata: Record<string, unknown> | null = null;
        let finalizeBranchRepairMetadata: Record<string, unknown> | null =
          null;
        if (status === "succeeded") {
          let branchInspection: Awaited<ReturnType<typeof inspectFinalizeWorkspaceBranch>>;
          try {
            branchInspection = await inspectFinalizeWorkspaceBranch(workspaceRecord, plan);
          } catch (error) {
            if (isPluginWorkspaceFinalizationError(error)) {
              pluginWorkspaceFailureError = error;
              return {
                status: "failed",
                exitCode: 1,
                stderr: `${error.code}\n`,
                metadata: { pluginWorkspaceFailure: { code: error.code, ...error.details } },
              };
            }
            throw error;
          }
          if (branchInspection) {
            let inspection = branchInspection.inspection;
            const initialManagedGitWorktreeBranch =
              formatManagedGitWorktreeBranchInspection(inspection);
            if (
              !inspection.valid &&
              inspection.reasonCode === "branch_mismatch" &&
              inspection.repoRoot
            ) {
              let repairedExpectedBranchName = inspection.expectedBranchName;
              try {
                const coherence = await ensureGitWorktreeBranchCoherent({
                  db,
                  repoRoot: inspection.repoRoot,
                  worktreePath: inspection.worktreePath,
                  expectedBranchName: inspection.expectedBranchName,
                  actualBranchName: inspection.actualBranchName,
                  sourceIssue: issueRef
                    ? {
                        id: issueRef.id,
                        identifier: issueRef.identifier,
                        title: issueRef.title,
                        workMode: issueRef.workMode,
                      }
                    : null,
                  executionWorkspaceId: branchInspection.workspaceRecord.id,
                  heartbeatRunId: run.id,
                  enableWorkspaceBranchReconcileForward:
                    resolvedInstanceSettings.experimental
                      .enableWorkspaceBranchReconcileForward,
                  enableWorkspaceDirtyQuarantineRepair:
                    resolvedInstanceSettings.experimental
                      .enableWorkspaceDirtyQuarantineRepair,
                  persistForwardReconcile: false,
                  reconcileOperationPhase: "workspace_finalize",
                  recorder: workspaceOperationRecorder,
                });
                if (
                  coherence.branchName &&
                  coherence.branchName !==
                    branchInspection.workspaceRecord.branchName
                ) {
                  repairedExpectedBranchName = coherence.branchName;
                  executionWorkspace.branchName = coherence.branchName;
                  executionWorkspace.warnings.push(...coherence.warnings);
                }
              } catch (repairErr) {
                const workspaceValidationFailure =
                  isWorkspaceValidationFailure(repairErr) ? repairErr : null;
                finalizeBranchMetadata = {
                  executionWorkspaceId: branchInspection.workspaceRecord.id,
                  ...initialManagedGitWorktreeBranch,
                };
                finalizeBranchRepairMetadata = {
                  attempted: true,
                  succeeded: false,
                  initial: initialManagedGitWorktreeBranch,
                  reason:
                    repairErr instanceof Error
                      ? repairErr.message
                      : String(repairErr),
                };
                await workspaceOperationRecorder.recordOperation({
                  phase: "workspace_finalize",
                  cwd: executionWorkspace.cwd,
                  metadata: {
                    adapterType: agent.adapterType,
                    executionTargetKind: executionTarget?.kind ?? "local",
                    ...metadata,
                    managedGitWorktreeBranch: finalizeBranchMetadata,
                    managedGitWorktreeBranchRepair:
                      finalizeBranchRepairMetadata,
                    ...(workspaceValidationFailure?.resultJson
                      ? {
                          workspaceValidation:
                            workspaceValidationFailure.resultJson
                              .workspaceValidation ??
                            workspaceValidationFailure.resultJson,
                        }
                      : {}),
                  },
                  run: async () => ({
                    status: "failed",
                    stderr: `Managed git worktree branch check failed: ${repairErr instanceof Error ? repairErr.message : String(repairErr)}\n`,
                  }),
                });
                adapterFinalizeOutcome = "failed";
                throw repairErr;
              }

              const repairedInspection =
                await inspectManagedGitWorktreeBranch({
                  worktreePath: inspection.worktreePath,
                  expectedBranchName: repairedExpectedBranchName,
                  repoRoot: inspection.repoRoot,
                });
              finalizeBranchRepairMetadata = {
                attempted: true,
                succeeded: repairedInspection.valid,
                initial: initialManagedGitWorktreeBranch,
                repaired:
                  formatManagedGitWorktreeBranchInspection(
                    repairedInspection,
                  ),
              };
              inspection = repairedInspection;
            }

            const managedGitWorktreeBranch =
              formatManagedGitWorktreeBranchInspection(inspection);
            finalizeBranchMetadata = {
              executionWorkspaceId: branchInspection.workspaceRecord.id,
              ...managedGitWorktreeBranch,
            };
            if (!inspection.valid) {
              const workspaceValidationFingerprint =
                fingerprintFinalizeWorkspaceBranchValidation({
                  issueId: issueRef?.id ?? null,
                  executionWorkspaceId: branchInspection.workspaceRecord.id,
                  inspection: managedGitWorktreeBranch,
                });
              await workspaceOperationRecorder.recordOperation({
                phase: "workspace_finalize",
                cwd: executionWorkspace.cwd,
                metadata: {
                  adapterType: agent.adapterType,
                  executionTargetKind: executionTarget?.kind ?? "local",
                  ...metadata,
                  managedGitWorktreeBranch: finalizeBranchMetadata,
                  ...(finalizeBranchRepairMetadata
                    ? {
                        managedGitWorktreeBranchRepair:
                          finalizeBranchRepairMetadata,
                      }
                    : {}),
                },
                run: async () => ({
                  status: "failed",
                  stderr: `Managed git worktree branch check failed: ${inspection.reason ?? "unknown branch mismatch"}\n`,
                }),
              });
              adapterFinalizeOutcome = "failed";
              throw new WorkspaceValidationFailure(
                `Execution workspace ${branchInspection.workspaceRecord.id} expected git worktree branch "${inspection.expectedBranchName}" at "${inspection.worktreePath}", but ${inspection.reason ?? "the checked-out branch could not be verified"}. Record a sanctioned execution-workspace branch transition or restore the workspace branch before completing the run.`,
                {
                  workspaceValidation: {
                    reason: "git_worktree_branch_incoherence",
                    fingerprint: workspaceValidationFingerprint,
                    adapterType: agent.adapterType,
                    issueId: issueRef?.id ?? null,
                    issueIdentifier: issueRef?.identifier ?? null,
                    persistedExecutionWorkspaceId:
                      branchInspection.workspaceRecord.id,
                    executionWorkspaceCwd: executionWorkspace.cwd,
                    managedGitWorktreeBranch: finalizeBranchMetadata,
                  },
                },
              );
            }
          }
        }
        return { status, metadata: {
          ...(pluginWorkspaceFinalization ? { pluginWorkspace: pluginWorkspaceFinalization } : {}),
          ...(finalizeBranchMetadata ? { managedGitWorktreeBranch: finalizeBranchMetadata } : {}),
          ...(finalizeBranchRepairMetadata ? { managedGitWorktreeBranchRepair: finalizeBranchRepairMetadata } : {}),
        } };
      },
    });
    } catch (recordErr) {
      // Preserve the original plugin workspace failure if recording its log
      // or operation row fails, so callers still classify the mismatch instead
      // of treating it as a generic sync-out error.
      if (pluginWorkspaceFailureError) throw pluginWorkspaceFailureError;
      throw recordErr;
    }
    if (pluginWorkspaceFailureError) {
      adapterFinalizeOutcome = "failed";
      throw pluginWorkspaceFailureError;
    }
    // Only mark the outcome after the row landed, so a transient write
    // failure on the succeeded path can still be recovered by recording
    // finalize=failed from the catch path below.
    adapterFinalizeOutcome = status;
  };

  const producerOwnsUsage = usesNativeUsageDelivery({
    runnerd: nativeRuntimeResolution.kind === "native" && agent.adapterType === "paperclip_runner",
    remote: executionTarget?.kind === "remote", provider: nativeExecution?.provider,
  });
  const prepareUsageRecorder = async () => {
    const recorder = producerOwnsUsage ? undefined : await measureRunPhase("execution.usage_startup", () =>
      createRunUsageRecorder(db, { companyId: run.companyId, runId: run.id, adapterType: agent.adapterType }));
    input.effects.onUsageCaptureReady(recorder?.persistFailure ?? (async () => {}));
    return recorder;
  };
  const legacyUsageRecorder = nativeRuntimeResolution.kind === "native" ? undefined : await prepareUsageRecorder();
  let usageRecorder = legacyUsageRecorder;
  let adapterResult: AdapterExecutionResult;
  const runGoalControlRequestId = readNonEmptyString(
    context.goalControlRequestId,
  );
  // The runner posts its accepted result before it returns. Keep the recovery
  // workers off this run until this heartbeat has finished it.
  const releaseLiveNativeFinalization = nativeRuntimeResolution.kind === "native"
    ? reserveLiveNativeFinalization(db, { companyId: run.companyId, runId: run.id, issueId: issueRef?.id })
    : undefined;
  try {
    if (nativeRuntimeResolution.kind === "native") {
      if (!nativeExecution || !nativeRunnerInstanceId)
        throw new Error("native_runtime_selection_not_persisted");
      const expectedNativeMcpDigest =
        "runtimeContext" in nativeExecution &&
        nativeExecution.runtimeContext.mcp.bindingId
          ? nativeExecution.runtimeContext.mcp.digest
          : null;
      let sessionGoalControl = parseNativeSessionGoalControl(
        context.runnerGoalControl,
      );
      if (runGoalControlRequestId && !sessionGoalControl) {
        throw new Error("session_goal_control_payload_invalid");
      }
      const outputSecretStore = createRunOutputSecretStore(db);
      const outputSecretSources = identityRedactor.secretSources.filter((value) => secretOutputForms([value]).length > 0);
      const canSkipPrePersistedOutputSecretStore =
        !runOptions.nativeRestartRecovery &&
        !runOptions.nativeLeaseOwner &&
        hasAllPreEncryptedOutputSecretsInContext(context, outputSecretSources);
      dispatchWithTiming.ensureStarted();
      const [usageRecorderResult, mcpServersResult, completedGoalControlResult, secretValuesResult, stopCleanupResult] = await Promise.allSettled([
        prepareUsageRecorder(),
        !needsLegacyGateway(nativeExecution)
          ? Promise.resolve([])
          : measureRunPhase("execution.mcp_handoff", () => buildPaperclipRuntimeMcpServers({
              db,
              agent,
              runId: run.id,
              expectedAssignmentDigest: expectedNativeMcpDigest,
              lowTrust: resolveCoreTrustPreset({
                companyId: agent.companyId,
                agent,
                run: { companyId: agent.companyId, executionPolicy: context.executionPolicy },
              }).kind !== "standard",
              runIdentity: {
                issueId: boundRunIssueId({ nativeIssueId: run.nativeIssueId, issueId: run.issueId, contextSnapshot: context }) ?? issueId ?? null,
                responsibleUserId: run.responsibleUserId ?? null,
                activeIdentityContextId: run.activeIdentityContextId ?? null,
              },
            })),
        sessionGoalControl !== null && taskKey !== null
          ? isRunnerGoalActionCompleted(
              db,
              {
                companyId: agent.companyId,
                agentId: agent.id,
                issueId: taskKey,
              },
              sessionGoalControl.requestId,
            )
          : Promise.resolve(false),
        canSkipPrePersistedOutputSecretStore
          ? Promise.resolve(outputSecretSources)
          : measureRunPhase("execution.secret_store", () => outputSecretStore.registerAndResolveAll(
              run.companyId,
              run.id,
              outputSecretSources,
            )),
        runOptions.nativeRestartRecovery?.kind === "reattach_remote_runner"
          ? readClaimedNativeStopRecovery(db, run, runOptions.nativeLeaseOwner)
          : Promise.resolve(false),
      ]);
      if (usageRecorderResult.status === "rejected") throw usageRecorderResult.reason;
      const nativeUsageRecorder = usageRecorderResult.value;
      usageRecorder = nativeUsageRecorder;
      if (mcpServersResult.status === "rejected") throw mcpServersResult.reason;
      if (completedGoalControlResult.status === "rejected") throw completedGoalControlResult.reason;
      if (secretValuesResult.status === "rejected") throw secretValuesResult.reason;
      if (stopCleanupResult.status === "rejected") throw stopCleanupResult.reason;
      const nativeMcpServers = mcpServersResult.value;
      if ("runtimeContext" in nativeExecution) {
        if (nativeMcpServers.length > 1)
          throw new Error(
            "native MCP realization must produce one aggregate gateway",
          );
        const server = nativeMcpServers[0] ?? null;
        const digest = server?.connectionId.startsWith("assignment:")
          ? server.connectionId.slice("assignment:".length)
          : null;
        if (digest && digest !== expectedNativeMcpDigest) {
          throw new Error("native MCP assignment digest mismatch");
        }
      }
      const nativeMcpServer = nativeMcpServers[0] ?? null;
      const completedGoalControl = completedGoalControlResult.value;
      if (completedGoalControl) sessionGoalControl = null;
      identityRedactor.addSecretValues(secretValuesResult.value);
      const stopCleanup = stopCleanupResult.value;
      // Goal checkpoints already publish their task session. Goal-less turns
      // need the same durable pointer before cleanup can delay host completion.
      const taskSessionPublication = taskKey && !sessionGoalControl &&
        context.resumeSessionGoalHeartbeat !== true && !completedGoalControl
        ? {
            taskKey,
            adapterType: agent.adapterType,
            sessionParamsJson: attachPaperclipSessionMetadataToSessionParams(
              { ...runtimeSessionParamsForAdapter, cwd: executionWorkspace.cwd },
              configuredModel,
              sessionConfigMetadata,
            ),
          }
        : undefined;
      input.effects.onTaskSessionPublicationReady(taskSessionPublication);
      const runCreatedAtMs = run.createdAt.getTime();
      const runStartedAtMs = (run.startedAt ?? run.createdAt).getTime();
      const wakeComments = Array.isArray(
        parseObject(context.paperclipWake).comments,
      )
        ? (parseObject(context.paperclipWake).comments as unknown[])
        : [];
      const wakeIngressSpan = buildNativeWakeIngressSpan({
        runCreatedAtMs,
        wakeComments,
        attestedQuestionResponseAtMs,
      });
      if (wakeIngressSpan)
        nativeRunnerPreparationSpans.unshift(wakeIngressSpan);
      const managedAiCredentialHome = resolveManagedAiCredentialHome(managedAiRuntime, nativeExecution.provider);
      // Validate plugin-task Codex credentials before entering the native
      // executor so a missing auth.json fails immediately with typed
      // codex_auth_required instead of being saved as retryable
      // native_session_interrupted inside the executor.
      if (
        executionTarget?.kind === "remote" &&
        executionTarget.transport === "sandbox" &&
        executionTarget.runnerTask &&
        nativeExecution.provider.kind === "codex" &&
        managedAiRuntime?.identity
      ) {
        await readPluginRunnerCodexAuthFile(managedAiCredentialHome);
      }
      const guardedDispatch =
        await dispatchWithTiming(
          (markDispatchStarted) => {
            const nativeDispatchAtMs = Date.now();
            nativeRunnerPreparationSpans.push(...drainRunPreparationPhases(run.id).map<NativeRunHistoricalSpan>(phase => ({
              preparationExport: phase.dispatchBoundary ?? "local",
              name: phase.name, startedAtMs: phase.startedAtMs, endedAtMs: phase.endedAtMs,
              ...(phase.outcome === "failed" ? { outcome: "failed" as const } : {}),
            })));
            nativeRunnerPreparationSpans.push(
              ...buildNativeHeartbeatPreparationSpans({
                runCreatedAtMs,
                runStartedAtMs,
                attemptStartedAtMs,
                environmentAcquireStartedAtMs,
                environmentRealizeEndedAtMs,
                nativeDispatchAtMs,
              }),
            );
            return executePaperclipNativeSession({
              responsibilitiesEnabled: context.paperclipResponsibilitiesEnabled === true,
              installableRoutinesEnabled: context.paperclipInstallableRoutinesEnabled === true,
              codeModeEnabled: context.paperclipCodeModeEnabled === true,
              interactiveDecisionViewsEnabled: context.paperclipInteractiveDecisionViewsEnabled === true,
              db,
              execution: nativeExecution,
              observability,
              getFreshSessionHandoff: getNativeFreshSessionHandoff,
              refreshTools: context.refreshTools === true,
              toolRefreshOnResume: input.runtime.toolRefreshOnResume,
              conversationMode: isConversation(issueContext),
              turnTimeoutMs: Math.max(0, asNumber(runtimeConfig.timeoutSec, 0)) * 1_000,
              runnerInstanceId: nativeRunnerInstanceId,
              brandNewNativeSession: input.runtime.brandNewNativeSession,
              pluginTaskDescription: input.runtime.pluginTaskDescription,
              knownZeroWakeAndIssueAttachments: input.runtime.knownZeroWakeAndIssueAttachments,
              runContextSnapshot: context,
              leaseOwner: runOptions.nativeLeaseOwner,
              restartRecovery: runOptions.nativeRestartRecovery,
              onExecutionLeaseAcquired: runOptions.onNativeExecutionLeaseAcquired,
              backend:
                stopCleanup
                  ? options.nativeSessionBackendFactory?.(nativeExecution, { recoveryPurpose: "stop_cleanup" })
                  : options.nativeSessionBackendFactory?.(nativeExecution),
              useRunnerd: agent.adapterType === "paperclip_runner",
              adapterType: agent.adapterType,
              sessionGoalControl,
              sessionCompaction: readContextCompactionRequest(context),
              resumeSessionGoalHeartbeat:
                context.resumeSessionGoalHeartbeat === true ||
                completedGoalControl,
              taskSessionPublication,
              onGoalCheckpoint: async (snapshot) => {
                if (!taskKey) return;
                const params =
                  attachPaperclipSessionMetadataToSessionParams(
                    {
                      ...runtimeSessionParamsForAdapter,
                      sessionId: snapshot.identity.sessionId,
                      cwd: executionWorkspace.cwd,
                    },
                    configuredModel,
                    sessionConfigMetadata,
                  )!;
                const displayId =
                  snapshot.providerSessionId ?? snapshot.sessionId;
                await upsertTaskSession({
                  companyId: agent.companyId,
                  agentId: agent.id,
                  adapterType: agent.adapterType,
                  taskKey,
                  sessionParamsJson: params,
                  sessionDisplayId: displayId,
                  lastRunId: run.id,
                  lastError: null,
                });
                goalCheckpointSession.current = { params, displayId };
              },
              onLog,
              onPersistedNativeLog: input.output.onPersistedNativeLog,
              onEvent: onAdapterEvent,
              onEventBatch: onAdapterEventBatch,
              instructionWorkingCopy: nativeInstructionWorkingCopy(),

              onUsage: nativeUsageRecorder ? async receipt => { await nativeUsageRecorder.capture(receipt); } : undefined,
              preparationSpans: nativeRunnerPreparationSpans,
              // Bootstrap with executable/home discovery while keeping
              // configured provider values and the server-selected
              // workspace boundary authoritative.
              managedGitHub: !useHostGitHub && githubSelection.configured,
              billingIdentity: managedAiRuntime ? { provider: managedAiRuntime.attribution.provider, biller: managedAiRuntime.attribution.provider === "openai" ? resolveManagedOpenAiBilling(managedAiRuntime.config.managedAiRouting)?.biller ?? managedAiRuntime.attribution.provider : managedAiRuntime.attribution.provider, billingType: managedAiRuntime.attribution.method === "subscription" ? "subscription_included" : "metered_api" } : undefined,
              managedAiCredentialIdentity: managedAiRuntime?.identity,
              managedAiAccountIdentity: managedAiRuntime?.sessionIdentity,
              ...(managedAiRuntime && "accountEmail" in managedAiRuntime && typeof managedAiRuntime.accountEmail === "string"
                ? { managedAiAccountEmail: managedAiRuntime.accountEmail } : {}),
              managedAiCredentialWriteback: managedAiRuntime?.credentialWriteback,
              managedAiCredentialHome,
              outputSecrets: [...identityRedactor.secretSources, ...observabilitySecretValues(observability)],
              dotWorkspaceRoot: nativeExecution.provider.kind === "openai_dot" && resolvedConfig.dotWorkspaceAccess === true
                && !readNativeWorkspaceSyncReference(run.runnerProfileJson?.nativeWorkspaceSync)?.controllerOnly
                ? executionWorkspace.cwd : undefined,
              runnerEnvironment: {
                ...configuredEnvironmentProjection(configuredTaskEnvironment, secretKeys ?? []),
                ...buildNativeProviderEnvironment(
                  adapterEnv,
                  process.env,
                  executionWorkspace.cwd,
                ),
                ...buildAgentIdentityEnv(agentIdentity),
                ...(input.instructions.instructionCopy && isAgentDirectoryCopy(input.instructions.instructionCopy) ? { AGENT_HOME: input.instructions.instructionCopy.executionRoot } : {}),
                ...(nativeMcpServer
                  ? {
                      PAPERCLIP_NATIVE_MCP_NAME: nativeMcpServer.name,
                      PAPERCLIP_NATIVE_MCP_URL: nativeMcpServer.url,
                      PAPERCLIP_NATIVE_MCP_TOKEN: nativeMcpServer.token,
                    }
                  : {}),
                ...(providerTraceCapture
                  ? {
                      PAPERCLIP_PROVIDER_TRACE_PATH:
                        providerTraceCapture.path,
                      PAPERCLIP_PROVIDER_TRACE_MAX_BYTES: String(
                        PROVIDER_TRACE_MAX_BYTES,
                      ),
                    }
                  : {}),
              },
              onTaskDispatched: markDispatchStarted,
              runnerExecutionTarget: executionTarget,
              runnerIngressAuthorized: isRunnerIngressAuthorized(
                nativeRuntimeResolution,
              ),
              runnerPublicUrl: resolveConfiguredRunnerPublicUrl({
                env: {
                  PAPERCLIP_RUNNER_PUBLIC_URL:
                    "PAPERCLIP_RUNNER_PUBLIC_URL" in runtimeEnv
                      ? runtimeEnv.PAPERCLIP_RUNNER_PUBLIC_URL
                      : process.env.PAPERCLIP_RUNNER_PUBLIC_URL,
                  PAPERCLIP_PUBLIC_URL:
                    "PAPERCLIP_PUBLIC_URL" in runtimeEnv
                      ? runtimeEnv.PAPERCLIP_PUBLIC_URL
                      : process.env.PAPERCLIP_PUBLIC_URL,
                },
                target: executionTarget,
              }),
              runnerCaBundlePath:
                runtimeEnv.PAPERCLIP_RUNNER_CA_BUNDLE_PATH?.trim() ||
                null,
              runnerRemoteBinaryPath:
                runtimeEnv.PAPERCLIP_RUNNER_REMOTE_BINARY_PATH?.trim() ||
                null,
              runnerRemoteCodexPath:
                runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_PATH?.trim() ||
                null,
              runnerRemoteCodexNpmSpec:
                runtimeEnv.PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC?.trim() ||
                null,
              runnerRemoteProviderPackPath:
                runtimeEnv.PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH?.trim() ||
                null,
              stopTaskForReassignment: async (target) => {
                await settleLiveRunnerGoalBeforeInterrupt(db, target);
                if (!target.runId) return;
                const prior = await getRun(target.runId);
                if (!prior || prior.companyId !== target.companyId || prior.agentId !== target.agentId) {
                  throw conflict("Reassignment run binding changed");
                }
                const stopped = await cancelRunInternal(target.runId, "Cancelled for task reassignment", {
                  errorCode: "issue_reassigned", suppressImmediateRecovery: true,
                  resultJson: { reassignmentStopConfirmed: true },
                });
                if (stopped && ["running", "queued", "scheduled_retry"].includes(stopped.status)) {
                  throw conflict("The previous run did not stop; reassignment was not applied");
                }
              },
              enqueueWakeup,
              syncIssueExternalObjects: externalObjectService(db, {
                pluginWorkerManager: options.pluginWorkerManager,
              }).syncIssueSafely,
              onSpawn: async (meta) => {
                markDispatchStarted();
                await persistRunProcessMetadata(run.id, { ...meta, targetKind: executionTarget?.kind ?? "local" });
              },
            });
          },
        );
      if (!guardedDispatch.dispatched) return { dispatched: false };
      input.effects.onNativeDispatchStarted();
      adapterResult = await guardedDispatch.resultPromise;
    } else {
      const interactionId = readNonEmptyString(context.interactionId);
      const legacyQuestionResponse =
        issueRef &&
        interactionId &&
        readNonEmptyString(context.interactionKind) ===
          "ask_user_questions" &&
        readNonEmptyString(context.interactionStatus) === "answered"
          ? await materializeLegacyQuestionResponseWakeProjection({
              db,
              companyId: agent.companyId,
              issueId: issueRef.id,
              runId: run.id,
              agentId: agent.id,
              interactionId,
            })
          : null;
      // Do not write the answer projection back to `context`: legacy
      // adapters need it in their prompt, but the authoritative answers
      // remain on the interaction instead of being duplicated in the
      // heartbeat run snapshot.
      const adapterContext: Record<string, unknown> = {
        ...context,
        ...(legacyQuestionResponse
          ? {
              [PAPERCLIP_WAKE_PAYLOAD_KEY]: {
                ...parseObject(context[PAPERCLIP_WAKE_PAYLOAD_KEY]),
                questionResponse: legacyQuestionResponse,
              },
            }
          : {}),
      };
      const runtimeTools = createAdapterRuntimeToolAccess({
        agentId: agent.id,
        companyId: agent.companyId,
        runId: run.id,
        responsibleUserId: run.responsibleUserId,
      });
      if (!runtimeTools) {
        logger.warn(
          {
            companyId: agent.companyId,
            agentId: agent.id,
            runId: run.id,
          },
          "runtime connection tools could not be delivered",
        );
      }
      const runtimeMcpServers = await buildPaperclipRuntimeMcpServers({
        db,
        agent,
        runId: run.id,
        lowTrust: resolveCoreTrustPreset({
          companyId: agent.companyId,
          agent,
          run: { companyId: agent.companyId, executionPolicy: context.executionPolicy },
        }).kind !== "standard",
        runIdentity: {
          issueId: boundRunIssueId({ nativeIssueId: run.nativeIssueId, issueId: run.issueId, contextSnapshot: context }) ?? issueId ?? null,
          responsibleUserId: run.responsibleUserId ?? null,
          activeIdentityContextId: run.activeIdentityContextId ?? null,
        },
      });
      const runtimeToolDelivery =
        adapter.runtimeToolDelivery ?? "invocation_context";
      if (runtimeTools && runtimeToolDelivery === "native_mcp") {
        runtimeMcpServers.unshift({
          name: "Paperclip connections",
          url: runtimeTools.mcpEndpoint,
          token: runtimeTools.bearerToken,
          connectionId: "paperclip-runtime-tools",
        });
      }
      if (
        authToken &&
        configuredPaperclipApiBaseUrl() &&
        issueRef &&
        shouldAttachProjectToolsMcpServer(executionTarget)
      ) {
        runtimeMcpServers.unshift({ name: "Paperclip projects", url: `${paperclipApiBaseUrl()}/api/mcp/project-tools`,
          token: authToken, connectionId: "paperclip-project-tools" });
      }
      const runtimeMcp = createAdapterRuntimeMcpAccess(runtimeMcpServers);
      if (runtimeTools && runtimeToolDelivery === "invocation_context") {
        adapterContext.paperclipRuntimeTools = runtimeTools;
      }
      const managedMcpConfig = await measureRunPhase("execution.mcp_handoff", () => createManagedMcpRunConfig({
        db,
        agent,
        runId: run.id,
        config: runtimeConfig,
        projectId: issueRef?.projectId ?? null,
        issueId: issueRef?.id ?? null,
      }));
      if (managedMcpConfig) {
        adapterContext.paperclipManagedMcp = managedMcpConfig;
      }
      const guardedDispatch =
        await dispatchWithTiming(
          (markDispatchStarted) => {
            input.effects.onLegacyAdapterEntered();
            return withRemoteCommandAdapter(agent.adapterType, () => withAdapterExecutionPhase(executionPhaseContext, "adapter_execution", () => adapter.execute({
              getFreshSessionHandoff,
              agentIdentity,
              observability,
              runId: run.id,
              agent,
              runtime: runtimeForAdapter,
              config: runtimeConfig,
              context: adapterContext,
              executionContinuation: executionContinuation ?? null,
              runtimeCommandSpec:
                adapter.getRuntimeCommandSpec?.(runtimeConfig) ?? null,
              executionTarget,
              executionTransport: remoteExecution
                ? {
                    remoteExecution: remoteExecution as unknown as Record<
                      string,
                      unknown
                    >,
                  }
                : undefined,
              runtimeMcp,
              runtimeTools,
              onLog,
              onMeta: onAdapterMeta,
              onEvent: onAdapterEvent,
              onUsage: legacyUsageRecorder ? async receipt => { await legacyUsageRecorder.capture(receipt); } : undefined,
              onExecutionPhase: executionControl.phases.enter,
              startupTraceContext: getStartupTraceContext(),
              onRuntimeProgress: async (progress) => {
                await recordCurrentHeartbeatRunRuntimeProgress(
                  run,
                  progress,
                  issueId,
                );
              },
              onProviderStopped: collectStoppedInstructions,
              onDispatch: markDispatchStarted,
              signal: executionControl.controller.signal,
              ...(executionTarget?.kind === "remote" && executionTarget.transport === "sandbox" ? {
                stopRemoteStartup: async () => {
                  // Scope comes from the running host invocation, never agent
                  // config. Keep adapter ownership until setup has unwound.
                  if (!executionControl.controller.signal.aborted) {
                    throw new Error("Remote startup stop requires a cancelled run");
                  }
                  const release = await envOrchestrator.releaseForRun({
                    heartbeatRunId: run.id,
                    companyId: agent.companyId,
                    agentId: agent.id,
                    status: "released",
                    providerResourceDisposition: "stop_and_retain",
                    cancelActiveWork: true,
                  });
                  if (release.errors.length || !await remoteExecutionHasStopped(db, agent.companyId, run.id)) {
                    throw new Error("Could not verify remote startup stopped");
                  }
                },
              } : {}),
              onCancellationReady: async () => {
                await registerAdapterExecutionControl(run.id, executionControl);
                const current = await getRun(run.id);
                if (!current || isHeartbeatRunTerminalStatus(current.status)) {
                  executionControl.controller.abort(new Error("Run stopped before provider startup"));
                }
              },
              onSpawn: async (meta) => {
                markDispatchStarted();
                // Record the run's processes from the CLI down while the run
                // is live, so teardown still finds a descendant that later
                // clears its environment or is reparented. The CLI is recorded
                // synchronously here, before any await: a CLI that exits while
                // the metadata below is written could no longer be identified,
                // and a child left in its session would lose its link to the
                // run. The run's settlement reaps the tracking it starts.
                if ((executionTarget?.kind ?? "local") === "local") {
                  void trackRunDescendants({ runId: run.id, rootPid: meta.pid });
                }
                await persistRunProcessMetadata(run.id, {
                  pid: meta.pid,
                  processGroupId:
                    "processGroupId" in meta &&
                    typeof meta.processGroupId === "number"
                      ? meta.processGroupId
                      : null,
                  startedAt: meta.startedAt,
                  // A sandbox runner's spawn metadata names a sandbox PID.
                  targetKind: executionTarget?.kind ?? "local",
                });
              },
              authToken: authToken ?? undefined,
            })));
          },
        );
      if (!guardedDispatch.dispatched) return { dispatched: false };
      adapterResult = await guardedDispatch.resultPromise;
    }
    adapterResult = identityRedactor.redact(adapterResult);
    if (run.runtimeMode === "legacy" && hasWorkspaceRestoreFailure(adapterResult.resultJson)
        && executionTarget?.kind === "remote" && executionTarget.transport === "sandbox") {
      const requiredWorkspaceRestoreEvidence = {
        workspaceRestoreFailure: adapterResult.resultJson!.workspaceRestoreFailure,
        ...(adapterResult.resultJson?.workspaceRestoreDiagnostic ? { workspaceRestoreDiagnostic: adapterResult.resultJson.workspaceRestoreDiagnostic } : {}),
      };
      input.effects.onWorkspaceRestoreFailure(requiredWorkspaceRestoreEvidence);
      // Retention is the fallback even if recording this receipt fails.
      input.effects.onProviderResourceDisposition("stop_and_retain");
      if (workspaceRestoreSource === null) throw new Error("legacy_workspace_restore_source_unavailable");
      await recordLegacyWorkspaceRestoreFailure(db, run, requiredWorkspaceRestoreEvidence, workspaceRestoreSource);
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const tail = identityRedactor.finish(stream);
      if (tail) await appendIdentityRedactedLog(stream, tail);
    }
    const instructionSave = input.instructions.getInstructionSave();
    if (instructionSave) adapterResult.resultJson = { ...adapterResult.resultJson, instructionSave };

    if (parseObject(adapterResult.executionRecovery).providerWorkStarted !== false) {
      const recorder = usageRecorder;
      if (recorder) {
        const captured = await measureRunPhase("execution.usage", () => recorder.complete(adapterResult));
        adapterResult = { ...adapterResult, ...captured, usageComplete: captured.complete };
      } else {
        const accepted = await measureRunPhase("execution.usage", () => readAcceptedRunUsageCheckpoint(db, { companyId: run.companyId, runId: run.id }));
        adapterResult = { ...adapterResult, ...accepted, usageComplete: accepted?.complete ?? false,
          ...(!accepted ? { costStatus: "unpriced" as const } : {}) };
      }
    } else {
      // Stop may already own the terminal result. Preserve its metadata
      // while durably recording the proof needed to release admission.
      await db.update(heartbeatRuns).set({ costAccountingPending: true,
        usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || '{"accountingProviderWorkStarted":false}'::jsonb`,
      }).where(and(eq(heartbeatRuns.id, run.id), isNull(heartbeatRuns.costAccountedAt)));
    }
    adapterResult = applyWorkspaceRestoreFailure(adapterResult);
    // A returned result can include a failed restore. Keep the workspace
    // barrier closed until required files have been restored.
    // If recording the barrier itself fails, propagate as a run failure
    // rather than silently leaving dependents stranded behind a missing
    // finalize row.
    const completeWorkspace = async (ownership?: NativeWorkspaceFinalizationOwnership) => {
      try {
        if (remoteWorkspaceAuthority && persistedExecutionWorkspace) {
          if (!ownership || !executionTarget) throw new Error("remote_workspace_ownership_required");
          const current = await executionWorkspacesSvc.getStoredById(agent.companyId, persistedExecutionWorkspace.id);
          const authority = readRemoteWorkspaceAuthority(current?.metadata);
          const lease = authority?.location
            ? await environmentService(db).getLeaseById(authority.location.leaseId) : null;
          if (!current || !lease || lease.companyId !== run.companyId || lease.heartbeatRunId !== run.id) {
            throw new Error("workspace_sync_out_unrecoverable");
          }
          await recordWorkspaceFinalize("succeeded", { owningService: "native_workspace_finalizer", storage: "remote" },
            async () => { await saveRemoteWorkspace({ db, workspace: current, runId: run.id, lease,
              target: executionTarget, assertOwned: ownership.assertHeld }); });
        }
        if (nativeWorkspaceSync) {
          const exported = await db.select({ id: workspaceOperations.id }).from(workspaceOperations).where(and(
            eq(workspaceOperations.companyId, run.companyId),
            eq(workspaceOperations.heartbeatRunId, run.id),
            eq(workspaceOperations.phase, "workspace_finalize"),
            eq(workspaceOperations.status, "succeeded"),
          )).limit(1);
          if (exported.length) adapterFinalizeOutcome = "succeeded";
          else await recordWorkspaceFinalize(hasWorkspaceRestoreFailure(adapterResult.resultJson) ? "failed" : "succeeded", undefined,
            async () => { await measureRunPhase("execution.workspace_finalize", () => restoreNativeWorkspaceBestEffort({
              db, runId: run.id, assertOwnership: ownership?.assertHeld,
              restore: () => nativeWorkspaceSync!.restoreWorkspace(ownership?.assertHeld),
            })); });
        }
        await ownership?.assertHeld();
        await writeExecutionControl(db, DELIVERY_QUEUES.executionFinalization, tx => tx
          .update(heartbeatRuns)
          .set({ executionControlDeadlineAt: new Date(Date.now() + 60_000) })
          .where(
            and(
              eq(heartbeatRuns.id, run.id),
              eq(heartbeatRuns.status, "running"),
            ),
          ), { companyId: run.companyId, runId: run.id });
        const workspaceFinalizeStatus = hasWorkspaceRestoreFailure(adapterResult.resultJson) ? "failed" : "succeeded";
        await recordWorkspaceFinalize(workspaceFinalizeStatus);
        if (adapterResult.nativeFinalization) {
          adapterResult.nativeFinalization.workspaceFinalizeStatus =
            workspaceFinalizeStatus;
          try {
            const finalized = await measureRunPhase("execution.native_finalize", () => finalizeNativeRun({
              db,
              runId: run.id,
              workspaceFinalizeStatus,
              preserveProviderAttempt: Boolean(nativeWorkspaceSync || remoteWorkspaceAuthority),
            }));
            await dispatchNativeStatusWakeFallback?.({ companyId: run.companyId });
            if (finalized.phase === "committed") {
              await nativeWorkspaceSync?.cleanup();
            }
          } catch (finalizeErr) {
            logger.warn(
              { err: finalizeErr, runId: run.id },
              "native result persisted but finalization did not apply; the reconciliation loop will retry",
            );
          }
        }
      } catch (error) {
        if (ownership) {
          await ownership.assertHeld();
          await recordWorkspaceFinalize("failed");
        }
        throw error;
      }
    };
    if (nativeWorkspaceSync || remoteWorkspaceAuthority) {
      const owned = await measureRunPhase("execution.workspace_ownership", () => withNativeWorkspaceFinalizationOwnership({
        db, companyId: run.companyId, runId: run.id, liveHeartbeat: true,
        ...(remoteWorkspaceAuthority && nativeRuntimeResolution.kind !== "native" && persistedExecutionWorkspace
          ? { remoteWorkspaceId: persistedExecutionWorkspace.id } : {}),
      }, completeWorkspace));
      if (!owned.acquired) throw new NativeWorkspaceFinalizationBusyError();
    } else {
      await completeWorkspace();
    }
  } catch (adapterErr) {
    if (adapterErr instanceof NativeCancellationPendingRecoveryError) {
      // Durable cancellation is settled by the outer recovery handler;
      // it does not imply a failed workspace or a persisted run result.
      throw adapterErr;
    }
    if (adapterErr instanceof NativeWorkspaceFinalizationBusyError
      || adapterErr instanceof NativeWorkspaceFinalizationOwnershipLostError) {
      input.effects.onNativeWorkspaceFinalizeScheduled();
      throw adapterErr;
    }
    if (adapterErr instanceof NativeControllerDetachedForRestartError) {
      // Preserve the provider and its run for the new controller. This
      // also keeps generic teardown from terminalizing/releasing its lease.
      input.effects.onNativeSessionResumeScheduled();
      preserveRunGatewayTokens = true;
      throw adapterErr;
    }
    if (adapterErr instanceof NativeControllerRecoveryWaitingError) {
      input.effects.onNativeSessionResumeScheduled();
      throw new NativeSessionResumeScheduledError(adapterErr);
    }
    if (adapterErr instanceof NativeRunnerOwnershipUnverifiedError) {
      input.effects.onNativeOwnershipHeld();
      throw adapterErr;
    }
    if (nativeRuntimeResolution.kind === "native" && (nativeWorkspaceSync?.reference.state === "prepared" || remoteWorkspaceAuthority?.dirty)
      && !(nativeExecution && "access" in nativeExecution.workspace && nativeExecution.workspace.access === "none")) {
      input.effects.onProviderResourceDisposition("stop_and_retain");
    }
    try {
      await writeExecutionControl(db, DELIVERY_QUEUES.executionFinalization, tx => tx
        .update(heartbeatRuns)
        .set({ executionControlDeadlineAt: new Date(Date.now() + 60_000) })
        .where(
          and(
            eq(heartbeatRuns.id, run.id),
            eq(heartbeatRuns.status, "running"),
          ),
        ), { companyId: run.companyId, runId: run.id });
    } catch (writeError) {
      if (adapterErr instanceof NativeStartupCleanupPendingError) throw adapterErr;
      throw writeError;
    }
    if (adapterErr instanceof NativeStartupCleanupPendingError) throw adapterErr;
    if (
      issueRef &&
      context.resumeSessionGoalHeartbeat === true &&
      !runGoalControlRequestId
    ) {
      await blockRunnerGoalRecovery(
        db,
        {
          companyId: run.companyId,
          issueId: issueRef.id,
          agentId: agent.id,
          adapterType: agent.adapterType,
        },
        "provider_session_goal_recovery_failed",
      ).catch(() => undefined);
    }
    if (issueRef && runGoalControlRequestId) {
      await failRunnerGoalAction(
        db,
        {
          companyId: run.companyId,
          issueId: issueRef.id,
          agentId: agent.id,
          adapterType: agent.adapterType,
        },
        runGoalControlRequestId,
        adapterErr instanceof Error
          ? identityRedactor.redact(adapterErr.message)
          : "session_goal_control_failed",
      ).catch(() => undefined);
    }
    const nativeResumeScheduled =
      nativeRuntimeResolution.kind === "native"
        ? await db
            .select({
              phase: nativeRunFinalizations.phase,
              resultId: nativeRunFinalizations.resultId,
            })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, run.id))
            .limit(1)
            .then(
              (rows) =>
                rows[0]?.phase === "retryable_failure" &&
                rows[0]?.resultId === null,
            )
        : false;
    const failedAttachment = describeFailedAttachment(adapterErr instanceof Error ? adapterErr.message : null);
    if (failedAttachment) await Promise.resolve(onLog("stderr", `[paperclip] ${failedAttachment}\n`)).catch(() => undefined);
    if (nativeResumeScheduled) {
      input.effects.onNativeSessionResumeScheduled();
      throw new NativeSessionResumeScheduledError(adapterErr);
    }
    // Adapter (or its restore finally) threw — or the finalize record
    // write itself threw. Either way the workspace may be in a partial
    // state. Best-effort record finalize=failed so the dependent readiness
    // check keeps the gate closed instead of waking on stale local state,
    // and surface the original error to the caller.
    // The control code can be a fencing label; the closed diagnostic says
    // what actually failed after an accepted result (no provider text).
    const postResultFailure = readNativePostResultFailureDiagnostic(adapterErr);
    // A runner that could not prove suspension after an accepted result left a
    // local workspace untouched: there is nothing to copy back. Settle the
    // accepted result instead of failing the run over runner bookkeeping.
    // Rebuild the accepted result before writing any finalize status: only a
    // proven, complete accepted result may record workspace finalization as
    // succeeded.
    let acceptedResult = nativeRuntimeResolution.kind === "native"
      && postResultFailure?.category === "runner_settlement_incomplete"
      && !nativeWorkspaceSync && !remoteWorkspaceAuthority
      ? await (async () => {
          const resultId = await db.select({ resultId: nativeRunFinalizations.resultId }).from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, run.id)).limit(1).then(rows => rows[0]?.resultId ?? null);
          return resultId ? acceptedNativeAdapterResult(db, {
            runId: run.id, companyId: run.companyId, resultId,
            model: nativeExecution?.provider.model ?? null, driverKind: nativeExecution?.session.driverKind ?? "unknown",
            postResultFailure: postResultFailure!,
          }) : null;
        })().catch((readErr: unknown) => {
          logger.warn({ err: readErr, runId: run.id }, "accepted native result could not be read; keeping the failure path");
          return null;
        })
      : null;
    let settleAcceptedResult = acceptedResult !== null;
    try {
      await recordWorkspaceFinalize(settleAcceptedResult ? "succeeded" : "failed", settleAcceptedResult
        ? { runnerSettlementDiagnostic: postResultFailure }
        : {
            errorMessage: identityRedactor.redact(
              adapterErr instanceof Error
                ? adapterErr.message
                : String(adapterErr),
            ),
            ...(postResultFailure ? { failureDiagnostic: postResultFailure } : {}),
          });
    } catch (recordErr) {
      logger.warn(
        {
          err: recordErr,
          runId: run.id,
          executionWorkspaceId: persistedExecutionWorkspace?.id ?? null,
        },
        "failed to record workspace_finalize=failed operation; dependents may remain gated",
      );
    }
    // Settle only when the workspace finalization record itself succeeded. A
    // failed branch or plugin workspace check keeps the failure path.
    if (adapterFinalizeOutcome !== "succeeded") { settleAcceptedResult = false; acceptedResult = null; }
    if (nativeRuntimeResolution.kind === "native") {
      if (settleAcceptedResult && acceptedResult) {
        await onLog("stderr", "[paperclip] runner settlement was incomplete after the result was accepted; finalizing the accepted result\n")
          .catch(() => undefined);
        try {
          await measureRunPhase("execution.native_finalize", () => finalizeNativeRun({
            db, runId: run.id, workspaceFinalizeStatus: "succeeded",
          }));
          await dispatchNativeStatusWakeFallback?.({ companyId: run.companyId });
        } catch (finalizeErr) {
          logger.warn(
            { err: finalizeErr, runId: run.id },
            "native result persisted but finalization did not apply; the reconciliation loop will retry",
          );
        }
        return { dispatched: true, adapterResult: acceptedResult };
      }
      const proposedResult = await db
        .select({ resultId: nativeRunFinalizations.resultId })
        .from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, run.id))
        .limit(1)
        .then((rows) => rows[0]?.resultId ?? null);
      const runnerTaskWorkspaceOwner = persistedExecutionWorkspace?.metadata?.runnerTaskWorkspaceOwner;
      const usesPluginWorkspaceFinalization =
        persistedExecutionWorkspace?.providerType === "plugin" ||
        pluginWorkspacePlacementFailed ||
        pluginWorkspaceFinalizationPlan !== undefined ||
        (persistedExecutionWorkspace?.providerType === "adapter_managed" &&
          Boolean(
            runnerTaskWorkspaceOwner &&
              typeof runnerTaskWorkspaceOwner === "object" &&
              !Array.isArray(runnerTaskWorkspaceOwner),
          ));
      if (proposedResult && (nativeWorkspaceSync || remoteWorkspaceAuthority || usesPluginWorkspaceFinalization)) {
        const workspaceFailureMessage =
          adapterErr instanceof Error ? adapterErr.message : "";
        const pluginRepair =
          workspaceFailureMessage === "plugin_workspace_branch_mismatch" ||
          workspaceFailureMessage === "plugin_workspace_owner_mismatch";
        const unrecoverable =
          workspaceFailureMessage ===
            "workspace_sync_out_unrecoverable" ||
          workspaceFailureMessage.includes("daytona_sandbox_not_found");
        const failure = await recordNativeFinalizationFailure({
          db,
          runId: run.id,
          error: new Error(
            pluginRepair
              ? `native_${workspaceFailureMessage}`
              : unrecoverable
                ? "native_workspace_sync_out_unrecoverable"
                : "native_workspace_sync_out_failed",
          ),
          projectRunStatus: true,
          failureScope: "workspace",
          permanent: unrecoverable,
          failureCause: postResultFailure
            ? `native_post_result_failure: category=${postResultFailure.category}`
            : workspaceFinalizationFailureCause(adapterErr, {
                usesPluginWorkspaceFinalization,
                remoteWorkspaceAuthority: Boolean(remoteWorkspaceAuthority),
                pluginFailureCode:
                  workspaceFailureMessage === "plugin_workspace_branch_mismatch" ||
                  workspaceFailureMessage === "plugin_workspace_owner_mismatch"
                    ? workspaceFailureMessage
                    : undefined,
              }),
        });
        input.effects.onNativeWorkspaceFinalizeScheduled();
        throw new NativeWorkspaceFinalizeScheduledError(
          adapterErr,
          failure.phase === "terminal_failure",
          unrecoverable
            ? "workspace_sync_out_unrecoverable"
            : "workspace_sync_out_failed",
        );
      }
      if (proposedResult) {
        try {
          await measureRunPhase("execution.native_finalize", () => finalizeNativeRun({
            db,
            runId: run.id,
            workspaceFinalizeStatus: "failed",
          }));
          await dispatchNativeStatusWakeFallback?.({ companyId: run.companyId });
        } catch (finalizeErr) {
          logger.warn(
            { err: finalizeErr, runId: run.id },
            "native result could not be marked workspace_failed; the reconciliation loop will retry persisted results",
          );
        }
      }
    }
    throw adapterErr;
  } finally {
    drainRunPreparationPhases(run.id);
    // Never throws, so a failed cleanup below cannot keep the workers waiting.
    await releaseLiveNativeFinalization?.();
    try {
      if (!preserveRunGatewayTokens) await revokeHeartbeatRunGatewayTokens({
        db,
        companyId: agent.companyId,
        runId: run.id,
      });
    } catch (revokeErr) {
      logger.warn(
        { err: revokeErr, runId: run.id, companyId: agent.companyId },
        "failed to revoke heartbeat-run MCP gateway tokens",
      );
    }
    try {
      await nativeInstructionReservation?.release();
      await withAdapterExecutionPhase(executionPhaseContext, "instruction_cleanup", releaseInstructionCopy);
    } finally {
      // The CLI's own process group is already handled. Stop anything the
      // run's tools moved out of that group (setsid, nohup, double fork) so it
      // cannot outlive the run, and end the lineage tracking that onSpawn
      // started, even if instruction cleanup failed. Local legacy runs only:
      // the native runner keeps its own process lineage, and a remote
      // target's PIDs are not on this host.
      if (nativeRuntimeResolution.kind === "legacy" && (executionTarget?.kind ?? "local") === "local") {
        await reapRunDescendants({ runId: run.id, reason: "run_finished" });
      }
    }
  }
  return { dispatched: true, adapterResult };
}
