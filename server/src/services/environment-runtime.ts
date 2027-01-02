import { resolveDefaultPaperclipRunnerIdleTimeoutMs, resolvePaperclipRunnerIdleTimeoutMs } from "@paperclipai/adapter-utils";
import { ownRemoteCommandEnvironment } from "@paperclipai/adapter-utils/remote-command-environment";
import { readPluginLoginCredential } from "./plugin-login-credential.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { ENVIRONMENT_LEASE_CONTROLLER_KEY } from "./environment-lease-controller.js";
import { RetainedSandboxAbsentError, resumeReplyConfirmsAbsence } from "./retained-sandbox-absent-error.js";
import { hasAttachedTaskRunner } from "./native-runtime/attached-task-runners.js";
import { warmHarnessesForTaskDriver } from "./native-runtime/native-warm-capability.js";
import { readNativeWorkspaceMigration } from "./native-runtime/native-workspace-migration.js";
import { ReusableSandboxResumeError } from "./reusable-sandbox-resume-error.js";
import { sandboxProviderFailureLabel } from "./remote-workspace-transport.js";
import { NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE, readReplaceBeforeReuseMarker } from "./native-runtime/predecessor-retirement.js";
import {
  REUSABLE_SANDBOX_IDLE_RESUME_BUDGET_MS,
  REUSABLE_SANDBOX_KEPT_AFTER_REPLACEMENT_KEY,
  REUSABLE_SANDBOX_RESUME_BUDGET_MS,
  keepReplacedReusableSandboxLease,
  retireReplacedReusableSandboxLease,
  reusableSandboxKeptAfterReplacement,
  reusableSandboxLeaseIsIdle,
  reusableSandboxNotKeptAfterReplacementSql,
  reusableSandboxReplacementPlan,
  type ReusableSandboxReplacementPlan,
  jitteredResumeRetryDelayMs,
  nextResumeRetryBaseDelayMs,
  RESUME_RETRY_FIRST_DELAY_MS,
  resumeFailureTimedOut,
  transientSandboxResumeFailure,
} from "./reusable-sandbox-resume-replacement.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";
import {
  isRetryablePluginTaskCleanupReason,
  PluginRunnerTaskCleanupPendingError,
  pluginRunnerTaskCleanupError,
} from "./plugin-runner-task-cleanup-pending-error.js";
import { isNonRetryablePluginTaskError, readPluginTaskError } from "./plugin-task-error.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { HttpError } from "../errors.js";
import { captureEnvironmentAcquisitionDiagnostic } from "./environment-acquisition-diagnostics.js";
import { createOwnedSandbox, recoverSandboxCreations, recoverablePluginCreation } from "./sandbox-creation-operations.js";
import { dueRunLeaseReleaseCondition, pendingRunLeaseReleaseCondition } from "./environment-lease-release-state.js";
import { flushDeferredEnvironmentCleanup, registerDeferredEnvironmentCleanup, writeEnvironmentCleanup } from "./environment-cleanup-notifications.js";
import { pendingCleanupDeadlineSql } from "./environment-cleanup-state.js";
import { executeEnvironmentTask, pluginEnvironmentSupportsTasks, settleDispatchedEnvironmentTask } from "./environment-task-runtime.js";
import { withoutPortableTaskHandoff } from "./plugin-task-ownership.js";
import { allowLegacyShutdownWorkspaceCleanup, legacyShutdownWorkspaceResourceProtected } from "./legacy-shutdown-workspace-settlement.js";
import { nativeWorkspaceExportPendingForLease, nativeWorkspaceExportPendingForResource } from "./native-runtime/native-workspace-finalization-state.js";
import { abandonedWorkspaceFilesHeldOnLease, abandonedWorkspaceFilesParked, parkAbandonedWorkspaceFilesLease } from "./remote-workspace-abandoned-files-hold.js";
import { beginIdleTrackedWork } from "./task-admission.js";
import { historicalProviderCredentials } from "./historical-provider-credentials.js";
import { ownedWorkspaceRecoveryLease, type WorkspaceRecoverySourceIdentity } from "./workspace-recovery-source.js";
import type { NativeWorkspaceFinalizationOwnership } from "./native-runtime/native-workspace-finalization-ownership.js";
import { acceptedStopOnlyReceipt, hasStopOnlyCleanup, prepareSandboxStopAndRetain, readStopOnlyCleanup, SANDBOX_ALLOCATION_HOLDER_STATUSES, SANDBOX_STOP_AND_RETAIN_KEY, settleStopOnlyCleanup, stopOnlyCleanupKey } from "./sandbox-stop-and-retain.js";
import { JsonRpcCallError, readEnvironmentAcquisitionDiagnostic, readEnvironmentCreationCleanupError } from "@paperclipai/plugin-sdk";
import { preserveEnvironmentSyncOutErrorDiagnostic } from "./environment-sync-out-error.js";
import { hasRemoteTerminationReceipt, remoteTerminationReceipt } from "./remote-execution-termination.js";
import { inspectCloudSandboxCleanupAbsence } from "./sandbox-absence-proof.js";
import { hasNativeWorkspaceExportResume, releaseCompletedNativeWorkspaceExportRetention } from "./native-runtime/native-workspace-export-resume.js";
import { createHash, randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
import { currentControllerProcess, readControllerProcess } from "./controller-process-identity.js";
import { legacyControllerBootId } from "./legacy-controller-lease.js";
import { proveOwnerGone, type LocalOwnerStamp } from "./owner-proof.js";
import { settleEnvironmentTeardownClaim } from "./environment-teardown-claim-settlement.js";
import { pendingCleanupMetadataObjectSql } from "./environment-cleanup-state.js";
import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import type { Db } from "@paperclipai/db";
import {
  companySecretBindings,
  companySecretProviderConfigs,
  companySecrets,
  companySecretVersions,
  environmentCustomImageTemplates,
  environmentLeases,
  environments,
  heartbeatRuns,
  plugins,
} from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";
import type {
  Environment,
  EnvironmentLease,
  EnvironmentLeaseStatus,
  ExecutionWorkspace,
  InstanceExperimentalSettings,
  IssueExecutionWorkspaceSettings,
  PluginEnvironmentConfig,
  SandboxEnvironmentConfig,
  SandboxProviderCapabilities,
} from "@paperclipai/shared";
import { resolveDeclaredSandboxCapabilities } from "@paperclipai/shared";
import type { EffectiveExecutionCapabilities } from "@paperclipai/adapter-utils/execution-target";
import { MAX_SANDBOX_SYNC_TIMEOUT_MS } from "@paperclipai/adapter-utils/sandbox-managed-runtime";
import type { RunnerIngressEndpoint } from "@paperclipai/adapter-utils/runner-connectivity";
import type {
  CommandManagedDuplexChannel,
} from "@paperclipai/adapter-utils/command-managed-runtime";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentSyncResult,
  PluginSyncOperation,
} from "@paperclipai/plugin-sdk";
import { ensureSshWorkspaceReady, isSshTransportFailure, readSshWorkspacePathRefusal, stopAndVerifySshRun } from "@paperclipai/adapter-utils/ssh";
import { SshWorkspacePathUnavailableError } from "./ssh-workspace-path-reason.js";
import {
  getActiveStepContext,
  runWithRuntimeParent,
  type StartupSpanContext,
} from "@paperclipai/adapter-utils/acpx-engine/startup-timing";
import { environmentService, KEPT_SANDBOX_LEASE_POLICIES, toEnvironment } from "./environments.js";
import { instanceSettingsService } from "./instance-settings.js";
import { hasSandboxSnapshotQualification, qualifiedSandboxSnapshotId, usesManagedCloudSandboxImage, type SandboxTemplateIdentity } from "./sandbox-snapshot-qualification.js";
import { verifyRecoverableNativeHarnessBackup } from "./native-runtime/native-harness-backup-storage.js";
import {
  collectEnvironmentSecretRefs,
  parseEnvironmentDriverConfig,
  resolveEnvironmentDriverConfigForRuntime,
  resolveSandboxCleanupConfigSecrets,
  stripSandboxProviderEnvelope,
} from "./environment-config.js";
import {
  createEffectiveRunConfigFingerprints,
  type EffectiveRunConfigFingerprint,
  type EffectiveRunConfigSecretVersionMetadata,
} from "./effective-run-config-fingerprints.js";
import {
  acquireSandboxProviderLease,
  destroySandboxProviderLease,
  findReusableSandboxProviderLeaseId,
  getSandboxProvider as getBuiltinSandboxProvider,
  isBuiltinSandboxProvider,
  releaseSandboxProviderLease,
  sandboxConfigFromLeaseMetadata,
  sandboxConfigFromLeaseMetadataLoose,
} from "./sandbox-provider-runtime.js";
import { pluginRegistryService } from "./plugin-registry.js";
import type {
  ExecuteLogSink,
  PluginWorkerManager,
  DuplexChannelHostSession,
  DuplexChannelOpenInput as WorkerManagerDuplexChannelOpenInput,
} from "./plugin-worker-manager.js";
import {
  REUSABLE_LEASE_WORKER_METHODS,
  destroyPluginEnvironmentLease,
  executePluginEnvironmentCommand,
  realizePluginEnvironmentWorkspace,
  releaseStandbyPluginEnvironmentLease,
  resolvePluginSandboxProviderDriverByKey,
  resolvePluginSandboxProviderDriverById,
  resolvePluginExecuteRpcTimeoutMs,
  resumePluginEnvironmentLease,
} from "./plugin-environment-driver.js";
import {
  buildPrewarmStandbyLeaseKey,
  defaultPrewarmStandbyLeaseRegistry,
} from "./native-runtime/prewarm-standby-lease-registry.js";
import { collectSecretRefPaths, readConfigValueAtPath } from "./json-schema-secret-refs.js";
import { buildWorkspaceRealizationRecordFromDriverInput } from "./workspace-realization.js";
import {
  createSandboxOrphanCleanupSpool,
  type DeferredOrphanCleanupRecord,
  type SandboxOrphanCleanupSpool,
} from "./sandbox-orphan-cleanup-spool.js";
import { logger } from "../middleware/logger.js";
import { crashPoint } from "@paperclipai/shared/crash-points";

// The constant error kind for the durable orphan-cleanup-write-failed log. The
// log never reads the caught exception, because the exception can carry a
// credential in its name, code, message, cause, or stack. So the log records
// this constant and the plain provider identifiers only.
const SANDBOX_ORPHAN_CLEANUP_WRITE_ERROR_KIND = "sandbox_orphan_cleanup_write_failed";

// The fixed non-secret refusal a duplex channel open returns when the lease does
// not grant the opt-in `duplexCommandStream` capability. The service resolves the
// exact lease capability snapshot and throws this before it reaches any driver.
const DUPLEX_CHANNEL_CAPABILITY_DENIED =
  "Sandbox lease does not grant the duplex command stream capability.";

// ---------------------------------------------------------------------------
// Sandbox capability contract — one normalizer for both branches
// ---------------------------------------------------------------------------

export const SANDBOX_CAPABILITY_KEYS = [
  "reusableLeases",
  "nativeSyncIn",
  "nativeSyncOut",
  "persistentProcessSessions",
  "independentControlCommands",
  "incrementalSessionOutput",
  "concurrentSyncOperations",
  "duplexCommandStream",
  "runnerWebSocketIngress",
] as const;

export type SandboxCapabilityKey = (typeof SANDBOX_CAPABILITY_KEYS)[number];

/**
 * Opt-in capability keys. Most capabilities are a worker property: an absent
 * declaration defers to the verified baseline and allows the capability. An
 * opt-in capability is a behavioral guarantee that only some providers make, so
 * an absent declaration denies it. A generic one-shot provider must not get an
 * opt-in capability just because its worker verifies a shared verb such as
 * `environmentExecute`. Only a provider that declares the key `true` (and still
 * verifies the prerequisites and passes narrowing) gets the capability.
 */
const SANDBOX_CAPABILITY_OPT_IN_KEYS: ReadonlySet<SandboxCapabilityKey> = new Set([
  "incrementalSessionOutput",
  "concurrentSyncOperations",
  "duplexCommandStream",
  "runnerWebSocketIngress",
]);

/**
 * Verified prerequisite mapping: the worker methods each capability requires.
 *
 * Each capability maps to a list of requirement groups. A group holds one or
 * more verbs; the group is met when the runtime verified AT LEAST ONE verb in
 * it. A capability verifies only when EVERY group is met.
 *
 * The verbs are the worker method names from the worker discovery list (the
 * plugin worker reports them from `handleInitialize`). A built-in provider maps
 * its own methods to the same verb names through
 * {@link builtinSandboxProviderVerifiedMethods}, so both branches share this
 * mapping and the one normalizer below.
 *
 * The mapping was audited against the worker discovery list and the runtime
 * execution guards:
 * - `nativeSyncIn`/`nativeSyncOut` require the matching sync verb; the native
 *   sync guard checks both verbs before it routes a lease to the native hook.
 * - `reusableLeases` requires `environmentResumeLease` (reattach),
 *   `environmentReleaseLease` (end-of-run release), and `environmentDestroyLease`
 *   (stale-lease teardown). All three run on the reuse path: the runtime resumes
 *   or releases the lease, and it destroys the stale lease when a resume fails
 *   before it acquires a fresh lease.
 * - `persistentProcessSessions` and `independentControlCommands` require
 *   `environmentExecute`; both run commands through it.
 * - `incrementalSessionOutput` requires `environmentExecute` too, because the
 *   provider tails the session log through it. The verified verb is necessary
 *   but not sufficient: this key is opt-in, so the declaration is the real gate
 *   (see {@link SANDBOX_CAPABILITY_OPT_IN_KEYS}).
 * - `concurrentSyncOperations` requires BOTH sync verbs, because parallel
 *   bidirectional transfer runs an inbound and an outbound transfer at the same
 *   time. The two verbs are separate required groups, so a provider that
 *   verifies only one direction cannot get the capability. The verbs are
 *   necessary but not sufficient: this key is opt-in, so the declaration is the
 *   real gate (see {@link SANDBOX_CAPABILITY_OPT_IN_KEYS}).
 * - `duplexCommandStream` requires `duplexChannelOpen`, the worker verb that
 *   opens the persistent duplex channel. The verified verb is necessary but not
 *   sufficient: this key is opt-in, so the declaration is the real gate. A
 *   provider that does not implement the duplex open verb resolves `false` and
 *   keeps the file bridge.
 */
const SANDBOX_CAPABILITY_PREREQUISITE_METHODS: Record<SandboxCapabilityKey, readonly (readonly string[])[]> = {
  // Reusable leases require ALL reuse verbs. Each verb is its own required
  // group, so every one must be verified. The list function that publishes
  // provider-level reusable support checks the same verbs; both read from
  // `REUSABLE_LEASE_WORKER_METHODS`, so the runtime guard and the published
  // value cannot drift.
  reusableLeases: REUSABLE_LEASE_WORKER_METHODS.map((method) => [method]),
  nativeSyncIn: [["environmentSyncIn"]],
  nativeSyncOut: [["environmentSyncOut"]],
  persistentProcessSessions: [["environmentExecute"]],
  independentControlCommands: [["environmentExecute"]],
  incrementalSessionOutput: [["environmentExecute"]],
  concurrentSyncOperations: [["environmentSyncIn"], ["environmentSyncOut"]],
  duplexCommandStream: [["duplexChannelOpen"]],
  runnerWebSocketIngress: [["environmentRunnerIngressEndpoint"]],
};

function capabilityIsVerified(
  key: SandboxCapabilityKey,
  verifiedMethods: ReadonlySet<string>,
): boolean {
  return SANDBOX_CAPABILITY_PREREQUISITE_METHODS[key].every((group) =>
    group.some((verb) => verifiedMethods.has(verb)),
  );
}

/**
 * Map a built-in sandbox provider's own methods to the worker verb names the
 * prerequisite mapping uses, so the built-in branch and the plug-in branch feed
 * the SAME normalizer. A built-in provider has no native sync hooks, so it never
 * verifies a sync verb. It verifies `environmentExecute` when it implements
 * `execute`, and the reuse verbs only when it declares `supportsReusableLeases`.
 * A built-in reusable provider destroys its own leases in-process, so it
 * verifies `environmentDestroyLease` with the two reuse verbs.
 */
export function builtinSandboxProviderVerifiedMethods(
  provider: { supportsReusableLeases?: boolean; execute?: unknown } | null | undefined,
): string[] {
  if (!provider) return [];
  const methods: string[] = [];
  if (typeof provider.execute === "function") {
    methods.push("environmentExecute");
  }
  if (provider.supportsReusableLeases === true) {
    methods.push(
      "environmentResumeLease",
      "environmentReleaseLease",
      "environmentDestroyLease",
    );
  }
  return methods;
}

// `EnvironmentDriverCapabilitySupport` and `ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT`
// now live in the dependency-leaf module `environment-driver-traits.ts`, next to
// the other static per-driver traits. Re-export both names here so an existing
// import of this module keeps resolving.
export {
  ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT,
  type EnvironmentDriverCapabilitySupport,
} from "./environment-driver-traits.js";
import { ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT } from "./environment-driver-traits.js";
import { warmSandboxWindowMetadata } from "./warm-sandbox-expiry.js";

/**
 * The one general capability classifier. It resolves each of the eight effective
 * capabilities as static support ∩ verified ∩ declared ∩ narrowing, and returns
 * the read-only eight-field snapshot. Every driver reads the same classifier, so
 * the runtime no longer branches on the driver name.
 *
 * - `supportedCapabilities` is the driver's static support definition (see
 *   {@link ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT}). A capability not in the set
 *   resolves `false` regardless of the other inputs. An absent set applies no
 *   static gate, so the classifier behaves as the pure declaration ∩ verified ∩
 *   narrowing normalizer.
 * - `verifiedMethods` is the runtime's verified worker verb list (the plug-in
 *   worker's `supportedMethods`, or a built-in provider mapped through
 *   {@link builtinSandboxProviderVerifiedMethods}). A missing or empty list
 *   verifies nothing, so every capability resolves `false` (fail closed).
 * - `declared` is the provider's declaration. An absent flag defers to the
 *   verified discovery baseline for a worker-property capability; it never grants
 *   an opt-in capability. A present flag can only remove a capability.
 * - `narrowing` is the per-target restriction from the config or lease. An absent
 *   key applies no restriction; a `false` value removes the capability.
 *
 * The two default rules stay intact. An absent declaration defers to the
 * verified baseline for a worker-property capability. The three opt-in
 * capabilities deny by default (see {@link SANDBOX_CAPABILITY_OPT_IN_KEYS}). A
 * declaration never grants a capability the runtime did not verify.
 */
export function classifyEnvironmentCapabilities(input: {
  verifiedMethods?: readonly string[] | null;
  declared?: Partial<SandboxProviderCapabilities> | null;
  narrowing?: Partial<Record<SandboxCapabilityKey, boolean>> | null;
  supportedCapabilities?: ReadonlySet<SandboxCapabilityKey> | null;
}): EffectiveExecutionCapabilities {
  const verifiedMethods = new Set(input.verifiedMethods ?? []);
  const declared = input.declared ?? {};
  const narrowing = input.narrowing ?? {};
  const supportedCapabilities = input.supportedCapabilities ?? null;

  const resolve = (key: SandboxCapabilityKey): boolean => {
    // The static support definition is the first gate. A capability the driver
    // family cannot support resolves false, whatever the other inputs say. An
    // absent set applies no static gate.
    if (supportedCapabilities && !supportedCapabilities.has(key)) return false;
    const verified = capabilityIsVerified(key, verifiedMethods);
    // An absent declaration defers to the verified baseline for a worker-property
    // capability (true = no extra restriction), but denies an opt-in capability
    // (false). A present declaration can only narrow.
    const declaredDefault = SANDBOX_CAPABILITY_OPT_IN_KEYS.has(key) ? false : true;
    const declaredAllows = declared[key] ?? declaredDefault;
    // An absent narrowing applies no restriction.
    const narrowingAllows = narrowing[key] ?? true;
    return verified && declaredAllows && narrowingAllows;
  };

  return {
    reusableLeases: resolve("reusableLeases"),
    nativeSyncIn: resolve("nativeSyncIn"),
    nativeSyncOut: resolve("nativeSyncOut"),
    persistentProcessSessions: resolve("persistentProcessSessions"),
    independentControlCommands: resolve("independentControlCommands"),
    incrementalSessionOutput: resolve("incrementalSessionOutput"),
    concurrentSyncOperations: resolve("concurrentSyncOperations"),
    duplexCommandStream: resolve("duplexCommandStream"),
    runnerWebSocketIngress: resolve("runnerWebSocketIngress"),
  };
}

/**
 * Build the per-target narrowing for a sandbox lease. Narrowing removes a
 * capability that the provider verified and declared but that this specific
 * lease or config cannot use. Each source is grounded in existing runtime
 * behavior:
 * - `reusableLeases` follows this lease's resolved policy (an ephemeral lease
 *   never reuses).
 * - a Kubernetes Job lease disables native sync (mirrors the native sync guard,
 *   which falls back for a `job` backend or a `nativeFileSyncUnsupported` lease).
 * - `configResolutionFailed` marks that the runtime could not resolve the
 *   provider config. A provider whose config cannot be resolved is untrusted, so
 *   the runtime fails closed and narrows `persistentProcessSessions`,
 *   `incrementalSessionOutput`, and `duplexCommandStream` to false. An empty
 *   config alone does not fail closed; only a resolution error does.
 */
export function buildSandboxCapabilityNarrowing(input: {
  leasePolicy?: EnvironmentLease["leasePolicy"] | null;
  leaseMetadata?: Record<string, unknown> | null;
  configResolutionFailed?: boolean;
}): Partial<Record<SandboxCapabilityKey, boolean>> {
  const narrowing: Partial<Record<SandboxCapabilityKey, boolean>> = {};
  const metadata = input.leaseMetadata ?? {};

  narrowing.reusableLeases = input.leasePolicy === "reuse_by_environment";

  if (metadata.backend === "job" || metadata.nativeFileSyncUnsupported === true) {
    narrowing.nativeSyncIn = false;
    narrowing.nativeSyncOut = false;
  }

  if (input.configResolutionFailed === true) {
    // The runtime could not resolve the provider config, so it fails closed and
    // denies persistent process sessions, incremental session output, and the
    // duplex command stream. The session-output streaming gate reads
    // `incrementalSessionOutput`, so it must narrow with the persistent-session
    // gate to keep the fail-closed behavior. The duplex command stream opens a
    // host-owned bidirectional channel, so an untrusted provider must not keep
    // it either.
    narrowing.persistentProcessSessions = false;
    narrowing.incrementalSessionOutput = false;
    narrowing.duplexCommandStream = false;
  }

  return narrowing;
}

export function buildEnvironmentLeaseContext(input: {
  persistedExecutionWorkspace: Pick<ExecutionWorkspace, "id" | "mode"> | null;
}) {
  return {
    executionWorkspaceId: input.persistedExecutionWorkspace?.id ?? null,
    executionWorkspaceMode: input.persistedExecutionWorkspace?.mode ?? null,
  };
}

/**
 * The per-run duplex bridge input. The host resolves it for each new run before
 * it selects the sandbox callback bridge transport. When `enableDuplexBridge` is
 * false the host keeps the file bridge with no manifest change and no redeploy.
 * The transport selection reads this input in a later phase; this phase only
 * delivers the setting and the per-run read.
 */
export interface ResolvedSandboxDuplexBridgeInput {
  /** True only when the instance opts in to the sandbox duplex command stream. */
  enableDuplexBridge: boolean;
}

/**
 * Map the experimental instance setting `enableSandboxDuplexBridge` into the
 * per-run duplex bridge input. The setting is the kill switch. It defaults off,
 * so an absent or false setting keeps the file bridge.
 */
export function resolveSandboxDuplexBridgeInput(
  experimental: Pick<InstanceExperimentalSettings, "enableSandboxDuplexBridge">,
): ResolvedSandboxDuplexBridgeInput {
  return { enableDuplexBridge: experimental.enableSandboxDuplexBridge === true };
}

function stripSecretRefValuesFromPluginLeaseMetadata(input: {
  metadata: Record<string, unknown> | null | undefined;
  schema: Record<string, unknown> | null | undefined;
}): Record<string, unknown> {
  const sanitized = structuredClone(input.metadata ?? {}) as Record<string, unknown>;

  for (const path of collectSecretRefPaths(input.schema)) {
    const keys = path.split(".");
    const parents: Array<{ container: Record<string, unknown>; key: string }> = [];
    let cursor: Record<string, unknown> | null = sanitized;

    for (let index = 0; index < keys.length - 1; index += 1) {
      const key = keys[index]!;
      const next = cursor?.[key];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        cursor = null;
        break;
      }
      parents.push({ container: cursor, key });
      cursor = next as Record<string, unknown>;
    }

    if (!cursor) continue;

    const leafKey = keys[keys.length - 1]!;
    if (!Object.prototype.hasOwnProperty.call(cursor, leafKey)) continue;
    delete cursor[leafKey];

    for (let index = parents.length - 1; index >= 0; index -= 1) {
      const { container, key } = parents[index]!;
      const value = container[key];
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value as Record<string, unknown>).length === 0
      ) {
        delete container[key];
      } else {
        break;
      }
    }
  }

  return sanitized;
}

export interface EnvironmentDriverAcquireInput {
  purpose?: "run" | "login";
  loginCommandKey?: import("@paperclipai/plugin-sdk").PluginLoginCommandKey;
  companyId: string;
  environment: Environment;
  /** Saved environment before run-only lease retention settings. */
  configuredEnvironment?: Environment;
  issueId: string | null;
  agentId: string | null;
  actingUserId?: string | null;
  /**
   * UUID of the owning heartbeat run, or null for ad-hoc invocations
   * (e.g. operator-initiated `Test` probes) that are not tied to a run.
   * Null leases must be released by id via `getDriver(...).releaseRunLease`
   * since `releaseRunLeases(heartbeatRunId)` cannot find them.
   */
  heartbeatRunId: string | null;
  executionWorkspaceId: string | null;
  executionWorkspaceMode: ExecutionWorkspace["mode"] | null;
  executionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
  runnerTaskProjectIds?: readonly string[];
  runnerTaskResumeSessionId?: string | null;
  replacementWorkspaceCreation?: string;
  /**
   * The harness/adapter type for this run (the agent's adapter). Drivers that
   * materialize a per-run sandbox use it to select the runtime image so a single
   * environment can serve mixed harnesses; null falls back to the environment's
   * configured default adapter.
   */
  adapterType: string | null;
  /**
   * The harness of a new Runner run. A plugin Runner-task driver may have to run
   * it one turn at a time. Unset for a run that recovers its admitted lifecycle.
   */
  newRunHarness?: string;
  /** Resolve an immutable provider snapshot identity for an explicit platform probe. */
  resolveSnapshotIdentity?: boolean;
  /**
   * Force applying the active custom-image template even when issueId and
   * heartbeatRunId are null. Operator-initiated `Test` probes set this so the
   * probe uses the operator-prepared custom image for the runtime lease instead
   * of the base image, matching what real agent runs do.
   */
  applyCustomImageTemplate?: boolean;
  /**
   * The latest time the acquired lease may stay active. A caller with an
   * independent deadline (for example the setup-token login session) sets it,
   * so the driver bounds the persisted lease expiry to this time. The driver
   * records the earlier of this time and the provider expiry. Null or undefined
   * keeps the provider expiry only, so all other callers keep the current
   * behavior.
   */
  requestedExpiresAt?: Date | null;
  /**
   * The run's warm runner idle window (ms) when the run keeps a warm runner on
   * a reusable sandbox. The sandbox-provider driver forwards it to the provider
   * worker only (never to lease identity or metadata), so the provider can keep
   * its idle auto-stop strictly after the host's warm idle window.
   */
  warmRunnerIdleTimeoutMs?: number;
  /**
   * The run's remote runner reconnect grace when the run places a remote runner
   * on the sandbox. Forwarded to the provider worker only (never to lease
   * identity or metadata), so a provider idle auto-stop cannot stop the sandbox
   * during a controller outage the host still recovers.
   */
  runnerReconnectGraceMs?: number;
  /**
   * Re-check the environment company binding inside the lease insert
   * transaction. The login acquire paths set this so a managed reconciliation
   * that binds the sandbox to another company between the route guard and this
   * acquire cannot let the login run in a foreign-company sandbox. The lease
   * insert then rejects a foreign-company environment with the 403
   * `environment_company_mismatch` and holds no lease. An unbound
   * (instance-global) environment stays open. Other callers keep the current
   * behavior.
   */
  assertCompanyBinding?: boolean;
  /**
   * Invoked once before falling back to any non-fast-rotated acquisition path
   * (slow plugin driver resolution / `environmentResumeLease` / `acquireLease`)
   * when the caller deferred its pre-acquire controller lease check to
   * `tryFastRotateAttachedPluginTaskLease`.
   */
  onBeforeSlowAcquire?: () => Promise<void>;
  /**
   * Optional sidecar work overlapped with `environmentResumeLease` RPC after
   * inline controller ownership and attached warm lease candidacy are verified.
   */
  onWarmAttachedResumeRpc?: () => Promise<void>;
  /**
   * Optional Wave-2 preloaded active/retained/pending_cleanup lease rows for
   * this `(environmentId, issueId, agentId, driverKey, heartbeatRunId)` scope
   * so attached warm turns can atomically fence and rotate in Postgres BEFORE
   * `environmentResumeLease` without a separate pre-read wave.
   */
  preloadedPluginLeaseRows?: PreloadedPluginTaskLeaseCandidates;
}

export interface PreloadedPluginTaskLeaseCandidates {
  environmentId: string;
  issueId: string;
  agentId: string;
  driverKey: string;
  heartbeatRunId: string;
  rows: Array<typeof environmentLeases.$inferSelect>;
}

function jsonRecordValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => jsonRecordValuesEqual(v, b[i]))
    );
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec).filter((k) => aRec[k] !== undefined);
  const bKeys = Object.keys(bRec).filter((k) => bRec[k] !== undefined);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((k) => Object.hasOwn(bRec, k) && jsonRecordValuesEqual(aRec[k], bRec[k]))
  );
}

export interface EnvironmentDriverReleaseInput {
  resourceDisposition?: "stop_and_retain";
  /** Explicit Stop may terminate in-flight setup rather than drain it. */
  cancelActiveWork?: boolean;
  environment: Environment;
  lease: EnvironmentLease;
  status: Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed">;
}

function resolvePluginSandboxRpcTimeoutMs(
  config: Record<string, unknown>,
  defaultTimeoutMs?: number,
): number | undefined {
  const configuredTimeoutMs = typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : defaultTimeoutMs;
  const timeoutCandidates = [
    configuredTimeoutMs,
    typeof config.bridgeRequestTimeoutMs === "number" ? config.bridgeRequestTimeoutMs : undefined,
  ]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)
    .map((value) => Math.trunc(value));

  if (timeoutCandidates.length === 0) {
    return undefined;
  }

  return resolvePluginExecuteRpcTimeoutMs({
    requestedTimeoutMs: Math.max(...timeoutCandidates),
    config,
  });
}

export interface EnvironmentDriverLeaseInput {
  environment: Environment;
  lease: EnvironmentLease;
  failureReason?: string;
}

export interface EnvironmentDriverResumeInput extends EnvironmentDriverLeaseInput {
  requestedCwd?: string;
  /** The run's warm runner idle window, forwarded to the provider worker only. */
  warmRunnerIdleTimeoutMs?: number;
  /** The run's remote runner reconnect grace, forwarded to the provider worker only. */
  runnerReconnectGraceMs?: number;
  /** Upper bound for the provider resume call, so a caller's retry budget bounds a retry.
   * Only the sandbox plugin driver honors it; other drivers keep their own deadline. */
  timeoutMs?: number;
}

