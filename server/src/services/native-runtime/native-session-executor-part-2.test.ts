import { localProcessFamily, runningLocalProcessFamily } from "./native-workspace-owner-stop-proof.js";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import type { NativeSession } from "../../vendor/paperclip-runner/index.js";
import { readNativeSupervisorBusyError } from "./native-supervisor-busy-diagnostics.js";
import { NativePredecessorRetirementUnprovenError } from "./predecessor-retirement.js";
import { currentControllerProcess, observedProcessStartedAt } from "../controller-process-identity.js";
import { activeNativeExecutionRunIds } from "./native-active-runs.js";
import { onRetainedNativeSessionCleanupRelease } from "../retained-native-session-cleanup-notifications.js";
import { readIdleLocalWork, markIdleStartupComplete, markIdleIngressTracked } from "../idle-local-work.js";
import * as runnerCheckpoint from "./native-runner-checkpoint.js";
import * as harnessStorage from "./native-harness-backup-storage.js";
import * as stagedAttachmentRecovery from "./native-staged-attachment-recovery.js";
import * as controllerRecovery from "./native-controller-recovery.js";
import * as nativeSshCommandRunner from "./native-ssh-command-runner.js";
import * as adapterSsh from "@paperclipai/adapter-utils/ssh";
import * as ownerProof from "../owner-proof.js";
import { isSettledRemoteWarmControlState } from "./remote-warm-session-recovery.js";
import * as remoteWarmRecoveryRuntime from "./remote-warm-session-recovery.js";
import * as pluginTaskOwnership from "../plugin-task-ownership.js";
import { createReusableLeaseHandoff } from "../environment-lease-handoff.js";
import { DurablePrpControlPlane, dispatchToolCallback } from "../../vendor/paperclip-runner/index.js";
import * as environmentTaskRuntime from "../environment-task-runtime.js";
import * as pluginCredentialWriteback from "../plugin-task-credential-writeback.js";
import { pluginTaskResumeRefused, type PluginTaskResumeRefusal } from "../plugin-task-resume.js";
import {
  NATIVE_STAGED_ATTACHMENT_CHECKS,
  NATIVE_STAGED_ATTACHMENT_REFUSALS,
  nativeStagedAttachmentRefusal,
  type NativeStagedAttachmentRefusal,
} from "./native-staged-attachment-diagnostics.js";
import { hasAttachedTaskRunner } from "./attached-task-runners.js";
import * as pluginTaskRuntime from "./plugin-runner-task.js";
import * as completionFeedback from "./native-completion-feedback.js";
import { environmentTaskOperationSchema } from "@paperclipai/plugin-sdk";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { configuredEnvironment, configuredEnvironmentProjection } from "../../vendor/paperclip-runner/index.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { beginRunStartupStages, finishRunStartupStages, getRunStartupStage } from "../run-startup-stage.js";
import { TOOL_CALL_LOOP_REFUSAL_LIMIT, ToolCallLoopError, toolCallLoopContinuationKey } from "./repeated-tool-failure-guard.js";
import { enableReattachPhase, isReattachPhaseActive, joinReattachPhase, onReattachPhaseEnd, resetReattachPhaseForTests, type ReattachPhaseSummary } from "../heartbeat/run-admission.js";
import { createSystemRecovery, failSystemRecovery, reserveSystemRecoveryAttempt, SystemRecoveryFailure } from "../system-recovery-state.js";
import { registerRunStartHandover } from "../run-start-handover.js";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  access,
  chmod,
  cp,
  lstat,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { basename, dirname, join, posix, relative } from "node:path";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import {
  activityLog,
  agents,
  budgetReservations,
  heartbeatRuns,
  environmentLeases,
  executionWorkspaces,
  heartbeatRunEvents,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import {
  canonicalNativeRuntimeContextDigest,
  CURSOR_DISTRIBUTION_PINS,
  KIMI_DISTRIBUTION_CLOSURE_SHA256,
  QUALIFIED_ACPX_PROFILES,
  acpxRuntimeSessionDirectoryName,
  resolveAcpxRuntimeRoot,
  createPrpSemanticToolInputEnvelope,
  createPrpSemanticToolResultEnvelope,
  validatePrpStructuredRunResult,
  validatePrpEvent,
  parseNativeExecutionInput,
  executeNativeSession,
  createRunnerProviderLaunch,
  runnerLaunchRequirementsDigest,
  type RunnerProviderLaunchRequirements,
  type NativeExecutionInputV1,
  type NativeExecutionInputV3,
  type NativeExecutionInput,
  type PrpEvent,
  type PrpStructuredRunResult,
} from "@paperclipai/paperclip-runner";
import { HttpError } from "../../errors.js";
import { existsSync } from "node:fs";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { nativeSha256 } from "./canonical.js";
import { resolveRemoteProviderPackAuthority } from "./remote-provider-pack-authority.js";
import { REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, RemoteRunnerRecoveryError, readRemoteRunnerRecoveryError } from "./remote-runner-recovery-diagnostics.js";
import { REMOTE_RUNNER_RECONNECT_GRACE_MS } from "./native-runner-recovery-contract.js";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { AgentDirectoryOperationBusyError, agentDirectoryWorkingCopyService } from "../agent-directory-working-copies.js";
import { probeAgentDirectory } from "../agent-directory-probe.js";
import { AGENT_FILES_CONTRACT } from "../agent-file-store.js";
import { captureDirectorySnapshot, directorySnapshotSha256, serializeDirectorySnapshot } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { agentInstructionWorkingCopies } from "@paperclipai/db";
import * as noLaunchProofModule from "./native-maintenance-no-launch.js";
import { requiresExecutionReconciliation } from "@paperclipai/shared";
import { LocalRuntimeApiListenerClosedError } from "../../runtime-api.js";
import {
  NativeFinalizationMissingError,
  NativeSessionCleanupQuarantinedError,
  NativeSessionCloseUnrecoverableError,
  NativeProviderSideEffectPendingError,
  NativeProviderStateIncompatibleError,
  NativeProviderTerminalFailure,
  NativeGovernedWaitSettlementPendingError,
  NativeSessionProtocolIntegrityError,
} from "../../vendor/paperclip-runner/index.js";
import { continuesAutomatically, isRestartClassFailureCode } from "../continuation-cause.js";
import * as issueServiceModule from "../issues.js";
import * as runEventWriter from "../heartbeat-run-events.js";
import { NativePermissionDeclinedError } from "./native-permission-decline.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { resolvePaperclipRunnerNativeProviderInput } from "./provider-profile.js";
import {
  createNativeHarnessBackupStamp,
  verifyNativeHarnessBackupStamp,
} from "./native-harness-backup-stamp.js";
import * as liveApps from "./live-assigned-mcp-tools.js";
import { LIVE_APP_CONTRACT } from "./app-tool-contract.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";
import { prepareIsolatedCodexHome } from "../../vendor/paperclip-runner/testing.js";
import {
  LEGACY_V21_LOCAL_CODEX_TOOL_CONTRACT_FINGERPRINT,
  LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
  nativeToolContractFingerprintForTarget,
} from "./native-session-resume.js";
import { forwardRemoteMcpRequest } from "./remote-mcp-relay.js";
import { createCapabilityRunnerdProviderEnvironment } from "@paperclipai/paperclip-runner/live";
import * as nativeSessionResume from "./native-session-resume.js";
import * as nativeLeaseRenewal from "./native-execution-lease.js";
import * as retainedPackSource from "./retained-provider-pack-source.js";
import { buildNativeHeartbeatPreparationSpans, createNativeRunTrace } from "./native-run-trace.js";
import { NativeRunnerOwnershipUnverifiedError } from "./native-runner-ownership.js";
import type { AdapterRuntimeEvent } from "../../adapters/index.js";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { acknowledgedNativeStopExecutionHasStopped, isAcknowledgedNativeStop } from "../acknowledged-native-stop.js";
import { admittedNativeProviderPack, nativeProviderPackAdmissionPending, rememberAdmittedNativeProviderPack } from "./native-provider-pack-admission.js";
import { canonicalProviderPackJson } from "./remote-provider-pack-verification.js";
import * as providerPackAdmission from "./native-provider-pack-admission.js";
import * as providerArtifactStorage from "./native-provider-artifacts.js";
import * as providerArtifactCapture from "./native-provider-artifact-capture.js";
import * as nativeCredentialWriteback from "./native-credential-writeback.js";
import * as nativeCredentialEvents from "./native-credential-updates.js";
import * as nativeCredentialStores from "./native-credential-store.js";
import * as antigravityRelease from "./antigravity-release.js";
import { ANTIGRAVITY_PATCHED_CLOSURE_SHA256 } from "./remote-provider-pack.js";
import * as managedCredentialWriteback from "../managed-ai-credential-writeback.js";
import { completeManagedNativeCredentialTurn } from "./managed-native-credentials.js";
import * as nativeExecutionDriver from "./native-runner-execution-driver.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const distributions = JSON.parse(readFileSync(new URL("../../../../packages/paperclip-runner/antigravity-distributions.json", import.meta.url), "utf8"));

const usageRecorder = vi.hoisted(() => ({
  create: vi.fn<typeof import("../usage-receipts.js")["createRunUsageRecorder"]>(),
  capture: vi.fn<(receipt: AdapterUsageCheckpoint) => Promise<AdapterUsageCheckpoint>>(),
}));
vi.mock("../usage-receipts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../usage-receipts.js")>(),
  createRunUsageRecorder: usageRecorder.create,
}));

const wakeAnchor = vi.hoisted(() => ({ read: vi.fn(async (_db: unknown, _runId: string): Promise<number | null> => null) }));
vi.mock("./native-run-wake-anchor.js", () => ({ readNativeRunWakeRequestedAtMs: wakeAnchor.read }));

const usageDelivery = vi.hoisted(() => ({
  continuationCapture: vi.fn(async (_event: unknown) => undefined),
  createContinuation: vi.fn(async (_db: unknown, _input: unknown) => ({ capture: usageDelivery.continuationCapture })),
}));
vi.mock("./native-usage-delivery.js", () => ({
  createNativeUsageDelivery: vi.fn(async () => ({ capture: async () => undefined })),
  createNativeUsageContinuationDelivery: usageDelivery.createContinuation,
}));

const githubAccess = vi.hoisted(() => ({
  activate: vi.fn((_binding: { runId: string }) => vi.fn()),
  stop: vi.fn(async () => undefined),
  create: vi.fn(),
}));
vi.mock("./native-github-access.js", () => ({
  createNativeGitHubAccess: githubAccess.create,
}));

import {
  durableControlPlaneState,
  durableRunnerState,
  execution,
  leaseDb,
  type BackendFactoryOptions,
  type LeaseCoordinator,
  type RunnerTransportOptions,
} from "./__tests__/native-session-executor-harness.js";
const antigravityPack = vi.hoisted(() => ({ released: false, linuxClosure: "b".repeat(64) }));
vi.mock("./remote-provider-pack.js", async importOriginal => {
  const original = await importOriginal<typeof import("./remote-provider-pack.js")>();
  // The Linux patched closure is pinned by the image agent; this fixture stands in for it.
  return { ...original, ANTIGRAVITY_PATCHED_CLOSURE_SHA256: new Proxy({}, {
    get: (_target, key) => key === "linux-x64" ? antigravityPack.linuxClosure : original.ANTIGRAVITY_PATCHED_CLOSURE_SHA256[key as string],
  }) };
});
const state = vi.hoisted(() => ({
  localRuntimeApiUrl: vi.fn(() => "http://127.0.0.1:43219"),
  createAssignedMcpTools: vi.fn(),
  execute: vi.fn(),
  cleanup: vi.fn(),
  retireCleanup: vi.fn(),
  maintenanceIdle: vi.fn(() => true),
  drainMaintenance: vi.fn(async (): Promise<void> => undefined),
  createTransport: vi.fn((_options: RunnerTransportOptions) => ({
    transport: {},
  })),
  createBackend: vi.fn(
    (_input: NativeExecutionInputV1, _options: BackendFactoryOptions) => ({
      kind: "test",
    }),
  ),
  cancel: vi.fn(),
  copyBackCodexAuth: vi.fn(async () => "kept-host"),
  toolAuthorityDefinitions: vi.fn(
    async (_binding: Record<string, unknown>) => [],
  ),
  toolAuthorityExecute: vi.fn(),
  persistActivity: vi.fn(async (_db: unknown, input: { action: string }) => ({
    activity: {
      id:
        input.action === "native.cancellation_intent_recorded"
          ? "native-cancellation-audit"
          : "native-cancellation-ack-audit",
    },
    publication: {
      companyId: "company",
      payload: { action: input.action },
      pluginEvent: null,
    },
  })),
  publishActivity: vi.fn(),
  upsertRecoveryAction: vi.fn(async () => ({})),
  stageNativeRunnerWakeAttachments: vi.fn(
    async (): Promise<{
      attachments: Array<Record<string, unknown>>;
      cleanup: () => Promise<void>;
    }> => ({
      attachments: [],
      cleanup: vi.fn(async () => undefined),
    }),
  ),
  steeredCommentAttachments: vi.fn(async (): Promise<Map<string, { ids: string[]; byteSize: number }>> => new Map()),
  renderNativeRunnerStagedAttachmentPrompt: vi.fn(() => ""),
  resolveCurrentWakeCommentsBinding: vi.fn(
    async (): Promise<Record<string, unknown> | null> => null,
  ),
  assertCurrentWakeCommentsRead: vi.fn(async () => undefined),
  bundledPackManifestPath: null as string | null,
  bundledRunnerBinary: null as string | null,
  resolveRunnerBinary: vi.fn(() => "/tmp/paperclip-runnerd"),
  resolveRemoteRunnerBinary: vi.fn(async (input: { configuredPath?: string | null }) => input.configuredPath || "/tmp/paperclip-runnerd"),
  release: null as null | (() => void),
}));

vi.mock("../../runtime-api.js", async importOriginal => ({ ...await importOriginal<typeof import("../../runtime-api.js")>(), resolveLocalRuntimeApiUrl: state.localRuntimeApiUrl }));

const accountingEvents = vi.hoisted(() => ({ committed: undefined as undefined | ((event: PrpEvent, appendMs?: number) => Promise<void>), duplicate: undefined as undefined | ((event: PrpEvent) => Promise<void>), secrets: undefined as undefined | readonly string[] }));
vi.mock("./paperclip-control-plane-port.js", async importOriginal => {
  const original = await importOriginal<typeof import("./paperclip-control-plane-port.js")>();
  return { ...original, PaperclipControlPlanePort: class extends original.PaperclipControlPlanePort {
    constructor(...args: ConstructorParameters<typeof original.PaperclipControlPlanePort>) {
      super(...args);
      accountingEvents.committed = args[2]?.onCommittedEvent ? (event, appendMs = 0) => args[2]!.onCommittedEvent!(event, 1, appendMs) : undefined;
      accountingEvents.duplicate = args[2]?.onDuplicateEvent ? event => args[2]!.onDuplicateEvent!(event, 1) : undefined;
      accountingEvents.secrets = args[2]?.secrets;
    }
  } };
});

const grokCopyBack = vi.hoisted(() => vi.fn(async (_input: { readSandboxAuth: () => Promise<Buffer>; hostHomeDir: string }) => undefined));
vi.mock("@paperclipai/adapter-grok-local/server", async importOriginal => ({
  ...await importOriginal<typeof import("@paperclipai/adapter-grok-local/server")>(),
  copyBackGrokAuth: grokCopyBack,
}));

vi.mock("../../vendor/paperclip-runner/index.js", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("../../vendor/paperclip-runner/index.js")
  >();
  // Antigravity's release state is stubbed per test (qualified by default, pending for historical checks).
  const antigravityPending = { ...original.QUALIFIED_ACPX_PROFILES.antigravity, qualificationStatus: "pending" as const };
  const profiles = { ...original.QUALIFIED_ACPX_PROFILES };
  Object.defineProperty(profiles, "antigravity", { enumerable: true,
    get: () => antigravityPack.released ? original.QUALIFIED_ACPX_PROFILES.antigravity : antigravityPending });
  return {
    ...original,
    QUALIFIED_ACPX_PROFILES: profiles,
    bundledRemoteProviderPackManifestPath: vi.fn((moduleUrl?: string, target?: "linux-x64" | "linux-arm64") => state.bundledPackManifestPath ?? original.bundledRemoteProviderPackManifestPath(moduleUrl, target)),
    bundledRemoteRunnerBinary: () => state.bundledRunnerBinary ?? original.bundledRemoteRunnerBinary(),
    createNativeSessionBackend: state.createBackend,
    createRunnerdCodexTransport: state.createTransport,
    executeNativeSession: state.execute,
    settleRetainedRunnerdSession: state.cleanup,
    retainedRunnerdMaintenanceIsIdle: state.maintenanceIdle,
    drainRetainedRunnerdMaintenanceOperations: state.drainMaintenance,
    completeRetainedNativeSessionCleanup: state.retireCleanup,
    parsePaperclipQuestionSet: (value: unknown) => value,
  };
});

vi.mock("@paperclipai/adapter-codex-local/server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@paperclipai/adapter-codex-local/server")
  >()),
  copyBackCodexAuth: state.copyBackCodexAuth,
}));

vi.mock("./paperclip-runner-tool-authority.js", () => ({
  nativeToolTelemetryOperation: () => "other",
  PaperclipRunnerToolAuthority: class {
    close() {}
    async prepareDirectTools() {}
    readonly binding: Record<string, unknown>;

    constructor(_db: unknown, binding: Record<string, unknown>) {
      this.binding = binding;
    }

    async definitions() {
      return state.toolAuthorityDefinitions(this.binding);
    }

    async execute(call: unknown) {
      return state.toolAuthorityExecute(this.binding, call);
    }

    async recover(_call: unknown) {
      return null;
    }
  },
}));

vi.mock("./assigned-mcp-tools.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./assigned-mcp-tools.js")>(),
  createAssignedMcpTools: state.createAssignedMcpTools,
  getAssignedMcpGateway: () => ({}),
}));

vi.mock("./native-runner-file-handoff.js", () => ({
  stageNativeRunnerWakeAttachments: state.stageNativeRunnerWakeAttachments,
  steeredCommentAttachments: state.steeredCommentAttachments,
  renderNativeRunnerStagedAttachmentPrompt:
    state.renderNativeRunnerStagedAttachmentPrompt,
}));

const providerStateUnsaved = vi.hoisted(() => ({
  mark: vi.fn(async (_db: unknown, _binding: unknown) => true),
  clear: vi.fn(async (_db: unknown, _binding: unknown) => undefined),
}));
vi.mock("./native-provider-state-unsaved.js", () => ({
  markAcceptedRunProviderStateUnsaved: providerStateUnsaved.mark,
  clearRunProviderStateUnsaved: providerStateUnsaved.clear,
}));

vi.mock("./current-wake-comments.js", async importOriginal => ({
  ...await importOriginal<typeof import("./current-wake-comments.js")>(),
  resolveCurrentWakeCommentsBinding: state.resolveCurrentWakeCommentsBinding,
  assertCurrentWakeCommentsRead: state.assertCurrentWakeCommentsRead,
}));

vi.mock("../activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
  publishPluginDomainEvent: vi.fn(async () => undefined),
  persistActivity: state.persistActivity,
  publishActivity: state.publishActivity,
}));

vi.mock("../issue-recovery-actions.js", () => ({
  issueRecoveryActionService: () => ({
    upsertSourceScoped: state.upsertRecoveryAction,
  }),
}));

vi.mock("./native-codex-runner.js", () => ({
  resolvePaperclipRunnerBinary: state.resolveRunnerBinary,
  resolvePaperclipRunnerBinaryAsync: async (...args: unknown[]) => state.resolveRunnerBinary(...(args as [])),
  resolveRemotePaperclipRunnerBinary: state.resolveRemoteRunnerBinary,
  // Resolves through the (mocked) vendor bundle, like the production checks.
  verifiedBundledRemoteRunnerBinary: async () =>
    (await import("../../vendor/paperclip-runner/index.js")).bundledRemoteRunnerBinary(),
}));

import {
  continuingPendingInteractionIds,
  buildNativeProviderEnvironment,
  resolveNativeProviderEnvironment,
  buildNativeHarnessBackupManifest,
  buildNativeHarnessBackupManifestStreamed,
  cancelNativeSession,
  closeWarmNativeSessionsForEnvironment,
  claimWarmNativeInstructionCopy,
  priorLeaseReleaseWait,
  warmRetirementDirectoryWait,
  warmSessionReleaseWait,
  nativeSessionWorkspaceScope,
  reserveWarmNativeInstructionDirectory,
  closeIdleWarmNativeSessionsForRestart,
  parkIdleWarmNativeSessionsForShutdown,
  prepareIdleWarmNativeSessionsForSleep,
  warmRunnerParkDelayMs,
  LOCAL_WARM_IDLE_SESSION_LIMIT,
  WARM_IDLE_CLOSE_MAX_RETRIES,
  WARM_IDLE_CLOSE_RETRY_MS,
  warmRetainedRunnerStopWait,
  readNativeSessionIdleWork,
  createGovernedWaitEventObservation,
  createRemoteRunnerProcessLauncher,
  createRunnerdBackend,
  scopedRunnerdStateRoot,
  noteRemoteBootstrapRestartProven,
  recordRemoteBootstrapRestartProof,
  hasRemoteBootstrapRestartProof,
  takeRemoteBootstrapRestartProof,
  unidentifiedLocalRunnerProvenAbsent,
  executePaperclipNativeSession,
  sessionToolAuthorityCount,
  detachNativeSessionsForRestart,
  NativeControllerDetachedForRestartError,
  NativeCancellationPendingRecoveryError,
  getNativeSessionSteeringState,
  NativeSessionSteeringError,
  assertRemoteRunnerBuildMetadata,
  nativeSessionFailureDisposition,
  nativeProviderRecoveryEvidence,
  nativeFailedRunRetryStateIsSafe,
  verifyStoppedNativeSessionForContinuation,
  verifyStoppedNativeSessionForReplacement,
  nativePreProviderRetryAfterCleanupStateIsSafe,
  reconcileRetainedNativeSessionCleanup,
  retainedNativeCleanupJournalMatches,
  nativeProviderUsageLimitFromEvent,
  nativeSessionFailureSourceCode,
  nativeStartupFailureMessage,
  NATIVE_PROVIDER_SESSION_CLOSED,
  NATIVE_PROVIDER_STARTUP_REJECTED,
  nativeRemoteStartupRejectionCode,
  nativeRunnerExitedBeforeSessionOpen,
  NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER,
  nativeRepeatedStartupFailureAction,
  nativePreviousStartupFailureSignature,
  nativeStartupFailureSignature,
  nativeSessionRecoveryProjection,
  nativeGovernedWaitResult,
  nativeConversationReplyResult,
  nativeToolsRefreshWaitResult,
  nativeToolCallLoopWaitResult,
  SessionAuthorityEpoch,
  parseRemoteExecutableCandidate,
  buildRemoteCodexLauncherCommand,
  mayUsePreinstalledRunnerArtifact,
  nativeUsageCostUsd,
  nativeUsageBiller,
  normalizeNativeUsage,
  resolveNativeBilling,
  parseRemoteRunnerProcessIdentity,
  REMOTE_RUNNER_CHILD_LAUNCH_SCRIPT,
  REMOTE_RUNNER_STALE_LINEAGE_STOP_SCRIPT,
  REMOTE_RUNNER_PROCESS_STDERR_FILE,
  REMOTE_RUNNER_AUTHORITY_ARCHIVE_SCRIPT,
  verifyRemoteRunnerReattachment,
  stopStaleRemoteRunnerBeforeBootstrap,
  verifyRemoteRunnerOrSettledExit,
  nativeRecoveryCommandUnanswered,
  nativeUnansweredRunnerReplacementDisposition,
  nativeAdmittedProviderAttemptLimit,
  readRemoteProviderPackManifest,
  verifyRemoteProviderPackManifest,
  prepareRemoteProviderPackOnTarget,
  resolveRemoteProviderPackSource,
  readBundledRemoteProviderPackManifest,
  providerSessionIdentityFromDurableProviderState,
  remoteResumeProviderSessionIdentity,
  durableProviderCheckpointFailureReason,
  providerSessionIdentityTransitionIsAllowed,
  providerPlanMarkdown,
  remoteCheckpointIncompleteFailure,
  resolveRemoteRunnerTransportMode,
  renewNativeSessionExecutionLease,
  runtimeInputLifecycleMetric,
  firstMeaningfulAgentEventKind,
  localDirectoryByteSize,
  runtimeQuestionFallbackFromEvent,
  resolveNativeRuntimeRequest,
  resolveNativeHarnessPersistenceProfile,
  prepareNativeSessionOpenTimeoutRetry,
  runnerdStateProvesIncompleteBootstrap,
  semanticProviderPlanMarkdown,
  sha256DirectoryTree,
  stageRemoteRunnerDirectory,
  stageRemoteRunnerFile,
  steerNativeSession,
  syncRemoteRunnerDirectoryOut,
  isTransientRemoteCheckpointReadFailure,
  remoteProviderStateUnreadable,
  retryTransientRemoteCheckpointRead,
  verifyNativeHarnessBackup,
  verifyNativeHarnessBackupStreamed,
  shouldRestoreNativeHarnessBackupIntoSandbox,
  remoteProviderStateNeverOpened,
  providerSessionReplaceableAfterStateLoss,
  NATIVE_HARNESS_STATE_MISMATCH,
  captureClaimTimeRemoteBootstrapProof,
  restoreRemoteSuspendedRunnerCheckpoint,
  retireAndRelaunchSettledWarmPluginTask,
} from "./native-session-executor.js";
import { sameRunResumeClaimEntry } from "./scheduled-resume-continuation.js";
import { onNativeRunnerEvidence } from "./native-runner-evidence-signal.js";

