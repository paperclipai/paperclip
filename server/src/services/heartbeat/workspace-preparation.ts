import { NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH, remoteRecoveryLeaseMismatch } from "../native-runtime/remote-recovery-lease-mismatch.js";
import { collectRepositoryNotices } from "../task-repository-preparation.js";
import { readInheritedRunnerRetainedSandbox } from "../native-runtime/native-inherited-runner-retry.js";
import { resolveProviderApiPlacement } from "../native-runtime/provider-api-placement.js";
import { assertEphemeralWorkspaceExecution, isRetiredExecutionWorkspaceStatus, readRemoteWorkspaceAuthority, RemoteWorkspaceWriterActiveError, reserveRemoteWorkspace, shouldUseRemoteWorkspaces, supportsRemoteWorkspaceExecution } from "../remote-workspaces.js";
import {
  assertProjectStorageEnvironment,
  evaluateProjectStorageEnvironment,
  evaluateRetainedPluginTaskWorkspaceOwnership,
  listProjectWorkspaceProviders,
  readRetainedPluginTaskWorkspaceElsewhere,
} from "../project-workspace-provider.js";
import { PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE } from "../project-storage-environment-reason.js";
import { REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "../remote-workspace-environment-reason.js";
import { RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "../retained-workspace-environment-reason.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
import { WorkspaceBusyDeferral } from "./retries.js";
import { remoteWorkspaceHoldRefusesStart } from "../remote-workspace-writer-hold.js";
import { WORKSPACE_BUSY_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { findWorkspaceProviderFailure } from "../workspace-provider-failure.js";
import { readFreshWorkspaceReadiness, recordVerifiedRetryWorkspace, type ContinuationReadiness } from "../fresh-workspace-continuation.js";
import { assertNativeSessionPreparationAuthority } from "../native-runtime/native-execution-lease.js";
import { NativeExecutionContext } from "../native-runtime/native-execution-context.js";
import { readNativeReviewAssignmentContext } from "../native-runtime/native-review-participant.js";
import { resolveRemoteWorkspaceSource } from "./remote-workspace-source.js";
import { reserveFreshPluginTaskWorkspace, stageProviderFreshWorkspace } from "../provider-fresh-workspace.js";
import { freshWorkspaceSchema, type PluginFreshWorkspace } from "@paperclipai/plugin-sdk";
import { pluginRegistryService } from "../plugin-registry.js";
import { attachPreservedWorkspaceSnapshots } from "../workspace-recovery-snapshot.js";
import { describeRetainedPriorWorkspace, materializeFreshWorkspaceSeed } from "../fresh-workspace-seed.js";
import { assertTaskWorkspaceExecutionAccess } from "../task-workspace-access.js";
import { preparePluginWorkspace, type WorkspaceWorkers } from "../plugin-workspaces.js";
import { hasAttachedTaskRunner } from "../native-runtime/attached-task-runners.js";
import { findUnreleasedIdleWarmSessionForWorkspace } from "../native-runtime/native-session-executor.js";
import { isFastRotatedControllerFencedLease } from "../environments.js";
import { LEGACY_CONTROLLER_RENEW_MS, legacyControllerBootId } from "../legacy-controller-lease.js";
import { readWorkspaceProviderBinding } from "@paperclipai/shared";
import { nativeExecutionUsesTaskWorkspace } from "./external-provider.js";
import { readGitCacheRestoration } from "../git-workspace-restoration.js";
import { createHeartbeatPreparationTiming } from "./preparation-timing.js";
import {
  resolveWorkspaceAfterLowTrustPreflight,
  WorkspaceValidationFailure,
  stripHostWorkspaceProvision,
  assertGitWorktreeBaseWorkspaceReady,
  buildEffectiveRunWorkspaceConfigMetadata,
  resolveExecutionWorkspaceConfigFreshness,
  resolveExecutionWorkspaceReuseProvisioningPolicy,
  provisionExecutionWorkspaceForFreshnessDecision,
  mergeExecutionWorkspaceMetadataForPersistence,
  resolveExecutionWorkspaceBranchOwnership,
  reconcileReusedExecutionWorkspaceProjectWorkspaceId,
  recordWorkspaceConfigFreshnessOperation,
  prepareProjectRepositoryWorkspaces,
  WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY,
} from "./workspaces.js";
import { assertLowTrustExecutionTarget } from "../low-trust-runtime-containment.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { isHostedTaskFolder, permittedHostFolder } from "../managed-sandbox-host-floor.js";
import { addRepositoryWhenFolderHasNone } from "../managed-repository-checkout.js";
import { nextPendingFolderNotice, PENDING_FOLDER_NOTICE_KEY, unusedFolderText } from "./unused-saved-settings.js";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CONTROLLER_PROVISION_COPY_ONLY, workspaceRequiresCopyOnlyProvisioning } from "../workspace-host-provision.js";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type ExecutionWorkspace } from "@paperclipai/shared";
import { environmentLeases, executionWorkspaces as executionWorkspacesTable, heartbeatRuns, issues, projectWorkspaces } from "@paperclipai/db";
import { getStartupTracer } from "../../instrumentation.js";
import { createHostDuplexObservabilityRecorder } from "../duplex-observability-recorder.js";
import { incrementToolRuntimeMetricCounter } from "../tool-runtime-metrics.js";
import { logger } from "../../middleware/logger.js";
import { createGitRemoteAuthProvider } from "../git-credentials.js";
import { readNativeWorkspaceSyncReference, readNativeWorkspaceSyncLocalCwd } from "../native-runtime/index.js";
import { parseObject } from "../../adapters/utils.js";
import { materializeNativeChatTaskRoot } from "../native-runtime/native-chat-workspace.js";
import { materializeIsolatedTaskDirectory } from "../isolated-task-directory.js";
import { withIndependentWorkspaceSourceLocks, type PrewarmedWorkspaceSourceLock } from "../workspace-source-lock.js";
import {
  cleanupExecutionWorkspaceArtifacts,
  ensurePersistedExecutionWorkspaceAvailable,
  realizeExecutionWorkspace,
  renderWorkspaceTemplate, sanitizeBranchName,
  type ExecutionWorkspaceInput,
  type RealizedExecutionWorkspace,
} from "../workspace-runtime.js";
import {
  readManagedWorktreeInstanceOwnership,
  WORKTREE_INSTANCE_ROOT_METADATA_KEY,
} from "../workspace-instance-cleanup.js";
import { isRuntimeOwnedGitBranch } from "../execution-workspace-branch-ownership.js";
import {
  resolveSharedWorkspaceConcurrency,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  resolveEffectiveWorkspaceStrategyType,
} from "../execution-workspace-policy.js";
import { evaluateExecutionAllowlist, isHostExecutionTargetDeniedByPolicy } from "../execution-allowlist.js";
import { unprocessable } from "../../errors.js";
import { adapterStartsNoHostProcess } from "../../adapters/registry.js";
import type { Db, agents } from "@paperclipai/db";
import type {
  Environment,
  IssueExecutionWorkspaceSettings,
  ProjectExecutionWorkspacePolicy,
} from "@paperclipai/shared";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import type { NativeRunHistoricalSpan } from "../native-runtime/native-run-trace.js";
import type { NativeRestartRecoveryClaim } from "../native-runtime/index.js";
import type { NativeChatWorkspaceScope } from "../native-runtime/native-chat-workspace.js";
import type { TrustPresetResolution } from "../trust-preset-resolver.js";
import type { environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import type { instanceSettingsService } from "../instance-settings.js";
import { toExecutionWorkspace, type executionWorkspaceService, type TaskWorkspaceBindingPatch } from "../execution-workspaces.js";
import type { workspaceOperationService } from "../workspace-operations.js";
import type { watchLegacyControllerLease } from "../legacy-controller-lease.js";
import type {
  createHeartbeatWorkspaceResolver,
  resolveExecutionWorkspaceReuseRequestForIssue,
} from "./workspaces.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type {
  ParsedExecutionWorkspaceMode,
  ExecutionWorkspaceEnvironmentResolution,
} from "../execution-workspace-policy.js";

type WorkspaceResolver = ReturnType<typeof createHeartbeatWorkspaceResolver>;
type WorkspaceMetadataInput = Parameters<typeof buildEffectiveRunWorkspaceConfigMetadata>[0];

/** Exact-lease failures that prove the retained sandbox can no longer be used. */
const RETAINED_SANDBOX_GONE = new RegExp(`^${NATIVE_REMOTE_RECOVERY_LEASE_MISMATCH}: stage=environment_(?:acquire|resume) field=(?:lease|lease_status|lease_expired|provider_lease_id)$`);

export class RetryWorkspaceRefused extends Error {}

/** Prepares the workspace and environment; dispatch and terminal lease release stay with the caller. */
export interface HeartbeatWorkspacePreparationInput {
  signal?: AbortSignal;
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  task: {
    issueRef: (NonNullable<Parameters<typeof realizeExecutionWorkspace>[0]["issue"]> & {
      projectId: string | null;
      projectWorkspaceId: string | null;
      executionWorkspaceId: string | null;
      executionWorkspacePreference: string | null;
    }) | null;
    issueId: string | null;
    wasIssueAssignee: boolean;
    context: Record<string, unknown>;
    responsibleUserId: string | null;
    previousSessionParams: Record<string, unknown> | null;
    freshWorkspace?: import("../fresh-workspace-continuation.js").ContinuationReadiness | null;
    retryWorkspaceCandidate?: Extract<ContinuationReadiness, { mode: "reuse_issue_workspace" }>;
    workspaceSelection?: import("@paperclipai/shared").TaskWorkspaceIntent | null;
    /** Preserve the worker's issue workspace binding during review runs. */
    preserveIssueWorkspaceBinding?: boolean;
    /** Precomputed DB proof that neither the issue nor any non-deleted comment mentions `project://`. */
    hasProjectMentions?: boolean;
  };
  policy: {
    trustPreset: TrustPresetResolution;
    isolatedWorkspacesEnabled: boolean;
    effectiveExecutionWorkspaceMode: ParsedExecutionWorkspaceMode;
    requestedExecutionWorkspaceMode: ParsedExecutionWorkspaceMode;
    useIsolatedTaskDirectory: boolean;
    nativeChatWorkspaceScope: NativeChatWorkspaceScope | null;
    projectExecutionWorkspacePolicy: ProjectExecutionWorkspacePolicy | null;
    issueExecutionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
    environmentExecutionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
    executionPolicy: Parameters<typeof evaluateExecutionAllowlist>[0];
  };
  environment: {
    selectedEnvironmentId: string | null;
    localEnvironment: Environment;
    selectedEnvironmentForConfig: Environment | null;
    environmentResolution: ExecutionWorkspaceEnvironmentResolution | { environmentId: null; source: "default" };
    resolvedInstanceSettings: Awaited<ReturnType<ReturnType<typeof instanceSettingsService>["get"]>>;
    /** Detach cross-storage native_completion_review into a review-only task directory. */
    detachedCrossStorageReview?: boolean;
    /** Optional pre-started company-binding + actor-access proof resolved before `acquireForRun`. */
    preverifiedAccessPromise?: Promise<
      import("../environment-run-orchestrator.js").VerifiedEnvironmentAccessProof | null
    > | null;
    /** Optional Wave-2 preloaded active/retained/pending_cleanup plugin lease rows for fast rotation before `environmentResumeLease`. */
    preloadedPluginLeaseRows?: import("../environment-runtime.js").PreloadedPluginTaskLeaseCandidates;
  };
  config: {
    mergedConfig: Record<string, unknown>;
    configSnapshot: WorkspaceMetadataInput["configSnapshot"];
    secretManifest: WorkspaceMetadataInput["secretManifest"];
    managedAiCredentialIdentity?: string;
    runnerTaskResumeSessionId?: string | null;
  };
  reuse: {
    requestedShouldReuseExisting: boolean;
    existingExecutionWorkspace: ExecutionWorkspace | null;
    reusableExistingExecutionWorkspace: ExecutionWorkspace | null;
    workspaceReuseRequest: ReturnType<typeof resolveExecutionWorkspaceReuseRequestForIssue>;
    nativeRecoveryExecutionWorkspaceId: string | null;
    persistedNativeExecutionInput: NativeExecutionInput | null;
    isDotRun: boolean;
    runOptions: { nativeLeaseOwner?: string; nativeRestartRecovery?: NativeRestartRecoveryClaim; portablePreparationLeaseId?: string };
  };
  services: {
    workspaceWorkers?: WorkspaceWorkers;
    envOrchestrator: Pick<ReturnType<typeof environmentRunOrchestrator>, "resolveEnvironment" | "acquireForRun" | "confirmWorkspaceTaskPlacement" | "realizeForRun" | "releaseForRun">;
    executionWorkspacesSvc: Pick<ReturnType<typeof executionWorkspaceService>, "create" | "update" | "getStoredById" | "bindTaskWorkspace" | "prepareTaskRepositoriesForAdmission" | "assertTaskRepositoryPublicationAllowed" | "prepareConfiguredRepositoryCopy" | "assertTaskRepositoryRecoveryBinding">;
    workspaceOperationsSvc: Pick<ReturnType<typeof workspaceOperationService>, "createRecorder">;
    resolveWorkspaceForRun: WorkspaceResolver["resolveWorkspaceForRun"];
    resolveReusedGitWorkspaceAnchor: WorkspaceResolver["resolveReusedGitWorkspaceAnchor"];
    appendRunEvent: ReturnType<typeof createHeartbeatLifecycle>["appendRunEvent"];
  };
  controllerLease: Pick<ReturnType<typeof watchLegacyControllerLease>, "assertOwned">;
  nativeRunnerPreparationSpans: NativeRunHistoricalSpan[];
  onBeforeEnvironmentAcquire?: (input: { runId: string; environmentAcquireStartedAtMs: number }) => void;
  /** Optional sidecar work overlapped with attached warm plugin `environmentResumeLease` RPC. */
  onWarmAttachedResumeRpc?: () => Promise<void>;
  /** Optional ledgerScope folded into the Wave 3 heartbeat_runs write to avoid a separate persistLedgerScope RTT. */
  pendingLedgerScope?: Record<string, unknown> | null;
  /** Optional missing responsibleUserId to persist onto issues in parallel with Wave 3 writes. */
  pendingIssueResponsibleUserId?: string | null;
  /** Optional workspace source lock pre-acquired in Wave 2 for verified clean active issue-owned workspaces. */
  prewarmedWorkspaceSourceLock?: PrewarmedWorkspaceSourceLock | null;
  /** When true, return `deferredEnvironmentActivityLogPromise` instead of blocking on it before turn dispatch. */
  deferEnvironmentActivityLogToRunSettlement?: boolean;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

const WORKSPACE_SOURCE_LOCK_WAIT = { waitMs: 30_000 } as const;

export async function prepareHeartbeatWorkspace(db: Db, input: HeartbeatWorkspacePreparationInput) {
  const notices: string[] = [];
  const prepared = await collectRepositoryNotices(notices, () => prepareHeartbeatWorkspaceWithLocks(db, input));
  prepared.resolvedWorkspace.warnings.push(...notices);
  return prepared;
}

async function prepareHeartbeatWorkspaceWithLocks(db: Db, input: HeartbeatWorkspacePreparationInput) {
  const sourceIssueId = input.reuse.reusableExistingExecutionWorkspace?.sourceIssueId
    ?? input.reuse.existingExecutionWorkspace?.sourceIssueId ?? input.task.issueId;
  if (input.reuse.isDotRun || resolveProviderApiPlacement(input)) return prepareHeartbeatWorkspaceLocked(db, input);
  // A run can be dispatched from inside another operation's source scope, for
  // example by a recovery timer. Its preparation owns its own locks.
  if (!sourceIssueId) return withIndependentWorkspaceSourceLocks(db, { companyId: input.agent.companyId },
    () => prepareHeartbeatWorkspaceLocked(db, input), false, WORKSPACE_SOURCE_LOCK_WAIT);
  const neededIssueIds = [...new Set([sourceIssueId, input.task.issueId].filter((id): id is string => Boolean(id)))];
  const runUnderHeldSourceLock = async (
    initialLockedMetadata?: ReadonlyMap<string, Record<string, unknown> | null>,
  ) => {
    const reuse = { ...input.reuse };
    const lockedWorkspaceMetadata = new Map<string, Record<string, unknown> | null>(
      initialLockedMetadata ?? [],
    );
    const driverCanHoldRemoteAuthority = supportsRemoteWorkspaceExecution(
      input.agent.adapterType,
      input.environment.selectedEnvironmentForConfig?.driver ?? null,
    );
    const idsToCheck = driverCanHoldRemoteAuthority
      ? [...new Set(
          (["existingExecutionWorkspace", "reusableExistingExecutionWorkspace"] as const)
            .map((key) => reuse[key])
            .filter((selected): selected is ExecutionWorkspace => Boolean(selected && !readRemoteWorkspaceAuthority(selected.metadata)))
            .map((selected) => selected.id)
            .filter((id) => !lockedWorkspaceMetadata.has(id)),
        )]
      : [];
    if (idsToCheck.length > 0) {
      const freshRows = await db.select({ id: executionWorkspacesTable.id, metadata: executionWorkspacesTable.metadata })
        .from(executionWorkspacesTable)
        .where(and(eq(executionWorkspacesTable.companyId, input.agent.companyId), inArray(executionWorkspacesTable.id, idsToCheck)));
      for (const row of freshRows) lockedWorkspaceMetadata.set(row.id, row.metadata ?? null);
    }
    if (driverCanHoldRemoteAuthority) {
      for (const key of ["existingExecutionWorkspace", "reusableExistingExecutionWorkspace"] as const) {
        const selected = reuse[key];
        if (!selected || readRemoteWorkspaceAuthority(selected.metadata)) continue;
        const freshMeta = lockedWorkspaceMetadata.get(selected.id);
        if (!readRemoteWorkspaceAuthority(freshMeta)) continue;
        const current = await input.services.executionWorkspacesSvc.getStoredById(input.agent.companyId, selected.id);
        if (current && readRemoteWorkspaceAuthority(current.metadata)) {
          reuse[key] = current;
          lockedWorkspaceMetadata.set(current.id, current.metadata ?? null);
        }
      }
    }
    return prepareHeartbeatWorkspaceLocked(db, { ...input, reuse }, lockedWorkspaceMetadata);
<<<<<<< HEAD
  };
  const prewarmed = input.prewarmedWorkspaceSourceLock;
  if (
    prewarmed &&
    prewarmed.companyId === input.agent.companyId &&
    neededIssueIds.length === 1 &&
    neededIssueIds[0] === prewarmed.issueId
  ) {
    return prewarmed.runInScope(() => runUnderHeldSourceLock(prewarmed.lockedWorkspaceMetadata));
  }
  if (prewarmed) {
    await prewarmed.release();
  }
  return withIndependentWorkspaceSourceLocks(db, { companyId: input.agent.companyId,
    issueIds: neededIssueIds }, () => runUnderHeldSourceLock(), false, WORKSPACE_SOURCE_LOCK_WAIT);
}

async function prepareHeartbeatWorkspaceLocked(
  db: Db,
  input: HeartbeatWorkspacePreparationInput,
  lockedWorkspaceMetadata?: ReadonlyMap<string, Record<string, unknown> | null>,
) {
  input.signal?.throwIfAborted();
  const { run, agent, controllerLease, nativeRunnerPreparationSpans } = input;
  const providerApiPlacement = resolveProviderApiPlacement(input);
  const fresh = input.task.freshWorkspace?.mode === "fresh_isolated_workspace";
  const timeWorkspace = createHeartbeatPreparationTiming(run.id);
  const {
    issueRef: rawIssueRef,
    issueId,
    context,
    responsibleUserId,
    previousSessionParams,
  } = input.task;
  const {
    trustPreset,
    isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
    effectiveExecutionWorkspaceMode,
    requestedExecutionWorkspaceMode,
    useIsolatedTaskDirectory,
    nativeChatWorkspaceScope,
    projectExecutionWorkspacePolicy: rawProjectExecutionWorkspacePolicy,
    issueExecutionWorkspaceSettings: rawIssueExecutionWorkspaceSettings,
    environmentExecutionWorkspaceSettings,
    executionPolicy,
  } = input.policy;
  const {
    selectedEnvironmentId,
    localEnvironment,
    selectedEnvironmentForConfig,
    environmentResolution,
    resolvedInstanceSettings,
    detachedCrossStorageReview: rawDetachedCrossStorageReview,
  } = input.environment;
  const detachedCrossStorageReview = rawDetachedCrossStorageReview === true;
  const preserveIssueWorkspaceBinding =
    input.task.preserveIssueWorkspaceBinding === true ||
    detachedCrossStorageReview ||
    readNativeReviewAssignmentContext(context) !== null;
  const issueRef =
    rawIssueRef && detachedCrossStorageReview
      ? {
          ...rawIssueRef,
          executionWorkspaceId: input.reuse.nativeRecoveryExecutionWorkspaceId ?? null,
          projectWorkspaceId: null,
        }
      : rawIssueRef;
  const projectExecutionWorkspacePolicy = detachedCrossStorageReview
    ? null
    : rawProjectExecutionWorkspacePolicy;
  const issueExecutionWorkspaceSettings = detachedCrossStorageReview
    ? null
    : rawIssueExecutionWorkspaceSettings;
  const effectiveWorkspaceSelection = detachedCrossStorageReview
    ? null
    : input.task.workspaceSelection;
  const { mergedConfig, configSnapshot, secretManifest } = input.config;
  let {
    requestedShouldReuseExisting,
    existingExecutionWorkspace,
    reusableExistingExecutionWorkspace,
  } = input.reuse;
  const {
    workspaceReuseRequest,
    nativeRecoveryExecutionWorkspaceId,
    persistedNativeExecutionInput,
    isDotRun,
    runOptions,
  } = input.reuse;
  // A retired remote task workspace is not reused, as for a retired host
  // workspace: the run starts a new one. The task still uses remote storage,
  // so the retired workspace keeps deciding the storage authority. A native
  // recovery or a saved Retry stays bound to the workspace it admitted and
  // still gets the conflict.
  const boundTaskWorkspace = reusableExistingExecutionWorkspace ?? existingExecutionWorkspace;
  let retiredRemoteWorkspace: ExecutionWorkspace | null = null;
  if (boundTaskWorkspace && isRetiredExecutionWorkspaceStatus(boundTaskWorkspace.status)
    && readRemoteWorkspaceAuthority(boundTaskWorkspace.metadata)
    && !nativeRecoveryExecutionWorkspaceId && !persistedNativeExecutionInput && !input.task.freshWorkspace) {
    retiredRemoteWorkspace = boundTaskWorkspace;
    existingExecutionWorkspace = null;
    reusableExistingExecutionWorkspace = null;
    requestedShouldReuseExisting = false;
  }
  // An ordinary clean task directory already has a new per-attempt identity.
  // It is not a repository source and must not pass through Git copy admission.
  const controllerOnly = isDotRun || providerApiPlacement !== null;
  const freshNeedsSeed = fresh && !controllerOnly && !useIsolatedTaskDirectory &&
    !(nativeChatWorkspaceScope && !nativeChatWorkspaceScope.projectId);
  const {
    envOrchestrator,
    executionWorkspacesSvc,
    workspaceOperationsSvc,
    resolveWorkspaceForRun,
    resolveReusedGitWorkspaceAnchor,
    appendRunEvent,
  } = input.services;
  const pluginTaskWorkspace = selectedEnvironmentForConfig?.driver === "plugin" && agent.adapterType === "paperclip_runner";
  const restartRecovery = runOptions.nativeRestartRecovery;
  const portablePreparationLeaseId = runOptions.portablePreparationLeaseId ??
    (restartRecovery?.kind === "bootstrap_incomplete" ? restartRecovery.portablePreparationLeaseId : undefined);
  if (portablePreparationLeaseId && (!pluginTaskWorkspace || controllerOnly)) {
    throw remoteRecoveryLeaseMismatch("workspace_preparation", "environment_driver");
  }
  const migrationCheckIds = [...new Set([existingExecutionWorkspace?.id, reusableExistingExecutionWorkspace?.id].filter((id): id is string => Boolean(id)))];
  if (migrationCheckIds.length > 0) {
    const uncachedIds = migrationCheckIds.filter((id) => !lockedWorkspaceMetadata?.has(id));
    const fetchedMetadata = new Map<string, Record<string, unknown> | null>();
    if (uncachedIds.length > 0) {
      const rows = await db.select({ id: executionWorkspacesTable.id, metadata: executionWorkspacesTable.metadata })
        .from(executionWorkspacesTable)
        .where(and(eq(executionWorkspacesTable.companyId, agent.companyId), inArray(executionWorkspacesTable.id, uncachedIds)));
      for (const row of rows) fetchedMetadata.set(row.id, row.metadata ?? null);
    }
    for (const workspaceId of migrationCheckIds) {
      const metadata = lockedWorkspaceMetadata?.has(workspaceId)
        ? lockedWorkspaceMetadata.get(workspaceId)
        : fetchedMetadata.get(workspaceId);
      if (parseObject(metadata?.remoteWorkspaceMigration).state === "running") {
        throw new WorkspaceValidationFailure("The workspace is being moved to remote storage. Try again after the move completes.",
          { reason: "remote_workspace_migration_in_progress" });
      }
    }
  }
  const enrolledRemoteWorkspace = reusableExistingExecutionWorkspace ?? existingExecutionWorkspace ?? retiredRemoteWorkspace;
  const enrolledRemoteAuthority = readRemoteWorkspaceAuthority(enrolledRemoteWorkspace?.metadata) !== null;
  if (!controllerOnly && enrolledRemoteAuthority
    && !supportsRemoteWorkspaceExecution(agent.adapterType, selectedEnvironmentForConfig?.driver ?? null)) {
    const environmentId = selectedEnvironmentForConfig?.id ?? selectedEnvironmentId ?? null;
    throw new ConfigurationIncompleteFailure(
      `This task's saved workspace is kept in remote workspace storage, which the environment "${selectedEnvironmentForConfig?.name ?? "unknown"}" cannot use. `
        + "Only a Paperclip Runner agent in a sandbox environment, or a supported agent in an SSH environment, can continue it.",
      {
        configurationIncomplete: {
          reason: REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE,
          companyId: agent.companyId,
          agentId: agent.id,
          issueId: issueId ?? null,
          executionWorkspaceId: enrolledRemoteWorkspace!.id,
          environmentId,
          environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
          adapterType: agent.adapterType,
          fingerprint: `remote_workspace_environment:${enrolledRemoteWorkspace!.id}:${environmentId ?? "none"}`,
          actionUrl: `/agents/${agent.id}/runtime`,
        },
      },
    );
  }
  let remoteAuthority = !controllerOnly && shouldUseRemoteWorkspaces({
    adapterType: agent.adapterType,
    environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
    experimentalEnabled: (process.env.PAPERCLIP_EPHEMERAL_SERVER === "true" || resolvedInstanceSettings.experimental.remoteWorkspaceStorageEnabled) && Boolean(issueId && issueRef)
      && !projectExecutionWorkspacePolicy?.storageProviderPluginId,
    existingWorkspace: enrolledRemoteWorkspace,
  });
  const projectStorageEnvironmentIncompleteFailure = (details: {
    message: string;
    projectId: string | null;
    storageProviderPluginId: string | null;
    environmentId: string;
  }) => new ConfigurationIncompleteFailure(details.message, {
    configurationIncomplete: {
      reason: PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE,
      companyId: agent.companyId,
      agentId: agent.id,
      issueId: issueId ?? null,
      projectId: details.projectId,
      storageProviderPluginId: details.storageProviderPluginId,
      environmentId: details.environmentId,
      fingerprint: `project_storage_environment:${details.storageProviderPluginId ?? "core"}:${details.environmentId}`,
      actionUrl: `/agents/${agent.id}/runtime`,
      missingBindings: [],
    },
  });
  // A volume-free server rejects execution without durable task storage. When
  // the source project's storage provider cannot serve the selected
  // environment, that mismatch is the cause and only an owner can repair it.
  const assertEphemeralExecution = async () => {
    if (providerApiPlacement) return;
    try {
      assertEphemeralWorkspaceExecution({ externalConversation: isDotRun, adapterType: agent.adapterType,
        environmentDriver: selectedEnvironmentForConfig?.driver, pluginTaskWorkspace, remoteAuthority });
    } catch (error) {
      const storagePluginId = projectExecutionWorkspacePolicy?.storageProviderPluginId;
      const provider = storagePluginId && selectedEnvironmentForConfig
        ? (await listProjectWorkspaceProviders(db, agent.companyId)).find(value => value.id === storagePluginId) : undefined;
      if (provider && selectedEnvironmentForConfig) {
        try {
          assertProjectStorageEnvironment(provider, selectedEnvironmentForConfig);
        } catch (mismatch) {
          throw projectStorageEnvironmentIncompleteFailure({
            message: mismatch instanceof Error ? mismatch.message : String(mismatch),
            projectId: issueRef?.projectId ?? null,
            storageProviderPluginId: provider.id,
            environmentId: selectedEnvironmentForConfig.id,
          });
        }
      }
      throw error;
    }
  };
  await assertEphemeralExecution();
  const assertRemotePreparationOwned = run.runtimeMode === "native" ? () => assertNativeSessionPreparationAuthority({
    db, companyId: agent.companyId, runId: run.id,
    leaseOwner: runOptions.nativeLeaseOwner ?? runOptions.nativeRestartRecovery?.leaseOwner,
    ...(runOptions.nativeRestartRecovery ? {
      controllerGeneration: runOptions.nativeRestartRecovery.controllerGeneration,
      providerAttempt: runOptions.nativeRestartRecovery.providerAttempt,
    } : {}),
  }) : () => controllerLease.assertOwned();
  if (enrolledRemoteAuthority) await assertRemotePreparationOwned();
  if (remoteAuthority && (!issueId || !issueRef)) throw new WorkspaceValidationFailure(
    "Remote workspace storage requires a task.", { reason: "remote_workspace_task_required" });
  const remoteSourceState: { value: Extract<Awaited<ReturnType<typeof resolveRemoteWorkspaceSource>>, { authority: "remote" }> | null } = { value: null };
  const pluginConfig = parseObject(selectedEnvironmentForConfig?.config);
  if (fresh && !controllerOnly && pluginTaskWorkspace) {
    const plugin = typeof pluginConfig.pluginKey === "string" ? await pluginRegistryService(db).getByKey(pluginConfig.pluginKey) : null;
    const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === pluginConfig.driverKey);
    if (driver?.freshWorkspaceVersion !== 1) throw new WorkspaceValidationFailure(
      "A fresh attempt is unavailable for this workspace storage provider. The existing workspace is retained.",
      { reason: "fresh_workspace_storage_unsupported" });
  }
  const taskWorkspaceOwner = pluginTaskWorkspace ? { agentId: agent.id, environmentId: selectedEnvironmentForConfig.id,
    pluginKey: pluginConfig.pluginKey ?? null, driverKey: pluginConfig.driverKey ?? null } : null;
  const canReplaceTaskDirectory = issueRef && !issueRef.projectId && !issueRef.projectWorkspaceId
    && !effectiveWorkspaceSelection && !input.task.freshWorkspace && !input.task.retryWorkspaceCandidate
    && !restartRecovery && !portablePreparationLeaseId && !remoteAuthority;
  let detachedWorkspaceId: string | null = null;
  for (const workspace of [existingExecutionWorkspace, reusableExistingExecutionWorkspace]) {
    if (!workspace) continue;
    const workspaceOwnerAgentId = parseObject(workspace.metadata?.runnerTaskWorkspaceOwner).agentId;
    const ownerDecision = evaluateRetainedPluginTaskWorkspaceOwnership({
      workspace,
      agentId: agent.id,
      adapterType: agent.adapterType,
      environment: selectedEnvironmentForConfig,
      allowDetachOnReassignment: !nativeRecoveryExecutionWorkspaceId && !persistedNativeExecutionInput,
      canReplaceTaskDirectory: Boolean(
        canReplaceTaskDirectory && (input.task.wasIssueAssignee || workspaceOwnerAgentId !== agent.id),
      ),
      issueId: issueRef?.id ?? null,
      issueExecutionWorkspaceId: issueRef?.executionWorkspaceId ?? null,
    });
    if (ownerDecision === "detach_and_replace") {
      detachedWorkspaceId = workspace.id;
      continue;
    }
    if (ownerDecision === "mismatch") {
      // An ordinary run on the task's saved workspace, after the task moved to
      // an agent or environment that cannot reach its files, is an owner
      // repair: assign it to that environment or move the agent back. Explicit
      // choices and recovery bound to this workspace keep the refusal below.
      const savedElsewhere = selectedEnvironmentForConfig
        && effectiveWorkspaceSelection?.selection.kind !== "existing"
        && !nativeRecoveryExecutionWorkspaceId && !persistedNativeExecutionInput && !restartRecovery
        && !portablePreparationLeaseId && !input.task.freshWorkspace && !input.task.retryWorkspaceCandidate
        ? readRetainedPluginTaskWorkspaceElsewhere({ workspace, agentId: agent.id, environmentId: selectedEnvironmentForConfig.id })
        : null;
      if (savedElsewhere && selectedEnvironmentForConfig) {
        throw new ConfigurationIncompleteFailure(
          `This task's saved workspace is kept in another environment, which the environment "${selectedEnvironmentForConfig.name}" cannot use.`,
          {
            configurationIncomplete: {
              reason: RETAINED_WORKSPACE_ENVIRONMENT_INCOMPATIBLE,
              companyId: agent.companyId,
              agentId: agent.id,
              issueId: issueId ?? null,
              executionWorkspaceId: workspace.id,
              environmentId: selectedEnvironmentForConfig.id,
              environmentDriver: selectedEnvironmentForConfig.driver,
              adapterType: agent.adapterType,
              retainedEnvironmentId: savedElsewhere.environmentId,
              retainedByAnotherAgent: savedElsewhere.byAnotherAgent,
              fingerprint: `retained_workspace_environment:${workspace.id}:${selectedEnvironmentForConfig.id}`,
              actionUrl: `/agents/${agent.id}/runtime`,
            },
          },
        );
      }
      throw new WorkspaceValidationFailure("The retained workspace belongs to a different agent, environment, or storage provider.",
        { reason: "plugin_workspace_owner_mismatch" });
    }
  }
  if (detachedWorkspaceId) {
    existingExecutionWorkspace = null;
    reusableExistingExecutionWorkspace = null;
    requestedShouldReuseExisting = false;
  }
  let unusedTaskFolder: string | null = null;
  const boundHostWorkspace = reusableExistingExecutionWorkspace ?? existingExecutionWorkspace;
  if (boundHostWorkspace?.cwd && !controllerOnly && !pluginTaskWorkspace && !remoteAuthority
    && !nativeRecoveryExecutionWorkspaceId && !persistedNativeExecutionInput
    && (boundHostWorkspace.providerType === "local_fs" || boundHostWorkspace.providerType === "git_worktree")
    && await permittedHostFolder(boundHostWorkspace.cwd, { companyId: agent.companyId, agentId: agent.id }) === null) {
    unusedTaskFolder = boundHostWorkspace.cwd;
    existingExecutionWorkspace = null;
    reusableExistingExecutionWorkspace = null;
    requestedShouldReuseExisting = false;
  }
  const workspaceServices = parseObject(mergedConfig.workspaceRuntime).services;
  if (pluginTaskWorkspace && Array.isArray(workspaceServices) && workspaceServices.length > 0) {
    throw new WorkspaceValidationFailure("The selected plugin environment does not support Core workspace services.",
      { reason: "plugin_workspace_services_unsupported" });
  }
  const mountedLiveWarmPluginBinding = (() => {
    if (
      controllerOnly ||
      remoteAuthority ||
      detachedCrossStorageReview ||
      fresh ||
      input.task.freshWorkspace ||
      input.task.retryWorkspaceCandidate ||
      detachedWorkspaceId ||
      retiredRemoteWorkspace ||
      unusedTaskFolder ||
      restartRecovery ||
      portablePreparationLeaseId ||
      persistedNativeExecutionInput ||
      nativeRecoveryExecutionWorkspaceId ||
      !issueId ||
      !requestedShouldReuseExisting ||
      !reusableExistingExecutionWorkspace ||
      reusableExistingExecutionWorkspace.status !== "active" ||
      reusableExistingExecutionWorkspace.providerType !== "plugin"
    ) {
      return null;
    }
    const existingBinding = readWorkspaceProviderBinding(
      reusableExistingExecutionWorkspace.metadata,
    );
    if (
      !existingBinding ||
      existingBinding.executionWorkspaceId !== reusableExistingExecutionWorkspace.id
    ) {
      return null;
    }
    const expectedProjectId =
      issueRef?.projectId ?? reusableExistingExecutionWorkspace.projectId;
    if (!expectedProjectId || existingBinding.projectId !== expectedProjectId) {
      return null;
    }
    const configuredPluginId =
      projectExecutionWorkspacePolicy?.storageProviderPluginId ?? null;
    if (configuredPluginId && existingBinding.pluginId !== configuredPluginId) {
      return null;
    }
    if (
      !input.services.workspaceWorkers
        ?.getWorker(existingBinding.pluginId)
        ?.supportedMethods?.includes("workspaceOperation")
    ) {
      return null;
    }
    const liveWarm = findUnreleasedIdleWarmSessionForWorkspace({
      companyId: agent.companyId,
      agentId: agent.id,
      issueId,
      executionWorkspaceId: reusableExistingExecutionWorkspace.id,
      environmentId: selectedEnvironmentId,
    });
    if (!liveWarm?.pluginTaskId || !hasAttachedTaskRunner(liveWarm.pluginTaskId)) {
      return null;
    }
    return existingBinding;
  })();

  const {
    selectedEnvironmentDriver: lowTrustPreflightEnvironmentDriver,
    workspace: resolvedWorkspace,
  } = await timeWorkspace("workspace_source_resolution", () => resolveWorkspaceAfterLowTrustPreflight({
    db,
    trustPreset,
    isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
    effectiveExecutionWorkspaceMode,
    adapterType: agent.adapterType,
    issue: issueRef
      ? {
          companyId: agent.companyId,
          id: issueRef.id,
          projectId: issueRef.projectId,
        }
      : null,
    resolveSelectedEnvironmentDriver: async () => {
      if (providerApiPlacement) return "provider_api";
      if (
        selectedEnvironmentForConfig &&
        selectedEnvironmentForConfig.id === (selectedEnvironmentId ?? localEnvironment.id) &&
        selectedEnvironmentForConfig.status === "active"
      ) {
        return selectedEnvironmentForConfig.driver;
      }
      const preflightEnvironment = await envOrchestrator.resolveEnvironment(
        {
          companyId: agent.companyId,
          selectedEnvironmentId: selectedEnvironmentId ?? localEnvironment.id,
          localEnvironmentId: localEnvironment.id,
        },
      );
      return preflightEnvironment.driver;
    },
    resolveWorkspace: async () => {
      if (remoteAuthority) {
        const strategy = parseObject(mergedConfig.workspaceStrategy);
        const sourceState = await resolveRemoteWorkspaceSource(db, {
          companyId: agent.companyId, issueId: issueId!, agentId: agent.id, runId: run.id,
          responsibleUserId, projectId: issueRef!.projectId,
          projectWorkspaceId: issueRef!.projectWorkspaceId, selection: effectiveWorkspaceSelection,
          existingWorkspace: fresh ? null : reusableExistingExecutionWorkspace ?? existingExecutionWorkspace,
          taskDirectory: useIsolatedTaskDirectory, automaticEnrollment: !enrolledRemoteAuthority,
          ...(detachedCrossStorageReview ? { detachedTaskDirectory: true } : {}),
          configuredCwd: readNonEmptyString(mergedConfig.cwd),
          ref: readNonEmptyString(strategy.baseRef),
          branchMode: readNonEmptyString(strategy.existingBranch) ? "existing" : "create",
          branchName: readNonEmptyString(strategy.existingBranch) ??
            (resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, mergedConfig) === "git_worktree"
              ? sanitizeBranchName(renderWorkspaceTemplate(String(strategy.branchTemplate ?? "{{issue.identifier}}-{{slug}}"), {
                  issue: issueRef, agent, projectId: issueRef!.projectId, repoRef: null,
                })) : null),
        });
        if (sourceState.authority === "host") {
          remoteAuthority = false;
          // Source resolution can retain a configured host folder. Check the
          // resolved authority before materializing it or acquiring a sandbox.
          await assertEphemeralExecution();
        }
        else {
          remoteSourceState.value = sourceState;
          if (!enrolledRemoteAuthority) await assertRemotePreparationOwned();
          if (effectiveExecutionWorkspaceMode === "shared_workspace" && resolveSharedWorkspaceConcurrency({
            projectPolicy: projectExecutionWorkspacePolicy, issueSettings: issueExecutionWorkspaceSettings,
          }) === "allow") throw new WorkspaceValidationFailure(
            "Remote workspace storage requires one active writer per workspace.", { reason: "remote_workspace_concurrent_writers_unsupported" });
          if (Array.isArray(workspaceServices) && workspaceServices.length > 0) throw new WorkspaceValidationFailure(
            "Remote workspace storage does not support Core workspace services.", { reason: "remote_workspace_runtime_services_unsupported" });
          const source = sourceState.source;
          return {
            cwd: reusableExistingExecutionWorkspace?.cwd ?? `/workspaces/${run.id}`,
            source: "task_session" as const,
            projectId: remoteSourceState.value!.projectId, workspaceId: remoteSourceState.value!.projectWorkspaceId,
            repoUrl: source.kind === "git" ? source.repoUrl : null,
            repoRef: source.kind === "git" ? source.ref : null,
            workspaceHints: [], warnings: remoteSourceState.value.warnings ?? [], baseCwdFallback: false,
            materializationFailures: [], additionalWorkspaces: [],
            referencedProjectFailures: remoteSourceState.value.referencedProjectFailures ?? [],
            ...(sourceState.unusedSavedFolder ? { unusedSavedFolder: sourceState.unusedSavedFolder } : {}),
          };
        }
      }
      if (controllerOnly) {
        // This is private controller storage, never a provider filesystem.
        // External providers receive workspace.access=none and cwd=null.
        const controllerDir = providerApiPlacement?.provider === "azure_foundry"
          ? "azure-foundry-controllers"
          : providerApiPlacement?.provider === "aws_agentcore"
            ? "aws-agentcore-controllers"
            : providerApiPlacement
              ? "cursor-cloud-controllers"
              : (persistedNativeExecutionInput?.provider.kind ?? mergedConfig.provider) === "muse"
                ? "muse-controllers"
                : "dot-controllers";
        const cwd = path.resolve(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", controllerDir, agent.companyId, ...(providerApiPlacement ? [agent.id, issueId ?? run.id] : [run.id]));
        await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
        return { cwd, source: "agent_home" as const, projectId: null, workspaceId: null, repoUrl: null, repoRef: null,
          workspaceHints: [], warnings: [], baseCwdFallback: false, materializationFailures: [], additionalWorkspaces: [], referencedProjectFailures: [] };
      }
      if (useIsolatedTaskDirectory && issueRef && !pluginTaskWorkspace && !(nativeChatWorkspaceScope && !nativeChatWorkspaceScope.projectId)) {
        // A completed fresh attempt becomes the current task directory. New
        // input reuses that binding; only another fresh attempt changes roots.
        let cwd: string;
        // RC-35: preparing the same fresh attempt again after a restart reuses
        // the attempt directory this run itself created and bound. Any other
        // binding still requires a new attempt directory.
        let ownFreshAttempt = false;
        try {
          if (reusableExistingExecutionWorkspace) {
            const [[currentIssue], stored] = await Promise.all([
              db.select({ workspaceId: issues.executionWorkspaceId }).from(issues)
                .where(and(eq(issues.id, issueRef.id), eq(issues.companyId, agent.companyId))),
              executionWorkspacesSvc.getStoredById(agent.companyId, reusableExistingExecutionWorkspace.id),
            ]);
            // A pure path check: the reuse validation below confirms the full
            // isolated-workspace-attempts/<company>/<issue>/<run> identity.
            ownFreshAttempt = fresh && Boolean(stored?.cwd) && path.basename(stored!.cwd!) === run.id &&
              path.basename(path.dirname(stored!.cwd!)) === issueRef.id &&
              path.basename(path.dirname(path.dirname(path.dirname(stored!.cwd!)))) === "isolated-workspace-attempts";
            if ((fresh && !ownFreshAttempt) ||
                (!preserveIssueWorkspaceBinding && currentIssue?.workspaceId !== reusableExistingExecutionWorkspace.id) ||
                (preserveIssueWorkspaceBinding && nativeRecoveryExecutionWorkspaceId !== reusableExistingExecutionWorkspace.id && currentIssue?.workspaceId !== reusableExistingExecutionWorkspace.id) ||
                reusableExistingExecutionWorkspace.companyId !== agent.companyId ||
                reusableExistingExecutionWorkspace.sourceIssueId !== issueRef.id ||
                reusableExistingExecutionWorkspace.mode !== "isolated_workspace" ||
                reusableExistingExecutionWorkspace.strategyType !== "project_primary" || !stored ||
                stored.companyId !== agent.companyId || stored.sourceIssueId !== issueRef.id ||
                stored.mode !== "isolated_workspace" || stored.strategyType !== "project_primary" ||
                stored.status !== "active" || stored.cwd !== reusableExistingExecutionWorkspace.cwd || !stored.cwd) {
              throw new Error("The saved task directory binding changed");
            }
          }
          cwd = await materializeIsolatedTaskDirectory({
            companyId: agent.companyId,
            issueId: issueRef.id,
            ...((fresh || detachedCrossStorageReview) && !reusableExistingExecutionWorkspace ? { attemptId: run.id } : {}),
            ...(reusableExistingExecutionWorkspace ? { reuseCwd: reusableExistingExecutionWorkspace.cwd! } : {}),
          });
        } catch (error) {
          if (!reusableExistingExecutionWorkspace) throw error;
          throw new WorkspaceValidationFailure("The existing execution workspace is not this task's isolated directory.", {
            workspaceValidation: { reason: "isolated_task_directory_binding_mismatch", issueId: issueRef.id },
          });
        }
        return resolveWorkspaceForRun(agent, context, previousSessionParams, {
          executionEnvironmentDriver: selectedEnvironmentForConfig?.driver ?? null,
          skipAdditionalWorkspaces: detachedCrossStorageReview,
          ignoreIssueWorkspaceSelection: detachedCrossStorageReview,
          hasProjectMentions: input.task.hasProjectMentions,
          anchorWorkspace: {
            cwd,
            source: "task_session",
            projectId: detachedCrossStorageReview ? null : (reusableExistingExecutionWorkspace?.projectId ?? null),
            workspaceId: null,
            repoUrl: null,
            repoRef: null,
            workspaceHints: [],
            warnings: [],
            baseCwdFallback: false,
            materializationFailures: [],
          },
        });
      }
      if (nativeChatWorkspaceScope && !nativeChatWorkspaceScope.projectId && !pluginTaskWorkspace) {
        const cwd = await materializeNativeChatTaskRoot(
          nativeChatWorkspaceScope,
        );
        return {
          cwd,
          source: "task_session" as const,
          projectId: null,
          workspaceId: null,
          repoUrl: null,
          repoRef: null,
          workspaceHints: [],
          warnings: [],
          baseCwdFallback: false,
          materializationFailures: [],
          additionalWorkspaces: [],
          referencedProjectFailures: [],
        };
      }
      const workspace = await resolveWorkspaceForRun(
        agent,
        context,
        previousSessionParams,
        {
          useProjectWorkspace:
            !detachedCrossStorageReview && requestedExecutionWorkspaceMode !== "agent_default",
          skipAdditionalWorkspaces: detachedCrossStorageReview,
          ignoreIssueWorkspaceSelection: detachedCrossStorageReview,
          hasProjectMentions: input.task.hasProjectMentions,
          configuredCwd: readNonEmptyString(mergedConfig.cwd),
          storageProviderPluginId: projectExecutionWorkspacePolicy?.storageProviderPluginId ?? null,
          anchorWorkspace: mountedLiveWarmPluginBinding && reusableExistingExecutionWorkspace
            ? {
                cwd:
                  reusableExistingExecutionWorkspace.cwd ??
                  `/workspaces/${reusableExistingExecutionWorkspace.id}`,
                source: "task_session" as const,
                projectId: reusableExistingExecutionWorkspace.projectId,
                workspaceId:
                  reusableExistingExecutionWorkspace.projectWorkspaceId ??
                  mountedLiveWarmPluginBinding.projectWorkspaceId,
                repoUrl: reusableExistingExecutionWorkspace.repoUrl,
                repoRef: reusableExistingExecutionWorkspace.baseRef,
                workspaceHints: [],
                warnings: [],
                baseCwdFallback: false,
                materializationFailures: [],
              }
            : !pluginTaskWorkspace && requestedShouldReuseExisting && reusableExistingExecutionWorkspace?.strategyType === "git_worktree"
            ? await resolveReusedGitWorkspaceAnchor({
                agent,
                workspace: reusableExistingExecutionWorkspace,
                responsibleUserId,
                immutableNativeBinding: Boolean(nativeRecoveryExecutionWorkspaceId),
                projectId: nativeRecoveryExecutionWorkspaceId
                  ? reusableExistingExecutionWorkspace.projectId
                  : issueRef?.projectId ?? readNonEmptyString(context.projectId),
                explicitProjectWorkspaceId: nativeRecoveryExecutionWorkspaceId
                  ? reusableExistingExecutionWorkspace.projectWorkspaceId
                  : readNonEmptyString(context.projectWorkspaceId),
                issueId,
                runId: run.id,
              })
            : requestedShouldReuseExisting && reusableExistingExecutionWorkspace?.cwd ? {
                cwd: reusableExistingExecutionWorkspace.cwd, source: "task_session" as const,
                projectId: reusableExistingExecutionWorkspace.projectId,
                workspaceId: reusableExistingExecutionWorkspace.projectWorkspaceId,
                repoUrl: reusableExistingExecutionWorkspace.repoUrl, repoRef: reusableExistingExecutionWorkspace.baseRef,
                localPathOnlyWorkspace: reusableExistingExecutionWorkspace.strategyType === "project_primary" && !reusableExistingExecutionWorkspace.repoUrl && !reusableExistingExecutionWorkspace.branchName,
                workspaceHints: [], warnings: [], baseCwdFallback: false, materializationFailures: [],
              } : undefined,
          // Thread the selected environment driver so run-workspace resolution can tell a local
          // target from a remote one, and a confined sandbox target from an unconfined remote
          // target. A remote run resolves referenced projects only for the confined sandbox
          // transport with the remote flag on. This never changes the anchor workspace.
          executionEnvironmentDriver:
            selectedEnvironmentForConfig?.driver ?? null,
        },
      );
      // Additional referenced projects are a separate trusted Board
      // capability, not extra readable roots for an external conversation.
      return nativeChatWorkspaceScope
        ? {
            ...workspace,
            additionalWorkspaces: [],
            runnerTaskProjectIds: undefined,
            referencedProjectFailures: [],
          }
        : workspace;
    },
  }));
  if (unusedTaskFolder) {
    resolvedWorkspace.unusedSavedFolder = { savedOn: "task", folder: unusedTaskFolder, ...resolvedWorkspace.unusedSavedFolder, taskFolder: unusedTaskFolder };
  }
  const worktreeWithoutRepository = !resolvedWorkspace.repoUrl && issueId !== null && !controllerOnly && !remoteAuthority && !pluginTaskWorkspace
    && resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, mergedConfig) === "git_worktree";
  const replacesUnusedFolder = worktreeWithoutRepository && resolvedWorkspace.unusedSavedFolder?.savedOn === "project";
  const keepsOwnTaskFolder = worktreeWithoutRepository && requestedShouldReuseExisting
    && reusableExistingExecutionWorkspace?.strategyType === "project_primary" && reusableExistingExecutionWorkspace.mode === "isolated_workspace"
    && await isHostedTaskFolder(reusableExistingExecutionWorkspace.cwd, { companyId: agent.companyId, issueId: issueId! });
  if (replacesUnusedFolder && !fresh) {
    resolvedWorkspace.cwd = await materializeIsolatedTaskDirectory({ companyId: agent.companyId, issueId: issueId! });
    await addRepositoryWhenFolderHasNone(resolvedWorkspace.cwd);
  }
  const admittedSync = nativeRecoveryExecutionWorkspaceId
    ? readNativeWorkspaceSyncReference(parseObject(run.runnerProfileJson).nativeWorkspaceSync) : null;
  const admittedCwd = admittedSync !== null && reusableExistingExecutionWorkspace?.cwd
    && await permittedHostFolder(reusableExistingExecutionWorkspace.cwd, { companyId: agent.companyId, agentId: agent.id }) === null
    ? await readNativeWorkspaceSyncLocalCwd({ companyId: agent.companyId, runId: run.id,
      workspaceId: nativeRecoveryExecutionWorkspaceId!, reference: admittedSync }).catch(() => null) : null;
  const finishingAdmittedRun = admittedCwd !== null && path.resolve(admittedCwd) === path.resolve(reusableExistingExecutionWorkspace!.cwd!);
  if (detachedWorkspaceId) {
    resolvedWorkspace.warnings.push("This run uses a separate workspace. Files from the previous workspace stay in its original environment.");
  }
  const remoteFresh = remoteAuthority && fresh ? await readFreshWorkspaceReadiness(db, run) : null;
  if (remoteAuthority && fresh && (remoteFresh?.mode !== "fresh_isolated_workspace"
    || input.task.freshWorkspace?.mode !== "fresh_isolated_workspace"
    || remoteFresh.retryIntentId !== input.task.freshWorkspace.retryIntentId
    || remoteFresh.sourceRunId !== input.task.freshWorkspace.sourceRunId)) {
    throw new WorkspaceValidationFailure("The committed fresh workspace recovery authorization changed.",
      { reason: "remote_workspace_fresh_authorization_changed" });
  }
  const remoteFreshBinding = remoteFresh?.mode === "fresh_isolated_workspace"
    ? (await db.select({ workspaceId: issues.executionWorkspaceId, revision: issues.workspaceBindingRevision }).from(issues)
      .where(and(eq(issues.companyId, agent.companyId), eq(issues.id, issueId!))))[0] : null;
  if (remoteFresh && !remoteFreshBinding) throw new Error("remote_workspace_task_binding_missing");
  const hostProvisionDriver = selectedEnvironmentForConfig?.driver ?? lowTrustPreflightEnvironmentDriver;
  let providerFresh: PluginFreshWorkspace | undefined;
  let previousProviderWorkspaceId: string | null = null;
  let previousProviderBindingRevision = 0;
  if (input.task.freshWorkspace?.mode === "fresh_isolated_workspace" && !controllerOnly && issueId) {
    const [task] = await db.select({ workspaceId: issues.executionWorkspaceId, revision: issues.workspaceBindingRevision }).from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, agent.companyId)));
    previousProviderWorkspaceId = task?.workspaceId ?? null;
    previousProviderBindingRevision = task?.revision ?? 0;
    const [previous] = previousProviderWorkspaceId ? await db.select().from(executionWorkspacesTable)
      .where(and(eq(executionWorkspacesTable.id, previousProviderWorkspaceId), eq(executionWorkspacesTable.companyId, agent.companyId))) : [];
    if (pluginTaskWorkspace || previous?.providerType === "plugin" ||
        (resolvedWorkspace.workspaceId && projectExecutionWorkspacePolicy?.storageProviderPluginId)) {
      const saved = freshWorkspaceSchema.safeParse(previous?.metadata?.workspaceProviderFresh ?? previous?.metadata?.runnerTaskFreshWorkspace);
      providerFresh = saved.success && saved.data.attemptId === input.task.freshWorkspace.retryIntentId ? saved.data :
        await stageProviderFreshWorkspace({ db, companyId: agent.companyId, issueId,
          attemptId: input.task.freshWorkspace.retryIntentId, sourceRunId: input.task.freshWorkspace.sourceRunId,
          previousWorkspaceId: previousProviderWorkspaceId });
    }
  }
  const assertAllowedEnvironment = (environment: Environment) => {
    if (adapterStartsNoHostProcess(agent.adapterType)) return;
    const allowlistDecision = evaluateExecutionAllowlist(executionPolicy, {
      driver: environment.driver,
      provider:
        typeof environment.config?.provider === "string"
          ? environment.config.provider
          : null,
    });
    if (!allowlistDecision.allowed) {
      logger.error(
        {
          runId: run.id,
          issueId,
          agentId: agent.id,
          environmentId: environment.id,
          deniedDriver: allowlistDecision.deniedDriver,
          deniedProvider: allowlistDecision.deniedProvider,
        },
        "Execution allowlist denied the resolved environment; failing run",
      );
      throw new Error(allowlistDecision.reason);
    }
  };
  const refused = parseObject(context.retryWorkspaceRefusal);
  const refusedWorkspaceId = fresh && input.task.freshWorkspace?.mode === "fresh_isolated_workspace" &&
    refused.intentId === input.task.freshWorkspace.retryIntentId && typeof refused.workspaceId === "string"
    ? refused.workspaceId : undefined;
  const priorVerificationLease = refusedWorkspaceId && selectedEnvironmentForConfig && typeof refused.leaseId === "string"
    ? (await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.id, refused.leaseId), eq(environmentLeases.companyId, agent.companyId), eq(environmentLeases.heartbeatRunId, run.id),
        eq(environmentLeases.environmentId, selectedEnvironmentForConfig.id), eq(environmentLeases.executionWorkspaceId, refusedWorkspaceId),
      )))[0] : undefined;
  if (refusedWorkspaceId && typeof refused.leaseId === "string" && !priorVerificationLease)
    throw new Error("Workspace verification lease changed");
  const releaseVerificationLease = async (leaseId: string) => {
    await controllerLease.assertOwned();
    await envOrchestrator.releaseForRun({ companyId: agent.companyId, agentId: agent.id, heartbeatRunId: run.id });
    const [lease] = await db.select({ status: environmentLeases.status, releasedAt: environmentLeases.releasedAt,
      cleanupStatus: environmentLeases.cleanupStatus }).from(environmentLeases).where(and(
      eq(environmentLeases.id, leaseId), eq(environmentLeases.companyId, agent.companyId), eq(environmentLeases.heartbeatRunId, run.id)));
    if (!lease?.releasedAt || !["released", "expired"].includes(lease.status) || lease.cleanupStatus !== "success")
      throw new Error("Workspace verification lease cleanup is pending");
  };
  if (priorVerificationLease && (!priorVerificationLease.releasedAt || priorVerificationLease.cleanupStatus !== "success"))
    await releaseVerificationLease(priorVerificationLease.id);
  const retryCandidate = input.task.retryWorkspaceCandidate;
  const environmentAcquisitionInput = (
    persistedExecutionWorkspace: Parameters<typeof envOrchestrator.acquireForRun>[0]["persistedExecutionWorkspace"],
    projectId: string | null,
    additionalWorkspaces: { projectId?: string | null }[] | undefined,
    verifiedAccessProof?: import("../environment-run-orchestrator.js").VerifiedEnvironmentAccessProof | null,
  ) => ({
    companyId: agent.companyId,
    selectedEnvironmentId: selectedEnvironmentId ?? localEnvironment.id,
    localEnvironmentId: localEnvironment.id,
    adapterType: agent.adapterType,
    adapterConfig: parseObject(agent.adapterConfig),
    admittedLifecycleMode: persistedNativeExecutionInput?.session.lifecyclePolicy.mode,
    managedAiCredentialIdentity: input.config.managedAiCredentialIdentity,
    runnerTaskResumeSessionId: input.config.runnerTaskResumeSessionId,
    runnerTaskProjectIds: controllerOnly ? [] : [...new Set([projectId, ...resolvedWorkspace.runnerTaskProjectIds ?? [],
      ...(additionalWorkspaces ?? []).map(workspace => workspace.projectId)]
      .filter((id): id is string => Boolean(id)))],
    recoverPluginTask: !priorVerificationLease && !portablePreparationLeaseId &&
      !(retryCandidate && restartRecovery?.kind === "bootstrap_incomplete") &&
      (restartRecovery?.kind === "resume_dead_runner" || restartRecovery?.kind === "bootstrap_incomplete" ||
        (Boolean(runOptions.nativeLeaseOwner) && !restartRecovery)),
    issueId: issueId ?? null,
    heartbeatRunId: run.id,
    agentId: agent.id,
    actingUserId: responsibleUserId ?? null,
    persistedExecutionWorkspace,
    preloadedEnvironment:
      selectedEnvironmentId &&
      selectedEnvironmentId !== localEnvironment.id &&
      selectedEnvironmentForConfig &&
      selectedEnvironmentForConfig.id === selectedEnvironmentId &&
      selectedEnvironmentForConfig.status === "active"
        ? selectedEnvironmentForConfig
        : null,
    ...(verifiedAccessProof ? { verifiedAccessProof } : {}),
    censorUsernameInLogs: resolvedInstanceSettings.general.censorUsernameInLogs,
    ...(input.deferEnvironmentActivityLogToRunSettlement ? { deferActivityLog: true } : {}),
    ...(input.onWarmAttachedResumeRpc
      ? { onWarmAttachedResumeRpc: input.onWarmAttachedResumeRpc }
      : {}),
    ...(input.environment.preloadedPluginLeaseRows
      ? { preloadedPluginLeaseRows: input.environment.preloadedPluginLeaseRows }
      : {}),
    ...(priorVerificationLease && persistedExecutionWorkspace && persistedExecutionWorkspace.id !== refusedWorkspaceId
      ? { replacementWorkspaceCreation: persistedExecutionWorkspace.id } : {}),
    executionWorkspaceSettings: environmentExecutionWorkspaceSettings,
  });
  const pluginRecovery = restartRecovery?.kind === "reattach_remote_runner" && restartRecovery.remote.kind === "plugin_task"
    ? restartRecovery.remote : portablePreparationLeaseId && portablePreparationLeaseId !== priorVerificationLease?.id
      ? { kind: "plugin_task" as const, leaseId: portablePreparationLeaseId, preparation: true as const } : undefined;
  let workspaceAcquisition: Awaited<ReturnType<typeof envOrchestrator.acquireForRun>> | undefined;
  let workspaceAcquireStartedAtMs: number | undefined;
  let notifiedBeforeEnvironmentAcquire = false;
  const notifyBeforeEnvironmentAcquireOnce = (startedAtMs: number) => {
    if (notifiedBeforeEnvironmentAcquire) return;
    notifiedBeforeEnvironmentAcquire = true;
    input.onBeforeEnvironmentAcquire?.({
      runId: run.id,
      environmentAcquireStartedAtMs: startedAtMs,
    });
  };
  let ensureTaskWorkspace: ((taskId: string, assertOwned: () => void) => Promise<void> | undefined) | undefined;
  const acquireTaskLease: NonNullable<Parameters<typeof preparePluginWorkspace>[2]["acquireTaskLease"]> = async workspace => {
    if (workspaceAcquisition) {
      const { environment, lease } = workspaceAcquisition;
      if (lease.executionWorkspaceId !== workspace.id || typeof lease.metadata?.driverKey !== "string" || !lease.providerLeaseId)
        throw new Error("Workspace placement changed");
      return { leaseId: lease.id, taskLease: { environmentId: environment.id, driverKey: lease.metadata.driverKey, providerLeaseId: lease.providerLeaseId } };
    }
    if (!selectedEnvironmentForConfig) throw new Error("Workspace placement is unavailable");
    assertAllowedEnvironment(selectedEnvironmentForConfig);
    await controllerLease.assertOwned();
    input.signal?.throwIfAborted();
    workspaceAcquireStartedAtMs = Date.now();
    notifyBeforeEnvironmentAcquireOnce(workspaceAcquireStartedAtMs);
    if (restartRecovery?.kind === "reattach_remote_runner" && restartRecovery.runId !== run.id)
      throw remoteRecoveryLeaseMismatch("workspace_preparation", "run_id");
    const acquisition = await timeWorkspace("workspace_environment_acquire", async () => {
      const verifiedAccessProof = input.environment.preverifiedAccessPromise
        ? await input.environment.preverifiedAccessPromise.catch(() => null)
        : null;
      return envOrchestrator.acquireForRun({
        ...environmentAcquisitionInput(
          workspace,
          resolvedWorkspace.projectId,
          resolvedWorkspace.additionalWorkspaces,
          verifiedAccessProof,
        ),
        ...(pluginRecovery ? { reattachRemoteLease: pluginRecovery } : {}),
      });
    });
    await controllerLease.assertOwned();
    if (retryCandidate) {
      const metadata = acquisition.lease.metadata;
      if (metadata?.runnerTaskDispatched === true || metadata?.runnerTaskIdentity ||
          metadata?.runnerTaskStartup || metadata?.runnerTaskStartupCleanup || metadata?.runnerTaskRetiring === true)
        throw new Error("Workspace verification lease already started execution");
      workspaceAcquisition = acquisition;
      return acquireTaskLease(workspace);
    }
    const placement = await envOrchestrator.confirmWorkspaceTaskPlacement(acquisition, {
      companyId: agent.companyId, environmentId: selectedEnvironmentForConfig.id, workspaceId: workspace.id, signal: input.signal,
    });
    await controllerLease.assertOwned();
    workspaceAcquisition = placement.acquisition;
    return { leaseId: placement.acquisition.lease.id, taskLease: placement.taskLease };
  };
  const pluginPrepareInput: Parameters<typeof preparePluginWorkspace>[2] = {
    companyId: agent.companyId, projectId: resolvedWorkspace.projectId, projectWorkspaceId: resolvedWorkspace.workspaceId,
    issueId, runId: run.id, agentId: agent.id, responsibleUserId,
    existingWorkspaceId: providerFresh
      ? providerFresh.previousWorkspaceId
      : detachedWorkspaceId || retiredRemoteWorkspace
        ? null
        : reusableExistingExecutionWorkspace?.id ?? issueRef?.executionWorkspaceId ?? null,
    ...(providerFresh ? { fresh: providerFresh, expectedBindingRevision: previousProviderBindingRevision } : {}),
    selectedProviderPluginId: projectExecutionWorkspacePolicy?.storageProviderPluginId ?? null,
    environment: selectedEnvironmentForConfig,
    bindIssueWorkspace: !preserveIssueWorkspaceBinding,
    acquireTaskLease,
    onTaskPrepared: ensure => { ensureTaskWorkspace = ensure; },
    mode: requestedExecutionWorkspaceMode,
    strategy: useIsolatedTaskDirectory && !remoteAuthority
      ? "project_primary"
      : resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, mergedConfig),
    branchMode: typeof parseObject(mergedConfig.workspaceStrategy).existingBranch === "string" ? "existing" : "create",
    branchName: typeof parseObject(mergedConfig.workspaceStrategy).existingBranch === "string"
      ? String(parseObject(mergedConfig.workspaceStrategy).existingBranch)
      : resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, mergedConfig) === "git_worktree" ? sanitizeBranchName(renderWorkspaceTemplate(String(parseObject(mergedConfig.workspaceStrategy).branchTemplate ?? "{{issue.identifier}}-{{slug}}"), {
        issue: issueRef, agent, projectId: resolvedWorkspace.projectId, repoRef: resolvedWorkspace.repoRef,
      })) : null,
    baseRef: typeof parseObject(mergedConfig.workspaceStrategy).baseRef === "string"
      ? String(parseObject(mergedConfig.workspaceStrategy).baseRef) : null,
  };
  if (retryCandidate && !controllerOnly && !remoteAuthority) {
    const verified = await timeWorkspace("workspace_verification", () => preparePluginWorkspace(db, input.services.workspaceWorkers, {
      ...pluginPrepareInput,
      existingWorkspaceId: retryCandidate.workspaceId,
      verifyExisting: true,
      assertOwned: () => input.signal?.throwIfAborted(),
      onTaskPrepared: undefined,
    })).catch(error => {
      const failure = findWorkspaceProviderFailure(error);
      if (failure?.reason !== "binding_mismatch" && failure?.reason !== "unsupported_operation") throw error;
      return null;
    });
    await controllerLease.assertOwned();
    if (!verified) {
      const refusal = { intentId: retryCandidate.retryIntentId, workspaceId: retryCandidate.workspaceId,
        leaseId: workspaceAcquisition?.lease.id ?? null };
      const [saved] = await db.update(heartbeatRuns).set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)
        || ${JSON.stringify({ retryWorkspaceRefusal: refusal })}::jsonb` })
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.status, "running")))
        .returning({ id: heartbeatRuns.id });
      if (!saved) throw new Error("Workspace verification lost run ownership");
      context.retryWorkspaceRefusal = refusal;
      if (workspaceAcquisition) await releaseVerificationLease(workspaceAcquisition.lease.id);
      throw new RetryWorkspaceRefused();
    }
    await recordVerifiedRetryWorkspace(db, run, issueId!, retryCandidate, context);
    if (workspaceAcquisition && selectedEnvironmentForConfig) {
      const providerLeaseId = workspaceAcquisition.lease.providerLeaseId;
      const placement = await envOrchestrator.confirmWorkspaceTaskPlacement(workspaceAcquisition, {
        companyId: agent.companyId, environmentId: selectedEnvironmentForConfig.id, workspaceId: retryCandidate.workspaceId, signal: input.signal,
      });
      if (placement.acquisition.lease.providerLeaseId !== providerLeaseId)
        throw new Error("Workspace placement changed after verification");
      workspaceAcquisition = placement.acquisition;
    }
  }
  const rawHostExecutionWorkspaceConfig = controllerOnly ? {} :
    (fresh || useIsolatedTaskDirectory || replacesUnusedFolder || keepsOwnTaskFolder) && !remoteAuthority
      ? { ...mergedConfig, workspaceStrategy: { type: "project_primary" } }
      : mergedConfig;
  const executionWorkspaceBase = {
    baseCwd: resolvedWorkspace.cwd,
    source: resolvedWorkspace.source,
    projectId: resolvedWorkspace.projectId,
    workspaceId: resolvedWorkspace.workspaceId,
    repoUrl: resolvedWorkspace.repoUrl,
    repoRef: resolvedWorkspace.repoRef,
    additionalWorkspaces: resolvedWorkspace.additionalWorkspaces,
  } satisfies ExecutionWorkspaceInput;
  const latestWorkspaceStrategyType = resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, rawHostExecutionWorkspaceConfig);
  const selectedEnvironmentConfigForFingerprint = parseObject(
    selectedEnvironmentForConfig?.config,
  );
  const workspaceEnvironmentFingerprint = selectedEnvironmentForConfig
    ? {
        selectionSource: environmentResolution.source,
        selectedEnvironmentId,
        driver: selectedEnvironmentForConfig.driver,
        provider: readNonEmptyString(
          selectedEnvironmentConfigForFingerprint.provider,
        ),
        config: selectedEnvironmentForConfig.config,
        configRevisionAt:
          selectedEnvironmentForConfig.updatedAt instanceof Date
            ? selectedEnvironmentForConfig.updatedAt.toISOString()
            : (selectedEnvironmentForConfig.updatedAt ?? null),
        executionPolicy,
      }
    : null;
  const workspaceRealizationFingerprint = {
    environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
    environmentProvider: readNonEmptyString(
      selectedEnvironmentConfigForFingerprint.provider,
    ),
    trustPreset: trustPreset.kind,
    lowTrustSandboxDriver: lowTrustPreflightEnvironmentDriver,
  };
  const workspaceFreshnessSource = resolvedWorkspace.freshnessSource ?? executionWorkspaceBase;
  const pluginHostExecutionWorkspaceConfig = controllerOnly ? {} :
    stripHostWorkspaceProvision({
      config: rawHostExecutionWorkspaceConfig,
      skipHostProvision: true,
    });
  const pluginWorkspaceStrategyForFingerprint = parseObject(
    pluginHostExecutionWorkspaceConfig.workspaceStrategy,
  );
  const pluginWorkspaceStrategyFingerprintValue =
    Object.keys(pluginWorkspaceStrategyForFingerprint).length > 0
      ? pluginWorkspaceStrategyForFingerprint
      : null;
  const pluginLatestWorkspaceConfigMetadata =
    buildEffectiveRunWorkspaceConfigMetadata({
      mode: requestedExecutionWorkspaceMode,
      projectId: workspaceFreshnessSource.projectId,
      projectWorkspaceId: workspaceFreshnessSource.workspaceId,
      strategyType: latestWorkspaceStrategyType,
      workspaceStrategy: pluginWorkspaceStrategyFingerprintValue,
      repoUrl: workspaceFreshnessSource.repoUrl,
      repoRef:
        readNonEmptyString(pluginWorkspaceStrategyForFingerprint.baseRef) ??
        workspaceFreshnessSource.repoRef,
      configSnapshot,
      environment: workspaceEnvironmentFingerprint,
      realization: workspaceRealizationFingerprint,
      secretManifest,
    });
  const pluginInferredExistingWorkspaceConfigMetadata =
    reusableExistingExecutionWorkspace
      ? buildEffectiveRunWorkspaceConfigMetadata({
          mode: issueExecutionWorkspaceModeForPersistedWorkspace(
            reusableExistingExecutionWorkspace.mode,
          ),
          projectId: reusableExistingExecutionWorkspace.projectId,
          projectWorkspaceId:
            reusableExistingExecutionWorkspace.projectWorkspaceId,
          strategyType: reusableExistingExecutionWorkspace.strategyType,
          workspaceStrategy: pluginWorkspaceStrategyFingerprintValue
            ? {
                ...pluginWorkspaceStrategyFingerprintValue,
                type: reusableExistingExecutionWorkspace.strategyType,
                ...(reusableExistingExecutionWorkspace.baseRef
                  ? { baseRef: reusableExistingExecutionWorkspace.baseRef }
                  : {}),
              }
            : { type: reusableExistingExecutionWorkspace.strategyType },
          repoUrl: reusableExistingExecutionWorkspace.repoUrl,
          repoRef: reusableExistingExecutionWorkspace.baseRef,
          configSnapshot: reusableExistingExecutionWorkspace.config,
          environment: workspaceEnvironmentFingerprint,
          realization: workspaceRealizationFingerprint,
          secretManifest,
          evaluatedAt: pluginLatestWorkspaceConfigMetadata.evaluatedAt,
        })
      : null;
  const pluginWorkspaceConfigFreshness = resolveExecutionWorkspaceConfigFreshness({
    hasExistingWorkspace:
      requestedShouldReuseExisting &&
      Boolean(reusableExistingExecutionWorkspace),
    existingWorkspaceMetadata:
      reusableExistingExecutionWorkspace?.metadata ?? null,
    inferredMetadata: pluginInferredExistingWorkspaceConfigMetadata,
    nextMetadata: pluginLatestWorkspaceConfigMetadata,
    providerOwnedStorage: true,
  });
  const pluginWorkspaceReusePolicy =
    resolveExecutionWorkspaceReuseProvisioningPolicy({
      requestedShouldReuseExisting,
      workspaceConfigFreshness: pluginWorkspaceConfigFreshness,
    });
  const knownExistingForPluginCheck =
    !pluginPrepareInput.fresh && pluginPrepareInput.existingWorkspaceId
      ? [reusableExistingExecutionWorkspace, existingExecutionWorkspace].find(
          (candidate) => candidate?.id === pluginPrepareInput.existingWorkspaceId,
        ) ?? null
      : null;
  const skipNonPluginWorkspacePrepare =
    Boolean(
      knownExistingForPluginCheck &&
      knownExistingForPluginCheck.providerType !== "plugin" &&
      !readWorkspaceProviderBinding(knownExistingForPluginCheck.metadata) &&
      !knownExistingForPluginCheck.metadata?.workspaceProviderOwner,
    ) ||
    Boolean(
      !pluginPrepareInput.existingWorkspaceId &&
      !pluginPrepareInput.fresh &&
      (!pluginPrepareInput.projectId || !pluginPrepareInput.projectWorkspaceId),
    );
  const canSkipMountedLiveWarmPluginPrepare = Boolean(
    mountedLiveWarmPluginBinding &&
      reusableExistingExecutionWorkspace &&
      pluginWorkspaceConfigFreshness.action === "reuse" &&
      !resolvedWorkspace.unusedSavedFolder &&
      !fresh &&
      (reusableExistingExecutionWorkspace.branchName ?? null) ===
        (pluginPrepareInput.branchName ?? reusableExistingExecutionWorkspace.branchName ?? null),
  );
  const pluginPrepared = controllerOnly || remoteAuthority || skipNonPluginWorkspacePrepare
    ? null
    : canSkipMountedLiveWarmPluginPrepare && reusableExistingExecutionWorkspace
      ? ({
          ...reusableExistingExecutionWorkspace,
          strategyType: reusableExistingExecutionWorkspace.strategyType,
        } as unknown as NonNullable<Awaited<ReturnType<typeof preparePluginWorkspace>>>)
      : await timeWorkspace("workspace_plugin_prepare", () => preparePluginWorkspace(db, input.services.workspaceWorkers, {
    ...pluginPrepareInput,
    ...(!resolvedWorkspace.unusedSavedFolder && !fresh
      ? {
          mergeMetadata: (prepared) => {
            const baseMetadata = mergeExecutionWorkspaceMetadataForPersistence({
              existingMetadata:
                pluginWorkspaceReusePolicy.shouldRestoreExistingWorkspace
                  ? (reusableExistingExecutionWorkspace?.metadata ?? null)
                  : null,
              source: executionWorkspaceBase.source,
              createdByRuntime: false,
              strategyType: prepared.strategyType as "git_worktree" | "project_primary",
              configSnapshot,
              shouldReuseExisting:
                pluginWorkspaceReusePolicy.shouldRestoreExistingWorkspace,
              shouldRefreshConfigSnapshot:
                pluginWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
              workspaceConfigMetadata:
                pluginWorkspaceReusePolicy.shouldPersistLatestWorkspaceConfigMetadata
                  ? pluginLatestWorkspaceConfigMetadata
                  : null,
              baseRef: executionWorkspaceBase.repoRef,
              baseRefSha: (prepared.metadata?.workspaceProviderBaseSha as string | null) ?? null,
            });
            const fingerprint = baseMetadata?.[WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY];
            const instanceRoot =
              pluginWorkspaceReusePolicy.shouldRestoreExistingWorkspace &&
              typeof reusableExistingExecutionWorkspace?.metadata?.[
                WORKTREE_INSTANCE_ROOT_METADATA_KEY
              ] === "string"
                ? reusableExistingExecutionWorkspace.metadata[
                    WORKTREE_INSTANCE_ROOT_METADATA_KEY
                  ]
                : null;
            return {
              ...baseMetadata,
              ...(prepared.metadata ?? {}),
              ...(fingerprint !== undefined
                ? { [WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY]: fingerprint }
                : {}),
              [CONTROLLER_PROVISION_COPY_ONLY]: true,
              ...(instanceRoot ? { [WORKTREE_INSTANCE_ROOT_METADATA_KEY]: instanceRoot } : {}),
            };
          },
        }
      : {}),
  }));

  if (pluginTaskWorkspace && !pluginPrepared && !controllerOnly && !remoteAuthority && !detachedCrossStorageReview
    && selectedEnvironmentForConfig && !projectExecutionWorkspacePolicy?.storageProviderPluginId
    && resolvedWorkspace.projectId && resolvedWorkspace.workspaceId) {
    const coreStorageCheck = evaluateProjectStorageEnvironment({
      storageProviderPluginId: null,
      providers: await listProjectWorkspaceProviders(db, agent.companyId),
      environment: selectedEnvironmentForConfig,
      adapterType: agent.adapterType,
      guidance: "Use an agent in a compatible environment, or choose a workspace source from a project for this environment.",
    });
    if (!coreStorageCheck.compatible) {
      throw projectStorageEnvironmentIncompleteFailure({
        message: coreStorageCheck.error.message,
        projectId: resolvedWorkspace.projectId,
        storageProviderPluginId: null,
        environmentId: selectedEnvironmentForConfig.id,
      });
    }
  }

  const freshTaskReservationId = providerFresh && pluginTaskWorkspace && !pluginPrepared && issueId
    ? await reserveFreshPluginTaskWorkspace({ db, companyId: agent.companyId, issueId, runId: run.id, agentId: agent.id,
        fresh: providerFresh, responsibleUserId, expectedBindingRevision: previousProviderBindingRevision, owner: taskWorkspaceOwner!,
        source: { projectId: resolvedWorkspace.projectId, projectWorkspaceId: resolvedWorkspace.workspaceId,
          repoUrl: resolvedWorkspace.repoUrl, baseRef: resolvedWorkspace.repoRef } }) : null;
  const freshTaskReservation = freshTaskReservationId ? await executionWorkspacesSvc.getStoredById(agent.companyId, freshTaskReservationId) : null;
  if (pluginTaskWorkspace && !pluginPrepared && latestWorkspaceStrategyType === "git_worktree") {
    throw new WorkspaceValidationFailure("The selected plugin environment does not support Core Git worktree preparation.",
      { reason: "plugin_workspace_strategy_unsupported" });
  }
  let copyOnlyProvisioning = true;
  if (!pluginPrepared && !remoteAuthority) {
    const [provisionPolicyResult, baseValidationResult] = await Promise.allSettled([
      timeWorkspace("workspace_provision_policy", () => workspaceRequiresCopyOnlyProvisioning(db, {
        companyId: agent.companyId,
        task: issueRef ? { ...issueRef, workspaceSelection: effectiveWorkspaceSelection } : null,
        sourceProjectId: resolvedWorkspace.projectId,
        sourceWorkspaceId: resolvedWorkspace.workspaceId,
        boundWorkspace: reusableExistingExecutionWorkspace ?? existingExecutionWorkspace,
      })),
      timeWorkspace("workspace_base_validation", () => assertGitWorktreeBaseWorkspaceReady({
        requestedExecutionWorkspaceMode,
        config: rawHostExecutionWorkspaceConfig,
        issue: issueRef,
        base: executionWorkspaceBase,
        anchor: {
          baseCwdFallback: resolvedWorkspace.baseCwdFallback,
          materializationFailures: resolvedWorkspace.materializationFailures,
          localPathOnlyWorkspace: resolvedWorkspace.localPathOnlyWorkspace,
        },
      })),
    ]);
    if (provisionPolicyResult.status === "rejected") throw provisionPolicyResult.reason;
    if (baseValidationResult.status === "rejected") throw baseValidationResult.reason;
    copyOnlyProvisioning = provisionPolicyResult.value;
  }
  const skipHostProvision = copyOnlyProvisioning || hostProvisionDriver === "sandbox" || hostProvisionDriver === "ssh" || hostProvisionDriver === "plugin";
  const hostExecutionWorkspaceConfig = pluginPrepared
    ? pluginHostExecutionWorkspaceConfig
    : controllerOnly ? {} :
      stripHostWorkspaceProvision({
        config: rawHostExecutionWorkspaceConfig,
        skipHostProvision,
      });
  const workspaceStrategyForFingerprint = parseObject(
    hostExecutionWorkspaceConfig.workspaceStrategy,
  );
  const workspaceStrategyFingerprintValue =
    Object.keys(workspaceStrategyForFingerprint).length > 0
      ? workspaceStrategyForFingerprint
      : null;
  const latestWorkspaceConfigMetadata = pluginPrepared
    ? pluginLatestWorkspaceConfigMetadata
    : buildEffectiveRunWorkspaceConfigMetadata({
        mode: requestedExecutionWorkspaceMode,
        projectId: workspaceFreshnessSource.projectId,
        projectWorkspaceId: workspaceFreshnessSource.workspaceId,
        strategyType: latestWorkspaceStrategyType,
        workspaceStrategy: workspaceStrategyFingerprintValue,
        repoUrl: workspaceFreshnessSource.repoUrl,
        repoRef:
          readNonEmptyString(workspaceStrategyForFingerprint.baseRef) ??
          workspaceFreshnessSource.repoRef,
        configSnapshot,
        environment: workspaceEnvironmentFingerprint,
        realization: workspaceRealizationFingerprint,
        secretManifest,
      });
  const inferredExistingWorkspaceConfigMetadata = pluginPrepared
    ? pluginInferredExistingWorkspaceConfigMetadata
    : reusableExistingExecutionWorkspace
      ? buildEffectiveRunWorkspaceConfigMetadata({
          mode: issueExecutionWorkspaceModeForPersistedWorkspace(
            reusableExistingExecutionWorkspace.mode,
          ),
          projectId: reusableExistingExecutionWorkspace.projectId,
          projectWorkspaceId:
            reusableExistingExecutionWorkspace.projectWorkspaceId,
          strategyType: reusableExistingExecutionWorkspace.strategyType,
          workspaceStrategy: workspaceStrategyFingerprintValue
            ? {
                ...workspaceStrategyFingerprintValue,
                type: reusableExistingExecutionWorkspace.strategyType,
                ...(reusableExistingExecutionWorkspace.baseRef
                  ? { baseRef: reusableExistingExecutionWorkspace.baseRef }
                  : {}),
              }
            : { type: reusableExistingExecutionWorkspace.strategyType },
          repoUrl: reusableExistingExecutionWorkspace.repoUrl,
          repoRef: reusableExistingExecutionWorkspace.baseRef,
          configSnapshot: reusableExistingExecutionWorkspace.config,
          environment: workspaceEnvironmentFingerprint,
          realization: workspaceRealizationFingerprint,
          secretManifest,
          evaluatedAt: latestWorkspaceConfigMetadata.evaluatedAt,
        })
      : null;
  const workspaceConfigFreshness = pluginPrepared
    ? pluginWorkspaceConfigFreshness
    : resolveExecutionWorkspaceConfigFreshness(
        {
          hasExistingWorkspace:
            requestedShouldReuseExisting &&
            Boolean(reusableExistingExecutionWorkspace),
          existingWorkspaceMetadata:
            reusableExistingExecutionWorkspace?.metadata ?? null,
          inferredMetadata: inferredExistingWorkspaceConfigMetadata,
          nextMetadata: latestWorkspaceConfigMetadata,
          providerOwnedStorage: pluginTaskWorkspace || remoteAuthority,
        },
      );
  const workspaceReuseProvisioningPolicy = pluginPrepared
    ? pluginWorkspaceReusePolicy
    : resolveExecutionWorkspaceReuseProvisioningPolicy({
        requestedShouldReuseExisting,
        workspaceConfigFreshness,
      });
  if (pluginTaskWorkspace && !pluginPrepared && workspaceReuseProvisioningPolicy.shouldRestoreExistingWorkspace
    && reusableExistingExecutionWorkspace?.strategyType === "git_worktree") {
    throw new WorkspaceValidationFailure("The selected plugin environment cannot reuse a Core Git worktree.",
      { reason: "plugin_workspace_strategy_unsupported" });
  }
  const workspaceOperationRecorder = workspaceOperationsSvc.createRecorder({
    companyId: agent.companyId,
    heartbeatRunId: run.id,
    executionWorkspaceId:
      workspaceReuseProvisioningPolicy.shouldRestoreExistingWorkspace
        ? workspaceReuseRequest.requestedExecutionWorkspaceId
        : null,
    issueId,
  });
  // The run-scoped provider resolves the active identity at each Git operation,
  // including base-ref refreshes, workspace realization, and restore.
  const workspaceGitAuthProvider = createGitRemoteAuthProvider(
    db,
    agent.companyId,
    {
      issueId,
      heartbeatRunId: run.id,
      responsibleUserId: run.responsibleUserId,
      agentId: agent.id,
      purpose: "workspace_prepare",
    },
  );
  if (freshNeedsSeed && issueId && !pluginPrepared && !pluginTaskWorkspace && !remoteAuthority) {
    await controllerLease.assertOwned();
    const verifySourceAccess = async () => {
      await assertTaskWorkspaceExecutionAccess(db, {
        type: "agent", source: "agent_jwt", companyId: agent.companyId,
        agentId: agent.id, runId: run.id,
        onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId,
      }, agent.companyId, { issueId });
    };
    const cwd = await materializeFreshWorkspaceSeed({
      companyId: agent.companyId, issueId, runId: run.id, sourceCwd: executionWorkspaceBase.baseCwd,
      repoUrl: executionWorkspaceBase.repoUrl,
      baseRef: readNonEmptyString(parseObject(mergedConfig.workspaceStrategy).baseRef) ?? executionWorkspaceBase.repoRef,
      beforeCopy: verifySourceAccess,
    });
    await verifySourceAccess();
    if (replacesUnusedFolder) await addRepositoryWhenFolderHasNone(cwd);
    executionWorkspaceBase.baseCwd = cwd;
    resolvedWorkspace.cwd = cwd;
    await controllerLease.assertOwned();
  }
  const {
    executionWorkspace,
    reusedExecutionWorkspace,
    policy: resolvedWorkspaceReusePolicy,
  } = pluginPrepared ? { executionWorkspace: { ...executionWorkspaceBase,
    providerBinding: readWorkspaceProviderBinding(pluginPrepared.metadata)!,
    strategy: pluginPrepared.strategyType as "git_worktree" | "project_primary",
    cwd: `/workspaces/${pluginPrepared.id}`, branchName: pluginPrepared.branchName, worktreePath: null,
    warnings: [], created: false, branchCreatedByRuntime: false,
    baseRefSha: pluginPrepared.metadata?.workspaceProviderBaseSha as string | null,
  } as RealizedExecutionWorkspace, reusedExecutionWorkspace: Boolean(reusableExistingExecutionWorkspace), policy: workspaceReuseProvisioningPolicy }
    : controllerOnly || pluginTaskWorkspace || remoteAuthority ? { executionWorkspace: { ...executionWorkspaceBase, strategy: pluginTaskWorkspace || remoteAuthority ? latestWorkspaceStrategyType : "project_primary" as const, cwd: freshTaskReservation?.cwd ?? resolvedWorkspace.cwd, branchName: remoteSourceState.value?.source.kind === "git" ? remoteSourceState.value!.source.branchName ?? null : null, worktreePath: null, warnings: [], created: false, branchCreatedByRuntime: false } as RealizedExecutionWorkspace, reusedExecutionWorkspace: (pluginTaskWorkspace || remoteAuthority) && workspaceReuseProvisioningPolicy.shouldRestoreExistingWorkspace && Boolean(reusableExistingExecutionWorkspace), policy: workspaceReuseProvisioningPolicy } : await timeWorkspace("workspace_provision", () => provisionExecutionWorkspaceForFreshnessDecision<RealizedExecutionWorkspace>(
    {
      requestedShouldReuseExisting,
      existingExecutionWorkspaceId:
        workspaceReuseRequest.requestedExecutionWorkspaceId,
      issueRef,
      runId: run.id,
      workspaceConfigFreshness,
      restoreExistingWorkspace: reusableExistingExecutionWorkspace
        ? () =>
            ensurePersistedExecutionWorkspaceAvailable({
              prepareRestoredLocalSource: issueId ? sourceCwd => executionWorkspacesSvc.prepareConfiguredRepositoryCopy({
                companyId: agent.companyId, issueId, workspaceId: reusableExistingExecutionWorkspace.id,
                cwd: reusableExistingExecutionWorkspace.cwd!, agentId: agent.id, runId: run.id, sourceCwd,
              }) : undefined,
              skipHostProvision,
              finishingAdmittedRun,
              db,
              base: executionWorkspaceBase,
              workspace: {
                id: reusableExistingExecutionWorkspace.id,
                mode: reusableExistingExecutionWorkspace.mode,
                strategyType:
                  reusableExistingExecutionWorkspace.strategyType,
                cwd: reusableExistingExecutionWorkspace.cwd,
                providerRef: reusableExistingExecutionWorkspace.providerRef,
                projectId: reusableExistingExecutionWorkspace.projectId,
                projectWorkspaceId:
                  reusableExistingExecutionWorkspace.projectWorkspaceId,
                repoUrl: reusableExistingExecutionWorkspace.repoUrl,
                baseRef: reusableExistingExecutionWorkspace.baseRef,
                branchName: reusableExistingExecutionWorkspace.branchName,
                metadata:
                  reusableExistingExecutionWorkspace.metadata as Record<
                    string,
                    unknown
                  > | null,
                config: {
                  provisionCommand:
                    configSnapshot?.provisionCommand ??
                    reusableExistingExecutionWorkspace.config
                      ?.provisionCommand ??
                    projectExecutionWorkspacePolicy?.workspaceStrategy
                      ?.provisionCommand ??
                    null,
                  runtimeProvisionCommand:
                    configSnapshot?.runtimeProvisionCommand ??
                    reusableExistingExecutionWorkspace.config
                      ?.runtimeProvisionCommand ??
                    projectExecutionWorkspacePolicy?.workspaceStrategy
                      ?.runtimeProvisionCommand ??
                    null,
                },
              },
              issue: issueRef,
              agent: {
                id: agent.id,
                name: agent.name,
                companyId: agent.companyId,
              },
              heartbeatRunId: run.id,
              enableWorkspaceBranchReconcileForward:
                resolvedInstanceSettings.experimental
                  .enableWorkspaceBranchReconcileForward,
              enableWorkspaceDirtyQuarantineRepair:
                resolvedInstanceSettings.experimental
                  .enableWorkspaceDirtyQuarantineRepair,
              recorder: workspaceOperationRecorder,
              resolveGitAuth: workspaceGitAuthProvider,
            })
        : null,
      realizeWorkspace: () =>
        realizeExecutionWorkspace({
          skipHostProvision,
          db,
          base: executionWorkspaceBase,
          config: hostExecutionWorkspaceConfig,
          issue: issueRef,
          agent: {
            id: agent.id,
            name: agent.name,
            companyId: agent.companyId,
          },
          recordedBranchOwnership:
            existingExecutionWorkspace?.status !== "archived" &&
            existingExecutionWorkspace?.branchName
              ? {
                  branchName: existingExecutionWorkspace.branchName,
                  createdByRuntime: isRuntimeOwnedGitBranch(
                    existingExecutionWorkspace.metadata,
                  ),
                }
              : null,
          heartbeatRunId: run.id,
          enableWorkspaceBranchReconcileForward:
            resolvedInstanceSettings.experimental
              .enableWorkspaceBranchReconcileForward,
          enableWorkspaceDirtyQuarantineRepair:
            resolvedInstanceSettings.experimental
              .enableWorkspaceDirtyQuarantineRepair,
          recorder: workspaceOperationRecorder,
          resolveGitAuth: workspaceGitAuthProvider,
        }),
    },
  ));
  if (!remoteAuthority && input.task.freshWorkspace?.mode === "fresh_isolated_workspace" && issueId) {
    const recoveredFiles = providerFresh ? providerFresh.recoverySnapshots.map(snapshot => ({
      operationId: snapshot.operationId, sourceRunId: snapshot.sourceRunId,
      path: `.paperclip-recovered/${snapshot.operationId}`,
    })) : (await attachPreservedWorkspaceSnapshots({ db, companyId: agent.companyId,
      issueId, sourceRunIds: [input.task.freshWorkspace.sourceRunId], cwd: executionWorkspace.cwd }))
      .map(snapshot => ({ ...snapshot, path: path.relative(executionWorkspace.cwd, snapshot.path) }));
    context.recoveredWorkspaceFiles = recoveredFiles;
    // R2: never drop the previous attempt's files silently. Its directory stays
    // as it was; tell the agent where it is and what it had changed.
    const priorWorkspace = providerFresh ? null : await describeRetainedPriorWorkspace(db, { companyId: agent.companyId,
      issueId, sourceRunId: input.task.freshWorkspace.sourceRunId, successorRunId: run.id, freshCwd: executionWorkspace.cwd });
    if (priorWorkspace) context.priorWorkspace = priorWorkspace;
    const continuation = context.executionContinuation as import("@paperclipai/shared").ExecutionContinuationEnvelope | null;
    if (continuation) {
      continuation.recoveredFiles = recoveredFiles;
      if (priorWorkspace) continuation.priorWorkspace = priorWorkspace;
      // The wake was assembled before filesystem preparation. Update that same
      // server-authored envelope so every adapter receives the verified paths.
      const wake = context.paperclipWake as Record<string, unknown> | undefined;
      if (wake) wake.executionContinuation = continuation;
    }
  }
  const resolvedProjectId =
    reusableExistingExecutionWorkspace
      ? reusableExistingExecutionWorkspace.projectId
      : executionWorkspace.projectId;
  const resolvedProjectWorkspaceId =
    resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace && reusableExistingExecutionWorkspace?.strategyType === "git_worktree"
      ? reusableExistingExecutionWorkspace.projectWorkspaceId
      : controllerOnly ? null : issueRef?.projectWorkspaceId ?? resolvedWorkspace.workspaceId ?? null;
  let persistedExecutionWorkspace: ExecutionWorkspace | null = null;
  let issueExecutionWorkspaceIdForRun =
    issueRef?.executionWorkspaceId ?? null;
  let issueProjectWorkspaceIdForRun = issueRef?.projectWorkspaceId ?? null;
  let issueExecutionWorkspacePreferenceForRun =
    issueRef?.executionWorkspacePreference ?? null;
  let issueExecutionWorkspaceModeForRun =
    issueExecutionWorkspaceSettings?.mode ?? null;
  const warmReusableExecutionWorkspace =
    selectedEnvironmentForConfig?.driver === "sandbox" &&
    selectedEnvironmentConfigForFingerprint.reuseLease === true &&
    selectedEnvironmentConfigForFingerprint.runnerLifecycleMode === "warm";
  // Native provider checkpoints bind to the workspace row, including ordinary
  // local shared workspaces. Persist that binding independently of the opt-in
  // isolated-workspace UI, just as warm sandbox continuity already does.
  const nativeSharedWorkspace = agent.adapterType === "paperclip_runner" &&
    requestedExecutionWorkspaceMode === "shared_workspace";
  const bindIssueToPersistedExecutionWorkspace = async (
    workspace: ExecutionWorkspace | null,
  ) => {
    if (
      controllerOnly || !issueId || !workspace || nativeRecoveryExecutionWorkspaceId ||
      preserveIssueWorkspaceBinding ||
      (detachedWorkspaceId && !input.task.wasIssueAssignee)
    ) {
      return;
    }
    const nextIssueWorkspaceMode =
      issueExecutionWorkspaceModeForPersistedWorkspace(workspace.mode) ??
      "agent_default";
    const shouldSwitchIssueToExistingWorkspace =
      issueRef?.executionWorkspacePreference === "reuse_existing" ||
      requestedExecutionWorkspaceMode === "isolated_workspace" ||
      requestedExecutionWorkspaceMode === "operator_branch" ||
      warmReusableExecutionWorkspace || nativeSharedWorkspace || Boolean(issueId);
    const nextIssuePatch: TaskWorkspaceBindingPatch = {};
    if (issueExecutionWorkspaceIdForRun !== workspace.id) {
      nextIssuePatch.executionWorkspaceId = workspace.id;
    }
    if (
      resolvedProjectWorkspaceId &&
      issueProjectWorkspaceIdForRun !== resolvedProjectWorkspaceId
    ) {
      nextIssuePatch.projectWorkspaceId = resolvedProjectWorkspaceId;
    }
    if (
      shouldSwitchIssueToExistingWorkspace &&
      (issueExecutionWorkspacePreferenceForRun !== "reuse_existing" ||
        issueExecutionWorkspaceModeForRun !== nextIssueWorkspaceMode)
    ) {
      nextIssuePatch.executionWorkspacePreference = "reuse_existing";
      nextIssuePatch.executionWorkspaceSettings = {
        ...(issueExecutionWorkspaceSettings ?? {}),
        mode: nextIssueWorkspaceMode,
      };
    }
    if (Object.keys(nextIssuePatch).length > 0) {
      await timeWorkspace("workspace_binding", () => executionWorkspacesSvc.bindTaskWorkspace(
        agent.companyId, issueId, workspace.id, nextIssuePatch,
        issueExecutionWorkspaceIdForRun === detachedWorkspaceId ? detachedWorkspaceId : null,
      ));
      issueExecutionWorkspaceIdForRun = workspace.id;
      issueProjectWorkspaceIdForRun =
        resolvedProjectWorkspaceId ?? issueProjectWorkspaceIdForRun;
      if (shouldSwitchIssueToExistingWorkspace) {
        issueExecutionWorkspacePreferenceForRun = "reuse_existing";
        issueExecutionWorkspaceModeForRun = nextIssueWorkspaceMode;
      }
    }
  };
  const baseExecutionWorkspaceMetadata =
    mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata:
        resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace
          ? (reusableExistingExecutionWorkspace?.metadata ?? null)
          : null,
      source: executionWorkspace.source,
      // Attaching a new worktree to a pre-existing branch reports a fresh
      // workspace, but must not make cleanup own the operator's branch.
      createdByRuntime:
        resolveExecutionWorkspaceBranchOwnership(executionWorkspace),
      strategyType: executionWorkspace.strategy,
      configSnapshot,
      shouldReuseExisting:
        resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace,
      shouldRefreshConfigSnapshot:
        resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
      workspaceConfigMetadata:
        resolvedWorkspaceReusePolicy.shouldPersistLatestWorkspaceConfigMetadata
          ? latestWorkspaceConfigMetadata
          : null,
      baseRef: executionWorkspace.repoRef,
      baseRefSha: executionWorkspace.baseRefSha ?? null,
    });
  let persistedWorktreeInstanceRoot =
    resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace &&
    typeof reusableExistingExecutionWorkspace?.metadata?.[
      WORKTREE_INSTANCE_ROOT_METADATA_KEY
    ] === "string"
      ? reusableExistingExecutionWorkspace.metadata[
          WORKTREE_INSTANCE_ROOT_METADATA_KEY
        ]
      : null;
  if (
    !pluginPrepared && !remoteAuthority && !persistedWorktreeInstanceRoot &&
    executionWorkspace.strategy === "git_worktree" &&
    executionWorkspace.worktreePath
  ) {
    try {
      persistedWorktreeInstanceRoot =
        (
          await timeWorkspace("workspace_ownership_read", () => readManagedWorktreeInstanceOwnership(
            executionWorkspace.worktreePath!,
          ))
        )?.instanceRoot ?? null;
    } catch (error) {
      logger.warn(
        {
          runId: run.id,
          issueId,
          executionWorkspaceCwd: executionWorkspace.cwd,
          error: error instanceof Error ? error.message : String(error),
        },
        "Could not record managed worktree instance ownership",
      );
    }
  }
  const coreConfigFingerprint = baseExecutionWorkspaceMetadata?.[WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY];
  const pendingFolderNotice = issueId && (resolvedWorkspace.unusedSavedFolder || fresh)
    ? await nextPendingFolderNotice(db, { companyId: agent.companyId, issueId, unused: resolvedWorkspace.unusedSavedFolder }) : null;
  const nextExecutionWorkspaceMetadata = {
    ...baseExecutionWorkspaceMetadata,
    ...(pluginPrepared?.metadata ?? {}),
    ...(pluginPrepared && coreConfigFingerprint !== undefined
      ? { [WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY]: coreConfigFingerprint }
      : {}),
    ...(taskWorkspaceOwner && !pluginPrepared ? { runnerTaskWorkspaceOwner: taskWorkspaceOwner } : {}),
    ...(providerFresh && pluginTaskWorkspace && !pluginPrepared ? { runnerTaskFreshWorkspace: providerFresh } : {}),
    ...(pendingFolderNotice ? { [PENDING_FOLDER_NOTICE_KEY]: pendingFolderNotice } : {}),
    ...(copyOnlyProvisioning ? { [CONTROLLER_PROVISION_COPY_ONLY]: true } : {}),
    ...(persistedWorktreeInstanceRoot
      ? {
          [WORKTREE_INSTANCE_ROOT_METADATA_KEY]:
            persistedWorktreeInstanceRoot,
        }
      : {}),
  };
  const pendingForwardBranchReconcile =
    executionWorkspace.pendingForwardBranchReconcile ?? null;
  const branchNameForInitialPersistence =
    pendingForwardBranchReconcile?.recordedBranchName ??
    executionWorkspace.branchName;
  let deferredWorkspaceLastUsedTouchPromise: Promise<ExecutionWorkspace | null> | null = null;
  // A workspace created by this admission may inherit its parent's repository
  // requests (never its files); see executionWorkspaceRepositoryService.
  let createdExecutionWorkspaceThisRun = false;
  try {
    if (remoteAuthority) {
      if (!remoteSourceState.value || !issueId) throw new Error("remote_workspace_source_missing");
      if (!selectedEnvironmentId) throw new Error("remote_workspace_environment_missing");
      await assertRemotePreparationOwned();
      const reserved = await reserveRemoteWorkspace({
        db, companyId: agent.companyId, issueId, runId: run.id, agentId: agent.id,
        environmentId: selectedEnvironmentId,
        mode: effectiveExecutionWorkspaceMode === "shared_workspace" ? "shared_workspace"
          : effectiveExecutionWorkspaceMode === "operator_branch" ? "operator_branch" : "isolated_workspace",
        projectId: remoteSourceState.value!.projectId, projectWorkspaceId: remoteSourceState.value!.projectWorkspaceId,
        existingWorkspaceId: reusableExistingExecutionWorkspace?.id ?? existingExecutionWorkspace?.id ?? null,
        source: remoteSourceState.value!.source,
        bindIssueWorkspace: !preserveIssueWorkspaceBinding,
        ...(remoteFresh?.mode === "fresh_isolated_workspace" ? {
          fresh: { attemptId: remoteFresh.retryIntentId, previousWorkspaceId: remoteFreshBinding!.workspaceId,
            expectedBindingRevision: remoteFreshBinding!.revision },
          recoverySourceRunIds: [remoteFresh.sourceRunId],
        } : {}),
      }).catch(error => {
        if (!(error instanceof RemoteWorkspaceWriterActiveError)
          || remoteWorkspaceHoldRefusesStart({ kind: "held", writer: error.writer })) throw error;
        throw new WorkspaceBusyDeferral({ holder: error.writer, executionWorkspaceId: error.workspaceId,
          deferralAttempt: run.scheduledRetryReason === WORKSPACE_BUSY_RETRY_REASON ? run.scheduledRetryAttempt ?? 0 : 0,
          wasIssueAssignee: input.task.wasIssueAssignee, holderEnded: error.writer.ended === true });
      });
      if (!reserved?.cwd) throw new Error("remote_workspace_reservation_missing");
      persistedExecutionWorkspace = await executionWorkspacesSvc.update(reserved.id, {
        metadata: { ...reserved.metadata, ...nextExecutionWorkspaceMetadata,
          remoteWorkspace: reserved.metadata?.remoteWorkspace },
      });
      if (!persistedExecutionWorkspace?.cwd) throw new Error("remote_workspace_reservation_missing");
      executionWorkspace.cwd = persistedExecutionWorkspace.cwd;
      resolvedWorkspace.cwd = executionWorkspace.cwd;
    } else if (pluginPrepared) {
      if (isDeepStrictEqual(pluginPrepared.metadata ?? null, nextExecutionWorkspaceMetadata)) {
        persistedExecutionWorkspace = toExecutionWorkspace(pluginPrepared);
      } else if (
        canSkipMountedLiveWarmPluginPrepare &&
        reusableExistingExecutionWorkspace &&
        pluginWorkspaceConfigFreshness.action === "reuse"
      ) {
        const now = new Date();
        const priorTouchAt =
          reusableExistingExecutionWorkspace.lastUsedAt ??
          reusableExistingExecutionWorkspace.updatedAt;
        const recentLastUsed =
          priorTouchAt instanceof Date &&
          now.getTime() - priorTouchAt.getTime() < 60_000;
        persistedExecutionWorkspace = {
          ...reusableExistingExecutionWorkspace,
          metadata: nextExecutionWorkspaceMetadata,
          lastUsedAt:
            recentLastUsed && reusableExistingExecutionWorkspace.lastUsedAt
              ? reusableExistingExecutionWorkspace.lastUsedAt
              : now,
          updatedAt: recentLastUsed ? reusableExistingExecutionWorkspace.updatedAt : now,
        };
        if (!recentLastUsed) {
          deferredWorkspaceLastUsedTouchPromise = timeWorkspace("workspace_record_update", () =>
            executionWorkspacesSvc.update(pluginPrepared.id, {
              lastUsedAt: now,
              metadata: nextExecutionWorkspaceMetadata,
            }),
          );
          deferredWorkspaceLastUsedTouchPromise.catch(() => undefined);
        } else {
          deferredWorkspaceLastUsedTouchPromise = Promise.resolve(persistedExecutionWorkspace);
        }
      } else {
        persistedExecutionWorkspace = await timeWorkspace("workspace_record_update", () => executionWorkspacesSvc.update(pluginPrepared.id, { metadata: nextExecutionWorkspaceMetadata }));
      }
    } else if (freshTaskReservation) {
      persistedExecutionWorkspace = await executionWorkspacesSvc.update(freshTaskReservation.id, { metadata: nextExecutionWorkspaceMetadata });
    } else if (
      resolvedWorkspaceReusePolicy.shouldRestoreExistingWorkspace &&
      reusableExistingExecutionWorkspace
    ) {
      const expectedProviderType = pluginTaskWorkspace
        ? "adapter_managed"
        : executionWorkspace.strategy === "git_worktree"
          ? "git_worktree"
          : "local_fs";
      const expectedProjectWorkspaceId = reconcileReusedExecutionWorkspaceProjectWorkspaceId(
        reusableExistingExecutionWorkspace.projectWorkspaceId,
        resolvedProjectWorkspaceId,
      );
      const now = new Date();
      const stripLastEvaluatedAt = (meta: Record<string, unknown> | null | undefined) => {
        if (!meta || typeof meta !== "object") return meta ?? null;
        const fp = meta[WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY];
        if (!fp || typeof fp !== "object" || Array.isArray(fp)) return meta;
        const {
          evaluatedAt: _evaluatedAt,
          lastEvaluatedAt: _lastEvaluatedAt,
          ...restFp
        } = fp as Record<string, unknown>;
        return { ...meta, [WORKSPACE_CONFIG_FINGERPRINT_METADATA_KEY]: restFp };
      };
      const onlyLastUsedChanged =
        reusableExistingExecutionWorkspace.status === "active" &&
        reusableExistingExecutionWorkspace.cwd === executionWorkspace.cwd &&
        reusableExistingExecutionWorkspace.repoUrl === executionWorkspace.repoUrl &&
        reusableExistingExecutionWorkspace.baseRef === executionWorkspace.repoRef &&
        reusableExistingExecutionWorkspace.branchName === branchNameForInitialPersistence &&
        reusableExistingExecutionWorkspace.providerType === expectedProviderType &&
        (reusableExistingExecutionWorkspace.providerRef ?? null) === (executionWorkspace.worktreePath ?? null) &&
        (reusableExistingExecutionWorkspace.projectWorkspaceId ?? null) === (expectedProjectWorkspaceId ?? null) &&
        isDeepStrictEqual(
          stripLastEvaluatedAt(reusableExistingExecutionWorkspace.metadata),
          stripLastEvaluatedAt(nextExecutionWorkspaceMetadata),
        );
      if (onlyLastUsedChanged) {
        persistedExecutionWorkspace = {
          ...reusableExistingExecutionWorkspace,
          metadata: nextExecutionWorkspaceMetadata,
          lastUsedAt: now,
          updatedAt: now,
        };
        deferredWorkspaceLastUsedTouchPromise = timeWorkspace("workspace_record_update", () =>
          executionWorkspacesSvc.update(reusableExistingExecutionWorkspace.id, {
            lastUsedAt: now,
            metadata: nextExecutionWorkspaceMetadata,
          }),
        );
        deferredWorkspaceLastUsedTouchPromise.catch(() => undefined);
      } else {
        persistedExecutionWorkspace = await timeWorkspace("workspace_record_update", () =>
          executionWorkspacesSvc.update(reusableExistingExecutionWorkspace.id, {
            cwd: executionWorkspace.cwd,
            repoUrl: executionWorkspace.repoUrl,
            baseRef: executionWorkspace.repoRef,
            branchName: branchNameForInitialPersistence,
            providerType: expectedProviderType,
            providerRef: executionWorkspace.worktreePath,
            status: "active",
            lastUsedAt: now,
            metadata: nextExecutionWorkspaceMetadata,
            projectWorkspaceId: expectedProjectWorkspaceId,
          }),
        );
      }
    } else if (!controllerOnly && !persistedNativeExecutionInput && (resolvedProjectId || issueRef)) {
      persistedExecutionWorkspace = await timeWorkspace("workspace_record_create", () => (createdExecutionWorkspaceThisRun = true, executionWorkspacesSvc.create({
              companyId: agent.companyId,
              projectId: resolvedProjectId,
              projectWorkspaceId: resolvedProjectWorkspaceId,
              sourceIssueId: issueRef?.id ?? null,
              mode:
                requestedExecutionWorkspaceMode === "isolated_workspace"
                  ? "isolated_workspace"
                  : requestedExecutionWorkspaceMode === "operator_branch"
                    ? "operator_branch"
                    : requestedExecutionWorkspaceMode === "agent_default"
                      ? "adapter_managed"
                      : "shared_workspace",
              strategyType: pluginTaskWorkspace ? latestWorkspaceStrategyType :
                executionWorkspace.strategy === "git_worktree"
                  ? "git_worktree"
                  : "project_primary",
              name:
                branchNameForInitialPersistence ??
                issueRef?.identifier ??
                `workspace-${agent.id.slice(0, 8)}`,
              status: "active",
              cwd: executionWorkspace.cwd,
              repoUrl: executionWorkspace.repoUrl,
              baseRef: executionWorkspace.repoRef,
              branchName: branchNameForInitialPersistence,
              providerType: pluginTaskWorkspace ? "adapter_managed" :
                executionWorkspace.strategy === "git_worktree"
                  ? "git_worktree"
                  : "local_fs",
              providerRef: executionWorkspace.worktreePath,
              lastUsedAt: new Date(),
              openedAt: new Date(),
              metadata: nextExecutionWorkspaceMetadata,
            })));
    } else {
      persistedExecutionWorkspace = null;
    }
  } catch (error) {
    if (executionWorkspace.created) {
      try {
        await cleanupExecutionWorkspaceArtifacts({
          workspace: {
            companyId: agent.companyId,
            id:
              reusableExistingExecutionWorkspace?.id ??
              workspaceReuseRequest.requestedExecutionWorkspaceId ??
              `transient-${run.id}`,
            cwd: executionWorkspace.cwd,
            providerType:
              executionWorkspace.strategy === "git_worktree"
                ? "git_worktree"
                : "local_fs",
            providerRef: executionWorkspace.worktreePath,
            branchName: executionWorkspace.branchName,
            repoUrl: executionWorkspace.repoUrl,
            baseRef: executionWorkspace.repoRef,
            projectId: resolvedProjectId,
            projectWorkspaceId: resolvedProjectWorkspaceId,
            sourceIssueId: issueRef?.id ?? null,
            metadata: nextExecutionWorkspaceMetadata,
          },
          projectWorkspace: {
            cwd: resolvedWorkspace.cwd,
            cleanupCommand: null,
          },
          cleanupCommand: configSnapshot?.cleanupCommand ?? null,
          teardownCommand:
            configSnapshot?.teardownCommand ??
            projectExecutionWorkspacePolicy?.workspaceStrategy
              ?.teardownCommand ??
            null,
          recorder: workspaceOperationRecorder,
        });
      } catch (cleanupError) {
        logger.warn(
          {
            runId: run.id,
            issueId,
            executionWorkspaceCwd: executionWorkspace.cwd,
            cleanupError:
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
          },
          "Failed to cleanup realized execution workspace after persistence failure",
        );
      }
    }
    throw error;
  }
  const operationAndConfigPromise = timeWorkspace("workspace_operation_binding", () =>
    workspaceOperationRecorder.attachExecutionWorkspaceId(persistedExecutionWorkspace?.id ?? null),
  ).then(() =>
    timeWorkspace("workspace_config_recording", () => recordWorkspaceConfigFreshnessOperation({
      recorder: workspaceOperationRecorder,
      runId: run.id,
      decision: workspaceConfigFreshness,
      hasExistingWorkspace: Boolean(reusableExistingExecutionWorkspace),
      reuseRequested: requestedShouldReuseExisting,
      workspaceReused: Boolean(reusedExecutionWorkspace),
      configSnapshotRefreshed:
        resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
      previousWorkspaceId:
        workspaceReuseRequest.requestedExecutionWorkspaceId,
      activeWorkspaceId: persistedExecutionWorkspace?.id ?? null,
    })),
  );
  const previousWorkspaceIdlePromise =
    reusableExistingExecutionWorkspace &&
    persistedExecutionWorkspace &&
    reusableExistingExecutionWorkspace.id !==
      persistedExecutionWorkspace.id &&
    reusableExistingExecutionWorkspace.status === "active"
      ? timeWorkspace("workspace_record_update", () => executionWorkspacesSvc.update(
          reusableExistingExecutionWorkspace.id,
          {
            status: "idle",
            cleanupReason: null,
          },
        ))
      : Promise.resolve(null);
  const shouldRunTaskRepositoryAdmission =
    !pluginPrepared && !pluginTaskWorkspace && !remoteAuthority && !controllerOnly && !detachedCrossStorageReview && Boolean(persistedExecutionWorkspace) && Boolean(issueId) && !persistedNativeExecutionInput && !nativeRecoveryExecutionWorkspaceId;
  const shouldPrepareProjectRepositories =
    !pluginPrepared && !pluginTaskWorkspace && !remoteAuthority && Boolean(executionWorkspace.projectId)
    && (resolvedWorkspace.source === "project_primary" || Boolean(reusableExistingExecutionWorkspace?.projectWorkspaceId))
    && !resolvedWorkspace.baseCwdFallback && !persistedNativeExecutionInput && !nativeRecoveryExecutionWorkspaceId;
  const overlapRunContextUpdate =
    (Boolean(persistedExecutionWorkspace) || input.pendingLedgerScope != null) &&
    !shouldRunTaskRepositoryAdmission &&
    !shouldPrepareProjectRepositories;
  if (overlapRunContextUpdate && persistedExecutionWorkspace) {
    context.executionWorkspaceId = persistedExecutionWorkspace.id;
  }
      const buildRunPatch = () => ({
        contextSnapshot: context,
        ...(input.pendingLedgerScope != null
          ? {
              usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({ ledgerScope: input.pendingLedgerScope })}::jsonb`,
            }
          : {}),
        updatedAt: new Date(),
      });
      const canDeferCleanReuseWritesDuringAcquire = Boolean(
        overlapRunContextUpdate &&
          !providerApiPlacement &&
          deferredWorkspaceLastUsedTouchPromise !== null &&
          workspaceConfigFreshness.action === "reuse" &&
          reusableExistingExecutionWorkspace &&
          persistedExecutionWorkspace &&
          reusableExistingExecutionWorkspace.id === persistedExecutionWorkspace.id &&
          !input.pendingIssueResponsibleUserId &&
          (preserveIssueWorkspaceBinding ||
            (issueExecutionWorkspaceIdForRun === persistedExecutionWorkspace.id &&
              (!resolvedProjectWorkspaceId || issueProjectWorkspaceIdForRun === resolvedProjectWorkspaceId) &&
              issueExecutionWorkspacePreferenceForRun === "reuse_existing")),
      );
      const canDeferCleanReuseWritesToRunSettlement = Boolean(
        canSkipMountedLiveWarmPluginPrepare &&
          canDeferCleanReuseWritesDuringAcquire &&
          input.deferEnvironmentActivityLogToRunSettlement === true &&
          input.pendingLedgerScope == null,
      );
      const runContextUpdatePromise =
        overlapRunContextUpdate && !canDeferCleanReuseWritesToRunSettlement
          ? db
              .update(heartbeatRuns)
              .set(buildRunPatch())
              .where(eq(heartbeatRuns.id, run.id))
              .execute()
          : Promise.resolve(null);
      if (canDeferCleanReuseWritesDuringAcquire) {
        runContextUpdatePromise.catch(() => undefined);
      }
      const pendingIssueResponsibleUserPromise =
        input.pendingIssueResponsibleUserId && issueId
          ? db
              .update(issues)
              .set({ responsibleUserId: input.pendingIssueResponsibleUserId, updatedAt: new Date() })
              .where(
                and(
                  eq(issues.companyId, agent.companyId),
                  eq(issues.id, issueId),
                  isNull(issues.responsibleUserId),
                ),
              )
              .execute()
          : Promise.resolve(null);
      pendingIssueResponsibleUserPromise.catch(() => undefined);
      const issueBindingPromise = canDeferCleanReuseWritesDuringAcquire
        ? Promise.resolve(undefined)
        : bindIssueToPersistedExecutionWorkspace(persistedExecutionWorkspace);
      const settlePreAcquireWorkspaceWrites = async () => {
        const [
          operationAndConfigResult,
          previousWorkspaceIdleResult,
          issueBindingResult,
          runContextUpdateResult,
          deferredLastUsedTouchResult,
          pendingIssueResponsibleUserResult,
        ] = await Promise.allSettled([
          operationAndConfigPromise,
          previousWorkspaceIdlePromise,
          issueBindingPromise,
          runContextUpdatePromise,
          deferredWorkspaceLastUsedTouchPromise ?? Promise.resolve(null),
          pendingIssueResponsibleUserPromise,
        ]);
        if (deferredLastUsedTouchResult.status === "rejected") throw deferredLastUsedTouchResult.reason;
        if (deferredLastUsedTouchResult.value) {
          persistedExecutionWorkspace = deferredLastUsedTouchResult.value;
        }
        if (operationAndConfigResult.status === "rejected") throw operationAndConfigResult.reason;
        if (previousWorkspaceIdleResult.status === "rejected") throw previousWorkspaceIdleResult.reason;
        if (issueBindingResult.status === "rejected") throw issueBindingResult.reason;
        if (runContextUpdateResult.status === "rejected") throw runContextUpdateResult.reason;
        if (pendingIssueResponsibleUserResult.status === "rejected") throw pendingIssueResponsibleUserResult.reason;
      };
      let deferredCleanReuseWritesSettled = false;
      if (!canDeferCleanReuseWritesDuringAcquire) {
        await settlePreAcquireWorkspaceWrites();
        deferredCleanReuseWritesSettled = true;
      }
  const projectRepositoryPaths: string[] = [];
  if (remoteAuthority) projectRepositoryPaths.push(...(remoteSourceState.value?.source.repositories ?? [])
    .filter(repository => !repository.readOnly).map(repository => repository.relativePath));
  const repositoryRowsPromise = shouldPrepareProjectRepositories
    ? db.select().from(projectWorkspaces).where(and(
        eq(projectWorkspaces.companyId, agent.companyId),
        eq(projectWorkspaces.projectId, executionWorkspace.projectId!),
      )).orderBy(asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id)).then((rows) => rows)
    : null;
  repositoryRowsPromise?.catch(() => undefined);
  if (shouldRunTaskRepositoryAdmission) {
    const taskRepositories = await timeWorkspace("workspace_repository_admission", () =>
      executionWorkspacesSvc.prepareTaskRepositoriesForAdmission({ companyId: agent.companyId,
        issueId: issueId!, workspaceId: persistedExecutionWorkspace!.id, cwd: executionWorkspace.cwd,
        agentId: agent.id, runId: run.id, responsibleUserId,
        inheritRepositorySelections: createdExecutionWorkspaceThisRun && !resolvedProjectWorkspaceId }));
    projectRepositoryPaths.push(...taskRepositories.map(repository => repository.relativePath));
  }
  if (shouldPrepareProjectRepositories && repositoryRowsPromise) {
    const repositoryRows = await repositoryRowsPromise;
    const repositories = await timeWorkspace("workspace_project_repositories", () => prepareProjectRepositoryWorkspaces({
      cwd: executionWorkspace.cwd,
      anchorRepoUrl: executionWorkspace.repoUrl,
      workspaces: repositoryRows,
      restoredContents: persistedExecutionWorkspace ? readGitCacheRestoration(persistedExecutionWorkspace)?.contents : undefined,
      sharedBase: { companyId: agent.companyId, projectId: executionWorkspace.projectId! },
      resolveGitAuth: workspaceGitAuthProvider,
      prepareLocalSource: persistedExecutionWorkspace && issueId
        ? (sourceCwd, projectWorkspaceId) => executionWorkspacesSvc.prepareConfiguredRepositoryCopy({
            companyId: agent.companyId, issueId, workspaceId: persistedExecutionWorkspace!.id,
            cwd: executionWorkspace.cwd, agentId: agent.id, runId: run.id, sourceCwd, projectWorkspaceId,
          }) : undefined,
      beforePublish: persistedExecutionWorkspace && issueId && !nativeRecoveryExecutionWorkspaceId
        ? () => executionWorkspacesSvc.assertTaskRepositoryPublicationAllowed({
            companyId: agent.companyId, issueId, workspaceId: persistedExecutionWorkspace!.id,
            cwd: executionWorkspace.cwd, agentId: agent.id, runId: run.id,
          }) : undefined,
    }));
    const paths = new Map(repositories.map((repo) => [repo.workspaceId, repo.cwd]));
    const preparedRefs = new Map(repositories.map(repo => [repo.workspaceId, repo.repoRef]));
    projectRepositoryPaths.push(...repositories.map((repo) => path.relative(executionWorkspace.cwd, repo.cwd)));
    if (resolvedWorkspace.workspaceId) paths.set(resolvedWorkspace.workspaceId, executionWorkspace.cwd);
    resolvedWorkspace.workspaceHints = repositoryRows.map((source) => ({
      workspaceId: source.id,
      cwd: paths.get(source.id) ?? readNonEmptyString(source.cwd),
      repoUrl: readNonEmptyString(source.repoUrl),
      repoRef: preparedRefs.has(source.id) ? preparedRefs.get(source.id)! : readNonEmptyString(source.repoRef),
    }));
  }
  if ((persistedExecutionWorkspace || input.pendingLedgerScope != null) && !overlapRunContextUpdate) {
    if (persistedExecutionWorkspace) {
      context.executionWorkspaceId = persistedExecutionWorkspace.id;
    }
    await db
      .update(heartbeatRuns)
      .set(buildRunPatch())
      .where(eq(heartbeatRuns.id, run.id));
  }
  if (providerApiPlacement) {
    await controllerLease.assertOwned();
    return {
      resolvedWorkspace, hostExecutionWorkspaceConfig, skipHostProvision: true,
      latestWorkspaceConfigMetadata, workspaceConfigFreshness, workspaceOperationRecorder,
      executionWorkspace, reusedExecutionWorkspace, resolvedWorkspaceReusePolicy,
      persistedExecutionWorkspace: null, projectRepositoryPaths: [],
      environmentAcquireStartedAtMs: Date.now(), selectedEnvironment: null,
      activeEnvironmentLease: null,
      realizationResult: { remoteExecution: null, executionTarget: null, persistedExecutionWorkspace: null,
        lease: null, workspaceRealization: null },
      environmentRealizeEndedAtMs: Date.now(), workspaceRealization: null,
      executionTarget: null, workspaceRestoreSource: null,
      deferredEnvironmentActivityLogPromise: undefined as Promise<void> | undefined,
    };
  }
  const environmentAcquireStartedAtMs = workspaceAcquireStartedAtMs ?? Date.now();
  notifyBeforeEnvironmentAcquireOnce(environmentAcquireStartedAtMs);
  let acquiredEnvironment: Awaited<
    ReturnType<typeof envOrchestrator.acquireForRun>
  > | undefined;
  try {
    const attachedWarmCandidate =
      agent.adapterType === "paperclip_runner" &&
      selectedEnvironmentForConfig?.driver === "plugin" &&
      !workspaceAcquisition &&
      !runOptions.nativeRestartRecovery &&
      !runOptions.nativeLeaseOwner &&
      issueId
        ? findUnreleasedIdleWarmSessionForWorkspace({
            companyId: agent.companyId,
            agentId: agent.id,
            issueId,
            executionWorkspaceId: persistedExecutionWorkspace?.id ?? null,
            environmentId: selectedEnvironmentForConfig.id,
          })
        : null;
    const canRelyOnFastRotateControllerFence = Boolean(
      attachedWarmCandidate?.pluginTaskId &&
        hasAttachedTaskRunner(attachedWarmCandidate.pluginTaskId) &&
        (run.runtimeMode === "native" ||
          !run.controllerBootId ||
          (run.controllerBootId === legacyControllerBootId &&
            (run.controllerLeaseExpiresAt?.getTime() ?? 0) - Date.now() >
              2 * LEGACY_CONTROLLER_RENEW_MS)),
    );
    if (!canRelyOnFastRotateControllerFence) {
      await controllerLease.assertOwned();
    } else {
      input.signal?.throwIfAborted();
    }
    const remoteRecovery = runOptions.nativeRestartRecovery?.kind === "reattach_remote_runner"
      ? runOptions.nativeRestartRecovery : null;
    const sandboxRecovery = remoteRecovery && remoteRecovery.remote.kind !== "plugin_task" ? remoteRecovery.remote : null;
    const recoveryWorkspace = sandboxRecovery
      ? readNativeWorkspaceSyncReference(parseObject(run.runnerProfileJson).nativeWorkspaceSync) : null;
    const remoteRecoveryLocation = remoteAuthority
      ? readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata)?.location ?? null : null;
    if (remoteRecovery) {
      const saved = remoteAuthority ? remoteRecoveryLocation : recoveryWorkspace;
      const mismatch = remoteRecovery.runId !== run.id ? "run_id" as const
        : !sandboxRecovery ? null
        : !saved ? "workspace_reference" as const
        : saved.providerLeaseId !== sandboxRecovery.providerLeaseId ? "provider_lease_id" as const
        : saved.remoteCwd !== sandboxRecovery.remoteCwd ? "remote_cwd" as const : null;
      if (mismatch) throw remoteRecoveryLeaseMismatch("workspace_preparation", mismatch);
    }
    // A same-run resume whose inherited runner identity was retired keeps the
    // run's own retained sandbox, so its workspace and allocation carry over.
    // Any other same-run retry (a bootstrap restart after a server restart, or
    // a resume claim after the sandbox transport dropped during bootstrap)
    // likewise returns to the sandbox that holds this run's own unsaved remote
    // workspace copy. A new sandbox could not take over that copy until a
    // separate recovery saved it.
    const sameRunResume = Boolean(runOptions.nativeLeaseOwner) && !runOptions.nativeRestartRecovery;
    const sameRunRetry = sameRunResume || (runOptions.nativeRestartRecovery?.kind === "bootstrap_incomplete"
      && runOptions.nativeRestartRecovery.runId === run.id);
    const ownUnsavedAllocation = sameRunRetry && remoteAuthority && !pluginRecovery
      && selectedEnvironmentForConfig?.driver === "sandbox"
      ? readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata) : null;
    const ownUnsavedSandbox = ownUnsavedAllocation?.dirty && ownUnsavedAllocation.writerRunId === run.id
      && ownUnsavedAllocation.location && ownUnsavedAllocation.location.environmentId === selectedEnvironmentForConfig?.id
      ? { leaseId: ownUnsavedAllocation.location.leaseId, providerLeaseId: ownUnsavedAllocation.location.providerLeaseId,
        remoteCwd: ownUnsavedAllocation.location.remoteCwd }
      : null;
    const retainedSandbox = (sameRunResume ? readInheritedRunnerRetainedSandbox(parseObject(run.runnerProfileJson)) : null)
      ?? ownUnsavedSandbox;
    const acquireRetainedOrNew = async (input: Parameters<typeof envOrchestrator.acquireForRun>[0]) => {
      if (!retainedSandbox) return envOrchestrator.acquireForRun(input);
      try {
        return await envOrchestrator.acquireForRun({ ...input, reattachRemoteLease: retainedSandbox });
      } catch (error) {
        // Only proof that the retained sandbox is gone permits ordinary
        // acquisition. A live lease with another scope keeps the failure.
        if (!(error instanceof Error) || !RETAINED_SANDBOX_GONE.test(error.message)) throw error;
        logger.warn({ runId: run.id, detail: error.message }, "retained sandbox unavailable for same-run resume; acquiring");
        return envOrchestrator.acquireForRun(input);
      }
    };
    if (workspaceAcquisition && workspaceAcquisition.lease.executionWorkspaceId !== persistedExecutionWorkspace?.id)
      throw new Error("Workspace Launcher lease changed before task admission");
    input.signal?.throwIfAborted();
    acquiredEnvironment = workspaceAcquisition ?? await timeWorkspace("workspace_environment_acquire", async () => {
      const verifiedAccessProof = input.environment.preverifiedAccessPromise
        ? await input.environment.preverifiedAccessPromise.catch(() => null)
        : null;
      return acquireRetainedOrNew({
        ...environmentAcquisitionInput(
          persistedExecutionWorkspace,
          executionWorkspace.projectId,
          executionWorkspace.additionalWorkspaces,
          verifiedAccessProof,
        ),
        deferActivityLog: true,
        ...(canRelyOnFastRotateControllerFence
          ? { onBeforeSlowAcquire: () => controllerLease.assertOwned() }
          : {}),
        ...(pluginRecovery ? { reattachRemoteLease: pluginRecovery } : sandboxRecovery && (recoveryWorkspace || remoteRecoveryLocation) ? { reattachRemoteLease: {
          leaseId: (remoteRecoveryLocation ?? recoveryWorkspace)!.leaseId,
          providerLeaseId: sandboxRecovery.providerLeaseId,
          remoteCwd: sandboxRecovery.remoteCwd,
        } } : {}),
      });
    });
    if (!isFastRotatedControllerFencedLease(acquiredEnvironment.lease)) {
      await controllerLease.assertOwned();
    }
    input.signal?.throwIfAborted();
    if (!deferredCleanReuseWritesSettled && !canDeferCleanReuseWritesToRunSettlement) {
      await settlePreAcquireWorkspaceWrites();
      deferredCleanReuseWritesSettled = true;
    }
    nativeRunnerPreparationSpans.push({
      name: "environment.acquire",
      parentName: "task.provider_session",
      startedAtMs: environmentAcquireStartedAtMs,
      endedAtMs: Date.now(),
      attributes: { adapter: agent.adapterType },
    });
  } catch (error) {
    if (!deferredCleanReuseWritesSettled) {
      await settlePreAcquireWorkspaceWrites().catch(() => {});
      deferredCleanReuseWritesSettled = true;
    }
    await acquiredEnvironment?.activityLogPromise?.catch(() => {});
    nativeRunnerPreparationSpans.push({
      name: "environment.acquire",
      parentName: "task.provider_session",
      startedAtMs: environmentAcquireStartedAtMs,
      endedAtMs: Date.now(),
      outcome: "failed",
      attributes: { adapter: agent.adapterType },
    });
    throw error;
  }
  const selectedEnvironment = acquiredEnvironment.environment;
  try {
    assertAllowedEnvironment(selectedEnvironment);
  } catch (error) {
    await acquiredEnvironment.activityLogPromise?.catch(() => {});
    throw error;
  }
  let activeEnvironmentLease = {
    environment: acquiredEnvironment.environment,
    lease: acquiredEnvironment.lease,
    leaseContext: acquiredEnvironment.leaseContext,
    pluginTaskDescription: acquiredEnvironment.pluginTaskDescription,
  };
  const duplexObservabilityRecorder = createHostDuplexObservabilityRecorder(
    {
      tracer: getStartupTracer(),
      incrementCounter: (metric) => {
        void incrementToolRuntimeMetricCounter(db, {
          companyId: run.companyId,
          metric,
        }).catch(() => {});
      },
      emitTransportEvent: (event) => {
        void (async () => {
          await appendRunEvent(run, {
            eventType: event.name,
            stream: "system",
            level: event.dimensions.outcome === "error" ? "warn" : "info",
            payload: { ...event.dimensions },
          });
        })().catch(() => {});
      },
    },
  );
  const environmentRealizeStartedAtMs = Date.now();
  let realizationResult: Awaited<
    ReturnType<typeof envOrchestrator.realizeForRun>
  >;
  try {
    realizationResult = await timeWorkspace("workspace_environment_realize", () => envOrchestrator.realizeForRun({
      environment: selectedEnvironment,
      lease: activeEnvironmentLease.lease,
      sandboxLeaseAcquisition: acquiredEnvironment.sandboxLeaseAcquisition,
      ...(acquiredEnvironment.preResolvedSandboxConfig ? { preResolvedSandboxConfig: acquiredEnvironment.preResolvedSandboxConfig } : {}),
      adapterType: agent.adapterType,
      companyId: agent.companyId,
      issueId: issueId ?? null,
      heartbeatRunId: run.id,
      executionWorkspace,
      effectiveExecutionWorkspaceMode,
      persistedExecutionWorkspace,
      runnerTaskProjectIds: resolvedWorkspace.runnerTaskProjectIds,
      ...(input.signal ? { signal: input.signal } : {}),
      assertOwned: remoteAuthority ? assertRemotePreparationOwned : controllerLease.assertOwned,
      duplexObservabilityRecorder,
    }));
    if (!input.deferEnvironmentActivityLogToRunSettlement) {
      await acquiredEnvironment.activityLogPromise;
    }
    nativeRunnerPreparationSpans.push({
      name: "environment.workspace.realize",
      parentName: "task.provider_session",
      startedAtMs: environmentRealizeStartedAtMs,
      endedAtMs: Date.now(),
      attributes: { driver: selectedEnvironment.driver },
    });
  } catch (error) {
    await acquiredEnvironment.activityLogPromise?.catch(() => {});
    nativeRunnerPreparationSpans.push({
      name: "environment.workspace.realize",
      parentName: "task.provider_session",
      startedAtMs: environmentRealizeStartedAtMs,
      endedAtMs: Date.now(),
      outcome: "failed",
      attributes: { driver: selectedEnvironment.driver },
    });
    throw error;
  }
  const environmentRealizeEndedAtMs = Date.now();
  activeEnvironmentLease = {
    ...activeEnvironmentLease,
    lease: realizationResult.lease,
  };
  persistedExecutionWorkspace =
    realizationResult.persistedExecutionWorkspace;
  // A sandbox realization may materialize or replace the durable workspace
  // after the host-side provisioning boundary above. Bind that final ID to
  // the issue before dispatch so warm turns reuse the exact same workspace
  // and lease scope instead of silently creating a per-run replacement.
  await bindIssueToPersistedExecutionWorkspace(persistedExecutionWorkspace);
  const workspaceRealization = realizationResult.workspaceRealization;
  const executionTarget = realizationResult.executionTarget;
  assertLowTrustExecutionTarget({ resolution: trustPreset, executionTarget });
  if (isHostExecutionTargetDeniedByPolicy({ policy: executionPolicy, controllerOnly,
    startsNoHostProcess: adapterStartsNoHostProcess(agent.adapterType), executionTargetKind: executionTarget?.kind })) {
    throw unprocessable(
      "Instance execution policy forbids local execution (managed sandbox only), but this agent's adapter resolved to host execution. Use an adapter that runs in the platform-managed sandbox.",
      { code: "managed_sandbox_requires_remote_execution_target" },
    );
  }
  if (ensureTaskWorkspace && executionTarget?.kind === "remote" && executionTarget.transport === "sandbox" && executionTarget.runnerTask) {
    if (executionTarget.leaseId !== acquiredEnvironment.lease.id) throw new Error("Workspace Launcher lease changed before task admission");
    const ensure = ensureTaskWorkspace;
    const runnerTask = executionTarget.runnerTask;
    executionTarget.runnerTask = (operation, options) => {
      const kind = parseObject(operation).kind;
      if (kind === "prepare" || kind === "resume") {
        if (!options?.expectedTaskId) throw new Error("Workspace Launcher task identity unavailable");
        input.signal?.throwIfAborted();
        const assertOwned = () => {
          input.signal?.throwIfAborted();
          const context = options.executionContext;
          if (context !== undefined) {
            if (!(context instanceof NativeExecutionContext)) throw new Error("native_execution_context_unavailable");
            context.assertScope({ companyId: agent.companyId, agentId: agent.id, runId: run.id });
          }
        };
        const preparation = ensure(options.expectedTaskId, assertOwned);
        if (preparation) return preparation.then(() => {
          assertOwned();
          return runnerTask(operation, options);
        });
      }
      return runnerTask(operation, options);
    };
  }
  if (remoteAuthority && !detachedCrossStorageReview && persistedExecutionWorkspace && issueId && !persistedNativeExecutionInput && !nativeRecoveryExecutionWorkspaceId) {
    const repositories = await timeWorkspace("workspace_repository_admission", () =>
      executionWorkspacesSvc.prepareTaskRepositoriesForAdmission({ companyId: agent.companyId, issueId,
        workspaceId: persistedExecutionWorkspace!.id, cwd: executionWorkspace.cwd, agentId: agent.id, runId: run.id,
        responsibleUserId, remoteTarget: executionTarget, remoteLease: activeEnvironmentLease.lease,
        assertOwned: assertRemotePreparationOwned }));
    projectRepositoryPaths.push(...repositories.map(repository => repository.relativePath));
    persistedExecutionWorkspace = await executionWorkspacesSvc.getStoredById(agent.companyId, persistedExecutionWorkspace.id);
  }
  if (remoteAuthority && persistedExecutionWorkspace?.metadata?.remoteWorkspaceRecoveredFiles) {
    const recorded = persistedExecutionWorkspace?.metadata?.remoteWorkspaceRecoveredFiles;
    // Retired copies were removed from the workspace; they are kept only as records.
    const recoveredFiles = (Array.isArray(recorded) ? recorded : []).filter(value => parseObject(value).retired !== true).map(value => {
      const file = parseObject(value);
      if (typeof file.operationId !== "string" || typeof file.sourceRunId !== "string"
        || file.path !== `.paperclip-recovered/${file.operationId}` || !/^[a-f0-9-]{36}$/.test(file.operationId)) {
        throw new Error("remote_workspace_recovered_files_invalid");
      }
      return { operationId: file.operationId, sourceRunId: file.sourceRunId, path: file.path as string };
    });
    context.recoveredWorkspaceFiles = recoveredFiles;
    const continuation = context.executionContinuation as import("@paperclipai/shared").ExecutionContinuationEnvelope | null;
    if (continuation) {
      continuation.recoveredFiles = recoveredFiles;
      const wake = context.paperclipWake as Record<string, unknown> | undefined;
      if (wake) wake.executionContinuation = continuation;
    }
  }
  if (!pluginPrepared && !pluginTaskWorkspace && !remoteAuthority && !controllerOnly && issueId && (persistedNativeExecutionInput || nativeRecoveryExecutionWorkspaceId)
      && !(executionTarget?.kind === "remote" && (executionTarget.transport === "ssh"
        || (executionTarget.transport === "sandbox" && executionTarget.runnerTask)))) {
    const workspaceId = persistedNativeExecutionInput?.binding.executionWorkspaceId ?? nativeRecoveryExecutionWorkspaceId!;
    // Runtime selection persists the native input before it prepares the
    // sandbox sync, and commits this reference before any provider dispatch.
    // An absent reference therefore means preparation was interrupted (for
    // example by a server restart) before the sandbox received this run's work.
    // There is no remote copy-back to protect, so recovery re-admits the host
    // workspace that the fresh sync preparation will seed from.
    const reference = readNativeWorkspaceSyncReference(parseObject(run.runnerProfileJson).nativeWorkspaceSync);
    const cwd = reference
      ? admittedCwd ?? await readNativeWorkspaceSyncLocalCwd({ companyId: agent.companyId, runId: run.id, workspaceId, reference })
      : nativeExecutionUsesTaskWorkspace(persistedNativeExecutionInput)
        && executionTarget?.kind !== "remote"
        ? persistedNativeExecutionInput.workspace.cwd
        : executionWorkspace.cwd;
    await timeWorkspace("workspace_recovery_root", () => executionWorkspacesSvc.assertTaskRepositoryRecoveryBinding({ companyId: agent.companyId,
      issueId, workspaceId, cwd, agentId: agent.id, runId: run.id }));
  }
  if (resolvedWorkspace.unusedSavedFolder) {
    resolvedWorkspace.warnings.push(unusedFolderText(resolvedWorkspace.unusedSavedFolder, executionWorkspace));
  }
  // Preserve the host-owned source before adapter context can share lease
  // metadata. A later copy-back failure must not adopt a rebound source.
  const workspaceRestoreSource = structuredClone(realizationResult.lease);
  const deferredSettlementTasks: Array<Promise<unknown>> = [];
  if (input.deferEnvironmentActivityLogToRunSettlement && acquiredEnvironment.activityLogPromise) {
    deferredSettlementTasks.push(acquiredEnvironment.activityLogPromise);
  }
  if (!deferredCleanReuseWritesSettled && canDeferCleanReuseWritesToRunSettlement) {
    const cleanReusePromise = settlePreAcquireWorkspaceWrites();
    cleanReusePromise.catch(() => {});
    deferredSettlementTasks.push(cleanReusePromise);
    deferredCleanReuseWritesSettled = true;
  }
  return {
    resolvedWorkspace,
    hostExecutionWorkspaceConfig,
    skipHostProvision,
    latestWorkspaceConfigMetadata,
    workspaceConfigFreshness,
    workspaceOperationRecorder,
    executionWorkspace,
    reusedExecutionWorkspace,
    resolvedWorkspaceReusePolicy,
    persistedExecutionWorkspace,
    projectRepositoryPaths,
    environmentAcquireStartedAtMs,
    selectedEnvironment,
    activeEnvironmentLease,
    realizationResult,
    environmentRealizeEndedAtMs,
    workspaceRealization,
    executionTarget,
    workspaceRestoreSource,
    ...(deferredSettlementTasks.length > 0
      ? {
          deferredEnvironmentActivityLogPromise: Promise.all(deferredSettlementTasks).then(
            () => undefined,
          ),
        }
      : {}),
  };
}