export interface EnvironmentDriverRealizeWorkspaceInput extends EnvironmentDriverLeaseInput {
  workspace: {
    localPath?: string;
    remotePath?: string;
    mode?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface EnvironmentDriverExecuteInput extends EnvironmentDriverLeaseInput {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  /** Total command execution budget for an explicitly requested session.
   * Separate from the timeout of an individual status/log observation. */
  commandTimeoutMs?: number;
  /**
   * Run this command outside the lease's persistent session. The run
   * orchestrator sets this on the workspace provision command, which runs before
   * the run opens its trace root. A sandbox provider that opens a persistent
   * session on the first command must run this command one-shot and keep the
   * session closed, so the session first opens on an in-run command whose setup
   * span parents to the run trace. The default keeps the session path.
   */
  bypassSession?: boolean;
  /**
   * Force the command onto the lease's persistent session even when no run step
   * is active. The ACP process session bridge sets this so the long-lived agent
   * command opens the session and streams its output through the session log
   * stream. `bypassSession: true` still wins, so an explicit bypass is never
   * overridden. The default keeps the context-based session selection.
   */
  forceSession?: boolean;
  /**
   * Incremental log sink for one execute call. When set, the plugin worker
   * delivers each `stdout` and `stderr` chunk to this sink through the
   * `execute.log` notification while the command runs, before the final result.
   * The runtime forwards it to the plugin worker manager, which routes each
   * chunk to this sink by the host-issued invocation id. A driver that does not
   * stream ignores it and returns only the final result.
   */
  onLog?: ExecuteLogSink;
}

export interface EnvironmentDriverSyncInput extends EnvironmentDriverLeaseInput {
  operations: PluginSyncOperation[];
  minimumTimeoutMs?: number;
}

export interface EnvironmentDriverOpenDuplexChannelInput extends EnvironmentDriverLeaseInput {
  /**
   * The command argument vector the sandbox runs as the duplex channel child
   * process. Element 0 is the program. The worker runs the vector with no
   * shell, so a shell metacharacter in an element cannot inject a command.
   */
  command: readonly string[];
}

export interface EnvironmentDriverRunnerIngressInput
  extends EnvironmentDriverLeaseInput {
  port: number;
  path: string;
}

export interface EnvironmentRuntimeDriver {
  readonly driver: string;
  inspectLeaseResource?(input: { environment: Environment | null; lease: EnvironmentLease }): Promise<PluginEnvironmentLeaseObservation | undefined>;
  acquireRunLease(input: EnvironmentDriverAcquireInput): Promise<EnvironmentLease>;
  releaseRunLease(input: EnvironmentDriverReleaseInput): Promise<EnvironmentLease | null>;
  resumeRunLease?(input: EnvironmentDriverResumeInput): Promise<PluginEnvironmentLease | EnvironmentLease | null>;
  destroyRunLease?(input: EnvironmentDriverLeaseInput): Promise<EnvironmentLease | null>;
  realizeWorkspace?(input: EnvironmentDriverRealizeWorkspaceInput): Promise<PluginEnvironmentRealizeWorkspaceResult>;
  execute?(input: EnvironmentDriverExecuteInput): Promise<PluginEnvironmentExecuteResult>;
  /**
   * Optional native inbound/outbound file transfer, delegated to the plugin
   * worker's `environmentSyncIn`/`environmentSyncOut` verbs. Only present for
   * plugin-backed sandbox drivers whose worker advertises both verbs; callers
   * gate on {@link EnvironmentRuntimeDriver.supportsSync}.
   */
  syncIn?(input: EnvironmentDriverSyncInput): Promise<PluginEnvironmentSyncResult>;
  syncOut?(input: EnvironmentDriverSyncInput): Promise<PluginEnvironmentSyncResult>;
  /**
   * Optional persistent duplex channel. Present only for a plugin-backed sandbox
   * driver whose lease grants the `duplexCommandStream` capability. The driver
   * opens the host-owned duplex route on the plugin worker and adapts it to the
   * cross-layer {@link CommandManagedDuplexChannel}. Other drivers omit it.
   *
   * HTTP/2 is the preferred transport. `queue_v1` is the soft-deprecated fallback.
   */
  openDuplexChannel?(
    input: EnvironmentDriverOpenDuplexChannelInput,
  ): Promise<CommandManagedDuplexChannel>;
  getRunnerIngressEndpoint?(
    input: EnvironmentDriverRunnerIngressInput,
  ): Promise<RunnerIngressEndpoint>;
  /** True when the lease's plugin worker advertises both sync verbs. */
  supportsSync?(input: EnvironmentDriverLeaseInput): boolean;
  /**
   * True when a new lease for this environment can be reusable: the provider
   * declares reusable leases and, for a plugin, its running worker verifies the
   * reuse methods. It uses the acquisition path's rule without waiting for a
   * worker; a worker that is not running yet reads false.
   */
  providerSupportsReusableLeases?(environment: Pick<Environment, "driver" | "config">): Promise<boolean>;
  /**
   * Resolve the effective eight-field capability snapshot for this driver and
   * lease. Every driver implements this general method, so a caller never
   * needs to branch on the driver name to read a capability.
   *
   * - `local` and `ssh` resolve every capability `false`: their static support
   *   definition names none of the eight capabilities (see
   *   {@link ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT}).
   * - `sandbox` resolves through the general classifier with its static
   *   support definition, the per-lease declaration and verified worker
   *   methods, and the per-lease narrowing.
   * - `plugin` resolves through the general classifier with its static
   *   support definition, the live plugin worker method list, exact-plugin
   *   pinning for the plugin that acquired the lease, and per-lease
   *   narrowing.
   *
   * The method always returns a full snapshot, never `null`. A driver that
   * cannot verify a prerequisite (a missing worker, a stale plugin pin, an
   * unresolvable config) fails closed and resolves the affected fields
   * `false`; it does not throw for that case. A caller that needs to tell
   * "this driver has no capability model" apart from "this driver is not
   * registered" reads {@link ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT} directly.
   */
  resolveCapabilities(input: EnvironmentDriverLeaseInput): Promise<EffectiveExecutionCapabilities>;
  /**
   * Report whether the lease's provider manifest declares WebSocket ingress mode
   * (`sandboxCapabilities.runnerWebSocketIngress === true`), so transport routing
   * fails closed instead of falling back to direct outbound WSS if ingress is
   * unavailable at runtime.
   */
  requiresRunnerWebSocketIngress?(input: EnvironmentDriverLeaseInput): Promise<boolean>;
  /**
   * Retry the provider teardown for an orphan sandbox that an earlier acquire
   * provisioned but could not tear down. The pending-cleanup lease row carries
   * the provider, the provider lease id, and the immutable config metadata, so
   * the retry resolves the teardown from the row alone. It never reads the
   * current environment provider, so a provider change or an environment delete
   * cannot strand the teardown. `environment` is null when a delete already
   * removed the environment row. The method throws when the teardown fails, so
   * the cleanup sweep keeps the row for a later retry. Any returned provider
   * receipt must be validated and persisted by the caller at lease release.
   */
  retryPendingSandboxTeardown?(input: { environment: Environment | null; lease: EnvironmentLease }): Promise<unknown>;
  /**
   * Report whether the provider worker can run an orphan teardown now. A plugin
   * sandbox provider worker can be briefly down during its own restart window.
   * A teardown in that window throws, and the cleanup sweep would count that
   * throw against the finite retry cap. So the sweep probes this method before
   * it claims a retry attempt, and skips the lease when the worker is not ready.
   * A later sweep retries after the worker recovers. The method reports `true`
   * for every persistent condition (a built-in provider, a missing plugin, or an
   * absent worker manager), so the teardown still runs, throws, and counts
   * toward the cap. It reports `false` only for the transient worker-down window.
   */
  isPendingCleanupWorkerReady?(input: { environment: Environment | null; lease: EnvironmentLease }): Promise<boolean>;
  /**
   * Flush the in-process buffer of orphan pending-cleanup records that every
   * synchronous database write could not land. The acquire buffers an orphan
   * here when the database is down after a failed teardown, so no durable row
   * exists yet. The cleanup sweep calls this method each tick. The method
   * re-inserts each buffered record. A record whose write now succeeds leaves the
   * buffer and becomes a normal `pending_cleanup` row that the sweep tears down.
   * A record whose write still fails stays in the buffer for a later flush. The
   * method reports how many records it recovered and how many still wait.
   */
  flushDeferredOrphanCleanups?(): Promise<{ recovered: number; pending: number }>;
}

export { ReusableSandboxResumeError };

export class RunnerHarnessBackupUnavailableError extends Error {
  readonly providerLeaseId: string;

  constructor(providerLeaseId: string) {
    super(
      `runner_harness_backup_unavailable: reusable sandbox "${providerLeaseId}" ` +
        "was confirmed lost, but no complete verified failover backup is available",
    );
    this.name = "RunnerHarnessBackupUnavailableError";
    this.providerLeaseId = providerLeaseId;
  }
}

export interface EnvironmentRuntimeLeaseRecord {
  environment: Environment;
  lease: EnvironmentLease;
  leaseContext: ReturnType<typeof buildEnvironmentLeaseContext>;
}

/**
 * Host-side decision for the provider resource after a run. This is kept
 * separate from heartbeat status: a failed turn can still leave a reusable
 * sandbox resumable, while a disposable successful turn must destroy it.
 * An omitted disposition preserves the legacy adapter behavior.
 */
export type ProviderResourceDisposition =
  | "keep_running"
  | "stop_and_retain"
  | "destroy";

const DEFAULT_PLUGIN_SANDBOX_WORKER_READY_TIMEOUT_MS = 5_000;
const DEFAULT_PLUGIN_SANDBOX_WORKER_RESUME_WAIT_MS = 60_000;
const DEFAULT_PLUGIN_SANDBOX_WORKER_READY_POLL_MS = 100;

const DEFAULT_DEFERRED_ORPHAN_CLEANUP_BUFFER_LIMIT = 256;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getLeaseDriverKey(
  lease: Pick<EnvironmentLease, "metadata">,
  environment: Pick<Environment, "driver"> | null,
): string {
  const leaseDriver = typeof lease.metadata?.driver === "string" ? lease.metadata.driver : null;
  // An orphan `pending_cleanup` row whose environment a delete removed keeps its
  // driver in the metadata, so the sweep still finds the sandbox driver. Fall
  // back to "sandbox" because only sandbox leases record orphan cleanup.
  return leaseDriver ?? environment?.driver ?? "sandbox";
}

function toEnvironmentLeaseSnapshot(row: typeof environmentLeases.$inferSelect): EnvironmentLease {
  return {
    id: row.id,
    companyId: row.companyId,
    environmentId: row.environmentId,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    issueId: row.issueId ?? null,
    heartbeatRunId: row.heartbeatRunId ?? null,
    status: row.status as EnvironmentLease["status"],
    leasePolicy: row.leasePolicy as EnvironmentLease["leasePolicy"],
    provider: row.provider ?? null,
    providerLeaseId: row.providerLeaseId ?? null,
    acquiredAt: row.acquiredAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt ?? null,
    releasedAt: row.releasedAt ?? null,
    failureReason: row.failureReason ?? null,
    cleanupStatus: row.cleanupStatus as EnvironmentLease["cleanupStatus"],
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function reusableRuntimeFingerprint(input: {
  provider: string;
  adapterType: string | null;
  config: Record<string, unknown>;
}): string {
  return createHash("sha256")
    .update(stableStringify(input))
    .digest("hex");
}

function serializeLeaseFingerprint(
  fingerprint: EffectiveRunConfigFingerprint | null | undefined,
): Record<string, unknown> | null {
  if (!fingerprint) return null;
  return {
    version: fingerprint.version,
    category: fingerprint.category,
    algorithm: fingerprint.algorithm,
    fingerprint: fingerprint.fingerprint,
  };
}

function readLeaseFingerprint(value: unknown): string | null {
  return isRecord(value) ? readString(value.fingerprint) : null;
}

async function buildEnvironmentSecretMetadataForLeaseFingerprint(input: {
  db: Db;
  companyId: string;
  environment: Environment;
}): Promise<EffectiveRunConfigSecretVersionMetadata[]> {
  const refs = await collectEnvironmentSecretRefs({
    db: input.db,
    environment: input.environment,
  });
  if (refs.length === 0) return [];

  const secretIds = [...new Set(refs.map((ref) => ref.secretId))];
  const joinedRows = await input.db
    .select({
      secret: companySecrets,
      latestVersionRow: companySecretVersions,
    })
    .from(companySecrets)
    .leftJoin(
      companySecretVersions,
      and(
        eq(companySecretVersions.secretId, companySecrets.id),
        eq(companySecretVersions.version, companySecrets.latestVersion),
      ),
    )
    .where(
      and(
        eq(companySecrets.companyId, input.companyId),
        inArray(companySecrets.id, secretIds),
      ),
    );
  const secretsById = new Map<string, typeof companySecrets.$inferSelect>();
  const versionsBySecretAndNumber = new Map<string, typeof companySecretVersions.$inferSelect>();
  for (const row of joinedRows) {
    secretsById.set(row.secret.id, row.secret);
    if (row.latestVersionRow) {
      versionsBySecretAndNumber.set(
        `${row.latestVersionRow.secretId}:${row.latestVersionRow.version}`,
        row.latestVersionRow,
      );
    }
  }

  const pinnedVersionRequests = refs.flatMap((ref) => {
    const secret = secretsById.get(ref.secretId);
    if (!secret) return [];
    const resolvedVersion = ref.versionSelector === "latest" || ref.versionSelector === undefined
      ? secret.latestVersion
      : ref.versionSelector;
    return typeof resolvedVersion === "number"
      && !versionsBySecretAndNumber.has(`${secret.id}:${resolvedVersion}`)
      && resolvedVersion !== secret.latestVersion
      ? [{ secretId: secret.id, version: resolvedVersion }]
      : [];
  });
  if (pinnedVersionRequests.length > 0) {
    const versionSecretIds = [...new Set(pinnedVersionRequests.map((request) => request.secretId))];
    const versions = [...new Set(pinnedVersionRequests.map((request) => request.version))];
    const pinnedRows = await input.db
      .select()
      .from(companySecretVersions)
      .where(
        and(
          inArray(companySecretVersions.secretId, versionSecretIds),
          inArray(companySecretVersions.version, versions),
        ),
      );
    for (const row of pinnedRows) {
      versionsBySecretAndNumber.set(`${row.secretId}:${row.version}`, row);
    }
  }

  const metadata: EffectiveRunConfigSecretVersionMetadata[] = [];
  for (const ref of refs) {
    const secret = secretsById.get(ref.secretId);
    if (!secret) {
      metadata.push({
        configPath: ref.configPath,
        envKey: null,
        secretId: ref.secretId,
        version: typeof ref.versionSelector === "number" ? ref.versionSelector : "unresolved",
        outcome: "failure",
      });
      continue;
    }

    const resolvedVersion = ref.versionSelector === "latest" || ref.versionSelector === undefined
      ? secret.latestVersion
      : ref.versionSelector;
    const versionRow = typeof resolvedVersion === "number"
      ? versionsBySecretAndNumber.get(`${secret.id}:${resolvedVersion}`) ?? null
      : null;

    metadata.push({
      configPath: ref.configPath,
      envKey: null,
      secretId: secret.id,
      version: resolvedVersion,
      provider: secret.provider,
      providerVersionRef: versionRow?.providerVersionRef ?? null,
      outcome: versionRow ? "success" : "failure",
    });
  }

  return metadata;
}

async function buildReusableSandboxLeaseFingerprint(input: {
  db: Db;
  companyId: string;
  environment: Environment;
  executionWorkspaceId: string | null;
  issueId: string | null;
  agentId: string | null;
  actingUserId?: string | null;
  adapterType: string | null;
  provider: string;
  providerConfig: Record<string, unknown>;
  providerPlugin?: {
    id: string;
    pluginKey: string;
    packageName: string;
    version: string;
  } | null;
  preResolvedSecretMetadata?: Awaited<ReturnType<typeof buildEnvironmentSecretMetadataForLeaseFingerprint>>;
  preResolvedWorkspaceMigration?: Awaited<ReturnType<typeof readNativeWorkspaceMigration>> | null;
}): Promise<EffectiveRunConfigFingerprint> {
  const [secretMetadata, workspaceMigration] = await Promise.all([
    input.preResolvedSecretMetadata !== undefined
      ? Promise.resolve(input.preResolvedSecretMetadata)
      : buildEnvironmentSecretMetadataForLeaseFingerprint({
          db: input.db,
          companyId: input.companyId,
          environment: input.environment,
        }),
    input.preResolvedWorkspaceMigration !== undefined
      ? Promise.resolve(input.preResolvedWorkspaceMigration)
      : input.executionWorkspaceId
        ? readNativeWorkspaceMigration(input.db, { companyId: input.companyId, id: input.executionWorkspaceId })
        : Promise.resolve(null),
  ]);
  return createEffectiveRunConfigFingerprints({
    lease: {
      companyId: input.companyId,
      environment: {
        id: input.environment.id,
        driver: input.environment.driver,
      },
      executionWorkspaceId: input.executionWorkspaceId,
      ...(workspaceMigration ? { workspaceMigrationGeneration: workspaceMigration.operationId } : {}),
      ...(input.executionWorkspaceId ? {} : { projectlessIssueId: input.issueId }),
      agentId: input.agentId,
      adapterType: input.adapterType,
      provider: input.provider,
      providerPlugin: input.providerPlugin ?? null,
      providerConfig: input.providerConfig,
      secrets: secretMetadata,
    },
    secretManifest: secretMetadata,
  }).leaseFingerprint;
}

function buildReusableSandboxLeaseScope(input: {
  companyId: string;
  environmentId: string;
  executionWorkspaceId: string | null;
  issueId: string | null;
  agentId: string | null;
  actingUserId?: string | null;
  adapterType: string | null;
  provider: string;
  config: Record<string, unknown>;
  leaseFingerprint?: EffectiveRunConfigFingerprint | null;
  providerMetadata?: Record<string, unknown> | null;
}): Record<string, unknown> | null {
  // Chat tasks need not have a project workspace. Their task + agent identity
  // is a stable, narrower reuse boundary; unscoped/ad-hoc probes cannot match it.
  if ((!input.executionWorkspaceId && !input.issueId) || !input.agentId) return null;
  const providerMetadata = input.providerMetadata ?? {};
  const adapterType = input.adapterType ?? null;
  const remoteCwd = readString(providerMetadata.remoteCwd);
  const workspaceSentinel = isRecord(providerMetadata.workspaceSentinel)
    ? { ...providerMetadata.workspaceSentinel }
    : null;
  return {
    version: 1,
    companyId: input.companyId,
    environmentId: input.environmentId,
    executionWorkspaceId: input.executionWorkspaceId,
    ...(input.executionWorkspaceId ? {} : { projectlessIssueId: input.issueId }),
    agentId: input.agentId,
    adapterType,
    provider: input.provider,
    runtimeFingerprint: reusableRuntimeFingerprint({
      provider: input.provider,
      adapterType,
      config: input.config,
    }),
    ...(input.leaseFingerprint
      ? { leaseFingerprint: serializeLeaseFingerprint(input.leaseFingerprint) }
      : {}),
    ...(remoteCwd ? { remoteCwd } : {}),
    ...(workspaceSentinel ? { workspaceSentinel } : {}),
  };
}

function reusableSandboxLeaseScopeMatches(input: {
  lease: Pick<EnvironmentLease, "metadata">;
  companyId: string;
  environmentId: string;
  executionWorkspaceId: string | null;
  issueId: string | null;
  agentId: string | null;
  actingUserId?: string | null;
  adapterType: string | null;
  provider: string;
  config: Record<string, unknown>;
  leaseFingerprint?: EffectiveRunConfigFingerprint | null;
  allowLegacyRuntimeFingerprint?: boolean;
}): boolean {
  if ((!input.executionWorkspaceId && !input.issueId) || !input.agentId) return false;
  const scope = input.lease.metadata?.reusableSandboxLease;
  if (!isRecord(scope)) return false;
  const adapterType = input.adapterType ?? null;
  const baseScopeMatches =
    scope.companyId === input.companyId &&
    scope.environmentId === input.environmentId &&
    scope.executionWorkspaceId === input.executionWorkspaceId &&
    (input.executionWorkspaceId !== null || scope.projectlessIssueId === input.issueId) &&
    scope.agentId === input.agentId &&
    scope.adapterType === adapterType &&
    scope.provider === input.provider;
  if (!baseScopeMatches) return false;

  const expectedLeaseFingerprint = input.leaseFingerprint?.fingerprint ?? null;
  if (expectedLeaseFingerprint) {
    const storedLeaseFingerprint = readLeaseFingerprint(scope.leaseFingerprint);
    if (storedLeaseFingerprint) {
      return storedLeaseFingerprint === expectedLeaseFingerprint;
    }
    if (!input.allowLegacyRuntimeFingerprint) return false;
  }

  return scope.runtimeFingerprint === reusableRuntimeFingerprint({
    provider: input.provider,
    adapterType,
    config: input.config,
  });
}

const SETTLING_REUSABLE_LEASE_WAIT_MS = 20_000;
const SETTLING_REUSABLE_LEASE_RECENT_MS = 2 * 60_000;

async function waitForSettlingReusableLease(db: Db, input: {
  companyId: string; environmentId: string; executionWorkspaceId: string | null; issueId: string | null;
  agentId: string; heartbeatRunId: string;
}): Promise<{ waited: boolean }> {
  const deadline = Date.now() + SETTLING_REUSABLE_LEASE_WAIT_MS;
  let waited = false;
  for (;;) {
    const nowMs = Date.now();
    const [settling] = await db.select({ id: environmentLeases.id }).from(environmentLeases)
      .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId),
        eq(heartbeatRuns.companyId, environmentLeases.companyId)))
      .where(and(
        eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.environmentId, input.environmentId),
        eq(environmentLeases.leasePolicy, "reuse_by_environment"),
        or(eq(environmentLeases.status, "active"), and(eq(environmentLeases.status, "pending_cleanup"),
          sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${SANDBOX_STOP_AND_RETAIN_KEY}`)),
        ne(environmentLeases.heartbeatRunId, input.heartbeatRunId),
        input.executionWorkspaceId
          ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId)
          : and(sql`${environmentLeases.executionWorkspaceId} is null`, eq(environmentLeases.issueId, input.issueId!)),
        sql`${environmentLeases.metadata}->>'agentId' = ${input.agentId}`,
        inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out"]),
        or(
          sql`${heartbeatRuns.finishedAt} > now() - make_interval(secs => ${SETTLING_REUSABLE_LEASE_RECENT_MS / 1000})`,
          and(
            eq(environmentLeases.status, "pending_cleanup"),
            sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) ? ${SANDBOX_STOP_AND_RETAIN_KEY}`,
            sql`${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true'`,
            sql`${pendingCleanupDeadlineSql(nowMs)} > ${nowMs}`,
          ),
        ),
      )).limit(1);
    if (!settling || Date.now() >= deadline) return { waited };
    waited = true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

export async function listReusableSandboxLeaseCandidates(db: Db, input: {
  companyId: string;
  environmentId: string;
  executionWorkspaceId: string | null;
  issueId: string | null;
  agentId: string;
  heartbeatRunId: string;
  environmentsSvc?: ReturnType<typeof environmentService>;
}): Promise<EnvironmentLease[]> {
  const svc = input.environmentsSvc ?? environmentService(db);
  const leases = await svc.listLeases(input.environmentId, {
    companyId: input.companyId,
    leasePolicy: "reuse_by_environment",
    reusableForRunId: input.heartbeatRunId,
    executionWorkspaceId: input.executionWorkspaceId,
    issueId: input.issueId,
    agentId: input.agentId,
    excludeKeptAfterReplacement: true,
  });
  return leases.filter(
    (lease) =>
      lease.leasePolicy === "reuse_by_environment" &&
      !reusableSandboxKeptAfterReplacement(lease) &&
      reusableLeaseCanBeResumed({ lease, heartbeatRunId: input.heartbeatRunId }) &&
      lease.executionWorkspaceId === input.executionWorkspaceId &&
      (input.executionWorkspaceId !== null || lease.issueId === input.issueId) &&
      lease.metadata?.agentId === input.agentId,
  );
}

function reusableLeaseCanBeResumed(input: {
  lease: Pick<EnvironmentLease, "status" | "heartbeatRunId" | "metadata">;
  heartbeatRunId: string | null;
}): boolean {
  if (abandonedWorkspaceFilesParked(input.lease)) return false;
  if (input.lease.status === "released" || input.lease.status === "retained") return true;
  return input.lease.status === "active" && input.heartbeatRunId !== null && input.lease.heartbeatRunId === input.heartbeatRunId;
}

function reusableLeaseCanBeCleanedUp(lease: Pick<EnvironmentLease, "status" | "metadata">): boolean {
  if (abandonedWorkspaceFilesParked(lease)) return false;
  return lease.status === "released" || lease.status === "retained";
}

export function findReusableSandboxLeaseId(input: {
  config: SandboxEnvironmentConfig;
  leases: Array<Pick<EnvironmentLease, "providerLeaseId" | "metadata">>;
}): string | null {
  // Host-only run behavior (for example streamRunLogs) is intentionally not
  // echoed by a sandbox provider in lease metadata and must not invalidate an
  // otherwise identical reusable provider lease.
  return findReusableSandboxProviderLeaseId({
    config: {
      provider: input.config.provider,
      ...stripSandboxProviderEnvelope(input.config),
    } as SandboxEnvironmentConfig,
    leases: input.leases,
  });
}

function createLocalEnvironmentDriver(db: Db): EnvironmentRuntimeDriver {
  const environmentsSvc = environmentService(db);

  return {
    driver: "local",

    async acquireRunLease(input) {
      return await environmentsSvc.acquireLease({
        companyId: input.companyId,
        environmentId: input.environment.id,
        executionWorkspaceId: input.executionWorkspaceId,
        issueId: input.issueId,
        heartbeatRunId: input.heartbeatRunId,
        leasePolicy: "ephemeral",
        provider: "local",
        assertCompanyBinding: input.assertCompanyBinding,
        metadata: {
          ...(input.agentId ? { agentId: input.agentId } : {}),
          driver: input.environment.driver,
          executionWorkspaceMode: input.executionWorkspaceMode,
        },
      });
    },

    async releaseRunLease(input) {
      return await environmentsSvc.releaseLease(input.lease.id, input.status);
    },

    async retryPendingSandboxTeardown({ lease }) {
      // A restart can strand a local bookkeeping lease after its run ends.
      // There is no provider sandbox to destroy; process ownership is checked
      // separately by conversation continuation before another run is admitted.
      // Never treat an unexpected provider resource as a local no-op cleanup.
      if (lease.provider !== "local" || lease.providerLeaseId !== null) {
        throw new Error("Local lease cleanup cannot release a provider resource.");
      }
    },

    async realizeWorkspace(input) {
      const record = buildWorkspaceRealizationRecordFromDriverInput({
        environment: input.environment,
        lease: input.lease,
        workspace: input.workspace,
        cwd: input.workspace.localPath ?? input.workspace.remotePath ?? null,
      });
      return {
        cwd: input.workspace.localPath ?? input.workspace.remotePath ?? "/",
        metadata: {
          workspaceRealization: record,
        },
      };
    },

    async resolveCapabilities() {
      // The local driver runs commands on the host file system with no
      // provider capability model, so its static support definition names
      // none of the eight capabilities. The classifier resolves every field
      // `false` regardless of the other inputs, so this method needs none.
      return classifyEnvironmentCapabilities({
        supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.local.supportedCapabilities,
      });
    },
  };
}

async function sshRunStopReceipt(db: Db, environment: Environment,
  lease: Pick<EnvironmentLease, "id" | "companyId" | "heartbeatRunId" | "issueId" | "provider" | "providerLeaseId"
    | "metadata" | "acquiredAt">) {
  if (!lease.heartbeatRunId) return undefined;
  try {
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, environment, {
      issueId: lease.issueId,
      heartbeatRunId: lease.heartbeatRunId,
    });
    if (parsed.driver !== "ssh") return undefined;
    const target = lease.metadata ?? {};
    if (target.host !== parsed.config.host || target.port !== parsed.config.port
      || target.username !== parsed.config.username) return undefined;
    const runAgeSec = Math.max(0, Math.ceil((Date.now() - new Date(lease.acquiredAt).getTime()) / 1000)) + 5;
    if (!await stopAndVerifySshRun(parsed.config, lease.heartbeatRunId, runAgeSec)) return undefined;
    return remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
  } catch {
    return undefined;
  }
}

function createSshEnvironmentDriver(db: Db): EnvironmentRuntimeDriver {
  const environmentsSvc = environmentService(db);

  return {
    driver: "ssh",

    async acquireRunLease(input) {
      const parsed = await resolveEnvironmentDriverConfigForRuntime(db, input.companyId, input.environment, {
        issueId: input.issueId,
        heartbeatRunId: input.heartbeatRunId,
        applyCustomImageTemplate: input.applyCustomImageTemplate ?? false,
      });
      if (parsed.driver !== "ssh") {
        throw new Error(`Expected SSH environment config for driver "${input.environment.driver}".`);
      }

      let remoteCwd: string;
      try {
        ({ remoteCwd } = await ensureSshWorkspaceReady(parsed.config));
      } catch (err) {
        // The workspace probe cannot exit 255 itself, so a transport failure
        // here means the host was unreachable or dropped the session before
        // any agent work. The closed errno lets lease acquisition retry it
        // like any other environment provider outage.
        // A path that the SSH user cannot create or enter is the owner's
        // configuration, and every retry repeats the same refusal.
        const pathRefusal = readSshWorkspacePathRefusal(err);
        if (pathRefusal !== null) throw new SshWorkspacePathUnavailableError(parsed.config.remoteWorkspacePath, pathRefusal, err);
        if (!isSshTransportFailure(err)) throw err;
        throw Object.assign(
          new Error(`SSH connection to the environment host failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err }),
          { code: "CONNECTION_FAILED" },
        );
      }
      return await environmentsSvc.acquireLease({
        companyId: input.companyId,
        environmentId: input.environment.id,
        executionWorkspaceId: input.executionWorkspaceId,
        issueId: input.issueId,
        heartbeatRunId: input.heartbeatRunId,
        leasePolicy: "ephemeral",
        provider: "ssh",
        assertCompanyBinding: input.assertCompanyBinding,
        providerLeaseId: `ssh://${parsed.config.username}@${parsed.config.host}:${parsed.config.port}${remoteCwd}`,
        metadata: {
          ...(input.agentId ? { agentId: input.agentId } : {}),
          driver: input.environment.driver,
          executionWorkspaceMode: input.executionWorkspaceMode,
          host: parsed.config.host,
          port: parsed.config.port,
          username: parsed.config.username,
          remoteWorkspacePath: parsed.config.remoteWorkspacePath,
          remoteCwd,
        },
      });
    },

    async releaseRunLease(input) {
      const termination = await sshRunStopReceipt(db, input.environment, input.lease);
      return await environmentsSvc.releaseLease(input.lease.id, input.status,
        termination ? { cleanupStatus: "success", remoteExecutionTermination: termination } : undefined);
    },

    async realizeWorkspace(input) {
      const record = buildWorkspaceRealizationRecordFromDriverInput({
        environment: input.environment,
        lease: input.lease,
        workspace: input.workspace,
        cwd:
          typeof input.lease.metadata?.remoteCwd === "string" && input.lease.metadata.remoteCwd.trim().length > 0
            ? input.lease.metadata.remoteCwd.trim()
            : input.workspace.remotePath ?? input.workspace.localPath ?? null,
      });
      return {
        cwd: record.remote.path ?? record.local.path,
        metadata: {
          workspaceRealization: record,
        },
      };
    },

    async resolveCapabilities() {
      // The SSH driver runs commands on a remote host through the SSH
      // transport with no provider capability model, so it supports none of
      // the eight capabilities either.
      return classifyEnvironmentCapabilities({
        supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.ssh.supportedCapabilities,
      });
    },
  };
}

/**
 * Adapt the worker manager's duplex host session to the cross-layer channel. The
 * two shapes differ in the exit and stop members: the host session resolves the
 * exit one time from `wait()`, so the channel bridges it to a one-time `onExit`
 * listener; `kill()` maps to `stop()`. The `write`, `onData`, and `close`
 * members map one to one.
 */
function adaptDuplexChannelHostSession(
  session: DuplexChannelHostSession,
): CommandManagedDuplexChannel {
  return {
    write(data: Uint8Array): void {
      session.write(data);
    },
    onData(listener: (chunk: Uint8Array) => void): void {
      session.onData(listener);
    },
    onExit(listener: (exit: { exitCode: number | null; transportClosed?: boolean }) => void): void {
      // `wait()` resolves one time with the exit and never rejects, so a single
      // `then` bridges it to the one-time exit listener. The exit carries
      // `transportClosed`, so the broker tells a real exit from a transport close.
      void session.wait().then((exit) => {
        listener(exit);
      });
    },
    stop(): void {
      session.kill();
    },
    close(): Promise<void> {
      return session.close();
    },
  };
}

/** One automatic snapshot re-qualification per environment and company at a
 * time in this process. Routes and services each build their own runtime, so
 * the pending probes are shared across all of them: a burst of runs behind one
 * stale proof boots one probe sandbox. */
const sandboxSnapshotRequalifications = new Map<string, Promise<{ environment: Environment | null; reason: string | null }>>();
/** A failed re-check answers later runs for the same saved config for this
 * long, so a queue of runs behind a broken snapshot boots one probe, not one each. */
const FAILED_SANDBOX_REQUALIFICATION_REUSE_MS = 2 * 60_000;

function createSandboxEnvironmentDriver(
  db: Db,
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    readOnlyInspection?: boolean;
    pluginWorkerReadyTimeoutMs?: number;
    pluginWorkerReadyPollMs?: number;
    pluginWorkerResumeWaitMs?: number;
    deferredOrphanCleanupBufferLimit?: number;
    orphanCleanupSpool?: SandboxOrphanCleanupSpool;
    orphanCleanupSpoolDir?: string;
  } = {},
): EnvironmentRuntimeDriver {
  const pluginWorkerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  const pluginWorkerReadyTimeoutMs = options.pluginWorkerReadyTimeoutMs ?? DEFAULT_PLUGIN_SANDBOX_WORKER_READY_TIMEOUT_MS;
  const pluginWorkerReadyPollMs = options.pluginWorkerReadyPollMs ?? DEFAULT_PLUGIN_SANDBOX_WORKER_READY_POLL_MS;
  const pluginWorkerResumeWaitMs = options.pluginWorkerResumeWaitMs ?? DEFAULT_PLUGIN_SANDBOX_WORKER_RESUME_WAIT_MS;
  // The buffer holds at least one orphan, so a zero or negative override never
  // drops every buffered record.
  const deferredOrphanCleanupBufferLimit = Math.max(
    1,
    options.deferredOrphanCleanupBufferLimit ?? DEFAULT_DEFERRED_ORPHAN_CLEANUP_BUFFER_LIMIT,
  );
  const environmentsSvc = environmentService(db);

  const deferredOrphanCleanups: DeferredOrphanCleanupRecord[] = [];
  // Keep the token through queue splices, failed flushes and buffer overflow.
  // Release only when the database durably owns cleanup of this exact orphan.
  const orphanIdleWork = new Map<string, () => void>();
  let unregisterDeferredCleanup: (() => void) | undefined;
  const orphanIdleKey = (record: DeferredOrphanCleanupRecord) => JSON.stringify([
    record.companyId, record.provider, record.providerLeaseId ?? record,
  ]);
  const trackOrphanIdleWork = (record: DeferredOrphanCleanupRecord) => {
    const key = orphanIdleKey(record);
    if (!orphanIdleWork.has(key)) orphanIdleWork.set(key, beginIdleTrackedWork());
    unregisterDeferredCleanup ??= registerDeferredEnvironmentCleanup(db, flushDeferredOrphanCleanups);
  };
  const DEFERRED_ORPHAN_CLEANUP_FAILURE_REASON = "acquire_rejected_teardown_failed";

  const orphanCleanupSpool =
    options.orphanCleanupSpool ?? createSandboxOrphanCleanupSpool(options.orphanCleanupSpoolDir);

  // Add one orphan record to the in-process buffer. Report `false` only when the
  // buffer is full, so the caller keeps the error log as the last durable handle.
  const enqueueDeferredOrphanCleanup = (record: DeferredOrphanCleanupRecord): boolean => {
    trackOrphanIdleWork(record);
    // Dedup by the provider lease id, so a repeated failure for the same orphan
    // never buffers it twice. Each acquire mints a unique provider lease id, so
    // two distinct orphans never collide. Skip the dedup for a null lease id,
    // because a null value carries no identity.
    const alreadyBuffered =
      record.providerLeaseId !== null &&
      deferredOrphanCleanups.some((entry) => entry.providerLeaseId === record.providerLeaseId);
    if (alreadyBuffered) return true;
    if (deferredOrphanCleanups.length >= deferredOrphanCleanupBufferLimit) return false;
    deferredOrphanCleanups.push(record);
    return true;
  };

  const flushDeferredOrphanCleanupsOnce = async (): Promise<{ recovered: number; pending: number }> => {
    // Other task paths append after startup. Read on each concrete cleanup pass;
    // the worker disarms entirely when no pending obligation remains.
    const loaded = orphanCleanupSpool.loadWithStatus
      ? await orphanCleanupSpool.loadWithStatus()
      : { records: await orphanCleanupSpool.load(), readFailed: false };
    for (const record of loaded.records) enqueueDeferredOrphanCleanup(record);
    if (deferredOrphanCleanups.length === 0) {
      if (loaded.readFailed) throw new Error("Orphan cleanup spool has unread records");
      return { recovered: 0, pending: orphanIdleWork.size };
    }
    // New acquisitions can enqueue while this batch is being persisted.
    const batch = deferredOrphanCleanups.splice(0, deferredOrphanCleanups.length);
    let recovered = 0;
    for (const record of batch) {
      try {
        await environmentsSvc.insertPendingCleanupLease({
          companyId: record.companyId,
          environmentId: record.environmentId,
          executionWorkspaceId: record.executionWorkspaceId,
          issueId: record.issueId,
          heartbeatRunId: record.heartbeatRunId,
          provider: record.provider,
          providerLeaseId: record.providerLeaseId,
          metadata: record.metadata,
          failureReason: DEFERRED_ORPHAN_CLEANUP_FAILURE_REASON,
        });
        // The durable row exists now, so the sweep finds and releases the orphan.
        // Drop the spooled copy only after the row lands. A crash between the two
        // leaves the spooled copy for a later flush, which re-inserts a duplicate
        // the idempotent teardown handles. This order never loses the orphan.
        await orphanCleanupSpool.remove(record);
        const idleKey = orphanIdleKey(record);
        orphanIdleWork.get(idleKey)?.();
        orphanIdleWork.delete(idleKey);
        recovered += 1;
      } catch {
        // The database is still down. Re-queue the record for a later flush,
        // unless the buffer filled again. The identifiers carry no secret; the
        // caught write exception never enters the log, because it can hold a
        // credential in its message, code, cause, or stack.
        const requeued = enqueueDeferredOrphanCleanup(record);
        logger.warn(
          {
            errorKind: SANDBOX_ORPHAN_CLEANUP_WRITE_ERROR_KIND,
            provider: record.provider,
            providerLeaseId: record.providerLeaseId,
            companyId: record.companyId,
            environmentId: record.environmentId,
            requeued,
          },
          requeued
            ? "deferred sandbox orphan cleanup flush failed; kept the orphan buffered for a later flush"
            : "deferred sandbox orphan cleanup flush failed and the in-process buffer is full; live sandbox needs a manual teardown",
        );
      }
    }
    if (orphanIdleWork.size === 0) { unregisterDeferredCleanup?.(); unregisterDeferredCleanup = undefined; }
    if (loaded.readFailed) throw new Error("Orphan cleanup spool has unread records");
    return { recovered, pending: orphanIdleWork.size };
  };
  let orphanFlush: Promise<{ recovered: number; pending: number }> | null = null;
  const flushDeferredOrphanCleanups = (): Promise<{ recovered: number; pending: number }> => {
    orphanFlush ??= flushDeferredOrphanCleanupsOnce().finally(() => { orphanFlush = null; });
    return orphanFlush;
  };

  // Resolve an uncertain creation to a verified provider ID, journal it, then
  // authorize deletion. This makes a later missing-ID response conclusive even
  // when the destructive RPC reply or the final lease update was lost.
  const destroyWithCreationObservation = async (input: {
    leaseId: string | null;
    metadata: Record<string, unknown>;
    teardown: (metadata: Record<string, unknown>) => Promise<unknown>;
  }): Promise<unknown> => {
    try {
      return await input.teardown(input.metadata);
    } catch (error) {
      const previous = readEnvironmentCreationCleanupError({ data: {
        schema: "paperclip/environment-creation-cleanup/v1", cleanup: input.metadata.failedCreateCleanup,
      } });
      const observed = readEnvironmentCreationCleanupError(error);
      const scopeKeys = ["providerLeaseId", "companyId", "environmentId", "runId", "attemptId", "accountFingerprint"] as const;
      if (!input.leaseId || !previous || previous.observedProviderLeaseId || !observed?.observedProviderLeaseId ||
          scopeKeys.some((key) => previous[key] !== observed[key]) ||
          Object.keys(previous.labels).length !== Object.keys(observed.labels).length ||
          Object.entries(previous.labels).some(([key, value]) => observed.labels[key] !== value)) throw error;
      const lease = await environmentsSvc.getLeaseById(input.leaseId);
      if (!lease || lease.companyId !== previous.companyId || lease.providerLeaseId !== previous.providerLeaseId ||
          (lease.environmentId !== null && lease.environmentId !== previous.environmentId)) throw error;
      const metadata = { ...lease.metadata, failedCreateCleanup: observed };
      // A failed write must stop here; no destructive call is permitted until
      // the provider identity can survive a host or worker restart.
      if (!await environmentsSvc.updateLeaseMetadata(lease.id, metadata)) throw error;
      return await input.teardown(metadata);
    }
  };


  const runExecParentByLeaseId = new Map<string, StartupSpanContext>();

  // Run a lease-release RPC under the lease's recorded exec parent context, and
  // then drop the entry — the lease is gone. Under the parent the host mints a
  // `traceparent`, so a provider `session.teardown` span reaches the span
  // backend in the run trace. With no recorded context (no command ran, or a
  // local target with no trace context) the call runs unwrapped, exactly as
  // before, so the change never fails a release.
  function runLeaseReleaseWithRunParent<T>(leaseId: string, call: () => Promise<T>): Promise<T> {
    const runParent = runExecParentByLeaseId.get(leaseId);
    runExecParentByLeaseId.delete(leaseId);
    return runParent !== undefined ? runWithRuntimeParent(runParent, call) : call();
  }

  const supersededSandboxPluginIds = new Map<string, string>();

  async function resolveEffectiveSandboxLeasePluginId(
    pluginId: string | null,
    providerKey: string | null,
  ): Promise<string | null> {
    if (!pluginId) return null;
    if (!providerKey || pluginWorkerManager?.getWorker(pluginId)) return pluginId;
    const cachedReplacement = supersededSandboxPluginIds.get(pluginId);
    if (cachedReplacement && pluginWorkerManager?.getWorker(cachedReplacement)) {
      return cachedReplacement;
    }
    const resolved = await resolvePluginSandboxProviderDriverById({
      db,
      pluginId,
      driverKey: providerKey,
    });
    const resolvedId = resolved?.plugin?.id ?? pluginId;
    if (resolvedId !== pluginId) {
      supersededSandboxPluginIds.set(pluginId, resolvedId);
    }
    return resolvedId;
  }

  async function resolveSandboxProviderPlugin(input: {
    provider: string;
    pluginId?: string;
    operation: "acquire" | "inspect" | "teardown";
  }) {
    const running = input.pluginId ? null : await resolvePluginSandboxProviderDriverByKey({
      db,
      driverKey: input.provider,
      workerManager: pluginWorkerManager,
      requireRunning: true,
    });
    if (running) {
      return { state: "running" as const, resolved: running };
    }

    const installed = input.pluginId
      ? await resolvePluginSandboxProviderDriverById({ db, pluginId: input.pluginId, driverKey: input.provider })
      : await resolvePluginSandboxProviderDriverByKey({
          db,
          driverKey: input.provider,
          workerManager: pluginWorkerManager,
          requireRunning: false,
        });
    if (!installed) {
      return { state: "missing" as const, resolved: null };
    }

    if (installed.plugin.status !== "ready") {
      const recovery = pluginWorkerManager?.requestActivationTimeoutRecovery?.(installed.plugin);
      if (recovery !== "in_flight") {
        return input.operation === "acquire" && recovery === "cooldown"
          ? { state: "worker_unavailable" as const, resolved: installed }
          : { state: "not_ready" as const, resolved: installed };
      }
      if (input.operation !== "acquire" || input.pluginId) {
        return { state: "worker_unavailable" as const, resolved: installed };
      }
    }

    if (input.pluginId) {
      return pluginWorkerManager?.isRunning(installed.plugin.id)
        ? { state: "running" as const, resolved: installed }
        : { state: "worker_unavailable" as const, resolved: installed };
    }

    if (!pluginWorkerManager) {
      return { state: "worker_unavailable" as const, resolved: installed };
    }

    const deadline = Date.now() + Math.max(0, pluginWorkerReadyTimeoutMs);
    while (Date.now() < deadline) {
      const retried = await resolvePluginSandboxProviderDriverByKey({
        db,
        driverKey: input.provider,
        workerManager: pluginWorkerManager,
        requireRunning: true,
      });
      if (retried) {
        return { state: "running" as const, resolved: retried };
      }
      await delay(Math.max(1, pluginWorkerReadyPollMs));
    }

    return { state: "worker_unavailable" as const, resolved: installed };
  }

  async function resolvePluginSandboxRuntimeConfig(input: {
    environment: Pick<Environment, "id" | "driver" | "config">;
    lease: EnvironmentLease;
    provider: string;
  }): Promise<Record<string, unknown>> {
    const runtimeConfigCache = options.readOnlyInspection ? null : getPluginSandboxRuntimeConfigCache(db);
    const cacheKey = runtimeConfigCache
      ? buildPluginSandboxRuntimeConfigCacheKey({
          companyId: input.lease.companyId,
          environment: input.environment,
          lease: input.lease,
          provider: input.provider,
        })
      : "";
    if (runtimeConfigCache) {
      const cached = runtimeConfigCache.entries.get(cacheKey);
      if (cached) {
        if (
          cached.expiresAtMs > Date.now() &&
          cached.peerEpoch === globalPluginSandboxRuntimeConfigPeerEpoch
        ) {
          runtimeConfigCache.entries.delete(cacheKey);
          runtimeConfigCache.entries.set(cacheKey, cached);
          return { ...cached.config };
        }
        runtimeConfigCache.entries.delete(cacheKey);
      }
    }
    const cacheVersion = runtimeConfigCache ? runtimeConfigCache.version : 0;
    const peerEpoch = runtimeConfigCache ? globalPluginSandboxRuntimeConfigPeerEpoch : 0;

    const storeCached = (resolved: Record<string, unknown>): Record<string, unknown> => {
      if (
        runtimeConfigCache &&
        runtimeConfigCache.version === cacheVersion &&
        globalPluginSandboxRuntimeConfigPeerEpoch === peerEpoch
      ) {
        if (runtimeConfigCache.entries.has(cacheKey)) {
          runtimeConfigCache.entries.delete(cacheKey);
        } else if (runtimeConfigCache.entries.size >= MAX_PLUGIN_SANDBOX_RUNTIME_CONFIG_CACHE_ENTRIES) {
          const oldestKey = runtimeConfigCache.entries.keys().next().value;
          if (oldestKey !== undefined) runtimeConfigCache.entries.delete(oldestKey);
        }
        runtimeConfigCache.entries.set(cacheKey, {
          companyId: input.lease.companyId,
          config: { ...resolved },
          expiresAtMs: Date.now() + PLUGIN_SANDBOX_RUNTIME_CONFIG_CACHE_TTL_MS,
          peerEpoch,
        });
      }
      return resolved;
    };

    const metadataConfig = sandboxConfigFromLeaseMetadataLoose(input.lease);
    if (metadataConfig && metadataConfig.provider === input.provider) {
      const parsed = await resolveEnvironmentDriverConfigForRuntime(db, input.lease.companyId, {
        id: input.environment.id,
        driver: "sandbox",
        config: sandboxConfigForLeaseMetadata(metadataConfig),
      }, {
        heartbeatRunId: input.lease.heartbeatRunId,
        leaseId: input.lease.id,
        readOnlyInspection: options.readOnlyInspection,
      });
      if (parsed.driver === "sandbox") {
        return storeCached(dropInternalPluginSandboxConfigKeys(parsed.config as unknown as Record<string, unknown>));
      }
    }

    if (input.environment.driver === "sandbox") {
      try {
        const parsed = await resolveEnvironmentDriverConfigForRuntime(
          db,
          input.lease.companyId,
          input.environment,
          {
            heartbeatRunId: input.lease.heartbeatRunId,
            leaseId: input.lease.id,
            readOnlyInspection: options.readOnlyInspection,
          },
        );
        if (parsed.driver === "sandbox" && parsed.config.provider === input.provider) {
          return storeCached(dropInternalPluginSandboxConfigKeys(parsed.config as unknown as Record<string, unknown>));
        }
      } catch (error) {
        if (options.readOnlyInspection) throw error;
        // Lease metadata below is intentionally kept sufficient for cleanup
        // after the environment config changes or becomes invalid.
      }
    }

    if (options.readOnlyInspection) throw new Error("Inspection requires a validated sandbox configuration.");
    return {
      provider: input.provider,
      ...dropInternalPluginSandboxConfigKeys(input.lease.metadata),
    };
  }

  async function cleanupObsoleteReusableSandboxLeases(input: {
    environment: Environment;
    leases: EnvironmentLease[];
    reusableLeases: EnvironmentLease[];
  }) {
    const reusableIds = new Set(input.reusableLeases.map((lease) => lease.id));
    for (const lease of input.leases) {
      if (reusableIds.has(lease.id)) continue;
      if (!reusableLeaseCanBeCleanedUp(lease)) continue;
      await destroyReusableSandboxLease({
        environment: input.environment,
        lease,
        failureReason: "lease_fingerprint_mismatch",
      });
    }
  }

  async function callPluginEnvironmentSync(
    method: "environmentSyncIn" | "environmentSyncOut",
    input: EnvironmentDriverSyncInput,
  ): Promise<PluginEnvironmentSyncResult> {
    if (input.minimumTimeoutMs !== undefined && (!Number.isSafeInteger(input.minimumTimeoutMs)
      || input.minimumTimeoutMs <= 0 || input.minimumTimeoutMs > MAX_SANDBOX_SYNC_TIMEOUT_MS)) {
      throw new RangeError("Invalid sandbox sync timeout");
    }
    if (!input.lease.metadata?.sandboxProviderPlugin || !pluginWorkerManager) {
      throw new Error("Sandbox driver does not support native file sync for this lease.");
    }
    const rawPluginId = readString(input.lease.metadata?.pluginId);
    const providerKey = readString(input.lease.metadata?.provider);
    const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
    if (!pluginId || !providerKey) {
      throw new Error("Sandbox lease is missing plugin/provider metadata for native file sync.");
    }
    const config = await resolvePluginSandboxRuntimeConfig({
      environment: input.environment,
      lease: input.lease,
      provider: providerKey,
    });
    const sanitizedConfig = stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig);
    const rpcTimeoutMs = input.minimumTimeoutMs === undefined
      ? resolvePluginSandboxRpcTimeoutMs(sanitizedConfig)
      : Math.max(resolvePluginSandboxRpcTimeoutMs(sanitizedConfig) ?? 0,
        resolvePluginSandboxRpcTimeoutMs({ ...sanitizedConfig, timeoutMs: input.minimumTimeoutMs }) ?? 0);
    return await pluginWorkerManager.call(pluginId, method, {
      driverKey: providerKey,
      companyId: input.lease.companyId,
      environmentId: input.environment.id,
      issueId: input.lease.issueId,
      config: sanitizedConfig,
      lease: {
        providerLeaseId: input.lease.providerLeaseId,
        metadata: input.lease.metadata ?? undefined,
        expiresAt: input.lease.expiresAt?.toISOString() ?? null,
      },
      operations: input.operations,
      ...(input.minimumTimeoutMs === undefined ? {} : { minimumTimeoutMs: input.minimumTimeoutMs }),
    }, rpcTimeoutMs).catch((error: unknown) => {
      throw method === "environmentSyncOut" ? preserveEnvironmentSyncOutErrorDiagnostic(error) : error;
    });
  }

