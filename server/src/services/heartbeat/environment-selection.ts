import { RENDERED_TASK_MARKDOWN_KEYS } from "../../lib/task-markdown-context.js";
import { adapterStartsNoHostProcess } from "../../adapters/registry.js";
import { managedSandboxRequired } from "../managed-sandbox-host-floor.js";
import { assertProviderApiPlacementPolicy, resolveProviderApiPlacement } from "../native-runtime/provider-api-placement.js";
import { heartbeatExternalProvider, nativeExecutionUsesTaskWorkspace } from "./external-provider.js";
import { heartbeatRuns, issues, type Db, type agents } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { readGitCacheExpiration } from "../git-workspace-restoration.js";
import { readRemoteWorkspaceAuthority, type Environment, type ExecutionWorkspace, type InstanceSettings, type IssueExecutionWorkspaceSettings, type ProjectExecutionWorkspacePolicy } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { parseNativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { isExecutionForcedToKubernetes } from "../execution-allowlist.js";
import { parseExecutionPolicyBootstrapEnv } from "../execution-policy-bootstrap.js";
import {
  ManagedSandboxUnavailableError,
  lowTrustIssueEnvironmentIdForResolution,
  parseIssueExecutionWorkspaceSettings,
  resolveEffectiveWorkspaceStrategyType,
  resolveExecutionWorkspaceEnvironmentId,
  resolveExecutionWorkspaceMode,
  resolveSharedWorkspaceConcurrency,
  type ParsedExecutionWorkspaceMode,
} from "../execution-workspace-policy.js";
import {
  assertTaskWorkspaceExecutionAccess,
  assertTaskWorkspaceSourceProjectAccess,
  type PreloadedTaskWorkspaceExecutionAccess,
} from "../task-workspace-access.js";
import { isBoundIsolatedTaskDirectory, shouldUseIsolatedTaskDirectory } from "../isolated-task-directory.js";
import { readTaskDirectoryRetention } from "../isolated-task-directory-retention.js";
import { isBoundPluginTaskDirectory } from "../provider-fresh-workspace.js";
import {
  findNativeChatWorkspaceScope,
  nativeChatWorkspaceCwd,
  nativeChatWorkspaceMatches,
} from "../native-runtime/native-chat-workspace.js";
import { readNativeWorkspaceSyncReference } from "../native-runtime/native-workspace-sync.js";
import { readNativeReviewAssignmentContext } from "../native-runtime/native-review-participant.js";
import { NativeRunnerOwnershipUnverifiedError } from "../native-runtime/native-runner-ownership.js";
import {
  evaluateProjectStorageEnvironment,
  evaluateRetainedPluginTaskWorkspaceOwnership,
  listProjectWorkspaceProviders,
} from "../project-workspace-provider.js";
import { supportsRemoteWorkspaceExecution } from "../remote-workspaces.js";
import type { environmentService } from "../environments.js";
import type { executionWorkspaceService } from "../execution-workspaces.js";
import type { instanceSettingsService } from "../instance-settings.js";
import type { TrustPresetResolution } from "../trust-preset-resolver.js";
import { WORKSPACE_BUSY_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { WorkspaceBusyDeferral, type createHeartbeatRetries } from "./retries.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
import { resolveNativeRecoveryExecutionWorkspaceBinding, resolveExecutionWorkspaceReuseRequestForIssue, WorkspaceValidationFailure } from "./workspaces.js";

type Issue = typeof issues.$inferSelect;

function gitCacheExpirationRemovedWorkspace(workspace: Parameters<typeof readGitCacheExpiration>[0]) {
  if (!readRemoteWorkspaceAuthority(workspace.metadata)) return readGitCacheExpiration(workspace)?.workspaceRemoved === true;
  const expiration = parseObject(workspace.metadata?.gitCacheExpiration);
  return expiration.schema === "paperclip.git-cache-expiration.v1" && expiration.workspaceRemoved === true
    && Number.isSafeInteger(expiration.generation) && expiration.generation === workspace.metadata?.lifecycleGeneration;
}

function shouldReopenClosedBoundExecutionWorkspace(
  workspace: ExecutionWorkspace,
  issueId: string,
): boolean {
  if (workspace.status !== "archived" && workspace.status !== "cleanup_failed") {
    return false;
  }
  if (
    gitCacheExpirationRemovedWorkspace(
      workspace as Parameters<typeof readGitCacheExpiration>[0],
    ) ||
    readTaskDirectoryRetention(workspace) !== null ||
    (workspace.providerType === "plugin" &&
      workspace.mode === "isolated_workspace" &&
      workspace.cleanupReason?.startsWith("idle_expired") === true &&
      workspace.metadata?.workspaceProviderRetired !== true)
  ) {
    return true;
  }
  if (workspace.sourceIssueId !== issueId) {
    return false;
  }
  if (workspace.cleanupReason?.startsWith("issue_terminal") === true) {
    return true;
  }
  return (
    workspace.providerType === "plugin" &&
    workspace.mode === "isolated_workspace" &&
    workspace.cleanupReason === null &&
    workspace.metadata?.workspaceProviderRetired !== true &&
    !workspace.metadata?.workspaceProviderRemoval
  );
}

export async function resolveSshAuthenticationBeforeRouting(input: {
  agentDefaultEnvironmentId: string | null;
  lowTrustIssueEnvironmentId: string | null;
  environmentsSvc: Pick<ReturnType<typeof environmentService>, "getById">;
  instanceSettings: { get(): Promise<{
    defaultEnvironmentId: InstanceSettings["defaultEnvironmentId"];
    general: Pick<InstanceSettings["general"], "executionMode">;
  }> };
}): Promise<"host" | "managed" | null> {
  const settings = await input.instanceSettings.get();
  if (isExecutionForcedToKubernetes({ executionMode: settings.general.executionMode })) return null;
  const candidateIds = [
    input.lowTrustIssueEnvironmentId,
    input.agentDefaultEnvironmentId,
    settings.defaultEnvironmentId,
  ].filter((id): id is string => typeof id === "string" && id.length > 0);

  for (const id of candidateIds) {
    const environment = await input.environmentsSvc.getById(id);
    if (environment && environment.status === "active") {
      return environment.driver === "ssh"
        ? environment.config.useHostAuth === false
          ? "managed"
          : "host"
        : null;
    }
  }
  return null;
}

/** Selects policy and reuse inputs; lease acquisition and cleanup belong to the executor. */
export interface HeartbeatEnvironmentSelectionInput {
  run: Pick<typeof heartbeatRuns.$inferSelect,
    "id" | "runtimeMode" | "runnerProfileJson" | "scheduledRetryReason" | "scheduledRetryAttempt"> & { contextSnapshot?: Record<string, unknown> | null };
  agent: Pick<typeof agents.$inferSelect,
    "id" | "companyId" | "adapterType" | "adapterConfig" | "defaultEnvironmentId">;
  task: {
    freshWorkspace?: import("../fresh-workspace-continuation.js").ContinuationReadiness | null;
    issueRef: Pick<Issue, "id" | "projectWorkspaceId" | "executionWorkspaceId" | "executionWorkspacePreference"> | null;
    issueContext: Pick<Issue, "assigneeAgentId" | "executionWorkspaceSettings"> | null;
    issueId: string | null;
    context: Record<string, unknown>;
    executionProjectId: string | null;
    workspaceProjectContext: { hasWorkspace: boolean } | null;
    boundSourceWorkspace: ExecutionWorkspace | null;
    hasSelectedWorkspaceSource: boolean;
    taskWorkspaceIntent: Issue["workspaceSelection"];
    responsibleUserId: string | null;
  };
  policy: {
    trustPreset: TrustPresetResolution;
    requestedExecutionWorkspaceMode: ParsedExecutionWorkspaceMode;
    isolatedWorkspacesEnabled: boolean;
    projectExecutionWorkspacePolicy: ProjectExecutionWorkspacePolicy | null;
    issueExecutionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
  };
  config: {
    config: Record<string, unknown>;
    sourceWorkspaceConfig: Record<string, unknown>;
    issueAssigneeOverrides: { adapterConfig: Record<string, unknown> | null } | null;
  };
  services: {
    executionWorkspacesSvc: Pick<ReturnType<typeof executionWorkspaceService>, "getStoredById" | "validateStoredSelectionForRun"
      | "reopenClosedIsolatedExecutionWorkspaceForIssue" | "clearReopenPendingConsumptionForUnconsumedReopen">;
    environmentsSvc: Pick<ReturnType<typeof environmentService>,
      "ensureLocalEnvironment" | "findManagedSandboxEnvironment" | "findKubernetesEnvironment" | "ensureKubernetesEnvironment" | "getById" | "getLeaseById"> &
      Partial<Pick<ReturnType<typeof environmentService>, "findManagedExecutionEnvironment">>;
    instanceSettings: Pick<ReturnType<typeof instanceSettingsService>, "get" | "getExperimental">;
    findSharedWorkspaceHolder: ReturnType<typeof createHeartbeatRetries>["findSharedWorkspaceHolder"];
    findExecutionWorkspaceHolder: ReturnType<typeof createHeartbeatRetries>["findExecutionWorkspaceHolder"];
  };
  preloaded?: {
    localEnvironment?: Environment;
    resolvedInstanceSettings?: Awaited<ReturnType<ReturnType<typeof instanceSettingsService>["get"]>>;
    candidateEnvironment?: { id: string; environment: Environment | null };
    workspaceAccess?: PreloadedTaskWorkspaceExecutionAccess;
    projectWorkspaceProviders?: Awaited<ReturnType<typeof listProjectWorkspaceProviders>>;
    executionWorkspaceHolder?: {
      workspaceId: string;
      promise: Promise<Awaited<ReturnType<ReturnType<typeof createHeartbeatRetries>["findExecutionWorkspaceHolder"]>>>;
    };
    knownNotExternalChatChannel?: boolean;
  };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function applyConcurrentWorkspaceNoteToContext(
  context: Record<string, unknown>,
  concurrentWorkspaceNote: string | null | undefined,
): void {
  if (!concurrentWorkspaceNote) return;
  const appendConcurrentWorkspaceNote = (value: unknown) => {
    const existing = typeof value === "string" ? value.trimEnd() : "";
    return existing
      ? `${existing}\n${concurrentWorkspaceNote}`
      : concurrentWorkspaceNote;
  };
  context.paperclipTaskMarkdown = appendConcurrentWorkspaceNote(
    context.paperclipTaskMarkdown,
  );
  context.paperclipTaskMarkdownAssignment = appendConcurrentWorkspaceNote(
    context.paperclipTaskMarkdownAssignment,
  );
  for (const key of RENDERED_TASK_MARKDOWN_KEYS) {
    if (key === "paperclipTaskMarkdown" || key === "paperclipTaskMarkdownAssignment") continue;
    if (typeof context[key] === "string") context[key] = appendConcurrentWorkspaceNote(context[key]);
  }
}

export async function executeParallelTaskAndEnvironmentPreparation<
  TTaskContext,
  TLedgerScope,
  TWorkspaceSelection extends { concurrentWorkspaceNote?: string | null },
>(input: {
  context: Record<string, unknown>;
  prepareTaskContext: () => Promise<TTaskContext>;
  persistLedgerScope: () => Promise<TLedgerScope>;
  selectWorkspace: () => Promise<TWorkspaceSelection>;
}): Promise<{
  taskContext: TTaskContext;
  ledgerScope: TLedgerScope;
  workspaceSelection: TWorkspaceSelection;
}> {
  const [taskContextRes, ledgerScopeRes, workspaceSelectionRes] =
    await Promise.allSettled([
      input.prepareTaskContext(),
      input.persistLedgerScope(),
      input.selectWorkspace(),
    ]);
  if (taskContextRes.status === "rejected") throw taskContextRes.reason;
  if (ledgerScopeRes.status === "rejected") throw ledgerScopeRes.reason;
  if (workspaceSelectionRes.status === "rejected") {
    throw workspaceSelectionRes.reason;
  }
  applyConcurrentWorkspaceNoteToContext(
    input.context,
    workspaceSelectionRes.value.concurrentWorkspaceNote,
  );
  return {
    taskContext: taskContextRes.value,
    ledgerScope: ledgerScopeRes.value,
    workspaceSelection: workspaceSelectionRes.value,
  };
}

export async function selectHeartbeatEnvironment(db: Db, input: HeartbeatEnvironmentSelectionInput) {
  let concurrentWorkspaceNote: string | null = null;
  const { run, agent } = input;
  const { issueRef, issueContext, issueId, context, executionProjectId, workspaceProjectContext, hasSelectedWorkspaceSource, responsibleUserId } = input.task;
  let boundSourceWorkspace = input.task.boundSourceWorkspace;
  let taskWorkspaceIntent = input.task.taskWorkspaceIntent;
  const {
    trustPreset, requestedExecutionWorkspaceMode, isolatedWorkspacesEnabled: runtimeWorkspaceSelectionEnabled,
    projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings,
  } = input.policy;
  const { config, sourceWorkspaceConfig, issueAssigneeOverrides } = input.config;
  const { executionWorkspacesSvc, environmentsSvc, instanceSettings, findSharedWorkspaceHolder, findExecutionWorkspaceHolder } = input.services;
  // A native run's execution input is immutable once persisted. Recovery must therefore
  // restore the workspace bound to that input rather than consulting the issue's current
  // workspace pointer: a newer run may already have moved or cleared the issue binding while
  // this older provider session is still recoverable.
  const persistedRunnerProfile = parseObject(run.runnerProfileJson);
  const persistedNativeExecutionInput =
    run.runtimeMode === "native" &&
    persistedRunnerProfile.nativeExecutionInput !== undefined
      ? parseNativeExecutionInput(
          persistedRunnerProfile.nativeExecutionInput,
        )
      : null;
  // This retained name covers both external bridges; neither adopts task files.
  const isDotRun = heartbeatExternalProvider({ run, agent }) !== null;
  const providerApiPlacement = resolveProviderApiPlacement({ run, agent });
  const controllerOnly = isDotRun || providerApiPlacement !== null;
  const persistedNativeExecutionWorkspaceId =
    providerApiPlacement ? null : persistedNativeExecutionInput?.binding.executionWorkspaceId ?? null;
  const fresh = input.task.freshWorkspace?.mode === "fresh_isolated_workspace";
  let requestedExecutionWorkspaceId = controllerOnly ? null :
    persistedNativeExecutionWorkspaceId ??
    readNonEmptyString(issueRef?.executionWorkspaceId);
  const lowTrustIssueEnvironmentId = lowTrustIssueEnvironmentIdForResolution(
    trustPreset.kind,
    issueContext?.executionWorkspaceSettings,
  );
  const savedEnvironment = parseObject(parseObject(run.contextSnapshot).paperclipEnvironment);
  const admittedLeaseId = persistedNativeExecutionInput && !controllerOnly
    ? readNonEmptyString(savedEnvironment.leaseId) ?? readNativeWorkspaceSyncReference(persistedRunnerProfile.nativeWorkspaceSync)?.leaseId
    : null;
  const candidateEnvironmentId = !providerApiPlacement && !admittedLeaseId
    ? (lowTrustIssueEnvironmentId || agent.defaultEnvironmentId || null)
    : null;
  const [
    existingExecutionWorkspaceResult,
    localEnvironmentResult,
    resolvedInstanceSettingsResult,
    admittedLeaseResult,
    prefetchedCandidateEnvironmentResult,
  ] = await Promise.allSettled([
    requestedExecutionWorkspaceId
      ? boundSourceWorkspace?.id === requestedExecutionWorkspaceId
        ? Promise.resolve(boundSourceWorkspace)
        : executionWorkspacesSvc.getStoredById(agent.companyId, requestedExecutionWorkspaceId)
      : Promise.resolve(null),
    input.preloaded?.localEnvironment
      ? Promise.resolve(input.preloaded.localEnvironment)
      : environmentsSvc.ensureLocalEnvironment(agent.companyId),
    input.preloaded?.resolvedInstanceSettings
      ? Promise.resolve(input.preloaded.resolvedInstanceSettings)
      : instanceSettings.get(),
    admittedLeaseId ? environmentsSvc.getLeaseById(admittedLeaseId) : Promise.resolve(null),
    candidateEnvironmentId
      ? input.preloaded?.candidateEnvironment && input.preloaded.candidateEnvironment.id === candidateEnvironmentId
        ? Promise.resolve(input.preloaded.candidateEnvironment.environment)
        : environmentsSvc.getById(candidateEnvironmentId)
      : Promise.resolve(null),
  ]);
  if (existingExecutionWorkspaceResult.status === "rejected") throw existingExecutionWorkspaceResult.reason;
  if (localEnvironmentResult.status === "rejected") throw localEnvironmentResult.reason;
  if (resolvedInstanceSettingsResult.status === "rejected") throw resolvedInstanceSettingsResult.reason;
  let existingExecutionWorkspace = existingExecutionWorkspaceResult.value;
  const localEnvironment = localEnvironmentResult.value;
  const resolvedInstanceSettings = resolvedInstanceSettingsResult.value;
  // Managed-sandbox-only policy: a run that would land on the local
  // environment is redirected onto the platform-managed sandbox row, and
  // with no active managed row the resolution fails closed
  // (ManagedSandboxUnavailableError) — never local. Mirrors the forced
  // kubernetes execution mode below, which takes precedence when both
  // regimes are active.
  const managedSandboxOnly =
    managedSandboxRequired(resolvedInstanceSettings.experimental);
  const startsNoHostProcess = adapterStartsNoHostProcess(agent.adapterType);
  if (admittedLeaseResult.status === "rejected") throw admittedLeaseResult.reason;
  const admittedLease = admittedLeaseResult.value;
  if (admittedLeaseId && (!admittedLease?.environmentId || admittedLease.companyId !== agent.companyId
    || admittedLease.heartbeatRunId !== run.id || admittedLease.issueId !== issueId || admittedLease.metadata?.agentId !== agent.id
    || (typeof savedEnvironment.id === "string" && savedEnvironment.id !== admittedLease.environmentId))) {
    throw new ConfigurationIncompleteFailure("Cannot restore the admitted execution environment.", {
      configurationIncomplete: { reason: "native_recovery_environment_binding_mismatch" },
    });
  }
  const baseEnvironmentResolution = providerApiPlacement
    ? { environmentId: null, source: "default" as const }
    : admittedLease?.environmentId
      ? { environmentId: admittedLease.environmentId, source: "run" as const }
      : resolveExecutionWorkspaceEnvironmentId({
          lowTrustIssueEnvironmentId,
          agentDefaultEnvironmentId: agent.defaultEnvironmentId,
          instanceDefaultEnvironmentId:
            resolvedInstanceSettings.defaultEnvironmentId ?? null,
          localDefaultEnvironmentId: localEnvironment.id,
        });
  const needsManagedSandboxRedirect =
    managedSandboxOnly &&
    !providerApiPlacement &&
    !startsNoHostProcess &&
    !admittedLease?.environmentId &&
    baseEnvironmentResolution.environmentId === localEnvironment.id;
  const managedSandboxEnvironment = needsManagedSandboxRedirect
    ? typeof environmentsSvc.findManagedExecutionEnvironment === "function"
      ? await environmentsSvc.findManagedExecutionEnvironment(agent.companyId)
      : await environmentsSvc.findManagedSandboxEnvironment(agent.companyId)
    : null;
  const environmentResolution = needsManagedSandboxRedirect
    ? resolveExecutionWorkspaceEnvironmentId({
        lowTrustIssueEnvironmentId,
        agentDefaultEnvironmentId: agent.defaultEnvironmentId,
        instanceDefaultEnvironmentId:
          resolvedInstanceSettings.defaultEnvironmentId ?? null,
        localDefaultEnvironmentId: localEnvironment.id,
        managedSandboxOnly,
        managedSandboxEnvironmentId: managedSandboxEnvironment?.id ?? null,
      })
    : baseEnvironmentResolution;
  let effectiveExecutionWorkspaceMode: ReturnType<
    typeof resolveExecutionWorkspaceMode
  > = requestedExecutionWorkspaceMode;
  const executionPolicy = {
    executionMode: resolvedInstanceSettings.general.executionMode,
    // Backstop behind the resolver's local→managed redirect: the run-time
    // allowlist below fails any run that still resolved to a `local`
    // environment under managed-sandbox-only, so no selection path or
    // tenant-set env var can land untrusted execution on the tenant
    // container.
    managedSandboxOnly,
  };
  const executionForcedToKubernetes =
    isExecutionForcedToKubernetes(executionPolicy);
  if (providerApiPlacement) assertProviderApiPlacementPolicy(executionPolicy, providerApiPlacement.provider);
  let selectedEnvironmentId = environmentResolution.environmentId;
  let kubernetesEnvironment: Awaited<ReturnType<typeof environmentsSvc.findKubernetesEnvironment>> = null;
  if (executionForcedToKubernetes && !providerApiPlacement && !startsNoHostProcess) {
    kubernetesEnvironment =
      await environmentsSvc.findKubernetesEnvironment(agent.companyId);
    if (!kubernetesEnvironment) {
      // Lazy recovery for companies created after the startup bootstrap ran
      // (the boot hook only provisions environments for companies that exist
      // at boot). Re-derive the managed-env config from the bootstrap env.
      // If the process env no longer forces Kubernetes (rollback / config
      // drift relative to the persisted executionMode setting), skip the
      // provisioning gracefully: the guard below still refuses local
      // fallback with the explicit error, instead of crashing here on
      // undefined config.
      let bootstrap: ReturnType<typeof parseExecutionPolicyBootstrapEnv> =
        null;
      let bootstrapSkipReason: string | null = null;
      try {
        bootstrap = parseExecutionPolicyBootstrapEnv(process.env);
        if (!bootstrap) {
          bootstrapSkipReason =
            'PAPERCLIP_EXECUTION_MODE bootstrap env is not kubernetes-forced (absent or "any")';
        }
      } catch (err) {
        bootstrapSkipReason = `PAPERCLIP_EXECUTION_MODE bootstrap env failed to parse: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
      if (bootstrap) {
        await environmentsSvc.ensureKubernetesEnvironment(
          agent.companyId,
          bootstrap.kubernetesConfig,
        );
        kubernetesEnvironment =
          await environmentsSvc.findKubernetesEnvironment(agent.companyId);
      } else {
        logger.warn(
          {
            runId: run.id,
            agentId: agent.id,
            companyId: agent.companyId,
            reason: bootstrapSkipReason,
          },
          "executionMode=kubernetes is persisted but the bootstrap env cannot provision a managed Kubernetes environment; skipping lazy provisioning for this company (the run will fail with the explicit no-managed-environment error)",
        );
      }
    }
    if (!kubernetesEnvironment) {
      throw new Error(
        "Instance execution policy requires the Kubernetes sandbox provider " +
          "(executionMode=kubernetes) but no managed Kubernetes environment is " +
          "configured for this company. Configure one (PAPERCLIP_K8S_* env on the " +
          "cloud instance) before running agents; refusing to fall back to local execution.",
      );
    }
    if (kubernetesEnvironment.id !== selectedEnvironmentId) {
      logger.info(
        {
          runId: run.id,
          issueId,
          agentId: agent.id,
          resolvedEnvironmentId: selectedEnvironmentId,
          forcedKubernetesEnvironmentId: kubernetesEnvironment.id,
        },
        "Forcing run onto the managed Kubernetes environment (executionMode=kubernetes)",
      );
    }
    selectedEnvironmentId = kubernetesEnvironment.id;
  }
  const knownEnvironments = new Map<string, Environment>();
  if (prefetchedCandidateEnvironmentResult.status === "fulfilled" && prefetchedCandidateEnvironmentResult.value) {
    knownEnvironments.set(prefetchedCandidateEnvironmentResult.value.id, prefetchedCandidateEnvironmentResult.value);
  }
  knownEnvironments.set(localEnvironment.id, localEnvironment);
  if (managedSandboxEnvironment) knownEnvironments.set(managedSandboxEnvironment.id, managedSandboxEnvironment);
  if (kubernetesEnvironment) knownEnvironments.set(kubernetesEnvironment.id, kubernetesEnvironment);
  let selectedEnvironmentForConfig: Environment | null = null;
  if (selectedEnvironmentId) {
    const known = knownEnvironments.get(selectedEnvironmentId);
    if (known) {
      selectedEnvironmentForConfig = known;
    } else if (selectedEnvironmentId === candidateEnvironmentId && prefetchedCandidateEnvironmentResult.status === "rejected") {
      throw prefetchedCandidateEnvironmentResult.reason;
    } else {
      selectedEnvironmentForConfig = await environmentsSvc.getById(selectedEnvironmentId);
    }
  }
  if (environmentResolution.source === "instance" && (!selectedEnvironmentForConfig || selectedEnvironmentForConfig.status !== "active")) {
    let fallbackEnvironment: Environment | null = null;
    if (managedSandboxOnly && !providerApiPlacement && !startsNoHostProcess) {
      fallbackEnvironment =
        managedSandboxEnvironment ??
        (typeof environmentsSvc.findManagedExecutionEnvironment === "function"
          ? await environmentsSvc.findManagedExecutionEnvironment(agent.companyId)
          : await environmentsSvc.findManagedSandboxEnvironment(agent.companyId));
      if (!fallbackEnvironment) {
        throw new ManagedSandboxUnavailableError();
      }
    } else {
      fallbackEnvironment = localEnvironment;
    }
    logger.warn(
      {
        runId: run.id,
        agentId: agent.id,
        companyId: agent.companyId,
        instanceDefaultEnvironmentId: selectedEnvironmentId,
        fallbackEnvironmentId: fallbackEnvironment.id,
      },
      "Instance default environment is not active or not found; falling back to default active environment",
    );
    selectedEnvironmentId = fallbackEnvironment.id;
    selectedEnvironmentForConfig = fallbackEnvironment;
  }
  const isNativeCompletionReview =
    !controllerOnly && readNativeReviewAssignmentContext(context) !== null;
  let detachedCrossStorageReview = false;
  if (isNativeCompletionReview && issueRef && selectedEnvironmentForConfig) {
    const issueBoundWorkspaceId = readNonEmptyString(issueRef.executionWorkspaceId);
    const issueBoundWorkspace =
      issueBoundWorkspaceId && issueBoundWorkspaceId !== requestedExecutionWorkspaceId
        ? await executionWorkspacesSvc.getStoredById(agent.companyId, issueBoundWorkspaceId)
        : existingExecutionWorkspace;
    const retainedStorageMismatch = Boolean(
      issueBoundWorkspace && (
        (readRemoteWorkspaceAuthority(issueBoundWorkspace.metadata) !== null &&
          !supportsRemoteWorkspaceExecution(agent.adapterType, selectedEnvironmentForConfig.driver)) ||
        evaluateRetainedPluginTaskWorkspaceOwnership({
          workspace: issueBoundWorkspace,
          agentId: agent.id,
          adapterType: agent.adapterType,
          environment: selectedEnvironmentForConfig,
          allowDetachOnReassignment: !persistedNativeExecutionInput,
          issueId,
          issueExecutionWorkspaceId: issueRef.executionWorkspaceId,
        }) === "mismatch" ||
        (issueBoundWorkspace.providerType === "local_fs" &&
          supportsRemoteWorkspaceExecution(agent.adapterType, selectedEnvironmentForConfig.driver))
      ),
    );
    if (retainedStorageMismatch) {
      detachedCrossStorageReview = true;
    } else if (
      projectExecutionWorkspacePolicy?.storageProviderPluginId ||
      (executionProjectId && (workspaceProjectContext?.hasWorkspace || hasSelectedWorkspaceSource))
    ) {
      const providers =
        input.preloaded?.projectWorkspaceProviders ??
        (await listProjectWorkspaceProviders(db, agent.companyId));
      const storageCompatibility = evaluateProjectStorageEnvironment({
        storageProviderPluginId: projectExecutionWorkspacePolicy?.storageProviderPluginId ?? null,
        providers,
        environment: selectedEnvironmentForConfig,
        adapterType: agent.adapterType,
      });
      detachedCrossStorageReview = !storageCompatibility.compatible;
    }
  }
  if (detachedCrossStorageReview) {
    effectiveExecutionWorkspaceMode = "isolated_workspace";
    if (!persistedNativeExecutionWorkspaceId) {
      requestedExecutionWorkspaceId = null;
      existingExecutionWorkspace = null;
    }
  }
  if (existingExecutionWorkspace && issueId && !controllerOnly && !fresh
    && existingExecutionWorkspace.id === readNonEmptyString(issueRef?.executionWorkspaceId)
    && shouldReopenClosedBoundExecutionWorkspace(existingExecutionWorkspace, issueId)) {
    const [boundIssue] = await db.select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, agent.companyId)));
    if (!boundIssue) throw new Error("Execution workspace issue is unavailable");
    const actor = { agentId: agent.id, actorType: "agent" };
    const reopened = await executionWorkspacesSvc.reopenClosedIsolatedExecutionWorkspaceForIssue({
      workspaceId: existingExecutionWorkspace.id,
      issue: boundIssue,
      actor,
      authorizationActor: { type: "agent", agentId: agent.id, companyId: agent.companyId, source: "agent_jwt", runId: run.id,
        onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId },
    });
    if (!reopened.ok) throw new Error(reopened.message, { cause: reopened.cause });
    if (reopened.reopened) {
      await executionWorkspacesSvc.clearReopenPendingConsumptionForUnconsumedReopen({
        workspaceId: existingExecutionWorkspace.id, issue: boundIssue, actor, expectedGeneration: reopened.generation,
      });
    }
    if (!reopened.reopened && reopened.detached) {
      const detachedWorkspaceId = existingExecutionWorkspace.id;
      existingExecutionWorkspace = null;
      requestedExecutionWorkspaceId = null;
      if (issueRef) {
        issueRef.executionWorkspaceId = null;
        issueRef.executionWorkspacePreference = null;
      }
      if (taskWorkspaceIntent?.selection.kind === "existing" && taskWorkspaceIntent.selection.workspaceId === detachedWorkspaceId) {
        taskWorkspaceIntent = null;
      }
      if (boundSourceWorkspace?.id === detachedWorkspaceId) boundSourceWorkspace = null;
    } else {
      existingExecutionWorkspace = await executionWorkspacesSvc.getStoredById(agent.companyId, existingExecutionWorkspace.id);
    }
  }
  const retainedDirectory = input.task.freshWorkspace?.mode === "reuse_current_workspace" ? input.task.freshWorkspace : null;
  const retainedWorkspace = input.task.freshWorkspace?.mode === "resume_stopped_native_workspace"
    || input.task.freshWorkspace?.mode === "reuse_issue_workspace" ? input.task.freshWorkspace : retainedDirectory;
  if (retainedWorkspace && (issueRef?.executionWorkspaceId !== retainedWorkspace.workspaceId ||
      existingExecutionWorkspace?.id !== retainedWorkspace.workspaceId || existingExecutionWorkspace.cwd !== retainedWorkspace.cwd)) {
    throw new WorkspaceValidationFailure("The saved Retry workspace binding changed.", {
      workspaceValidation: { reason: retainedDirectory ? "isolated_task_directory_binding_mismatch"
        : retainedWorkspace.mode === "reuse_issue_workspace" ? "retry_workspace_binding_mismatch" : "stopped_native_workspace_binding_mismatch", issueId },
    });
  }
  const nativeRecoveryExecutionWorkspaceId =
    resolveNativeRecoveryExecutionWorkspaceBinding({
      bindingId: persistedNativeExecutionWorkspaceId,
      persistedWorkspaceFound: existingExecutionWorkspace !== null,
    });
  const workspaceReuseRequest =
    resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: requestedExecutionWorkspaceId,
      issueExecutionWorkspacePreference: controllerOnly ? null : nativeRecoveryExecutionWorkspaceId || retainedWorkspace
        ? "reuse_existing"
        : (issueRef?.executionWorkspacePreference ?? null),
      existingExecutionWorkspaceStatus:
        existingExecutionWorkspace?.status ?? null,
    });
  const requestedShouldReuseExisting =
    workspaceReuseRequest.requestedShouldReuseExisting;
  const reusableExistingExecutionWorkspace =
    workspaceReuseRequest.existingExecutionWorkspaceAvailable
      ? existingExecutionWorkspace
      : null;
  const workspaceOnBehalfOfUserId = responsibleUserId === "local-board" ? null : responsibleUserId;
  const workspaceAuthorizationActor = {
    type: "agent" as const,
    agentId: agent.id,
    companyId: agent.companyId,
    source: "agent_jwt" as const,
    runId: run.id,
    onBehalfOfUserId: workspaceOnBehalfOfUserId,
    ...(workspaceOnBehalfOfUserId && input.preloaded?.workspaceAccess?.onBehalfOfMemberships
      ? { onBehalfOfMemberships: input.preloaded.workspaceAccess.onBehalfOfMemberships }
      : {}),
  };
  const workspaceAccessPromise = (async () => {
    if (!controllerOnly && !persistedNativeExecutionInput && !nativeRecoveryExecutionWorkspaceId) {
      if (detachedCrossStorageReview && issueId) {
        if (input.preloaded?.workspaceAccess) {
          await assertTaskWorkspaceExecutionAccess(
            db,
            workspaceAuthorizationActor,
            agent.companyId,
            { issueId, detachedTaskDirectory: true },
            input.preloaded.workspaceAccess,
          );
        } else {
          await assertTaskWorkspaceExecutionAccess(db, workspaceAuthorizationActor, agent.companyId, {
            issueId,
            detachedTaskDirectory: true,
          });
        }
      } else {
        const workspaceRequiringAccess = reusableExistingExecutionWorkspace ?? boundSourceWorkspace;
        if (workspaceRequiringAccess && issueId) {
          if (input.preloaded?.workspaceAccess) {
            await assertTaskWorkspaceExecutionAccess(
              db,
              workspaceAuthorizationActor,
              agent.companyId,
              { issueId, workspaceId: workspaceRequiringAccess.id },
              {
                ...input.preloaded.workspaceAccess,
                workspace: input.preloaded.workspaceAccess.workspace ?? workspaceRequiringAccess,
              },
            );
          } else {
            await assertTaskWorkspaceExecutionAccess(
              db,
              workspaceAuthorizationActor,
              agent.companyId,
              { issueId, workspaceId: workspaceRequiringAccess.id },
            );
          }
        } else if (!controllerOnly && executionProjectId && (hasSelectedWorkspaceSource || workspaceProjectContext?.hasWorkspace)) {
          await assertTaskWorkspaceSourceProjectAccess(db, workspaceAuthorizationActor, agent.companyId, executionProjectId);
        }
      }
    }
  })();
  workspaceAccessPromise.catch(() => {});

  const requestedReusableExecutionWorkspaceConfig =
    reusableExistingExecutionWorkspace?.config ?? null;
  const nativeChatWorkspaceScopePromise =
    controllerOnly || detachedCrossStorageReview || input.preloaded?.knownNotExternalChatChannel === true
      ? Promise.resolve(null)
      : findNativeChatWorkspaceScope(db, {
          adapterType: agent.adapterType,
          environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
          companyId: agent.companyId,
          agentId: agent.id,
          issueId,
          ...(fresh ? { freshAttemptId: run.id } : {}),
          admittedCwd: nativeExecutionUsesTaskWorkspace(persistedNativeExecutionInput)
            ? persistedNativeExecutionInput.workspace.cwd : null,
        });
  nativeChatWorkspaceScopePromise.catch(() => {});

  const needExecutionWorkspaceHolder = Boolean(
    !controllerOnly &&
    !detachedCrossStorageReview &&
    !nativeRecoveryExecutionWorkspaceId &&
    reusableExistingExecutionWorkspace &&
    effectiveExecutionWorkspaceMode === "shared_workspace" &&
    selectedEnvironmentForConfig?.driver !== "local" &&
    selectedEnvironmentForConfig?.driver !== "ssh",
  );
  const executionWorkspaceHolderPromise = needExecutionWorkspaceHolder
    ? input.preloaded?.executionWorkspaceHolder?.workspaceId === reusableExistingExecutionWorkspace!.id
      ? input.preloaded.executionWorkspaceHolder.promise
      : findExecutionWorkspaceHolder({
          companyId: agent.companyId,
          executionWorkspaceId: reusableExistingExecutionWorkspace!.id,
          excludeRunId: run.id,
        })
    : Promise.resolve(null);
  executionWorkspaceHolderPromise.catch(() => {});

  const needSharedWorkspaceHolder = Boolean(
    !controllerOnly &&
    issueRef?.projectWorkspaceId &&
    effectiveExecutionWorkspaceMode === "shared_workspace",
  );
  const sharedWorkspaceHolderPromise = needSharedWorkspaceHolder
    ? findSharedWorkspaceHolder({
        companyId: agent.companyId,
        projectWorkspaceId: issueRef!.projectWorkspaceId!,
        excludeIssueId: issueRef!.id,
        excludeRunId: run.id,
        honorIsolatedWorkspaceModes: runtimeWorkspaceSelectionEnabled,
      })
    : Promise.resolve(null);
  sharedWorkspaceHolderPromise.catch(() => {});

  const [
    workspaceAccessSettled,
    nativeChatScopeSettled,
    executionHolderSettled,
    sharedHolderSettled,
  ] = await Promise.allSettled([
    workspaceAccessPromise,
    nativeChatWorkspaceScopePromise,
    executionWorkspaceHolderPromise,
    sharedWorkspaceHolderPromise,
  ]);
  if (workspaceAccessSettled.status === "rejected") throw workspaceAccessSettled.reason;
  if (nativeChatScopeSettled.status === "rejected") throw nativeChatScopeSettled.reason;
  const nativeChatWorkspaceScope = nativeChatScopeSettled.value;
  let nativeChatExpectedCwd = nativeChatWorkspaceScope
    ? nativeChatWorkspaceCwd(
        nativeChatWorkspaceScope,
        reusableExistingExecutionWorkspace,
        requestedShouldReuseExisting,
      )
    : null;
  if (
    nativeChatWorkspaceScope &&
    nativeExecutionUsesTaskWorkspace(persistedNativeExecutionInput) &&
    !nativeChatWorkspaceMatches({
      scope: nativeChatWorkspaceScope,
      expectedCwd: nativeChatExpectedCwd,
      execution: persistedNativeExecutionInput,
    })
  ) {
    // Never rewrite an admitted provider input or release ownership of an
    // older process whose permissions still include the shared agent home.
    throw new NativeRunnerOwnershipUnverifiedError(
      "native_chat_workspace_scope_mismatch",
    );
  }
  const materializeNativeChatWorktree = Boolean(
    nativeChatWorkspaceScope?.projectId && !persistedNativeExecutionInput && !existingExecutionWorkspace &&
    taskWorkspaceIntent?.selection.kind === "configured_source" &&
    taskWorkspaceIntent.selection.mode === "managed_isolated" &&
    requestedExecutionWorkspaceMode === "isolated_workspace" &&
    resolveEffectiveWorkspaceStrategyType(requestedExecutionWorkspaceMode, sourceWorkspaceConfig) === "git_worktree",
  );
  if (
    nativeChatWorkspaceScope &&
    ((!nativeChatExpectedCwd && !materializeNativeChatWorktree) ||
      executionProjectId !== nativeChatWorkspaceScope.projectId)
  ) {
    throw new ConfigurationIncompleteFailure(
      "External chat requires a task-owned isolated workspace. Select a managed isolated source or an existing task-owned isolated worktree; shared project workspaces cannot be used for external chat.",
      {
        configurationIncomplete: {
          reason: "native_chat_workspace_isolation_required",
          issueId,
        },
      },
    );
  }
  const sharedWorkspaceConcurrency = resolveSharedWorkspaceConcurrency({
    projectPolicy: projectExecutionWorkspacePolicy,
    issueSettings: issueExecutionWorkspaceSettings,
  });
  // A reused shared execution workspace (for example one a child task inherited from a
  // parent whose run is still live) follows the same policy as a shared project workspace:
  // only an explicit "allow" is unsupported outside local/SSH; otherwise wait for the holder.
  // A holder silent past the staleness cutoff is still running, so its folder is not free:
  // fail rather than overlap it or wait on it forever.
  if (needExecutionWorkspaceHolder && reusableExistingExecutionWorkspace) {
    if (executionHolderSettled.status === "rejected") throw executionHolderSettled.reason;
    const executionWorkspaceHolder = executionHolderSettled.value;
    if (executionWorkspaceHolder) {
      if (executionWorkspaceHolder.stale) {
        throw new ConfigurationIncompleteFailure(`This environment cannot place concurrent agents in one physical shared folder, and run ${executionWorkspaceHolder.runId} still holds this shared execution workspace after more than an hour without output. Use local/SSH sharing or isolated task workspaces.`, {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId, holderRunId: executionWorkspaceHolder.runId, holderStale: true },
        });
      }
      if (sharedWorkspaceConcurrency === "allow") {
        throw new ConfigurationIncompleteFailure("This environment cannot place concurrent agents in one physical shared folder. Use local/SSH sharing or isolated task workspaces.", {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId },
        });
      }
      throw new WorkspaceBusyDeferral({
        holder: executionWorkspaceHolder,
        executionWorkspaceId: reusableExistingExecutionWorkspace.id,
        deferralAttempt:
          run.scheduledRetryReason === WORKSPACE_BUSY_RETRY_REASON
            ? (run.scheduledRetryAttempt ?? 0)
            : 0,
        wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
      });
    }
  }
  // A live holder is always consulted for shared workspaces. Depending on policy and the final
  // execution target it either remains the existing deferral gate or becomes dispatch context.
  // Local/SSH folders never take an exclusive workspace lock, including when older
  // project or issue settings request serialization. Sandbox protection still uses
  // the existing holder staleness and workspace_busy retry ladder.
  if (needSharedWorkspaceHolder && issueRef?.projectWorkspaceId) {
    if (sharedHolderSettled.status === "rejected") throw sharedHolderSettled.reason;
    const workspaceHolder = sharedHolderSettled.value;
    if (workspaceHolder) {
      const environmentDriver =
        selectedEnvironmentForConfig?.driver ?? null;
      if (!nativeRecoveryExecutionWorkspaceId && sharedWorkspaceConcurrency === "allow" &&
          (executionForcedToKubernetes || (environmentDriver !== "local" && environmentDriver !== "ssh"))) {
        throw new ConfigurationIncompleteFailure("This environment cannot place concurrent agents in one physical shared folder. Use local/SSH sharing or isolated task workspaces.", {
          configurationIncomplete: { reason: "shared_realization_unsupported", issueId },
        });
      }
      const shouldSerialize =
        sharedWorkspaceConcurrency !== "allow" &&
        (executionForcedToKubernetes ||
          (environmentDriver !== "local" &&
            environmentDriver !== "ssh"));
      if (shouldSerialize) {
        throw new WorkspaceBusyDeferral({
          holder: workspaceHolder,
          projectWorkspaceId: issueRef.projectWorkspaceId,
          deferralAttempt:
            run.scheduledRetryReason === WORKSPACE_BUSY_RETRY_REASON
              ? (run.scheduledRetryAttempt ?? 0)
              : 0,
          wasIssueAssignee: issueContext?.assigneeAgentId === agent.id,
        });
      }

      const holderIssueLabel =
        workspaceHolder.issueIdentifier ?? workspaceHolder.issueId;
      concurrentWorkspaceNote =
        `shared workspace is concurrently held by run ${workspaceHolder.runId} (issue ${holderIssueLabel}); ` +
        "expect concurrent mutations, coordinate via commits";
      logger.info(
        {
          event: "shared_workspace_concurrent_dispatch",
          runId: run.id,
          issueId: issueRef.id,
          projectWorkspaceId: issueRef.projectWorkspaceId,
          holderRunId: workspaceHolder.runId,
          holderIssueId: workspaceHolder.issueId,
          sharedWorkspaceConcurrency,
          environmentDriver,
          executionForcedToKubernetes,
        },
        "Dispatching alongside a live shared-workspace holder",
      );
    }
  }
  if (!controllerOnly && !detachedCrossStorageReview && taskWorkspaceIntent && !boundSourceWorkspace && !nativeRecoveryExecutionWorkspaceId) {
    await executionWorkspacesSvc.validateStoredSelectionForRun({ companyId: agent.companyId,
      actor: { type: "agent", agentId: agent.id, companyId: agent.companyId, runId: run.id, source: "agent_jwt", onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId },
      selection: taskWorkspaceIntent.selection, issueId,
      preserveImplicitDefaultSettings: ["project", "task_default"].includes(taskWorkspaceIntent.source) });
  }
  const explicitTaskDirectory = !controllerOnly && (
    detachedCrossStorageReview || taskWorkspaceIntent?.selection.kind === "task_directory"
  );
  const explicitDirectoryStrategies = [
    ...(reusableExistingExecutionWorkspace?.providerType === "adapter_managed" ? [config.workspaceStrategy] : []),
    issueAssigneeOverrides?.adapterConfig?.workspaceStrategy,
    projectExecutionWorkspacePolicy?.workspaceStrategy, issueExecutionWorkspaceSettings?.workspaceStrategy];
  // RC-58: a native restart re-prepares its admitted workspace. When that is
  // the task's own bound directory (for example a fresh Retry attempt), it keeps
  // its directory strategy; it never becomes the base of a new git worktree.
  const boundTaskDirectory = !controllerOnly && !fresh && issueId !== null && issueRef !== null &&
    (!nativeRecoveryExecutionWorkspaceId || nativeRecoveryExecutionWorkspaceId === issueRef.executionWorkspaceId) &&
    requestedShouldReuseExisting && requestedExecutionWorkspaceMode === "isolated_workspace" &&
    !workspaceProjectContext?.hasWorkspace && !issueRef.projectWorkspaceId &&
    taskWorkspaceIntent?.selection.kind !== "configured_source" &&
    (taskWorkspaceIntent?.selection.kind !== "existing" || taskWorkspaceIntent.selection.workspaceId === issueRef.executionWorkspaceId) &&
    (await isBoundIsolatedTaskDirectory({ companyId: agent.companyId, issueId,
      workspaceId: issueRef.executionWorkspaceId, workspace: reusableExistingExecutionWorkspace }) ||
      (selectedEnvironmentForConfig?.driver === "plugin" && agent.adapterType === "paperclip_runner" &&
        isBoundPluginTaskDirectory({ companyId: agent.companyId, issueId,
          workspaceId: issueRef.executionWorkspaceId, workspace: reusableExistingExecutionWorkspace,
          owner: { agentId: agent.id, environmentId: selectedEnvironmentForConfig.id,
            pluginKey: parseObject(selectedEnvironmentForConfig.config).pluginKey ?? null,
            driverKey: parseObject(selectedEnvironmentForConfig.config).driverKey ?? null } })));
  const reuseTaskDirectory = boundTaskDirectory && explicitDirectoryStrategies.every(value => {
    const strategy = parseObject(value);
    return Object.keys(strategy).length === 0 || (Object.keys(strategy).length === 1 && strategy.type === "project_primary");
  });
  if (retainedDirectory && !boundTaskDirectory) throw new WorkspaceValidationFailure("The saved Retry task directory is unavailable.", {
    workspaceValidation: { reason: "isolated_task_directory_binding_mismatch", issueId },
  });
  // When preparation will detach and replace the retained plugin task workspace
  // (for example, a peer review or reassignment in the same plugin environment),
  // the new run starts without a retained workspace and must select a repository-free
  // task directory instead of inheriting a default git_worktree strategy.
  const canReplaceTaskDirectory = Boolean(
    issueRef &&
    !executionProjectId &&
    !issueRef.projectWorkspaceId &&
    !taskWorkspaceIntent &&
    !input.task.freshWorkspace &&
    !nativeRecoveryExecutionWorkspaceId &&
    !persistedNativeExecutionInput,
  );
  let detachedPluginWorkspaceId: string | null = null;
  if (!controllerOnly && !detachedCrossStorageReview && selectedEnvironmentForConfig) {
    for (const workspace of [existingExecutionWorkspace, reusableExistingExecutionWorkspace]) {
      if (!workspace) continue;
      const workspaceOwnerAgentId = parseObject(workspace.metadata?.runnerTaskWorkspaceOwner).agentId;
      if (
        evaluateRetainedPluginTaskWorkspaceOwnership({
          workspace,
          agentId: agent.id,
          adapterType: agent.adapterType,
          environment: selectedEnvironmentForConfig,
          allowDetachOnReassignment: !nativeRecoveryExecutionWorkspaceId && !persistedNativeExecutionInput,
          canReplaceTaskDirectory:
            canReplaceTaskDirectory &&
            (issueContext?.assigneeAgentId === agent.id || workspaceOwnerAgentId !== agent.id),
          issueId,
          issueExecutionWorkspaceId: issueRef?.executionWorkspaceId ?? null,
        }) === "detach_and_replace"
      ) {
        detachedPluginWorkspaceId = workspace.id;
        break;
      }
    }
  }
  const useIsolatedTaskDirectory = !controllerOnly && issueRef !== null && (detachedCrossStorageReview || reuseTaskDirectory || (fresh && !workspaceProjectContext?.hasWorkspace && !issueRef.projectWorkspaceId) || shouldUseIsolatedTaskDirectory({
    trustPreset: trustPreset.kind,
    environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
    adapterType: agent.adapterType,
    mode: requestedExecutionWorkspaceMode,
    hasProjectWorkspace: workspaceProjectContext?.hasWorkspace ?? false,
    projectWorkspaceId: issueRef.projectWorkspaceId,
    hasSelectedExecutionWorkspace:
      Boolean(
        (issueRef.executionWorkspaceId && issueRef.executionWorkspaceId !== detachedPluginWorkspaceId) ||
        (boundSourceWorkspace && boundSourceWorkspace.id !== detachedPluginWorkspaceId),
      ) ||
      (requestedShouldReuseExisting &&
        (!detachedPluginWorkspaceId ||
          (reusableExistingExecutionWorkspace?.id !== detachedPluginWorkspaceId &&
            existingExecutionWorkspace?.id !== detachedPluginWorkspaceId))) ||
      (taskWorkspaceIntent?.selection.kind === "existing" &&
        taskWorkspaceIntent.selection.workspaceId !== detachedPluginWorkspaceId),
    workspaceStrategies: [
      config.workspaceStrategy,
      issueAssigneeOverrides?.adapterConfig?.workspaceStrategy,
      projectExecutionWorkspacePolicy?.workspaceStrategy,
      issueExecutionWorkspaceSettings?.workspaceStrategy,
    ],
  }));
  return {
    persistedRunnerProfile,
    persistedNativeExecutionInput,
    isDotRun,
    providerApiPlacement,
    existingExecutionWorkspace,
    nativeRecoveryExecutionWorkspaceId,
    workspaceReuseRequest,
    requestedShouldReuseExisting,
    reusableExistingExecutionWorkspace,
    requestedReusableExecutionWorkspaceConfig,
    localEnvironment,
    resolvedInstanceSettings,
    environmentResolution,
    effectiveExecutionWorkspaceMode,
    executionPolicy,
    selectedEnvironmentId,
    selectedEnvironmentForConfig,
    nativeChatWorkspaceScope,
    nativeChatExpectedCwd,
    materializeNativeChatWorktree,
    explicitTaskDirectory,
    useIsolatedTaskDirectory,
    detachedCrossStorageReview,
    concurrentWorkspaceNote,
  };
}