beforeEach(() => { vi.stubEnv("PAPERCLIP_WARM_RUNNER_PARK_DELAY_MS", "0"); });
beforeEach(() => {
  state.localRuntimeApiUrl.mockReset().mockReturnValue("http://127.0.0.1:43219");
  // These transport-wiring fixtures use a partial Db double and synthetic IDs.
  // The real selector/bootstrap proof is exercised with Postgres by the durable
  // discovery and diskless admission suites, not by this backend unit boundary.
  vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
  state.drainMaintenance.mockReset().mockResolvedValue(undefined);
  usageRecorder.capture.mockReset().mockImplementation(async receipt => receipt);
  usageRecorder.create.mockReset().mockResolvedValue({ capture: usageRecorder.capture,
    complete: vi.fn(async () => ({ complete: true })), persistFailure: vi.fn(async () => undefined) });
  state.bundledPackManifestPath = null;
  state.bundledRunnerBinary = null;
  state.createAssignedMcpTools.mockReset();
  state.resolveRunnerBinary.mockReset().mockReturnValue("/tmp/paperclip-runnerd");
  state.resolveRemoteRunnerBinary.mockReset().mockImplementation(async (input: { configuredPath?: string | null }) => input.configuredPath || "/tmp/paperclip-runnerd");
  state.resolveCurrentWakeCommentsBinding.mockReset().mockResolvedValue(null);
  state.assertCurrentWakeCommentsRead.mockReset().mockResolvedValue(undefined);
  rmSync(join(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", "durable-sessions"), { recursive: true, force: true });
});

describe("reused plugin task lease rotation without same_provider_task", () => {
  type WorkerTaskParams = {
    taskId: string;
    creationOperationId?: string;
    operation: { kind: string; identity?: Record<string, unknown> };
  };

  async function seedReusablePluginLeaseFixture(options: {
    prefix: string;
    initialProviderLeaseId: string;
    run1Status: "running" | "succeeded";
    runnerTaskSessionRetained?: boolean;
    retentionReceipt?: boolean;
    releaseResumeOnly?: boolean;
    workerCall: (method: string, params: WorkerTaskParams) => Promise<Record<string, unknown> | undefined>;
  }) {
    const dbModule = await import("@paperclipai/db");
    const { eq } = await import("drizzle-orm");
    const { resolveExternalTestDatabaseUrl } = await import("../../__tests__/helpers/external-test-database.js");
    const { environmentService } = await import("../environments.js");
    const { environmentRuntimeService } = await import("../environment-runtime.js");
    const { resolveEnvironmentExecutionTarget } = await import("../environment-execution-target.js");
    const { remoteTerminationReceipt } = await import("../remote-execution-termination.js");
    const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TEST_DATABASE_URL");
    const temporary = externalUrl
      ? { connectionString: externalUrl, cleanup: () => dbModule.closeRegisteredClients(externalUrl) }
      : await (await import("../../__tests__/helpers/embedded-postgres.js")).startEmbeddedPostgresTestDatabase(`${options.prefix}-`);
    const pgDb = dbModule.createDb(temporary.connectionString);
    const prevStateDir = process.env.PAPERCLIP_RUNNER_STATE_DIR;
    const stateDir = await mkdtemp(join(tmpdir(), `${options.prefix}-state-`));
    process.env.PAPERCLIP_RUNNER_STATE_DIR = stateDir;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const normalizedSessionId = randomUUID();
    const pluginKey = `fixture-${options.prefix}-${pluginId.slice(0, 8)}`;
    const provider = `plugin:${pluginKey}:tasks`;
    const credHome = join(stateDir, "cred-home");
    await mkdir(credHome, { recursive: true });
    await writeFile(join(credHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-fixture" }), { mode: 0o600 });

    const { permissionPolicy: _permissionPolicy, ...claudeProfile } = QUALIFIED_ACPX_PROFILES.claude;
    const first = {
      ...execution,
      schema: "paperclip.native-execution-input.v5" as const,
      executionMode: "default" as const,
      planningContext: null,
      runtimeContext: nativeRuntimeContextFixture(),
      binding: { ...execution.binding, companyId, agentId, issueId, runId: run1Id, executionWorkspaceId: workspaceId },
      provider: options.releaseResumeOnly
        ? { kind: "acpx" as const, agent: "claude" as const, model: "claude-sonnet-4-6", permissionMode: "approve-all" as const, profile: claudeProfile }
        : { kind: "codex" as const, model: null, approvalPolicy: "never" as const },
      session: {
        ...execution.session,
        driverKind: options.releaseResumeOnly ? ("acpx_runtime" as const) : ("codex_app_server" as const),
        normalizedSessionId,
        lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
      },
    } as NativeExecutionInput;
    parseNativeExecutionInput(first);
    const next = { ...first, binding: { ...first.binding, runId: run2Id } };

    await pgDb.insert(dbModule.companies).values({
      id: companyId,
      name: `Reusable ${options.prefix}`,
      issuePrefix: `R${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}`,
    });
    await pgDb.insert(dbModule.agents).values({
      id: agentId,
      companyId,
      name: "Codex Fixture",
      adapterType: "paperclip_runner",
    });
    await pgDb.insert(dbModule.issues).values({
      id: issueId,
      companyId,
      title: "Reusable warm plugin task lease rotation",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await pgDb.insert(dbModule.plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `fixture-${options.prefix}`,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
      } as never,
    });
    await pgDb.insert(dbModule.environments).values({
      id: environmentId,
      name: `Reusable Plugin ${environmentId}`,
      driver: "plugin",
      status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} },
    });
    await pgDb.insert(dbModule.heartbeatRuns).values([
      {
        id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: normalizedSessionId,
        scopeKind: "issue", invocationSource: "manual", status: options.run1Status, runtimeMode: "native",
        runnerProfileJson: { nativeExecutionInput: first },
      },
      {
        id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: normalizedSessionId,
        scopeKind: "issue", invocationSource: "manual", status: "running", runtimeMode: "native",
      },
    ]);
    await pgDb.update(dbModule.issues).set({ executionRunId: run1Id }).where(eq(dbModule.issues.id, issueId));
    await pgDb.insert(dbModule.nativeRunFinalizations).values([
      { runId: run1Id, companyId, issueId, phase: options.run1Status === "succeeded" ? "committed" : "pending", attempt: 0 },
      { runId: run2Id, companyId, issueId, phase: "pending", attempt: 0 },
    ]);

    const envSvc = environmentService(pgDb);
    const pin = {
      driver: "plugin",
      pluginId,
      pluginKey,
      driverKey: "tasks",
      runnerTaskLease: true,
      runnerTaskLifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    };
    const lease1 = await envSvc.acquireLease({
      companyId,
      environmentId,
      issueId,
      heartbeatRunId: run1Id,
      leasePolicy: "reuse_by_environment",
      provider,
      providerLeaseId: options.initialProviderLeaseId,
      metadata: { ...pin, agentId },
    });
    const envRow = (await pgDb.select().from(dbModule.environments).where(eq(dbModule.environments.id, environmentId)))[0]!;
    const workers: Pick<import("../plugin-worker-manager.js").PluginWorkerManager, "isRunning" | "getWorker" | "call"> = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] } as ReturnType<import("../plugin-worker-manager.js").PluginWorkerManager["getWorker"]>),
      call: vi.fn((_id, method, params) => options.workerCall(method, params as WorkerTaskParams)) as import("../plugin-worker-manager.js").PluginWorkerManager["call"],
    };
    const runtime = environmentRuntimeService(pgDb, {
      pluginWorkerManager: workers as unknown as import("../plugin-worker-manager.js").PluginWorkerManager,
    });
    const resolveTarget = (lease: typeof lease1) => resolveEnvironmentExecutionTarget({
      db: pgDb,
      companyId,
      environment: envRow as never,
      leaseId: lease.id,
      leaseMetadata: (lease.metadata as Record<string, unknown> | null) ?? null,
      lease: lease as never,
      adapterType: "paperclip_runner",
      environmentRuntime: runtime,
      supportsTasks: true,
    });
    const retainAndRotateLease1 = async (identity: {
      runnerInstanceId: string;
      environmentLeaseId: string;
      runId: string;
      normalizedSessionId: string;
      turnId: string;
      itemId: string;
    }, nextProviderLeaseId = options.initialProviderLeaseId) => {
      await pgDb.update(dbModule.heartbeatRuns).set({ status: "succeeded" }).where(eq(dbModule.heartbeatRuns.id, run1Id));
      const [latest] = await pgDb.select().from(environmentLeases).where(eq(environmentLeases.id, lease1.id));
      await pgDb.update(environmentLeases).set({
        status: "retained",
        metadata: {
          ...latest!.metadata,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: false,
          ...(options.runnerTaskSessionRetained ? { runnerTaskSessionRetained: true } : {}),
          runnerTaskIdentity: {
            runnerId: identity.runnerInstanceId,
            leaseId: lease1.id,
            runId: run1Id,
            sessionId: normalizedSessionId,
            turnId: identity.turnId,
            itemId: identity.itemId,
          },
          ...(options.retentionReceipt ? {
            remoteExecutionTermination: remoteTerminationReceipt(
              { id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: options.initialProviderLeaseId },
              { providerLeaseId: options.initialProviderLeaseId, state: "stopped" },
            ),
          } : {}),
        },
      }).where(eq(environmentLeases.id, lease1.id));
      const [lease1Retained] = await pgDb.select().from(environmentLeases).where(eq(environmentLeases.id, lease1.id));
      const lease2 = await envSvc.acquireLease({
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: run2Id,
        leasePolicy: "reuse_by_environment",
        replacesReusableLeaseId: lease1.id,
        provider,
        providerLeaseId: nextProviderLeaseId,
        metadata: {
          ...lease1Retained!.metadata,
          agentId,
          runnerTaskReused: true,
          runnerTaskPreviousLeaseId: lease1.id,
        },
      });
      await pgDb.update(dbModule.issues).set({ executionRunId: run2Id }).where(eq(dbModule.issues.id, issueId));
      return { lease1Retained: lease1Retained!, lease2 };
    };
    const writeAuthority = async (root: string, identity: Record<string, unknown>, lifecycle: string) => {
      await mkdir(join(root, "control-plane"), { recursive: true });
      await mkdir(join(root, "runner"), { recursive: true });
      await writeFile(join(root, "control-plane", "control-plane-state.json"), JSON.stringify(durableControlPlaneState(identity)));
      await writeFile(join(root, "runner", "runner-state.json"), JSON.stringify(durableRunnerState(identity, lifecycle)));
    };
    const cleanup = async () => {
      await closeWarmNativeSessionsForEnvironment({ environmentId, reason: "test cleanup" }).catch(() => undefined);
      await pgDb.$client.end({ timeout: 1 }).catch(() => undefined);
      await temporary.cleanup().catch(() => undefined);
      if (prevStateDir === undefined) delete process.env.PAPERCLIP_RUNNER_STATE_DIR;
      else process.env.PAPERCLIP_RUNNER_STATE_DIR = prevStateDir;
      await rm(stateDir, { recursive: true, force: true });
    };

    return {
      dbModule, eq, pgDb, companyId, agentId, issueId, environmentId, run1Id, run2Id, normalizedSessionId,
      stateDir,
      credHome: options.releaseResumeOnly ? undefined : credHome,
      first, next, lease1, runtime, resolveTarget, retainAndRotateLease1, writeAuthority, cleanup,
    };
  }

  it.each([false, true])("retires an incompatible warm plugin task on a rotated reuse_by_environment lease without same_provider_task (releaseResumeOnly: %s)", async (releaseResumeOnly) => {
    let task1Stopped = false;
    let advertiseConfiguredEnv = false;
    let identity1!: { runId: string; normalizedSessionId: string; runnerInstanceId: string; environmentLeaseId: string; turnId: string; itemId: string };
    const fixture = await seedReusablePluginLeaseFixture({
      prefix: releaseResumeOnly ? "retire-rel" : "retire-warm",
      initialProviderLeaseId: "task-1",
      run1Status: "running",
      releaseResumeOnly,
      workerCall: async (method, params) => {
        if (method === "environmentAcquireLease") {
          return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
        }
        if (method !== "environmentTask") return undefined;
        switch (params.operation.kind) {
          case "status":
            return { kind: "status", taskId: params.taskId, phase: task1Stopped ? "completed" : "running", executionStopped: task1Stopped, sessionStateAvailable: true };
          case "stop":
            if (params.taskId === "task-1") task1Stopped = true;
            return { kind: "accepted", taskId: params.taskId };
          case "read_state":
            return { kind: "state", taskId: params.taskId, state: { ...durableRunnerState(identity1, "suspended"), ...params.operation.identity } };
          case "describe":
            return {
              kind: "description", taskId: params.taskId, launchPreparationVersion: 1, projectAuthCheckVersion: 1, warmTaskVersion: 1,
              ...(advertiseConfiguredEnv ? { configuredEnvironmentVersion: 1 } : {}),
              runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
            };
          default:
            return { kind: "accepted", taskId: params.taskId };
        }
      },
    });
    identity1 = {
      runId: fixture.run1Id,
      normalizedSessionId: fixture.normalizedSessionId,
      runnerInstanceId: randomUUID(),
      environmentLeaseId: fixture.lease1.id,
      turnId: "turn-1",
      itemId: "item-1",
    };

    const resumeSpy = vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume");
    const ownerSpy = vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner");

    try {
      const target1 = await fixture.resolveTarget(fixture.lease1);
      const validated = validatePrpStructuredRunResult({
        schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "done",
        completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
        evidence: [], verification: [], artifacts: [], attentionRequests: [],
      });
      if (!validated.ok) throw new Error("Invalid completion fixture");

      let scopedRoot = "";
      const firstSession = {
        close: vi.fn(async () => {
          await fixture.runtime.task({ companyId: fixture.companyId, leaseId: fixture.lease1.id, operation: { kind: "stop" } });
          await fixture.runtime.task({ companyId: fixture.companyId, leaseId: fixture.lease1.id, operation: { kind: "status" } });
          await fixture.runtime.task({ companyId: fixture.companyId, leaseId: fixture.lease1.id, operation: { kind: "complete" } });
          await fixture.writeAuthority(scopedRoot, identity1, "suspended");
        }),
      };

      state.execute.mockReset()
        .mockImplementationOnce(async options => {
          state.createTransport.mockClear();
          state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
          scopedRoot = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
          await fixture.writeAuthority(scopedRoot, identity1, "ready");
          await options.onSession?.(firstSession);
          return {
            result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: identity1.turnId,
            normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
            driverKind: fixture.first.session.driverKind, driverVersion: "1",
            nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
          };
        })
        .mockImplementationOnce(async options => {
          await options.onSession?.({ close: vi.fn(async () => undefined) });
          return {
            result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: "turn-2",
            normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
            driverKind: fixture.first.session.driverKind, driverVersion: "1",
            nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
          };
        });

      const runnerEnv = {
        ...(releaseResumeOnly ? { ANTHROPIC_API_KEY: "synthetic-fixture" } : {}),
        PAPERCLIP_CONFIGURED_ENV_KEYS: '["FEATURE_FLAG"]',
        FEATURE_FLAG: "on",
      };
      await expect(executePaperclipNativeSession({
        db: fixture.pgDb, execution: fixture.first, runnerInstanceId: identity1.runnerInstanceId, useRunnerd: true, runnerIngressAuthorized: true,
        ...(fixture.credHome ? { managedAiCredentialHome: fixture.credHome } : {}),
        managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: runnerEnv, runnerExecutionTarget: target1,
      })).resolves.toMatchObject({ exitCode: 0 });

      const { lease2 } = await fixture.retainAndRotateLease1(identity1);
      const target2 = await fixture.resolveTarget(lease2);
      advertiseConfiguredEnv = !releaseResumeOnly;
      let secondExecution: NativeExecutionInput = fixture.next;
      if (releaseResumeOnly && "runtimeContext" in fixture.next) {
        const instrDir = join(fixture.stateDir, "instr");
        await mkdir(instrDir, { recursive: true });
        await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
        const { aggregateDigest: _drop, ...baseContext } = fixture.next.runtimeContext;
        const updatedContext = {
          ...baseContext,
          instructions: {
            ...baseContext.instructions,
            bundle: { ...baseContext.instructions.bundle, rootPath: instrDir },
          },
          mcp: { ...baseContext.mcp, assignmentSetId: "paperclip.live-apps.v1" },
        };
        secondExecution = {
          ...fixture.next,
          runtimeContext: {
            ...updatedContext,
            aggregateDigest: canonicalNativeRuntimeContextDigest(updatedContext),
          },
        };
      }

      await expect(executePaperclipNativeSession({
        db: fixture.pgDb, execution: secondExecution, runnerInstanceId: randomUUID(), useRunnerd: true, runnerIngressAuthorized: true,
        ...(fixture.credHome ? { managedAiCredentialHome: fixture.credHome } : {}),
        managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: runnerEnv, runnerExecutionTarget: target2,
      })).resolves.toMatchObject({ exitCode: 0 });

      expect(firstSession.close).toHaveBeenCalledOnce();
      expect(ownerSpy.mock.calls.at(-1)?.[0]).toMatchObject({ taskId: "task-2", resumeFrom: "task-1" });
      expect(resumeSpy).toHaveBeenCalled();
    } finally {
      resumeSpy.mockRestore();
      ownerSpy.mockRestore();
      await fixture.cleanup();
    }
  }, 60_000);

  it("validates rotated resumed leases via resolvePluginTaskResume(allowSameProviderTask) and still requires resumeFrom when task IDs differ", async () => {
    let identity1!: { runId: string; normalizedSessionId: string; runnerInstanceId: string; environmentLeaseId: string; turnId: string; itemId: string };
    const fixture = await seedReusablePluginLeaseFixture({
      prefix: "resumed-skip",
      initialProviderLeaseId: "shared-task-1",
      run1Status: "succeeded",
      runnerTaskSessionRetained: true,
      retentionReceipt: false,
      workerCall: async (_method, params) => {
        if (params.operation.kind === "status") {
          return { kind: "status", taskId: params.taskId, phase: "running", executionStopped: false, sessionStateAvailable: true };
        }
        if (params.operation.kind === "describe") {
          return { kind: "description", taskId: params.taskId, launchPreparationVersion: 1, projectAuthCheckVersion: 1, warmTaskVersion: 1, runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` } };
        }
        if (params.operation.kind === "read_state") {
          return { kind: "state", taskId: params.taskId, state: durableRunnerState(identity1, "suspended") };
        }
        return { kind: "accepted", taskId: params.taskId };
      },
    });
    identity1 = {
      runId: fixture.run1Id,
      normalizedSessionId: fixture.normalizedSessionId,
      runnerInstanceId: "plugin-runner-1",
      environmentLeaseId: fixture.lease1.id,
      turnId: "turn-1",
      itemId: "item-1",
    };

    const resumeSpy = vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume");
    const ownerSpy = vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner");

    try {
      const { lease2 } = await fixture.retainAndRotateLease1(identity1);
      state.createBackend.mockClear();
      state.createTransport.mockClear();
      await createRunnerdBackend({ db: leaseDb(fixture.first), execution: fixture.first, runnerInstanceId: identity1.runnerInstanceId });
      state.createBackend.mock.calls[0]![1].codexTransportFactory!();
      const scopedRoot = state.createTransport.mock.calls[0]![0].stateDirectory!;
      await mkdir(join(scopedRoot, "control-plane"), { recursive: true });
      await mkdir(join(scopedRoot, "runner"), { recursive: true });
      await writeFile(join(scopedRoot, "control-plane", "control-plane-state.json"), JSON.stringify({
        ...durableControlPlaneState(identity1),
        commands: [{ type: "turn.start", status: "completed" }],
        committedEvents: [{ eventType: "run.terminal", envelope: { ...identity1, payload: { reportedWorkDisposition: "done" } } }],
      }));
      await writeFile(join(scopedRoot, "runner", "runner-state.json"), JSON.stringify(durableRunnerState(identity1, "suspended")));

      const description = {
        kind: "description" as const, taskId: "shared-task-1",
        launchPreparationVersion: 1 as const, projectAuthCheckVersion: 1 as const, warmTaskVersion: 1 as const,
        runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
      };
      const runnerTaskFor = (operation: unknown, context?: { expectedTaskId?: string }) => fixture.runtime.task({
        companyId: fixture.companyId,
        leaseId: lease2.id,
        operation: environmentTaskOperationSchema.parse(operation),
        ...(context?.expectedTaskId !== undefined ? { expectedTaskId: context.expectedTaskId } : {}),
      });

      state.createBackend.mockClear();
      await expect(createRunnerdBackend({
        db: fixture.pgDb, execution: fixture.next, runnerInstanceId: "plugin-runner-2", runnerIngressAuthorized: true,
        managedAiCredentialHome: fixture.credHome!, managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: {}, pluginTaskDescription: description,
        runnerExecutionTarget: {
          kind: "remote", transport: "sandbox", environmentId: fixture.environmentId, leaseId: lease2.id, remoteCwd: ".",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "shared-task-1" }, runnerTask: runnerTaskFor,
        },
      })).resolves.toBeDefined();

      expect(resumeSpy).toHaveBeenCalledWith(fixture.pgDb, expect.objectContaining({
        leaseId: lease2.id,
        priorIdentity: {
          runnerInstanceId: identity1.runnerInstanceId,
          environmentLeaseId: identity1.environmentLeaseId,
          runId: identity1.runId,
          normalizedSessionId: identity1.normalizedSessionId,
        },
        allowSameProviderTask: true,
      }));
      expect(ownerSpy).toHaveBeenCalledWith(expect.objectContaining({
        taskId: "shared-task-1", resumeFrom: undefined, priorIdentity: identity1,
      }));
      await expect(ownerSpy.mock.calls.at(-1)![0].task({ kind: "read_state", identity: identity1 })).resolves.toMatchObject({
        kind: "state", taskId: "shared-task-1",
      });

      // Even if a driver returns outcome === "resumed" with a changed task ID, stop proof & resumeFrom are still enforced.
      await fixture.pgDb.update(environmentLeases).set({ providerLeaseId: "driver-changed-task-2" })
        .where(fixture.eq(environmentLeases.id, lease2.id));
      await expect(createRunnerdBackend({
        db: fixture.pgDb, execution: fixture.next, runnerInstanceId: "plugin-runner-2", runnerIngressAuthorized: true,
        managedAiCredentialHome: fixture.credHome!, managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: {}, pluginTaskDescription: { ...description, taskId: "driver-changed-task-2" },
        runnerExecutionTarget: {
          kind: "remote", transport: "sandbox", environmentId: fixture.environmentId, leaseId: lease2.id, remoteCwd: ".",
          sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "driver-changed-task-2" }, runnerTask: runnerTaskFor,
        },
      })).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_not_stopped)");

      // Replacement outcome enforces resolvePluginTaskResume as well.
      await fixture.pgDb.update(environmentLeases).set({
        providerLeaseId: "replacement-task-2",
        metadata: { ...lease2.metadata, runnerTaskReused: false },
      }).where(fixture.eq(environmentLeases.id, lease2.id));
      await expect(createRunnerdBackend({
        db: fixture.pgDb, execution: fixture.next, runnerInstanceId: "plugin-runner-2", runnerIngressAuthorized: true,
        managedAiCredentialHome: fixture.credHome!, managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: {}, pluginTaskDescription: { ...description, taskId: "replacement-task-2" },
        runnerExecutionTarget: {
          kind: "remote", transport: "sandbox", environmentId: fixture.environmentId, leaseId: lease2.id, remoteCwd: ".",
          sandboxLeaseAcquisition: { outcome: "replacement", providerLeaseId: "replacement-task-2" }, runnerTask: runnerTaskFor,
        },
      })).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_not_stopped)");
      expect(resumeSpy).toHaveBeenCalledTimes(3);
    } finally {
      resumeSpy.mockRestore();
      ownerSpy.mockRestore();
      await fixture.cleanup();
    }
  }, 60_000);

  it("authorizes remoteWarmRecovery reuseProcess=false after a release-parked chained warm lease", async () => {
    let task1Stopped = false;
    let runnerTaskIdentity = {
      runId: "",
      normalizedSessionId: "",
      runnerInstanceId: randomUUID(),
      environmentLeaseId: "",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const fixture = await seedReusablePluginLeaseFixture({
      prefix: "warm-reuse-false-chain",
      initialProviderLeaseId: "task-1",
      run1Status: "running",
      releaseResumeOnly: true,
      workerCall: async (method, params) => {
        if (method === "environmentAcquireLease") {
          return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
        }
        if (method !== "environmentTask") return undefined;
        switch (params.operation.kind) {
          case "status":
            return { kind: "status", taskId: params.taskId, phase: task1Stopped ? "completed" : "running", executionStopped: task1Stopped, sessionStateAvailable: true };
          case "stop":
            if (params.taskId === "task-1") task1Stopped = true;
            return { kind: "accepted", taskId: params.taskId };
          case "read_state":
            return { kind: "state", taskId: params.taskId, state: { ...durableRunnerState(runnerTaskIdentity, "suspended"), ...params.operation.identity } };
          case "release":
            return { kind: "released", taskId: params.taskId };
          case "describe":
            return {
              kind: "description", taskId: params.taskId, launchPreparationVersion: 1, projectAuthCheckVersion: 1,
              warmTaskVersion: 1, releaseResumeVersion: 1, resumeIdentityVersion: 1, configuredEnvironmentVersion: 1,
              runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
            };
          default:
            return { kind: "accepted", taskId: params.taskId };
        }
      },
    });
    const identity1 = {
      runId: fixture.run1Id,
      normalizedSessionId: fixture.normalizedSessionId,
      runnerInstanceId: runnerTaskIdentity.runnerInstanceId,
      environmentLeaseId: fixture.lease1.id,
      turnId: "turn-1",
      itemId: "item-1",
    };
    const identity2 = {
      ...identity1,
      runId: fixture.run2Id,
      turnId: "turn-2",
      itemId: "item-2",
    };
    runnerTaskIdentity = identity2;
    const run3Id = randomUUID();
    const third = { ...fixture.next, binding: { ...fixture.next.binding, runId: run3Id } } as NativeExecutionInput;
    const instrDir = join(fixture.stateDir, "instr");
    await mkdir(instrDir, { recursive: true });
    await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
    if ("runtimeContext" in third) {
      third.runtimeContext = structuredClone(third.runtimeContext);
      third.runtimeContext.instructions = {
        ...third.runtimeContext.instructions,
        bundle: { ...third.runtimeContext.instructions.bundle, rootPath: instrDir },
      };
      third.runtimeContext.mcp = { ...third.runtimeContext.mcp, assignmentSetId: "paperclip.live-apps.v1" };
      third.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(third.runtimeContext);
    }

    const resumeSpy = vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume");
    const validated = validatePrpStructuredRunResult({
      schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "done",
      completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
      evidence: [], verification: [], artifacts: [], attentionRequests: [],
    });
    if (!validated.ok) throw new Error("Invalid completion fixture");

    const { environmentService } = await import("../environments.js");
    const envSvc = environmentService(fixture.pgDb);
    const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
    const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
    let restoreSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
      const target1 = await fixture.resolveTarget(fixture.lease1);
      let root1 = "";
      const releaseOnlySession = { close: vi.fn(async () => undefined) };
      state.execute.mockReset()
        .mockImplementationOnce(async options => {
          state.createTransport.mockClear();
          state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
          root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
          await fixture.writeAuthority(root1, identity1, "ready");
          await options.onSession?.(releaseOnlySession);
          return {
            result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: identity1.turnId,
            normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
            driverKind: fixture.first.session.driverKind, driverVersion: "1",
            nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
          };
        })
        .mockImplementationOnce(async options => {
          await options.onSession?.(releaseOnlySession);
          return {
            result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: identity2.turnId,
            normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
            driverKind: fixture.next.session.driverKind, driverVersion: "1",
            nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
          };
        })
        .mockImplementationOnce(async options => {
          await options.onSession?.({ close: vi.fn(async () => undefined) });
          return {
            result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: "turn-3",
            normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
            driverKind: third.session.driverKind, driverVersion: "1",
            nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
          };
        });

      await expect(executePaperclipNativeSession({
        db: fixture.pgDb, execution: fixture.first, runnerInstanceId: identity1.runnerInstanceId, useRunnerd: true, runnerIngressAuthorized: true,
        managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: runnerEnv, runnerExecutionTarget: target1,
      })).resolves.toMatchObject({ exitCode: 0 });
      await closeIdleWarmNativeSessionsForRestart();

      // Simulate run1 parked via release -> run2 reusing lease1 (inheriting run1's runnerTaskIdentity) and also parking via release.
      await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({ status: "succeeded" }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
      await fixture.pgDb.update(environmentLeases).set({
        status: "retained",
        metadata: {
          ...fixture.lease1.metadata,
          runnerTaskDispatched: true, runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false,
          runnerTaskIdentity: {
            runnerId: identity1.runnerInstanceId, leaseId: fixture.lease1.id, runId: fixture.run1Id,
            sessionId: fixture.normalizedSessionId, turnId: identity1.turnId, itemId: identity1.itemId,
          },
        },
      }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
      const [lease1Retained] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
      const lease2 = await envSvc.acquireLease({
        companyId: fixture.companyId, environmentId: fixture.environmentId, issueId: fixture.issueId,
        heartbeatRunId: fixture.run2Id, leasePolicy: "reuse_by_environment", replacesReusableLeaseId: fixture.lease1.id,
        provider: fixture.lease1.provider, providerLeaseId: "task-1",
        metadata: { ...lease1Retained!.metadata, agentId: fixture.agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: fixture.lease1.id },
      });
      await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id }).where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
      const target2 = await fixture.resolveTarget(lease2);
      await chmod(root1, 0o700);
      await chmod(join(root1, "control-plane"), 0o700);
      await chmod(join(root1, "runner"), 0o700);

      // Run 2 adopts the release-parked session with reuseProcess=true and parks again via release.
      const makeWarmCheckpoint = (runId: string) => ({
        identity: {
          runId,
          sessionId: fixture.normalizedSessionId,
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          agentId: fixture.agentId,
        },
        providerSessionId: "provider-1",
        activeTurnId: null,
        semanticResult: { summary: "prior" },
        terminal: { runTerminalState: "succeeded" as const },
      });
      const run2RecoveredSession = { close: vi.fn(async () => undefined) };
      inspected.mockImplementationOnce(async () => ({
        identity: identity1,
        checkpoint: makeWarmCheckpoint(fixture.run1Id) as never,
        previousExecution: fixture.first,
        reuseProcess: true,
        releasedSource: identity1,
        remote: { providerLeaseId: "task-1", remoteCwd: "." },
        revalidate: async () => undefined,
      }));
      const originalCreateBackendForRun2 = state.createBackend.getMockImplementation()!;
      state.createBackend.mockImplementationOnce((backendExec, backendOpts) => ({
        ...originalCreateBackendForRun2(backendExec, backendOpts),
        recoverSession: async () => ({ recovered: true, session: run2RecoveredSession }),
      }));

      await expect(executePaperclipNativeSession({
        db: fixture.pgDb, execution: fixture.next, runnerInstanceId: identity2.runnerInstanceId, useRunnerd: true, runnerIngressAuthorized: true,
        managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: runnerEnv, runnerExecutionTarget: target2,
      })).resolves.toMatchObject({ exitCode: 0 });
      await fixture.runtime.task({
        companyId: fixture.companyId,
        leaseId: lease2.id,
        operation: { kind: "release", identity: identity2 },
      });
      await closeIdleWarmNativeSessionsForRestart();

      // run2 parked via release: lease2 stays retained without runnerTaskSessionRetained=true.
      await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
        status: "succeeded",
        runnerProfileJson: { nativeExecutionInput: fixture.next },
      }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run2Id));
      await fixture.pgDb.update(fixture.dbModule.nativeRunFinalizations).set({ phase: "committed" }).where(fixture.eq(fixture.dbModule.nativeRunFinalizations.runId, fixture.run2Id));
      await fixture.pgDb.update(environmentLeases).set({ status: "retained" }).where(fixture.eq(environmentLeases.id, lease2.id));
      const [lease2Retained] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, lease2.id));
      await fixture.pgDb.insert(fixture.dbModule.heartbeatRuns).values({
        id: run3Id, companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId,
        nativeIssueId: fixture.issueId, nativeSessionId: fixture.normalizedSessionId,
        scopeKind: "issue", invocationSource: "manual", status: "running", runtimeMode: "native",
      });
      await fixture.pgDb.insert(fixture.dbModule.nativeRunFinalizations).values({
        runId: run3Id, companyId: fixture.companyId, issueId: fixture.issueId, phase: "pending", attempt: 0,
      });
      const lease3 = await envSvc.acquireLease({
        companyId: fixture.companyId, environmentId: fixture.environmentId, issueId: fixture.issueId,
        heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment", replacesReusableLeaseId: lease2.id,
        provider: lease2.provider, providerLeaseId: "task-1",
        metadata: { ...lease2Retained!.metadata, agentId: fixture.agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id },
      });
      await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: run3Id }).where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
      const target3 = await fixture.resolveTarget(lease3);

      // Prepare DurablePrpControlPlane checkpoint for run2 (identity2) and wire remoteWarmRecovery with reuseProcess=false.
      await fixture.writeAuthority(root1, identity2, "ready");
      await chmod(root1, 0o700);
      await chmod(join(root1, "control-plane"), 0o700);
      await chmod(join(root1, "runner"), 0o700);
      await mkdir(join(root1, "control-plane-checkpoint"), { recursive: true, mode: 0o700 });
      const checkpointControlPlane = new DurablePrpControlPlane({
        stateDirectory: join(root1, "control-plane-checkpoint"),
        identity: identity2,
        expectedRunnerVersion: "fixture",
        expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
      });
      let savedCheckpoint: import("../../vendor/paperclip-runner/index.js").DurablePrpCheckpoint | undefined;
      checkpointControlPlane.setCheckpointPersistence(async checkpoint => { savedCheckpoint = checkpoint; });
      await checkpointControlPlane.flushCheckpoint();
      await checkpointControlPlane.stop();
      restoreSpy = vi.spyOn(runnerCheckpoint, "restoreNativeRunnerCheckpoint").mockImplementation(async (_db, binding, directory) => {
        if (binding.runId !== fixture.run2Id || !savedCheckpoint) return null;
        savedCheckpoint.restoreSessionDirectory(directory);
        return savedCheckpoint;
      });

      const recoveredSession = {
        snapshot: vi.fn(async () => undefined as unknown),
        close: vi.fn(async () => undefined),
      };
      inspected.mockImplementationOnce(async request => {
        const reuseProcess = request.canReuseProcess(fixture.next);
        expect(reuseProcess).toBe(false);
        const checkpoint = makeWarmCheckpoint(fixture.run2Id);
        recoveredSession.snapshot.mockResolvedValue(checkpoint);
        return {
          identity: identity2,
          checkpoint: checkpoint as never,
          previousExecution: fixture.next,
          reuseProcess,
          releasedSource: identity2,
          remote: { providerLeaseId: "task-1", remoteCwd: "." },
          revalidate: async () => undefined,
        };
      });

      const originalCreateBackend = state.createBackend.getMockImplementation()!;
      state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
        state.createTransport.mockClear();
        backendOpts.codexTransportFactory!();
        const registration = (state.createTransport.mock.calls.at(-1)![0] as {
          controlPlaneRegistration?: (authority: DurablePrpControlPlane, identity?: Record<string, unknown>) => Promise<{
            checkpoint: (settlement: "settled" | "unsettled") => Promise<void>;
          }>;
        }).controlPlaneRegistration!;
        recoveredSession.close.mockImplementationOnce(async () => {
          const authority = new DurablePrpControlPlane({
            stateDirectory: join(fixture.stateDir, `adopt-auth-${randomUUID()}`),
            identity: identity2,
            expectedRunnerVersion: "fixture",
            expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
          });
          const reg = await registration(authority, identity2);
          await reg.checkpoint("settled");
          await authority.stop();
        });
        return {
          ...originalCreateBackend(backendExec, backendOpts),
          recoverSession: async () => ({ recovered: true, session: recoveredSession }),
        };
      });

      await expect(executePaperclipNativeSession({
        db: fixture.pgDb, execution: third, runnerInstanceId: randomUUID(), useRunnerd: true, runnerIngressAuthorized: true,
        managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
        runnerEnvironment: runnerEnv, runnerExecutionTarget: target3,
      })).resolves.toMatchObject({ exitCode: 0 });

      expect(recoveredSession.close).toHaveBeenCalledOnce();
      const [updatedLease1] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
      const [updatedLease2] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, lease2.id));
      const [updatedLease3] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, lease3.id));
      expect(updatedLease1!.metadata).toMatchObject({ runnerTaskIdentity: expect.objectContaining({ runId: fixture.run1Id }) });
      expect(updatedLease2!.metadata).toMatchObject({
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
        runnerTaskIdentity: expect.objectContaining({ runId: fixture.run2Id, leaseId: fixture.lease1.id }),
      });
      expect(updatedLease3!.providerLeaseId).toBe("task-2");
      expect(resumeSpy).toHaveBeenCalled();
    } finally {
      restoreSpy?.mockRestore();
      inspected.mockRestore();
      projection.mockRestore();
      resumeSpy.mockRestore();
      await fixture.cleanup();
    }
  }, 60_000);

  it.each(["ok", "rival_unstopped_lease", "active_predecessor_run", "identity_mismatch"] as const)(
    "authorizes remoteWarmRecovery reuseProcess=false on release-parked 2-run lease without runnerTaskReused and keeps safety checks (%s)",
    async mode => {
      let task1Stopped = false;
      const runnerInstanceId = randomUUID();
      const fixture = await seedReusablePluginLeaseFixture({
        prefix: `warm-reuse-2run-${mode}`,
        initialProviderLeaseId: "task-1",
        run1Status: "running",
        releaseResumeOnly: true,
        workerCall: async (method, params) => {
          if (method === "environmentAcquireLease") {
            return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
          }
          if (method !== "environmentTask") return undefined;
          switch (params.operation.kind) {
            case "status":
              return { kind: "status", taskId: params.taskId, phase: task1Stopped ? "completed" : "running", executionStopped: task1Stopped, sessionStateAvailable: true };
            case "stop":
              if (params.taskId === "task-1") task1Stopped = true;
              return { kind: "accepted", taskId: params.taskId };
            case "read_state":
              return { kind: "state", taskId: params.taskId, state: { ...durableRunnerState(params.operation.identity!, "suspended"), ...params.operation.identity } };
            case "describe":
              return {
                kind: "description", taskId: params.taskId, launchPreparationVersion: 1, projectAuthCheckVersion: 1,
                warmTaskVersion: 1, releaseResumeVersion: 1, resumeIdentityVersion: 1, configuredEnvironmentVersion: 1,
                runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
              };
            default:
              return { kind: "accepted", taskId: params.taskId };
          }
        },
      });
      const identity1 = {
        runId: fixture.run1Id,
        normalizedSessionId: fixture.normalizedSessionId,
        runnerInstanceId,
        environmentLeaseId: fixture.lease1.id,
        turnId: "turn-1",
        itemId: "item-1",
      };
      const nextExec = structuredClone(fixture.next);
      nextExec.completionContract = { ...nextExec.completionContract, id: randomUUID() };
      const instrDir = join(fixture.stateDir, "instr");
      await mkdir(instrDir, { recursive: true });
      await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
      if ("runtimeContext" in nextExec) {
        nextExec.runtimeContext.instructions = {
          ...nextExec.runtimeContext.instructions,
          bundle: { ...nextExec.runtimeContext.instructions.bundle, rootPath: instrDir },
        };
        nextExec.runtimeContext.mcp = { ...nextExec.runtimeContext.mcp, assignmentSetId: "paperclip.live-apps.v1" };
        nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
      }

      const validated = validatePrpStructuredRunResult({
        schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "done",
        completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
        evidence: [], verification: [], artifacts: [], attentionRequests: [],
      });
      if (!validated.ok) throw new Error("Invalid completion fixture");

      const { environmentService } = await import("../environments.js");
      const envSvc = environmentService(fixture.pgDb);
      const usageDeliveryModule = await import("./native-usage-delivery.js");
      const actualUsageDelivery = await vi.importActual<typeof import("./native-usage-delivery.js")>("./native-usage-delivery.js");
      const originalCreateUsageDelivery = vi.mocked(usageDeliveryModule.createNativeUsageDelivery).getMockImplementation()!;
      vi.mocked(usageDeliveryModule.createNativeUsageDelivery).mockImplementation(actualUsageDelivery.createNativeUsageDelivery);
      const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
      const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
      let restoreSpy: ReturnType<typeof vi.spyOn> | undefined;

      try {
        const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
        const target1 = await fixture.resolveTarget(fixture.lease1);
        let root1 = "";
        state.execute.mockReset()
          .mockImplementationOnce(async options => {
            state.createTransport.mockClear();
            state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
            root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
            await fixture.writeAuthority(root1, identity1, "ready");
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: identity1.turnId,
              normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
              driverKind: fixture.first.session.driverKind, driverVersion: "1",
              nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
            };
          })
          .mockImplementationOnce(async options => {
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result, terminal: { runTerminalState: "succeeded" }, turnId: "turn-2",
              normalizedSessionId: fixture.normalizedSessionId, providerSessionId: "provider-1",
              driverKind: nextExec.session.driverKind, driverVersion: "1",
              nativeEventCount: 1, highestContiguousSourceSeq: 1, usage: null,
            };
          });

        await expect(executePaperclipNativeSession({
          db: fixture.pgDb, execution: fixture.first, runnerInstanceId: identity1.runnerInstanceId, useRunnerd: true, runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
          runnerEnvironment: runnerEnv, runnerExecutionTarget: target1,
        })).resolves.toMatchObject({ exitCode: 0 });
        await closeIdleWarmNativeSessionsForRestart();

        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          status: "succeeded",
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        await fixture.pgDb.update(fixture.dbModule.nativeRunFinalizations).set({ phase: "committed" }).where(fixture.eq(fixture.dbModule.nativeRunFinalizations.runId, fixture.run1Id));
        // Park lease1 via release (runnerTaskSessionRetained stays false, identity points to run1).
        await fixture.pgDb.update(environmentLeases).set({
          status: "retained",
          metadata: {
            ...fixture.lease1.metadata,
            runnerTaskDispatched: true, runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false,
            runnerTaskIdentity: {
              runnerId: identity1.runnerInstanceId, leaseId: fixture.lease1.id, runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId, turnId: identity1.turnId, itemId: identity1.itemId,
            },
          },
        }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

        if (mode === "rival_unstopped_lease") {
          await envSvc.acquireLease({
            companyId: fixture.companyId, environmentId: fixture.environmentId, issueId: fixture.issueId,
            heartbeatRunId: fixture.run1Id, leasePolicy: "ephemeral",
            provider: fixture.lease1.provider, providerLeaseId: "task-rival-active",
            metadata: { ...fixture.lease1.metadata, agentId: fixture.agentId },
          });
        }

        // Acquire lease2 on task-1 WITHOUT runnerTaskReused / runnerTaskPreviousLeaseId.
        const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
        const lease2 = await envSvc.acquireLease({
          companyId: fixture.companyId, environmentId: fixture.environmentId, issueId: fixture.issueId,
          heartbeatRunId: fixture.run2Id, leasePolicy: "reuse_by_environment", replacesReusableLeaseId: fixture.lease1.id,
          provider: fixture.lease1.provider, providerLeaseId: "task-1",
          metadata: {
            driver: "plugin", pluginId: lease1Latest!.metadata!.pluginId, pluginKey: lease1Latest!.metadata!.pluginKey,
            driverKey: "tasks", runnerTaskLease: true, agentId: fixture.agentId,
            runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
          },
        });
        await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id }).where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
        const target2 = await fixture.resolveTarget(lease2);
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        await mkdir(join(root1, "control-plane-checkpoint"), { recursive: true, mode: 0o700 });

        const checkpointIdentity = mode === "identity_mismatch"
          ? { ...identity1, runnerInstanceId: randomUUID() }
          : identity1;
        await fixture.writeAuthority(root1, checkpointIdentity, "ready");
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        const checkpointControlPlane = new DurablePrpControlPlane({
          stateDirectory: join(root1, "control-plane-checkpoint"),
          identity: checkpointIdentity,
          expectedRunnerVersion: "fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        let savedCheckpoint: import("../../vendor/paperclip-runner/index.js").DurablePrpCheckpoint | undefined;
        checkpointControlPlane.setCheckpointPersistence(async checkpoint => { savedCheckpoint = checkpoint; });
        await checkpointControlPlane.flushCheckpoint();
        await checkpointControlPlane.stop();
        restoreSpy = vi.spyOn(runnerCheckpoint, "restoreNativeRunnerCheckpoint").mockImplementation(async (_db, binding, directory) => {
          if (binding.runId !== fixture.run1Id || !savedCheckpoint) return null;
          savedCheckpoint.restoreSessionDirectory(directory);
          return savedCheckpoint;
        });

        const recoveredSession = {
          snapshot: vi.fn(async () => undefined as unknown),
          close: vi.fn(async () => undefined),
        };
        inspected.mockImplementationOnce(async request => {
          const reuseProcess = request.canReuseProcess(fixture.first);
          expect(reuseProcess).toBe(false);
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          recoveredSession.snapshot.mockResolvedValue(checkpoint);
          return {
            identity: identity1,
            checkpoint: checkpoint as never,
            previousExecution: fixture.first,
            reuseProcess,
            releasedSource: identity1,
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => undefined,
          };
        });

        const originalCreateBackend = state.createBackend.getMockImplementation()!;
        state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
          state.createTransport.mockClear();
          backendOpts.codexTransportFactory!();
          const registration = (state.createTransport.mock.calls.at(-1)![0] as {
          controlPlaneRegistration?: (authority: DurablePrpControlPlane, identity?: Record<string, unknown>) => Promise<{
            checkpoint: (settlement: "settled" | "unsettled") => Promise<void>;
          }>;
        }).controlPlaneRegistration!;
          recoveredSession.close.mockImplementationOnce(async () => {
            const authority = new DurablePrpControlPlane({
              stateDirectory: join(fixture.stateDir, `adopt-auth-${randomUUID()}`),
              identity: identity1,
              expectedRunnerVersion: "fixture",
              expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
            });
            const reg = await registration(authority, identity1);
            await reg.checkpoint("settled");
            await authority.stop();
            if (mode === "active_predecessor_run") {
              await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({ status: "running" })
                .where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
            }
          });
          return {
            ...originalCreateBackend(backendExec, backendOpts),
            recoverSession: async () => ({ recovered: true, session: recoveredSession }),
          };
        });

        const runPromise = executePaperclipNativeSession({
          db: fixture.pgDb, execution: nextExec, runnerInstanceId: randomUUID(), useRunnerd: true, runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1", managedAiAccountIdentity: "acct-1",
          runnerEnvironment: runnerEnv, runnerExecutionTarget: target2,
        });

        if (mode === "ok") {
          await expect(runPromise).resolves.toMatchObject({ exitCode: 0 });
          const [updatedLease1] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const [updatedLease2] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, lease2.id));
          expect(updatedLease1!.metadata).toMatchObject({ runnerTaskSessionRetained: true });
          expect(updatedLease2!.providerLeaseId).toBe("task-2");
        } else if (mode === "rival_unstopped_lease") {
          await expect(runPromise).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_not_stopped)");
        } else if (mode === "active_predecessor_run") {
          await expect(runPromise).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_run_active)");
        } else {
          await expect(runPromise).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_candidate_missing_identity_mismatch)");
        }
      } finally {
        vi.mocked(usageDeliveryModule.createNativeUsageDelivery).mockImplementation(originalCreateUsageDelivery);
        restoreSpy?.mockRestore();
        inspected.mockRestore();
        projection.mockRestore();
        await fixture.cleanup();
      }
    },
    60_000,
  );

  it.each(["ok_retires_unretained", "fail_closed_active_goal", "fail_closed_predecessor_not_stopped"] as const)(
    "retires unretained remoteWarmRecovery reuseProcess=false predecessor cleanly and keeps safety checks (%s)",
    async mode => {
      let task1Stopped = false;
      const runnerInstanceId = randomUUID();
      const fixture = await seedReusablePluginLeaseFixture({
        prefix: `warm-reuse-unretained-${mode}`,
        initialProviderLeaseId: "task-1",
        run1Status: "running",
        releaseResumeOnly: true,
        workerCall: async (method, params) => {
          if (method === "environmentAcquireLease") {
            return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
          }
          if (method !== "environmentTask") return undefined;
          switch (params.operation.kind) {
            case "status":
              return {
                kind: "status",
                taskId: params.taskId,
                phase: task1Stopped ? "completed" : "running",
                executionStopped: task1Stopped,
                sessionStateAvailable: false,
              };
            case "stop":
              if (params.taskId === "task-1") task1Stopped = true;
              return { kind: "accepted", taskId: params.taskId };
            case "read_state":
              throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError({
                executionStopped: true,
                sessionStateAvailable: false,
              });
            case "describe":
              return {
                kind: "description",
                taskId: params.taskId,
                launchPreparationVersion: 1,
                projectAuthCheckVersion: 1,
                warmTaskVersion: 1,
                releaseResumeVersion: 1,
                resumeIdentityVersion: 1,
                configuredEnvironmentVersion: 1,
                runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
              };
            default:
              return { kind: "accepted", taskId: params.taskId };
          }
        },
      });
      const identity1 = {
        runId: fixture.run1Id,
        normalizedSessionId: fixture.normalizedSessionId,
        runnerInstanceId,
        environmentLeaseId: fixture.lease1.id,
        turnId: "turn-1",
        itemId: "item-1",
      };
      const nextExec = structuredClone(fixture.next);
      nextExec.completionContract = { ...nextExec.completionContract, id: randomUUID() };
      const instrDir = join(fixture.stateDir, "instr");
      await mkdir(instrDir, { recursive: true });
      await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
      if ("runtimeContext" in nextExec) {
        nextExec.runtimeContext.instructions = {
          ...nextExec.runtimeContext.instructions,
          bundle: { ...nextExec.runtimeContext.instructions.bundle, rootPath: instrDir },
        };
        nextExec.runtimeContext.mcp = { ...nextExec.runtimeContext.mcp, assignmentSetId: "paperclip.live-apps.v1" };
        nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
      }

      const validated = validatePrpStructuredRunResult({
        schema: "paperclip.run_result.v1",
        reportedWorkDisposition: "done",
        summary: "done",
        completionClaim: {
          contractRevision: fixture.first.completionContract.contract.revision,
          objectiveSatisfied: true,
          criteria: [],
          remainingWork: [],
        },
        evidence: [],
        verification: [],
        artifacts: [],
        attentionRequests: [],
      });
      if (!validated.ok) throw new Error("Invalid completion fixture");

      const { environmentService } = await import("../environments.js");
      const envSvc = environmentService(fixture.pgDb);
      const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
      const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
      let restoreSpy: ReturnType<typeof vi.spyOn> | undefined;

      try {
        const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
        const target1 = await fixture.resolveTarget(fixture.lease1);
        let root1 = "";
        state.execute.mockReset()
          .mockImplementationOnce(async options => {
            state.createTransport.mockClear();
            state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
            root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
            await fixture.writeAuthority(root1, identity1, "ready");
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: identity1.turnId,
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-1",
              driverKind: fixture.first.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          })
          .mockImplementationOnce(async options => {
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: "turn-2",
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-2",
              driverKind: nextExec.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

        await expect(executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: fixture.first,
          runnerInstanceId: identity1.runnerInstanceId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: fixture.credHome,
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target1,
        })).resolves.toMatchObject({ exitCode: 0 });
        await closeIdleWarmNativeSessionsForRestart();

        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          status: "succeeded",
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        const contractId1 = randomUUID();
        await fixture.pgDb.insert(fixture.dbModule.completionContracts).values({
          id: contractId1,
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          revision: 1,
          schemaVersion: "paperclip.completion-contract.v1",
          policyVersion: "v1",
          risk: "low",
          completionAuthority: "agent",
          incompleteCriteriaPolicy: "block",
          contractJson: {},
          canonicalSha256: "a".repeat(64),
          createdByActorType: "user",
          createdByActorId: "fixture",
        });
        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          completionContractId: contractId1,
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        const [nativeResult1] = await fixture.pgDb.insert(fixture.dbModule.nativeRunResults).values({
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          runId: fixture.run1Id,
          completionContractId: contractId1,
          serverFingerprint: "reuse-false-unretained",
          schemaStatus: "accepted",
          resultJson: {},
          canonicalSha256: "b".repeat(64),
        }).returning();
        await fixture.pgDb.update(fixture.dbModule.nativeRunFinalizations).set({
          phase: "committed",
          resultId: nativeResult1!.id,
          leaseOwner: null,
          controllerPid: 2_000_000_001,
          controllerProcessStartedAt: new Date(Date.now() - 60_000),
          controllerBootId: "boot-1",
        }).where(fixture.eq(fixture.dbModule.nativeRunFinalizations.runId, fixture.run1Id));
        await fixture.pgDb.update(environmentLeases).set({
          status: "retained",
          metadata: {
            ...fixture.lease1.metadata,
            runnerTaskDispatched: true,
            runnerTaskExecutionStopped: false,
            runnerTaskSessionRetained: false,
            runnerTaskIdentity: {
              runnerId: identity1.runnerInstanceId,
              leaseId: fixture.lease1.id,
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              turnId: identity1.turnId,
              itemId: identity1.itemId,
            },
          },
        }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

        if (mode === "fail_closed_predecessor_not_stopped") {
          await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run1Id,
            leasePolicy: "ephemeral",
            provider: fixture.lease1.provider,
            providerLeaseId: "task-rival-active",
            metadata: { ...fixture.lease1.metadata, agentId: fixture.agentId },
          });
        }

        const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
        const lease2 = await envSvc.acquireLease({
          companyId: fixture.companyId,
          environmentId: fixture.environmentId,
          issueId: fixture.issueId,
          heartbeatRunId: fixture.run2Id,
          leasePolicy: "reuse_by_environment",
          replacesReusableLeaseId: fixture.lease1.id,
          provider: fixture.lease1.provider,
          providerLeaseId: "task-1",
          metadata: {
            driver: "plugin",
            pluginId: lease1Latest!.metadata!.pluginId,
            pluginKey: lease1Latest!.metadata!.pluginKey,
            driverKey: "tasks",
            runnerTaskLease: true,
            agentId: fixture.agentId,
            runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
          },
        });
        const run2RunnerId = randomUUID();
        await fixture.pgDb.insert(fixture.dbModule.completionContracts).values({
          id: nextExec.completionContract.id,
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          revision: 2,
          schemaVersion: "paperclip.completion-contract.v1",
          policyVersion: "v1",
          risk: "low",
          completionAuthority: "agent",
          incompleteCriteriaPolicy: "block",
          contractJson: {},
          canonicalSha256: nextExec.completionContract.sha256,
          createdByActorType: "user",
          createdByActorId: "fixture",
        });
        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          runnerInstanceId: run2RunnerId,
          completionContractId: nextExec.completionContract.id,
          completionContractSha256: nextExec.completionContract.sha256,
          runnerProfileJson: { nativeExecutionInput: nextExec },
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run2Id));
        await fixture.pgDb.update(fixture.dbModule.issues).set({
          executionRunId: fixture.run2Id,
        }).where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
        const target2 = await fixture.resolveTarget(lease2);
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        const checkpointDir = join(fixture.stateDir, `cp-${randomUUID()}`);
        await mkdir(checkpointDir, { recursive: true, mode: 0o700 });

        await fixture.writeAuthority(root1, identity1, "ready");
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        const checkpointControlPlane = new DurablePrpControlPlane({
          stateDirectory: checkpointDir,
          identity: identity1,
          expectedRunnerVersion: "fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        let savedCheckpoint: import("../../vendor/paperclip-runner/index.js").DurablePrpCheckpoint | undefined;
        checkpointControlPlane.setCheckpointPersistence(async checkpoint => { savedCheckpoint = checkpoint; });
        await checkpointControlPlane.flushCheckpoint();
        await checkpointControlPlane.stop();
        restoreSpy = vi.spyOn(runnerCheckpoint, "restoreNativeRunnerCheckpoint").mockImplementation(async (_db, binding, directory) => {
          if (binding.runId !== fixture.run1Id || !savedCheckpoint) return null;
          savedCheckpoint.restoreSessionDirectory(directory);
          await writeFile(
            join(directory, "control-plane", "control-plane-state.json"),
            JSON.stringify({
              ...durableControlPlaneState(identity1),
              commands: [{ commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" }],
              committedEvents: [{
                sourceSeq: 1,
                eventType: "run.terminal",
                envelope: {
                  ...identity1,
                  payload: {
                    schema: "paperclip.prp.event.v1",
                    eventType: "run.terminal",
                    sourceKind: "runner",
                    sourceInstanceId: identity1.runnerInstanceId,
                    runId: identity1.runId,
                    normalizedSessionId: identity1.normalizedSessionId,
                    payload: { reportedWorkDisposition: "done" },
                  },
                },
              }],
            }),
          );
          return savedCheckpoint;
        });

        const recoveredSession = {
          snapshot: vi.fn(async () => undefined as unknown),
          // Close simulates submitted=false / unretained close: stops task-1 without retaining.
          close: vi.fn(async () => {
            task1Stopped = true;
            await rm(join(root1, "runner"), { recursive: true, force: true });
            if (target2?.kind === "remote" && target2.transport === "sandbox") {
              await target2.runnerTask!({ kind: "status" });
            }
          }),
        };
        inspected.mockImplementationOnce(async request => {
          const reuseProcess = request.canReuseProcess(fixture.first);
          expect(reuseProcess).toBe(false);
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
            ...(mode === "fail_closed_active_goal"
              ? {
                  goal: {
                    id: "goal-active",
                    revision: 1,
                    status: "active" as const,
                    objective: "Must not drop active goal",
                    criteria: [],
                  },
                }
              : {}),
          };
          recoveredSession.snapshot.mockResolvedValue(checkpoint);
          return {
            identity: identity1,
            checkpoint: checkpoint as never,
            previousExecution: fixture.first,
            reuseProcess,
            releasedSource: identity1,
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => undefined,
          };
        });

        const originalCreateBackend = state.createBackend.getMockImplementation()!;
        state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
          state.createTransport.mockClear();
          backendOpts.codexTransportFactory!();
          return {
            ...originalCreateBackend(backendExec, backendOpts),
            recoverSession: async () => ({ recovered: true, session: recoveredSession }),
          };
        });

        const runPromise = executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: nextExec,
          runnerInstanceId: run2RunnerId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target2,
        });

        if (mode === "ok_retires_unretained") {
          await expect(runPromise).resolves.toMatchObject({ exitCode: 0 });
          const [updatedLease1] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const [updatedLease2] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, lease2.id));
          expect(updatedLease1!.metadata).toMatchObject({ runnerTaskSessionRetained: false });
          expect(updatedLease2!.providerLeaseId).toBe("task-2");
          expect(state.execute.mock.calls.at(-1)?.[0]).toMatchObject({
            replaceAfterConfirmedProviderStateLoss: true,
          });
        } else if (mode === "fail_closed_predecessor_not_stopped") {
          await expect(runPromise).rejects.toThrow("Plugin Runner retained session is not authorized (reason: predecessor_not_stopped)");
        } else {
          await expect(runPromise).resolves.toMatchObject({ exitCode: 0 });
          expect(state.execute.mock.calls.at(-1)?.[0]).toMatchObject({
            existingSession: undefined,
            replaceAfterConfirmedProviderStateLoss: false,
            persistedSession: expect.objectContaining({
              goal: expect.objectContaining({ id: "goal-active", status: "active" }),
            }),
          });
        }
      } finally {
        restoreSpy?.mockRestore();
        inspected.mockRestore();
        projection.mockRestore();
        await fixture.cleanup();
      }
    },
    60_000,
  );

  it.each([
    "resumed_new_task",
    "resumed_replaced_task",
    "per_turn_resumed_new_task",
    "fail_closed_read_state_unconfirmed_not_stopped",
    "resumed_new_task_saved_state_read_succeeds",
  ] as const)(
    "retires stale durableBinding when prior run succeeded with runnerTaskSessionRetained=false on resumed environment (%s)",
    async mode => {
      const runnerInstanceId = randomUUID();
      let task2Stopped = false;
      let nextTaskNumber = mode === "resumed_replaced_task" ? 2 : 3;
      const fixture = await seedReusablePluginLeaseFixture({
        prefix: `stale-unretained-${mode}`,
        initialProviderLeaseId: "task-1",
        run1Status: "running",
        releaseResumeOnly: false,
        workerCall: async (method, params) => {
          if (method === "environmentAcquireLease") {
            const taskId = `task-${nextTaskNumber}`;
            nextTaskNumber += 1;
            return { providerLeaseId: taskId, metadata: { creationOperationId: params.creationOperationId } };
          }
          if (method !== "environmentTask") return undefined;
          switch (params.operation.kind) {
            case "status":
              if (params.taskId === "task-1") {
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: "completed",
                  executionStopped: mode !== "fail_closed_read_state_unconfirmed_not_stopped",
                  sessionStateAvailable: false,
                };
              }
              return {
                kind: "status",
                taskId: params.taskId,
                phase: task2Stopped ? "completed" : "running",
                executionStopped: params.taskId === "task-2" ? task2Stopped : false,
                sessionStateAvailable: false,
              };
            case "stop":
              if (params.taskId === "task-2") task2Stopped = true;
              return { kind: "accepted", taskId: params.taskId };
            case "read_state":
              if (mode === "resumed_new_task_saved_state_read_succeeds") {
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: "persisted-state-payload",
                };
              }
              throw environmentTaskRuntime.createUnconfirmedPluginCheckpointError({
                executionStopped: mode !== "fail_closed_read_state_unconfirmed_not_stopped",
                sessionStateAvailable: false,
              });
            case "describe":
              return {
                kind: "description",
                taskId: params.taskId,
                launchPreparationVersion: 1,
                projectAuthCheckVersion: 1,
                warmTaskVersion: 1,
                releaseResumeVersion: 1,
                resumeIdentityVersion: 1,
                configuredEnvironmentVersion: 1,
                runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
              };
            default:
              return { kind: "accepted", taskId: params.taskId };
          }
        },
      });
      const identity1 = {
        runId: fixture.run1Id,
        normalizedSessionId: fixture.normalizedSessionId,
        runnerInstanceId,
        environmentLeaseId: fixture.lease1.id,
        turnId: "turn-1",
        itemId: "item-1",
      };
      const nextExec = structuredClone(fixture.next);
      nextExec.completionContract = { ...nextExec.completionContract, id: randomUUID() };
      if (mode === "per_turn_resumed_new_task") {
        nextExec.session.lifecyclePolicy = { mode: "per_turn", idleTimeoutMs: null };
      }
      const instrDir = join(fixture.stateDir, "instr");
      await mkdir(instrDir, { recursive: true });
      await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
      if ("runtimeContext" in nextExec) {
        nextExec.runtimeContext.instructions = {
          ...nextExec.runtimeContext.instructions,
          bundle: { ...nextExec.runtimeContext.instructions.bundle, rootPath: instrDir },
        };
        nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
      }

      const validated = validatePrpStructuredRunResult({
        schema: "paperclip.run_result.v1",
        reportedWorkDisposition: "done",
        summary: "done",
        completionClaim: {
          contractRevision: fixture.first.completionContract.contract.revision,
          objectiveSatisfied: true,
          criteria: [],
          remainingWork: [],
        },
        evidence: [],
        verification: [],
        artifacts: [],
        attentionRequests: [],
      });
      if (!validated.ok) throw new Error("Invalid completion fixture");

      const { environmentService } = await import("../environments.js");
      const { remoteTerminationReceipt } = await import("../remote-execution-termination.js");
      const envSvc = environmentService(fixture.pgDb);
      const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });

      try {
        const runnerEnv = { OPENAI_API_KEY: "synthetic-fixture" };
        const target1 = await fixture.resolveTarget(fixture.lease1);
        let root1 = "";
        state.execute.mockReset()
          .mockImplementationOnce(async options => {
            state.createTransport.mockClear();
            state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
            root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
            await fixture.writeAuthority(root1, identity1, "ready");
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: identity1.turnId,
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-1",
              driverKind: fixture.first.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          })
          .mockImplementationOnce(async options => {
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: "turn-2",
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-2",
              driverKind: nextExec.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

        await expect(executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: fixture.first,
          runnerInstanceId: identity1.runnerInstanceId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: fixture.credHome,
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target1,
        })).resolves.toMatchObject({ exitCode: 0 });
        await closeIdleWarmNativeSessionsForRestart();

        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          status: "succeeded",
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        const contractId1 = randomUUID();
        await fixture.pgDb.insert(fixture.dbModule.completionContracts).values({
          id: contractId1,
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          revision: 1,
          schemaVersion: "paperclip.completion-contract.v1",
          policyVersion: "v1",
          risk: "low",
          completionAuthority: "agent",
          incompleteCriteriaPolicy: "block",
          contractJson: {},
          canonicalSha256: "a".repeat(64),
          createdByActorType: "user",
          createdByActorId: "fixture",
        });
        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          completionContractId: contractId1,
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        const [nativeResult1] = await fixture.pgDb.insert(fixture.dbModule.nativeRunResults).values({
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          runId: fixture.run1Id,
          completionContractId: contractId1,
          serverFingerprint: "reuse-false-unretained",
          schemaStatus: "accepted",
          resultJson: {},
          canonicalSha256: "b".repeat(64),
        }).returning();
        await fixture.pgDb.update(fixture.dbModule.nativeRunFinalizations).set({
          phase: "committed",
          resultId: nativeResult1!.id,
          leaseOwner: null,
          controllerPid: 2_000_000_001,
          controllerProcessStartedAt: new Date(Date.now() - 60_000),
          controllerBootId: "boot-1",
        }).where(fixture.eq(fixture.dbModule.nativeRunFinalizations.runId, fixture.run1Id));
        const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
        const termination = remoteTerminationReceipt(lease1Latest!, { providerLeaseId: "task-1", state: "stopped" });
        await fixture.pgDb.update(environmentLeases).set({
          status: "released",
          releasedAt: new Date(),
          cleanupStatus: "success",
          metadata: {
            ...lease1Latest!.metadata,
            runnerTaskDispatched: false,
            runnerTaskExecutionStopped: true,
            runnerTaskSessionRetained: false,
            remoteExecutionTermination: termination,
            runnerTaskIdentity: {
              runnerId: identity1.runnerInstanceId,
              leaseId: fixture.lease1.id,
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              turnId: identity1.turnId,
              itemId: identity1.itemId,
            },
          },
        }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

        // Reused environment acquires a fresh lease whose sandboxLeaseAcquisition outcome is "resumed".
        const lease2 = await envSvc.acquireLease({
          companyId: fixture.companyId,
          environmentId: fixture.environmentId,
          issueId: fixture.issueId,
          heartbeatRunId: fixture.run2Id,
          leasePolicy: "reuse_by_environment",
          provider: fixture.lease1.provider,
          providerLeaseId: mode === "resumed_replaced_task" ? "task-1" : "task-2",
          metadata: {
            driver: "plugin",
            pluginId: lease1Latest!.metadata!.pluginId,
            pluginKey: lease1Latest!.metadata!.pluginKey,
            driverKey: "tasks",
            runnerTaskLease: true,
            agentId: fixture.agentId,
            ...(mode === "resumed_replaced_task" ? { runnerTaskReused: true, runnerTaskPreviousLeaseId: fixture.lease1.id } : {}),
          },
        });
        const run2RunnerId = randomUUID();
        await fixture.pgDb.insert(fixture.dbModule.completionContracts).values({
          id: nextExec.completionContract.id,
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          revision: 2,
          schemaVersion: "paperclip.completion-contract.v1",
          policyVersion: "v1",
          risk: "low",
          completionAuthority: "agent",
          incompleteCriteriaPolicy: "block",
          contractJson: {},
          canonicalSha256: nextExec.completionContract.sha256,
          createdByActorType: "user",
          createdByActorId: "fixture",
        });
        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          runnerInstanceId: run2RunnerId,
          completionContractId: nextExec.completionContract.id,
          completionContractSha256: nextExec.completionContract.sha256,
          runnerProfileJson: { nativeExecutionInput: nextExec },
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run2Id));
        await fixture.pgDb.update(fixture.dbModule.issues).set({
          executionRunId: fixture.run2Id,
        }).where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
        const target2 = {
          ...(await fixture.resolveTarget(lease2)),
          sandboxLeaseAcquisition: {
            outcome: "resumed" as const,
            providerLeaseId: mode === "resumed_replaced_task" ? "task-1" : "task-2",
          },
        };
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        await fixture.writeAuthority(root1, identity1, "ready");
        await rm(join(root1, "runner"), { recursive: true, force: true });
        await writeFile(
          join(root1, "control-plane", "control-plane-state.json"),
          JSON.stringify({
            ...durableControlPlaneState(identity1),
            commands: [{ commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" }],
            committedEvents: [{
              sourceSeq: 1,
              eventType: "run.terminal",
              envelope: {
                ...identity1,
                payload: {
                  schema: "paperclip.prp.event.v1",
                  eventType: "run.terminal",
                  sourceKind: "runner",
                  sourceInstanceId: identity1.runnerInstanceId,
                  runId: identity1.runId,
                  normalizedSessionId: identity1.normalizedSessionId,
                  payload: { reportedWorkDisposition: "done" },
                },
              },
            }],
          }),
        );
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);

        const runPromise = executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: nextExec,
          runnerInstanceId: run2RunnerId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: fixture.credHome,
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target2 as never,
        });

        if (mode === "fail_closed_read_state_unconfirmed_not_stopped") {
          await expect(runPromise).rejects.toThrow("checkpoint_status_unconfirmed");
        } else {
          await expect(runPromise).resolves.toMatchObject({ exitCode: 0 });
        }
      } finally {
        projection.mockRestore();
        await fixture.cleanup();
      }
    },
    60_000,
  );

  describe("settled exited warm pluginTask predecessor recovery", () => {
    async function commitPriorRunFinalization(fixture: Awaited<ReturnType<typeof seedReusablePluginLeaseFixture>>) {
      const contractId = randomUUID();
      await fixture.pgDb.insert(fixture.dbModule.completionContracts).values({
        id: contractId,
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        revision: 1,
        schemaVersion: "paperclip.completion-contract.v1",
        policyVersion: "v1",
        risk: "low",
        completionAuthority: "agent",
        incompleteCriteriaPolicy: "block",
        contractJson: {},
        canonicalSha256: "a".repeat(64),
        createdByActorType: "user",
        createdByActorId: "fixture",
      });
      await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
        completionContractId: contractId,
      }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
      const [nativeResult1] = await fixture.pgDb.insert(fixture.dbModule.nativeRunResults).values({
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        runId: fixture.run1Id,
        completionContractId: contractId,
        serverFingerprint: "settled-warm-plugin",
        schemaStatus: "accepted",
        resultJson: {},
        canonicalSha256: "b".repeat(64),
      }).returning();
      await fixture.pgDb.update(fixture.dbModule.nativeRunFinalizations).set({
        phase: "committed",
        resultId: nativeResult1!.id,
        leaseOwner: null,
        controllerPid: process.pid,
        controllerProcessStartedAt: new Date(Date.now() - 60_000),
        controllerBootId: "boot-1",
      }).where(fixture.eq(fixture.dbModule.nativeRunFinalizations.runId, fixture.run1Id));
    }

    it.each(["reuse_true", "reuse_false"] as const)(
      "relaunches on reused sandbox when warm pluginTask runnerd exited settled after succeeded predecessor (%s)",
      async mode => {
        let task1Stopped = false;
        const runnerInstanceId = randomUUID();
        const recordedOps: Array<{ taskId: string; operation: Record<string, unknown> }> = [];
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-warm-plugin-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            recordedOps.push({ taskId: String(params.taskId), operation: op });
            switch (op.kind) {
              case "status":
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: params.taskId === "task-1" && task1Stopped ? "failed" : "running",
                  ...(params.taskId === "task-1" && task1Stopped ? { exitCode: 1 } : {}),
                  executionStopped: params.taskId === "task-1" && task1Stopped,
                  sessionStateAvailable: true,
                };
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: {
                    ...durableRunnerState(id as never, "ready"),
                    ...id,
                    outbox: [],
                    nextSourceSeq: 2,
                    ackedSourceSeq: 1,
                    processedCommands: {
                      "cmd-1": {
                        commandId: "cmd-1",
                        controllerSeq: 1,
                        commandType: "turn.start",
                        status: "completed",
                      },
                    },
                  },
                };
              }
              case "archive_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "suspended"), ...id, outbox: [] },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const nextExec = structuredClone(fixture.next);
        if (mode === "reuse_false") {
          const instrDir = join(fixture.stateDir, "instr");
          await mkdir(instrDir, { recursive: true });
          await writeFile(join(instrDir, "AGENTS.md"), "# fixture\n");
          if ("runtimeContext" in nextExec) {
            nextExec.runtimeContext.instructions = {
              ...nextExec.runtimeContext.instructions,
              bundle: { ...nextExec.runtimeContext.instructions.bundle, rootPath: instrDir },
            };
            nextExec.runtimeContext.mcp = { ...nextExec.runtimeContext.mcp, assignmentSetId: "paperclip.live-apps.v1" };
            nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
          }
        }
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
        const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
        const originalCreateBackend = state.createBackend.getMockImplementation()!;

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          let capturedOpenSessionOptions: Record<string, unknown> | undefined;
          let capturedTransportOptions: Record<string, unknown> | undefined;
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          state.execute.mockReset()
            .mockImplementationOnce(async options => {
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
              await fixture.writeAuthority(root1, identity1, "ready");
              await options.onCheckpoint?.(checkpoint);
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: identity1.turnId,
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.first.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            })
            .mockImplementationOnce(async options => {
              capturedOpenSessionOptions = options as unknown as Record<string, unknown>;
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              capturedTransportOptions = state.createTransport.mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: "turn-2",
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: nextExec.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await fixture.writeAuthority(root1, identity1, "ready");
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);

          inspected.mockImplementationOnce(async request => {
            const reuseProcess = request.canReuseProcess(fixture.first);
            expect(reuseProcess).toBe(mode !== "reuse_false");
            return {
              identity: identity1,
              checkpoint: checkpoint as never,
              previousExecution: fixture.first,
              reuseProcess,
              remote: { providerLeaseId: "task-1", remoteCwd: "." },
              revalidate: async () => undefined,
            };
          });

          task1Stopped = true;

          const originalCreateBackend = state.createBackend.getMockImplementation()!;
          state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
            state.createTransport.mockClear();
            backendOpts.codexTransportFactory!();
            const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
              adoptExistingRunner?: {
                isAlive: () => Promise<boolean>;
                readExitError?: () => Promise<Error | null>;
              };
            };
            return {
              ...originalCreateBackend(backendExec, backendOpts),
              recoverSession: async () => {
                const alive = await transportOpts.adoptExistingRunner?.isAlive();
                expect(alive).toBe(false);
                const exitError = await transportOpts.adoptExistingRunner?.readExitError?.();
                return {
                  recovered: false,
                  reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                  cause: Object.assign(
                    new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                      cause: exitError ?? undefined,
                    }),
                    {
                      code: "runner_remote_process_identity_unavailable",
                      remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | null)?.remoteRunnerRecovery,
                    },
                  ),
                };
              },
            };
          });

          const events: Array<Record<string, unknown>> = [];
          const result = await executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: nextExec,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
            onEvent: async event => { events.push(event as unknown as Record<string, unknown>); },
          });
          expect(result).toMatchObject({ exitCode: 0 });
          expect(capturedOpenSessionOptions?.persistedSession).toMatchObject({
            providerSessionId: "provider-1",
            identity: {
              runId: fixture.run2Id,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            semanticResult: null,
            terminal: null,
          });
          expect(capturedTransportOptions?.adoptExistingRunner).toBeUndefined();
          expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({
              eventType: "run.startup.reuse",
              payload: expect.objectContaining({ layer: "runner", state: "fresh", reason: "replacement" }),
            }),
            expect.objectContaining({
              eventType: "run.startup.reuse",
              payload: expect.objectContaining({ layer: "provider_session", state: "reused", reason: "verified_reuse" }),
            }),
          ]));
          expect(recordedOps.some(entry => entry.taskId === "task-2")).toBe(true);
        } finally {
          inspected.mockRestore();
          projection.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it.each(["same_config", "tool_refresh"] as const)(
      "relaunches settled replaced task without mocking inspectRemoteWarmSessionRecovery (%s)",
      async mode => {
        let task1Stopped = false;
        const runnerInstanceId = randomUUID();
        const recordedOps: Array<{ taskId: string; operation: Record<string, unknown> }> = [];
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-describe-unmocked-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            recordedOps.push({ taskId: String(params.taskId), operation: op });
            switch (op.kind) {
              case "status":
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: params.taskId === "task-1" && task1Stopped ? "failed" : "running",
                  ...(params.taskId === "task-1" && task1Stopped ? { exitCode: 1 } : {}),
                  executionStopped: params.taskId === "task-1" && task1Stopped,
                  sessionStateAvailable: true,
                };
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: {
                    ...durableRunnerState(id as never, "ready"),
                    ...id,
                    outbox: [],
                    nextSourceSeq: 2,
                    ackedSourceSeq: 1,
                    processedCommands: {
                      "cmd-1": {
                        commandId: "cmd-1",
                        controllerSeq: 1,
                        commandType: "turn.start",
                        status: "completed",
                      },
                    },
                  },
                };
              }
              case "archive_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "suspended"), ...id, outbox: [] },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const nextExec = structuredClone(fixture.next);
        if (mode === "tool_refresh" && "runtimeContext" in nextExec) {
          nextExec.runtimeContext.mcp = {
            ...nextExec.runtimeContext.mcp,
            digest: "b".repeat(64),
          };
          nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
        }
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspectedSpy = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          let capturedOpenSessionOptions: Record<string, unknown> | undefined;
          let capturedTransportOptions: Record<string, unknown> | undefined;
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          state.execute.mockReset()
            .mockImplementationOnce(async options => {
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
              await fixture.writeAuthority(root1, identity1, "ready");
              await options.onCheckpoint?.(checkpoint);
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: identity1.turnId,
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.first.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            })
            .mockImplementationOnce(async options => {
              capturedOpenSessionOptions = options as unknown as Record<string, unknown>;
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              capturedTransportOptions = state.createTransport.mock.calls.at(-1)![0] as unknown as Record<string, unknown>;
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: "turn-2",
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: nextExec.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
              runnerTaskReused: true,
              runnerTaskPreviousLeaseId: fixture.lease1.id,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await rm(join(root1, "runner"), { recursive: true, force: true });
          await writeFile(
            join(root1, "control-plane", "control-plane-state.json"),
            JSON.stringify({
              ...durableControlPlaneState(identity1),
              commands: [{ commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" }],
              committedEvents: [{
                sourceSeq: 1,
                eventType: "run.terminal",
                envelope: {
                  ...identity1,
                  payload: {
                    schema: "paperclip.prp.event.v1",
                    eventType: "run.terminal",
                    sourceKind: "runner",
                    sourceInstanceId: identity1.runnerInstanceId,
                    runId: identity1.runId,
                    normalizedSessionId: identity1.normalizedSessionId,
                    payload: { reportedWorkDisposition: "done" },
                  },
                },
              }],
            }),
          );

          task1Stopped = true;
          const events: Array<Record<string, unknown>> = [];
          const result = await executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: nextExec,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            toolRefreshOnResume: mode === "tool_refresh",
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
            onEvent: async event => { events.push(event as unknown as Record<string, unknown>); },
          });
          expect(result).toMatchObject({ exitCode: 0 });
          expect(inspectedSpy).not.toHaveBeenCalled();
          expect(capturedOpenSessionOptions?.persistedSession).toMatchObject({
            providerSessionId: "provider-1",
            identity: {
              runId: fixture.run2Id,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            semanticResult: null,
            terminal: null,
          });
          expect(capturedTransportOptions?.adoptExistingRunner).toBeUndefined();
          expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({
              eventType: "run.startup.reuse",
              payload: expect.objectContaining({ layer: "runner", state: "fresh", reason: "replacement" }),
            }),
          ]));
          expect(recordedOps.some(entry => entry.taskId === "task-2")).toBe(true);
        } finally {
          inspectedSpy.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it.each(["unsettled_outbox", "session_state_unavailable", "describe_did_not_replace"] as const)(
      "fails closed with NativePredecessorRetirementUnprovenError when exited warm pluginTask predecessor is not safely settled (%s)",
      async mode => {
        let task1Stopped = false;
        const runnerInstanceId = randomUUID();
        let fixture!: Awaited<ReturnType<typeof seedReusablePluginLeaseFixture>>;
        fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-warm-unsafe-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            switch (op.kind) {
              case "status":
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: task1Stopped ? "failed" : "running",
                  ...(task1Stopped ? { exitCode: 1 } : {}),
                  executionStopped: task1Stopped,
                  sessionStateAvailable: !task1Stopped || mode !== "session_state_unavailable",
                };
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                const base = durableRunnerState(id as never, "ready");
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: {
                    ...base,
                    ...id,
                    outbox: mode === "unsettled_outbox" ? [{ seq: 1 }] : [],
                  },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: mode === "describe_did_not_replace" ? "task-1" : "task-1",
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
        const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
        const originalCreateBackend = state.createBackend.getMockImplementation()!;

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          state.execute.mockReset().mockImplementationOnce(async options => {
            state.createTransport.mockClear();
            state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
            root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
            await fixture.writeAuthority(root1, identity1, "ready");
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: identity1.turnId,
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-1",
              driverKind: fixture.first.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          if (mode === "describe_did_not_replace" && target2?.kind === "remote" && target2.transport === "sandbox" && target2.runnerTask) {
            const originalTask = target2.runnerTask;
            (target2 as { runnerTask: typeof originalTask }).runnerTask = async (operation: unknown, context?: { executionContext?: unknown; expectedTaskId?: string }) => {
              if ((operation as { kind?: string }).kind === "describe") {
                return {
                  kind: "description",
                  taskId: "task-1",
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              }
              return originalTask(operation, context);
            };
          }
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await fixture.writeAuthority(root1, identity1, "ready");
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);

          task1Stopped = true;
          inspected.mockResolvedValueOnce({
            identity: identity1,
            checkpoint: {
              identity: {
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                companyId: fixture.companyId,
                issueId: fixture.issueId,
                agentId: fixture.agentId,
              },
              driverKind: fixture.first.session.driverKind,
              providerSessionId: "provider-1",
              activeTurnId: null,
              semanticResult: { summary: "prior" },
              terminal: { runTerminalState: "succeeded" as const },
            } as never,
            previousExecution: fixture.first,
            reuseProcess: true,
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => undefined,
          });

          const originalCreateBackend = state.createBackend.getMockImplementation()!;
          state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
            state.createTransport.mockClear();
            backendOpts.codexTransportFactory!();
            const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
              adoptExistingRunner?: {
                isAlive: () => Promise<boolean>;
                readExitError?: () => Promise<Error | null>;
              };
            };
            return {
              ...originalCreateBackend(backendExec, backendOpts),
              recoverSession: async () => {
                await transportOpts.adoptExistingRunner?.isAlive();
                const exitError = await transportOpts.adoptExistingRunner?.readExitError?.();
                return {
                  recovered: false,
                  reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                  cause: Object.assign(
                    new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                      cause: exitError ?? undefined,
                    }),
                    {
                      code: "runner_remote_process_identity_unavailable",
                      remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | null)?.remoteRunnerRecovery,
                    },
                  ),
                };
              },
            };
          });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.next,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
          })).rejects.toBeInstanceOf(NativePredecessorRetirementUnprovenError);
        } finally {
          inspected.mockRestore();
          projection.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it.each(["restores_mutated_bytes", "removes_created_file"] as const)(
      "restores or removes control-plane-state.json atomically before replacement backend opens after failed recoverSession (%s)",
      async mode => {
        let task1Stopped = false;
        const runnerInstanceId = randomUUID();
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-warm-cp-restore-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            switch (op.kind) {
              case "status":
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: params.taskId === "task-1" && task1Stopped ? "failed" : "running",
                  ...(params.taskId === "task-1" && task1Stopped ? { exitCode: 1 } : {}),
                  executionStopped: params.taskId === "task-1" && task1Stopped,
                  sessionStateAvailable: true,
                };
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "ready"), ...id, outbox: [] },
                };
              }
              case "archive_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "suspended"), ...id, outbox: [] },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
        const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
        const originalCreateBackend = state.createBackend.getMockImplementation()!;

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          state.execute.mockReset()
            .mockImplementationOnce(async options => {
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
              await fixture.writeAuthority(root1, identity1, "ready");
              await options.onCheckpoint?.(checkpoint);
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: identity1.turnId,
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.first.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            })
            .mockImplementationOnce(async options => {
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: "turn-2",
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.next.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await fixture.writeAuthority(root1, identity1, "ready");
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);

          const controlPath = join(root1, "control-plane", "control-plane-state.json");
          const originalControlBytes = readFileSync(controlPath);
          inspected.mockImplementationOnce(async request => ({
            identity: identity1,
            checkpoint: checkpoint as never,
            previousExecution: fixture.first,
            reuseProcess: request.canReuseProcess(fixture.first),
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => {
              if (mode === "removes_created_file") {
                rmSync(controlPath, { force: true });
              }
            },
          }));

          let replacementBackendVerified = false;
          state.createBackend
            .mockImplementationOnce((backendExec, backendOpts) => {
              state.createTransport.mockClear();
              backendOpts.codexTransportFactory!();
              const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
                adoptExistingRunner?: {
                  isAlive: () => Promise<boolean>;
                  readExitError?: () => Promise<Error | null>;
                };
              };
              return {
                ...originalCreateBackend(backendExec, backendOpts),
                recoverSession: async () => {
                  const alive = await transportOpts.adoptExistingRunner?.isAlive();
                  expect(alive).toBe(false);
                  const exitError = await transportOpts.adoptExistingRunner?.readExitError?.();
                  writeFileSync(
                    controlPath,
                    JSON.stringify({
                      mutatedDuringFailedRecover: mode,
                    }),
                  );
                  return {
                    recovered: false,
                    reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                    cause: Object.assign(
                      new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                        cause: exitError ?? undefined,
                      }),
                      {
                        code: "runner_remote_process_identity_unavailable",
                        remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | null)?.remoteRunnerRecovery,
                      },
                    ),
                  };
                },
              };
            })
            .mockImplementationOnce((backendExec, backendOpts) => {
              if (mode === "restores_mutated_bytes") {
                expect(readFileSync(controlPath).equals(originalControlBytes)).toBe(true);
                expect(readdirSync(dirname(controlPath)).filter(name => name.endsWith(".tmp"))).toEqual([]);
              } else {
                expect(existsSync(controlPath)).toBe(false);
              }
              replacementBackendVerified = true;
              return originalCreateBackend(backendExec, backendOpts);
            });

          task1Stopped = true;
          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.next,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
          })).resolves.toMatchObject({ exitCode: 0 });
          expect(replacementBackendVerified).toBe(true);
        } finally {
          state.createBackend.mockReset().mockImplementation(originalCreateBackend);
          inspected.mockRestore();
          projection.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it(
      "retires and replaces resumed retained task after settled claim_released adoption exit when describe returns retained task until stopped and completed",
      async () => {
        let task1Stopped = false;
        let resumedTask1 = false;
        let stoppedAfterResume = false;
        let postStopStatusReads = 0;
        let completedAfterResume = false;
        let acquireLeaseCount = 0;
        const recordedOps: Array<{ kind: string; taskId: string }> = [];
        const runnerInstanceId = randomUUID();
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: "settled-warm-resumed-retire",
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              acquireLeaseCount += 1;
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            const kind = String(op.kind ?? "");
            recordedOps.push({
              kind,
              taskId: String(params.taskId ?? ""),
            });
            switch (kind) {
              case "resume":
                resumedTask1 = true;
                stoppedAfterResume = false;
                postStopStatusReads = 0;
                completedAfterResume = false;
                return { kind: "resume", taskId: params.taskId, outcome: "resumed" };
              case "stop":
                if (params.taskId === "task-1" && resumedTask1) stoppedAfterResume = true;
                return { kind: "accepted", taskId: params.taskId };
              case "complete":
                if (params.taskId === "task-1" && resumedTask1) completedAfterResume = true;
                return { kind: "accepted", taskId: params.taskId };
              case "status": {
                if (params.taskId === "task-1" && stoppedAfterResume) {
                  postStopStatusReads += 1;
                }
                // First post-stop probe reports async stop still settling; second probe confirms stopped.
                const stopped =
                  params.taskId === "task-1" &&
                  task1Stopped &&
                  (!stoppedAfterResume || postStopStatusReads >= 2);
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: stopped ? "failed" : "running",
                  ...(stopped ? { exitCode: 1 } : {}),
                  executionStopped: stopped,
                  sessionStateAvailable: true,
                };
              }
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "ready"), ...id, outbox: [] },
                };
              }
              case "archive_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "suspended"), ...id, outbox: [] },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  executionContextVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
        const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
        const ownerSpy = vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner");
        const originalCreateBackend = state.createBackend.getMockImplementation()!;

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests: [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          state.execute.mockReset()
            .mockImplementationOnce(async options => {
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
              await fixture.writeAuthority(root1, identity1, "ready");
              await options.onCheckpoint?.(checkpoint);
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: identity1.turnId,
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.first.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            })
            .mockImplementationOnce(async options => {
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: "turn-2",
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.next.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const pluginId = String(lease1Latest!.metadata!.pluginId);
          await fixture.pgDb.update(fixture.dbModule.plugins).set({
            manifestJson: {
              capabilities: ["environment.drivers.register", "agents.lifecycle.manage"],
              resourceLifecycle: ["agent_runtime"],
              environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
            } as never,
          }).where(fixture.eq(fixture.dbModule.plugins.id, pluginId));
          await fixture.pgDb.update(fixture.dbModule.agents).set({
            lifecycleRequiredPluginIds: [pluginId],
          }).where(fixture.eq(fixture.dbModule.agents.id, fixture.agentId));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              runnerTaskReused: true,
              runnerTaskPreviousLeaseId: fixture.lease1.id,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          let prefetchContextId: string | undefined;
          let replacementDescribeContextId: string | undefined;
          if (target2?.kind === "remote" && target2.transport === "sandbox" && target2.runnerTask) {
            const originalTask = target2.runnerTask;
            (target2 as { runnerTask: typeof originalTask }).runnerTask = async (operation, context) => {
              const kind = (operation as { kind?: string }).kind;
              const execContextId = (context as { executionContext?: { id?: string } } | undefined)?.executionContext?.id;
              if (kind === "connection" && resumedTask1) {
                prefetchContextId = execContextId;
              }
              if (kind === "describe" && resumedTask1 && (!stoppedAfterResume || !completedAfterResume)) {
                return {
                  kind: "description",
                  taskId: "task-1",
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  executionContextVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              }
              const result = await originalTask(operation, context);
              if (
                kind === "describe" &&
                resumedTask1 &&
                stoppedAfterResume &&
                completedAfterResume &&
                (result as { taskId?: string } | undefined)?.taskId === "task-2"
              ) {
                replacementDescribeContextId ??= execContextId;
              }
              return result;
            };
          }
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await fixture.writeAuthority(root1, identity1, "ready");
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await chmod(join(root1, "control-plane", "control-plane-state.json"), 0o600);
          await chmod(join(root1, "runner", "runner-state.json"), 0o600);

          inspected.mockImplementationOnce(async request => ({
            identity: identity1,
            checkpoint: checkpoint as never,
            previousExecution: fixture.first,
            reuseProcess: request.canReuseProcess(fixture.first),
            releasedSource: identity1,
            releasedSourceRunner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => undefined,
          }));

          ownerSpy.mockClear();
          let replacementBackendVerified = false;
          state.createBackend
            .mockImplementationOnce((backendExec, backendOpts) => {
              state.createTransport.mockClear();
              backendOpts.codexTransportFactory!();
              const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
                releaseResume?: { resume: (source: typeof identity1, ticket: string) => Promise<{ outcome: string }> };
                controlPlaneRegistration?: (
                  authority: unknown,
                  source?: typeof identity1,
                ) => Promise<{
                  prefetchEndpoint?: () => Promise<void>;
                  activate?: () => Promise<void>;
                  ready?: () => Promise<void>;
                  release: (mode?: "release" | "detach") => Promise<void>;
                }>;
              };
              return {
                ...originalCreateBackend(backendExec, backendOpts),
                recoverSession: async () => {
                  const resumed = await transportOpts.releaseResume!.resume(identity1, "ticket-1");
                  expect(typeof resumed === "string" ? resumed : resumed.outcome).toBe("resumed");
                  task1Stopped = true;
                  const cpRegDir = join(root1, "cp-reg");
                  await mkdir(cpRegDir, { recursive: true, mode: 0o700 });
                  const authority = new DurablePrpControlPlane({
                    stateDirectory: cpRegDir,
                    identity: identity1,
                    expectedRunnerVersion: "fixture",
                    expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
                  });
                  const reg = await transportOpts.controlPlaneRegistration!(authority, identity1);
                  await reg.prefetchEndpoint?.();
                  await reg.activate?.();
                  let exitError: unknown;
                  try {
                    await reg.ready?.();
                  } catch (error) {
                    exitError = error;
                  }
                  await reg.release("detach");
                  return {
                    recovered: false,
                    reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                    cause: Object.assign(
                      new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                        cause: exitError ?? undefined,
                      }),
                      {
                        code: "runner_remote_process_identity_unavailable",
                        remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | undefined)?.remoteRunnerRecovery,
                      },
                    ),
                  };
                },
              };
            })
            .mockImplementationOnce((backendExec, backendOpts) => {
              replacementBackendVerified = true;
              return originalCreateBackend(backendExec, backendOpts);
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.next,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
          })).resolves.toMatchObject({ exitCode: 0 });
          expect(replacementBackendVerified).toBe(true);
          expect(postStopStatusReads).toBeGreaterThanOrEqual(2);
          expect(prefetchContextId).toEqual(expect.any(String));
          expect(replacementDescribeContextId).toEqual(expect.any(String));
          expect(replacementDescribeContextId).not.toBe(prefetchContextId);
          expect(ownerSpy.mock.calls.at(-1)?.[0]).toMatchObject({ taskId: "task-2", resumeFrom: "task-1" });
          const resumeIdx = recordedOps.findIndex(entry => entry.kind === "resume" && entry.taskId === "task-1");
          const stopIdx = recordedOps.findIndex((entry, idx) => idx > resumeIdx && entry.kind === "stop" && entry.taskId === "task-1");
          const completeIdx = recordedOps.findIndex((entry, idx) => idx > stopIdx && entry.kind === "complete" && entry.taskId === "task-1");
          const task2OpIdx = recordedOps.findIndex((entry, idx) => idx > completeIdx && entry.taskId === "task-2");
          expect(resumeIdx).toBeGreaterThanOrEqual(0);
          expect(stopIdx).toBeGreaterThan(resumeIdx);
          expect(completeIdx).toBeGreaterThan(stopIdx);
          expect(task2OpIdx).toBeGreaterThan(completeIdx);
          expect(acquireLeaseCount).toBe(1);
        } finally {
          state.createBackend.mockReset().mockImplementation(originalCreateBackend);
          ownerSpy.mockRestore();
          inspected.mockRestore();
          projection.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it(
      "fails closed with NativePredecessorRetirementUnprovenError when settled exit retirement stop is unconfirmed (execution_unstopped)",
      async () => {
        const mode = "execution_unstopped" as const;
        let task1Stopped = false;
        let stopAttempted = false;
        let postStopStatusReads = 0;
        let completeCalled = false;
        let acquireCalled = false;
        let clockOffsetMs = 0;
        const realDateNow = Date.now;
        const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + clockOffsetMs);
        onTestFinished(() => nowSpy.mockRestore());
        const runnerInstanceId = randomUUID();
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-warm-retire-unsafe-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              acquireCalled = true;
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            switch (op.kind) {
              case "stop":
                stopAttempted = true;
                return { kind: "accepted", taskId: params.taskId };
              case "complete":
                completeCalled = true;
                return { kind: "accepted", taskId: params.taskId };
              case "status": {
                if (stopAttempted) {
                  postStopStatusReads += 1;
                  if (mode === "execution_unstopped" && postStopStatusReads >= 2) {
                    clockOffsetMs = 16_000;
                  }
                }
                const stopped =
                  mode === "execution_unstopped"
                    ? task1Stopped && !stopAttempted
                    : task1Stopped;
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: stopped ? "failed" : "running",
                  ...(stopped ? { exitCode: 1 } : {}),
                  executionStopped: stopped,
                  sessionStateAvailable: true,
                };
              }
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: { ...durableRunnerState(id as never, "ready"), ...id, outbox: [] },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);
        const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
        const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
        const originalCreateBackend = state.createBackend.getMockImplementation()!;

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          state.execute.mockReset().mockImplementationOnce(async options => {
            state.createTransport.mockClear();
            state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
            root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
            await fixture.writeAuthority(root1, identity1, "ready");
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: identity1.turnId,
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-1",
              driverKind: fixture.first.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              runnerTaskReused: true,
              runnerTaskPreviousLeaseId: fixture.lease1.id,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          await fixture.writeAuthority(root1, identity1, "ready");
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);

          task1Stopped = false;
          inspected.mockResolvedValueOnce({
            identity: identity1,
            checkpoint: {
              identity: {
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                companyId: fixture.companyId,
                issueId: fixture.issueId,
                agentId: fixture.agentId,
              },
              driverKind: fixture.first.session.driverKind,
              providerSessionId: "provider-1",
              activeTurnId: null,
              semanticResult: { summary: "prior" },
              terminal: { runTerminalState: "succeeded" as const },
            } as never,
            previousExecution: fixture.first,
            reuseProcess: true,
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
            revalidate: async () => undefined,
          });
          state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
            state.createTransport.mockClear();
            backendOpts.codexTransportFactory!();
            const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
              adoptExistingRunner?: {
                isAlive: () => Promise<boolean>;
                readExitError?: () => Promise<Error | null>;
              };
            };
            return {
              ...originalCreateBackend(backendExec, backendOpts),
              recoverSession: async () => {
                task1Stopped = true;
                await transportOpts.adoptExistingRunner?.isAlive();
                const exitError = await transportOpts.adoptExistingRunner?.readExitError?.();
                return {
                  recovered: false,
                  reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                  cause: Object.assign(
                    new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                      cause: exitError ?? undefined,
                    }),
                    {
                      code: "runner_remote_process_identity_unavailable",
                      remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | null)?.remoteRunnerRecovery,
                    },
                  ),
                };
              },
            };
          });
          state.execute.mockImplementationOnce(async options => {
            await options.onSession?.({ close: vi.fn(async () => undefined) });
            return {
              result: validated.result,
              terminal: { runTerminalState: "succeeded" },
              turnId: "turn-2",
              normalizedSessionId: fixture.normalizedSessionId,
              providerSessionId: "provider-1",
              driverKind: fixture.next.session.driverKind,
              driverVersion: "1",
              nativeEventCount: 1,
              highestContiguousSourceSeq: 1,
              usage: null,
            };
          });

          let rejectedError: unknown;
          try {
            await executePaperclipNativeSession({
              db: fixture.pgDb,
              execution: fixture.next,
              runnerInstanceId: randomUUID(),
              useRunnerd: true,
              runnerIngressAuthorized: true,
              managedAiCredentialIdentity: "rev-1",
              managedAiAccountIdentity: "acct-1",
              managedAiCredentialHome: fixture.credHome,
              runnerEnvironment: runnerEnv,
              runnerExecutionTarget: target2,
            });
          } catch (error) {
            rejectedError = error;
          }
          expect(rejectedError).toBeInstanceOf(NativePredecessorRetirementUnprovenError);
          expect(readRemoteRunnerRecoveryError(rejectedError)).toMatchObject({
            stage: "process_verification",
            reason: "process_not_running",
            runnerLifecycle: "ready",
            runnerSettled: true,
          });
          expect(stopAttempted).toBe(true);
          expect(completeCalled).toBe(false);
          expect(acquireCalled).toBe(false);
        } finally {
          nowSpy.mockRestore();
          state.createBackend.mockReset().mockImplementation(originalCreateBackend);
          inspected.mockRestore();
          projection.mockRestore();
          await fixture.cleanup();
        }
      },
      60_000,
    );

    it("retires settled warm pluginTask and relaunches cold when sessionStateAvailable is false after stop", async () => {
      let task1Stopped = false;
      let stopAttempted = false;
      let completeCalled = false;
      let acquireCalled = false;
      const recordedOps: Array<{ taskId: string; kind: string }> = [];
      const runnerInstanceId = randomUUID();
      const fixture = await seedReusablePluginLeaseFixture({
        prefix: "settled-warm-cold-relaunch",
        initialProviderLeaseId: "task-1",
        run1Status: "running",
        workerCall: async (method, params) => {
          if (method === "environmentAcquireLease") {
            acquireCalled = true;
            return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
          }
          if (method !== "environmentTask") return undefined;
          const op = params.operation as Record<string, unknown>;
          recordedOps.push({ taskId: String(params.taskId), kind: String(op.kind) });
          switch (op.kind) {
            case "stop":
              stopAttempted = true;
              return { kind: "accepted", taskId: params.taskId };
            case "complete":
              completeCalled = true;
              return { kind: "accepted", taskId: params.taskId };
            case "status":
              return {
                kind: "status",
                taskId: params.taskId,
                phase: task1Stopped ? "failed" : "running",
                ...(task1Stopped ? { exitCode: 1 } : {}),
                executionStopped: task1Stopped,
                sessionStateAvailable: false,
              };
            case "read_state": {
              const id = op.identity as Record<string, unknown>;
              return {
                kind: "state",
                taskId: params.taskId,
                state: {
                  ...durableRunnerState(id as never, "ready"),
                  ...id,
                  outbox: [],
                  diagnostics: ["runner advanced to a new warm run authority"],
                },
              };
            }
            case "describe":
              return {
                kind: "description",
                taskId: params.taskId,
                launchPreparationVersion: 1,
                projectAuthCheckVersion: 1,
                warmTaskVersion: 1,
                releaseResumeVersion: 1,
                resumeIdentityVersion: 1,
                configuredEnvironmentVersion: 1,
                runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
              };
            default:
              return { kind: "accepted", taskId: params.taskId };
          }
        },
      });
      const identity1 = {
        runId: fixture.run1Id,
        normalizedSessionId: fixture.normalizedSessionId,
        runnerInstanceId,
        environmentLeaseId: fixture.lease1.id,
        turnId: "turn-1",
        itemId: "item-1",
      };
      const validated = validatePrpStructuredRunResult({
        schema: "paperclip.run_result.v1",
        reportedWorkDisposition: "done",
        summary: "done",
        completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
        evidence: [],
        verification: [],
        artifacts: [],
        attentionRequests: [],
      });
      if (!validated.ok) throw new Error("Invalid completion fixture");

      const { environmentService } = await import("../environments.js");
      const envSvc = environmentService(fixture.pgDb);
      const usageDeliveryModule = await import("./native-usage-delivery.js");
      const actualUsageDelivery = await vi.importActual<typeof import("./native-usage-delivery.js")>("./native-usage-delivery.js");
      const originalCreateUsageDelivery = vi.mocked(usageDeliveryModule.createNativeUsageDelivery).getMockImplementation()!;
      vi.mocked(usageDeliveryModule.createNativeUsageDelivery).mockImplementation(actualUsageDelivery.createNativeUsageDelivery);
      const inspected = vi.spyOn(remoteWarmRecoveryRuntime, "inspectRemoteWarmSessionRecovery");
      const projection = vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValue({ kind: "no_prior_execution" });
      const ownerSpy = vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner");
      const originalCreateBackend = state.createBackend.getMockImplementation()!;

      try {
        const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
        const target1 = await fixture.resolveTarget(fixture.lease1);
        let root1 = "";
        state.execute.mockReset().mockImplementationOnce(async options => {
          state.createTransport.mockClear();
          state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
          root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
          await fixture.writeAuthority(root1, identity1, "ready");
          await options.onSession?.({ close: vi.fn(async () => undefined) });
          return {
            result: validated.result,
            terminal: { runTerminalState: "succeeded" },
            turnId: identity1.turnId,
            normalizedSessionId: fixture.normalizedSessionId,
            providerSessionId: "provider-1",
            driverKind: fixture.first.session.driverKind,
            driverVersion: "1",
            nativeEventCount: 1,
            highestContiguousSourceSeq: 1,
            usage: null,
          };
        });

        await expect(executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: fixture.first,
          runnerInstanceId: identity1.runnerInstanceId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: fixture.credHome,
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target1,
        })).resolves.toMatchObject({ exitCode: 0 });
        await closeIdleWarmNativeSessionsForRestart();

        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          status: "succeeded",
          finishedAt: new Date(Date.now() - 300_000),
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
        await commitPriorRunFinalization(fixture);
        await fixture.pgDb.update(environmentLeases).set({
          status: "retained",
          metadata: {
            ...fixture.lease1.metadata,
            runnerTaskDispatched: true,
            runnerTaskExecutionStopped: false,
            runnerTaskSessionRetained: false,
            runnerTaskIdentity: {
              runnerId: identity1.runnerInstanceId,
              leaseId: fixture.lease1.id,
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              turnId: identity1.turnId,
              itemId: identity1.itemId,
            },
          },
        }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

        const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
        const lease2 = await envSvc.acquireLease({
          companyId: fixture.companyId,
          environmentId: fixture.environmentId,
          issueId: fixture.issueId,
          heartbeatRunId: fixture.run2Id,
          leasePolicy: "reuse_by_environment",
          replacesReusableLeaseId: fixture.lease1.id,
          provider: fixture.lease1.provider,
          providerLeaseId: "task-1",
          metadata: {
            driver: "plugin",
            pluginId: lease1Latest!.metadata!.pluginId,
            pluginKey: lease1Latest!.metadata!.pluginKey,
            driverKey: "tasks",
            runnerTaskLease: true,
            runnerTaskReused: true,
            runnerTaskPreviousLeaseId: fixture.lease1.id,
            agentId: fixture.agentId,
            runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
          },
        });
        await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
          .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
        const target2 = await fixture.resolveTarget(lease2);
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);
        await fixture.writeAuthority(root1, identity1, "ready");
        await chmod(root1, 0o700);
        await chmod(join(root1, "control-plane"), 0o700);
        await chmod(join(root1, "runner"), 0o700);

        task1Stopped = false;
        inspected.mockResolvedValueOnce({
          identity: identity1,
          checkpoint: {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          } as never,
          previousExecution: fixture.first,
          reuseProcess: true,
          remote: { providerLeaseId: "task-1", remoteCwd: "." },
          revalidate: async () => undefined,
        });
        let run2PersistedSession: unknown = "unset";
        let run2RunnerInstanceId: string | undefined;
        let run2AccountingAccepted = false;
        const nextRunnerId = randomUUID();
        state.createBackend.mockImplementationOnce((backendExec, backendOpts) => {
          state.createTransport.mockClear();
          backendOpts.codexTransportFactory!();
          const transportOpts = state.createTransport.mock.calls.at(-1)![0] as {
            adoptExistingRunner?: {
              isAlive: () => Promise<boolean>;
              readExitError?: () => Promise<Error | null>;
            };
          };
          return {
            ...originalCreateBackend(backendExec, backendOpts),
            recoverSession: async () => {
              task1Stopped = true;
              await transportOpts.adoptExistingRunner?.isAlive();
              const exitError = await transportOpts.adoptExistingRunner?.readExitError?.();
              return {
                recovered: false,
                reason: "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
                cause: Object.assign(
                  new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active", {
                    cause: exitError ?? undefined,
                  }),
                  {
                    code: "runner_remote_process_identity_unavailable",
                    remoteRunnerRecovery: (exitError as { remoteRunnerRecovery?: unknown } | undefined)?.remoteRunnerRecovery,
                  },
                ),
              };
            },
          };
        });
        state.execute.mockImplementationOnce(async options => {
          run2PersistedSession = options.persistedSession;
          run2RunnerInstanceId = options.runnerInstanceId;
          state.createTransport.mockClear();
          state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
          const replacementTransport = state.createTransport.mock.calls.at(-1)![0] as {
            onAccountingEvent?: (event: PrpEvent) => Promise<void>;
          };
          await replacementTransport.onAccountingEvent!({
            schema: "paperclip.prp.event.v3",
            eventType: "turn.started",
            sourceEventId: randomUUID(),
            runId: fixture.run2Id,
            sourceInstanceId: nextRunnerId,
            sourceSeq: 1,
            turnId: "turn-2",
            emittedAt: new Date().toISOString(),
            payload: {},
          } as unknown as PrpEvent);
          run2AccountingAccepted = true;
          await options.onSession?.({ close: vi.fn(async () => undefined) });
          return {
            result: validated.result,
            terminal: { runTerminalState: "succeeded" },
            turnId: "turn-2",
            normalizedSessionId: fixture.normalizedSessionId,
            providerSessionId: "provider-2",
            driverKind: fixture.next.session.driverKind,
            driverVersion: "1",
            nativeEventCount: 1,
            highestContiguousSourceSeq: 1,
            usage: null,
          };
        });

        const [existingContract] = await fixture.pgDb
          .select()
          .from(fixture.dbModule.completionContracts)
          .where(fixture.eq(fixture.dbModule.completionContracts.issueId, fixture.issueId));
        await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
          runnerInstanceId: nextRunnerId,
          completionContractId: existingContract!.id,
          completionContractSha256: existingContract!.canonicalSha256,
        }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run2Id));
        ownerSpy.mockClear();
        await expect(executePaperclipNativeSession({
          db: fixture.pgDb,
          execution: {
            ...fixture.next,
            completionContract: {
              ...fixture.next.completionContract,
              id: existingContract!.id,
              sha256: existingContract!.canonicalSha256,
            },
          },
          runnerInstanceId: nextRunnerId,
          useRunnerd: true,
          runnerIngressAuthorized: true,
          managedAiCredentialIdentity: "rev-1",
          managedAiAccountIdentity: "acct-1",
          managedAiCredentialHome: fixture.credHome,
          runnerEnvironment: runnerEnv,
          runnerExecutionTarget: target2,
        })).resolves.toMatchObject({ exitCode: 0 });
        expect(stopAttempted).toBe(true);
        expect(completeCalled).toBe(true);
        expect(acquireCalled).toBe(true);
        expect(ownerSpy.mock.calls.at(-1)?.[0]).toMatchObject({ taskId: "task-2" });
        expect(ownerSpy.mock.calls.at(-1)?.[0]?.resumeFrom).toBeUndefined();
        expect(run2PersistedSession).toBeNull();
        expect(run2RunnerInstanceId).toBe(nextRunnerId);
        expect(run2AccountingAccepted).toBe(true);
        const stopIdx = recordedOps.findIndex(entry => entry.kind === "stop" && entry.taskId === "task-1");
        const completeIdx = recordedOps.findIndex((entry, idx) => idx > stopIdx && entry.kind === "complete" && entry.taskId === "task-1");
        const task2Idx = recordedOps.findIndex((entry, idx) => idx > completeIdx && entry.taskId === "task-2");
        expect(stopIdx).toBeGreaterThanOrEqual(0);
        expect(completeIdx).toBeGreaterThan(stopIdx);
        expect(task2Idx).toBeGreaterThan(completeIdx);
      } finally {
        vi.mocked(usageDeliveryModule.createNativeUsageDelivery).mockImplementation(originalCreateUsageDelivery);
        state.createBackend.mockReset().mockImplementation(originalCreateBackend);
        ownerSpy.mockRestore();
        inspected.mockRestore();
        projection.mockRestore();
        await fixture.cleanup();
      }
    }, 60_000);

    it("propagates post-retirement createBackend failures without wrapping as NativePredecessorRetirementUnprovenError", async () => {
      const postRetirementBoom = new Error("post_retirement_backend_failed");
      const runnerTask = vi.fn(async (operation: unknown) => {
        const kind = (operation as { kind?: string }).kind;
        if (kind === "status") {
          return {
            kind: "status",
            taskId: "task-1",
            phase: "failed",
            exitCode: 1,
            executionStopped: true,
            sessionStateAvailable: true,
          };
        }
        if (kind === "describe") {
          return {
            kind: "description",
            taskId: "task-2",
            launchPreparationVersion: 1,
            projectAuthCheckVersion: 1,
            warmTaskVersion: 1,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
          };
        }
        return { kind: "accepted", taskId: "task-1" };
      });
      await expect(
        retireAndRelaunchSettledWarmPluginTask({
          target: {
            kind: "remote",
            transport: "sandbox",
            environmentId: "env-1",
            leaseId: "lease-2",
            remoteCwd: ".",
            sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-1" },
            runnerTask,
          } as never,
          warmConfigDigest: "digest-1",
          pluginTaskDescriptionTaskId: "task-1",
          recovery: {
            identity: { runId: "run-1" } as never,
            portableSourceTaskId: undefined,
            remote: { providerLeaseId: "task-1", remoteCwd: "." },
          },
          failureCause: new RemoteRunnerRecoveryError({
            stage: "process_verification",
            reason: "process_not_running",
            runnerLifecycle: "ready",
            runnerSettled: true,
          }),
          controlPlaneStatePath: undefined,
          preRecoveryControlPlaneStateBytes: null,
          rotateStartupContext: async () => undefined,
          activateRelaunch: async () => undefined,
          createBackend: async () => {
            throw postRetirementBoom;
          },
          pollMs: 1,
        }),
      ).rejects.toBe(postRetirementBoom);
    });

    it.each([
      "unsettled_outbox",
      "unsettled_runner_outbox",
      "pending_runtime_request",
      "pending_runtime_request_same_config",
      "direct_authority_present_tool_refresh",
      "direct_authority_present_same_config",
    ] as const)(
      "fails closed when first describe replaces exited task but predecessor proof is incomplete (%s)",
      async mode => {
        let task1Stopped = false;
        const runnerInstanceId = randomUUID();
        const recordedOps: Array<{ taskId: string; operation: Record<string, unknown> }> = [];
        const fixture = await seedReusablePluginLeaseFixture({
          prefix: `settled-replace-failclosed-${mode}`,
          initialProviderLeaseId: "task-1",
          run1Status: "running",
          workerCall: async (method, params) => {
            if (method === "environmentAcquireLease") {
              return { providerLeaseId: "task-2", metadata: { creationOperationId: params.creationOperationId } };
            }
            if (method !== "environmentTask") return undefined;
            const op = params.operation as Record<string, unknown>;
            recordedOps.push({ taskId: String(params.taskId), operation: op });
            switch (op.kind) {
              case "status":
                return {
                  kind: "status",
                  taskId: params.taskId,
                  phase: params.taskId === "task-1" && task1Stopped ? "failed" : "running",
                  ...(params.taskId === "task-1" && task1Stopped ? { exitCode: 1 } : {}),
                  executionStopped: params.taskId === "task-1" && task1Stopped,
                  sessionStateAvailable: true,
                };
              case "read_state": {
                const id = op.identity as Record<string, unknown>;
                return {
                  kind: "state",
                  taskId: params.taskId,
                  state: {
                    ...durableRunnerState(id as never, "ready"),
                    ...id,
                    outbox: mode === "unsettled_runner_outbox" ? [{ seq: 1 }] : [],
                    nextSourceSeq: 2,
                    ackedSourceSeq: 1,
                    processedCommands: {
                      "cmd-1": {
                        commandId: "cmd-1",
                        controllerSeq: 1,
                        commandType: "turn.start",
                        status: "completed",
                      },
                    },
                  },
                };
              }
              case "describe":
                return {
                  kind: "description",
                  taskId: params.taskId,
                  launchPreparationVersion: 1,
                  projectAuthCheckVersion: 1,
                  warmTaskVersion: 1,
                  releaseResumeVersion: 1,
                  resumeIdentityVersion: 1,
                  configuredEnvironmentVersion: 1,
                  runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
                };
              default:
                return { kind: "accepted", taskId: params.taskId };
            }
          },
        });
        const identity1 = {
          runId: fixture.run1Id,
          normalizedSessionId: fixture.normalizedSessionId,
          runnerInstanceId,
          environmentLeaseId: fixture.lease1.id,
          turnId: "turn-1",
          itemId: "item-1",
        };
        const useToolRefresh = mode !== "direct_authority_present_same_config" && mode !== "pending_runtime_request_same_config";
        const nextExec = structuredClone(fixture.next);
        if (useToolRefresh && "runtimeContext" in nextExec) {
          nextExec.runtimeContext.mcp = {
            ...nextExec.runtimeContext.mcp,
            digest: "b".repeat(64),
          };
          nextExec.runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(nextExec.runtimeContext);
        }
        const validated = validatePrpStructuredRunResult({
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "done",
          summary: "done",
          completionClaim: { contractRevision: fixture.first.completionContract.contract.revision, objectiveSatisfied: true, criteria: [], remainingWork: [] },
          evidence: [],
          verification: [],
          artifacts: [],
          attentionRequests: [],
        });
        if (!validated.ok) throw new Error("Invalid completion fixture");

        const { environmentService } = await import("../environments.js");
        const envSvc = environmentService(fixture.pgDb);

        try {
          const runnerEnv = { ANTHROPIC_API_KEY: "synthetic-fixture" };
          const target1 = await fixture.resolveTarget(fixture.lease1);
          let root1 = "";
          let run2ExecuteCalled = false;
          const checkpoint = {
            identity: {
              runId: fixture.run1Id,
              sessionId: fixture.normalizedSessionId,
              companyId: fixture.companyId,
              issueId: fixture.issueId,
              agentId: fixture.agentId,
            },
            driverKind: fixture.first.session.driverKind,
            providerSessionId: "provider-1",
            activeTurnId: null,
            pendingRuntimeRequests:
              mode === "pending_runtime_request" || mode === "pending_runtime_request_same_config"
                ? [{ requestId: "req-1", type: "permission", status: "pending" }]
                : [],
            semanticResult: { summary: "prior" },
            terminal: { runTerminalState: "succeeded" as const },
          };
          state.execute.mockReset()
            .mockImplementationOnce(async options => {
              state.createTransport.mockClear();
              state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
              root1 = state.createTransport.mock.calls.at(-1)![0].stateDirectory!;
              await fixture.writeAuthority(root1, identity1, "ready");
              await options.onCheckpoint?.(checkpoint);
              await options.onSession?.({ close: vi.fn(async () => undefined) });
              return {
                result: validated.result,
                terminal: { runTerminalState: "succeeded" },
                turnId: identity1.turnId,
                normalizedSessionId: fixture.normalizedSessionId,
                providerSessionId: "provider-1",
                driverKind: fixture.first.session.driverKind,
                driverVersion: "1",
                nativeEventCount: 1,
                highestContiguousSourceSeq: 1,
                usage: null,
              };
            })
            .mockImplementationOnce(async () => {
              run2ExecuteCalled = true;
              throw new Error("run2 should fail closed before opening session");
            });

          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: fixture.first,
            runnerInstanceId: identity1.runnerInstanceId,
            useRunnerd: true,
            runnerIngressAuthorized: true,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target1,
          })).resolves.toMatchObject({ exitCode: 0 });
          await closeIdleWarmNativeSessionsForRestart();

          await fixture.pgDb.update(fixture.dbModule.heartbeatRuns).set({
            status: "succeeded",
            finishedAt: new Date(Date.now() - 300_000),
          }).where(fixture.eq(fixture.dbModule.heartbeatRuns.id, fixture.run1Id));
          await commitPriorRunFinalization(fixture);
          await fixture.pgDb.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...fixture.lease1.metadata,
              runnerTaskDispatched: true,
              runnerTaskExecutionStopped: false,
              runnerTaskSessionRetained: false,
              runnerTaskIdentity: {
                runnerId: identity1.runnerInstanceId,
                leaseId: fixture.lease1.id,
                runId: fixture.run1Id,
                sessionId: fixture.normalizedSessionId,
                turnId: identity1.turnId,
                itemId: identity1.itemId,
              },
            },
          }).where(fixture.eq(environmentLeases.id, fixture.lease1.id));

          const [lease1Latest] = await fixture.pgDb.select().from(environmentLeases).where(fixture.eq(environmentLeases.id, fixture.lease1.id));
          const lease2 = await envSvc.acquireLease({
            companyId: fixture.companyId,
            environmentId: fixture.environmentId,
            issueId: fixture.issueId,
            heartbeatRunId: fixture.run2Id,
            leasePolicy: "reuse_by_environment",
            replacesReusableLeaseId: fixture.lease1.id,
            provider: fixture.lease1.provider,
            providerLeaseId: "task-1",
            metadata: {
              driver: "plugin",
              pluginId: lease1Latest!.metadata!.pluginId,
              pluginKey: lease1Latest!.metadata!.pluginKey,
              driverKey: "tasks",
              runnerTaskLease: true,
              agentId: fixture.agentId,
              runnerTaskIdentity: lease1Latest!.metadata!.runnerTaskIdentity,
              runnerTaskReused: true,
              runnerTaskPreviousLeaseId: fixture.lease1.id,
            },
          });
          await fixture.pgDb.update(fixture.dbModule.issues).set({ executionRunId: fixture.run2Id })
            .where(fixture.eq(fixture.dbModule.issues.id, fixture.issueId));
          const target2 = await fixture.resolveTarget(lease2);
          await chmod(root1, 0o700);
          await chmod(join(root1, "control-plane"), 0o700);
          await chmod(join(root1, "runner"), 0o700);
          if (mode === "direct_authority_present_tool_refresh" || mode === "direct_authority_present_same_config") {
            await fixture.writeAuthority(root1, identity1, "suspended");
          } else {
            await rm(join(root1, "runner"), { recursive: true, force: true });
          }
          await writeFile(
            join(root1, "control-plane", "control-plane-state.json"),
            JSON.stringify({
              ...durableControlPlaneState(identity1),
              commands: mode === "unsettled_outbox"
                ? [
                    { commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" },
                    { commandId: "cmd-2", controllerSeq: 2, type: "turn.start", status: "pending" },
                  ]
                : [{ commandId: "cmd-1", controllerSeq: 1, type: "turn.start", status: "completed" }],
              committedEvents: [{
                sourceSeq: 1,
                eventType: "run.terminal",
                envelope: {
                  ...identity1,
                  payload: {
                    schema: "paperclip.prp.event.v1",
                    eventType: "run.terminal",
                    sourceKind: "runner",
                    sourceInstanceId: identity1.runnerInstanceId,
                    runId: identity1.runId,
                    normalizedSessionId: identity1.normalizedSessionId,
                    payload: { reportedWorkDisposition: "done" },
                  },
                },
              }],
            }),
          );

          task1Stopped = true;
          const expectedPattern =
            mode === "unsettled_outbox"
              ? /runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: journal_not_settled/
              : mode === "unsettled_runner_outbox"
                ? /runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: checkpoint_not_settled/
                : mode === "pending_runtime_request" || mode === "pending_runtime_request_same_config"
                  ? /runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: checkpoint_unsettled/
                  : /runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: settlement_unverified/;
          await expect(executePaperclipNativeSession({
            db: fixture.pgDb,
            execution: nextExec,
            runnerInstanceId: randomUUID(),
            useRunnerd: true,
            runnerIngressAuthorized: true,
            toolRefreshOnResume: useToolRefresh,
            managedAiCredentialIdentity: "rev-1",
            managedAiAccountIdentity: "acct-1",
            managedAiCredentialHome: fixture.credHome,
            runnerEnvironment: runnerEnv,
            runnerExecutionTarget: target2,
          })).rejects.toThrow(expectedPattern);
          expect(run2ExecuteCalled).toBe(false);
          expect(recordedOps.some(entry => entry.taskId === "task-2" && entry.operation.kind === "start")).toBe(false);
        } finally {
          await fixture.cleanup();
        }
      },
      60_000,
    );
  });
});

describe("pre-claim terminal settlement and warm reusable lease identity sync", () => {
  it("settles nativeRunFinalizations with native_continuation_requires_reconciliation when warm_restore hits unsupported metadata_format", async () => {
    const remoteExec: NativeExecutionInputV1 = {
      ...execution,
      binding: { ...execution.binding, companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: randomUUID(), lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } },
    };
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = leaseDb(remoteExec, {}, {}, updates);
    vi.spyOn(controllerRecovery, "resolveNativeControllerRecovery").mockResolvedValueOnce({
      kind: "unsupported",
      reason: "metadata_format",
    });

    await expect(executePaperclipNativeSession({
      db,
      execution: remoteExec,
      runnerInstanceId: "runner-warm",
      useRunnerd: true,
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: "/work",
        environmentId: "env-1",
        leaseId: "lease-1",
        reusableLeaseConfigured: true,
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-1" },
        runner: { execute: vi.fn(), syncIn: vi.fn() },
      } as never,
    })).rejects.toThrow("native_controller_recovery_unsupported:metadata_format");

    expect(updates).toContainEqual(expect.objectContaining({
      table: nativeRunFinalizations,
      values: expect.objectContaining({
        phase: "terminal_failure",
        failureCode: "native_continuation_requires_reconciliation",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      }),
    }));
  });

  it("settles nativeRunFinalizations with native_portable_task_ownership_unverified when reattach_remote_runner fails ownership check in state_migration", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "native-reattach-unverified-"));
    onTestFinished(async () => { vi.unstubAllEnvs(); await rm(tempDir, { recursive: true, force: true }); });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(tempDir, "state"));
    const remoteExec: NativeExecutionInputV1 = {
      ...execution,
      binding: { ...execution.binding, companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: randomUUID(), lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } },
    };
    const identity = {
      runnerInstanceId: "runner-warm",
      environmentLeaseId: "lease-origin",
      runId: remoteExec.binding.runId,
      normalizedSessionId: remoteExec.session.normalizedSessionId!,
      turnId: "turn-2",
      itemId: "item-2",
    };
    const checkpointDir = join(tempDir, "reattach-checkpoint-src");
    const controller = new DurablePrpControlPlane({
      stateDirectory: checkpointDir,
      identity,
      expectedRunnerVersion: "0.3.0",
      expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
    });
    const checkpointPayload = JSON.stringify(controller.store.state);
    await controller.stop();
    vi.spyOn(runnerCheckpoint, "restoreNativeRunnerCheckpoint").mockImplementationOnce(async (_db, _binding, targetRoot) => {
      mkdirSync(join(targetRoot, "control-plane"), { recursive: true });
      writeFileSync(join(targetRoot, "control-plane/control-plane-state.json"), checkpointPayload);
      return { records: new Map(), recoveryEvidence: identity } as never;
    });
    vi.spyOn(pluginTaskOwnership, "assertAttachedPortableTask").mockRejectedValueOnce(
      new Error("native_portable_task_ownership_unverified"),
    );

    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db = leaseDb(remoteExec, { leaseOwner: "boot:2:owner" }, {}, updates);

    await expect(executePaperclipNativeSession({
      db,
      execution: remoteExec,
      runnerInstanceId: "runner-warm",
      useRunnerd: true,
      restartRecovery: {
        kind: "reattach_remote_runner",
        runId: remoteExec.binding.runId,
        leaseOwner: "boot:2:owner",
        controllerGeneration: 2,
        providerAttempt: 1,
        restartKind: "hard",
        recoveryRequestId: null,
        remote: { kind: "plugin_task", leaseId: "lease-reused" },
      },
      runnerExecutionTarget: {
        kind: "remote",
        transport: "sandbox",
        remoteCwd: "/work",
        environmentId: "env-1",
        leaseId: "lease-reused",
        reusableLeaseConfigured: true,
        sandboxLeaseAcquisition: { outcome: "resumed", providerLeaseId: "task-1" },
        runner: { execute: vi.fn(), syncIn: vi.fn() },
        runnerTask: vi.fn(),
      } as never,
    })).rejects.toThrow("native_portable_task_ownership_unverified");

    expect(updates).toContainEqual(expect.objectContaining({
      table: nativeRunFinalizations,
      values: expect.objectContaining({
        phase: "terminal_failure",
        failureCode: "native_portable_task_ownership_unverified",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      }),
    }));
  });

  it.each([
    { label: "fast-path hit", toolRefreshOnResume: false, rejectLeaseWrite: false },
    { label: "fast-path miss", toolRefreshOnResume: true, rejectLeaseWrite: false },
    { label: "lease-write rejection cleanup", toolRefreshOnResume: false, rejectLeaseWrite: true },
  ])("syncs reusable lease runnerTaskIdentity on warm follow-up attach ($label)", async ({ toolRefreshOnResume, rejectLeaseWrite }) => {
    const tempDir = await mkdtemp(join(tmpdir(), "native-warm-lease-sync-"));
    const checkpointReg = vi.spyOn(runnerCheckpoint, "nativeRunnerCheckpointRegistration").mockReturnValue(async () => undefined);
    const environmentId = `warm-sync-env-${randomUUID()}`;
    const releaseSpies: Array<ReturnType<typeof vi.fn>> = [];
    const ownerSpy = rejectLeaseWrite
      ? (() => {
          const orig = pluginTaskRuntime.createPluginRunnerTaskOwner;
          return vi.spyOn(pluginTaskRuntime, "createPluginRunnerTaskOwner").mockImplementation((...args) => {
            const owner = orig(...args);
            const origReg = owner.driver.controlPlaneRegistration;
            if (origReg) {
              owner.driver.controlPlaneRegistration = async (...regArgs) => {
                const reg = await origReg(...regArgs);
                const spy = vi.spyOn(reg, "release");
                releaseSpies.push(spy as unknown as ReturnType<typeof vi.fn>);
                return reg;
              };
            }
            return owner;
          });
        })()
      : null;
    onTestFinished(async () => {
      ownerSpy?.mockRestore();
      checkpointReg.mockRestore();
      vi.unstubAllEnvs();
      await closeWarmNativeSessionsForEnvironment({ environmentId, reason: "test cleanup" });
      await rm(tempDir, { recursive: true, force: true });
    });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(tempDir, "state"));
    const controllerArtifact = join(tempDir, "warm-lease-sync-runnerd");
    const credDir = join(tempDir, "cred");
    await mkdir(credDir, { recursive: true });
    await writeFile(join(credDir, "auth.json"), "{}", { mode: 0o600 });
    await writeFile(controllerArtifact, "fixture bootstrap artifact");
    const sessionId = randomUUID(), companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const first: NativeExecutionInputV1 = {
      ...execution,
      binding: { ...execution.binding, companyId, agentId, issueId, runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: sessionId, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } },
    };
    const second: NativeExecutionInputV1 = {
      ...first,
      binding: { ...first.binding, runId: randomUUID() },
    };
    const runnerTask = vi.fn(async (op: { kind: string; requirements?: RunnerProviderLaunchRequirements; configurationId?: string; provider?: string }) => {
      if (op.kind === "describe") {
        return {
          kind: "description",
          taskId: "sandbox-warm",
          runner: { version: "backup-fixture", digest: `sha256:${"a".repeat(64)}` },
          executionContextVersion: 1,
          launchPreparationVersion: 1,
          projectAuthCheckVersion: 1,
          warmTaskVersion: 1,
        };
      }
      if (op.kind === "prepare" && op.requirements) {
        return {
          kind: "prepared",
          taskId: "sandbox-warm",
          launch: {
            configurationId: `launch-${op.requirements.identity.runId}`,
            requirementsDigest: runnerLaunchRequirementsDigest(op.requirements),
            provider: createRunnerProviderLaunch(op.requirements, {
              options: {},
              root: "/runner",
              cwd: "/workspace",
              codexHome: "/account",
              codexCommand: "/bin/codex",
              providerNodeCommand: "/bin/node",
              opencodeProxyPath: "",
              acpxSidecarPath: "",
            }),
          },
        };
      }
      if (op.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "sandbox-warm", configurationId: op.configurationId ?? "cfg", provider: op.provider ?? "openai", allowed: true };
      }
      if (op.kind === "status") {
        return { kind: "status", taskId: "sandbox-warm", phase: "running", executionStopped: false, sessionStateAvailable: false };
      }
      if (op.kind === "connection") {
        return {
          kind: "connection",
          taskId: "sandbox-warm",
          endpoint: {
            kind: "authenticated_websocket",
            websocketUrl: "wss://sandbox.invalid/runner",
            secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
            generation: "1",
          },
        };
      }
      return { kind: "accepted", taskId: "sandbox-warm" };
    });
    const makeTarget = (leaseId: string, outcome: "created" | "resumed") => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: "/workspace",
      environmentId,
      leaseId,
      providerKey: "daytona",
      reusableLeaseConfigured: true,
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "sandbox-warm" },
      effectiveCapabilities: { runnerWebSocketIngress: true },
      runner: { execute: vi.fn(async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" })), syncIn: vi.fn(async () => undefined) },
      runnerTask,
      getRunnerIngressEndpoint: async () => ({
        kind: "authenticated_websocket" as const,
        websocketUrl: "wss://sandbox.invalid/runner",
        secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
        generation: "1",
        refresh: vi.fn(),
        close: vi.fn(async () => undefined),
      }),
    });

    const db1 = leaseDb(first);
    (db1 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db1);
    (db1 as unknown as Record<string, unknown>).execute = async () => [];
    const select1 = db1.select.bind(db1);
    db1.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === environmentLeases) {
          const rows = [{ metadata: { driver: "plugin", runnerTaskLease: true }, status: "active", providerLeaseId: "sandbox-warm", companyId, heartbeatRunId: first.binding.runId }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select1(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    let transportOptions!: RunnerTransportOptions & {
      prepareLaunch: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["prepareLaunch"]>;
      runnerProcessLauncher: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["runnerProcessLauncher"]>;
      controlPlaneRegistration: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["controlPlaneRegistration"]>;
    };
    let controller1: DurablePrpControlPlane | undefined;
    let registration1: Awaited<ReturnType<typeof transportOptions.controlPlaneRegistration>> | undefined;
    let controller2: DurablePrpControlPlane | undefined;
    let registration2: Awaited<ReturnType<typeof transportOptions.controlPlaneRegistration>> | undefined;
    onTestFinished(async () => {
      try { await registration2?.release(); } catch {}
      try { await controller2?.stop(); } catch {}
      try { await registration1?.release(); } catch {}
      try { await controller1?.stop(); } catch {}
    });

    state.execute.mockReset()
      .mockImplementationOnce(async options => {
        state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
        transportOptions = state.createTransport.mock.calls.at(-1)![0] as typeof transportOptions;
        const prpId = transportOptions.prpIdentity as NonNullable<Parameters<typeof transportOptions.controlPlaneRegistration>[1]>;
        const launchReqs: RunnerProviderLaunchRequirements = {
          schema: "paperclip.runner.launch-requirements.v1",
          identity: prpId,
          provider: "codex",
          model: "gpt-5.4",
          instructions: "Core policy",
          runtimeContext: null,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: false,
          includeCollaborationModeInstructions: false,
        };
        await transportOptions.prepareLaunch(launchReqs);
        controller1 = new DurablePrpControlPlane({
          stateDirectory: join(transportOptions.stateDirectory!, "control-plane"),
          identity: prpId,
          expectedRunnerVersion: "backup-fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        registration1 = await transportOptions.controlPlaneRegistration(controller1);
        const launchHandle = transportOptions.runnerProcessLauncher({
          command: "/controller/paperclip-runnerd",
          args: [],
          cwd: "/controller",
          environment: {},
          nativeRunner: {
            identity: prpId,
            ticket: "ticket-1",
            diagnosticsDirectory: "/controller/private/diagnostics",
            stateDirectory: transportOptions.stateDirectory!,
            runnerVersion: "backup-fixture",
            runnerDigest: `sha256:${"a".repeat(64)}`,
            maxOutboxBytes: 262144,
            p0ReserveBytes: 65536,
            lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
          },
        } as never);
        void launchHandle.completion.catch(() => undefined);
        await vi.waitFor(() => {
          expect(runnerTask).toHaveBeenCalledWith(expect.objectContaining({ kind: "submit" }), expect.anything());
        });
        await registration1.release();
        await options.onSession?.({ close: vi.fn(async () => undefined) });
        return {
          result: { summary: "turn 1 done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: "turn-warm-1",
          normalizedSessionId: sessionId,
          providerSessionId: "provider-warm-thread",
          driverKind: "test",
          driverVersion: "1",
          nativeEventCount: 0,
          highestContiguousSourceSeq: 0,
        };
      })
      .mockImplementationOnce(async () => {
        if (toolRefreshOnResume) {
          expect(state.createBackend).toHaveBeenCalledTimes(2);
        }
        controller2 = new DurablePrpControlPlane({
          stateDirectory: join(transportOptions.stateDirectory!, "control-plane-second"),
          identity: transportOptions.prpIdentity! as ConstructorParameters<typeof DurablePrpControlPlane>[0]["identity"],
          expectedRunnerVersion: "backup-fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        const attachedIdentity = {
          ...(transportOptions.prpIdentity as NonNullable<Parameters<typeof transportOptions.controlPlaneRegistration>[1]>),
          environmentLeaseId: "lease-first",
          runId: second.binding.runId,
          turnId: "turn-warm-2",
          itemId: "item-warm-2",
        };
        const attachLaunchReqs: RunnerProviderLaunchRequirements = {
          schema: "paperclip.runner.launch-requirements.v1",
          identity: attachedIdentity,
          provider: "codex",
          model: "gpt-5.4",
          instructions: "Core policy",
          runtimeContext: null,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: false,
          includeCollaborationModeInstructions: false,
        };
        // Registration overlaps with prepareLaunch during warm attachRun and must not
        // write runnerTaskIdentity before prepare's ownership check finishes.
        registration2 = await transportOptions.controlPlaneRegistration(controller2, attachedIdentity);
        expect(updates2.filter(entry => entry.table === environmentLeases)).toHaveLength(0);
        try {
          await transportOptions.prepareLaunch(attachLaunchReqs);
        } catch (error) {
          await registration2.release();
          registration2 = undefined;
          throw error;
        }
        return {
          result: { summary: "turn 2 done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: "turn-warm-2",
          normalizedSessionId: sessionId,
          providerSessionId: "provider-warm-thread",
          driverKind: "test",
          driverVersion: "1",
          nativeEventCount: 0,
          highestContiguousSourceSeq: 0,
        };
      });

    await executePaperclipNativeSession({
      db: db1,
      execution: first,
      runnerInstanceId: "warm-attach-runner",
      useRunnerd: true,
      runnerRemoteBinaryPath: controllerArtifact,
      runnerRemoteCodexPath: controllerArtifact,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-warm",
      managedAiCredentialIdentity: "cred-warm",
      managedAiCredentialHome: credDir,
      runnerExecutionTarget: makeTarget("lease-first", "created") as never,
    });

    const updates2: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const db2 = leaseDb(second, {}, {}, updates2);
    if (rejectLeaseWrite) {
      const origUpdate = db2.update.bind(db2);
      db2.update = ((table: unknown) => {
        if (table === environmentLeases) {
          return {
            set: () => ({
              where: () => ({
                returning: async () => {
                  throw new Error("lease_write_failed");
                },
              }),
            }),
          };
        }
        return origUpdate(table as never);
      }) as Db["update"];
    }
    (db2 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db2);
    (db2 as unknown as Record<string, unknown>).execute = async () => [];
    const select2 = db2.select.bind(db2);
    let finalizationSelects = 0;
    let runSelects = 0;
    db2.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === nativeRunFinalizations && finalizationSelects++ === 0) {
          const rows = [{ runId: first.binding.runId, companyId, issueId, phase: "committed", attempt: 1, leaseOwner: null, leaseExpiresAt: null, resultId: "prior-ok" }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), where: () => query, limit: () => query, for: () => query };
          return query;
        }
        if (table === heartbeatRuns && runSelects++ === 0) {
          const rows = [{ id: first.binding.runId, agentId, companyId, nativeIssueId: issueId, nativeSessionId: sessionId, runnerInstanceId: "warm-attach-runner", status: "succeeded", runnerProfileJson: { nativeExecutionInput: first }, resultJson: {} }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), where: () => query, limit: () => query, for: () => query };
          return query;
        }
        if (table === environmentLeases) {
          const rows = [{
            id: "lease-second",
            companyId,
            providerLeaseId: "sandbox-warm",
            status: "active",
            heartbeatRunId: second.binding.runId,
            releasedAt: null,
            metadata: { driver: "plugin", runnerTaskLease: true, runnerTaskReused: true, runnerTaskPreviousLeaseId: "lease-first" },
          }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select2(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    const resumeSpy = toolRefreshOnResume
      ? vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("sandbox-warm")
      : undefined;
    const turn2Promise = executePaperclipNativeSession({
      db: db2,
      execution: toolRefreshOnResume
        ? ({ ...second, task: { ...second.task, workMode: "ask" } } as unknown as NativeExecutionInput)
        : second,
      runnerInstanceId: "warm-attach-runner",
      useRunnerd: true,
      runnerRemoteBinaryPath: controllerArtifact,
      runnerRemoteCodexPath: controllerArtifact,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-warm",
      managedAiCredentialIdentity: "cred-warm",
      managedAiCredentialHome: credDir,
      runnerExecutionTarget: makeTarget("lease-second", "resumed") as never,
    });

    if (rejectLeaseWrite) {
      await expect(turn2Promise).rejects.toThrow("lease_write_failed");
      expect(releaseSpies.at(-1)).toHaveBeenCalledOnce();
      return;
    }

    try {
      await turn2Promise;
    } finally {
      resumeSpy?.mockRestore();
    }

    const dialect = new PgDialect();
    const leaseUpdates = updates2.filter(entry => entry.table === environmentLeases);
    expect(leaseUpdates.length).toBeGreaterThan(0);
    const serialized = leaseUpdates.map(entry => JSON.stringify(dialect.sqlToQuery(entry.values.metadata as SQL))).join("\n");
    expect(serialized).toContain(second.binding.runId);
    expect(serialized).toContain("turn-warm-2");
    expect(serialized).toContain("item-warm-2");
    expect(serialized).toContain("lease-first");
  });

  it.each([
    { label: "config change (retireWarmEntry)", mode: "config_change" as const },
    { label: "session identity change (retire_superseded_warm)", mode: "session_change" as const },
  ])("retires an in-process warm pluginTask predecessor through the successor's same-task claimant transport on $label", async ({ mode }) => {
    const tempDir = await mkdtemp(join(tmpdir(), `paperclip-same-task-retire-${mode}-`));
    const environmentId = randomUUID();
    const checkpointReg = vi.spyOn(runnerCheckpoint, "nativeRunnerCheckpointRegistration").mockReturnValue(async () => undefined);
    onTestFinished(async () => {
      checkpointReg.mockRestore();
      vi.unstubAllEnvs();
      await closeWarmNativeSessionsForEnvironment({ environmentId, reason: "test cleanup" });
      await rm(tempDir, { recursive: true, force: true });
    });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(tempDir, "state"));
    const controllerArtifact = join(tempDir, "same-task-retire-runnerd");
    const credDir = join(tempDir, "cred");
    await mkdir(credDir, { recursive: true });
    await writeFile(join(credDir, "auth.json"), "{}", { mode: 0o600 });
    await writeFile(controllerArtifact, "fixture bootstrap artifact");
    const sessionId1 = randomUUID(), sessionId2 = mode === "session_change" ? randomUUID() : sessionId1;
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const first: NativeExecutionInputV1 = {
      ...execution,
      binding: { ...execution.binding, companyId, agentId, issueId, runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: sessionId1, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } },
    };
    const second: NativeExecutionInputV1 = {
      ...first,
      binding: { ...first.binding, runId: randomUUID() },
      ...(mode === "config_change"
        ? { provider: { ...first.provider, model: "gpt-5.4-mini" } }
        : { session: { ...first.session, normalizedSessionId: sessionId2 } }),
    };

    const makeDescription = (taskId: string) => ({
      kind: "description",
      taskId,
      runner: { version: "backup-fixture", digest: `sha256:${"a".repeat(64)}` },
      executionContextVersion: 1,
      launchPreparationVersion: 1,
      projectAuthCheckVersion: 1,
      warmTaskVersion: 1,
    });
    const makePrepared = (taskId: string, requirements: RunnerProviderLaunchRequirements) => ({
      kind: "prepared",
      taskId,
      launch: {
        configurationId: `launch-${requirements.identity.runId}`,
        requirementsDigest: runnerLaunchRequirementsDigest(requirements),
        provider: createRunnerProviderLaunch(requirements, {
          options: {},
          root: "/runner",
          cwd: "/workspace",
          codexHome: "/account",
          codexCommand: "/bin/codex",
          providerNodeCommand: "/bin/node",
          opencodeProxyPath: "",
          acpxSidecarPath: "",
        }),
      },
    });

    const claimantChangedError = (operation: string) => Object.assign(new Error("Sandbox cleanup placement changed"), {
      pluginTaskError: {
        operation,
        rpcErrorCode: "worker_error",
        cause: "worker_exception",
        retryable: true,
      },
    });

    let successorClaimedSandbox = false;
    const runnerTask1 = vi.fn(async (op: { kind: string; requirements?: RunnerProviderLaunchRequirements; configurationId?: string; provider?: string }) => {
      if (op.kind === "describe") return makeDescription("sandbox-warm");
      if (op.kind === "prepare" && op.requirements) return makePrepared("sandbox-warm", op.requirements);
      if (op.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "sandbox-warm", configurationId: op.configurationId ?? "cfg", provider: op.provider ?? "openai", allowed: true };
      }
      if (successorClaimedSandbox && ["stop", "status", "read_state", "credentials", "complete"].includes(op.kind)) {
        // Predecessor's superseded lease is rejected once successor claims the same physical sandbox task.
        throw claimantChangedError(op.kind);
      }
      if (op.kind === "status") {
        return { kind: "status", taskId: "sandbox-warm", phase: "running", executionStopped: false, sessionStateAvailable: false };
      }
      if (op.kind === "credentials") {
        return { kind: "credentials", taskId: "sandbox-warm", credential: null };
      }
      if (op.kind === "connection") {
        return {
          kind: "connection",
          taskId: "sandbox-warm",
          endpoint: {
            kind: "authenticated_websocket",
            websocketUrl: "wss://sandbox.invalid/runner",
            secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
            generation: "1",
          },
        };
      }
      return { kind: "accepted", taskId: "sandbox-warm" };
    });

    let successorStoppedTask1 = false;
    const runnerTask2 = vi.fn(async (op: { kind: string; identity?: Record<string, unknown>; requirements?: RunnerProviderLaunchRequirements; configurationId?: string; provider?: string }) => {
      successorClaimedSandbox = true;
      if (op.kind === "describe") return makeDescription("sandbox-warm");
      if (op.kind === "prepare" && op.requirements) return makePrepared("sandbox-warm", op.requirements);
      if (op.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "sandbox-warm", configurationId: op.configurationId ?? "cfg", provider: op.provider ?? "openai", allowed: true };
      }
      if (op.kind === "stop") {
        successorStoppedTask1 = true;
        return { kind: "accepted", taskId: "sandbox-warm" };
      }
      if (op.kind === "status") {
        return {
          kind: "status",
          taskId: "sandbox-warm",
          phase: successorStoppedTask1 ? "completed" : "running",
          ...(successorStoppedTask1 ? { exitCode: 0 } : {}),
          executionStopped: successorStoppedTask1,
          sessionStateAvailable: true,
        };
      }
      if (op.kind === "read_state") {
        return {
          kind: "state",
          taskId: "sandbox-warm",
          state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...op.identity },
        };
      }
      if (op.kind === "credentials") {
        return { kind: "credentials", taskId: "sandbox-warm", credential: null };
      }
      if (op.kind === "complete") {
        return { kind: "accepted", taskId: "sandbox-warm" };
      }
      if (op.kind === "connection") {
        return {
          kind: "connection",
          taskId: "sandbox-warm",
          endpoint: {
            kind: "authenticated_websocket",
            websocketUrl: "wss://sandbox.invalid/runner",
            secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
            generation: "2",
          },
        };
      }
      return { kind: "accepted", taskId: "sandbox-warm" };
    });

    const makeTarget = (leaseId: string, outcome: "created" | "resumed", task: typeof runnerTask1) => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: "/workspace",
      environmentId,
      leaseId,
      providerKey: "daytona",
      reusableLeaseConfigured: true,
      sandboxLeaseAcquisition: { outcome, providerLeaseId: "sandbox-warm" },
      effectiveCapabilities: { runnerWebSocketIngress: true },
      runner: { execute: vi.fn(async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" })), syncIn: vi.fn(async () => undefined) },
      runnerTask: task,
      getRunnerIngressEndpoint: async () => ({
        kind: "authenticated_websocket" as const,
        websocketUrl: "wss://sandbox.invalid/runner",
        secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
        generation: "1",
        refresh: vi.fn(),
        close: vi.fn(async () => undefined),
      }),
    });

    const db1 = leaseDb(first);
    (db1 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db1);
    (db1 as unknown as Record<string, unknown>).execute = async () => [];
    const select1 = db1.select.bind(db1);
    db1.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === environmentLeases) {
          const rows = [{ metadata: { driver: "plugin", runnerTaskLease: true }, status: "active", providerLeaseId: "sandbox-warm", companyId, heartbeatRunId: first.binding.runId }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select1(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    let controller1: DurablePrpControlPlane | undefined;
    let registration1: Awaited<ReturnType<NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["controlPlaneRegistration"]>>> | undefined;
    onTestFinished(async () => {
      try { await registration1?.release(); } catch {}
      try { await controller1?.stop(); } catch {}
    });

    state.execute.mockReset()
      .mockImplementationOnce(async options => {
        state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
        const transportOptions = state.createTransport.mock.calls.at(-1)![0] as RunnerTransportOptions & {
          prepareLaunch: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["prepareLaunch"]>;
          readRunnerState: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["readRunnerState"]>;
          runnerProcessLauncher: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["runnerProcessLauncher"]>;
          controlPlaneRegistration: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["controlPlaneRegistration"]>;
        };
        const prpId = transportOptions.prpIdentity as NonNullable<Parameters<typeof transportOptions.controlPlaneRegistration>[1]>;
        await transportOptions.prepareLaunch({
          schema: "paperclip.runner.launch-requirements.v1",
          identity: prpId,
          provider: "codex",
          model: "gpt-5.4",
          instructions: "Core policy",
          runtimeContext: null,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: false,
          includeCollaborationModeInstructions: false,
        });
        controller1 = new DurablePrpControlPlane({
          stateDirectory: join(transportOptions.stateDirectory!, "control-plane"),
          identity: prpId,
          expectedRunnerVersion: "backup-fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        registration1 = await transportOptions.controlPlaneRegistration(controller1);
        const launchHandle = transportOptions.runnerProcessLauncher({
          command: "/controller/paperclip-runnerd",
          args: [],
          cwd: "/controller",
          environment: {},
          nativeRunner: {
            identity: prpId,
            ticket: "ticket-1",
            diagnosticsDirectory: "/controller/private/diagnostics",
            stateDirectory: transportOptions.stateDirectory!,
            runnerVersion: "backup-fixture",
            runnerDigest: `sha256:${"a".repeat(64)}`,
            maxOutboxBytes: 262144,
            p0ReserveBytes: 65536,
            lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
          },
        } as never);
        void launchHandle.completion.catch(() => undefined);
        await vi.waitFor(() => {
          expect(runnerTask1).toHaveBeenCalledWith(expect.objectContaining({ kind: "submit" }), expect.anything());
        });
        await registration1.release();
        await options.onSession?.({
          close: vi.fn(async () => {
            const suspendedState = await transportOptions.readRunnerState();
            expect(suspendedState.lifecycle).toBe("suspended");
            await registration1!.checkpoint!("settled");
          }),
        });
        return {
          result: { summary: "turn 1 done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: "turn-warm-1",
          normalizedSessionId: sessionId1,
          providerSessionId: "provider-warm-thread",
          driverKind: "test",
          driverVersion: "1",
          nativeEventCount: 0,
          highestContiguousSourceSeq: 0,
        };
      })
      .mockImplementationOnce(async () => ({
        result: { summary: "turn 2 done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: "turn-warm-2",
        normalizedSessionId: sessionId2,
        providerSessionId: "provider-warm-thread-2",
        driverKind: "test",
        driverVersion: "1",
        nativeEventCount: 0,
        highestContiguousSourceSeq: 0,
      }));

    await executePaperclipNativeSession({
      db: db1,
      execution: first,
      runnerInstanceId: "same-task-retire-runner",
      useRunnerd: true,
      runnerRemoteBinaryPath: controllerArtifact,
      runnerRemoteCodexPath: controllerArtifact,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-warm",
      managedAiCredentialIdentity: "cred-warm",
      managedAiCredentialHome: credDir,
      runnerExecutionTarget: makeTarget("lease-first", "created", runnerTask1) as never,
    });

    const db2 = leaseDb(second);
    (db2 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db2);
    (db2 as unknown as Record<string, unknown>).execute = async () => [];
    const select2 = db2.select.bind(db2);
    const dialect = new PgDialect();
    db2.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === nativeRunFinalizations || table === heartbeatRuns) {
          const base = select2(fields as never).from(table as never) as unknown as {
            where: (clause: unknown) => unknown;
          };
          return {
            ...base,
            where: (clause: unknown) => {
              const params = clause ? dialect.sqlToQuery(clause as SQL).params : [];
              if (params.includes(first.binding.runId)) {
                const rows = table === nativeRunFinalizations
                  ? [{ runId: first.binding.runId, companyId, issueId, phase: "committed", attempt: 1, leaseOwner: null, leaseExpiresAt: null, resultId: "prior-ok" }]
                  : [{ id: first.binding.runId, agentId, companyId, nativeIssueId: issueId, nativeSessionId: sessionId1, runnerInstanceId: "same-task-retire-runner", status: "succeeded", runnerProfileJson: { nativeExecutionInput: first }, resultJson: {} }];
                const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), where: () => query, limit: () => query, for: () => query };
                return query;
              }
              return base.where(clause);
            },
          };
        }
        if (table === environmentLeases) {
          const rows = [{
            id: "lease-second",
            companyId,
            providerLeaseId: "sandbox-warm",
            status: "active",
            heartbeatRunId: second.binding.runId,
            releasedAt: null,
            metadata: { driver: "plugin", runnerTaskLease: true, runnerTaskReused: true, runnerTaskPreviousLeaseId: "lease-first" },
          }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select2(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    const resumeSpy = vi.spyOn(environmentTaskRuntime, "resolvePluginTaskResume").mockResolvedValue("sandbox-warm");
    let result2!: Awaited<ReturnType<typeof executePaperclipNativeSession>>;
    // Successor lease acquisition (`environmentResumeLease`) moves active claimant ownership
    // to run-2 before `executePaperclipNativeSession` starts retiring the warm predecessor.
    successorClaimedSandbox = true;
    try {
      result2 = await executePaperclipNativeSession({
        db: db2,
        execution: second,
        runnerInstanceId: "same-task-retire-runner",
        useRunnerd: true,
        runnerRemoteBinaryPath: controllerArtifact,
        runnerRemoteCodexPath: controllerArtifact,
        runnerIngressAuthorized: true,
        managedAiAccountIdentity: "acct-warm",
        managedAiCredentialIdentity: "cred-warm",
        managedAiCredentialHome: credDir,
        runnerExecutionTarget: makeTarget("lease-second", "resumed", runnerTask2) as never,
      });
    } finally {
      resumeSpy.mockRestore();
    }

    expect(result2.exitCode).toBe(0);
    expect(runnerTask1).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "stop" }), expect.anything());
    expect(runnerTask1).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "read_state" }), expect.anything());
    expect(runnerTask1).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "credentials" }), expect.anything());
    expect(runnerTask2).toHaveBeenCalledWith(expect.objectContaining({ kind: "read_state" }), { expectedTaskId: "sandbox-warm" });
    expect(runnerTask2).toHaveBeenCalledWith(expect.objectContaining({ kind: "stop" }), { expectedTaskId: "sandbox-warm" });
    expect(runnerTask2).toHaveBeenCalledWith(expect.objectContaining({ kind: "status" }), { expectedTaskId: "sandbox-warm" });
    expect(runnerTask2).toHaveBeenCalledWith(expect.objectContaining({ kind: "complete" }), { expectedTaskId: "sandbox-warm" });
  });

  it("never substitutes the successor's runnerTask when retiring a warm predecessor on a different providerLeaseId", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "paperclip-diff-task-retire-"));
    const environmentId = randomUUID();
    const checkpointReg = vi.spyOn(runnerCheckpoint, "nativeRunnerCheckpointRegistration").mockReturnValue(async () => undefined);
    onTestFinished(async () => {
      checkpointReg.mockRestore();
      vi.unstubAllEnvs();
      await closeWarmNativeSessionsForEnvironment({ environmentId, reason: "test cleanup" });
      await rm(tempDir, { recursive: true, force: true });
    });
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(tempDir, "state"));
    const controllerArtifact = join(tempDir, "diff-task-retire-runnerd");
    const credDir = join(tempDir, "cred");
    await mkdir(credDir, { recursive: true });
    await writeFile(join(credDir, "auth.json"), "{}", { mode: 0o600 });
    await writeFile(controllerArtifact, "fixture bootstrap artifact");
    const sessionId = randomUUID(), sessionId2 = randomUUID(), companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const first: NativeExecutionInputV1 = {
      ...execution,
      binding: { ...execution.binding, companyId, agentId, issueId, runId: randomUUID() },
      session: { ...execution.session, normalizedSessionId: sessionId, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } },
    };
    const second: NativeExecutionInputV1 = {
      ...first,
      binding: { ...first.binding, runId: randomUUID() },
      session: { ...first.session, normalizedSessionId: sessionId2 },
    };

    const makeDescription = (taskId: string) => ({
      kind: "description",
      taskId,
      runner: { version: "backup-fixture", digest: `sha256:${"a".repeat(64)}` },
      executionContextVersion: 1,
      launchPreparationVersion: 1,
      projectAuthCheckVersion: 1,
      warmTaskVersion: 1,
    });
    const makePrepared = (taskId: string, requirements: RunnerProviderLaunchRequirements) => ({
      kind: "prepared",
      taskId,
      launch: {
        configurationId: `launch-${requirements.identity.runId}`,
        requirementsDigest: runnerLaunchRequirementsDigest(requirements),
        provider: createRunnerProviderLaunch(requirements, {
          options: {},
          root: "/runner",
          cwd: "/workspace",
          codexHome: "/account",
          codexCommand: "/bin/codex",
          providerNodeCommand: "/bin/node",
          opencodeProxyPath: "",
          acpxSidecarPath: "",
        }),
      },
    });

    const runnerTask1 = vi.fn(async (op: { kind: string; identity?: Record<string, unknown>; requirements?: RunnerProviderLaunchRequirements; configurationId?: string; provider?: string }) => {
      if (op.kind === "describe") return makeDescription("sandbox-task-1");
      if (op.kind === "prepare" && op.requirements) return makePrepared("sandbox-task-1", op.requirements);
      if (op.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "sandbox-task-1", configurationId: op.configurationId ?? "cfg", provider: op.provider ?? "openai", allowed: true };
      }
      if (op.kind === "status") {
        return { kind: "status", taskId: "sandbox-task-1", phase: "running", executionStopped: false, sessionStateAvailable: false };
      }
      if (op.kind === "read_state") {
        return { kind: "state", taskId: "sandbox-task-1", state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...op.identity } };
      }
      if (op.kind === "stop") {
        throw new Error("stop failed on old sandbox");
      }
      if (op.kind === "connection") {
        return {
          kind: "connection",
          taskId: "sandbox-task-1",
          endpoint: {
            kind: "authenticated_websocket",
            websocketUrl: "wss://sandbox.invalid/runner",
            secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
            generation: "1",
          },
        };
      }
      return { kind: "accepted", taskId: "sandbox-task-1" };
    });

    const runnerTask2 = vi.fn(async (op: { kind: string; requirements?: RunnerProviderLaunchRequirements; configurationId?: string; provider?: string }) => {
      if (op.kind === "describe") return makeDescription("sandbox-task-2");
      if (op.kind === "prepare" && op.requirements) return makePrepared("sandbox-task-2", op.requirements);
      if (op.kind === "check_project_auth") {
        return { kind: "project_auth", taskId: "sandbox-task-2", configurationId: op.configurationId ?? "cfg", provider: op.provider ?? "openai", allowed: true };
      }
      return { kind: "accepted", taskId: "sandbox-task-2" };
    });

    const makeTarget = (leaseId: string, providerLeaseId: string, task: typeof runnerTask1) => ({
      kind: "remote" as const,
      transport: "sandbox" as const,
      remoteCwd: "/workspace",
      environmentId,
      leaseId,
      providerKey: "daytona",
      reusableLeaseConfigured: true,
      sandboxLeaseAcquisition: { outcome: "created" as const, providerLeaseId },
      effectiveCapabilities: { runnerWebSocketIngress: true },
      runner: { execute: vi.fn(async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" })), syncIn: vi.fn(async () => undefined) },
      runnerTask: task,
      getRunnerIngressEndpoint: async () => ({
        kind: "authenticated_websocket" as const,
        websocketUrl: "wss://sandbox.invalid/runner",
        secretHeaders: [{ name: "Authorization", value: "fixture-ingress" }],
        generation: "1",
        refresh: vi.fn(),
        close: vi.fn(async () => undefined),
      }),
    });

    const db1 = leaseDb(first);
    (db1 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db1);
    (db1 as unknown as Record<string, unknown>).execute = async () => [];
    const select1 = db1.select.bind(db1);
    db1.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === environmentLeases) {
          const rows = [{ metadata: { driver: "plugin", runnerTaskLease: true }, status: "active", providerLeaseId: "sandbox-task-1", companyId, heartbeatRunId: first.binding.runId }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select1(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    let controller1: DurablePrpControlPlane | undefined;
    let registration1: Awaited<ReturnType<NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["controlPlaneRegistration"]>>> | undefined;
    onTestFinished(async () => {
      try { await registration1?.release(); } catch {}
      try { await controller1?.stop(); } catch {}
    });

    state.execute.mockReset()
      .mockImplementationOnce(async options => {
        state.createBackend.mock.calls.at(-1)![1].codexTransportFactory!();
        const transportOptions = state.createTransport.mock.calls.at(-1)![0] as RunnerTransportOptions & {
          prepareLaunch: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["prepareLaunch"]>;
          readRunnerState: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["readRunnerState"]>;
          runnerProcessLauncher: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["runnerProcessLauncher"]>;
          controlPlaneRegistration: NonNullable<import("../../vendor/paperclip-runner/index.js").RunnerExecutionDriver["controlPlaneRegistration"]>;
        };
        const prpId = transportOptions.prpIdentity as NonNullable<Parameters<typeof transportOptions.controlPlaneRegistration>[1]>;
        await transportOptions.prepareLaunch({
          schema: "paperclip.runner.launch-requirements.v1",
          identity: prpId,
          provider: "codex",
          model: "gpt-5.4",
          instructions: "Core policy",
          runtimeContext: null,
          settings: {},
          approvalPolicy: "never",
          readOnly: false,
          preparedConversation: false,
          includeCollaborationModeInstructions: false,
        });
        controller1 = new DurablePrpControlPlane({
          stateDirectory: join(transportOptions.stateDirectory!, "control-plane"),
          identity: prpId,
          expectedRunnerVersion: "backup-fixture",
          expectedRunnerDigest: `sha256:${"a".repeat(64)}`,
        });
        registration1 = await transportOptions.controlPlaneRegistration(controller1);
        const launchHandle = transportOptions.runnerProcessLauncher({
          command: "/controller/paperclip-runnerd",
          args: [],
          cwd: "/controller",
          environment: {},
          nativeRunner: {
            identity: prpId,
            ticket: "ticket-1",
            diagnosticsDirectory: "/controller/private/diagnostics",
            stateDirectory: transportOptions.stateDirectory!,
            runnerVersion: "backup-fixture",
            runnerDigest: `sha256:${"a".repeat(64)}`,
            maxOutboxBytes: 262144,
            p0ReserveBytes: 65536,
            lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
          },
        } as never);
        void launchHandle.completion.catch(() => undefined);
        await vi.waitFor(() => {
          expect(runnerTask1).toHaveBeenCalledWith(expect.objectContaining({ kind: "submit" }), expect.anything());
        });
        await registration1.release();
        await options.onSession?.({
          close: vi.fn(async () => {
            const suspendedState = await transportOptions.readRunnerState();
            expect(suspendedState.lifecycle).toBe("suspended");
            await registration1!.checkpoint!("settled");
          }),
        });
        return {
          result: { summary: "turn 1 done" },
          terminal: { runTerminalState: "succeeded" },
          turnId: "turn-warm-1",
          normalizedSessionId: sessionId,
          providerSessionId: "provider-warm-thread",
          driverKind: "test",
          driverVersion: "1",
          nativeEventCount: 0,
          highestContiguousSourceSeq: 0,
        };
      })
      .mockImplementationOnce(async () => ({
        result: { summary: "turn 2 done" },
        terminal: { runTerminalState: "succeeded" },
        turnId: "turn-warm-2",
        normalizedSessionId: sessionId2,
        providerSessionId: "provider-warm-thread-2",
        driverKind: "test",
        driverVersion: "1",
        nativeEventCount: 0,
        highestContiguousSourceSeq: 0,
      }));

    await executePaperclipNativeSession({
      db: db1,
      execution: first,
      runnerInstanceId: "diff-task-retire-runner",
      useRunnerd: true,
      runnerRemoteBinaryPath: controllerArtifact,
      runnerRemoteCodexPath: controllerArtifact,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-warm",
      managedAiCredentialIdentity: "cred-warm",
      managedAiCredentialHome: credDir,
      runnerExecutionTarget: makeTarget("lease-first", "sandbox-task-1", runnerTask1) as never,
    });

    const db2 = leaseDb(second);
    (db2 as unknown as Record<string, unknown>).transaction = async (fn: (tx: Db) => Promise<unknown>) => fn(db2);
    (db2 as unknown as Record<string, unknown>).execute = async () => [];
    const select2 = db2.select.bind(db2);
    const dialect = new PgDialect();
    db2.select = ((fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === nativeRunFinalizations || table === heartbeatRuns) {
          const base = select2(fields as never).from(table as never) as unknown as {
            where: (clause: unknown) => unknown;
          };
          return {
            ...base,
            where: (clause: unknown) => {
              const params = clause ? dialect.sqlToQuery(clause as SQL).params : [];
              if (params.includes(first.binding.runId)) {
                const rows = table === nativeRunFinalizations
                  ? [{ runId: first.binding.runId, companyId, issueId, phase: "committed", attempt: 1, leaseOwner: null, leaseExpiresAt: null, resultId: "prior-ok" }]
                  : [{ id: first.binding.runId, agentId, companyId, nativeIssueId: issueId, nativeSessionId: sessionId, runnerInstanceId: "diff-task-retire-runner", status: "succeeded", runnerProfileJson: { nativeExecutionInput: first }, resultJson: {} }];
                const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), where: () => query, limit: () => query, for: () => query };
                return query;
              }
              return base.where(clause);
            },
          };
        }
        if (table === environmentLeases) {
          const rows = [{
            id: "lease-second",
            companyId,
            providerLeaseId: "sandbox-task-2",
            status: "active",
            heartbeatRunId: second.binding.runId,
            releasedAt: null,
            metadata: { driver: "plugin", runnerTaskLease: true },
          }];
          const query = { then: Promise.resolve(rows).then.bind(Promise.resolve(rows)), innerJoin: () => query, where: () => query, limit: () => query };
          return query;
        }
        const base = select2(fields as never).from(table as never) as unknown as Record<string, unknown>;
        return Object.assign(base, { innerJoin: () => base });
      },
    })) as unknown as Db["select"];

    const result2 = await executePaperclipNativeSession({
      db: db2,
      execution: second,
      runnerInstanceId: "diff-task-retire-runner",
      useRunnerd: true,
      runnerRemoteBinaryPath: controllerArtifact,
      runnerRemoteCodexPath: controllerArtifact,
      runnerIngressAuthorized: true,
      managedAiAccountIdentity: "acct-warm",
      managedAiCredentialIdentity: "cred-warm",
      managedAiCredentialHome: credDir,
      runnerExecutionTarget: makeTarget("lease-second", "sandbox-task-2", runnerTask2) as never,
    });

    expect(result2.exitCode).toBe(0);
    expect(runnerTask1).toHaveBeenCalledWith(expect.objectContaining({ kind: "stop" }), { expectedTaskId: "sandbox-task-1" });
    expect(runnerTask2).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "stop" }), expect.anything());
    expect(runnerTask2).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "complete" }), expect.anything());
  });
});