  function requalifyStaleSandboxSnapshot(environment: Environment, companyId: string) {
    const environmentId = environment.id;
    const key = `${environmentId}:${companyId}:${stableStringify(environment.config)}`;
    const pending = sandboxSnapshotRequalifications.get(key);
    if (pending) return pending;
    const run = (async () => {
      const environments = environmentService(db);
      const current = await environments.getById(environmentId);
      if (!current || current.driver !== "sandbox") return { environment: null, reason: null };
      const { probeEnvironment } = await import("./environment-probe.js");
      const result = await probeEnvironment(db, current, {
        companyId, pluginWorkerManager, applyCustomImageTemplate: true,
        acquireSandboxRuntimeLease: true, assertCompanyBinding: true,
      });
      // Only controlled diagnostics reach the run error; provider exception
      // text can carry credentials and stays in the probe result.
      const reason = result.ok
        ? (typeof result.details?.platformQualificationDiagnostic === "string" ? result.details.platformQualificationDiagnostic : null)
        : "The check sandbox could not start. Paperclip tries again in a few minutes.";
      return { environment: await environments.getById(environmentId), reason,
        recorded: result.ok && result.details?.platformQualificationRecorded === true };
    })().then(
      ({ recorded, ...outcome }) => {
        if (recorded) sandboxSnapshotRequalifications.delete(key);
        else setTimeout(() => sandboxSnapshotRequalifications.delete(key), FAILED_SANDBOX_REQUALIFICATION_REUSE_MS).unref?.();
        return outcome;
      },
      (error: unknown) => { sandboxSnapshotRequalifications.delete(key); throw error; },
    );
    sandboxSnapshotRequalifications.set(key, run);
    return run;
  }

