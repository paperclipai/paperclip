import { RetainedSandboxAbsentError, resumeReplyFailedSentinel } from "./retained-sandbox-absent-error.js";
import { freshWorkspaceSchema } from "@paperclipai/plugin-sdk";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { prepareRemoteWorkspace, readRemoteWorkspaceAuthority, remoteWorkspaceRepositoryPath, supportsSshRemoteWorkspace } from "./remote-workspaces.js";
export interface VerifiedEnvironmentAccessProof {
  readonly companyId: string;
  readonly environmentId: string;
  readonly agentId: string | null | undefined;
  readonly actingUserId: string | null;
}

const verifiedEnvironmentAccessProofs = new WeakSet<VerifiedEnvironmentAccessProof>();

/**
 * Centralized environment run orchestrator.
 *
 * Owns the full environment lifecycle for a heartbeat run:
 *   1. Resolve selected environment
 *   2. Validate environment is active and allowed
 *   3. Acquire or resume lease
 *   4. Realize workspace in the environment
 *   5. Resolve execution target for the adapter
 *   6. Release / retain / fail lease according to policy
 *   7. Record activity and operator-visible status
 *
 * Heartbeat callers delegate to this service instead of inlining
 * environment resolution, lease management, workspace realization,
 * and transport logic.
 */

import { environmentLeases, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { remoteExecutionHasReleased } from "./remote-execution-termination.js";
import { remoteRecoveryLeaseMismatch, type RemoteRecoveryLeaseMismatchField } from "./native-runtime/remote-recovery-lease-mismatch.js";
import { EnvironmentProviderUnavailableError, readTransientLeaseAcquisitionFailure } from "./environment-provider-unavailable-error.js";
import { injectLeaseAcquisitionFault } from "./environment-lease-fault-injection.js";
import { findReusableSandboxResumeError } from "./reusable-sandbox-resume-error.js";
import { findPluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";
import { findPluginRunnerTaskCleanupPendingError, isRetryablePluginTaskCleanupReason } from "./plugin-runner-task-cleanup-pending-error.js";
import {
  classifyPluginTaskRpcError,
  isNonRetryablePluginTaskError,
  readPluginRpcErrorCodeName,
  readPluginTaskError,
} from "./plugin-task-error.js";
import { ConfigurationIncompleteFailure } from "./configuration-incomplete.js";
import { isManagedEnvironmentArchivedForUnavailableProvider } from "./managed-environment-archive.js";
import { SSH_WORKSPACE_PATH_UNAVAILABLE, SshWorkspacePathUnavailableError } from "./ssh-workspace-path-reason.js";
import { newTaskHostRunHarness } from "./native-runtime/native-warm-capability.js";
import type {
  Environment,
  EnvironmentLease,
  EnvironmentLeasePolicy,
  EnvironmentLeaseStatus,
  ExecutionWorkspace,
  ExecutionWorkspaceConfig,
  IssueExecutionWorkspaceSettings,
} from "@paperclipai/shared";
import {
  resolveRunnerEnvironmentForRun,
  resolveRunnerReconnectGraceMsForRun,
  runnerLifecycleDefaultNeedsLeaseProbe,
  resolveWarmRunnerIdleTimeoutMsForRun,
} from "./runner-environment-lifecycle.js";
import { assertEnvironmentCompanyBinding, environmentService, toEnvironmentLease } from "./environments.js";
import {
  environmentRuntimeService,
  buildEnvironmentLeaseContext,
  type EnvironmentRuntimeLeaseRecord,
  type EnvironmentRuntimeService,
  type ProviderResourceDisposition,
} from "./environment-runtime.js";
import { REUSABLE_SANDBOX_RESUME_BUDGET_MS, retryTransientResumeCall } from "./reusable-sandbox-resume-replacement.js";
import { ENVIRONMENT_DRIVER_TRAITS } from "./environment-driver-traits.js";
import type { PluginTaskDescription } from "./environment-task-runtime.js";
import { unlaunchedPortableTaskLease } from "./plugin-task-ownership.js";
import {
  resolveEnvironmentExecutionTarget,
  resolveEnvironmentExecutionTransport,
  type PreResolvedSandboxTargetConfig,
} from "./environment-execution-target.js";
import { parseEnvironmentDriverConfig } from "./environment-config.js";
import {
  adapterExecutionTargetToRemoteSpec,
  type AdapterExecutionTarget,
  type AdapterRemoteExecutionSpec,
  type AdapterWorkspaceRealization,
  type SandboxLeaseAcquisition,
} from "@paperclipai/adapter-utils/execution-target";
import type { DuplexObservabilityRecorder } from "@paperclipai/adapter-utils/duplex-observability";
import { buildWorkspaceRealizationRequest } from "./workspace-realization.js";
import { executionWorkspaceService } from "./execution-workspaces.js";
import { redactCurrentUserValue } from "../log-redaction.js";
import { sanitizeRecord } from "../redaction.js";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";
import { parseObject } from "../adapters/utils.js";
import type { RealizedExecutionWorkspace } from "./workspace-runtime.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

/**
 * Awaits all promises to settle before throwing the first rejection so an
 * in-flight write (such as `updateLeaseMetadata`) can never outlive a failed
 * caller and race with subsequent lease cleanup.
 */
async function allSettledOrThrow<T extends readonly Promise<unknown>[]>(
  promises: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as {
    [K in keyof T]: Awaited<T[K]>;
  };
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

/**
 * Same-run plugin task recovery refuses to start a replacement task when a
 * prior lease is not this run's runner task, or when the prior task's stop is
 * not confirmed. Both refusals carry a stable code so run-failure reporting
 * groups each one separately. The message stays the bare code because
 * restart recovery matches it.
 */
const NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH = "native_plugin_recovery_lease_mismatch";
const NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED = "native_plugin_recovery_termination_unconfirmed";

export type EnvironmentErrorCode =
  | "environment_not_found"
  | "environment_inactive"
  | "unsupported_environment"
  | "unsupported_adapter_environment"
  | "probe_failed"
  | "lease_acquire_failed"
  | "workspace_realization_failed"
  | "transport_resolution_failed"
  | "lease_release_failed"
  | "lease_cleanup_failed";

export class EnvironmentRunError extends Error {
  code: EnvironmentErrorCode;
  environmentId?: string;
  driver?: string;
  provider?: string;
  cause?: unknown;

  constructor(
    code: EnvironmentErrorCode,
    message: string,
    details?: {
      environmentId?: string;
      driver?: string;
      provider?: string;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "EnvironmentRunError";
    this.code = code;
    this.environmentId = details?.environmentId;
    this.driver = details?.driver;
    this.provider = details?.provider;
    this.cause = details?.cause;
  }
}

// ---------------------------------------------------------------------------
// Orchestration result types
// ---------------------------------------------------------------------------

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonValuesEqual(v, b[i]));
  const aRec = a as Record<string, unknown>, bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec).filter((k) => aRec[k] !== undefined), bKeys = Object.keys(bRec).filter((k) => bRec[k] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every((k) => Object.prototype.hasOwnProperty.call(bRec, k) && jsonValuesEqual(aRec[k], bRec[k]));
}

export interface EnvironmentAcquisitionResult {
  environment: Environment;
  lease: EnvironmentLease;
  leaseContext: ReturnType<typeof buildEnvironmentLeaseContext>;
  executionTransport: Record<string, unknown> | null;
  /** Present when `deferActivityLog: true`; callers must await it before execution starts. */
  activityLogPromise?: Promise<void>;
  pluginTaskDescription?: PluginTaskDescription;
  sandboxLeaseAcquisition?: SandboxLeaseAcquisition;
  /** Secret-free sandbox target config validated during lease acquisition. */
  preResolvedSandboxConfig?: PreResolvedSandboxTargetConfig;
}

function toPreResolvedSandboxTargetConfig(
  environment: Pick<Environment, "driver" | "config">,
): PreResolvedSandboxTargetConfig | undefined {
  if (environment.driver !== "sandbox") return undefined;
  const parsed = parseEnvironmentDriverConfig(environment);
  if (parsed.driver !== "sandbox") return undefined;
  return {
    provider: parsed.config.provider,
    timeoutMs: "timeoutMs" in parsed.config ? parsed.config.timeoutMs : null,
    runnerLifecycleMode: parsed.config.runnerLifecycleMode,
    runnerIdleTimeoutMs: parsed.config.runnerIdleTimeoutMs,
    reuseLease: parsed.config.reuseLease,
    streamRunLogs: parsed.config.streamRunLogs,
  };
}

export interface EnvironmentRealizationResult {
  lease: EnvironmentLease;
  workspaceRealization: Record<string, unknown>;
  executionTarget: AdapterExecutionTarget | null;
  remoteExecution: AdapterRemoteExecutionSpec | null;
  persistedExecutionWorkspace: ExecutionWorkspace | null;
}

export interface EnvironmentReleaseResult {
  released: EnvironmentRuntimeLeaseRecord[];
  errors: Array<{ leaseId: string; error: unknown }>;
}

function firstNonEmptyLine(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line) return line;
  }
  return null;
}