  return {
    driver: "sandbox",

    async acquireRunLease(input) {
      const configuredEnvironment = input.configuredEnvironment ?? input.environment;
      // A warm run may change retention, but must not replace the boot binding
      // or account used for qualification and custom-template resolution.
      if (configuredEnvironment.id !== input.environment.id
        || configuredEnvironment.driver !== input.environment.driver
        || stableStringify({ ...configuredEnvironment.config, reuseLease: undefined, archiveOnRelease: undefined })
          !== stableStringify({ ...input.environment.config, reuseLease: undefined, archiveOnRelease: undefined })) {
        throw new Error("Run environment does not match its saved configuration.");
      }
      const storedParsed = parseEnvironmentDriverConfig(input.environment);
      const selectedTemplate: { value: SandboxTemplateIdentity } = { value: null };
      const preResolvedProviderName =
        storedParsed.driver === "sandbox" && !isBuiltinSandboxProvider(storedParsed.config.provider)
          ? storedParsed.config.provider
          : null;
      const filterUnprotectedReusableCandidates = async (candidates: EnvironmentLease[]): Promise<EnvironmentLease[]> => {
        if (candidates.length === 0) return [];
        const checked = await Promise.all(
          candidates.map(async (lease) => {
            const [exportPending, shutdownProtected] = await Promise.all([
              nativeWorkspaceExportPendingForResource(db, lease, input.heartbeatRunId),
              legacyShutdownWorkspaceResourceProtected(db, lease),
            ]);
            return exportPending || shutdownProtected ? null : lease;
          }),
        );
        return checked.filter((lease): lease is EnvironmentLease => lease !== null);
      };
      const prefetchReusableLeaseInputs =
        storedParsed.driver === "sandbox" &&
        storedParsed.config.reuseLease &&
        input.heartbeatRunId !== null &&
        (input.executionWorkspaceId !== null || input.issueId !== null) &&
        input.agentId !== null;
      const {
        parsed,
        preResolvedPlugin,
        preResolvedSecretMetadataResult,
        preResolvedWorkspaceMigrationResult,
        preResolvedSettlingResult,
        preResolvedCandidatesResult,
      } = await measureRunPhase("environment.acquire.config", async () => {
        const [
          parsedResult,
          preResolvedPluginResult,
          secretMetadataResult,
          workspaceMigrationResult,
          settlingResult,
          candidatesResult,
        ] = await Promise.allSettled([
          resolveEnvironmentDriverConfigForRuntime(db, input.companyId, configuredEnvironment, {
            issueId: input.issueId,
            heartbeatRunId: input.heartbeatRunId,
            applyCustomImageTemplate: input.applyCustomImageTemplate ?? false,
            onResolvedCustomImageTemplate: identity => { selectedTemplate.value = identity; },
          }),
          preResolvedProviderName
            ? resolveSandboxProviderPlugin({ operation: "acquire", provider: preResolvedProviderName })
            : Promise.resolve(null),
          prefetchReusableLeaseInputs
            ? buildEnvironmentSecretMetadataForLeaseFingerprint({
                db,
                companyId: input.companyId,
                environment: input.environment,
              })
            : Promise.resolve(undefined),
          prefetchReusableLeaseInputs
            ? (input.executionWorkspaceId
                ? readNativeWorkspaceMigration(db, { companyId: input.companyId, id: input.executionWorkspaceId })
                : Promise.resolve(null))
            : Promise.resolve(undefined),
          prefetchReusableLeaseInputs
            ? waitForSettlingReusableLease(db, {
                companyId: input.companyId,
                environmentId: input.environment.id,
                executionWorkspaceId: input.executionWorkspaceId,
                issueId: input.issueId,
                agentId: input.agentId!,
                heartbeatRunId: input.heartbeatRunId!,
              })
            : Promise.resolve(null),
          prefetchReusableLeaseInputs
            ? listReusableSandboxLeaseCandidates(db, {
                companyId: input.companyId,
                environmentId: input.environment.id,
                executionWorkspaceId: input.executionWorkspaceId,
                issueId: input.issueId,
                agentId: input.agentId!,
                heartbeatRunId: input.heartbeatRunId!,
                environmentsSvc,
              })
            : Promise.resolve(null),
        ]);
        if (parsedResult.status === "rejected") throw parsedResult.reason;
        const resolvedParsed = parsedResult.value;
        if (
          resolvedParsed.driver === "sandbox" &&
          storedParsed.driver === "sandbox" &&
          preResolvedProviderName === resolvedParsed.config.provider &&
          preResolvedPluginResult.status === "rejected"
        ) {
          throw preResolvedPluginResult.reason;
        }
        return {
          parsed: resolvedParsed,
          preResolvedPlugin: preResolvedPluginResult.status === "fulfilled" ? preResolvedPluginResult.value : null,
          preResolvedSecretMetadataResult: secretMetadataResult,
          preResolvedWorkspaceMigrationResult: workspaceMigrationResult,
          preResolvedSettlingResult: settlingResult,
          preResolvedCandidatesResult: candidatesResult,
        };
      });
      if (parsed.driver !== "sandbox" || storedParsed.driver !== "sandbox") {
        throw new Error(`Expected sandbox environment config for driver "${input.environment.driver}".`);
      }
      const resolveReusableCandidatesAndFingerprint = async (params: {
        provider: string;
        providerConfig: Record<string, unknown>;
        providerPlugin?: {
          id: string;
          pluginKey: string;
          packageName: string;
          version: string;
        } | null;
      }): Promise<{
        leaseFingerprint: EffectiveRunConfigFingerprint;
        reusableCandidateLeases: EnvironmentLease[];
      }> => {
        if (prefetchReusableLeaseInputs) {
          if (preResolvedSecretMetadataResult.status === "rejected") throw preResolvedSecretMetadataResult.reason;
          if (preResolvedWorkspaceMigrationResult.status === "rejected") throw preResolvedWorkspaceMigrationResult.reason;
          if (preResolvedSettlingResult.status === "rejected") throw preResolvedSettlingResult.reason;
          if (preResolvedCandidatesResult.status === "rejected") throw preResolvedCandidatesResult.reason;
        }
        const preResolvedSecretMetadata =
          prefetchReusableLeaseInputs && preResolvedSecretMetadataResult.status === "fulfilled"
            ? preResolvedSecretMetadataResult.value
            : undefined;
        const preResolvedWorkspaceMigration =
          prefetchReusableLeaseInputs && preResolvedWorkspaceMigrationResult.status === "fulfilled"
            ? preResolvedWorkspaceMigrationResult.value
            : undefined;
        const preResolvedSettling =
          prefetchReusableLeaseInputs && preResolvedSettlingResult.status === "fulfilled"
            ? preResolvedSettlingResult.value
            : null;
        const preResolvedCandidates =
          prefetchReusableLeaseInputs && preResolvedCandidatesResult.status === "fulfilled"
            ? preResolvedCandidatesResult.value
            : null;
        const [fingerprintResult, candidatesResult] = await Promise.allSettled([
          buildReusableSandboxLeaseFingerprint({
            db,
            companyId: input.companyId,
            environment: input.environment,
            executionWorkspaceId: input.executionWorkspaceId,
            issueId: input.issueId,
            agentId: input.agentId,
            adapterType: input.adapterType,
            provider: params.provider,
            providerConfig: params.providerConfig,
            providerPlugin: params.providerPlugin,
            preResolvedSecretMetadata,
            preResolvedWorkspaceMigration,
          }),
          preResolvedSettling !== null &&
          !preResolvedSettling.waited &&
          preResolvedCandidates !== null &&
          preResolvedCandidates.length > 0
            ? filterUnprotectedReusableCandidates(preResolvedCandidates)
            : (preResolvedSettling !== null
                ? Promise.resolve(preResolvedSettling)
                : waitForSettlingReusableLease(db, {
                    companyId: input.companyId,
                    environmentId: input.environment.id,
                    executionWorkspaceId: input.executionWorkspaceId,
                    issueId: input.issueId,
                    agentId: input.agentId!,
                    heartbeatRunId: input.heartbeatRunId!,
                  })
              ).then(() =>
                listReusableSandboxLeaseCandidates(db, {
                  companyId: input.companyId,
                  environmentId: input.environment.id,
                  executionWorkspaceId: input.executionWorkspaceId,
                  issueId: input.issueId,
                  agentId: input.agentId!,
                  heartbeatRunId: input.heartbeatRunId!,
                  environmentsSvc,
                }).then(filterUnprotectedReusableCandidates),
              ),
        ]);
        if (fingerprintResult.status === "rejected") throw fingerprintResult.reason;
        if (candidatesResult.status === "rejected") throw candidatesResult.reason;
        return {
          leaseFingerprint: fingerprintResult.value,
          reusableCandidateLeases: candidatesResult.value,
        };
      };
      let pinnedSnapshotId: string | null = null;
      if (input.adapterType === "paperclip_runner" && !usesManagedCloudSandboxImage(configuredEnvironment, selectedTemplate.value)) {
        pinnedSnapshotId = qualifiedSandboxSnapshotId(configuredEnvironment, input.companyId, parsed.config, selectedTemplate.value);
        if (!pinnedSnapshotId && hasSandboxSnapshotQualification(configuredEnvironment, input.companyId)) {
          // A saved proof goes stale whenever its snapshot, config or captured
          // image changes, or a probe is interrupted. Re-run the same check the
          // agent's Run test performs instead of waiting for a person to click it.
          // Another run may have just re-qualified it; read the saved proof first.
          const saved = await environmentService(db).getById(configuredEnvironment.id);
          pinnedSnapshotId = saved ? qualifiedSandboxSnapshotId(saved, input.companyId, parsed.config, selectedTemplate.value) : null;
          if (!pinnedSnapshotId) {
            const requalified = await requalifyStaleSandboxSnapshot(saved ?? configuredEnvironment, input.companyId);
            if (requalified.environment) {
              pinnedSnapshotId = qualifiedSandboxSnapshotId(requalified.environment, input.companyId, parsed.config, selectedTemplate.value);
            }
            if (!pinnedSnapshotId) {
              throw Object.assign(new Error(`sandbox_snapshot_qualification_required: Paperclip could not re-check this sandbox image before starting Paperclip Runner.${requalified.reason ? ` ${requalified.reason}` : ""}`),
                { code: "sandbox_snapshot_qualification_required" });
            }
          }
        }
      }
      if (input.configuredEnvironment) parsed.config = { ...parsed.config, reuseLease: storedParsed.config.reuseLease, archiveOnRelease: storedParsed.config.archiveOnRelease };
      if (pinnedSnapshotId) parsed.config = { ...parsed.config, snapshot: pinnedSnapshotId };

      // Check if this provider should be handled by a plugin.
      if (!isBuiltinSandboxProvider(parsed.config.provider)) {
        const pluginProvider =
          preResolvedProviderName === parsed.config.provider && preResolvedPlugin !== null
            ? preResolvedPlugin
            : await measureRunPhase("environment.acquire.config", () =>
                resolveSandboxProviderPlugin({ operation: "acquire", provider: parsed.config.provider }),
              );
        if (pluginProvider.state === "missing") {
          throw new Error(
            `Sandbox provider "${parsed.config.provider}" is not registered as a built-in provider and no matching plugin is available.`,
          );
        }
        if (pluginProvider.state === "not_ready") {
          throw new Error(
            `Sandbox provider "${parsed.config.provider}" is installed via plugin "${pluginProvider.resolved.plugin.pluginKey}", but that plugin is currently ${pluginProvider.resolved.plugin.status}.`,
          );
        }
        // A missing manager is a wiring failure, even when the plugin worker
        // is healthy elsewhere in this process. Check it before worker state.
        if (!pluginWorkerManager) {
          throw new Error(
            `Sandbox provider "${parsed.config.provider}" is installed, but sandbox plugin workers are unavailable in this server process.`,
          );
        }
        if (pluginProvider.state === "worker_unavailable") {
          // No request reached the worker, so setup may retry this refusal
          // within its bootstrap budget once the worker runs again.
          throw new PluginWorkerUnavailableError({ pluginId: pluginProvider.resolved.plugin.id, workerStatus: null,
            message: `Sandbox provider "${parsed.config.provider}" is installed via plugin "${pluginProvider.resolved.plugin.pluginKey}", but its worker is not running.` });
        }

        const workerConfig = {
          ...stripSandboxProviderEnvelope(parsed.config),
          // Provider-only view of the run's warm idle window (see the input doc).
          ...(input.warmRunnerIdleTimeoutMs !== undefined ? { warmRunnerIdleTimeoutMs: input.warmRunnerIdleTimeoutMs } : {}),
          // Provider-only view of the run's remote runner reconnect grace.
          ...(input.runnerReconnectGraceMs !== undefined ? { runnerReconnectGraceMs: input.runnerReconnectGraceMs } : {}),
        };
        const storedConfig = pinnedSnapshotId ? { ...storedParsed.config, snapshot: pinnedSnapshotId } : storedParsed.config;
        if (pinnedSnapshotId) delete storedConfig.image;
        const providerConfigForLease = sandboxConfigForLeaseMetadata(storedConfig);
        // Require the reusable-lease capability AND a worker that verifies the
        // reuse methods. The provider must first opt in through the declaration:
        // the nested `sandboxCapabilities.reusableLeases` wins over the legacy
        // `supportsReusableLeases` flag. The worker must also verify
        // `environmentResumeLease`, `environmentReleaseLease`, and
        // `environmentDestroyLease` (the reuse prerequisite verbs) before the
        // runtime resumes, releases, or tears down a reusable lease. A provider
        // that declares `reusableLeases` true but whose worker does not verify
        // all three methods fails closed and uses an ephemeral lease, so the
        // runtime never dispatches a resume, a release, or a destroy the worker
        // cannot serve, and it never strands a stale lease it cannot destroy.
        const declaredReusableLeases =
          resolveDeclaredSandboxCapabilities(pluginProvider.resolved.driver).reusableLeases === true;
        const pluginVerifiedMethods = new Set(
          pluginWorkerManager.getWorker(pluginProvider.resolved.plugin.id)?.supportedMethods ?? [],
        );
        const supportsReusableLeases =
          declaredReusableLeases && capabilityIsVerified("reusableLeases", pluginVerifiedMethods);
        const canReuseSandboxLease =
          supportsReusableLeases &&
          parsed.config.reuseLease &&
          input.heartbeatRunId !== null &&
          (input.executionWorkspaceId !== null || input.issueId !== null) &&
          input.agentId !== null;
        // Ad-hoc tests (heartbeatRunId === null) must never resume an existing
        // provider lease. If they did, releasing the test lease at the end of
        // the probe would tear down the live heartbeat run that owns it.
        // We also filter out leases whose policy is not reuse_by_environment
        // and whose status is not reusable so non-reusable, cleanup-pending,
        // or terminal rows cannot be matched.
        const { leaseFingerprint, reusableCandidateLeases } = canReuseSandboxLease
          ? await measureRunPhase("environment.acquire.config", () =>
              resolveReusableCandidatesAndFingerprint({
                provider: parsed.config.provider,
                providerConfig: providerConfigForLease,
                providerPlugin: {
                  id: pluginProvider.resolved.plugin.id,
                  pluginKey: pluginProvider.resolved.plugin.pluginKey,
                  packageName: pluginProvider.resolved.plugin.packageName,
                  version: pluginProvider.resolved.plugin.version,
                },
              }),
            )
          : { leaseFingerprint: null, reusableCandidateLeases: [] as EnvironmentLease[] };
        const reusableExistingLeases = reusableCandidateLeases.filter((lease) =>
          reusableSandboxLeaseScopeMatches({
            lease,
            companyId: input.companyId,
            environmentId: input.environment.id,
            executionWorkspaceId: input.executionWorkspaceId,
            issueId: input.issueId,
            agentId: input.agentId,
            adapterType: input.adapterType,
            provider: parsed.config.provider,
            config: providerConfigForLease,
            leaseFingerprint,
            allowLegacyRuntimeFingerprint:
              lease.status === "active" &&
              input.heartbeatRunId !== null &&
              lease.heartbeatRunId === input.heartbeatRunId,
          }),
        );
        if (reusableCandidateLeases.length > reusableExistingLeases.length) {
          await cleanupObsoleteReusableSandboxLeases({
            environment: input.environment,
            leases: reusableCandidateLeases,
            reusableLeases: reusableExistingLeases,
          });
        }
        const reusableProviderLeaseId =
          supportsReusableLeases &&
          parsed.config.reuseLease &&
          input.heartbeatRunId !== null &&
          (input.executionWorkspaceId !== null || input.issueId !== null) &&
          input.agentId !== null
          ? findReusableSandboxLeaseId({ config: storedConfig, leases: reusableExistingLeases })
          : null;
        const reusableLease = reusableProviderLeaseId
          ? reusableExistingLeases.find((lease) => lease.providerLeaseId === reusableProviderLeaseId)
          : null;

        let providerLease: PluginEnvironmentLease | null = null;
        let replacingUnretiredOwner = false;
        let replacementPlan: ReusableSandboxReplacementPlan | null = null;
        let replacementReason:
          | "not_found"
          | "expired"
          | "identity_mismatch"
          | "resume_failed"
          | undefined;
        if (reusableLease?.providerLeaseId) {
          // The `supportsReusableLeases` check above reads a snapshot of the
          // worker methods. The runtime then does asynchronous database work
          // (list, fingerprint, obsolete-lease cleanup) before this dispatch. A
          // worker restart in that window can drop `environmentResumeLease`
          // while the snapshot still marks the method verified. Re-check the
          // live worker here and fail closed when the method is absent. The
          // runtime preserves the recorded lease and never dispatches a resume
          // the live worker cannot serve.
          const workerVerifiesResume = pluginWorkerVerifiesLifecycleMethod(
            pluginProvider.resolved.plugin.id,
            "environmentResumeLease",
          );
          if (!workerVerifiesResume) {
            throw new ReusableSandboxResumeError({
              provider: parsed.config.provider,
              providerLeaseId: reusableLease.providerLeaseId,
            });
          }
          // A run that could not retire its predecessor's Runner on this
          // sandbox asked for a fresh one. Replace it under the same safety
          // rule as a failed resume; otherwise resume it as before.
          replacingUnretiredOwner = readReplaceBeforeReuseMarker(reusableLease.metadata) !== null
            && await reusableSandboxReplacementPlan({
              db, lease: reusableLease, companyId: input.companyId, heartbeatRunId: input.heartbeatRunId,
              executionWorkspaceId: input.executionWorkspaceId, adapterType: input.adapterType,
              cause: new Error(NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE),
            }) === "retire";
          let idleStartWaitSpent = false;
          if (replacingUnretiredOwner) {
            replacementReason = "resume_failed";
            replacementPlan = "retire";
          } else try {
            // One run spends a bounded budget resuming, retries included; the
            // provider's own start deadline (five minutes on Daytona) is not it.
            const providerStartTimeoutMs = resolvePluginSandboxRpcTimeoutMs(
              workerConfig,
              pluginProvider.resolved.driver.defaultAcquireTimeoutMs,
            ) ?? 60_000;
            const configuredResumeTimeoutMs = Math.min(providerStartTimeoutMs, REUSABLE_SANDBOX_RESUME_BUDGET_MS);
            const resumeStartedAt = Date.now();
            let resumeDeadline = resumeStartedAt + configuredResumeTimeoutMs;
            const idleResumeDeadline = resumeStartedAt + Math.max(
              configuredResumeTimeoutMs,
              Math.min(providerStartTimeoutMs, REUSABLE_SANDBOX_IDLE_RESUME_BUDGET_MS),
            );
            let retryDelayMs = RESUME_RETRY_FIRST_DELAY_MS;
            let idleStartWaitExtended = false;
            let everyResumeTimedOut = true;
            const reusableLeaseProviderId = reusableLease.providerLeaseId;
            let resumed: PluginEnvironmentLease;
            resumed = await measureRunPhase("environment.acquire.resume_rpc", async () => {
              while (true) {
                try {
                  return await pluginWorkerManager.call(
                    pluginProvider.resolved.plugin.id,
                    "environmentResumeLease",
                    {
                      driverKey: parsed.config.provider,
                      companyId: input.companyId,
                      environmentId: input.environment.id,
                      issueId: input.issueId,
                      config: workerConfig,
                      providerLeaseId: reusableLeaseProviderId,
                      leaseMetadata: reusableLease.metadata ?? undefined,
                    },
                    Math.min(
                      configuredResumeTimeoutMs,
                      Math.max(1, resumeDeadline - Date.now()),
                    ),
                  );
                } catch (error) {
                  if (!transientSandboxResumeFailure(error)) throw error;
                  if (!resumeFailureTimedOut(error)) everyResumeTimedOut = false;
                  const retryAt = Date.now() + retryDelayMs * 1.25;
                  if (retryAt >= resumeDeadline) {
                    const waitForIdleStart = resumeDeadline < idleResumeDeadline && retryAt < idleResumeDeadline
                      && resumeFailureTimedOut(error)
                      && await reusableSandboxLeaseIsIdle({
                        db, lease: reusableLease, companyId: input.companyId, heartbeatRunId: input.heartbeatRunId,
                      });
                    if (!waitForIdleStart) {
                      idleStartWaitSpent = idleStartWaitExtended && everyResumeTimedOut;
                      throw error;
                    }
                    resumeDeadline = idleResumeDeadline;
                    idleStartWaitExtended = true;
                  }
                  await delay(jitteredResumeRetryDelayMs(retryDelayMs));
                  retryDelayMs = nextResumeRetryBaseDelayMs(retryDelayMs);
                }
              }
            });
            providerLease =
              typeof resumed.providerLeaseId === "string" && resumed.providerLeaseId.length > 0
                ? resumed
                : null;
            if (!providerLease) {
              const sentinel = isRecord(resumed.metadata?.workspaceSentinel)
                ? resumed.metadata.workspaceSentinel
                : null;
              replacementReason = sentinel && sentinel.result !== "matched"
                ? "identity_mismatch"
                : resumed.metadata?.expired === true
                  ? "not_found"
                  : "expired";
            }
          } catch (error) {
            // A refusal is not proof the sandbox is lost. Replace it only when
            // nothing lives solely on it; otherwise preserve it for the retry.
            replacementPlan = await reusableSandboxReplacementPlan({
              db, lease: reusableLease, companyId: input.companyId, heartbeatRunId: input.heartbeatRunId,
              executionWorkspaceId: input.executionWorkspaceId, adapterType: input.adapterType, cause: error,
              providerCannotStart: idleStartWaitSpent,
            });
            if (!replacementPlan) {
              throw new ReusableSandboxResumeError({
                provider: parsed.config.provider,
                providerLeaseId: reusableLease.providerLeaseId,
                cause: error,
              });
            }
            replacementReason = "resume_failed";
          }
          if (!providerLease && replacementReason !== "resume_failed") {
            if (
              input.adapterType === "paperclip_runner" &&
              !await verifyRecoverableNativeHarnessBackup({ db, companyId: reusableLease.companyId,
                stamp: reusableLease.metadata?.nativeHarnessBackup, providerLeaseId: reusableLease.providerLeaseId })
            ) {
              throw new RunnerHarnessBackupUnavailableError(
                reusableLease.providerLeaseId,
              );
            }
            // The verified, lease-bound backup authorizes destructive
            // replacement. Keep the existing sandbox intact when validation
            // fails so the only recoverable provider state is not lost.
            await destroyReusableSandboxLease({
              environment: input.environment,
              lease: reusableLease,
              failureReason: replacementReason ?? "resume_failed",
            });
          }
        }
        const acquiredLease = providerLease ?? await createOwnedSandbox(db, {
          companyId: input.companyId, environmentId: input.environment.id,
          heartbeatRunId: input.heartbeatRunId, issueId: input.issueId, executionWorkspaceId: input.executionWorkspaceId,
          provider: parsed.config.provider, pluginId: pluginProvider.resolved.plugin.id, driverKey: parsed.config.provider,
          resolvedConfig: { ...parsed.config },
          configSchema: pluginProvider.resolved.driver.configSchema as Record<string, unknown> | undefined,
          config: sandboxConfigForLeaseMetadata(storedConfig), requestKey: createHash("sha256").update(JSON.stringify(storedConfig)).digest("hex"),
          metadata: { ...sandboxConfigForLeaseMetadata(storedConfig), driver: input.environment.driver,
            pluginId: pluginProvider.resolved.plugin.id, pluginKey: pluginProvider.resolved.plugin.pluginKey, sandboxProviderPlugin: true },
          timeoutMs: resolvePluginSandboxRpcTimeoutMs(workerConfig, pluginProvider.resolved.driver.defaultAcquireTimeoutMs),
        }, async identity => {
          try {
            return await measureRunPhase("environment.acquire.create_rpc", () =>
              pluginWorkerManager.call(pluginProvider.resolved.plugin.id, "environmentAcquireLease",
                {
                  driverKey: parsed.config.provider,
                  companyId: input.companyId,
                  environmentId: input.environment.id,
                  issueId: input.issueId,
                  config: workerConfig,
                  // Plugin SDK requires a string; ad-hoc test leases use a fresh
                  // UUID so providers that validate or persist the runId still see
                  // a well-formed identifier.
                  runId: identity.runId,
                  creationOperationId: identity.id,
                  workspaceMode: input.executionWorkspaceMode ?? undefined,
                  agentId: input.agentId ?? undefined,
                  executionWorkspaceId: input.executionWorkspaceId ?? undefined,
                  // The agent's harness for THIS run, so the plugin picks the matching
                  // runtime image (per-run adapter, mixed-harness environments).
                  // NOTE: environment-runtime.ts has TWO drivers calling
                  // environmentAcquireLease; this plugin-sandbox one is the HEARTBEAT
                  // path. Omitting adapterType here silently falls back to the
                  // environment's default adapter image (a pi agent then runs in the
                  // opencode image and the harness binary is missing at exec time).
                  adapterType: input.adapterType ?? undefined,
                  ...(input.resolveSnapshotIdentity ? { resolveSnapshotIdentity: true } : {}),
                  // Forward a caller deadline so the provider configures a provider-side
                  // expiry at or before it and returns the real provider expiry.
                  ...(requestedExpiresAtParam(input.requestedExpiresAt) !== undefined
                    ? { requestedExpiresAt: requestedExpiresAtParam(input.requestedExpiresAt) }
                    : {}),
                },
                resolvePluginSandboxRpcTimeoutMs(workerConfig, pluginProvider.resolved.driver.defaultAcquireTimeoutMs)),
            );
          } catch (error) {
            const cleanup = readEnvironmentCreationCleanupError(error);
            const ownsReceipt = cleanup === null || (cleanup.companyId === input.companyId &&
              cleanup.environmentId === input.environment.id && cleanup.runId === identity.runId);
            const diagnostic = error instanceof JsonRpcCallError && ownsReceipt
              ? readEnvironmentAcquisitionDiagnostic(error) : null;
            captureEnvironmentAcquisitionDiagnostic(error, {
              companyId: input.companyId, environmentId: input.environment.id, runId: identity.runId,
            }, diagnostic);
            throw error;
          }
        });

        // Ad-hoc test leases are never publishable for reuse: storing them
        // as `reuse_by_environment` would let a concurrent heartbeat resume
        // the test's provider lease and lose its sandbox when the test ends.
        const resolvedLeasePolicy = supportsReusableLeases && parsed.config.reuseLease && input.heartbeatRunId !== null
          ? "reuse_by_environment"
          : "ephemeral";
        const sanitizedProviderMetadata = stripSecretRefValuesFromPluginLeaseMetadata({
          metadata: acquiredLease.metadata,
          schema: pluginProvider.resolved.driver.configSchema as Record<string, unknown> | null | undefined,
        });
        const reusableScope = resolvedLeasePolicy === "reuse_by_environment"
          ? buildReusableSandboxLeaseScope({
              companyId: input.companyId,
              environmentId: input.environment.id,
              executionWorkspaceId: input.executionWorkspaceId,
              issueId: input.issueId,
              agentId: input.agentId,
              adapterType: input.adapterType,
              provider: parsed.config.provider,
              config: providerConfigForLease,
              leaseFingerprint,
              providerMetadata: sanitizedProviderMetadata,
            })
          : null;

        const pluginLeaseMetadata = {
          ...(input.agentId ? { agentId: input.agentId } : {}),
          driver: input.environment.driver,
          executionWorkspaceMode: input.executionWorkspaceMode,
          pluginId: pluginProvider.resolved.plugin.id,
          pluginKey: pluginProvider.resolved.plugin.pluginKey,
          sandboxProviderPlugin: true,
          ...sandboxConfigForLeaseMetadata(storedConfig),
          ...sanitizedProviderMetadata,
          sandboxLeaseAcquisition: providerLease
            ? {
                outcome: "resumed",
              }
            : reusableLease?.providerLeaseId
              ? {
                  outcome: "replacement",
                  reason: replacementReason ?? "resume_failed",
                  ...(replacingUnretiredOwner ? { cause: NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE } : {}),
                }
              : {
                  outcome: "created",
                },
          ...(reusableLease?.metadata?.nativeHarnessBackup
            ? { nativeHarnessBackup: reusableLease.metadata.nativeHarnessBackup }
            : {}),
          ...(providerLease && reusableLease?.metadata?.nativeWorkspaceSync
            ? {
                nativeWorkspaceSync: reusableLease.metadata.nativeWorkspaceSync,
              }
            : {}),
          ...(reusableScope ? { reusableSandboxLease: reusableScope } : {}),
          ...warmSandboxWindowMetadata(input.warmRunnerIdleTimeoutMs),
        };
        const recordedLease = await measureRunPhase("environment.acquire.db_record", () => environmentsSvc.acquireLease({
          creationOperationId: providerLease ? undefined : acquiredLease.metadata?.creationOperationId as string | undefined,
          companyId: input.companyId,
          environmentId: input.environment.id,
          executionWorkspaceId: input.executionWorkspaceId,
          issueId: input.issueId,
          heartbeatRunId: input.heartbeatRunId,
          assertCompanyBinding: input.assertCompanyBinding,
          leasePolicy: resolvedLeasePolicy,
          provider: parsed.config.provider,
          providerLeaseId: acquiredLease.providerLeaseId,
          expiresAt: providerAttestedLeaseExpiry(
            input.requestedExpiresAt,
            acquiredLease.expiresAt ? new Date(acquiredLease.expiresAt) : undefined,
          ),
          metadata: pluginLeaseMetadata,
          reusesReusableLeaseId:
            providerLease &&
            reusableLease?.heartbeatRunId === input.heartbeatRunId
              ? reusableLease.id
              : null,
          replacesReusableLeaseId:
            providerLease &&
            reusableLease?.heartbeatRunId !== input.heartbeatRunId
              ? reusableLease?.id
              : null,
          ...(providerLease && reusableLease && reusableLease.heartbeatRunId !== input.heartbeatRunId
            ? { replacesReusableLeasePreviousRunId: reusableLease.heartbeatRunId }
            : {}),
        }));
        // Retire the unresumable sandbox only once its replacement, which
        // carries the harness backup, is recorded. A failed creation or a
        // restart before this point leaves it eligible for the next attempt.
        if (replacementReason === "resume_failed" && reusableLease && input.heartbeatRunId) {
          if (replacementPlan === "keep") {
            await keepReplacedReusableSandboxLease({
              db, lease: reusableLease, companyId: input.companyId, heartbeatRunId: input.heartbeatRunId,
              replacementLeaseId: recordedLease.id,
            });
          } else {
            await retireReplacedReusableSandboxLease({
              db, lease: reusableLease, companyId: input.companyId, heartbeatRunId: input.heartbeatRunId,
            });
          }
        }
        return recordedLease;
      }

      // Built-in sandbox provider path. Same guard as the plugin-backed path:
      // ad-hoc tests (heartbeatRunId === null) must never resume an existing
      // provider lease, or releasing the test lease will terminate the live
      // heartbeat run that shares it. Filter to reusable policies and statuses
      // so non-reusable, cleanup-pending, or terminal rows can never be matched.
      const builtinSandboxProvider = getBuiltinSandboxProvider(parsed.config.provider);
      // Resolve the DECLARED reusable-lease capability through the same contract
      // as the plugin path, so the nested capability wins over the legacy flag.
      const supportsReusableLeases =
        resolveDeclaredSandboxCapabilities({
          supportsReusableLeases: builtinSandboxProvider?.supportsReusableLeases,
        }).reusableLeases === true;
      const providerConfigForLease = sandboxConfigForLeaseMetadata(parsed.config);
      const canReuseBuiltinSandboxLease =
        supportsReusableLeases &&
        parsed.config.reuseLease &&
        input.heartbeatRunId !== null &&
        (input.executionWorkspaceId !== null || input.issueId !== null) &&
        input.agentId !== null;
      const { leaseFingerprint, reusableCandidateLeases } = canReuseBuiltinSandboxLease
        ? await measureRunPhase("environment.acquire.config", () =>
            resolveReusableCandidatesAndFingerprint({
              provider: parsed.config.provider,
              providerConfig: providerConfigForLease,
            }),
          )
        : { leaseFingerprint: null, reusableCandidateLeases: [] as EnvironmentLease[] };
      const reusableExistingLeases = reusableCandidateLeases.filter((lease) =>
        reusableSandboxLeaseScopeMatches({
          lease,
          companyId: input.companyId,
          environmentId: input.environment.id,
          executionWorkspaceId: input.executionWorkspaceId,
          issueId: input.issueId,
          agentId: input.agentId,
          adapterType: input.adapterType,
          provider: parsed.config.provider,
          config: providerConfigForLease,
          leaseFingerprint,
          allowLegacyRuntimeFingerprint:
            lease.status === "active" &&
            input.heartbeatRunId !== null &&
            lease.heartbeatRunId === input.heartbeatRunId,
        }),
      );
      if (reusableCandidateLeases.length > reusableExistingLeases.length) {
        await cleanupObsoleteReusableSandboxLeases({
          environment: input.environment,
          leases: reusableCandidateLeases,
          reusableLeases: reusableExistingLeases,
        });
      }
      const reusableProviderLeaseId =
        supportsReusableLeases &&
        parsed.config.reuseLease &&
        input.heartbeatRunId !== null &&
        (input.executionWorkspaceId !== null || input.issueId !== null) &&
        input.agentId !== null
          ? findReusableSandboxLeaseId({ config: parsed.config, leases: reusableExistingLeases })
        : null;
      const reusableLease = reusableProviderLeaseId
        ? reusableExistingLeases.find((lease) => lease.providerLeaseId === reusableProviderLeaseId)
        : null;

      let providerLease;
      try {
        providerLease = await createOwnedSandbox(db, {
          companyId: input.companyId, environmentId: input.environment.id, heartbeatRunId: input.heartbeatRunId,
          issueId: input.issueId, executionWorkspaceId: input.executionWorkspaceId, provider: parsed.config.provider,
          driverKey: parsed.config.provider, config: sandboxConfigForLeaseMetadata(parsed.config),
          requestKey: createHash("sha256").update(JSON.stringify(parsed.config)).digest("hex"),
          metadata: { ...sandboxConfigForLeaseMetadata(parsed.config), driver: input.environment.driver },
        }, identity => acquireSandboxProviderLease({
          config: parsed.config,
          environmentId: input.environment.id,
          heartbeatRunId: identity.runId,
          issueId: input.issueId,
          agentId: input.agentId,
          executionWorkspaceId: input.executionWorkspaceId,
          reusableProviderLeaseId,
          // Forward a caller deadline so the provider configures a provider-side
          // expiry at or before it and returns the real provider expiry.
          requestedExpiresAt: requestedExpiresAtParam(input.requestedExpiresAt),
        }));
      } catch (error) {
        if (reusableLease) {
          throw new ReusableSandboxResumeError({
            provider: parsed.config.provider,
            providerLeaseId: reusableLease.providerLeaseId!,
            cause: error,
          });
        }
        throw error;
      }
      if (reusableLease && providerLease.providerLeaseId !== reusableLease.providerLeaseId) {
        await destroyReusableSandboxLease({
          environment: input.environment,
          lease: reusableLease,
          failureReason: "resume_failed",
        });
      }

      // Same ephemeral-policy-for-tests guard as the plugin-backed path:
      // ad-hoc test leases must not be publishable for reuse.
      const resolvedLeasePolicy = supportsReusableLeases && parsed.config.reuseLease && input.heartbeatRunId !== null
        ? "reuse_by_environment"
        : "ephemeral";
      const reusableScope = resolvedLeasePolicy === "reuse_by_environment"
        ? buildReusableSandboxLeaseScope({
            companyId: input.companyId,
            environmentId: input.environment.id,
            executionWorkspaceId: input.executionWorkspaceId,
            issueId: input.issueId,
            agentId: input.agentId,
            adapterType: input.adapterType,
            provider: parsed.config.provider,
            config: providerConfigForLease,
            leaseFingerprint,
            providerMetadata: providerLease.metadata,
          })
        : null;

      const builtinLeaseMetadata = {
        ...(input.agentId ? { agentId: input.agentId } : {}),
        driver: input.environment.driver,
        executionWorkspaceMode: input.executionWorkspaceMode,
        ...providerLease.metadata,
        sandboxLeaseAcquisition:
          reusableLease && providerLease.providerLeaseId === reusableLease.providerLeaseId
            ? {
                outcome: "resumed",
              }
            : reusableLease?.providerLeaseId
              ? {
                  outcome: "replacement",
                  reason: "resume_failed",
                }
              : {
                  outcome: "created",
                },
        ...(reusableLease?.metadata?.nativeHarnessBackup
          ? { nativeHarnessBackup: reusableLease.metadata.nativeHarnessBackup }
          : {}),
        ...(reusableLease &&
        providerLease.providerLeaseId === reusableLease.providerLeaseId &&
        reusableLease.metadata?.nativeWorkspaceSync
          ? {
              nativeWorkspaceSync: reusableLease.metadata.nativeWorkspaceSync,
            }
          : {}),
        ...(reusableScope ? { reusableSandboxLease: reusableScope } : {}),
        ...warmSandboxWindowMetadata(input.warmRunnerIdleTimeoutMs),
      };
      return await environmentsSvc.acquireLease({
        creationOperationId: providerLease.metadata?.creationOperationId as string | undefined,
        companyId: input.companyId,
        environmentId: input.environment.id,
        executionWorkspaceId: input.executionWorkspaceId,
        issueId: input.issueId,
        heartbeatRunId: input.heartbeatRunId,
        assertCompanyBinding: input.assertCompanyBinding,
        leasePolicy: resolvedLeasePolicy,
        provider: parsed.config.provider,
        providerLeaseId: providerLease.providerLeaseId,
        expiresAt: providerAttestedLeaseExpiry(
          input.requestedExpiresAt,
          providerLease.expiresAt ? new Date(providerLease.expiresAt) : undefined,
        ),
        metadata: builtinLeaseMetadata,
        reusesReusableLeaseId:
          reusableLease &&
          providerLease.providerLeaseId === reusableLease.providerLeaseId &&
          reusableLease.heartbeatRunId === input.heartbeatRunId
            ? reusableLease.id
            : null,
        replacesReusableLeaseId:
          reusableLease &&
          providerLease.providerLeaseId === reusableLease.providerLeaseId &&
          reusableLease.heartbeatRunId !== input.heartbeatRunId
            ? reusableLease.id
            : null,
        ...(reusableLease &&
        providerLease.providerLeaseId === reusableLease.providerLeaseId &&
        reusableLease.heartbeatRunId !== input.heartbeatRunId
          ? { replacesReusableLeasePreviousRunId: reusableLease.heartbeatRunId }
          : {}),
      });
    },

    async releaseRunLease(input) {
      if (input.status === "expired" && input.lease.leasePolicy === "reuse_by_environment") {
        return await destroyReusableSandboxLease({
          environment: input.environment,
          lease: input.lease,
          failureReason: "lease_expired",
        });
      }

      // Check if this lease was acquired through a plugin.
      if (input.lease.metadata?.sandboxProviderPlugin) {
        return await releasePluginBackedSandboxLease(input);
      }

      const metadataConfig = sandboxConfigFromLeaseMetadata(input.lease);

      // If no built-in provider handles this metadata, try plugin path.
      if (!metadataConfig) {
        const looseConfig = sandboxConfigFromLeaseMetadataLoose(input.lease);
        if (looseConfig && !isBuiltinSandboxProvider(looseConfig.provider)) {
          return await releasePluginBackedSandboxLease(input);
        }
      }

      const parsed = metadataConfig
        ? await resolveEnvironmentDriverConfigForRuntime(db, input.lease.companyId, {
            id: input.environment.id,
            driver: "sandbox",
            config: metadataConfig as unknown as Record<string, unknown>,
          })
        : await resolveEnvironmentDriverConfigForRuntime(db, input.lease.companyId, input.environment);
      if (parsed.driver !== "sandbox") {
        throw new Error(`Expected sandbox environment config for lease "${input.lease.id}".`);
      }

      let cleanupStatus: "success" | "failed" = "success";
      try {
        await releaseSandboxProviderLease({
          config: parsed.config,
          providerLeaseId: input.lease.providerLeaseId,
          status: input.status,
        });
      } catch {
        cleanupStatus = "failed";
      }
      if (cleanupStatus === "success") crashPoint("environment.lease_release.after_provider_before_lease");
      const releaseStatus = input.lease.leasePolicy === "retain_on_failure" && input.status === "failed"
        ? "retained" as const
        : input.status;
      return await environmentsSvc.releaseLease(input.lease.id, releaseStatus, {
        failureReason: input.status === "failed" ? "adapter_or_run_failure" : undefined,
        cleanupStatus,
      });
    },

    async inspectLeaseResource({ lease }) {
      const provider = lease.provider;
      const config = sandboxConfigFromLeaseMetadataLoose(lease);
      if (!provider || isBuiltinSandboxProvider(provider) || !config || config.provider !== provider ||
          !lease.providerLeaseId || !lease.environmentId || !pluginWorkerManager) return undefined;
      const pluginId = readString(lease.metadata?.pluginId);
      // Historical observations must use the recorded plugin and credentials.
      // A different installation cannot establish that this allocation is gone.
      if (!pluginId) return undefined;
      const resolved = await resolveSandboxProviderPlugin({ operation: "inspect", provider, pluginId });
      const activePluginId = resolved.resolved?.plugin.id ?? pluginId;
      if (activePluginId !== pluginId) supersededSandboxPluginIds.set(pluginId, activePluginId);
      if (resolved.state !== "running" || !pluginWorkerVerifiesLifecycleMethod(activePluginId, "environmentInspectLease")) return undefined;
      const resolvedConfig = await historicalProviderCredentials(db, lease.companyId, config,
        resolved.resolved.driver.configSchema as Record<string, unknown> | undefined,
        { issueId: lease.issueId, heartbeatRunId: lease.heartbeatRunId });
      if (!resolvedConfig) return undefined;
      return await pluginWorkerManager.call(activePluginId, "environmentInspectLease", {
        driverKey: provider, companyId: lease.companyId, environmentId: lease.environmentId,
        issueId: lease.issueId, config: stripSandboxProviderEnvelope(resolvedConfig as SandboxEnvironmentConfig),
        providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata ?? {},
      }, 15_000);
    },

    async retryPendingSandboxTeardown(input) {
      const exportResume = hasStopOnlyCleanup(input.lease);
      if (!exportResume && await nativeWorkspaceExportPendingForLease(db, input.lease)) {
        throw new Error("Native workspace export is pending; destructive cleanup is forbidden.");
      }
      const resumeIntent = readStopOnlyCleanup(input.lease);
      const assertExportResumeOwnership = async () => {
        if (!resumeIntent) throw new Error("Workspace export resume ownership is invalid.");
        const [current] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, input.lease.id)).limit(1);
        const [otherOwner] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
          ne(environmentLeases.id, input.lease.id), eq(environmentLeases.provider, input.lease.provider!),
          eq(environmentLeases.providerLeaseId, input.lease.providerLeaseId!), inArray(environmentLeases.status, [...SANDBOX_ALLOCATION_HOLDER_STATUSES]),
        )).limit(1);
        if (!current || current.status !== "pending_cleanup" || current.companyId !== input.lease.companyId
          || current.metadata?.pendingCleanupAttemptId !== input.lease.metadata?.pendingCleanupAttemptId
          || readStopOnlyCleanup(current)?.requestId !== resumeIntent.requestId
          || readStopOnlyCleanup(current)?.pluginId !== resumeIntent.pluginId || otherOwner) {
          throw new Error("Workspace export resume ownership changed before cleanup.");
        }
      };
      if (exportResume) await assertExportResumeOwnership();
      // Resolve the teardown from the immutable orphan lease row, not from the
      // current environment. The row keeps the provider, the provider lease id,
      // and the sandbox config in its metadata. A provider change re-points the
      // environment, and an environment delete removes it, but neither must
      // strand this teardown. So the retry reads the recorded provider and the
      // recorded config, and never the current environment provider.
      const recordedProvider =
        input.lease.provider ??
        (typeof input.lease.metadata?.provider === "string" ? input.lease.metadata.provider : null);
      if (!recordedProvider) {
        throw new Error(`Pending-cleanup lease "${input.lease.id}" has no recorded provider for teardown.`);
      }

      // Build the config from the lease metadata under the orphan's company
      // scope, so the retry resolves the same connection secrets the failed
      // acquire used. The recorded config is the sole source of truth here: a
      // delete removed the environment, and a provider change re-points it, so
      // the retry never reads the current environment config.
      const metadataConfig = sandboxConfigFromLeaseMetadataLoose(input.lease);
      if (!metadataConfig || metadataConfig.provider !== recordedProvider) {
        throw new Error(
          `Pending-cleanup lease "${input.lease.id}" has no recorded config for provider "${recordedProvider}".`,
        );
      }

      // Plugin-backed provider path. The Claude login runs on a plugin-backed
      // sandbox, so this path tears down the login orphan.
      if (!isBuiltinSandboxProvider(recordedProvider)) {
        if (!pluginWorkerManager) {
          throw new Error(
            `Sandbox provider "${recordedProvider}" needs a plugin worker manager for cleanup, but none is available.`,
          );
        }
        const pinnedPluginId = exportResume ? readString(input.lease.metadata?.pluginId) : pinnedCreationCleanupPluginId(input.lease);
        if (exportResume && !pinnedPluginId) throw new Error("Workspace export cleanup has no recorded provider plugin.");
        const pluginProvider = await resolveSandboxProviderPlugin({
          operation: "teardown", provider: recordedProvider, ...(pinnedPluginId ? { pluginId: pinnedPluginId } : {}),
        });
        if (pluginProvider.state !== "running") {
          throw new Error(
            `Sandbox provider plugin for "${recordedProvider}" is ${pluginProvider.state}, so the cleanup teardown cannot run yet.`,
          );
        }
        // Resolve the recorded secret refs through the durable orphan record,
        // not the environment binding. A delete removed the binding, or a
        // provider change replaced it, so environment-bound resolution would
        // reject the recorded API-key ref and strand the teardown forever.
        const config = await resolveSandboxCleanupConfigSecrets(
          db,
          input.lease.companyId,
          metadataConfig,
          {
            issueId: input.lease.issueId,
            heartbeatRunId: input.lease.heartbeatRunId,
            leaseId: input.lease.id,
          },
        );
        const workerConfig = stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig);
        if (exportResume) {
          const pluginId = pluginProvider.resolved.plugin.id;
          if (!pluginWorkerVerifiesLifecycleMethod(pluginId, "environmentStopLease")) {
            throw new Error("Workspace export recovery requires verified stop-only cleanup.");
          }
          await assertExportResumeOwnership();
          const receipt = await runLeaseReleaseWithRunParent(input.lease.id, () => pluginWorkerManager.call(pluginId, "environmentStopLease", {
            driverKey: recordedProvider, companyId: input.lease.companyId,
            environmentId: input.lease.environmentId ?? "", issueId: input.lease.issueId,
            config: workerConfig, providerLeaseId: input.lease.providerLeaseId,
            leaseMetadata: input.lease.metadata ?? {}, cancelActiveWork: true, resourceDisposition: "stop_and_retain",
          }, Math.min(resolvePluginSandboxRpcTimeoutMs(workerConfig) ?? 60_000, 60_000)));
          if (!acceptedStopOnlyReceipt(input.lease, receipt)) {
            throw new Error("Workspace export recovery did not confirm the retained sandbox stopped.");
          }
          return receipt;
        }
        const failedCreation = readEnvironmentCreationCleanupError({ data: {
          schema: "paperclip/environment-creation-cleanup/v1",
          cleanup: input.lease.metadata?.failedCreateCleanup,
        } });
        // An environment deletion clears the lease FK. Retain the original
        // ownership scope for uncertain allocations without accepting a foreign
        // company, provider name, or changed environment from metadata.
        if (failedCreation && (failedCreation.companyId !== input.lease.companyId ||
            failedCreation.providerLeaseId !== input.lease.providerLeaseId ||
            (input.lease.environmentId !== null && failedCreation.environmentId !== input.lease.environmentId))) {
          throw new Error("Pending creation cleanup ownership does not match the lease");
        }
        const teardown = (metadata: Record<string, unknown>) => pluginWorkerManager.call(
          pluginProvider.resolved.plugin.id,
          "environmentDestroyLease",
          {
            driverKey: recordedProvider,
            companyId: input.lease.companyId,
            environmentId: failedCreation?.environmentId ?? input.lease.environmentId ?? input.environment?.id ?? "",
            issueId: input.lease.issueId,
            config: workerConfig,
            providerLeaseId: input.lease.providerLeaseId,
            leaseMetadata: metadata,
          },
          resolvePluginSandboxRpcTimeoutMs(workerConfig),
        );
        return failedCreation
          ? await destroyWithCreationObservation({ leaseId: input.lease.id, metadata: input.lease.metadata ?? {}, teardown })
          : await teardown(input.lease.metadata ?? {});
      }

      // Built-in provider path. Resolve the recorded config secrets through the
      // durable orphan record, not the environment binding, for the same reason
      // as the plugin path above. The teardown targets the recorded provider,
      // never the current environment provider.
      const cleanupConfig = await resolveSandboxCleanupConfigSecrets(
        db,
        input.lease.companyId,
        metadataConfig,
        { issueId: input.lease.issueId, heartbeatRunId: input.lease.heartbeatRunId },
      );
      if (exportResume) {
        const provider = getBuiltinSandboxProvider(recordedProvider);
        if (resumeIntent?.pluginId !== null || !provider?.stopLease) {
          throw new Error("Sandbox preservation requires verified built-in stop-only cleanup.");
        }
        await assertExportResumeOwnership();
        const receipt = await provider.stopLease({ config: cleanupConfig, providerLeaseId: input.lease.providerLeaseId });
        if (!acceptedStopOnlyReceipt(input.lease, receipt)) {
          throw new Error("Built-in sandbox stop did not confirm the exact retained allocation.");
        }
        return receipt;
      }
      await destroySandboxProviderLease({
        config: cleanupConfig,
        providerLeaseId: input.lease.providerLeaseId,
      });
    },

    async isPendingCleanupWorkerReady(input) {
      // Resolve the recorded provider the same way `retryPendingSandboxTeardown`
      // does, so the probe reads the same target the teardown uses.
      const recordedProvider =
        input.lease.provider ??
        (typeof input.lease.metadata?.provider === "string" ? input.lease.metadata.provider : null);
      // A missing provider is a permanent misconfiguration. Report ready, so the
      // teardown runs, throws, and counts toward the cap.
      if (!recordedProvider) return true;
      // A built-in provider has no plugin worker, so it is always ready.
      if (isBuiltinSandboxProvider(recordedProvider)) {
        return !hasStopOnlyCleanup(input.lease) || typeof getBuiltinSandboxProvider(recordedProvider)?.stopLease === "function";
      }
      // No worker manager is a permanent condition here. Report ready, so the
      // teardown runs, throws its own "no worker manager" error, and counts
      // toward the cap.
      if (!pluginWorkerManager) return true;
      if (hasStopOnlyCleanup(input.lease)) {
        const pinnedPluginId = readString(input.lease.metadata?.pluginId);
        if (!pinnedPluginId) return true; // Permanent invalid intent, never a by-key fallback.
        const pinned = await resolvePluginSandboxProviderDriverById({ db, pluginId: pinnedPluginId, driverKey: recordedProvider });
        return Boolean(pinned?.plugin.status === "ready" && pluginWorkerManager.isRunning(pinned.plugin.id)
          && pluginWorkerVerifiesLifecycleMethod(pinned.plugin.id, "environmentStopLease"));
      }
      // A failed creation is torn down by the plugin that created it, so probe
      // that plugin. A missing or not-ready pinned plugin is a transient window.
      const pinnedCreationPluginId = pinnedCreationCleanupPluginId(input.lease);
      if (pinnedCreationPluginId) {
        const pinned = await resolvePluginSandboxProviderDriverById({ db, pluginId: pinnedCreationPluginId, driverKey: recordedProvider });
        return Boolean(pinned?.plugin.status === "ready" && pluginWorkerManager.isRunning(pinned.plugin.id));
      }
      // Resolve the installed plugin without a wait. A plugin reload or a plugin
      // reinstall can remove the plugin row for a short window, so a missing
      // plugin is a transient condition, not a permanent one. Report not ready,
      // so the sweep skips the lease without a claim, and a later sweep retries
      // after the plugin returns. A teardown while the plugin is missing only
      // throws and burns a finite attempt, so a long reload could exhaust the
      // retries and strand the sandbox. A permanent uninstall also cannot tear
      // the sandbox down, because there is no worker to call, so the preserved
      // pending_cleanup row still holds the durable cleanup state for later.
      const installed = await resolvePluginSandboxProviderDriverByKey({
        db,
        driverKey: recordedProvider,
        workerManager: pluginWorkerManager,
        requireRunning: false,
      });
      if (!installed) return false;
      // The plugin is installed but not ready yet. A plugin reload or a plugin
      // reinstall moves the plugin through this state, so it is a transient
      // window, not a permanent condition. Report not ready, so the sweep skips
      // the lease without a claim, and a later sweep retries after the plugin
      // becomes ready. A teardown here only throws "is not_ready" and burns a
      // finite attempt, so a long reload could exhaust the retries and strand the
      // sandbox.
      if (installed.plugin.status !== "ready") return false;
      // The plugin is installed and ready, so gate on the live worker. A running
      // worker is ready. A down worker is the transient restart window, so report
      // not ready and let a later sweep retry after the worker recovers.
      return pluginWorkerManager.isRunning(installed.plugin.id);
    },

    flushDeferredOrphanCleanups,

    async realizeWorkspace(input) {
      // Resolve the realized cwd and any provider metadata first, then build ONE
      // workspace-realization record and wrap it the SAME way for every driver. A
      // plugin-backed sandbox provider realizes the workspace remotely and returns its
      // own cwd and metadata. A built-in driver has no plugin call; it uses the lease
      // `remoteCwd`. Both paths must produce the record through the single build below,
      // so the record can never drift between two exits.
      let pluginRealizedCwd: string | null = null;
      let providerMetadata: Record<string, unknown> | null = null;
      if (input.lease.metadata?.sandboxProviderPlugin && pluginWorkerManager) {
        const rawPluginId = readString(input.lease.metadata?.pluginId);
        const providerKey =
          readString(input.lease.metadata?.provider) ??
          (input.environment.driver === "sandbox"
            ? (parseEnvironmentDriverConfig(input.environment).config as SandboxEnvironmentConfig).provider
            : null);
        const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
        if (pluginId && providerKey) {
          const config = await resolvePluginSandboxRuntimeConfig({
            environment: input.environment,
            lease: input.lease,
            provider: providerKey,
          });
          const pluginResult = await pluginWorkerManager.call(pluginId, "environmentRealizeWorkspace", {
            driverKey: providerKey,
            companyId: input.lease.companyId,
            environmentId: input.environment.id,
            issueId: input.lease.issueId,
            config: stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig),
            lease: {
              providerLeaseId: input.lease.providerLeaseId,
              metadata: input.lease.metadata ?? undefined,
              expiresAt: input.lease.expiresAt?.toISOString() ?? null,
            },
            workspace: input.workspace,
          }, resolvePluginSandboxRpcTimeoutMs(stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig)));
          pluginRealizedCwd =
            typeof pluginResult.cwd === "string" && pluginResult.cwd.trim().length > 0
              ? pluginResult.cwd.trim()
              : null;
          providerMetadata = pluginResult.metadata ?? null;
        }
      }

      // A plugin realize handler returns only its realized cwd and provider metadata; it
      // does not build the full workspace-realization record. The server builds that record
      // from the run request, so the referenced (mentioned) project sources reach the adapter
      // through `realization.additional`. The adapter reads that field to stage each referenced
      // tree into the sandbox; without the record the sandbox agent never receives the mentioned
      // projects. The provider cwd and metadata still drive the remote path when a plugin realizes
      // the workspace.
      const record = buildWorkspaceRealizationRecordFromDriverInput({
        environment: input.environment,
        lease: input.lease,
        workspace: input.workspace,
        cwd:
          pluginRealizedCwd ??
          (typeof input.lease.metadata?.remoteCwd === "string" && input.lease.metadata.remoteCwd.trim().length > 0
            ? input.lease.metadata.remoteCwd.trim()
            : input.workspace.remotePath ?? input.workspace.localPath ?? null),
        providerMetadata,
      });
      return {
        cwd: pluginRealizedCwd ?? record.remote.path ?? record.local.path,
        metadata: {
          ...(providerMetadata ?? {}),
          workspaceRealization: record,
        },
      };
    },

    async resumeRunLease(input) {
      const rawPluginId = readString(input.lease.metadata?.pluginId);
      const providerKey = readString(input.lease.metadata?.provider);
      let pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
      if (input.lease.metadata?.sandboxProviderPlugin && pluginWorkerManager && pluginId && providerKey
        && !pluginWorkerManager.isRunning(pluginId)) {
        const plugin = await resolvePluginSandboxProviderDriverById({ db, pluginId, driverKey: providerKey });
        if (plugin && plugin.plugin) {
          pluginId = plugin.plugin.id;
          if (rawPluginId && pluginId !== rawPluginId) {
            supersededSandboxPluginIds.set(rawPluginId, pluginId);
          }
          if (plugin.plugin.status === "ready" || pluginWorkerManager.requestActivationTimeoutRecovery?.(plugin.plugin) === "in_flight") {
            const deadline = Date.now() + Math.max(0, pluginWorkerResumeWaitMs);
            while (!pluginWorkerManager.isRunning(pluginId) && Date.now() < deadline) await delay(Math.max(1, pluginWorkerReadyPollMs));
            if (!pluginWorkerManager.isRunning(pluginId)) throw new PluginWorkerUnavailableError({ pluginId, workerStatus: pluginWorkerManager.getWorker(pluginId)?.status ?? null,
              message: `Sandbox provider "${providerKey}" is installed via plugin "${plugin.plugin.pluginKey}", but its worker is not running.` });
          }
        }
      }
      if (!input.lease.metadata?.sandboxProviderPlugin || !pluginWorkerManager || !pluginId || !providerKey
        || !input.lease.providerLeaseId || input.lease.environmentId !== input.environment.id
        || !pluginWorkerVerifiesLifecycleMethod(pluginId, "environmentResumeLease")
        || (hasStopOnlyCleanup(input.lease) && !pluginWorkerVerifiesLifecycleMethod(pluginId, "environmentStopLease"))) {
        throw new Error("The exact sandbox lease cannot be resumed by its verified provider.");
      }
      // This is a lifecycle resume, never acquisition: no replacement, host
      // seed, lease mutation, or provider turn is allowed at this boundary.
      const config = {
        ...stripSandboxProviderEnvelope(await resolvePluginSandboxRuntimeConfig({
          environment: input.environment, lease: input.lease, provider: providerKey,
        }) as SandboxEnvironmentConfig),
        // Provider-only view of the run's warm idle window (see the input doc).
        ...(input.warmRunnerIdleTimeoutMs !== undefined ? { warmRunnerIdleTimeoutMs: input.warmRunnerIdleTimeoutMs } : {}),
        ...(input.runnerReconnectGraceMs !== undefined ? { runnerReconnectGraceMs: input.runnerReconnectGraceMs } : {}),
      };
      const resumed = await pluginWorkerManager.call(pluginId, "environmentResumeLease", {
        driverKey: providerKey, companyId: input.lease.companyId, environmentId: input.environment.id,
        issueId: input.lease.issueId, config, providerLeaseId: input.lease.providerLeaseId,
        leaseMetadata: input.lease.metadata ?? undefined,
        ...(input.requestedCwd !== undefined ? { requestedCwd: input.requestedCwd } : {}),
      }, Math.min(resolvePluginSandboxRpcTimeoutMs(config) ?? 60_000, input.timeoutMs ?? Number.POSITIVE_INFINITY));
      if (resumed?.providerLeaseId !== input.lease.providerLeaseId) {
        if (resumeReplyConfirmsAbsence(resumed)) throw new RetainedSandboxAbsentError();
        throw new Error("The provider did not confirm the exact retained sandbox. No replacement was acquired.");
      }
      return resumed;
    },

    async execute(input) {
      // Plugin-backed sandbox providers: delegate command execution.
      if (input.lease.metadata?.sandboxProviderPlugin && pluginWorkerManager) {
        // Read the active run-parent context once. The host mints the plugin
        // RPC `traceparent` from this same context, so a provider `session.setup`
        // span parents to the run trace only when this context is present.
        const activeStep = getActiveStepContext();
        // Record the run-time exec parent context for this lease, so a later
        // lease-release RPC that emits the provider `session.teardown` span can
        // parent to the same run trace. This is the same context the
        // `sandbox.exec` span reads. Keep only a defined context; a local or SSH
        // target with no host trace context yields undefined and stores nothing.
        const execParentContext = activeStep?.parentContext;
        if (execParentContext !== undefined) {
          runExecParentByLeaseId.set(input.lease.id, execParentContext);
        }
        // Bypass the persistent session for any command that runs with no active
        // run-parent context. Such a command runs before the run trace is active:
        // the workspace provision command, the CLI install command, the
        // resolvability probe, and the agent process launch all run at the top of
        // the adapter execute, outside a measured step and outside the run
        // trace. A session opened on such a command emits a `session.setup` span
        // with no host-minted parent, and the span backend drops it. So run the
        // command one-shot and keep the session closed; the session then opens on
        // the first in-run command that carries a run parent (an agent tool
        // command runs under the run trace), whose setup span parents to the run
        // trace. A command that sets `bypassSession` explicitly always bypasses.
        // A command that sets `forceSession` keeps the session even with no
        // active step: the ACP process session bridge runs the long-lived agent
        // command this way, so the session opens and streams its output through
        // the session log stream. An explicit `bypassSession` still wins.
        const bypassSession =
          input.bypassSession === true || (activeStep === null && input.forceSession !== true);
        const rawPluginId = readString(input.lease.metadata?.pluginId);
        const providerKey = readString(input.lease.metadata?.provider);
        const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
        if (pluginId && providerKey) {
          const config = await resolvePluginSandboxRuntimeConfig({
            environment: input.environment,
            lease: input.lease,
            provider: providerKey,
          });
          const sanitizedConfig = stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig);
          return await pluginWorkerManager.call(pluginId, "environmentExecute", {
            driverKey: providerKey,
            companyId: input.lease.companyId,
            environmentId: input.environment.id,
            issueId: input.lease.issueId,
            config: sanitizedConfig,
            lease: {
              providerLeaseId: input.lease.providerLeaseId,
              metadata: input.lease.metadata ?? undefined,
              expiresAt: input.lease.expiresAt?.toISOString() ?? null,
            },
            command: input.command,
            args: input.args,
            cwd: input.cwd,
            env: input.env,
            stdin: input.stdin,
            timeoutMs: input.timeoutMs,
            commandTimeoutMs: input.commandTimeoutMs,
            // Forward the effective session-bypass flag so a provider that opens
            // a persistent session skips it for a pre-run or context-less command
            // (the workspace provision command, the CLI install command, the
            // resolvability probe, the agent process launch). The session then
            // opens on the first in-run command that carries a run parent, whose
            // setup span parents to the run trace.
            bypassSession,
          }, resolvePluginExecuteRpcTimeoutMs({
            requestedTimeoutMs: input.timeoutMs,
            config: sanitizedConfig,
          }), input.onLog);
        }
      }
      throw new Error("Sandbox driver does not support direct command execution for built-in providers.");
    },

    async providerSupportsReusableLeases(environment) {
      let parsed: ReturnType<typeof parseEnvironmentDriverConfig>;
      try {
        parsed = parseEnvironmentDriverConfig(environment as Environment);
      } catch {
        return false; // Acquisition reports the invalid config; the default stays off.
      }
      if (parsed.driver !== "sandbox") return false;
      const provider = parsed.config.provider;
      if (isBuiltinSandboxProvider(provider)) {
        return resolveDeclaredSandboxCapabilities({
          supportsReusableLeases: getBuiltinSandboxProvider(provider)?.supportsReusableLeases,
        }).reusableLeases === true;
      }
      if (!pluginWorkerManager) return false;
      // Same rule as acquisition, without its worker-ready wait.
      const running = await resolvePluginSandboxProviderDriverByKey({
        db, driverKey: provider, workerManager: pluginWorkerManager, requireRunning: true,
      });
      if (!running) return false;
      return resolveDeclaredSandboxCapabilities(running.driver).reusableLeases === true
        && capabilityIsVerified("reusableLeases",
          new Set(pluginWorkerManager.getWorker(running.plugin.id)?.supportedMethods ?? []));
    },

    supportsSync(input) {
      if (!input.lease.metadata?.sandboxProviderPlugin || !pluginWorkerManager) return false;
      const rawPluginId = readString(input.lease.metadata?.pluginId);
      if (!rawPluginId) return false;
      const pluginId = supersededSandboxPluginIds.get(rawPluginId) ?? rawPluginId;
      const advertised = pluginWorkerManager.getWorker(pluginId)?.supportedMethods ?? [];
      if (!advertised.includes("environmentSyncIn") || !advertised.includes("environmentSyncOut")) {
        return false;
      }
      // A worker advertises the sync verbs process-wide, but an individual lease
      // may run on a backend that has no data channel for the native transport
      // (e.g. a batch/job backend whose sync hook rejects immediately). The
      // provider flags such leases so they keep the byte-identical base64
      // fallback instead of being routed to a hook that would only error.
      //
      // Also fall back for any lease persisted with `backend: "job"` directly:
      // job leases created before `nativeFileSyncUnsupported` existed carry the
      // backend field but not the flag, and the `job` backend has no pod-exec
      // channel, so routing them to the native hook would only reject.
      if (
        input.lease.metadata?.nativeFileSyncUnsupported === true ||
        input.lease.metadata?.backend === "job"
      ) {
        return false;
      }
      return true;
    },

    async syncIn(input) {
      return await callPluginEnvironmentSync("environmentSyncIn", input);
    },

    async syncOut(input) {
      return await callPluginEnvironmentSync("environmentSyncOut", input);
    },

    async openDuplexChannel(input) {
      // Plugin-backed sandbox providers only: open the host-owned duplex route on
      // the plugin worker. The lease scope mirrors the sandbox execute path — the
      // provider driver key, the company, the environment, and the provider lease
      // id — so the route binds to the same worker session the runner streams.
      if (!input.lease.metadata?.sandboxProviderPlugin || !pluginWorkerManager) {
        throw new Error("Sandbox driver does not support duplex channels for this lease.");
      }
      const rawPluginId = readString(input.lease.metadata?.pluginId);
      const providerKey = readString(input.lease.metadata?.provider);
      const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
      const providerLeaseId = readString(input.lease.providerLeaseId);
      if (!pluginId || !providerKey || !providerLeaseId) {
        throw new Error(
          "Sandbox duplex channel needs a plugin id, a provider key, and a provider lease id on the lease.",
        );
      }
      const worker = pluginWorkerManager.getWorker(pluginId);
      if (!worker) {
        throw new Error(`Plugin worker "${pluginId}" is not running for the duplex channel.`);
      }
      const managerInput: WorkerManagerDuplexChannelOpenInput = {
        driverKey: providerKey,
        companyId: input.lease.companyId,
        environmentId: input.environment.id,
        providerLeaseId,
        command: input.command,
      };
      const session = await worker.openDuplexChannel(managerInput);
      return adaptDuplexChannelHostSession(session);
    },

    async resolveCapabilities(input) {
      return await resolveSandboxCapabilitiesForLease(input);
    },

    async requiresRunnerWebSocketIngress(input) {
      return await sandboxLeaseRequiresRunnerWebSocketIngress(input);
    },

    async getRunnerIngressEndpoint(input) {
      if (!input.lease.metadata?.sandboxProviderPlugin || !pluginWorkerManager) {
        throw new Error("Sandbox driver does not support runner ingress for this lease.");
      }
      const rawPluginId = readString(input.lease.metadata.pluginId);
      const providerKey = readString(input.lease.metadata.provider);
      const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
      if (!pluginId || !providerKey || !input.lease.providerLeaseId) {
        throw new Error("Sandbox runner ingress is missing its provider identity.");
      }
      const config = await resolvePluginSandboxRuntimeConfig({
        environment: input.environment,
        lease: input.lease,
        provider: providerKey,
      });
      const sanitizedConfig = stripSandboxProviderEnvelope(
        config as SandboxEnvironmentConfig,
      );
      const acquire = async (): Promise<RunnerIngressEndpoint> => {
        const result = await pluginWorkerManager.call(
          pluginId,
          "environmentRunnerIngressEndpoint",
          {
            driverKey: providerKey,
            companyId: input.lease.companyId,
            environmentId: input.environment.id,
            issueId: input.lease.issueId,
            config: sanitizedConfig,
            lease: {
              providerLeaseId: input.lease.providerLeaseId,
              metadata: input.lease.metadata ?? undefined,
              expiresAt: input.lease.expiresAt?.toISOString() ?? null,
            },
            port: input.port,
            path: input.path,
          },
          resolvePluginSandboxRpcTimeoutMs(sanitizedConfig),
        );
        const endpointUrl = new URL(result.websocketUrl);
        if (
          result.kind !== "authenticated_websocket" ||
          endpointUrl.protocol !== "wss:" ||
          endpointUrl.username ||
          endpointUrl.password ||
          endpointUrl.search ||
          endpointUrl.hash ||
          endpointUrl.pathname !== input.path ||
          !result.generation
        ) {
          throw new Error("Sandbox provider returned an invalid runner ingress endpoint.");
        }
        const secretHeaders = result.secretHeaders.map((header) => {
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header.name) || !header.value) {
            throw new Error("Sandbox provider returned an invalid runner ingress secret header.");
          }
          const secretHeader = { name: header.name } as {
            name: string;
            readonly value: string;
            toJSON(): { name: string; value: "[REDACTED]" };
          };
          Object.defineProperty(secretHeader, "value", {
            enumerable: false,
            configurable: false,
            writable: false,
            value: header.value,
          });
          Object.defineProperty(secretHeader, "toJSON", {
            enumerable: false,
            configurable: false,
            writable: false,
            value: () => ({ name: header.name, value: "[REDACTED]" as const }),
          });
          return Object.freeze(secretHeader);
        });
        return {
          kind: "authenticated_websocket",
          websocketUrl: endpointUrl.toString(),
          secretHeaders: Object.freeze(secretHeaders),
          generation: result.generation,
          refresh: acquire,
          close: async () => undefined,
        };
      };
      return await acquire();
    },

    async destroyRunLease(input) {
      return await destroyReusableSandboxLease({
        environment: input.environment,
        lease: input.lease,
        failureReason: input.failureReason ?? "lease_destroyed",
      });
    },
  };

  /**
   * Resolve the effective capability snapshot for one sandbox lease. This is
   * the sandbox driver's implementation of the general capability-resolution
   * method: it gates through {@link ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT}'s
   * `sandbox` support (the whole set, so this gate adds no restriction beyond
   * declaration, verification, and narrowing), then reads the per-lease
   * declaration, the live verified worker methods, and the per-lease
   * narrowing, exactly as the runtime resolved them before this method
   * existed.
   */
  async function resolveSandboxCapabilitiesForLease(
    input: EnvironmentDriverLeaseInput,
  ): Promise<EffectiveExecutionCapabilities> {
    const metadata = input.lease.metadata ?? {};
    const providerKey =
      readString(metadata.provider) ??
      (input.environment.driver === "sandbox"
        ? readString((parseEnvironmentDriverConfig(input.environment).config as SandboxEnvironmentConfig).provider)
        : null);
    if (!providerKey) {
      return classifyEnvironmentCapabilities({
        verifiedMethods: [],
        declared: null,
        narrowing: null,
        supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.sandbox.supportedCapabilities,
      });
    }

    let declared: SandboxProviderCapabilities | null = null;
    let verifiedMethods: readonly string[] = [];
    let configResolutionFailed = false;

    if (metadata.sandboxProviderPlugin) {
      const pluginId = readString(metadata.pluginId);
      // Read the declaration from the exact plugin that acquired the lease,
      // not the first installed plugin with this driver key. A driver key is
      // only unique inside one manifest, so two plugins can share it. The
      // by-key resolver could intersect this lease's verified methods with a
      // different plugin's declaration. This resolver fails closed: it returns
      // null when the pinned plugin id is absent, or when that exact plugin no
      // longer declares this provider key with the `sandbox_provider` kind.
      const resolvedDriver = pluginId
        ? await resolvePluginSandboxProviderDriverById({
            db,
            pluginId,
            driverKey: providerKey,
          })
        : null;
      if (!pluginId || !resolvedDriver) {
        // Exact-plugin identity failure. The lease pins a plugin id, but the
        // id is missing, that plugin is absent, or it no longer declares this
        // provider key. Fail closed: resolve every effective capability to
        // false, no matter what methods a stale or running worker still
        // advertises. Do not read the worker methods here; passing them would
        // let an identity-less lease keep a verified baseline. This differs
        // from a valid plugin whose manifest merely omits
        // `sandboxCapabilities`: that case keeps `declared` null below and
        // defers to verified worker discovery.
        return classifyEnvironmentCapabilities({
          verifiedMethods: [],
          declared: null,
          narrowing: null,
          supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.sandbox.supportedCapabilities,
        });
      }
      const effectivePluginId = resolvedDriver.plugin?.id ?? pluginId;
      if (effectivePluginId !== pluginId) {
        supersededSandboxPluginIds.set(pluginId, effectivePluginId);
      }
      verifiedMethods = pluginWorkerManager?.getWorker(effectivePluginId)?.supportedMethods ?? [];
      declared = resolveDeclaredSandboxCapabilities(resolvedDriver.driver);
      try {
        // Resolve the provider config to confirm it is readable. A provider
        // whose config cannot be resolved is untrusted, so a resolution error
        // fails closed on persistent process sessions below. The resolved
        // value itself is no longer read for the narrowing decision.
        await resolvePluginSandboxRuntimeConfig({
          environment: input.environment,
          lease: input.lease,
          provider: providerKey,
        });
      } catch {
        configResolutionFailed = true;
      }
    } else {
      const builtin = getBuiltinSandboxProvider(providerKey);
      verifiedMethods = builtinSandboxProviderVerifiedMethods(builtin);
      declared = resolveDeclaredSandboxCapabilities({
        supportsReusableLeases: builtin?.supportsReusableLeases,
      });
    }

    const narrowing = buildSandboxCapabilityNarrowing({
      leasePolicy: input.lease.leasePolicy,
      leaseMetadata: metadata,
      configResolutionFailed,
    });

    return classifyEnvironmentCapabilities({
      verifiedMethods,
      declared,
      narrowing,
      supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.sandbox.supportedCapabilities,
    });
  }

  async function sandboxLeaseRequiresRunnerWebSocketIngress(
    input: EnvironmentDriverLeaseInput,
  ): Promise<boolean> {
    const metadata = input.lease.metadata ?? {};
    if (!metadata.sandboxProviderPlugin) return false;
    const providerKey =
      readString(metadata.provider) ??
      (input.environment.driver === "sandbox"
        ? readString((parseEnvironmentDriverConfig(input.environment).config as SandboxEnvironmentConfig).provider)
        : null);
    const pluginId = readString(metadata.pluginId);
    // Fail closed for plugin-backed sandbox leases whose exact plugin identity
    // cannot be verified: never silently permit direct outbound WSS when we
    // cannot confirm the provider's declared ingress policy.
    if (!providerKey || !pluginId) return true;
    const resolvedDriver = await resolvePluginSandboxProviderDriverById({
      db,
      pluginId,
      driverKey: providerKey,
    });
    if (!resolvedDriver) return true;
    return resolveDeclaredSandboxCapabilities(resolvedDriver.driver)?.runnerWebSocketIngress === true;
  }

  /**
   * Verify that the live plugin worker still advertises a reusable-lease
   * lifecycle method before the runtime dispatches that RPC. The worker reports
   * `supportedMethods` from its discovery list on every start. A worker restart
   * can drop a lifecycle method a reusable lease was created under. The runtime
   * must not dispatch a lifecycle RPC the live worker does not advertise. It
   * fails closed when the worker is absent or the method is stale, so a lease
   * that a worker can no longer clean up goes to the cleanup reaper instead of
   * a doomed RPC.
   */
  function pluginWorkerVerifiesLifecycleMethod(pluginId: string, method: string): boolean {
    const advertised = pluginWorkerManager?.getWorker(pluginId)?.supportedMethods ?? [];
    return advertised.includes(method);
  }

  async function releasePluginBackedSandboxLease(
    input: EnvironmentDriverReleaseInput,
  ): Promise<EnvironmentLease | null> {
    if (input.resourceDisposition === "stop_and_retain") {
      throw new Error("Stop-only sandbox cleanup requires a durable stop intent.");
    }
    const metadata = input.lease.metadata ?? {};
    const rawPluginId = readString(metadata.pluginId);
    const providerKey = readString(metadata.provider);
    const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);

    let cleanupStatus: "success" | "failed" = "success";
    let termination: ReturnType<typeof remoteTerminationReceipt>;
    if (
      pluginId &&
      providerKey &&
      pluginWorkerManager?.isRunning(pluginId) &&
      pluginWorkerVerifiesLifecycleMethod(pluginId, "environmentReleaseLease")
    ) {
      try {
        const config = await resolvePluginSandboxRuntimeConfig({
          environment: input.environment,
          lease: input.lease,
          provider: providerKey,
        });
        const receipt = await runLeaseReleaseWithRunParent(input.lease.id, () =>
          pluginWorkerManager.call(pluginId, "environmentReleaseLease", {
            driverKey: providerKey,
            companyId: input.lease.companyId,
            environmentId: input.environment.id,
            issueId: input.lease.issueId,
            config: stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig),
            providerLeaseId: input.lease.providerLeaseId,
            leaseMetadata: metadata,
            ...(input.cancelActiveWork ? { cancelActiveWork: true } : {}),
          }, resolvePluginSandboxRpcTimeoutMs(stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig))),
        );
        termination = remoteTerminationReceipt(input.lease, receipt);
        if (input.cancelActiveWork && !termination) cleanupStatus = "failed";
      } catch {
        cleanupStatus = "failed";
      }
    } else {
      cleanupStatus = "failed";
    }
    // Daytona and other plugin providers release here, not in the built-in path.
    if (cleanupStatus === "success") crashPoint("environment.lease_release.after_provider_before_lease");

    // A failed release verification leaves the provider resource active. The
    // cleanup reaper retries only `pending_cleanup` leases, so route a failed
    // release into that retry flow. A `retain_on_failure` lease keeps the
    // resource on purpose for reuse, so it stays `retained` and never enters the
    // reaper, which would destroy the resource the retain policy wants to keep.
    const retained =
      input.lease.leasePolicy === "retain_on_failure" && input.status === "failed";
    const releaseStatus = retained
      ? ("retained" as const)
      : cleanupStatus === "failed"
        ? ("pending_cleanup" as const)
        : input.status;
    const failureReason =
      input.status === "failed"
        ? "adapter_or_run_failure"
        : cleanupStatus === "failed"
          ? "release_cleanup_failed"
          : undefined;
    return await environmentsSvc.releaseLease(input.lease.id, releaseStatus, {
      failureReason,
      cleanupStatus,
      ...(cleanupStatus === "success" && termination ? { remoteExecutionTermination: termination } : {}),
    });
  }

  async function destroyReusableSandboxLease(input: {
    environment: Environment;
    lease: EnvironmentLease;
    failureReason: string;
  }): Promise<EnvironmentLease | null> {
    if (reusableSandboxKeptAfterReplacement(input.lease)) return null;
    if (await legacyShutdownWorkspaceResourceProtected(db, input.lease)) return null;
    if (await abandonedWorkspaceFilesHeldOnLease(db, input.lease)) {
      await parkAbandonedWorkspaceFilesLease(db, input.lease, ["released", "retained", "failed", "pending_cleanup"]);
      return null;
    }
    let cleanupStatus: "success" | "failed" = "success";
    let termination: ReturnType<typeof remoteTerminationReceipt>;
    const metadata = input.lease.metadata ?? {};

    try {
      if (metadata.sandboxProviderPlugin) {
        const rawPluginId = readString(metadata.pluginId);
        const providerKey = readString(metadata.provider);
        const pluginId = await resolveEffectiveSandboxLeasePluginId(rawPluginId, providerKey);
        if (
          !pluginId ||
          !providerKey ||
          !pluginWorkerManager?.isRunning(pluginId) ||
          !pluginWorkerVerifiesLifecycleMethod(pluginId, "environmentDestroyLease")
        ) {
          cleanupStatus = "failed";
        } else {
          const config = await resolvePluginSandboxRuntimeConfig({
            environment: input.environment,
            lease: input.lease,
            provider: providerKey,
          });
          const receipt = await runLeaseReleaseWithRunParent(input.lease.id, () =>
            pluginWorkerManager.call(pluginId, "environmentDestroyLease", {
              driverKey: providerKey,
              companyId: input.lease.companyId,
              environmentId: input.environment.id,
              issueId: input.lease.issueId,
              config: stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig),
              providerLeaseId: input.lease.providerLeaseId,
              leaseMetadata: metadata,
            }, resolvePluginSandboxRpcTimeoutMs(stripSandboxProviderEnvelope(config as SandboxEnvironmentConfig))),
          );
          termination = remoteTerminationReceipt(input.lease, receipt);
        }
      } else {
        const metadataConfig = sandboxConfigFromLeaseMetadata(input.lease);
        const parsed = metadataConfig
          ? await resolveEnvironmentDriverConfigForRuntime(db, input.lease.companyId, {
              id: input.environment.id,
              driver: "sandbox",
              config: metadataConfig as unknown as Record<string, unknown>,
            })
          : await resolveEnvironmentDriverConfigForRuntime(db, input.lease.companyId, input.environment);
        if (parsed.driver !== "sandbox") {
          cleanupStatus = "failed";
        } else {
          await destroySandboxProviderLease({
            config: parsed.config,
            providerLeaseId: input.lease.providerLeaseId,
          });
        }
      }
    } catch {
      cleanupStatus = "failed";
    }
    // Only a destroy the provider confirmed reaches this gap.
    if (cleanupStatus === "success") crashPoint("environment.teardown.after_destroy_before_lease");

    return await environmentsSvc.releaseLease(
      input.lease.id,
      cleanupStatus === "success" ? "expired" : "pending_cleanup",
      {
        ...(input.lease.status === "pending_cleanup" && typeof metadata.pendingCleanupAttemptId === "string"
          ? { expectedPendingCleanupAttemptId: metadata.pendingCleanupAttemptId } : {}),
        failureReason: input.failureReason,
        cleanupStatus,
        ...(cleanupStatus === "success" && termination ? { remoteExecutionTermination: termination } : {}),
      },
    );
  }
}

function parseExpiresAt(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Resolves the persisted lease expiry for a caller-requested deadline. It records
 * ONLY a provider-attested expiry as evidence of provider enforcement. It never
 * synthesizes the requested deadline onto the lease row: a database-only expiry
 * does not stop a remote sandbox after a server crash, so it must not stand in for
 * a provider-side bound. It returns the real provider expiry when the caller sets
 * a deadline (the caller then verifies the expiry bounds the deadline and fails
 * closed when it does not). It returns null when the caller sets a deadline and the
 * provider grants no expiry. It returns the provider expiry unchanged when the
 * caller requests no deadline, so all other callers keep the current behavior. It
 * ignores an invalid requested deadline.
 */
function providerAttestedLeaseExpiry(
  requestedExpiresAt: Date | null | undefined,
  providerExpiresAt: Date | null | undefined,
): Date | null | undefined {
  const requested =
    requestedExpiresAt instanceof Date && !Number.isNaN(requestedExpiresAt.getTime())
      ? requestedExpiresAt
      : null;
  if (!requested) return providerExpiresAt;
  return providerExpiresAt ?? null;
}

/**
 * Converts a caller-requested deadline to the ISO 8601 string a provider acquire
 * RPC carries. It returns undefined for an absent or invalid deadline, so a
 * generic caller without a deadline sends no requested expiry and keeps the
 * current provider behavior.
 */
function requestedExpiresAtParam(
  requestedExpiresAt: Date | null | undefined,
): string | undefined {
  return requestedExpiresAt instanceof Date && !Number.isNaN(requestedExpiresAt.getTime())
    ? requestedExpiresAt.toISOString()
    : undefined;
}

function pluginDriverProviderKey(config: PluginEnvironmentConfig): string {
  return `${config.pluginKey}:${config.driverKey}`;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * A failed sandbox creation belongs to the plugin that started it. Two plugins
 * can declare the same provider key, so the cleanup readiness probe and the
 * teardown both use this pin instead of the first installed plugin with the key.
 */
function pinnedCreationCleanupPluginId(lease: { metadata: Record<string, unknown> | null }): string | null {
  const metadata = lease.metadata ?? {};
  return metadata.creationOperationId || metadata.failedCreateCleanup ? readString(metadata.pluginId) : null;
}

// Keys the runtime stores in the lease metadata that are not part of the
// provider driver config. Some are host-internal control fields. `remoteCwd` is
// a per-lease runtime value. The host reads `remoteCwd` from the lease metadata
// directly, so the worker never needs it as config. Drop every key here before
// the runtime sends a config to a lifecycle RPC.
const INTERNAL_PLUGIN_SANDBOX_CONFIG_KEYS = new Set([
  "driver",
  "executionWorkspaceMode",
  "pluginId",
  "pluginKey",
  "providerMetadata",
  "remoteCwd",
  "shellCommand",
  "sandboxProviderPlugin",
  "creationOperationId",
  "sandboxLeaseAcquisition",
  "nativeHarnessBackup",
  "nativeWorkspaceSync",
  "foundryConnectionBoundByUserId",
  "awsConnectionBoundByUserId",
  // The host process that holds the lease (ownership proof); never provider config.
  ENVIRONMENT_LEASE_CONTROLLER_KEY,
]);

// Drop the host-internal and per-lease runtime keys from a sandbox config
// record. The runtime stores these keys in the lease metadata and in some
// resolved configs, but the plugin worker must receive only the provider driver
// config. Use this on every config the runtime sends to a lifecycle RPC, so no
// host-internal field reaches the worker.
function dropInternalPluginSandboxConfigKeys(
  config: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (INTERNAL_PLUGIN_SANDBOX_CONFIG_KEYS.has(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

const PLUGIN_SANDBOX_RUNTIME_CONFIG_CACHE_TTL_MS = 15_000;
const MAX_PLUGIN_SANDBOX_RUNTIME_CONFIG_CACHE_ENTRIES = 256;
const PLUGIN_SANDBOX_RUNTIME_CONFIG_MUTATION_TABLES = new Set<unknown>([
  companySecrets,
  companySecretVersions,
  companySecretBindings,
  companySecretProviderConfigs,
  environments,
  environmentCustomImageTemplates,
  plugins,
]);

type CachedPluginSandboxRuntimeConfigEntry = {
  companyId: string;
  config: Record<string, unknown>;
  expiresAtMs: number;
  peerEpoch: number;
};

type PluginSandboxRuntimeConfigCacheState = {
  version: number;
  entries: Map<string, CachedPluginSandboxRuntimeConfigEntry>;
};

let globalPluginSandboxRuntimeConfigPeerEpoch = 0;
const pluginSandboxRuntimeConfigCaches = new WeakMap<object, PluginSandboxRuntimeConfigCacheState>();
const hookedPluginSandboxRuntimeConfigDbs = new WeakSet<object>();

cacheInvalidationBus.subscribe(
  "company_secrets",
  () => {
    globalPluginSandboxRuntimeConfigPeerEpoch += 1;
  },
  { includeLocal: false },
);

function invalidatePluginSandboxRuntimeConfigCacheState(
  cache: PluginSandboxRuntimeConfigCacheState,
  companyId?: string,
): void {
  cache.version += 1;
  if (!companyId) {
    cache.entries.clear();
    return;
  }
  for (const [key, entry] of cache.entries) {
    if (entry.companyId === companyId) cache.entries.delete(key);
  }
}

function getPluginSandboxRuntimeConfigCache(db: Db): PluginSandboxRuntimeConfigCacheState | null {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return null;
  try {
    if (!Object.isExtensible(db)) return null;
    if (typeof (db as { rollback?: unknown }).rollback === "function") return null;
    if (!Object.prototype.hasOwnProperty.call(db, "$client")) return null;
    const candidate = db as unknown as Record<string, unknown>;
    for (const method of ["insert", "update", "delete", "transaction"] as const) {
      const fn = candidate[method];
      if (typeof fn !== "function" || "mock" in fn) return null;
    }
  } catch {
    return null;
  }
  let cache = pluginSandboxRuntimeConfigCaches.get(db);
  if (!cache) {
    cache = { version: 0, entries: new Map() };
    pluginSandboxRuntimeConfigCaches.set(db, cache);
    const cacheRef = cache;
    installDrizzleTableSettlementHooks(db, {
      watchedTables: PLUGIN_SANDBOX_RUNTIME_CONFIG_MUTATION_TABLES,
      hookedDbs: hookedPluginSandboxRuntimeConfigDbs,
      onSettled: (hint) => {
        invalidatePluginSandboxRuntimeConfigCacheState(cacheRef, hint.companyId);
        publishCacheInvalidation({
          scope: "company_secrets",
          ...(hint.companyId ? { companyId: hint.companyId } : {}),
          ...(hint.reason ? { reason: hint.reason } : {}),
        });
      },
    });
  }
  return cache;
}

function stableJsonForCacheKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJsonForCacheKey).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJsonForCacheKey(record[k])}`)
    .join(",")}}`;
}

function buildPluginSandboxRuntimeConfigCacheKey(input: {
  companyId: string;
  environment: Pick<Environment, "id" | "driver" | "config">;
  lease: EnvironmentLease;
  provider: string;
}): string {
  const metadata = input.lease.metadata;
  const metadataProvider = typeof metadata?.provider === "string" ? metadata.provider : null;
  if (metadata && metadataProvider === input.provider) {
    const relevant: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined || INTERNAL_PLUGIN_SANDBOX_CONFIG_KEYS.has(key)) continue;
      relevant[key] = value;
    }
    return `meta\0${input.companyId}\0${input.environment.id}\0${input.provider}\0${stableJsonForCacheKey(relevant)}`;
  }
  return `env\0${input.companyId}\0${input.environment.id}\0${input.provider}\0${input.environment.driver}\0${stableJsonForCacheKey(input.environment.config)}`;
}

function sandboxConfigForLeaseMetadata(config: SandboxEnvironmentConfig): Record<string, unknown> {
  return { ...config };
}

function tryParseCurrentPluginConfig(environment: Environment): PluginEnvironmentConfig | null {
  if (environment.driver !== "plugin") {
    return null;
  }
  try {
    const parsed = parseEnvironmentDriverConfig(environment);
    return parsed.driver === "plugin" ? parsed.config : null;
  } catch {
    return null;
  }
}

function renewCleanupClaim(
  db: Db,
  leaseId: string,
  attemptId: string,
  failure: string,
): ReturnType<typeof setInterval> {
  let renewalInFlight = false;
  const renewal = setInterval(() => {
    if (renewalInFlight) return;
    renewalInFlight = true;
    void db.update(environmentLeases).set({
      metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({
        pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000,
      })}::jsonb`,
    }).where(and(eq(environmentLeases.id, leaseId), eq(environmentLeases.status, "pending_cleanup"),
      sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${attemptId}`,
      sql`${environmentLeases.metadata}->>'pendingCleanupInFlight' = 'true'`,
    )).then(() => {}).catch(() => {
      logger.warn({ leaseId }, failure);
    }).finally(() => { renewalInFlight = false; });
  }, 30_000);
  renewal.unref();
  return renewal;
}

const IN_FLIGHT_CLEANUP_WAIT_BUDGET_MS = 30_000;
const WORKER_READY_CLEANUP_WAIT_BUDGET_MS = 10_000;
const IN_FLIGHT_CLEANUP_POLL_MS = 50;

function hasActivePendingCleanupClaim(metadata: Record<string, unknown> | null | undefined, nowMs: number): boolean {
  if (metadata?.pendingCleanupInFlight !== true) return false;
  const expiresAt = metadata.pendingCleanupLeaseExpiresAtMs;
  return typeof expiresAt === "number" && expiresAt > nowMs;
}