function formatProvisionFailureDetail(result: {
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}): string {
  if (result.timedOut) {
    return "provision command timed out";
  }
  const signal = typeof result.signal === "string" && result.signal.trim().length > 0
    ? ` (signal ${result.signal.trim()})`
    : "";
  const detail = firstNonEmptyLine(result.stderr) ?? firstNonEmptyLine(result.stdout);
  const status = `exit code ${result.exitCode ?? "null"}${signal}`;
  return detail ? `${status}: ${detail}` : status;
}

// ---------------------------------------------------------------------------
// Service factory
// ---------------------------------------------------------------------------

export function environmentRunOrchestrator(
  db: Db,
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    environmentRuntime?: EnvironmentRuntimeService;
    reattachResumeRetryBudgetMs?: number;
  } = {},
) {
  const reattachResumeRetryBudgetMs = options.reattachResumeRetryBudgetMs ?? REUSABLE_SANDBOX_RESUME_BUDGET_MS;
  const environmentsSvc = environmentService(db);
  const executionWorkspacesSvc = executionWorkspaceService(db);
  const environmentRuntime = options.environmentRuntime ?? environmentRuntimeService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });

  /**
   * Resolve the selected environment for a run. The caller passes the concrete
   * selected environment id plus the built-in local fallback id used to lazily
   * ensure the local environment row exists.
   */
  async function resolveEnvironment(input: {
    companyId: string;
    selectedEnvironmentId: string;
    localEnvironmentId: string;
  }): Promise<Environment> {
    const environmentId = input.selectedEnvironmentId || input.localEnvironmentId;

    if (environmentId === input.localEnvironmentId) {
      const environment = await environmentsSvc.ensureLocalEnvironment(input.companyId);
      if (!environment) {
        throw new EnvironmentRunError("environment_not_found", `Environment "${environmentId}" not found.`, {
          environmentId,
        });
      }
      if (environment.status !== "active") {
        throw new EnvironmentRunError("environment_inactive", `Environment "${environment.name}" is not active (status: ${environment.status}).`, {
          environmentId: environment.id,
          driver: environment.driver,
        });
      }
      await assertEnvironmentCompanyBinding(db, environment.id, input.companyId);
      return environment;
    }

    const [environmentResult, bindingResult] = await Promise.allSettled([
      environmentsSvc.getById(environmentId),
      assertEnvironmentCompanyBinding(db, environmentId, input.companyId),
    ]);
    if (environmentResult.status === "rejected") throw environmentResult.reason;
    const environment = environmentResult.value;
    if (!environment) {
      throw new EnvironmentRunError("environment_not_found", `Environment "${environmentId}" not found.`, {
        environmentId,
      });
    }
    if (environment.status !== "active") {
      const inactive = new EnvironmentRunError("environment_inactive", `Environment "${environment.name}" is not active (status: ${environment.status}).`, {
        environmentId: environment.id,
        driver: environment.driver,
      });
      // The managed-environment reconciler archives a platform-managed row
      // while its provider plugin is not running and reactivates it when the
      // provider is back. Before any lease or agent work, that is a provider
      // outage: retry it with the bounded bootstrap budget. Every other
      // inactive environment needs its owner to reactivate it or choose
      // another environment, so it stays a permanent failure.
      if (isManagedEnvironmentArchivedForUnavailableProvider(environment)) {
        if (bindingResult.status === "rejected") throw bindingResult.reason;
        throw new EnvironmentProviderUnavailableError({
          environmentId: environment.id,
          environmentName: environment.name,
          driver: environment.driver,
          evidence: { reason: "provider_unavailable_archived" },
          cause: inactive,
        });
      }
      throw inactive;
    }
    if (bindingResult.status === "rejected") throw bindingResult.reason;
    return environment;
  }

  /**
   * The SSH user cannot create or enter the environment's remote workspace
   * path. Only the environment owner can change the path or the host's
   * permissions, so the run stops as a configuration gap before dispatch.
   */
  function sshWorkspacePathConfigurationFailure(
    input: { companyId: string; environment: Environment; issueId: string | null; agentId: string },
    err: SshWorkspacePathUnavailableError,
  ): ConfigurationIncompleteFailure {
    const failure = new ConfigurationIncompleteFailure(
      `Environment "${input.environment.name}" (${input.environment.driver}) cannot prepare its remote workspace path `
        + `"${err.remoteWorkspacePath}": ${err.message}`,
      {
        configurationIncomplete: {
          reason: SSH_WORKSPACE_PATH_UNAVAILABLE,
          companyId: input.companyId,
          agentId: input.agentId,
          issueId: input.issueId,
          environmentId: input.environment.id,
          environmentDriver: input.environment.driver,
          fingerprint: `ssh_workspace_path:${input.environment.id}`,
          actionUrl: "/company/settings/instance/environments",
        },
      },
    );
    failure.cause = err;
    return failure;
  }

  /**
   * Acquire an environment lease for a heartbeat run.
   * Wraps the runtime driver's acquire call with standardized error handling.
   */
  async function acquireLease(input: {
    companyId: string;
    environment: Environment;
    configuredEnvironment?: Environment;
    issueId: string | null;
    agentId: string;
    actingUserId?: string | null;
    heartbeatRunId: string;
    persistedExecutionWorkspace: Pick<ExecutionWorkspace, "id" | "mode"> | null;
    executionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
    runnerTaskProjectIds?: readonly string[];
    adapterType: string | null;
    warmRunnerIdleTimeoutMs?: number;
    runnerReconnectGraceMs?: number;
    onBeforeSlowAcquire?: () => Promise<void>;
  }): Promise<EnvironmentRuntimeLeaseRecord> {
    try {
      // Restart-chaos EP1 only; disarmed (always in production) this is one null check.
      injectLeaseAcquisitionFault({ companyId: input.companyId, environmentId: input.environment.id,
        heartbeatRunId: input.heartbeatRunId, issueId: input.issueId });
      return await environmentRuntime.acquireRunLease({ ...input, assertCompanyBinding: true });
    } catch (err) {
      if (err instanceof SshWorkspacePathUnavailableError) throw sshWorkspacePathConfigurationFailure(input, err);
      // Lease acquisition precedes any provider work, so a failure without a
      // definite non-transient status (HTTP 5xx/429, errno, acquisition
      // deadline, unfinished creation, database error) is retried by the setup
      // path with its bounded bootstrap budget. Saved-sandbox resume and
      // stopped-worker refusals keep their own, more specific classifications.
      const transient = findReusableSandboxResumeError(err)
        || findPluginWorkerUnavailableError(err)
        || findPluginRunnerTaskCleanupPendingError(err)
        ? null : readTransientLeaseAcquisitionFailure(err, { id: input.heartbeatRunId, companyId: input.companyId });
      throw new EnvironmentRunError(
        "lease_acquire_failed",
        `Failed to acquire lease for environment "${input.environment.name}" (${input.environment.driver}): ${err instanceof Error ? err.message : String(err)}`,
        {
          environmentId: input.environment.id,
          driver: input.environment.driver,
          cause: transient
            ? new EnvironmentProviderUnavailableError({ environmentId: input.environment.id, environmentName: input.environment.name,
              driver: input.environment.driver, evidence: transient, cause: err })
            : err,
        },
      );
    }
  }

  /**
   * Resolve the execution transport for an adapter based on the acquired lease.
   */
  async function resolveTransport(input: {
    companyId: string;
    adapterType: string;
    environment: Environment;
    leaseMetadata: Record<string, unknown> | null;
  }): Promise<Record<string, unknown> | null> {
    try {
      return await resolveEnvironmentExecutionTransport({
        db,
        companyId: input.companyId,
        adapterType: input.adapterType,
        environment: input.environment,
        leaseMetadata: input.leaseMetadata,
      });
    } catch (err) {
      throw new EnvironmentRunError(
        "transport_resolution_failed",
        `Failed to resolve execution transport for "${input.environment.name}": ${err instanceof Error ? err.message : String(err)}`,
        {
          environmentId: input.environment.id,
          driver: input.environment.driver,
          cause: err,
        },
      );
    }
  }

  /**
   * Full acquisition flow: resolve environment, acquire lease, resolve transport.
   * This is the primary entry point for heartbeat run setup.
   */
  async function acquireForRun(input: {
    companyId: string;
    selectedEnvironmentId: string;
    localEnvironmentId: string;
    adapterType: string;
    adapterConfig?: Record<string, unknown>;
    admittedLifecycleMode?: "warm" | "per_turn";
    managedAiCredentialIdentity?: string;
    issueId: string | null;
    heartbeatRunId: string;
    agentId: string;
    actingUserId?: string | null;
    persistedExecutionWorkspace: Pick<ExecutionWorkspace, "id" | "mode"> | null;
    executionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
    runnerTaskProjectIds?: readonly string[];
    runnerTaskResumeSessionId?: string | null;
    /** Existing live runner recovery must use its original active lease, including ephemeral leases. */
    reattachRemoteLease?: { kind?: "sandbox"; leaseId: string; providerLeaseId: string; remoteCwd: string }
      | { kind: "plugin_task"; leaseId: string; preparation?: true };
    /** A new controller must stop the previous plugin task before allocating a replacement. */
    recoverPluginTask?: boolean;
    replacementWorkspaceCreation?: string;
    /** Return `activityLogPromise` instead of awaiting it so callers can overlap it with `realizeForRun`. */
    deferActivityLog?: boolean;
    /** Preloaded active non-local environment from Wave 1/2 to skip redundant DB re-fetch. */
    preloadedEnvironment?: Environment | null;
    /** Unforgeable proof from `preverifyEnvironmentAccess` that company binding and actor access already succeeded. */
    verifiedAccessProof?: VerifiedEnvironmentAccessProof | null;
    /** Preloaded `resolvedInstanceSettings.general.censorUsernameInLogs` so `logActivity` skips re-querying `instance_settings`. */
    censorUsernameInLogs?: boolean;
    /** Runs once before any slow/fallback lease acquisition when pre-acquire controller ownership was deferred to fast rotation. */
    onBeforeSlowAcquire?: () => Promise<void>;
    /** Optional sidecar work overlapped with attached warm plugin `environmentResumeLease` RPC. */
    onWarmAttachedResumeRpc?: () => Promise<void>;
    /** Optional Wave-2 preloaded active/retained/pending_cleanup plugin lease rows for fast rotation before `environmentResumeLease`. */
    preloadedPluginLeaseRows?: import("./environment-runtime.js").PreloadedPluginTaskLeaseCandidates;
  }): Promise<EnvironmentAcquisitionResult> {
    let slowAcquireHookSettled = false;
    const ensureSlowAcquireAuthorized = async () => {
      if (slowAcquireHookSettled || !input.onBeforeSlowAcquire) return;
      slowAcquireHookSettled = true;
      await input.onBeforeSlowAcquire();
    };
    // Step 1: Resolve environment and overlap actor access check when a concrete
    // non-local environment ID is already specified. Check resolveEnvironment's
    // outcome first so not-found/inactive/company-mismatch error precedence is preserved.
    const verifiedPreloadedEnv =
      input.preloadedEnvironment &&
      input.selectedEnvironmentId &&
      input.selectedEnvironmentId !== input.localEnvironmentId &&
      input.preloadedEnvironment.id === input.selectedEnvironmentId &&
      input.preloadedEnvironment.status === "active"
        ? input.preloadedEnvironment
        : null;
    const canOverlapActorAccess = Boolean(
      !verifiedPreloadedEnv &&
        input.selectedEnvironmentId &&
        input.selectedEnvironmentId !== input.localEnvironmentId,
    );
    let selectedEnvironment: Environment;
    if (verifiedPreloadedEnv) {
      selectedEnvironment = verifiedPreloadedEnv;
      const hasMatchingAccessProof = Boolean(
        input.verifiedAccessProof &&
          verifiedEnvironmentAccessProofs.has(input.verifiedAccessProof) &&
          input.verifiedAccessProof.companyId === input.companyId &&
          input.verifiedAccessProof.environmentId === selectedEnvironment.id &&
          input.verifiedAccessProof.agentId === input.agentId &&
          input.verifiedAccessProof.actingUserId === (input.actingUserId ?? null),
      );
      if (!hasMatchingAccessProof) {
        const [bindingResult, accessResult] = await Promise.allSettled([
          assertEnvironmentCompanyBinding(db, selectedEnvironment.id, input.companyId),
          environmentsSvc.assertActorAccess(input.companyId, selectedEnvironment.id, {
            agentId: input.agentId,
            responsibleUserId: input.actingUserId ?? null,
          }),
        ]);
        if (bindingResult.status === "rejected") throw bindingResult.reason;
        if (accessResult.status === "rejected") throw accessResult.reason;
      }
    } else if (canOverlapActorAccess) {
      const [resolvedResult, accessResult] = await Promise.allSettled([
        measureRunPhase("environment.acquire.resolve_environment", () => resolveEnvironment({
          companyId: input.companyId,
          selectedEnvironmentId: input.selectedEnvironmentId,
          localEnvironmentId: input.localEnvironmentId,
        })),
        environmentsSvc.assertActorAccess(input.companyId, input.selectedEnvironmentId!, {
          agentId: input.agentId,
          responsibleUserId: input.actingUserId ?? null,
        }),
      ]);
      if (resolvedResult.status === "rejected") throw resolvedResult.reason;
      selectedEnvironment = resolvedResult.value;
      if (selectedEnvironment.id === input.selectedEnvironmentId) {
        if (accessResult.status === "rejected") throw accessResult.reason;
      } else {
        await environmentsSvc.assertActorAccess(input.companyId, selectedEnvironment.id, {
          agentId: input.agentId,
          responsibleUserId: input.actingUserId ?? null,
        });
      }
    } else {
      selectedEnvironment = await measureRunPhase("environment.acquire.resolve_environment", () => resolveEnvironment({
        companyId: input.companyId,
        selectedEnvironmentId: input.selectedEnvironmentId,
        localEnvironmentId: input.localEnvironmentId,
      }));
      // Enforce team/subject environment access control (agent ∩ responsibleUser).
      await environmentsSvc.assertActorAccess(input.companyId, selectedEnvironment.id, {
        agentId: input.agentId,
        responsibleUserId: input.actingUserId ?? null,
      });
    }

    // The remote-sandbox warm default needs a provider that keeps reusable
    // leases. Probe it only for a run the default can apply to; every other
    // run resolves without it, exactly as before.
    const reusableLeaseSupported = runnerLifecycleDefaultNeedsLeaseProbe(
      selectedEnvironment, input.adapterType, input.adapterConfig, input.admittedLifecycleMode, input.managedAiCredentialIdentity,
    ) && await measureRunPhase("environment.acquire.reusable_lease_probe", () =>
      Promise.resolve(environmentRuntime.providerSupportsReusableLeases?.(selectedEnvironment)).then(
        (supported) => supported === true, () => false));
    const lifecycleDefaultContext = { reusableLeaseSupported, managedAiCredentialIdentity: input.managedAiCredentialIdentity };
    const environment = resolveRunnerEnvironmentForRun(
      selectedEnvironment, input.adapterType, input.adapterConfig, input.admittedLifecycleMode, input.managedAiCredentialIdentity,
      lifecycleDefaultContext,
    );

    if (input.recoverPluginTask && environment.driver === "plugin" && input.adapterType === "paperclip_runner") {
      await ensureSlowAcquireAuthorized();
      const prior = await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.heartbeatRunId),
      ));
      if (prior.some(lease => lease.metadata?.runnerTaskLease !== true || lease.environmentId !== environment.id ||
          lease.issueId !== input.issueId || lease.executionWorkspaceId !== (input.persistedExecutionWorkspace?.id ?? null) ||
          lease.metadata?.agentId !== input.agentId)) {
        throw Object.assign(new Error(NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH), { code: NATIVE_PLUGIN_RECOVERY_LEASE_MISMATCH });
      }
      const errors: unknown[] = [];
      const nonRetryableFailedLeaseIds = new Set<string>();
      const isRetryableRecoveryCleanupError = (error: unknown): boolean => {
        const diagnostic = (error as { cleanupDiagnostic?: Record<string, unknown> } | null)?.cleanupDiagnostic;
        const reason = typeof diagnostic?.reason === "string" ? diagnostic.reason : null;
        const pluginTaskError = readPluginTaskError(error);
        const rpcErrorCode = readPluginRpcErrorCodeName(error);
        const rpcClassification = classifyPluginTaskRpcError(error, rpcErrorCode, null, null);
        if (
          reason === "termination_unconfirmed" ||
          reason === "cleanup_failed" ||
          (reason !== null && !isRetryablePluginTaskCleanupReason(reason)) ||
          (pluginTaskError !== null && isNonRetryablePluginTaskError(pluginTaskError)) ||
          rpcClassification.retryable === false
        ) {
          return false;
        }
        if (findPluginRunnerTaskCleanupPendingError(error) !== null) return true;
        if (pluginTaskError !== null && pluginTaskError.retryable === true) return true;
        if (rpcClassification.retryable === true) return true;
        if (
          error instanceof Error &&
          (error.message === "Pending cleanup plugin worker is unavailable." ||
            error.message === "Pending cleanup is still in flight.")
        ) {
          return true;
        }
        return false;
      };
      const recordCleanupError = (leaseId: string, error: unknown) => {
        if (!isRetryableRecoveryCleanupError(error)) {
          nonRetryableFailedLeaseIds.add(leaseId);
        }
        errors.push(error);
      };
      await environmentRuntime.releaseRunLeases(input.heartbeatRunId, "released", recordCleanupError);
      const currentLeases = prior.length > 0
        ? await db.select({ id: environmentLeases.id, status: environmentLeases.status }).from(environmentLeases).where(and(
            eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.heartbeatRunId),
          ))
        : [];
      const pendingLeaseIds = currentLeases
        .filter(lease => lease.status === "pending_cleanup" && !nonRetryableFailedLeaseIds.has(lease.id))
        .map(lease => lease.id);
      if (pendingLeaseIds.length > 0) {
        await environmentRuntime.settleRunPendingCleanup?.({
          companyId: input.companyId,
          heartbeatRunId: input.heartbeatRunId,
          environment,
          leaseIds: pendingLeaseIds,
          onLeaseReleaseError: recordCleanupError,
        });
      }
      // Same-run task resume requires every prior lease released with its receipt;
      // a stop recorded before a held release is not enough here.
      const allReleased = prior.length === 0
        ? errors.length === 0
        : await remoteExecutionHasReleased(db, input.companyId, input.heartbeatRunId);
      if (!allReleased) {
        const remainingLeases = prior.length > 0
          ? await db.select({
              id: environmentLeases.id,
              status: environmentLeases.status,
              metadata: environmentLeases.metadata,
            }).from(environmentLeases).where(and(
              eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.heartbeatRunId),
            ))
          : [];
        const allUnsettledAreRetryablePendingCleanup =
          remainingLeases.length > 0 &&
          remainingLeases.some(lease => lease.status === "pending_cleanup") &&
          remainingLeases.every(lease => {
            if (lease.status === "pending_cleanup") {
              const diag = lease.metadata?.runnerTaskCleanupDiagnostic as Record<string, unknown> | undefined;
              const reason = typeof diag?.reason === "string" ? diag.reason : null;
              return (
                reason === null ||
                (reason !== "termination_unconfirmed" &&
                  reason !== "cleanup_failed" &&
                  isRetryablePluginTaskCleanupReason(reason))
              );
            }
            return (
              (lease.status === "released" || lease.status === "expired") &&
              Boolean(lease.metadata?.remoteExecutionTermination)
            );
          });
        const retryableCleanupPending =
          pendingLeaseIds.length > 0 &&
          nonRetryableFailedLeaseIds.size === 0 &&
          errors.length > 0 &&
          errors.every(isRetryableRecoveryCleanupError) &&
          allUnsettledAreRetryablePendingCleanup;
        throw Object.assign(
          new Error(NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED, { cause: errors[0] }),
          // A plain cleanup error as the cause must not hide this refusal in
          // run-failure reporting's uncoded catch-all group.
          {
            code: NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED,
            groupsUncodedCause: true,
            retryableCleanupPending,
          },
        );
      }
    }

    // Step 2: Acquire lease
    const warmRunnerIdleTimeoutMs = resolveWarmRunnerIdleTimeoutMsForRun(
      selectedEnvironment, input.adapterType, input.adapterConfig, input.admittedLifecycleMode, lifecycleDefaultContext,
    );
    const runnerReconnectGraceMs = input.adapterType
      ? resolveRunnerReconnectGraceMsForRun(selectedEnvironment, input.adapterType)
      : undefined;
    const acquisitionInput = {
      companyId: input.companyId,
      environment,
      configuredEnvironment: selectedEnvironment,
      issueId: input.issueId,
      agentId: input.agentId,
      actingUserId: input.actingUserId ?? null,
      heartbeatRunId: input.heartbeatRunId,
      persistedExecutionWorkspace: input.persistedExecutionWorkspace,
      executionWorkspaceSettings: input.executionWorkspaceSettings,
      runnerTaskProjectIds: input.runnerTaskProjectIds,
      runnerTaskResumeSessionId: input.runnerTaskResumeSessionId,
      replacementWorkspaceCreation: input.replacementWorkspaceCreation,
      adapterType: input.adapterType ?? null,
      newRunHarness: newTaskHostRunHarness(environment.driver, input),
      warmRunnerIdleTimeoutMs,
      runnerReconnectGraceMs,
      ...(environment.driver === "plugin" && input.onBeforeSlowAcquire
        ? { onBeforeSlowAcquire: ensureSlowAcquireAuthorized }
        : {}),
      ...(environment.driver === "plugin" && input.onWarmAttachedResumeRpc
        ? { onWarmAttachedResumeRpc: input.onWarmAttachedResumeRpc }
        : {}),
      ...(environment.driver === "plugin" && input.preloadedPluginLeaseRows
        ? { preloadedPluginLeaseRows: input.preloadedPluginLeaseRows }
        : {}),
    };
    let leaseRecord: EnvironmentRuntimeLeaseRecord;
    let sandboxLeaseAcquisition: SandboxLeaseAcquisition | undefined;
    const expected = input.reattachRemoteLease;
    if (expected) {
      await ensureSlowAcquireAuthorized();
      // Reattachment keeps the original lease, including ephemeral leases.
      // Never reacquire: acquisition can replace a non-reusable sandbox.
      const replayPreparation = expected.kind === "plugin_task" && expected.preparation;
      const lease = replayPreparation
        ? await db.select().from(environmentLeases).where(and(eq(environmentLeases.id, expected.leaseId),
            eq(environmentLeases.companyId, input.companyId), unlaunchedPortableTaskLease()))
          .then(([row]) => row ? toEnvironmentLease(row) : null)
        : await environmentsSvc.getLeaseById(expected.leaseId);
      const mismatch: RemoteRecoveryLeaseMismatchField | null = !lease ? "lease"
        : lease.companyId !== input.companyId || lease.environmentId !== environment.id ||
          lease.heartbeatRunId !== input.heartbeatRunId || lease.issueId !== input.issueId ||
          lease.executionWorkspaceId !== (input.persistedExecutionWorkspace?.id ?? null) ||
          lease.metadata?.agentId !== input.agentId ? "lease_scope"
        : lease.status !== "active" || lease.releasedAt !== null || lease.cleanupStatus !== null ? "lease_status"
        : lease.expiresAt !== null && new Date(lease.expiresAt).getTime() <= Date.now() ? "lease_expired"
        : expected.kind === "plugin_task"
          ? environment.driver !== "plugin" ? "environment_driver"
            : input.adapterType !== "paperclip_runner" ? "adapter_type"
            : replayPreparation ? environment.config.pluginKey !== lease.metadata?.pluginKey ||
              environment.config.driverKey !== lease.metadata?.driverKey ? "plugin_task" : null
            : lease.metadata?.runnerTaskLease !== true || lease.metadata?.runnerTaskDispatched !== true
              || lease.metadata?.runnerTaskExecutionStopped === true ? "plugin_task" : null
        : environment.driver !== "sandbox" && environment.driver !== "ssh" ? "environment_driver"
        : lease.provider !== (environment.driver === "ssh" ? "ssh" : environment.config.provider) ? "provider"
        : lease.providerLeaseId !== expected.providerLeaseId ? "provider_lease_id"
        : lease.metadata?.remoteCwd !== expected.remoteCwd ? "remote_cwd"
        : environment.driver === "ssh" && (lease.metadata?.driver !== "ssh" ||
          lease.metadata.host !== environment.config.host || lease.metadata.username !== environment.config.username ||
          Number(lease.metadata.port) !== Number(environment.config.port ?? 22) ||
          lease.metadata.remoteWorkspacePath !== environment.config.remoteWorkspacePath) ? "target" : null;
      if (mismatch || !lease) {
        throw remoteRecoveryLeaseMismatch("environment_acquire", mismatch ?? "lease");
      }
      if (expected.kind !== "plugin_task" && environment.driver === "sandbox") {
        // The provider may have archived this retained sandbox while its
        // controller was offline. Ready the exact lease under its lifecycle
        // budget before short preparation commands (such as project-auth
        // checks) can run. This API cannot acquire a replacement.
        const resumed = await retryTransientResumeCall({ budgetMs: reattachResumeRetryBudgetMs, scope: "known_host",
          call: timeoutMs => environmentRuntime.resumeRunLease({
            environment, lease, requestedCwd: expected.remoteCwd, ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(warmRunnerIdleTimeoutMs !== undefined ? { warmRunnerIdleTimeoutMs } : {}),
            ...(runnerReconnectGraceMs !== undefined ? { runnerReconnectGraceMs } : {}),
          }) }).catch((error: unknown) => {
          // Confirmed provider absence is a named lease mismatch; other
          // failures (for example a transient refusal) keep their own error.
          // A failed workspace sentinel is an identity mismatch, not confirmed
          // absence: that sandbox may still exist and run.
          if (error instanceof RetainedSandboxAbsentError) {
            throw remoteRecoveryLeaseMismatch("environment_resume", error.workspaceSentinel ? "workspace_sentinel" : "lease_expired");
          }
          throw error;
        });
        if (!resumed) throw remoteRecoveryLeaseMismatch("environment_resume", "lease");
        if (resumed.providerLeaseId !== expected.providerLeaseId) {
          throw remoteRecoveryLeaseMismatch("environment_resume", "provider_lease_id");
        }
        if (resumed.metadata?.expired === true) {
          throw remoteRecoveryLeaseMismatch("environment_resume",
            resumeReplyFailedSentinel(resumed.metadata) ? "workspace_sentinel" : "lease_expired");
        }
        // Resume confirms allocation readiness. Its optional metadata may
        // describe the allocation root; keep the validated lease's workspace.
        sandboxLeaseAcquisition = { outcome: "resumed", providerLeaseId: expected.providerLeaseId };
      }
      leaseRecord = { environment, lease, leaseContext: buildEnvironmentLeaseContext(input) };
    } else {
      if (environment.driver !== "plugin") {
        await ensureSlowAcquireAuthorized();
      }
      leaseRecord = await measureRunPhase("environment.acquire.lease", () => acquireLease(acquisitionInput));
    }

    // Step 3 & 4: Log lease acquisition activity and resolve execution transport in parallel
    const prebuiltRedactor =
      input.censorUsernameInLogs !== undefined
        ? (details: Record<string, unknown> | null) =>
            details
              ? redactCurrentUserValue(sanitizeRecord(details), {
                  enabled: input.censorUsernameInLogs!,
                })
              : null
        : undefined;
    const activityLogPromise = measureRunPhase("environment.acquire.activity_log", async () => {
      await logActivity(
        db,
        {
          companyId: input.companyId, actorType: "agent", actorId: input.agentId, agentId: input.agentId,
          runId: input.heartbeatRunId, action: "environment.lease_acquired", entityType: "environment_lease",
          entityId: leaseRecord.lease.id, issueId: input.issueId,
          responsibleUserIdOverride: input.actingUserId ?? null,
          details: {
            environmentId: environment.id, driver: environment.driver, leasePolicy: leaseRecord.lease.leasePolicy,
            provider: leaseRecord.lease.provider, executionWorkspaceId: leaseRecord.leaseContext.executionWorkspaceId,
            issueId: input.issueId, networkEgress: input.executionWorkspaceSettings?.networkEgress ?? null,
          },
        },
        undefined,
        prebuiltRedactor ? { redactor: prebuiltRedactor } : undefined,
      );
    });
    const resolveTransportPromise = environment.driver === "plugin" && input.adapterType === "paperclip_runner"
      ? Promise.resolve(null)
      : measureRunPhase("environment.acquire.resolve_transport", () => resolveTransport({
          companyId: input.companyId, adapterType: input.adapterType,
          environment, leaseMetadata: leaseRecord.lease.metadata,
        }));
    let executionTransport: Record<string, unknown> | null;
    if (input.deferActivityLog) {
      // Suppress unhandledRejection if resolveTransport or the caller fails before awaiting.
      void activityLogPromise.catch(() => {});
      try { executionTransport = await resolveTransportPromise; }
      catch (err) { await activityLogPromise.catch(() => {}); throw err; }
    } else {
      [, executionTransport] = await allSettledOrThrow([activityLogPromise, resolveTransportPromise] as const);
    }
    const preResolvedSandboxConfig = toPreResolvedSandboxTargetConfig(environment);
    return {
      environment, lease: leaseRecord.lease, leaseContext: leaseRecord.leaseContext, executionTransport,
      ...(input.deferActivityLog ? { activityLogPromise } : {}),
      ...(sandboxLeaseAcquisition ? { sandboxLeaseAcquisition } : {}),
      ...(preResolvedSandboxConfig ? { preResolvedSandboxConfig } : {}),
    };
  }

  async function confirmWorkspaceTaskPlacement(acquisition: EnvironmentAcquisitionResult, input: {
    companyId: string;
    environmentId: string;
    workspaceId: string;
    signal?: AbortSignal;
  }) {
    const { environment, lease } = acquisition;
    const driverKey = environment.config?.driverKey;
    if (environment.id !== input.environmentId || typeof driverKey !== "string" || !lease.providerLeaseId) {
      throw new Error("Workspace Launcher placement changed");
    }
    const description = await environmentRuntime.task({
      companyId: input.companyId, leaseId: lease.id, operation: { kind: "describe" }, ownershipSignal: input.signal,
    });
    const current = await environmentsSvc.getLeaseById(lease.id);
    if (description.kind !== "description" || !current || current.providerLeaseId !== description.taskId ||
        current.status !== "active" || current.environmentId !== environment.id ||
        current.executionWorkspaceId !== input.workspaceId) {
      throw new Error("Workspace Launcher lease is no longer active");
    }
    return {
      acquisition: { ...acquisition, lease: current, pluginTaskDescription: description },
      taskLease: { driverKey, environmentId: environment.id, providerLeaseId: description.taskId },
    };
  }

  /**
   * Realize workspace in the environment and resolve the execution target.
   *
   * After lease acquisition, this method:
   *   1. Builds a workspace realization request
   *   2. Calls the environment runtime driver to realize the workspace
   *   3. Persists realization metadata on the lease and execution workspace
   *   4. Resolves the adapter execution target (local/ssh/sandbox)
   *
   * Returns the updated lease, realization metadata, and the execution
   * target spec that the adapter needs to run.
   */
  async function realizeForRun(input: {
    environment: Environment;
    lease: EnvironmentLease;
    sandboxLeaseAcquisition?: SandboxLeaseAcquisition;
    adapterType: string;
    companyId: string;
    issueId: string | null;
    heartbeatRunId: string;
    executionWorkspace: RealizedExecutionWorkspace;
    effectiveExecutionWorkspaceMode: string | null;
    persistedExecutionWorkspace: ExecutionWorkspace | null;
    runnerTaskProjectIds?: readonly string[];
    preResolvedSandboxConfig?: PreResolvedSandboxTargetConfig;
    signal?: AbortSignal;
    assertOwned?: () => Promise<void>;
    /**
     * The host duplex observability recorder for this run. The orchestrator threads
     * it to `resolveEnvironmentExecutionTarget`, which stamps it on the sandbox
     * target. Absent keeps the safe no-op default in the bridge.
     */
    duplexObservabilityRecorder?: DuplexObservabilityRecorder | null;
  }): Promise<EnvironmentRealizationResult> {
    const {
      environment,
      adapterType,
      companyId,
      issueId,
      heartbeatRunId,
      executionWorkspace,
      effectiveExecutionWorkspaceMode,
    } = input;
    let { lease, persistedExecutionWorkspace } = input;
    const withAcquisitionReceipt = (target: AdapterExecutionTarget | null): AdapterExecutionTarget | null => {
      if (!input.sandboxLeaseAcquisition || target?.kind !== "remote" || target.transport !== "sandbox") return target;
      if (lease.providerLeaseId !== input.sandboxLeaseAcquisition.providerLeaseId) {
        throw remoteRecoveryLeaseMismatch("environment_resume", "provider_lease_id");
      }
      return { ...target, sandboxLeaseAcquisition: input.sandboxLeaseAcquisition };
    };
    const remoteAuthority = readRemoteWorkspaceAuthority(persistedExecutionWorkspace?.metadata);
    if (remoteAuthority && persistedExecutionWorkspace) {
      if (!(adapterType === "paperclip_runner" && environment.driver === "sandbox") && !supportsSshRemoteWorkspace(adapterType, environment.driver)) {
        throw new EnvironmentRunError("unsupported_adapter_environment", "Remote workspace storage requires a supported remote environment");
      }
      const target = withAcquisitionReceipt(await measureRunPhase("environment.realize.remote_target", () => resolveEnvironmentExecutionTarget({
        db, companyId, adapterType, environment, leaseId: lease.id, leaseMetadata: lease.metadata,
        lease, environmentRuntime,
        ...(input.preResolvedSandboxConfig ? { preResolvedSandboxConfig: input.preResolvedSandboxConfig } : {}),
        duplexObservabilityRecorder: input.duplexObservabilityRecorder ?? null,
      })));
      if (!target || target.kind !== "remote" || (target.transport === "sandbox" && (!target.runner || target.runnerTask))) {
        throw new EnvironmentRunError("transport_resolution_failed", "Remote workspace storage requires a remote file transport");
      }
      const buildWorkspaceRealization = (targetLease: EnvironmentLease, remoteRoot: string) => ({
        version: 1, mode: "in_place", authoritativeRoot: remoteRoot,
        pathAliases: [], outboundRestorePaths: [], provider: targetLease.provider,
        environmentId: environment.id, leaseId: targetLease.id, providerLeaseId: targetLease.providerLeaseId,
        additional: (remoteAuthority.source.repositories ?? []).filter(repository => repository.readOnly)
          .map(repository => ({ path: remoteWorkspaceRepositoryPath(remoteRoot, repository),
            projectId: repository.projectId ?? null, projectWorkspaceId: repository.projectWorkspaceId ?? null,
            repoUrl: repository.repoUrl, repoRef: repository.ref })),
      });
      const prepared = await measureRunPhase("environment.realize.remote_prepare", () => prepareRemoteWorkspace({
        db, workspace: persistedExecutionWorkspace!, runId: heartbeatRunId, issueId, lease, target,
        source: remoteAuthority.source,
        assertOwned: input.assertOwned,
        provisionCommand: persistedExecutionWorkspace!.config?.provisionCommand,
        runtimeProvisionCommand: persistedExecutionWorkspace!.config?.runtimeProvisionCommand,
        buildLeaseMetadata: ({ lease: lockedLease, remoteRoot }) => ({
          workspaceRealization: buildWorkspaceRealization(lockedLease, remoteRoot),
        }),
      }));
      lease = prepared.lease;
      const workspaceRealization = buildWorkspaceRealization(lease, prepared.remoteRoot);
      const leaseAlreadyPersisted = lease.metadata?.remoteCwd === prepared.remoteRoot
        && lease.metadata?.workspaceRealization !== undefined;
      if (!leaseAlreadyPersisted) {
        const [updatedLease, refreshedWorkspace] = await measureRunPhase("environment.realize.remote_persist", () => allSettledOrThrow([
          environmentsSvc.updateLeaseMetadata(lease.id, {
            ...lease.metadata, remoteCwd: prepared.remoteRoot, workspaceRealization,
          }),
          executionWorkspacesSvc.getStoredById(companyId, prepared.workspace.id),
        ]));
        if (!updatedLease) throw new Error("Remote workspace lease disappeared during preparation");
        lease = updatedLease;
        persistedExecutionWorkspace = refreshedWorkspace;
      } else {
        persistedExecutionWorkspace = typeof executionWorkspacesSvc.fromStoredRow === "function"
          ? executionWorkspacesSvc.fromStoredRow(prepared.workspace)
          : await measureRunPhase("environment.realize.remote_persist", () =>
            executionWorkspacesSvc.getStoredById(companyId, prepared.workspace.id));
      }
      if (!persistedExecutionWorkspace) throw new Error("Remote workspace disappeared during preparation");
      input.executionWorkspace.cwd = prepared.remoteRoot;
      const executionTarget: AdapterExecutionTarget = {
        ...target, remoteCwd: prepared.remoteRoot,
        ...(target.transport === "ssh" ? { spec: { ...target.spec, remoteCwd: prepared.remoteRoot } } : {}),
        workspaceRealization: { mode: "in_place", authoritativeRoot: prepared.remoteRoot,
          pathAliases: [], outboundRestorePaths: [] },
      };
      return { lease, workspaceRealization, executionTarget,
        remoteExecution: adapterExecutionTargetToRemoteSpec(executionTarget), persistedExecutionWorkspace };
    }

    let supportsTasksResult: boolean | undefined;
    const checkSupportsTasks = async () => {
      if (supportsTasksResult === undefined) {
        supportsTasksResult = await measureRunPhase("environment.realize.supports_tasks", () =>
          environmentRuntime.supportsTasks({ lease }));
      }
      return supportsTasksResult;
    };

    const pluginTaskWorkspace = environment.driver === "plugin" && adapterType === "paperclip_runner";
    const preRealizeLeasePatch: Record<string, unknown> = {};
    if (executionWorkspace.providerBinding) {
      const binding = executionWorkspace.providerBinding;
      if (!pluginTaskWorkspace || lease.metadata?.pluginId !== binding.pluginId || !await checkSupportsTasks()) {
        throw new EnvironmentRunError("workspace_realization_failed", "The execution plugin cannot access this managed workspace.", { environmentId: environment.id });
      }
      preRealizeLeasePatch.workspaceProvider = binding;
    }
    const freshWorkspace = freshWorkspaceSchema.safeParse(persistedExecutionWorkspace?.metadata?.workspaceProviderFresh ??
      persistedExecutionWorkspace?.metadata?.runnerTaskFreshWorkspace);
    if (environment.driver === "plugin" && freshWorkspace.success) {
      preRealizeLeasePatch.freshWorkspace = freshWorkspace.data;
    }
    if (pluginTaskWorkspace && !await checkSupportsTasks()) {
      throw new EnvironmentRunError("unsupported_adapter_environment", "Plugin environment does not provide native Runner task execution");
    }
    const changedLeasePatchEntries = Object.entries(preRealizeLeasePatch).filter(
      ([key, value]) => !jsonValuesEqual(lease.metadata?.[key], value),
    );
    if (changedLeasePatchEntries.length > 0) {
      const updated = await measureRunPhase("environment.realize.lease_metadata_pre", () =>
        environmentsSvc.updateLeaseMetadata(lease.id, { ...lease.metadata, ...Object.fromEntries(changedLeasePatchEntries) }));
      if (!updated) throw new Error("Workspace execution lease disappeared");
      lease = updated;
    }
    // Step 1: Build workspace realization request
    const workspaceRealizationRequest = buildWorkspaceRealizationRequest({
      adapterType, companyId, environmentId: environment.id,
      executionWorkspaceId: persistedExecutionWorkspace?.id ?? null, issueId, heartbeatRunId,
      requestedMode: persistedExecutionWorkspace?.mode ?? effectiveExecutionWorkspaceMode,
      workspace: executionWorkspace, workspaceConfig: persistedExecutionWorkspace?.config ?? null,
    });

    // Step 2: Realize workspace in the environment via the runtime driver
    let workspaceRealization: Record<string, unknown> = {};
    let realizedWorkspaceCwd: string | null = null;
    if (ENVIRONMENT_DRIVER_TRAITS[environment.driver].realizesWorkspace) {
      try {
        const remoteCwd =
          typeof lease.metadata?.remoteCwd === "string" && lease.metadata.remoteCwd.trim().length > 0
            ? lease.metadata.remoteCwd
            : undefined;
        const workspaceRealizationResult = await measureRunPhase("environment.realize.driver_realize", () => environmentRuntime.realizeWorkspace({
          environment,
          lease,
          workspace: {
            localPath: executionWorkspace.cwd,
            remotePath: remoteCwd,
            mode: persistedExecutionWorkspace?.mode ?? effectiveExecutionWorkspaceMode ?? undefined,
            metadata: {
              workspaceRealizationRequest,
            },
          },
        }));
        realizedWorkspaceCwd =
          typeof workspaceRealizationResult.cwd === "string" && workspaceRealizationResult.cwd.trim().length > 0
            ? workspaceRealizationResult.cwd.trim()
            : null;
        workspaceRealization = parseObject(workspaceRealizationResult.metadata?.workspaceRealization);
      } catch (err) {
        throw new EnvironmentRunError(
          "workspace_realization_failed",
          `Failed to realize workspace for environment "${environment.name}" (${environment.driver}): ${err instanceof Error ? err.message : String(err)}`,
          {
            environmentId: environment.id,
            driver: environment.driver,
            cause: err,
          },
        );
      }
    }

    const provisionCommand = workspaceRealizationRequest.runtimeOverlay.provisionCommand?.trim() ?? "";
    const realizedCwd =
      realizedWorkspaceCwd ??
      (typeof lease.metadata?.remoteCwd === "string" && lease.metadata.remoteCwd.trim().length > 0
        ? lease.metadata.remoteCwd.trim()
        : executionWorkspace.cwd);
    // The host `provisionCommand` runs on the host worktree during the
    // `workspace_provision` step, before the run reaches the environment.
    // A `sandbox`-driver environment does not receive the repo tree here. The
    // sandbox driver `realizeWorkspace` step only creates the remote folder.
    // The adapter uploads the provisioned tree later, in its `stage.sync` step.
    // So the host command must not run inside the still-empty sandbox; it fails
    // there (exit 127). Skip the step for `sandbox`, and keep the existing skip
    // for `local`. Keep the step for `ssh`, which runs the command on the
    // remote host that shares the workspace path.
    const driverSkipsHostProvision =
      environment.driver === "local" || environment.driver === "sandbox" || pluginTaskWorkspace;
    if (provisionCommand && environment.driver === "sandbox") {
      logger.info(
        {
          environmentId: environment.id,
          driver: environment.driver,
          issueId,
          heartbeatRunId,
        },
        "Skip host provisionCommand for sandbox-driver environment; the adapter stage.sync step delivers the provisioned tree",
      );
    }
    if (provisionCommand && !executionWorkspace.providerBinding && !driverSkipsHostProvision) {
      try {
        const provisionResult = await measureRunPhase("environment.realize.provision", () => environmentRuntime.execute({
          environment,
          lease,
          command: "bash",
          args: ["-lc", provisionCommand],
          cwd: realizedCwd,
          env: {
            SHELL: "/bin/bash",
          },
          timeoutMs: 300_000,
          // The provision command runs before the run opens its trace root, so it
          // carries no run parent. A sandbox provider that opens a persistent
          // session on the first command must not open the session here, or the
          // session-setup span loses its parent and the span backend drops it.
          // Bypass the session for this command; the session opens on the first
          // in-run command instead, whose setup span parents to the run trace.
          bypassSession: true,
        }));
        if (provisionResult.exitCode !== 0 || provisionResult.timedOut) {
          throw new Error(formatProvisionFailureDetail(provisionResult));
        }
      } catch (err) {
        throw new EnvironmentRunError(
          "workspace_realization_failed",
          `Failed to provision workspace for environment "${environment.name}" (${environment.driver}): ${err instanceof Error ? err.message : String(err)}`,
          {
            environmentId: environment.id,
            driver: environment.driver,
            cause: err,
          },
        );
      }
    }

    // Step 3: Persist realization metadata on lease and execution workspace in parallel
    if (Object.keys(workspaceRealization).length > 0) {
      const nextLeaseMetadata = {
        ...(lease.metadata ?? {}),
        workspaceRealization,
      };
      const [updatedLease, updatedEw] = await measureRunPhase("environment.realize.persist_metadata", () => allSettledOrThrow([
        environmentsSvc.updateLeaseMetadata(lease.id, nextLeaseMetadata),
        persistedExecutionWorkspace
          ? executionWorkspacesSvc.update(persistedExecutionWorkspace.id, {
              metadata: {
                ...(persistedExecutionWorkspace.metadata ?? {}),
                workspaceRealizationRequest,
                workspaceRealization,
              },
            })
          : Promise.resolve(null),
      ]));
      if (updatedLease) {
        lease = updatedLease;
      }
      if (updatedEw) {
        persistedExecutionWorkspace = updatedEw;
      }
    }

    // Step 4: Resolve execution target for the adapter
    let executionTarget: AdapterExecutionTarget | null;
    try {
      executionTarget = withAcquisitionReceipt(await measureRunPhase("environment.realize.resolve_target", () => resolveEnvironmentExecutionTarget({
        db,
        companyId,
        adapterType,
        environment,
        leaseId: lease.id,
        leaseMetadata: (lease.metadata as Record<string, unknown> | null) ?? null,
        lease,
        environmentRuntime,
        ...(supportsTasksResult !== undefined ? { supportsTasks: supportsTasksResult } : {}),
        ...(input.preResolvedSandboxConfig ? { preResolvedSandboxConfig: input.preResolvedSandboxConfig } : {}),
        signal: input.signal,
        duplexObservabilityRecorder: input.duplexObservabilityRecorder ?? null,
      })));
      // The native plugin task bridge owns guest paths. Never fall back to host execution.
      if (executionWorkspace.providerBinding && (executionTarget?.kind !== "remote" ||
          !("runnerTask" in executionTarget) || typeof executionTarget.runnerTask !== "function")) {
        throw new Error("Managed workspace execution requires the native plugin task bridge");
      }
      const realizationMode = pluginTaskWorkspace || workspaceRealization.mode === "in_place" ? "in_place" : "copy";
      const authoritativeRoot =
        typeof workspaceRealization.authoritativeRoot === "string" && workspaceRealization.authoritativeRoot.trim().length > 0
          ? workspaceRealization.authoritativeRoot.trim()
          : realizedCwd;
      const workspaceTargetMetadata: AdapterWorkspaceRealization = {
        mode: realizationMode,
        authoritativeRoot,
        pathAliases: Array.isArray(workspaceRealization.pathAliases)
          ? workspaceRealization.pathAliases.filter(
              (entry): entry is { path: string; target: string } =>
                typeof entry === "object" && entry !== null &&
                typeof (entry as { path?: unknown }).path === "string" &&
                typeof (entry as { target?: unknown }).target === "string",
            )
          : [],
        outboundRestorePaths: Array.isArray(workspaceRealization.outboundRestorePaths)
          ? workspaceRealization.outboundRestorePaths.filter((entry): entry is string => typeof entry === "string")
          : [],
      };
      if (executionTarget) {
        executionTarget = {
          ...executionTarget,
          ...(executionTarget.kind === "remote" && executionTarget.transport === "sandbox" && executionTarget.runnerTask
            ? { runnerTaskProjectIds: [...new Set([executionWorkspace.projectId,
                ...input.runnerTaskProjectIds ?? [],
                ...(executionWorkspace.additionalWorkspaces ?? []).map(workspace => workspace.projectId)]
                .filter((id): id is string => Boolean(id)))] } : {}),
          ...(executionTarget.kind === "remote" && realizationMode === "in_place"
            ? { remoteCwd: authoritativeRoot }
            : {}),
          workspaceRealization: workspaceTargetMetadata,
        } as AdapterExecutionTarget;
      }
    } catch (err) {
      throw new EnvironmentRunError(
        "transport_resolution_failed",
        `Failed to resolve execution target for "${environment.name}": ${err instanceof Error ? err.message : String(err)}`,
        {
          environmentId: environment.id,
          driver: environment.driver,
          cause: err,
        },
      );
    }

    return {
      lease,
      workspaceRealization,
      executionTarget,
      remoteExecution: adapterExecutionTargetToRemoteSpec(executionTarget),
      persistedExecutionWorkspace,
    };
  }

  /**
   * Release all active leases for a heartbeat run.
   * Tracks cleanup status per lease. Errors during individual lease release
   * are captured but do not prevent other leases from being released.
   * The original run failure (if any) is never hidden by cleanup errors.
   */
  async function releaseForRun(input: {
    heartbeatRunId: string;
    companyId: string;
    agentId: string;
    status?: Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed">;
    failureReason?: string;
    /** Explicit Stop during adapter startup; never used for ordinary cleanup. */
    cancelActiveWork?: boolean;

    respectCleanupDeadlines?: boolean;
    /** Explicit paperclip_runner resource lifecycle. Omitted for legacy adapters. */
    providerResourceDisposition?: ProviderResourceDisposition;
    nativeLifecycleTelemetry?: {
      provider: string;
      harness: string;
      lifecycleMode: "per_turn" | "warm";
      sandboxResource:
        | "keep_running"
        | "stop_and_reuse"
        | "destroy_after_turn";
    };
  }): Promise<EnvironmentReleaseResult> {
    const status = input.status ?? "released";
    const result: EnvironmentReleaseResult = { released: [], errors: [] };

    let releasedLeases: EnvironmentRuntimeLeaseRecord[];
    try {
      const releaseArgs: Parameters<typeof environmentRuntime.releaseRunLeases> = [
        input.heartbeatRunId,
        status,
        (leaseId, error) => result.errors.push({ leaseId, error }),
        input.providerResourceDisposition,
      ];
      if (input.cancelActiveWork) releaseArgs[4] = true;
      if (input.respectCleanupDeadlines) releaseArgs[5] = { respectCleanupDeadlines: true };
      releasedLeases = await environmentRuntime.releaseRunLeases(...releaseArgs);
    } catch (err) {
      result.errors.push({ leaseId: "*", error: err });
      return result;
    }

    for (const released of releasedLeases) {
      try {
        await logActivity(db, {
          companyId: input.companyId,
          actorType: "agent",
          actorId: input.agentId,
          agentId: input.agentId,
          runId: input.heartbeatRunId,
          action: "environment.lease_released",
          entityType: "environment_lease",
          entityId: released.lease.id,
          issueId: released.lease.issueId,
          details: {
            environmentId: released.lease.environmentId,
            driver: released.environment.driver,
            leasePolicy: released.lease.leasePolicy,
            provider: released.lease.provider,
            executionWorkspaceId: released.lease.executionWorkspaceId,
            issueId: released.lease.issueId,
            status: released.lease.status,
            cleanupStatus: released.lease.cleanupStatus,
            failureReason: input.failureReason ?? released.lease.failureReason,
            providerResourceDisposition:
              input.providerResourceDisposition ?? "legacy_default",
          },
        });
      } catch {
        // Activity logging failure should not block lease release
      }
      result.released.push(released);
    }

    return result;
  }

  async function preverifyEnvironmentAccess(input: {
    companyId: string;
    environmentId: string;
    agentId?: string | null;
    actingUserId?: string | null;
  }): Promise<VerifiedEnvironmentAccessProof> {
    const [bindingResult, accessResult] = await Promise.allSettled([
      assertEnvironmentCompanyBinding(db, input.environmentId, input.companyId),
      environmentsSvc.assertActorAccess(input.companyId, input.environmentId, {
        agentId: input.agentId,
        responsibleUserId: input.actingUserId ?? null,
      }),
    ]);
    if (bindingResult.status === "rejected") throw bindingResult.reason;
    if (accessResult.status === "rejected") throw accessResult.reason;
    const proof: VerifiedEnvironmentAccessProof = Object.freeze({
      companyId: input.companyId,
      environmentId: input.environmentId,
      agentId: input.agentId,
      actingUserId: input.actingUserId ?? null,
    });
    verifiedEnvironmentAccessProofs.add(proof);
    return proof;
  }

  return {
    resolveEnvironment,
    preverifyEnvironmentAccess,
    acquireLease,
    resolveTransport,
    acquireForRun,
    confirmWorkspaceTaskPlacement,
    realizeForRun,
    releaseForRun,

    // Expose the underlying runtime for cases that need direct driver access
    runtime: environmentRuntime,
  };
}

export type EnvironmentRunOrchestrator = ReturnType<typeof environmentRunOrchestrator>;