async function tryReclaimDeadPendingCleanupClaim(
  db: Db,
  current: typeof environmentLeases.$inferSelect,
): Promise<boolean> {
  const meta = current.metadata as Record<string, unknown> | null | undefined;
  const activeAttemptId = typeof meta?.pendingCleanupAttemptId === "string" ? meta.pendingCleanupAttemptId : null;
  const rawCtrl = meta?.pendingCleanupController as Record<string, unknown> | undefined;
  const ctrl = readControllerProcess(rawCtrl);
  if (!activeAttemptId || !ctrl || rawCtrl?.attemptId !== activeAttemptId) {
    return false;
  }
  const stamp: LocalOwnerStamp = {
    kind: "local",
    scope: "environment_teardown_claim",
    generation: null,
    host: null,
    processSpace: ctrl.hostHash,
    bootId: ctrl.bootId,
    pid: ctrl.pid,
    processStartedAt: ctrl.processStartedAt,
    processGroupId: null,
    ...(ctrl.deployment ? {
      worker: ctrl.deployment.worker,
      exclusiveVolume: ctrl.deployment.exclusiveVolume,
      volumeId: ctrl.deployment.volumeId,
    } : {}),
    touchedAt: current.updatedAt?.toISOString() ?? null,
  };
  try {
    const proof = await proveOwnerGone(stamp);
    if (proof.verdict !== "gone") return false;
    const result = await settleEnvironmentTeardownClaim(db, {
      recordId: current.id,
      companyId: current.companyId,
      runId: current.heartbeatRunId,
      issueId: current.issueId,
      owner: { kind: "process", stamp },
      updatedAt: current.updatedAt,
    }, { now: new Date(), proof });
    return result.settled;
  } catch {
    return false;
  }
}

async function settlePendingCleanupLease(input: {
  db: Db;
  environmentsSvc: ReturnType<typeof environmentService>;
  companyId: string;
  leaseId: string;
  heartbeatRunId?: string;
  isWorkerReady?: (lease: EnvironmentLease) => Promise<boolean>;
  teardown: (lease: EnvironmentLease) => Promise<unknown>;
  renewalFailureMessage: string;
  inFlightWaitBudgetMs?: number;
}): Promise<{ settled: true } | { settled: false; error?: unknown }> {
  const scopeWhere = and(
    eq(environmentLeases.id, input.leaseId),
    eq(environmentLeases.companyId, input.companyId),
    input.heartbeatRunId !== undefined ? eq(environmentLeases.heartbeatRunId, input.heartbeatRunId) : undefined,
  );
  const [initial] = await input.db.select().from(environmentLeases).where(and(
    scopeWhere,
    eq(environmentLeases.status, "pending_cleanup"),
  ));
  if (!initial) return { settled: true };

  const waitBudget = input.inFlightWaitBudgetMs ?? IN_FLIGHT_CLEANUP_WAIT_BUDGET_MS;
  let currentInitial = initial;
  if (input.isWorkerReady) {
    const workerReadyDeadline = Date.now() + Math.min(waitBudget, WORKER_READY_CLEANUP_WAIT_BUDGET_MS);
    while (!await input.isWorkerReady(toEnvironmentLeaseSnapshot(currentInitial))) {
      if (Date.now() >= workerReadyDeadline) {
        return { settled: false, error: new Error("Pending cleanup plugin worker is unavailable.") };
      }
      await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_CLEANUP_POLL_MS));
      const [refreshed] = await input.db.select().from(environmentLeases).where(scopeWhere);
      if (!refreshed || refreshed.status !== "pending_cleanup") {
        return { settled: true };
      }
      currentInitial = refreshed;
    }
  }

  const attemptId = randomUUID();
  const tryClaim = async () => {
    const nowMs = Date.now();
    const controller = { ...await currentControllerProcess(), attemptId };
    const [claimed] = await writeEnvironmentCleanup(input.db, tx => tx.update(environmentLeases).set({
      metadata: sql`${pendingCleanupMetadataObjectSql()} || ${JSON.stringify({
        pendingCleanupAttemptId: attemptId,
        pendingCleanupInFlight: true,
        pendingCleanupLeaseExpiresAtMs: nowMs + 15 * 60_000,
        pendingCleanupController: controller,
      })}::jsonb`,
      updatedAt: new Date(nowMs),
    }).where(and(
      scopeWhere,
      eq(environmentLeases.status, "pending_cleanup"),
      or(
        sql`coalesce(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') <> 'true'`,
        sql`case when jsonb_typeof(${environmentLeases.metadata}->'pendingCleanupLeaseExpiresAtMs') = 'number'
          then (${environmentLeases.metadata}->>'pendingCleanupLeaseExpiresAtMs')::numeric <= ${nowMs}
          else true end`,
      ),
    )).returning(), { companyId: input.companyId, runId: currentInitial.heartbeatRunId ?? undefined });
    return claimed;
  };

  let claimed = await tryClaim();
  if (!claimed) {
    const waitDeadline = Date.now() + waitBudget;
    while (true) {
      const [current] = await input.db.select().from(environmentLeases).where(scopeWhere);
      if (!current || current.status !== "pending_cleanup") {
        return { settled: true };
      }
      if (!hasActivePendingCleanupClaim(current.metadata, Date.now()) ||
          await tryReclaimDeadPendingCleanupClaim(input.db, current)) {
        claimed = await tryClaim();
        break;
      }
      if (Date.now() >= waitDeadline) {
        return { settled: false, error: new Error("Pending cleanup is still in flight.") };
      }
      await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_CLEANUP_POLL_MS));
    }
    if (!claimed) {
      const [current] = await input.db.select().from(environmentLeases).where(scopeWhere);
      if (!current || current.status !== "pending_cleanup") {
        return { settled: true };
      }
      return { settled: false, error: new Error("Pending cleanup is still in flight.") };
    }
  }

  const renewal = renewCleanupClaim(input.db, claimed.id, attemptId, input.renewalFailureMessage);
  try {
    const claimedLease = toEnvironmentLeaseSnapshot(claimed);
    const receipt = await input.teardown(claimedLease);
    const termination = remoteTerminationReceipt(claimedLease, receipt);
    if (!termination) {
      throw new Error("Pending cleanup teardown did not return a bound termination receipt.");
    }
    const settled = await input.environmentsSvc.releaseLease(claimed.id, "released", {
      expectedPendingCleanupAttemptId: attemptId,
      cleanupStatus: "success",
      remoteExecutionTermination: termination,
    });
    if (!settled) {
      throw new Error("Pending cleanup settlement ownership changed.");
    }
    return { settled: true };
  } catch (error) {
    await writeEnvironmentCleanup(input.db, tx => tx.update(environmentLeases).set({
      cleanupStatus: "failed",
      metadata: sql`${pendingCleanupMetadataObjectSql()} || '{"pendingCleanupInFlight":false,"pendingCleanupLeaseExpiresAtMs":0}'::jsonb`,
      updatedAt: new Date(),
    }).where(and(
      eq(environmentLeases.id, claimed.id),
      eq(environmentLeases.status, "pending_cleanup"),
      sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${attemptId}`,
    )), { companyId: input.companyId, runId: claimed.heartbeatRunId ?? undefined });
    return { settled: false, error };
  } finally {
    clearInterval(renewal);
  }
}

type CachedPluginDriverRecord = NonNullable<
  Awaited<ReturnType<ReturnType<typeof pluginRegistryService>["getByKey"]>>
>;

interface DbPluginDriverCacheState {
  generation: number;
  entries: Map<string, { plugin: CachedPluginDriverRecord; cachedAtMs: number }>;
}

const cachedPluginsByDb = new WeakMap<object, DbPluginDriverCacheState>();
const pluginDriverCacheHookedDbs = new WeakSet<object>();
let pluginDriverCacheGeneration = 0;

cacheInvalidationBus.subscribe("plugins", () => {
  pluginDriverCacheGeneration += 1;
});

function getDbPluginDriverCache(
  db: Db,
): Map<string, { plugin: CachedPluginDriverRecord; cachedAtMs: number }> | null {
  if (
    !db ||
    typeof db !== "object" ||
    typeof (db as { select?: unknown }).select !== "function" ||
    typeof (db as { transaction?: unknown }).transaction !== "function"
  ) {
    return null;
  }
  let state = cachedPluginsByDb.get(db);
  if (!state) {
    state = {
      generation: pluginDriverCacheGeneration,
      entries: new Map(),
    };
    cachedPluginsByDb.set(db, state);
    installDrizzleTableSettlementHooks(db, {
      hookedDbs: pluginDriverCacheHookedDbs,
      watchedTables: new Set([plugins]),
      onSettled: ({ companyId, reason }) => {
        pluginDriverCacheGeneration += 1;
        publishCacheInvalidation(
          {
            scope: "plugins",
            ...(companyId ? { companyId } : {}),
            ...(reason ? { reason } : {}),
          },
          { skipLocalSubscribers: true },
        );
      },
    });
  } else if (state.generation !== pluginDriverCacheGeneration) {
    state.entries.clear();
    state.generation = pluginDriverCacheGeneration;
  }
  return state.entries;
}

function createPluginEnvironmentDriver(
  db: Db,
  workerManager: PluginWorkerManager,
): EnvironmentRuntimeDriver {
  const environmentsSvc = environmentService(db);
  const pluginRegistry = pluginRegistryService(db);

  function pluginDriverCacheIfReal() {
    return !(
      "mock" in (pluginRegistry.getByKey as unknown as Record<string, unknown>)
    )
      ? getDbPluginDriverCache(db)
      : null;
  }

  function peekCachedPluginDriver(config: PluginEnvironmentConfig) {
    const cached = pluginDriverCacheIfReal()?.get(config.pluginKey);
    if (!cached || cached.plugin.status !== "ready") return null;
    const driver = cached.plugin.manifestJson.environmentDrivers?.find(
      (candidate) => candidate.driverKey === config.driverKey,
    );
    if (!driver || !workerManager.isRunning(cached.plugin.id)) return null;
    return { plugin: cached.plugin, driver };
  }

  function assertPluginDriverWorkerRunning(
    plugin: { id: string },
    driverLabel: string,
  ) {
    if (!workerManager.isRunning(plugin.id)) {
      throw new PluginWorkerUnavailableError({
        pluginId: plugin.id,
        workerStatus: workerManager.getWorker(plugin.id)?.status ?? null,
        message: `Plugin environment driver "${driverLabel}" has no running worker.`,
      });
    }
  }

  async function resolvePluginDriver(config: PluginEnvironmentConfig) {
    const cachedPluginsByKey = pluginDriverCacheIfReal();
    const plugin = await pluginRegistry.getByKey(config.pluginKey);
    if (!plugin || plugin.status !== "ready") {
      cachedPluginsByKey?.delete(config.pluginKey);
      throw new Error(`Plugin environment driver "${pluginDriverProviderKey(config)}" is not ready.`);
    }
    if (cachedPluginsByKey) {
      cachedPluginsByKey.set(config.pluginKey, {
        plugin,
        cachedAtMs: Date.now(),
      });
    }
    const driver = plugin.manifestJson.environmentDrivers?.find(
      (candidate) => candidate.driverKey === config.driverKey,
    );
    if (!driver) {
      throw new Error(`Plugin "${config.pluginKey}" does not declare environment driver "${config.driverKey}".`);
    }
    assertPluginDriverWorkerRunning(plugin, pluginDriverProviderKey(config));
    return { plugin, driver };
  }

  async function resolvePluginDriverForRelease(input: { environment: Environment | null; lease: EnvironmentDriverReleaseInput["lease"] }) {
    const metadata = input.lease.metadata ?? {};
    const metadataPluginId = readString(metadata.pluginId);
    const metadataPluginKey = readString(metadata.pluginKey);
    const metadataDriverKey = readString(metadata.driverKey);
    const currentConfig = input.environment ? tryParseCurrentPluginConfig(input.environment) : null;

    if (!metadataPluginId && !metadataPluginKey && !metadataDriverKey) {
      if (!currentConfig) {
        throw new Error(`Expected pinned plugin environment config.`);
      }
      const { plugin } = await resolvePluginDriver(currentConfig);
      return {
        plugin,
        pluginKey: currentConfig.pluginKey,
        driverKey: currentConfig.driverKey,
        driverConfig: currentConfig.driverConfig,
      };
    }

    const plugin = metadataPluginId
      ? await pluginRegistry.getById(metadataPluginId)
      : metadataPluginKey
        ? await pluginRegistry.getByKey(metadataPluginKey)
        : currentConfig
          ? await pluginRegistry.getByKey(currentConfig.pluginKey)
          : null;
    const driverKey = metadataDriverKey ?? currentConfig?.driverKey;
    const pluginKey = metadataPluginKey ?? plugin?.pluginKey ?? currentConfig?.pluginKey ?? "unknown";

    if (!driverKey) {
      throw new Error(`Plugin environment driver "${pluginKey}:unknown" is missing a driver key.`);
    }

    if (!plugin || plugin.status !== "ready") {
      throw new Error(`Plugin environment driver "${pluginKey}:${driverKey}" is not ready.`);
    }
    const declaredDriver = plugin.manifestJson.environmentDrivers?.find(
      (candidate) => candidate.driverKey === driverKey,
    );
    if (!declaredDriver) {
      throw new Error(`Plugin "${plugin.pluginKey}" does not declare environment driver "${driverKey}".`);
    }
    assertPluginDriverWorkerRunning(plugin, `${plugin.pluginKey}:${driverKey}`);

    const currentConfigStillMatches =
      currentConfig?.pluginKey === plugin.pluginKey && currentConfig.driverKey === driverKey;

    return {
      plugin,
      pluginKey: plugin.pluginKey,
      driverKey,
      driverConfig: currentConfigStillMatches ? currentConfig.driverConfig : {},
    };
  }

  async function cleanupPluginRunLease(input: { environment: Environment | null; lease: EnvironmentLease },
    executionStopObserved = false) {
    const settled = await settleDispatchedEnvironmentTask(db, workerManager, input.lease, { executionStopObserved });
    const [current] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.id, input.lease.id),
      eq(environmentLeases.companyId, input.lease.companyId)));
    if (!current || current.providerLeaseId !== input.lease.providerLeaseId) throw new Error("Plugin lease cleanup ownership changed");
    const lease = toEnvironmentLeaseSnapshot(current);
    const { plugin, driverKey, driverConfig } = await resolvePluginDriverForRelease({ ...input, lease });
    const environmentId = input.environment?.id ?? readString(lease.metadata?.environmentId);
    if (!environmentId) throw new Error("Plugin lease cleanup has no saved environment identity");
    const receipt = await workerManager.call(plugin.id, lease.metadata?.pluginLeaseCleanupMethod === "destroy" ? "environmentDestroyLease" : "environmentReleaseLease", {
      driverKey, companyId: lease.companyId, environmentId, issueId: lease.issueId,
      config: driverConfig, providerLeaseId: lease.providerLeaseId, leaseMetadata: lease.metadata ?? undefined,
    });
    const taskStopped = settled !== false ||
      (lease.metadata?.runnerTaskLease === true && lease.metadata?.runnerTaskDispatched !== true && !lease.metadata?.runnerTaskStartup && !lease.metadata?.runnerTaskStartupCleanup);
    return remoteTerminationReceipt(lease, receipt) ? receipt
      : taskStopped ? { providerLeaseId: lease.providerLeaseId, state: "stopped" } : undefined;
  }

  async function releasePluginRunLease(input: EnvironmentDriverReleaseInput, executionStopObserved = false) {
    const scope = and(eq(environmentLeases.id, input.lease.id), eq(environmentLeases.companyId, input.lease.companyId));
    await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || '{"pluginLeaseCleanupMethod":"release"}'::jsonb` }).where(scope);
    let receipt: Awaited<ReturnType<typeof cleanupPluginRunLease>>;
    try {
      receipt = await cleanupPluginRunLease(input, executionStopObserved);
    } catch (error) {
      await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed",
        failureReason: "release_cleanup_failed", releasedAt: new Date(), updatedAt: new Date(),
      }).where(and(scope, inArray(environmentLeases.status, ["active", "retained"]),
        eq(environmentLeases.providerLeaseId, input.lease.providerLeaseId!))),
      { companyId: input.lease.companyId, runId: input.lease.heartbeatRunId ?? undefined });
      const diagnostic = (error as { cleanupDiagnostic?: Record<string, unknown> } | null)?.cleanupDiagnostic;
      const diagnosticReason = typeof diagnostic?.reason === "string" ? diagnostic.reason : null;
      if (
        !(error instanceof PluginRunnerTaskCleanupPendingError) &&
        input.lease.metadata?.runnerTaskLease === true &&
        (!diagnosticReason || isRetryablePluginTaskCleanupReason(diagnosticReason))
      ) {
        throw new PluginRunnerTaskCleanupPendingError({
          message: error instanceof Error ? error.message : String(error),
          cleanupDiagnostic: diagnostic ?? { reason: "release_cleanup_failed" },
        });
      }
      throw error;
    }
    return await environmentsSvc.releaseLease(input.lease.id, input.status, {
      cleanupStatus: "success",
      remoteExecutionTermination: remoteTerminationReceipt(input.lease, receipt),
    });
  }

  const driverApi: EnvironmentRuntimeDriver = {
    driver: "plugin",

    async acquireRunLease(input) {
      const parsed = parseEnvironmentDriverConfig(input.environment);
      if (parsed.driver !== "plugin") {
        throw new Error(`Expected plugin environment config for driver "${input.environment.driver}".`);
      }
      const mayCheckActiveReplay =
        input.adapterType === "paperclip_runner" && Boolean(input.heartbeatRunId) && input.purpose !== "login";
      const mayWarmResume =
        input.adapterType === "paperclip_runner" &&
        parsed.config.runnerLifecycleMode === "warm" &&
        Boolean(input.issueId) &&
        Boolean(input.agentId) &&
        Boolean(input.heartbeatRunId);
      const mayHoldRetainedTask = mayWarmResume || Boolean(input.newRunHarness && input.issueId && input.agentId);
      const mayHavePriorIssueTask = mayHoldRetainedTask ||
        Boolean(input.adapterType === "paperclip_runner" && input.issueId && input.agentId && input.purpose !== "login");
      let slowAcquireAuthorized = false;
      const ensureSlowAcquireAuthorized = async () => {
        if (slowAcquireAuthorized || !input.onBeforeSlowAcquire) return;
        slowAcquireAuthorized = true;
        await input.onBeforeSlowAcquire();
      };
      const canUseCachedPluginForWarmVerify = Boolean(
        mayWarmResume &&
          !input.replacementWorkspaceCreation &&
          !input.executionWorkspaceSettings?.networkEgress &&
          input.purpose !== "login" &&
          typeof environmentsSvc.tryFastRotateAttachedPluginTaskLease === "function",
      );
      const cachedWarmDriver = canUseCachedPluginForWarmVerify
        ? peekCachedPluginDriver(parsed.config)
        : null;
      const pluginFromCache = cachedWarmDriver !== null;
      let preResumedFromFastAttempt: {
        resumed: PluginEnvironmentLease;
        previous: typeof environmentLeases.$inferSelect;
      } | null = null;
      if (
        cachedWarmDriver &&
        input.preloadedPluginLeaseRows &&
        input.issueId &&
        input.agentId &&
        input.heartbeatRunId &&
        input.preloadedPluginLeaseRows.environmentId === input.environment.id &&
        input.preloadedPluginLeaseRows.issueId === input.issueId &&
        input.preloadedPluginLeaseRows.agentId === input.agentId &&
        input.preloadedPluginLeaseRows.driverKey === parsed.config.driverKey &&
        input.preloadedPluginLeaseRows.heartbeatRunId === input.heartbeatRunId &&
        typeof environmentsSvc.tryFastRotateAttachedPluginTaskLease === "function" &&
        typeof environmentsSvc.revertFastRotatedAttachedPluginTaskLease === "function"
      ) {
        const { plugin: cachedPlugin, driver: cachedDriver } = cachedWarmDriver;
        const cachedPerTurnHarness =
          Boolean(input.newRunHarness) &&
          !warmHarnessesForTaskDriver(cachedDriver).includes(input.newRunHarness!);
        const cachedWarm =
          mayWarmResume &&
          !cachedPerTurnHarness &&
          cachedDriver.warmTaskVersion === 1 &&
          workerManager.getWorker(cachedPlugin.id)?.supportedMethods.includes("environmentResumeLease");
        if (cachedWarm) {
          const cachedLifecyclePolicy = {
            mode: "warm" as const,
            idleTimeoutMs: resolvePaperclipRunnerIdleTimeoutMs(
              parsed.config.runnerIdleTimeoutMs,
              resolveDefaultPaperclipRunnerIdleTimeoutMs(),
            ),
          };
          const cachedFingerprint = createHash("sha256")
            .update(
              JSON.stringify([
                parsed.config,
                input.agentId,
                input.runnerTaskProjectIds ?? [],
                ...(input.purpose ? [input.purpose, input.loginCommandKey] : []),
              ]),
            )
            .digest("hex");
          const targetWorkspaceId = input.executionWorkspaceId ?? null;
          const checkReplay = cachedDriver.sessionHandoffVersion === 1 && mayCheckActiveReplay;
          const preloadedActive = checkReplay
            ? input.preloadedPluginLeaseRows.rows.filter(
                (lease) =>
                  lease.status === "active" && lease.heartbeatRunId === input.heartbeatRunId,
              )
            : [];
          const scopedCandidates = input.preloadedPluginLeaseRows.rows.filter(
            (lease) =>
              (lease.status === "retained" || lease.status === "pending_cleanup") &&
              (lease.executionWorkspaceId ?? null) === targetWorkspaceId,
          );
          const preloadedPendingCleanup = scopedCandidates.filter(
            (lease) =>
              lease.status === "pending_cleanup" && lease.metadata?.pluginId === cachedPlugin.id,
          );
          const preloadedRetained = scopedCandidates.filter(
            (lease) =>
              lease.status === "retained" && lease.metadata?.pluginId === cachedPlugin.id,
          );
          const candidate = preloadedRetained.length === 1 ? preloadedRetained[0] : undefined;
          const candidateSessionId = (
            candidate?.metadata?.runnerTaskIdentity as { sessionId?: unknown } | undefined
          )?.sessionId;
          const candidateAccountIdentity = candidate?.metadata?.runnerTaskAccountIdentity;
          const candidateFreshPortableSession =
            cachedDriver.sessionHandoffVersion === 1 &&
            input.runnerTaskResumeSessionId !== undefined &&
            (input.runnerTaskResumeSessionId === null ||
              input.runnerTaskResumeSessionId !== candidateSessionId);
          const candidateHandoff =
            !candidateFreshPortableSession &&
            cachedDriver.sessionHandoffVersion === 1 &&
            Boolean(candidate?.providerLeaseId) &&
            candidate?.metadata?.runnerTaskFingerprint === cachedFingerprint &&
            typeof candidateAccountIdentity === "string" &&
            candidateAccountIdentity.trim().length > 0 &&
            typeof (
              candidate?.metadata?.providerMetadata as { ownershipGeneration?: unknown } | undefined
            )?.ownershipGeneration === "string";
          if (
            preloadedActive.length === 0 &&
            preloadedPendingCleanup.length === 0 &&
            candidate?.providerLeaseId &&
            hasAttachedTaskRunner(candidate.providerLeaseId) &&
            !candidateFreshPortableSession &&
            !candidateHandoff &&
            candidate.metadata?.runnerTaskFingerprint === cachedFingerprint
          ) {
            const candidateProviderLeaseId = candidate.providerLeaseId;
            const pluginUpdatedAtIso =
              cachedPlugin.updatedAt instanceof Date
                ? cachedPlugin.updatedAt.toISOString()
                : typeof cachedPlugin.updatedAt === "string"
                  ? new Date(cachedPlugin.updatedAt).toISOString()
                  : undefined;
            // Atomically fence Postgres run ownership + controller_boot_id + retained
            // lease status/fingerprint BEFORE running environmentResumeLease RPC.
            const fastAcquired = await measureRunPhase("environment.acquire.db_record", () =>
              environmentsSvc.tryFastRotateAttachedPluginTaskLease({
                companyId: input.companyId,
                environmentId: input.environment.id,
                executionWorkspaceId: targetWorkspaceId,
                issueId: input.issueId!,
                heartbeatRunId: input.heartbeatRunId!,
                agentId: input.agentId!,
                pluginId: cachedPlugin.id,
                ...(pluginUpdatedAtIso
                  ? { expectedPluginUpdatedAtIso: pluginUpdatedAtIso }
                  : {}),
                driverKey: parsed.config.driverKey,
                provider: `plugin:${parsed.config.pluginKey}:${parsed.config.driverKey}`,
                expectedProviderLeaseId: candidateProviderLeaseId,
                expectedFingerprint: cachedFingerprint,
                checkSessionHandoff: cachedDriver.sessionHandoffVersion === 1,
                assertCompanyBinding: input.assertCompanyBinding === true,
                runnerTaskResumeSessionId: input.runnerTaskResumeSessionId,
                overlayMetadata: {
                  runnerTaskLifecyclePolicy: cachedLifecyclePolicy,
                  runnerTaskFingerprint: cachedFingerprint,
                  runnerTaskRequestedExpiresAt:
                    requestedExpiresAtParam(input.requestedExpiresAt) ?? null,
                  runnerTaskProjectIds: [...(input.runnerTaskProjectIds ?? [])],
                  remoteCwd: ".",
                  agentId: input.agentId!,
                  environmentId: input.environment.id,
                  ...(cachedDriver.supportsTasks === true ? { runnerTaskLease: true } : {}),
                  driver: input.environment.driver,
                  executionWorkspaceMode: input.executionWorkspaceMode,
                  pluginId: cachedPlugin.id,
                  pluginKey: parsed.config.pluginKey,
                  driverKey: parsed.config.driverKey,
                  ...(input.purpose
                    ? { purpose: input.purpose, loginCommandKey: input.loginCommandKey }
                    : {}),
                },
              }),
            );
            if (fastAcquired) {
              const [resumeRpcResult] = await Promise.allSettled([
                measureRunPhase("environment.acquire.resume_rpc", () =>
                  workerManager.call(cachedPlugin.id, "environmentResumeLease", {
                    driverKey: parsed.config.driverKey,
                    companyId: input.companyId,
                    environmentId: input.environment.id,
                    issueId: input.issueId,
                    config: parsed.config.driverConfig,
                    runId: input.heartbeatRunId!,
                    providerLeaseId: candidateProviderLeaseId,
                    leaseMetadata: hasAttachedTaskRunner(candidateProviderLeaseId)
                      ? { ...candidate.metadata, runnerTaskAttached: true }
                      : (candidate.metadata ?? undefined),
                  }),
                ),
                input.onWarmAttachedResumeRpc
                  ? input.onWarmAttachedResumeRpc()
                  : Promise.resolve(),
              ]);
              if (resumeRpcResult.status === "rejected") {
                await environmentsSvc
                  .revertFastRotatedAttachedPluginTaskLease({
                    companyId: input.companyId,
                    heartbeatRunId: input.heartbeatRunId!,
                    fastLeaseId: fastAcquired.id,
                    previousLeaseId: candidate.id,
                  })
                  .catch((revertErr) => {
                    logger.warn(
                      { err: revertErr, runId: input.heartbeatRunId, leaseId: fastAcquired.id },
                      "failed to revert speculative warm plugin lease rotation after resume failure",
                    );
                    return false;
                  });
                throw resumeRpcResult.reason;
              }
              const fastResumed = resumeRpcResult.value as PluginEnvironmentLease | undefined;
              if (fastResumed?.providerLeaseId === candidateProviderLeaseId) {
                const attestedExpiresAt = providerAttestedLeaseExpiry(
                  input.requestedExpiresAt,
                  parseExpiresAt(fastResumed.expiresAt),
                );
                const nextProviderMetadata = fastResumed.metadata ?? {};
                const prevExpiresMs = fastAcquired.expiresAt
                  ? new Date(fastAcquired.expiresAt).getTime()
                  : null;
                const nextExpiresMs =
                  attestedExpiresAt !== undefined
                    ? attestedExpiresAt
                      ? attestedExpiresAt.getTime()
                      : null
                    : prevExpiresMs;
                const prevProviderMetadata =
                  fastAcquired.metadata?.providerMetadata &&
                  typeof fastAcquired.metadata.providerMetadata === "object" &&
                  !Array.isArray(fastAcquired.metadata.providerMetadata)
                    ? (fastAcquired.metadata.providerMetadata as Record<string, unknown>)
                    : {};
                let committedLease = fastAcquired;
                if (
                  prevExpiresMs !== nextExpiresMs ||
                  !jsonRecordValuesEqual(prevProviderMetadata, nextProviderMetadata)
                ) {
                  const synced =
                    await environmentsSvc.syncFastRotatedAttachedPluginTaskLeaseResume?.({
                      companyId: input.companyId,
                      heartbeatRunId: input.heartbeatRunId!,
                      leaseId: fastAcquired.id,
                      expiresAt: attestedExpiresAt,
                      providerMetadata: nextProviderMetadata,
                    });
                  if (!synced) {
                    throw new Error("Active warm plugin task lease changed during resume");
                  }
                  committedLease = synced;
                }
                if (
                  cachedDriver.supportsTasks === true &&
                  cachedPlugin.status === "ready" &&
                  cachedPlugin.manifestJson.capabilities.includes("environment.drivers.register")
                ) {
                  rememberVerifiedTaskSupportLease(db, committedLease.id);
                }
                return committedLease;
              }
              const reverted = await environmentsSvc.revertFastRotatedAttachedPluginTaskLease({
                companyId: input.companyId,
                heartbeatRunId: input.heartbeatRunId!,
                fastLeaseId: fastAcquired.id,
                previousLeaseId: candidate.id,
              });
              await ensureSlowAcquireAuthorized();
              if (!reverted) {
                throw new Error("Active warm plugin task lease changed during resume");
              }
              if (!fastResumed?.providerLeaseId) {
                await releasePluginRunLease(
                  {
                    environment: input.environment,
                    lease: toEnvironmentLeaseSnapshot(candidate),
                    status: "released",
                  },
                  true,
                );
              } else {
                preResumedFromFastAttempt = { resumed: fastResumed, previous: candidate };
              }
            } else if (pluginFromCache) {
              pluginDriverCacheIfReal()?.delete(parsed.config.pluginKey);
            }
          }
        }
      }
      const { plugin, driver, rawActive, rawCandidates } = await measureRunPhase("environment.acquire.config", async () => {
        const shouldVerifyRunOwnedInline = Boolean(
          input.onBeforeSlowAcquire &&
            input.heartbeatRunId &&
            typeof (db as { execute?: unknown }).execute === "function",
        );
        const [driverResult, activeResult, candidatesResult, runOwnedResult] = await Promise.allSettled([
          cachedWarmDriver ? Promise.resolve(cachedWarmDriver) : resolvePluginDriver(parsed.config),
          mayCheckActiveReplay
            ? db.select().from(environmentLeases).where(and(
                eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.environmentId, input.environment.id),
                eq(environmentLeases.heartbeatRunId, input.heartbeatRunId!), eq(environmentLeases.status, "active"),
              )).limit(2)
            : Promise.resolve([]),
          mayHavePriorIssueTask
            ? db.select().from(environmentLeases).where(and(
                eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.environmentId, input.environment.id),
                inArray(environmentLeases.status, ["retained", "pending_cleanup"]), eq(environmentLeases.issueId, input.issueId!),
                sql`${environmentLeases.executionWorkspaceId} IS NOT DISTINCT FROM ${input.executionWorkspaceId ?? null}::uuid`,
                sql`${environmentLeases.metadata}->>'agentId' = ${input.agentId!}`,
                sql`${environmentLeases.metadata}->>'driverKey' = ${parsed.config.driverKey}`,
                sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null`,
              ))
            : Promise.resolve([]),
          shouldVerifyRunOwnedInline
            ? db
                .execute<{ owned: boolean }>(sql`
                  SELECT EXISTS (
                    SELECT 1 FROM ${heartbeatRuns} hr
                    WHERE hr.id = ${input.heartbeatRunId!}::uuid
                      AND hr.company_id = ${input.companyId}::uuid
                      AND hr.status = 'running'
                      AND (hr.result_json -> 'startupCancellation') IS NULL
                      AND (
                        hr.runtime_mode = 'native'
                        OR hr.controller_boot_id IS NULL
                        OR (
                          hr.controller_boot_id = ${legacyControllerBootId}::uuid
                          AND hr.controller_lease_expires_at > clock_timestamp()
                        )
                      )
                  ) AS owned
                `)
                .then((rows) => {
                  const list = Array.isArray(rows)
                    ? rows
                    : ((rows as { rows?: typeof rows }).rows ?? []);
                  return list[0]?.owned === true;
                })
            : Promise.resolve(!input.onBeforeSlowAcquire),
        ]);
        if (runOwnedResult.status === "rejected") throw runOwnedResult.reason;
        if (!runOwnedResult.value) {
          await ensureSlowAcquireAuthorized();
        }
        if (driverResult.status === "rejected") throw driverResult.reason;
        if (activeResult.status === "rejected") throw activeResult.reason;
        if (candidatesResult.status === "rejected") throw candidatesResult.reason;
        return {
          ...driverResult.value,
          rawActive: activeResult.value,
          rawCandidates: candidatesResult.value,
        };
      });
      const rpcTimeoutMs = resolvePluginSandboxRpcTimeoutMs(
        parsed.config.driverConfig,
        driver.defaultAcquireTimeoutMs,
      );
      const timeoutOverride: [number?] = rpcTimeoutMs === undefined ? [] : [rpcTimeoutMs];
      const perTurnHarness = Boolean(input.newRunHarness) && !warmHarnessesForTaskDriver(driver).includes(input.newRunHarness!);
      const warm = mayWarmResume && !perTurnHarness &&
        driver.warmTaskVersion === 1 &&
        workerManager.getWorker(plugin.id)?.supportedMethods.includes("environmentResumeLease");
      const lifecyclePolicy = warm
        ? { mode: "warm", idleTimeoutMs: resolvePaperclipRunnerIdleTimeoutMs(parsed.config.runnerIdleTimeoutMs, resolveDefaultPaperclipRunnerIdleTimeoutMs()) }
        : { mode: "per_turn", idleTimeoutMs: null };
      const fingerprint = createHash("sha256").update(JSON.stringify([parsed.config, input.agentId, input.runnerTaskProjectIds ?? [], ...(input.purpose ? [input.purpose, input.loginCommandKey] : [])])).digest("hex");
      const checkActiveReplay = driver.sessionHandoffVersion === 1 && mayCheckActiveReplay;
      const active = checkActiveReplay ? rawActive : [];
      const pendingCleanup = rawCandidates.filter(
        (lease) => lease.status === "pending_cleanup" && lease.metadata?.pluginId === plugin.id,
      );
      if (pendingCleanup.length > 0) {
        await ensureSlowAcquireAuthorized();
        // Never allocate a replacement plugin Runner task while a prior lease
        // for the same task scope is still in pending_cleanup. Settle any
        // retryable pending_cleanup lease inline before failing the run.
        for (const pending of pendingCleanup) {
          const diagnostic = (pending.metadata?.runnerTaskCleanupDiagnostic ?? {
            reason: pending.failureReason ?? "pending_cleanup",
          }) as Record<string, unknown>;
          const reason = typeof diagnostic.reason === "string" ? diagnostic.reason : "pending_cleanup";
          const taskError = readPluginTaskError({ pluginTaskError: diagnostic.pluginTaskError });
          if (!isRetryablePluginTaskCleanupReason(reason) || isNonRetryablePluginTaskError(taskError)) {
            throw pluginRunnerTaskCleanupError({
              message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
              reason,
              cleanupDiagnostic: diagnostic,
              ...(taskError ? { pluginTaskError: taskError as unknown as Record<string, unknown> } : {}),
            });
          }
          const outcome = await settlePendingCleanupLease({
            db,
            environmentsSvc,
            companyId: input.companyId,
            leaseId: pending.id,
            isWorkerReady: (lease) => driverApi.isPendingCleanupWorkerReady!({ environment: input.environment, lease }),
            teardown: async (lease) => {
              if (!(await allowLegacyShutdownWorkspaceCleanup(db, lease))) {
                throw new Error("Shutdown workspace settlement is still pending.");
              }
              if (!hasStopOnlyCleanup(lease) && await abandonedWorkspaceFilesHeldOnLease(db, lease)) {
                throw new Error("Unsaved files from an abandoned workspace are held on this sandbox; destructive cleanup is forbidden.");
              }
              return cleanupPluginRunLease({ environment: input.environment, lease });
            },
            renewalFailureMessage: "inline pending cleanup ownership renewal failed",
          });
          if (!outcome.settled) {
            const [latest] = await db.select().from(environmentLeases).where(and(
              eq(environmentLeases.id, pending.id),
              eq(environmentLeases.companyId, input.companyId),
            ));
            if (latest && latest.status === "pending_cleanup") {
              const latestDiagnostic = (latest.metadata?.runnerTaskCleanupDiagnostic ?? diagnostic) as Record<string, unknown>;
              const latestReason = typeof latestDiagnostic.reason === "string" ? latestDiagnostic.reason : reason;
              const latestTaskError = readPluginTaskError({ pluginTaskError: latestDiagnostic.pluginTaskError });
              throw pluginRunnerTaskCleanupError({
                message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
                reason: latestReason,
                cleanupDiagnostic: latestDiagnostic,
                ...(latestTaskError ? { pluginTaskError: latestTaskError as unknown as Record<string, unknown> } : {}),
              });
            }
          }
        }
      }
      const candidates = warm || perTurnHarness
        ? rawCandidates.filter((lease) => lease.status === "retained" && lease.metadata?.pluginId === plugin.id)
        : [];
      if (checkActiveReplay && active.length > 0) {
        await ensureSlowAcquireAuthorized();
        const lease = active[0]!;
        if (active.length !== 1 || !lease.providerLeaseId || lease.releasedAt || lease.cleanupStatus ||
            lease.expiresAt && lease.expiresAt.getTime() <= Date.now() ||
            lease.issueId !== input.issueId || lease.executionWorkspaceId !== (input.executionWorkspaceId ?? null) ||
            lease.metadata?.runnerTaskLease !== true || lease.metadata?.runnerTaskRetiring === true ||
            lease.metadata?.pluginId !== plugin.id || lease.metadata?.driverKey !== parsed.config.driverKey ||
            lease.metadata?.runnerTaskFingerprint !== fingerprint) throw new Error("Active plugin task placement changed");
        return toEnvironmentLeaseSnapshot(lease);
      }
      if (perTurnHarness) {
        if (candidates.length > 0) {
          await ensureSlowAcquireAuthorized();
        }
        // A task kept warm before its harness became per-turn here must stop first;
        // the next run resumes its saved session or hands the conversation over.
        for (const retained of candidates) {
          await this.releaseRunLease({ environment: input.environment, lease: toEnvironmentLeaseSnapshot(retained), status: "released" });
        }
      } else if (candidates.length > 1) throw new Error("Ambiguous retained plugin task ownership");
      const previous = perTurnHarness ? undefined : candidates[0];
      const previousSessionId = (previous?.metadata?.runnerTaskIdentity as { sessionId?: unknown } | undefined)?.sessionId;
      const previousAccountIdentity = previous?.metadata?.runnerTaskAccountIdentity;
      const freshPortableSession = driver.sessionHandoffVersion === 1 && input.runnerTaskResumeSessionId !== undefined &&
        (input.runnerTaskResumeSessionId === null || input.runnerTaskResumeSessionId !== previousSessionId);
      const handoffPrevious = !freshPortableSession && driver.sessionHandoffVersion === 1 && previous?.providerLeaseId &&
        previous.metadata?.runnerTaskFingerprint === fingerprint &&
        typeof previousAccountIdentity === "string" && previousAccountIdentity.trim().length > 0 &&
        typeof (previous.metadata?.providerMetadata as { ownershipGeneration?: unknown } | undefined)?.ownershipGeneration === "string"
        ? previous : undefined;
      let resumed: PluginEnvironmentLease | undefined =
        preResumedFromFastAttempt && previous?.id === preResumedFromFastAttempt.previous.id
          ? preResumedFromFastAttempt.resumed
          : undefined;
      if (!handoffPrevious && previous?.providerLeaseId &&
          (freshPortableSession || previous.metadata?.runnerTaskFingerprint !== fingerprint)) {
        await ensureSlowAcquireAuthorized();
        // A fresh logical session or changed mount scope must retire the old process before provisioning.
        await this.releaseRunLease({environment:input.environment,lease:toEnvironmentLeaseSnapshot(previous),status:"released"});
      } else if (!resumed && !handoffPrevious && previous?.providerLeaseId) {
        // Resume only inspects the exact computer; an unavailable reply must not create a replacement.
        const previousProviderLeaseId = previous.providerLeaseId;
        const willAttemptFastAttachedRotate = Boolean(
          hasAttachedTaskRunner(previousProviderLeaseId) &&
            warm &&
            !input.replacementWorkspaceCreation &&
            !input.executionWorkspaceSettings?.networkEgress &&
            input.purpose !== "login" &&
            input.issueId &&
            input.agentId &&
            input.heartbeatRunId &&
            typeof environmentsSvc.tryFastRotateAttachedPluginTaskLease === "function",
        );
        if (!willAttemptFastAttachedRotate) {
          await ensureSlowAcquireAuthorized();
        }
        const [resumeRpcResult] = await Promise.allSettled([
          measureRunPhase("environment.acquire.resume_rpc", () =>
            workerManager.call(plugin.id, "environmentResumeLease", {
              driverKey: parsed.config.driverKey, companyId: input.companyId, environmentId: input.environment.id,
              issueId: input.issueId, config: parsed.config.driverConfig, runId: input.heartbeatRunId!,
              providerLeaseId: previousProviderLeaseId, leaseMetadata: hasAttachedTaskRunner(previousProviderLeaseId)
                ? { ...previous.metadata, runnerTaskAttached: true } : previous.metadata ?? undefined,
            }),
          ),
          willAttemptFastAttachedRotate && input.onWarmAttachedResumeRpc
            ? input.onWarmAttachedResumeRpc()
            : Promise.resolve(),
        ]);
        if (resumeRpcResult.status === "rejected") throw resumeRpcResult.reason;
        resumed = resumeRpcResult.value as PluginEnvironmentLease | undefined;
        if (!resumed?.providerLeaseId) {
          await ensureSlowAcquireAuthorized();
          await releasePluginRunLease({ environment: input.environment, lease: toEnvironmentLeaseSnapshot(previous), status: "released" }, true);
          resumed = undefined;
        }
      }
      if (!resumed) {
        await ensureSlowAcquireAuthorized();
        if (pluginFromCache) {
          await resolvePluginDriver(parsed.config);
        }
      }
      const canClaimStandby = Boolean(
        !resumed &&
        !handoffPrevious &&
        !input.executionWorkspaceSettings?.networkEgress &&
        !input.requestedExpiresAt &&
        !input.replacementWorkspaceCreation &&
        input.adapterType === "paperclip_runner" &&
        input.purpose !== "login" &&
        input.heartbeatRunId &&
        input.agentId &&
        input.actingUserId,
      );
      const claimedStandby = canClaimStandby
        ? defaultPrewarmStandbyLeaseRegistry.claim(
            buildPrewarmStandbyLeaseKey({
              companyId: input.companyId,
              agentId: input.agentId!,
              environmentId: input.environment.id,
              pluginId: plugin.id,
              driverKey: parsed.config.driverKey,
              driverConfig: parsed.config.driverConfig,
              runnerIdleTimeoutMs: parsed.config.runnerIdleTimeoutMs,
              lifecycleMode: lifecyclePolicy.mode === "warm" ? "warm" : "per_turn",
              workerProcessToken: workerManager.getWorker(plugin.id)?.processToken ?? null,
            }),
            { actingUserId: input.actingUserId },
          )
        : null;
      const providerLease = resumed ?? claimedStandby?.providerLease ?? await createOwnedSandbox(db, {
        companyId: input.companyId, environmentId: input.environment.id, heartbeatRunId: input.heartbeatRunId,
        issueId: input.issueId, executionWorkspaceId: input.executionWorkspaceId,
        provider: `plugin:${parsed.config.pluginKey}:${parsed.config.driverKey}`, pluginId: plugin.id, driverKey: parsed.config.driverKey,
        config: {}, timeoutMs: rpcTimeoutMs,
        requestKey: input.replacementWorkspaceCreation && input.replacementWorkspaceCreation === input.executionWorkspaceId
          ? `${fingerprint}:${input.executionWorkspaceId}` : fingerprint,
        metadata: { driver: "plugin", pluginId: plugin.id, pluginKey: parsed.config.pluginKey, driverKey: parsed.config.driverKey,
          ...(input.purpose ? { purpose: input.purpose, loginCommandKey: input.loginCommandKey } : {}) },
      }, identity => measureRunPhase("environment.acquire.create_rpc", () => workerManager.call(plugin.id, "environmentAcquireLease", {
        driverKey: parsed.config.driverKey,
        companyId: input.companyId,
        environmentId: input.environment.id,
        issueId: input.issueId,
        config: parsed.config.driverConfig,
        runId: identity.runId,
        creationOperationId: identity.id,
        ...(input.purpose ? { purpose: input.purpose, loginCommandKey: input.loginCommandKey } : {}),
        workspaceMode: input.executionWorkspaceMode ?? undefined,
        agentId: input.agentId ?? undefined,
        executionWorkspaceId: input.executionWorkspaceId ?? undefined,
        adapterType: input.adapterType ?? undefined,
        executionWorkspaceSettings: input.executionWorkspaceSettings,
        ...(lifecyclePolicy.mode === "warm" ? { runnerLifecyclePolicy: lifecyclePolicy } : {}),
        // Forward a caller deadline so the provider configures a provider-side
        // expiry at or before it and returns the real provider expiry.
        ...(requestedExpiresAtParam(input.requestedExpiresAt) !== undefined
          ? { requestedExpiresAt: requestedExpiresAtParam(input.requestedExpiresAt) }
          : {}),
      } as PluginEnvironmentAcquireLeaseParams, ...timeoutOverride)));

      try {
        // After environmentResumeLease transfers claimant ownership in the plugin,
        // commit the attached warm lease rotation in one atomic CTE when preconditions hold.
        if (
          resumed &&
          previous &&
          previous.providerLeaseId &&
          resumed.providerLeaseId === previous.providerLeaseId &&
          hasAttachedTaskRunner(previous.providerLeaseId) &&
          warm &&
          !handoffPrevious &&
          !input.replacementWorkspaceCreation &&
          !input.executionWorkspaceSettings?.networkEgress &&
          input.purpose !== "login" &&
          input.issueId &&
          input.agentId &&
          input.heartbeatRunId &&
          typeof environmentsSvc.tryFastRotateAttachedPluginTaskLease === "function"
        ) {
          const pluginUpdatedAtIso =
            plugin.updatedAt instanceof Date
              ? plugin.updatedAt.toISOString()
              : typeof plugin.updatedAt === "string"
                ? new Date(plugin.updatedAt).toISOString()
                : undefined;
          const fastAcquired = await measureRunPhase("environment.acquire.db_record", () =>
            environmentsSvc.tryFastRotateAttachedPluginTaskLease({
              companyId: input.companyId,
              environmentId: input.environment.id,
              executionWorkspaceId: input.executionWorkspaceId ?? null,
              issueId: input.issueId!,
              heartbeatRunId: input.heartbeatRunId!,
              agentId: input.agentId!,
              pluginId: plugin.id,
              ...(pluginFromCache && pluginUpdatedAtIso
                ? { expectedPluginUpdatedAtIso: pluginUpdatedAtIso }
                : {}),
              driverKey: parsed.config.driverKey,
              provider: `plugin:${parsed.config.pluginKey}:${parsed.config.driverKey}`,
              expectedProviderLeaseId: previous.providerLeaseId!,
              expectedFingerprint: fingerprint,
              checkSessionHandoff: driver.sessionHandoffVersion === 1,
              assertCompanyBinding: input.assertCompanyBinding === true,
              runnerTaskResumeSessionId: input.runnerTaskResumeSessionId,
              providerMetadata: resumed.metadata ?? {},
              expiresAt: providerAttestedLeaseExpiry(input.requestedExpiresAt, parseExpiresAt(resumed.expiresAt)),
              overlayMetadata: {
                runnerTaskLifecyclePolicy: lifecyclePolicy,
                runnerTaskFingerprint: fingerprint,
                runnerTaskRequestedExpiresAt: requestedExpiresAtParam(input.requestedExpiresAt) ?? null,
                runnerTaskProjectIds: [...(input.runnerTaskProjectIds ?? [])],
                remoteCwd: ".",
                agentId: input.agentId!,
                environmentId: input.environment.id,
                ...(driver.supportsTasks === true ? { runnerTaskLease: true } : {}),
                driver: input.environment.driver,
                executionWorkspaceMode: input.executionWorkspaceMode,
                pluginId: plugin.id,
                pluginKey: parsed.config.pluginKey,
                driverKey: parsed.config.driverKey,
                ...(input.purpose ? { purpose: input.purpose, loginCommandKey: input.loginCommandKey } : {}),
              },
            }),
          );
          if (fastAcquired) {
            if (
              driver.supportsTasks === true &&
              plugin.status === "ready" &&
              plugin.manifestJson.capabilities.includes("environment.drivers.register")
            ) {
              rememberVerifiedTaskSupportLease(db, fastAcquired.id);
            }
            return fastAcquired;
          }
          if (pluginFromCache) {
            pluginDriverCacheIfReal()?.delete(parsed.config.pluginKey);
            await resolvePluginDriver(parsed.config);
          }
        }
        await ensureSlowAcquireAuthorized();
        const acquired = await measureRunPhase("environment.acquire.db_record", () => environmentsSvc.acquireLease({
          creationOperationId: resumed || claimedStandby ? undefined : providerLease.metadata?.creationOperationId as string | undefined,
          assertCompanyBinding: claimedStandby ? true : input.assertCompanyBinding,
          companyId: input.companyId,
          environmentId: input.environment.id,
          executionWorkspaceId: input.executionWorkspaceId,
          issueId: input.issueId,
          heartbeatRunId: input.heartbeatRunId,
          leasePolicy: warm ? "reuse_by_environment" : "ephemeral",
          ...(resumed && previous
            ? {
                replacesReusableLeaseId: previous.id,
                replacesReusableLeasePreviousRunId: previous.heartbeatRunId,
              }
            : {}),
          provider: `plugin:${parsed.config.pluginKey}:${parsed.config.driverKey}`,
          providerLeaseId: providerLease.providerLeaseId,
          expiresAt: providerAttestedLeaseExpiry(input.requestedExpiresAt, parseExpiresAt(providerLease.expiresAt)),
          metadata: {
            ...(resumed && previous
              ? { ...withoutPortableTaskHandoff(previous.metadata), runnerTaskReused: true, runnerTaskPreviousLeaseId: previous.id }
              : {}),
            ...(claimedStandby ? { prewarmStandbyClaimed: true } : {}),
            runnerTaskLifecyclePolicy: lifecyclePolicy, runnerTaskFingerprint: fingerprint,
            runnerTaskRequestedExpiresAt:requestedExpiresAtParam(input.requestedExpiresAt) ?? null,
            ...(warm ? {runnerTaskProjectIds:[...input.runnerTaskProjectIds ?? []]} : {}),remoteCwd:".",
            ...(input.agentId ? { agentId: input.agentId } : {}),
            providerMetadata: providerLease.metadata ?? {},
            ...(handoffPrevious ? { portableTaskPreviousLeaseId: handoffPrevious.id } : {}),
            ...(input.purpose ? { purpose: input.purpose, loginCommandKey: input.loginCommandKey } : {}),
            environmentId: input.environment.id,
            ...(input.purpose !== "login" && input.adapterType === "paperclip_runner" && driver.supportsTasks === true ? { runnerTaskLease: true } : {}),
            driver: input.environment.driver,
            executionWorkspaceMode: input.executionWorkspaceMode,
            pluginId: plugin.id,
            pluginKey: parsed.config.pluginKey,
            driverKey: parsed.config.driverKey,
          },
        }));
        if (
          driver.supportsTasks === true &&
          plugin.status === "ready" &&
          plugin.manifestJson.capabilities.includes("environment.drivers.register")
        ) {
          rememberVerifiedTaskSupportLease(db, acquired.id);
        }
        return acquired;
      } catch (err) {
        if (claimedStandby?.providerLease.providerLeaseId) {
          defaultPrewarmStandbyLeaseRegistry.recordPersistFailed(claimedStandby);
          await releaseStandbyPluginEnvironmentLease({
            workerManager,
            pluginId: plugin.id,
            companyId: input.companyId,
            environmentId: input.environment.id,
            config: parsed.config,
            providerLeaseId: claimedStandby.providerLease.providerLeaseId,
            leaseMetadata: claimedStandby.providerLease.metadata,
          });
        }
        throw err;
      }
    },

    releaseRunLease(input) {
      return releasePluginRunLease(input);
    },

    async resumeRunLease(input) {
      if (!input.lease.providerLeaseId) {
        throw new Error(`Plugin environment lease "${input.lease.id}" does not have a provider lease id to resume.`);
      }
      const { pluginKey, driverKey, driverConfig } = await resolvePluginDriverForRelease(input);
      return await resumePluginEnvironmentLease({
        db,
        workerManager,
        companyId: input.lease.companyId,
        environmentId: input.environment.id,
        issueId: input.lease.issueId,
        config: {
          pluginKey,
          driverKey,
          driverConfig,
        },
        providerLeaseId: input.lease.providerLeaseId,
        leaseMetadata: input.lease.metadata ?? undefined,
        ...(input.requestedCwd !== undefined ? { requestedCwd: input.requestedCwd } : {}),
      });
    },

    async destroyRunLease(input) {
      await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || '{"pluginLeaseCleanupMethod":"destroy"}'::jsonb` }).where(and(eq(environmentLeases.id, input.lease.id), eq(environmentLeases.companyId, input.lease.companyId)));
      const taskStopped = await settleDispatchedEnvironmentTask(db, workerManager, input.lease) ||
        (input.lease.metadata?.runnerTaskLease === true && input.lease.metadata?.runnerTaskDispatched !== true && !input.lease.metadata?.runnerTaskStartup && !input.lease.metadata?.runnerTaskStartupCleanup);
      const { pluginKey, driverKey, driverConfig } = await resolvePluginDriverForRelease(input);
      await destroyPluginEnvironmentLease({
        db,
        workerManager,
        companyId: input.lease.companyId,
        environmentId: input.environment.id,
        issueId: input.lease.issueId,
        config: {
          pluginKey,
          driverKey,
          driverConfig,
        },
        providerLeaseId: input.lease.providerLeaseId,
        leaseMetadata: input.lease.metadata ?? undefined,
      });
      return await environmentsSvc.releaseLease(input.lease.id, "failed", {
        failureReason: input.failureReason ?? "lease_destroyed",
        cleanupStatus: "success",
        ...(input.lease.status === "pending_cleanup" && typeof input.lease.metadata?.pendingCleanupAttemptId === "string"
          ? { expectedPendingCleanupAttemptId: input.lease.metadata.pendingCleanupAttemptId } : {}),
        ...(taskStopped ? { remoteExecutionTermination: remoteTerminationReceipt(input.lease,
          { providerLeaseId: input.lease.providerLeaseId, state: "stopped" }) } : {}),
      });
    },

    async isPendingCleanupWorkerReady(input) {
      try {
        const { plugin } = await resolvePluginDriverForRelease(input);
        const methods = workerManager.getWorker(plugin.id)?.supportedMethods ?? [];
        return methods.includes(input.lease.metadata?.pluginLeaseCleanupMethod === "destroy" ? "environmentDestroyLease" : "environmentReleaseLease") &&
          (input.lease.metadata?.runnerTaskDispatched !== true || methods.includes("environmentTask"));
      } catch { return false; }
    },

    retryPendingSandboxTeardown: cleanupPluginRunLease,

    async realizeWorkspace(input) {
      const { plugin, pluginKey, driverKey, driverConfig } = await resolvePluginDriverForRelease({
        environment: input.environment,
        lease: input.lease,
      });
      return await realizePluginEnvironmentWorkspace({
        db,
        workerManager,
        pluginId: plugin.id,
        config: {
          pluginKey,
          driverKey,
          driverConfig,
        },
        params: {
          driverKey,
          companyId: input.lease.companyId,
          environmentId: input.environment.id,
          issueId: input.lease.issueId,
          config: driverConfig,
          lease: {
            providerLeaseId: input.lease.providerLeaseId,
            metadata: input.lease.metadata ?? undefined,
            expiresAt: input.lease.expiresAt?.toISOString() ?? null,
          },
          workspace: input.workspace,
        },
      });
    },

    async execute(input) {
      const { plugin, pluginKey, driverKey, driverConfig } = await resolvePluginDriverForRelease({
        environment: input.environment,
        lease: input.lease,
      });
      return await executePluginEnvironmentCommand({
        db,
        workerManager,
        pluginId: plugin.id,
        config: {
          pluginKey,
          driverKey,
          driverConfig,
        },
        params: {
          driverKey,
          companyId: input.lease.companyId,
          environmentId: input.environment.id,
          issueId: input.lease.issueId,
          config: driverConfig,
          lease: {
            providerLeaseId: input.lease.providerLeaseId,
            metadata: input.lease.metadata ?? undefined,
            expiresAt: input.lease.expiresAt?.toISOString() ?? null,
          },
          command: input.command,
          args: input.args,
          cwd: input.cwd,
          env: input.env,
          stdin: input.stdin,
          timeoutMs: input.timeoutMs,
        },
      });
    },

    async resolveCapabilities(input) {
      const metadata = input.lease.metadata ?? {};
      const pluginId = readString(metadata.pluginId);
      const driverKey = readString(metadata.driverKey);
      const noCapabilities = () =>
        classifyEnvironmentCapabilities({
          verifiedMethods: [],
          declared: null,
          narrowing: null,
          supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.plugin.supportedCapabilities,
        });

      if (!pluginId || !driverKey) {
        // The lease carries no plugin pin, so there is no exact plugin to read
        // the declaration or the live worker methods from. Fail closed: resolve
        // every capability false.
        return noCapabilities();
      }

      // Read the declaration from the exact plugin that acquired the lease, not
      // the plugin the environment's current config names. A plugin uninstall,
      // a manifest change, or a config edit between the acquire and this call
      // must not let a stale declaration or a different plugin's worker grant a
      // capability this lease never verified.
      const plugin = await pluginRegistry.getById(pluginId);
      const declaredDriver =
        plugin && plugin.status === "ready"
          ? plugin.manifestJson.environmentDrivers?.find((candidate) => candidate.driverKey === driverKey)
          : undefined;
      if (!plugin || plugin.status !== "ready" || !declaredDriver) {
        return noCapabilities();
      }

      // Read the live worker method list fresh on every call. A worker restart
      // can drop or add a method between the acquire and this call, so the
      // runtime never trusts a cached method list for a capability grant.
      const verifiedMethods = workerManager.getWorker(plugin.id)?.supportedMethods ?? [];
      const declared = resolveDeclaredSandboxCapabilities(declaredDriver);
      const narrowing = buildSandboxCapabilityNarrowing({
        leasePolicy: input.lease.leasePolicy,
        leaseMetadata: metadata,
      });

      return classifyEnvironmentCapabilities({
        verifiedMethods,
        declared,
        narrowing,
        supportedCapabilities: ENVIRONMENT_DRIVER_CAPABILITY_SUPPORT.plugin.supportedCapabilities,
      });
    },
  };
  return driverApi;
}

const MAX_VERIFIED_TASK_SUPPORT_LEASES = 512;
const verifiedTaskSupportLeasesByDb = new WeakMap<object, Set<string>>();
const allVerifiedTaskSupportLeaseSets = new Set<Set<string>>();
const verifiedTaskSupportHookedDbs = new WeakSet<object>();
const VERIFIED_TASK_SUPPORT_WATCHED_TABLES: ReadonlySet<unknown> = new Set([plugins]);

cacheInvalidationBus.subscribe("plugins", () => {
  for (const set of allVerifiedTaskSupportLeaseSets) {
    set.clear();
  }
});

function ensureVerifiedTaskSupportInvalidationHooks(db: Db): void {
  if (!db || typeof db !== "object") return;
  installDrizzleTableSettlementHooks(db, {
    hookedDbs: verifiedTaskSupportHookedDbs,
    watchedTables: VERIFIED_TASK_SUPPORT_WATCHED_TABLES,
    onSettled: ({ companyId, reason }) => {
      verifiedTaskSupportLeasesByDb.get(db)?.clear();
      publishCacheInvalidation(
        {
          scope: "plugins",
          ...(companyId ? { companyId } : {}),
          ...(reason ? { reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });
}

function rememberVerifiedTaskSupportLease(db: Db, leaseId: string): void {
  if (!db || typeof db !== "object" || !leaseId) return;
  ensureVerifiedTaskSupportInvalidationHooks(db);
  let set = verifiedTaskSupportLeasesByDb.get(db);
  if (!set) {
    set = new Set();
    verifiedTaskSupportLeasesByDb.set(db, set);
    allVerifiedTaskSupportLeaseSets.add(set);
  }
  set.delete(leaseId);
  while (set.size >= MAX_VERIFIED_TASK_SUPPORT_LEASES) {
    set.delete(set.values().next().value!);
  }
  set.add(leaseId);
}

function hasVerifiedTaskSupportLease(db: Db, leaseId: string): boolean {
  return Boolean(db && typeof db === "object" && verifiedTaskSupportLeasesByDb.get(db)?.has(leaseId));
}

export function environmentRuntimeService(
  db: Db,
  options: {
    drivers?: EnvironmentRuntimeDriver[];
    pluginWorkerManager?: PluginWorkerManager;
    readOnlyInspection?: boolean;
    pluginWorkerReadyTimeoutMs?: number;
    pluginWorkerReadyPollMs?: number;
    pluginWorkerResumeWaitMs?: number;
    deferredOrphanCleanupBufferLimit?: number;
    orphanCleanupSpool?: SandboxOrphanCleanupSpool;
    orphanCleanupSpoolDir?: string;
  } = {},
) {
  const pluginWorkerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  const environmentsSvc = environmentService(db);
  let orphanRecoveryFlush: Promise<{ recovered: number; pending: number }> | null = null;
  const drivers = new Map<string, EnvironmentRuntimeDriver>();

  const defaultDrivers = [
    createLocalEnvironmentDriver(db),
    createSshEnvironmentDriver(db),
    createSandboxEnvironmentDriver(db, {
      pluginWorkerManager,
      readOnlyInspection: options.readOnlyInspection,
      pluginWorkerReadyTimeoutMs: options.pluginWorkerReadyTimeoutMs,
      pluginWorkerReadyPollMs: options.pluginWorkerReadyPollMs,
      pluginWorkerResumeWaitMs: options.pluginWorkerResumeWaitMs,
      deferredOrphanCleanupBufferLimit: options.deferredOrphanCleanupBufferLimit,
      orphanCleanupSpool: options.orphanCleanupSpool,
      orphanCleanupSpoolDir: options.orphanCleanupSpoolDir,
    }),
    ...(pluginWorkerManager
      ? [createPluginEnvironmentDriver(db, pluginWorkerManager)]
      : []),
  ];

  for (const driver of options.drivers ?? defaultDrivers) {
    drivers.set(driver.driver, driver);
  }

  function getDriver(driverKey: string): EnvironmentRuntimeDriver | null {
    return drivers.get(driverKey) ?? null;
  }

  function requireDriver(environment: Pick<Environment, "driver">): EnvironmentRuntimeDriver {
    const driver = getDriver(environment.driver);
    if (!driver) {
      throw new Error(
        `Environment driver "${environment.driver}" is not registered in the environment runtime yet.`,
      );
    }
    return driver;
  }

  function requireDriverKey(driverKey: string): EnvironmentRuntimeDriver {
    const driver = getDriver(driverKey);
    if (!driver) {
      throw new Error(
        `Environment driver "${driverKey}" is not registered in the environment runtime yet.`,
      );
    }
    return driver;
  }

  async function destroyClaimedSandboxLease(input: {
    environment: Environment;
    leaseRow: typeof environmentLeases.$inferSelect;
    scopeCondition?: ReturnType<typeof and>;
    runId?: string;
    failureReason: string;
    anyLeasePolicy?: boolean;
    releasesKeptSandbox?: boolean;
  }): Promise<EnvironmentLease | null> {
    if (await nativeWorkspaceExportPendingForLease(db, input.leaseRow)) return null;
    if (!(await allowLegacyShutdownWorkspaceCleanup(db, input.leaseRow))) return null;
    const now = new Date();
    const attemptId = randomUUID();
    // The claimer is bound to this attempt. If this server dies mid-teardown,
    // the startup sweep proves it exited and retries now instead of waiting
    // out the 15-minute ownership fence.
    const controller = { ...await currentControllerProcess(), attemptId };
    // Persist recovery ownership before any provider work. Re-check scope and
    // run liveness in this write: the earlier selection cannot fence a resume.
    // The in-flight lease also excludes concurrent closures and cleanup sweeps.
    const [claimed] = await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
      status: "pending_cleanup",
      failureReason: input.failureReason,
      cleanupStatus: "failed",
      releasedAt: now,
      lastUsedAt: now,
      updatedAt: now,
      metadata: sql`(case when jsonb_typeof(${environmentLeases.metadata}) = 'object'
        then ${environmentLeases.metadata} else '{}'::jsonb end - 'remoteExecutionTermination'
        - ${input.releasesKeptSandbox ? REUSABLE_SANDBOX_KEPT_AFTER_REPLACEMENT_KEY : ""}::text)
        || ${JSON.stringify({ pendingCleanupAttemptId: attemptId, pendingCleanupInFlight: true,
          pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000, pendingCleanupController: controller })}::jsonb`,
    }).where(and(
      eq(environmentLeases.id, input.leaseRow.id),
      eq(environmentLeases.companyId, input.leaseRow.companyId),
      eq(environmentLeases.environmentId, input.environment.id),
      input.runId ? eq(environmentLeases.heartbeatRunId, input.runId)
        : input.anyLeasePolicy ? undefined : eq(environmentLeases.leasePolicy, "reuse_by_environment"),
      eq(environmentLeases.status, input.leaseRow.status),
      input.scopeCondition,
      input.releasesKeptSandbox ? undefined : reusableSandboxNotKeptAfterReplacementSql(),
      sql`coalesce(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') != 'true'`,


      input.runId ? undefined : sql`NOT EXISTS (
        SELECT 1 FROM ${heartbeatRuns}
        WHERE ${heartbeatRuns.id} = ${environmentLeases.heartbeatRunId}
          AND ${heartbeatRuns.status} IN ('queued', 'scheduled_retry', 'running')
      )`,
    )).returning(), { companyId: input.leaseRow.companyId, runId: input.leaseRow.heartbeatRunId ?? undefined });
    if (!claimed) return null;
    const lease = toEnvironmentLeaseSnapshot(claimed);
    const renewal = renewCleanupClaim(db, lease.id, attemptId, "scoped cleanup ownership renewal failed");
    try {
      // Kill mode leaves the claim in flight; fail mode (restart chaos only) is a provider destroy that did not finish.
      crashPoint("environment.teardown.after_claim_before_destroy", { fail: () => new Error("sandbox teardown incomplete: provider destroy did not finish") });
      const driver = getDriver(getLeaseDriverKey(lease, input.environment));
      if (!driver?.destroyRunLease) return lease;
      const released = await driver.destroyRunLease({
        environment: input.environment,
        lease,
        failureReason: input.failureReason,
      });
      return released ?? (input.runId ? null : lease);
    } catch (error) {
      if (input.runId) throw error;
      // Even a failed settlement write leaves the durable provider handle for
      // the sweep. Continue with later leases without logging provider errors.
      return lease;
    } finally {
      clearInterval(renewal);
      // A crash skips this write; the bounded ownership lease lets the sweep
      // recover. A completed failure becomes eligible for a later explicit retry.
      await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
        metadata: sql`${environmentLeases.metadata} || '{"pendingCleanupInFlight":false}'::jsonb`,
      }).where(and(eq(environmentLeases.id, lease.id),
        sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${attemptId}`,
      )), { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined }).catch(() => {
        logger.warn({ leaseId: lease.id }, "scoped cleanup ownership settlement failed");
      });
    }
  }

  return {
    getDriver,

    async confirmReleasedSshRunStops(agentIds: string[]): Promise<number> {
      if (!agentIds.length) return 0;
      const cancelledRunIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(inUuidArray(heartbeatRuns.agentId, agentIds), eq(heartbeatRuns.status, "cancelled")));
      const rows = await db.select({ lease: environmentLeases, environment: environments }).from(environmentLeases)
        .innerJoin(environments, eq(environments.id, environmentLeases.environmentId))
        .where(and(
          inArray(environmentLeases.heartbeatRunId, cancelledRunIds),
          eq(environmentLeases.provider, "ssh"),
          inArray(environmentLeases.status, ["released", "expired", "failed"]),
          isNotNull(environmentLeases.releasedAt),
          sql`${environmentLeases.cleanupStatus} is distinct from 'failed'`,
        ));
      let confirmed = 0;
      for (const { lease, environment } of rows) {
        if (hasRemoteTerminationReceipt(lease)) continue;
        const termination = await sshRunStopReceipt(db, toEnvironment(environment), lease);
        if (!termination) continue;
        const updated = await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
          cleanupStatus: "success",
          metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ remoteExecutionTermination: termination })}::jsonb`,
          updatedAt: new Date(),
        }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, lease.status),
          isNotNull(environmentLeases.releasedAt),
          sql`${environmentLeases.cleanupStatus} is not distinct from ${lease.cleanupStatus}`))
          .returning({ id: environmentLeases.id }),
        { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined, leaseId: lease.id });
        confirmed += updated.length;
      }
      return confirmed;
    },

    async destroyRemoteWorkspaceLease(input: {
      companyId: string; workspaceId: string; leaseId: string; environmentId: string; providerLeaseId: string;
    }): Promise<EnvironmentLease | null> {
      const scope = and(eq(environmentLeases.executionWorkspaceId, input.workspaceId),
        eq(environmentLeases.providerLeaseId, input.providerLeaseId));
      const [leaseRow] = await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.id, input.leaseId),
        eq(environmentLeases.environmentId, input.environmentId), scope,
      ));
      if (!leaseRow) throw new Error("remote_workspace_cleanup_lease_changed");
      const environment = await environmentsSvc.getById(input.environmentId);
      if (!environment || environment.driver !== "sandbox") throw new Error("remote_workspace_cleanup_environment_unavailable");
      return destroyClaimedSandboxLease({ environment, leaseRow, scopeCondition: scope, anyLeasePolicy: true,
        failureReason: "execution_workspace_closed" });
    },

    /**
     * Read the sandbox duplex bridge kill switch for a new run. The host calls it
     * per run before it selects the callback bridge transport. It reads the
     * experimental instance setting `enableSandboxDuplexBridge` and maps it into
     * the resolved bridge input. The default-off setting keeps the file bridge.
     */
    async readSandboxDuplexBridgeInput(): Promise<ResolvedSandboxDuplexBridgeInput> {
      const experimental = await instanceSettingsService(db).getExperimental();
      return resolveSandboxDuplexBridgeInput(experimental);
    },

    async supportsTasks(input: { lease: EnvironmentLease }) {
      if (!pluginWorkerManager) return false;
      const meta = input.lease.metadata ?? {};
      if (
        input.lease.id &&
        hasVerifiedTaskSupportLease(db, input.lease.id) &&
        meta.driver === "plugin" &&
        typeof meta.pluginId === "string" &&
        typeof meta.driverKey === "string"
      ) {
        const methods = pluginWorkerManager.getWorker(meta.pluginId)?.supportedMethods ?? [];
        return methods.includes("environmentTask");
      }
      return pluginEnvironmentSupportsTasks(db, pluginWorkerManager, input.lease);
    },

    /** Dispatch plugin-provided Runner execution, including resource preparation and task lifecycle. */
    async task(input: Parameters<typeof executeEnvironmentTask>[2]) {
      if (!pluginWorkerManager) throw new Error("Plugin-provided Runner execution worker manager unavailable");
      return executeEnvironmentTask(db, pluginWorkerManager, input);
    },

    async acquireRunLease(input: {
      purpose?: "run" | "login";
      loginCommandKey?: import("@paperclipai/plugin-sdk").PluginLoginCommandKey;
      companyId: string;
      environment: Environment;
      /** Saved environment before run-only lease retention settings. */
      configuredEnvironment?: Environment;
      issueId: string | null;
      agentId?: string | null;
      actingUserId?: string | null;
      /** Null for ad-hoc invocations (e.g. operator-initiated `Test` probes). */
      heartbeatRunId: string | null;
      persistedExecutionWorkspace: Pick<ExecutionWorkspace, "id" | "mode"> | null;
      executionWorkspaceSettings?: IssueExecutionWorkspaceSettings | null;
      runnerTaskProjectIds?: readonly string[];
      runnerTaskResumeSessionId?: string | null;
      replacementWorkspaceCreation?: string;
      /** The agent's adapter type for this run (mixed-harness environments). */
      adapterType?: string | null;
      /** See {@link EnvironmentDriverAcquireInput.newRunHarness}. */
      newRunHarness?: string;
      resolveSnapshotIdentity?: boolean;
      /**
       * Force applying the active custom-image template even for ad-hoc (no
       * issue/run) invocations. Operator `Test` probes set this so the runtime
       * lease uses the operator-prepared custom image.
       */
      applyCustomImageTemplate?: boolean;
      /**
       * The latest time the acquired lease may stay active. The driver bounds
       * the persisted lease expiry to this time. Null or undefined keeps the
       * provider expiry only.
       */
      requestedExpiresAt?: Date | null;
      /** The run's warm runner idle window, forwarded to the provider worker only. */
      warmRunnerIdleTimeoutMs?: number;
      /** The run's remote runner reconnect grace, forwarded to the provider worker only. */
      runnerReconnectGraceMs?: number;
      /**
       * Re-check the environment company binding inside the lease insert
       * transaction. The login acquire paths set this to reject a foreign-company
       * environment with the 403 `environment_company_mismatch`.
       */
      assertCompanyBinding?: boolean;
      onBeforeSlowAcquire?: () => Promise<void>;
      onWarmAttachedResumeRpc?: () => Promise<void>;
      preloadedPluginLeaseRows?: PreloadedPluginTaskLeaseCandidates;
    }): Promise<EnvironmentRuntimeLeaseRecord> {
      if (input.environment.status !== "active") {
        throw new Error(`Environment "${input.environment.name}" is not active.`);
      }

      const leaseContext = buildEnvironmentLeaseContext({
        persistedExecutionWorkspace: input.persistedExecutionWorkspace,
      });
      const driver = requireDriver(input.environment);
      const lease = await driver.acquireRunLease({
        companyId: input.companyId,
        environment: input.environment,
        configuredEnvironment: input.configuredEnvironment,
        issueId: input.issueId,
        agentId: input.agentId ?? null,
        actingUserId: input.actingUserId ?? null,
        heartbeatRunId: input.heartbeatRunId,
        executionWorkspaceId: leaseContext.executionWorkspaceId,
        executionWorkspaceMode: leaseContext.executionWorkspaceMode,
        executionWorkspaceSettings: input.executionWorkspaceSettings ?? null,
        runnerTaskProjectIds: input.runnerTaskProjectIds,
        runnerTaskResumeSessionId: input.runnerTaskResumeSessionId,
        replacementWorkspaceCreation: input.replacementWorkspaceCreation,
        purpose: input.purpose,
        loginCommandKey: input.loginCommandKey,
        adapterType: input.adapterType ?? null,
        newRunHarness: input.newRunHarness,
        resolveSnapshotIdentity: input.resolveSnapshotIdentity,
        applyCustomImageTemplate: input.applyCustomImageTemplate ?? false,
        requestedExpiresAt: input.requestedExpiresAt ?? null,
        assertCompanyBinding: input.assertCompanyBinding,
        ...(input.onBeforeSlowAcquire ? { onBeforeSlowAcquire: input.onBeforeSlowAcquire } : {}),
        ...(input.onWarmAttachedResumeRpc ? { onWarmAttachedResumeRpc: input.onWarmAttachedResumeRpc } : {}),
        ...(input.preloadedPluginLeaseRows ? { preloadedPluginLeaseRows: input.preloadedPluginLeaseRows } : {}),
        ...(input.warmRunnerIdleTimeoutMs !== undefined ? { warmRunnerIdleTimeoutMs: input.warmRunnerIdleTimeoutMs } : {}),
        ...(input.runnerReconnectGraceMs !== undefined ? { runnerReconnectGraceMs: input.runnerReconnectGraceMs } : {}),
      });

      return {
        environment: input.environment,
        lease,
        leaseContext,
      };
    },

    async releaseRunLeases(
      heartbeatRunId: string,
      status: Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed"> = "released",
      onLeaseReleaseError?: (leaseId: string, error: unknown) => void,
      providerResourceDisposition?: ProviderResourceDisposition,
      cancelActiveWork?: boolean,
      releaseOptions?: { respectCleanupDeadlines?: boolean },
    ): Promise<EnvironmentRuntimeLeaseRecord[]> {
      const leaseRows = await db
        .select()
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.heartbeatRunId, heartbeatRunId),
            pendingRunLeaseReleaseCondition(providerResourceDisposition === "destroy"),
            releaseOptions?.respectCleanupDeadlines ? dueRunLeaseReleaseCondition() : undefined,
          ),
        );
      if (leaseRows.length === 0) {
        return [];
      }

      // Release each lease in its own try/catch. One driver error must not stop
      // the release of the later leases. The caller records each lease-specific
      // error through `onLeaseReleaseError` for its log path. Keep the order
      // serial.
      const released: EnvironmentRuntimeLeaseRecord[] = [];
      for (let leaseRow of leaseRows) {
        try {
          if (providerResourceDisposition !== "stop_and_retain" && providerResourceDisposition !== "keep_running"
            && !hasStopOnlyCleanup(leaseRow) && await nativeWorkspaceExportPendingForLease(db, leaseRow)) continue;
          if (!(await allowLegacyShutdownWorkspaceCleanup(db, leaseRow, new Date(), {
            ownerStopOnly: cancelActiveWork === true && providerResourceDisposition === "stop_and_retain",
          }))) continue;
          if (leaseRow.metadata?.legacyShutdownWorkspaceSettlement) {
            leaseRow = (await db.select().from(environmentLeases).where(and(
              eq(environmentLeases.id, leaseRow.id), eq(environmentLeases.companyId, leaseRow.companyId),
            )))[0] ?? leaseRow;
          }
          const environment = leaseRow.environmentId
            ? await environmentsSvc.getById(leaseRow.environmentId)
            : null;
          let leaseSnapshot = toEnvironmentLeaseSnapshot(leaseRow);
          let preparedStopAttemptId: unknown;
          if (hasNativeWorkspaceExportResume(leaseSnapshot) && providerResourceDisposition === "destroy") {
            const completed = await releaseCompletedNativeWorkspaceExportRetention(db, leaseSnapshot);
            if (completed) { leaseRow = completed; leaseSnapshot = toEnvironmentLeaseSnapshot(completed); }
          }
          if (providerResourceDisposition === "stop_and_retain" && !hasStopOnlyCleanup(leaseSnapshot)
            && getLeaseDriverKey(leaseSnapshot, environment) === "sandbox") {
            const prepared = await prepareSandboxStopAndRetain(db, leaseSnapshot);
            if (!prepared) continue;
            leaseSnapshot = toEnvironmentLeaseSnapshot(prepared);
            preparedStopAttemptId = prepared.metadata?.pendingCleanupAttemptId;
          }
          if (hasStopOnlyCleanup(leaseSnapshot)) {
            const intentKey = stopOnlyCleanupKey(leaseSnapshot);
            const attemptId = randomUUID();
            const controller = { ...await currentControllerProcess(), attemptId };
            const [claimed] = await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
              status: "pending_cleanup", cleanupStatus: "failed", releasedAt: new Date(),
              metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({ pendingCleanupAttemptId: attemptId,
                pendingCleanupInFlight: true, pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000,
                pendingCleanupController: controller })}::jsonb`,
            }).where(and(eq(environmentLeases.id, leaseRow.id), eq(environmentLeases.heartbeatRunId, heartbeatRunId),
              inArray(environmentLeases.status, ["active", "pending_cleanup"]),
              sql`coalesce(${environmentLeases.metadata}->>'pendingCleanupInFlight', 'false') = 'false'`,
              releaseOptions?.respectCleanupDeadlines ? or(dueRunLeaseReleaseCondition(),


                typeof preparedStopAttemptId === "string" ? and(
                  sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' = ${preparedStopAttemptId}`,
                  sql`${environmentLeases.metadata}->>'pendingCleanupRetryAfterMs' = '0'`,
                ) : undefined) : undefined,
              sql`${environmentLeases.metadata}->${intentKey} = ${JSON.stringify(leaseSnapshot.metadata?.[intentKey])}::jsonb`,
            )).returning(), { companyId: leaseRow.companyId, runId: leaseRow.heartbeatRunId ?? undefined });
            if (!claimed) continue;
            crashPoint("environment.stop_retain.after_claim_before_stop");
            const snapshot = toEnvironmentLeaseSnapshot(claimed);
            const renewal = renewCleanupClaim(db, snapshot.id, attemptId, "stop-only cleanup ownership renewal failed");
            try {
              const driver = requireDriverKey(getLeaseDriverKey(snapshot, environment));
              if (!driver.retryPendingSandboxTeardown) throw new Error("Workspace export recovery requires stop-only cleanup.");
              const receipt = await driver.retryPendingSandboxTeardown({ environment, lease: snapshot });
              clearInterval(renewal);
              const lease = await settleStopOnlyCleanup(db, snapshot, { attemptId, receipt });
              if (lease && environment) released.push({ environment, lease: toEnvironmentLeaseSnapshot(lease),
                leaseContext: { executionWorkspaceId: lease.executionWorkspaceId, executionWorkspaceMode: null } });
            } catch (error) {
              clearInterval(renewal);
              await settleStopOnlyCleanup(db, snapshot, { attemptId });
              throw error;
            } finally {
              clearInterval(renewal);
            }
            continue;
          }
          if (!environment) {
            if (leaseSnapshot.metadata?.driver === "plugin" && pluginWorkerManager) {
              const receipt = await requireDriverKey("plugin").retryPendingSandboxTeardown!({ environment: null, lease: leaseSnapshot });
              await environmentsSvc.releaseLease(leaseSnapshot.id, status, { cleanupStatus: "success",
                remoteExecutionTermination: remoteTerminationReceipt(leaseSnapshot, receipt),
              });
            }
            continue;
          }
          if (
            providerResourceDisposition === "keep_running" &&
            leaseSnapshot.leasePolicy === "reuse_by_environment"
          ) {
            const lease = await environmentsSvc.releaseLease(
              leaseRow.id,
              "retained",
              { cleanupStatus: "success" },
            );
            if (lease) {
              released.push({
                environment,
                lease,
                leaseContext: {
                  executionWorkspaceId: lease.executionWorkspaceId,
                  executionWorkspaceMode:
                    (lease.metadata?.executionWorkspaceMode as ExecutionWorkspace["mode"] | null | undefined) ?? null,
                },
              });
            }
            continue;
          }
          const driver = getDriver(getLeaseDriverKey(leaseSnapshot, environment));
          if (
            providerResourceDisposition === "keep_running" &&
            leaseSnapshot.leasePolicy !== "reuse_by_environment"
          ) {
            throw new Error(
              `Cannot keep non-reusable environment lease "${leaseSnapshot.id}" running.`,
            );
          }
          if (
            providerResourceDisposition === "destroy" &&
            isRecord(leaseSnapshot.metadata?.reusableSandboxLease) &&
            leaseSnapshot.metadata.reusableSandboxLease.adapterType ===
              "paperclip_runner" &&
            leaseSnapshot.metadata?.sandboxLeaseAcquisition &&
            (!leaseSnapshot.providerLeaseId ||
              !await verifyRecoverableNativeHarnessBackup({ db, companyId: leaseSnapshot.companyId,
                stamp: leaseSnapshot.metadata.nativeHarnessBackup, providerLeaseId: leaseSnapshot.providerLeaseId }))
          ) {
            throw new RunnerHarnessBackupUnavailableError(
              leaseSnapshot.providerLeaseId ?? leaseSnapshot.id,
            );
          }
          const lease = providerResourceDisposition === "destroy" && driver?.destroyRunLease
            ? await destroyClaimedSandboxLease({
                environment, leaseRow, runId: heartbeatRunId,
                scopeCondition: and(pendingRunLeaseReleaseCondition(true),
                  releaseOptions?.respectCleanupDeadlines ? dueRunLeaseReleaseCondition() : undefined),
                failureReason: "paperclip_runner_destroy_after_turn",
              })
            : driver
              ? await driver.releaseRunLease({
                  ...(cancelActiveWork ? { cancelActiveWork: true } : {}),
                  ...(providerResourceDisposition === "stop_and_retain" ? { resourceDisposition: "stop_and_retain" as const } : {}),
                  environment,
                  lease: leaseSnapshot,
                  // A stopped reusable provider resource must remain eligible
                  // for exact-lease resume independently of turn outcome.
                  status:
                    providerResourceDisposition === "stop_and_retain" &&
                    leaseSnapshot.leasePolicy === "reuse_by_environment"
                      ? "released"
                      : status,
                })
              : await environmentsSvc.releaseLease(
                  leaseRow.id,
                  providerResourceDisposition === "destroy" ? "expired" : status,
                );
          if (!lease) continue;

          released.push({
            environment,
            lease,
            leaseContext: {
              executionWorkspaceId: lease.executionWorkspaceId,
              executionWorkspaceMode:
                (lease.metadata?.executionWorkspaceMode as ExecutionWorkspace["mode"] | null | undefined) ?? null,
            },
          });
        } catch (error) {
          onLeaseReleaseError?.(leaseRow.id, error);
        }
      }

      return released;
    },

    // Tear an orphan ephemeral sandbox down from its recorded provider config.
    // A failed acquire records the orphan as a `pending_cleanup` lease. The row
    // keeps the provider, the provider lease id, and the sandbox config, so this
    // teardown runs without the environment row and accepts a null environment.
    // The teardown resolves the recorded secret refs through the durable orphan
    // record, so a deleted or foreign-bound environment never strands it. The
    // caller owns the lease release; this dispatcher only runs the provider
    // teardown and throws when the driver teardown throws.
    async inspectLeaseResource(leaseId: string): Promise<PluginEnvironmentLeaseObservation | undefined> {
      const lease = await environmentsSvc.getLeaseById(leaseId);
      if (!lease || lease.status !== "failed" || lease.leasePolicy !== "ephemeral" || !lease.providerLeaseId) return undefined;
      const environment = lease.environmentId ? await environmentsSvc.getById(lease.environmentId) : null;
      // Legacy Cloud leases can lack a credential version that permits a
      // provider-local observation. Cloud's manager verifies the historical
      // organization and signs only exact absence; no replacement key or
      // cleanup label is treated as proof. Explicit provider answers win.
      return await getDriver(getLeaseDriverKey(lease, environment))?.inspectLeaseResource?.({ environment, lease })
        ?? await inspectCloudSandboxCleanupAbsence(lease);
    },

    async retryPendingSandboxTeardown(input: {
      environment: Environment | null;
      lease: EnvironmentLease;
    }): Promise<unknown> {
      if (!(await allowLegacyShutdownWorkspaceCleanup(db, input.lease))) {
        throw new Error("Shutdown workspace settlement is still pending.");
      }
      if (!hasStopOnlyCleanup(input.lease) && await abandonedWorkspaceFilesHeldOnLease(db, input.lease)) {
        throw new Error("Unsaved files from an abandoned workspace are held on this sandbox; destructive cleanup is forbidden.");
      }
      if (input.lease.metadata?.legacyShutdownWorkspaceSettlement) {
        const current = await environmentsSvc.getLeaseById(input.lease.id);
        if (!current) throw new Error("Shutdown workspace source is unavailable.");
        input = { ...input, lease: current };
      }
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.retryPendingSandboxTeardown) {
        throw new Error(
          `Environment driver "${driver.driver}" does not support orphan sandbox teardown.`,
        );
      }
      return await driver.retryPendingSandboxTeardown(input);
    },

    async settleRunPendingCleanup(input: {
      companyId: string;
      heartbeatRunId: string;
      environment: Environment;
      leaseIds: readonly string[];
      onLeaseReleaseError?: (leaseId: string, error: unknown) => void;
    }): Promise<void> {
      if (input.leaseIds.length === 0) return;
      for (const leaseId of input.leaseIds) {
        const outcome = await settlePendingCleanupLease({
          db,
          environmentsSvc,
          companyId: input.companyId,
          leaseId,
          heartbeatRunId: input.heartbeatRunId,
          isWorkerReady: async (lease) => {
            const driver = getDriver(getLeaseDriverKey(lease, input.environment));
            if (!driver?.isPendingCleanupWorkerReady) return true;
            return driver.isPendingCleanupWorkerReady({
              environment: input.environment,
              lease,
            });
          },
          teardown: (lease) => this.retryPendingSandboxTeardown({
            environment: input.environment,
            lease,
          }),
          renewalFailureMessage: "same-run pending cleanup ownership renewal failed",
        });
        if (!outcome.settled) {
          input.onLeaseReleaseError?.(leaseId, outcome.error);
        }
      }
    },

    // Report whether the provider worker can run an orphan teardown now. The
    // cleanup sweep calls this before it claims a finite retry attempt, so a
    // briefly-down plugin worker never burns an attempt. This dispatcher never
    // throws: an unregistered driver, or a driver with no probe, reports ready,
    // so the teardown still runs and its own failure counts toward the cap.
    async isPendingCleanupWorkerReady(input: {
      environment: Environment | null;
      lease: EnvironmentLease;
    }): Promise<boolean> {
      const driver = getDriver(getLeaseDriverKey(input.lease, input.environment));
      if (!driver?.isPendingCleanupWorkerReady) return true;
      return driver.isPendingCleanupWorkerReady(input);
    },

    // Recover committed creation operations before replaying legacy cleanup inputs.
    // New creation failures retain their database operation and do not make files.
    // Legacy buffers and files remain until their cleanup rows are durable.
    async flushDeferredOrphanCleanups(): Promise<{ recovered: number; pending: number }> {
      orphanRecoveryFlush ??= (async () => {
        await recoverSandboxCreations(db, async operation => {
          const allocationCreation = recoverablePluginCreation(operation);
          if (!operation.pluginId || (operation.metadata.sandboxProviderPlugin !== true && !allocationCreation)) return null;
          if (!pluginWorkerManager) throw new Error("Sandbox creation recovery worker is unavailable");
          const plugin = await pluginRegistryService(db).getById(operation.pluginId);
          const driver = plugin?.manifestJson.environmentDrivers?.find(value => value.driverKey === operation.driverKey);
          if (driver?.creationOperationVersion !== 1) return null;
          if (!pluginWorkerManager.isRunning(operation.pluginId) ||
            !pluginWorkerManager.getWorker(operation.pluginId)?.supportedMethods.includes("environmentInspectLease")) {
            throw new Error("Sandbox creation recovery worker is unavailable");
          }
          if (allocationCreation) return pluginWorkerManager.call(operation.pluginId, "environmentInspectLease", {
            driverKey: operation.driverKey, companyId: operation.companyId, environmentId: operation.originalEnvironmentId,
            config: operation.config, providerLeaseId: operation.id, creationOperation: { id: operation.id, runId: operation.runId },
            leaseMetadata: { ...operation.metadata, runId: operation.runId },
          });
          let resolved: SandboxEnvironmentConfig;
          try {
            resolved = await resolveSandboxCleanupConfigSecrets(db, operation.companyId,
              operation.config as SandboxEnvironmentConfig, {
                issueId: operation.issueId,
                heartbeatRunId: operation.runId,
                creationOperationId: operation.id,
              });
          } catch (error) {
            // Missing or explicitly inactive saved credentials need an operator.
            // Temporary database/provider failures still retain retry ownership.
            const code = error instanceof HttpError ? (error.details as { code?: string } | undefined)?.code : undefined;
            if (error instanceof HttpError && (
              (error.status === 404 && (code === "secret_deleted" || code === "version_missing" ||
                (error.details === undefined && error.message === "Secret not found"))) ||
              (error.status === 422 && (code === "secret_inactive" || code === "version_inactive" ||
                (error.details === undefined && (error.message === "Provider vault is disabled" ||
                  error.message === "Provider vault is locked while coming soon"))))
            )) return null;
            throw error;
          }
          const credentialHashes = operation.metadata.creationCredentialHashes as Record<string, string> | undefined;
          for (const [path, expected] of Object.entries(credentialHashes ?? {})) {
            const actual = readConfigValueAtPath({ ...resolved }, path);
            if (typeof actual !== "string" || createHash("sha256").update(actual).digest("hex") !== expected) return null;
          }
          return pluginWorkerManager.call(operation.pluginId, "environmentInspectLease", {
            driverKey: operation.driverKey, companyId: operation.companyId, environmentId: operation.originalEnvironmentId,
            config: stripSandboxProviderEnvelope(resolved), providerLeaseId: operation.id,
            creationOperation: { id: operation.id, runId: operation.runId },
          });
        }, operation => {
          const contextId = operation.metadata.runnerTaskCreationContextId;
          if (typeof contextId === "string") pluginWorkerManager?.recoverStartupAcquisition?.(contextId, operation.id);
        });
        return flushDeferredEnvironmentCleanup(db, Array.from(drivers.values())
          .flatMap(driver => driver.flushDeferredOrphanCleanups ? [driver.flushDeferredOrphanCleanups] : []));
      })().finally(() => { orphanRecoveryFlush = null; });
      return orphanRecoveryFlush;
    },

    async destroyReusableSandboxLeases(input: {
      companyId: string;
      issueId?: string | null;
      executionWorkspaceId?: string | null;
      failureReason?: string;
    }): Promise<EnvironmentRuntimeLeaseRecord[]> {
      const scopeConditions = [
        input.issueId ? eq(environmentLeases.issueId, input.issueId) : undefined,
        input.executionWorkspaceId ? eq(environmentLeases.executionWorkspaceId, input.executionWorkspaceId) : undefined,
      ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
      if (scopeConditions.length === 0) return [];

      const leaseRows = await db
        .select()
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.companyId, input.companyId),
            eq(environmentLeases.leasePolicy, "reuse_by_environment"),
            inArray(environmentLeases.status, ["active", "released", "retained", "failed", "pending_cleanup"]),
            ...scopeConditions,
          ),
        );

      const holdingRunIds = leaseRows
        .map((row) => row.heartbeatRunId)
        .filter((runId): runId is string => Boolean(runId));
      const liveRunIds = new Set<string>();
      if (holdingRunIds.length > 0) {
        const liveRuns = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              inArray(heartbeatRuns.id, holdingRunIds),
              inArray(heartbeatRuns.status, [
                "queued",
                "scheduled_retry",
                "running",
              ]),
            ),
          );
        for (const liveRun of liveRuns) liveRunIds.add(liveRun.id);
      }

      const destroyed: EnvironmentRuntimeLeaseRecord[] = [];
      for (const leaseRow of leaseRows) {
        // An issue may become terminal inside its provider turn. Do not tear
        // down the sandbox while that run is still exporting its workspace or
        // polling the callback bridge. The heartbeat finalizer observes the
        // terminal issue and destroys the resource after those boundaries.
        if (
          leaseRow.heartbeatRunId &&
          liveRunIds.has(leaseRow.heartbeatRunId)
        ) {
          continue;
        }
        const environment = leaseRow.environmentId
          ? await environmentsSvc.getById(leaseRow.environmentId)
          : null;
        if (!environment) continue;
        const lease = await destroyClaimedSandboxLease({
          environment,
          leaseRow,
          scopeCondition: and(...scopeConditions),
          failureReason: input.failureReason ?? "reusable_lease_destroyed",
        });
        if (!lease) continue;
        destroyed.push({
          environment,
          lease,
          leaseContext: {
            executionWorkspaceId: lease.executionWorkspaceId,
            executionWorkspaceMode:
              (lease.metadata?.executionWorkspaceMode as ExecutionWorkspace["mode"] | null | undefined) ?? null,
          },
        });
      }
      return destroyed;
    },

    /**
     * Destroy every reusable sandbox lease still owned by one environment, so a
     * consented environment delete can proceed. This must run while the
     * environment row still exists: the driver resolves provider credentials
     * from the environment config, and after the delete the normal destroy path
     * has no context left. A per-lease failure is contained — the driver routes
     * a failed teardown to `pending_cleanup` for the sweep, and an unexpected
     * throw leaves the lease in place — so the caller re-checks the blast
     * radius instead of trusting these counts for the delete decision.
     */
    /**
     * The operator consented to deleting this environment and the files only
     * its restore sources hold (the delete dialog says so). That consent is the
     * decision that releases the restore protection: drop `workspaceRestoreRecovery`
     * from every row on each of the environment's restore-source sandboxes, and
     * record who released it, so the consented teardown can destroy them.
     * Without this, every teardown refuses a protected restore source and the
     * delete stays blocked with nothing the operator can do.
     */
    async releaseRestoreSourcesForEnvironmentDelete(input: { environmentId: string; consentedBy: string }): Promise<number> {
      return await releaseRestoreSourcesForEnvironmentDelete(db, input);
    },

    async destroyReusableSandboxLeasesForEnvironment(input: {
      environmentId: string;
      failureReason?: string;
      /** The operator who consented to the delete; releases restore protection. */
      consentedBy?: string;
    }): Promise<{ destroyed: number; failed: number; skippedLiveRun: number }> {
      const environment = await environmentsSvc.getById(input.environmentId);
      if (!environment) return { destroyed: 0, failed: 0, skippedLiveRun: 0 };
      if (input.consentedBy) {
        await releaseRestoreSourcesForEnvironmentDelete(db, { environmentId: input.environmentId, consentedBy: input.consentedBy });
      }
      const leaseRows = await db
        .select()
        .from(environmentLeases)
        .where(
          and(
            eq(environmentLeases.environmentId, input.environmentId),
            // Reusable sandboxes, and retain-on-failure sandboxes kept stopped as
            // workspace-restore sources: both outlive their run, so a deleted
            // environment must tear them down or they are orphaned.
            inArray(environmentLeases.leasePolicy, [...KEPT_SANDBOX_LEASE_POLICIES]),
            // A failed run may have stopped its reusable sandbox without
            // destroying it; that provider handle still needs scoped teardown.
            inArray(environmentLeases.status, ["active", "released", "retained", "failed"]),
          ),
        );

      // A lease whose holding run is still in flight keeps its sandbox: the
      // consented delete must not tear a live run's environment out from under
      // it. The skipped lease keeps blocking the delete, so the caller's
      // blast-radius re-check rejects and the operator retries after the run
      // finishes. A lease pointing at a finished run — or at no run — is a
      // stale reservation and destroys normally.
      const holdingRunIds = leaseRows
        .map((row) => row.heartbeatRunId)
        .filter((runId): runId is string => Boolean(runId));
      const liveRunIds = new Set<string>();
      if (holdingRunIds.length > 0) {
        const liveRuns = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              inArray(heartbeatRuns.id, holdingRunIds),
              inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
            ),
          );
        for (const run of liveRuns) liveRunIds.add(run.id);
      }

      let destroyed = 0;
      let failed = 0;
      let skippedLiveRun = 0;
      const failureReason = input.failureReason ?? "environment_delete_requested";
      for (const leaseRow of leaseRows) {
        if (leaseRow.heartbeatRunId && liveRunIds.has(leaseRow.heartbeatRunId)) {
          skippedLiveRun += 1;
          continue;
        }
        const lease = await destroyClaimedSandboxLease({ environment, leaseRow, failureReason, anyLeasePolicy: true,
          releasesKeptSandbox: true,
          scopeCondition: inArray(environmentLeases.leasePolicy, [...KEPT_SANDBOX_LEASE_POLICIES]) });
        if (!lease) {
          // Lost to a racing resume or a concurrent terminal transition — the
          // lease is no longer ours to destroy.
          skippedLiveRun += 1;
          continue;
        }
        if (lease.status !== "pending_cleanup") destroyed += 1;
        else failed += 1;
      }
      return { destroyed, failed, skippedLiveRun };
    },

    async resumeRunLease(input: EnvironmentDriverResumeInput): Promise<PluginEnvironmentLease | EnvironmentLease | null> {
      if (await legacyShutdownWorkspaceResourceProtected(db, input.lease)) return null;
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.resumeRunLease) {
        throw new Error(`Environment driver "${driver.driver}" does not support lease resume.`);
      }
      return await driver.resumeRunLease(input);
    },

    async resumeWorkspaceRecoveryLease(input: {
      source: WorkspaceRecoverySourceIdentity; leaseId: string; environmentId: string;
      ownership: NativeWorkspaceFinalizationOwnership;
    }): Promise<PluginEnvironmentLease | EnvironmentLease | null> {
      const { lease, environment, remoteCwd } = await ownedWorkspaceRecoveryLease(db, { ...input.source,
        leaseId: input.leaseId, environmentId: input.environmentId, ownership: input.ownership });
      const driver = requireDriverKey(getLeaseDriverKey(lease, environment as Environment));
      if (!driver.resumeRunLease) throw new Error(`Environment driver "${driver.driver}" does not support lease resume.`);
      // Maintenance reopens the protected source only to preserve its files.
      // Ordinary resume and destructive cleanup keep their existing fences.
      return await driver.resumeRunLease({ environment: environment as Environment, lease: lease as EnvironmentLease,
        requestedCwd: remoteCwd });
    },

    async destroyRunLease(input: EnvironmentDriverLeaseInput): Promise<EnvironmentLease | null> {
      if (await nativeWorkspaceExportPendingForLease(db, input.lease)) return null;
      if (await legacyShutdownWorkspaceResourceProtected(db, input.lease)) return null;
      if (input.lease.metadata?.legacyShutdownWorkspaceSettlement) {
        if (!(await allowLegacyShutdownWorkspaceCleanup(db, input.lease))) return null;
        const current = await environmentsSvc.getLeaseById(input.lease.id);
        if (!current || hasStopOnlyCleanup(current)) return null;
        input = { ...input, lease: current };
      }
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.destroyRunLease) {
        throw new Error(`Environment driver "${driver.driver}" does not support lease destroy.`);
      }
      return await driver.destroyRunLease(input);
    },

    async realizeWorkspace(
      input: EnvironmentDriverRealizeWorkspaceInput,
    ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.realizeWorkspace) {
        throw new Error(`Environment driver "${driver.driver}" does not support workspace realization.`);
      }
      return await driver.realizeWorkspace(input);
    },

    async readLoginCredential(input: { environment: Environment; lease: EnvironmentLease }): Promise<Buffer> {
      return readPluginLoginCredential({ db, workerManager: pluginWorkerManager, ...input });
    },

    async execute(input: EnvironmentDriverExecuteInput): Promise<PluginEnvironmentExecuteResult> {
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.execute) {
        throw new Error(`Environment driver "${driver.driver}" does not support command execution.`);
      }
      return await driver.execute({ ...input, env: ownRemoteCommandEnvironment(input.env, "sandbox command") });
    },

    supportsSync(input: EnvironmentDriverLeaseInput): boolean {
      const driver = getDriver(getLeaseDriverKey(input.lease, input.environment));
      return driver?.supportsSync?.(input) ?? false;
    },

    /** See {@link EnvironmentRuntimeDriver.providerSupportsReusableLeases}; false for a driver without it. */
    async providerSupportsReusableLeases(environment: Pick<Environment, "driver" | "config">): Promise<boolean> {
      return await getDriver(environment.driver)?.providerSupportsReusableLeases?.(environment) ?? false;
    },

    /**
     * Resolve the general per-lease capability snapshot through the driver's
     * {@link EnvironmentRuntimeDriver.resolveCapabilities}. Every registered
     * driver implements this method, so it returns a full snapshot for any
     * registered driver. It returns `null` only when the lease's driver is
     * not registered — never as a stand-in for "every capability denied".
     */
    async resolveCapabilities(
      input: EnvironmentDriverLeaseInput,
    ): Promise<EffectiveExecutionCapabilities | null> {
      const driver = getDriver(getLeaseDriverKey(input.lease, input.environment));
      if (!driver) return null;
      return await driver.resolveCapabilities(input);
    },

    async requiresRunnerWebSocketIngress(
      input: EnvironmentDriverLeaseInput,
    ): Promise<boolean> {
      const driver = getDriver(getLeaseDriverKey(input.lease, input.environment));
      if (!driver?.requiresRunnerWebSocketIngress) return false;
      return await driver.requiresRunnerWebSocketIngress(input);
    },

    async syncIn(input: EnvironmentDriverSyncInput): Promise<PluginEnvironmentSyncResult> {
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.syncIn) {
        throw new Error(`Environment driver "${driver.driver}" does not support native file sync.`);
      }
      return await driver.syncIn(input);
    },

    async syncOut(input: EnvironmentDriverSyncInput): Promise<PluginEnvironmentSyncResult> {
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.syncOut) {
        throw new Error(`Environment driver "${driver.driver}" does not support native file sync.`);
      }
      return await driver.syncOut(input);
    },

    async openDuplexChannel(
      input: EnvironmentDriverOpenDuplexChannelInput,
    ): Promise<CommandManagedDuplexChannel> {
      const driver = requireDriverKey(getLeaseDriverKey(input.lease, input.environment));
      if (!driver.openDuplexChannel) {
        throw new Error(`Environment driver "${driver.driver}" does not support duplex channels.`);
      }
      // Centralize the duplex channel authorization here. Resolve the exact lease
      // capability snapshot through the general resolver and refuse unless the
      // effective snapshot grants the opt-in `duplexCommandStream` capability.
      // This gate runs before the driver call, so an unauthorized lease never
      // reaches the worker. The execution-target member gate stays as defense
      // in depth. A driver that cannot resolve the snapshot fails closed with
      // the fixed refusal.
      const effective = await driver.resolveCapabilities(input);
      if (effective.duplexCommandStream !== true) {
        throw new Error(DUPLEX_CHANNEL_CAPABILITY_DENIED);
      }
      return await driver.openDuplexChannel(input);
    },

    async getRunnerIngressEndpoint(
      input: EnvironmentDriverRunnerIngressInput,
    ): Promise<RunnerIngressEndpoint> {
      const driver = requireDriverKey(
        getLeaseDriverKey(input.lease, input.environment),
      );
      const effective = await driver.resolveCapabilities(input);
      if (effective.runnerWebSocketIngress !== true) {
        throw new Error(
          "Sandbox lease does not grant runner WebSocket ingress.",
        );
      }
      if (!driver.getRunnerIngressEndpoint) {
        throw new Error(
          `Environment driver "${driver.driver}" does not support runner ingress.`,
        );
      }
      return await driver.getRunnerIngressEndpoint(input);
    },
  };
}

async function releaseRestoreSourcesForEnvironmentDelete(db: Db, input: { environmentId: string; consentedBy: string }): Promise<number> {
  const sources = await db.select({ provider: environmentLeases.provider, providerLeaseId: environmentLeases.providerLeaseId })
    .from(environmentLeases).where(and(
      eq(environmentLeases.environmentId, input.environmentId),
      eq(environmentLeases.leasePolicy, "retain_on_failure"),
      inArray(environmentLeases.status, ["released", "retained", "failed", "pending_cleanup"]),
      sql`${environmentLeases.metadata} ? 'workspaceRestoreRecovery'`,
      sql`${environmentLeases.providerLeaseId} is not null`,
    ));
  let released = 0;
  for (const source of sources) {
    const rows = await db.update(environmentLeases).set({ updatedAt: new Date(),
      metadata: sql`(${environmentLeases.metadata} - 'workspaceRestoreRecovery') || ${JSON.stringify({
        restoreSourceReleasedByEnvironmentDelete: { consentedBy: input.consentedBy, releasedAt: new Date().toISOString() },
      })}::jsonb`,
    }).where(and(
      sql`${environmentLeases.provider} is not distinct from ${source.provider}`,
      eq(environmentLeases.providerLeaseId, source.providerLeaseId!),
      sql`${environmentLeases.metadata} ? 'workspaceRestoreRecovery'`,
    )).returning({ id: environmentLeases.id });
    released += rows.length;
  }
  return released;
}


export type EnvironmentRuntimeService = ReturnType<typeof environmentRuntimeService>;
