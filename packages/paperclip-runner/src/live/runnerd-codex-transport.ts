import { providerTurnStartBefore, providerTurnToolCallSourceSeq } from "./provider-turn-tool-order.js";
import type { RunnerAttachmentDownloadGrant } from "../contracts/harness-driver.js";
import { readProviderFailure } from "../contracts/provider-failure.generated.js";
import { providerFailureFromError } from "../drivers/provider-failure.js";
import { isSandboxDiskFullFailure } from "../contracts/sandbox-disk-full.js";
import { confirmAntigravityProbeNativeRetirement } from "../drivers/acpx/antigravity-probe-retirement.js";
import { resolveGrokDisableWebSearch, admittedGrokWebSearchPolicy } from "../drivers/acpx/grok-web-search.js";
import { PRP_COMPLETION_TOOL_NAME, PRP_COMPLETION_RESULT_BRIDGE_INPUT_SCHEMA } from "../contracts/completion-result.js";
import { RunnerLaunchPreparationStore } from "./runner-launch-preparation-store.js";
import type { PreparedRunnerProviderLaunch, RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";
import { preparedRunnerLaunchWorkingDirectory, retargetPreparedRunnerProviderLaunch, validatePreparedRunnerLaunch, runnerLaunchPreparationDigest, runnerLaunchRequirementsDigest, runnerLaunchSettingsMatch, runnerProviderLaunchRequirements, preparedLaunchPolicy, recoveredRunnerLaunchParams, createRunnerProviderLaunch, createRunnerdCodexAppServerArgs, codexRuntimeContextReadOnlyRoots, trustedRuntimeReadOnlyRoots } from "./runner-provider-launch.js";
export { createRunnerdCodexAppServerArgs, resolveRunnerdAcpxPermissionMode, trustedRuntimeReadOnlyRoots, withCodexCollaborationRuntimeInstructions } from "./runner-provider-launch.js";
import { applyProviderObservabilityEnvironment, redactObservabilityDiagnostic } from "../drivers/agent-observability.js";
import { redactProviderDiagnostic } from "../drivers/diagnostic-redaction.js";
import type { RunnerExecutionDriver } from "../control-plane/runner-execution-driver.js";
import { resolvePinnedOpenCodeCommand } from "../drivers/opencode/opencode-server-driver.js";
import { OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS, OPENROUTER_IGNORED_HOSTS_ENV } from "../drivers/opencode/provider-proxy.js";
import { bindAcpxCandidateAdmission, isAntigravityNativeTarget, parseAcpxCandidateAdmission, type AcpxCandidateAdmission, type AcpxCandidateStartupAdmission } from "../drivers/acpx/candidate-admission.js";
import { ACPX_CAPABILITY_PROFILES } from "../drivers/acpx/capability-profiles.js";
import { resolveClaudeEffort, admittedClaudeEffort } from "../drivers/acpx/claude-effort.js";
import { resolveGrokEffort, admittedGrokEffort } from "../drivers/acpx/grok-effort.js";
import { admittedPiThinkingLevel, resolvePiThinkingLevel } from "../drivers/acpx/pi-thinking.js";
import { configuredEnvironment } from "../configured-environment.js";
import { githubCredentialEnvironment } from "../github-credential-environment.js";
import { resolveAcpxProviderMode } from "../drivers/acpx/provider-mode.js";
import { NATIVE_ASSET_PROVIDERS } from "../drivers/acpx/provider-assets-root.js";
import { normalizeTransportHomeEnvironment, preconfiguredCodexHome, usesPreconfiguredHome } from "../drivers/preconfigured-home.js";
import { isAcpxCanonicalInputMethod } from "../drivers/acpx/profile-extensions.js";
import { RunnerdTraceFrameIndex } from "./runnerd-trace-frame-index.js";
import { waitForWarmAttachmentReadiness } from "./warm-attachment-readiness.js";
import { createPollBackoff, waitPollDelay } from "./poll-backoff.js";
import { resolveCodexCommand } from "../drivers/codex/codex-command.js";
import { isCanonicalProviderEventType } from "../provider-events.js";
import { execFileSync } from "node:child_process";
import { readLinuxProcessStartedAt } from "./linux-process-start.js";
import { exitedRunnerLineageStopped, reapExitedRunnerLineage } from "./runner-lineage-reap.js";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open as openAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  CodexAppServerTransport,
  CodexRpcNotification,
  CodexRpcServerRequest,
  CodexServerRequestHandler,
  CodexTraceInterpretation,
  CodexTransportProcessInfo,
} from "../drivers/codex/app-server-transport.js";
import { createSanitizedCodexEnvironment } from "../drivers/codex/app-server-transport.js";
import {
  CodexAppServerDriver,
  codexSemanticToolSpecs,
} from "../drivers/codex/codex-app-server-driver.js";
import type {
  DurableRecoveryCommittedEvent,
  DurableRecoveryIdentity,
} from "../contracts/durable-recovery.js";
import type { DurableRecoveryCoreCommand } from "../control-plane/prp-transport-types.js";
import type { NativeRunIdentity, NativeTurnControlCapabilities } from "../contracts/types.js";
import type { PrpEvent } from "../protocol/replay-contract.js";
import { NativeSessionCloseUnrecoverableError, NativeSessionProtocolIntegrityError } from "../contracts/native-session-backend.js";
import { readSessionConsumptionFailureCause, type SessionConsumptionFailureCause } from "../native-session-consumption-cause.js";
import type {
  HarnessSession,
  HarnessRuntimeRequestResolution,
  PersistedHarnessProviderIdentity,
} from "../contracts/harness-driver.js";
import { NativeRunnerResumeStateUnavailableError, NativeRunnerSourceReconciliationRequiredError, runAttachRecoveryClass } from "../contracts/harness-driver.js";
import {
  atomicPrivateWrite,
  DurablePrpControlPlane,
  inspectReconcilableSuspendReceiptState,
  inspectStagedRunAttachment,
  SemanticToolHandedOffError,
  SemanticToolNotDispatchedError,
  durableRecoveryInternals,
  inspectWarmRunTransition,
  isRunnerRecoveryMaintenanceCommand,
  spawnRunner,
  waitForProcess,
  type RunnerProcessHandle,
  type RunnerProcessConnection,
  type DurablePrpControlPlaneOptions,
  runAttachToolCatalogFits,
  runAttachToolCatalogByteLimit,
  runAttachToolCatalogBytes,
  initialCatalogRejections,
  type InitialCatalogIdentity,
} from "../control-plane/durable-prp-control-plane.js";
import { ensureRunnerConfinementProbe } from "../control-plane/runner-confinement.js";
import {
  type QualifiedAcpxAgent,
} from "../drivers/acpx/qualified-profiles.js";
import { ACPX_CREDENTIAL_BINDING_ENV, createAcpxCredentialBinding, createSanitizedAcpxSpawnInput } from "../drivers/acpx/environment.js";
import { ACPX_AUTH_JSON_FILE_ENV, assertAcpxCredentialFileAdmissible } from "../drivers/acpx/credential-file.js";
import {
  createSanitizedAwsAgentCoreEnvironment,
  createSanitizedAzureFoundryEnvironment,
  createSanitizedClaudeManagedEnvironment,
} from "../drivers/claude-managed/environment.js";
import { retargetNativeSystemInstructions as retargetComposedInstructions, composeNativeSystemInstructions, type NativeRunRuntimeGrant, type NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";
import type {
  NativeAcpxPermissionMode,
  NativeOpenCodePermissionMode,
} from "../contracts/native-execution.js";
import {
  prepareIsolatedCodexHome,
  prepareIsolatedCodexRecoveryHome,
  releaseMaterializedNativeRuntimeSkills,
} from "../drivers/runtime-context-materializer.js";
import { resolvePackagedRunnerBinary, resolvePackagedRunnerBinaryAsync } from "./runner-binary.js";
import { RUNNERD_CANONICAL_ITEM, RUNNERD_RUN_TERMINAL, RUNNERD_RUNTIME_ACTIVITY, RUNNERD_SYNTHESIZED_FALLBACK } from "../drivers/codex/codex-driver-values.js";
import { GENERATED_ACPX_QUEUED_FOLLOW_UP_AGENTS, GENERATED_ACPX_STEERING_AGENTS } from "../drivers/acpx/generated-sidecar-contract.js";
import { crashPoint } from "../crash-point.js";
import { isTerminalOperation, settleEarlierToolCalls, staleTerminalCallResult } from "./terminal-call-freshness.js";

// URL directory conversion preserves a trailing separator while path-derived
// build artifacts do not. Normalize once so a source build cannot be
// misclassified as an external provider pack by a string-only comparison.
const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const MAX_NOTIFICATION_COUNT = 2_048;
const MAX_NOTIFICATION_BYTES = 4 * 1024 * 1024;
// How often the event pump retries events that it is holding back itself.
const PUMP_HELD_RETRY_MS = 5;
const RUNNER_CLIENT_VERSION = "0.3.0";
const WARM_PROVIDER_PREPARATION_GRACE_MS = 15_000;
const RUNNER_BOOTSTRAP_TICKET_TTL_MS = 60_000;
const RUNNER_RESTORE_STABLE_MS = 60_000;
const MAX_UNSTABLE_RUNNER_RESTORES = 3;
// Bounds the one in-place restart after a runner settles an earlier attempt's suspend.
const CARRIED_SUSPEND_RESTART_GRACE_MS = 30_000;
const RUNNERD_MAX_OUTBOX_BYTES = 16 * 1024 * 1024;
const RUNNERD_P0_RESERVE_BYTES = 1024 * 1024;

function readLocalProcessStartedAt(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      return readLinuxProcessStartedAt(pid);
    }
    if (
      ["darwin", "freebsd", "openbsd", "aix", "sunos"].includes(
        process.platform,
      )
    ) {
      const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1_500,
        windowsHide: true,
      }).trim();
      const parsed = new Date(raw);
      return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    if (process.platform === "win32") {
      const script = [
        `$target = Get-Process -Id ${pid} -ErrorAction Stop`,
        "$target.StartTime.ToUniversalTime().ToString('o')",
      ].join("; ");
      for (const command of ["powershell.exe", "pwsh.exe"]) {
        try {
          const raw = execFileSync(
            command,
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
            { encoding: "utf8", timeout: 1_500, windowsHide: true },
          ).trim();
          const parsed = new Date(raw);
          if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
        } catch {
          // Try the other supported PowerShell host.
        }
      }
    }
  } catch {
    // Process exit and restricted process metadata both produce no fingerprint.
  }
  return null;
}

const CONTROL_PLANE_STATE_MAX_BYTES = 256 * 1024 * 1024;

function readControlPlaneState(directory: string): Record<string, unknown> {
  const path = resolve(directory, "control-plane-state.json");
  const metadata = lstatSync(path);
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.size > CONTROL_PLANE_STATE_MAX_BYTES
  ) {
    throw new Error("native_runner_control_plane_state_unsafe");
  }
  return record(JSON.parse(readFileSync(path, "utf8")));
}

function readRunnerState(path: string): Record<string, unknown> {
  const metadata = lstatSync(path);
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.size > 16 * 1024 * 1024
  ) {
    throw new Error("native_runner_authority_rotation_state_unsafe");
  }
  return record(JSON.parse(readFileSync(path, "utf8")));
}

function controlPlaneIdentity(
  state: Record<string, unknown>,
): DurableRecoveryIdentity {
  return structuredClone(
    record(state.identity) as unknown as DurableRecoveryIdentity,
  );
}

function recoveryIdentityMatches(
  value: DurableRecoveryIdentity | Record<string, unknown>,
  expected: DurableRecoveryIdentity,
): boolean {
  return (
    value.runnerInstanceId === expected.runnerInstanceId &&
    value.environmentLeaseId === expected.environmentLeaseId &&
    value.runId === expected.runId &&
    value.normalizedSessionId === expected.normalizedSessionId &&
    value.turnId === expected.turnId &&
    value.itemId === expected.itemId
  );
}

function assertSuspendedRunnerState(
  state: Record<string, unknown>,
  expected: DurableRecoveryIdentity,
): void {
  if (
    state.schema !== "paperclip.runner.durable.state.v1" ||
    !recoveryIdentityMatches(state, expected) ||
    state.lifecycle !== "suspended"
  ) {
    throw new Error("native_runner_authority_rotation_requires_settled_state");
  }
}

function assertStagedSourceSuspendState(
  runnerState: Record<string, unknown>,
  controlPlaneState: Record<string, unknown>,
  expected: DurableRecoveryIdentity,
): void {
  if (runnerState.lifecycle === "suspended") {
    assertSuspendedRunnerState(runnerState, expected);
    return;
  }
  if (
    runnerState.lifecycle !== "ready" ||
    runnerState.pendingProviderCleanup == null ||
    !inspectReconcilableSuspendReceiptState({
      runnerState,
      controlPlaneState,
      expectedIdentity: expected,
      allowPendingProviderCleanup: true,
      allowReadyCleanupWindow: true,
      allowTrailingRecoveryProbes: true,
    }).ok
  ) {
    throw new Error("native_runner_authority_rotation_requires_settled_state");
  }
}

function assertRealDirectory(path: string): void {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error("native_runner_authority_archive_unsafe");
  }
}

/**
 * Read the archived controller state of a rotation that already started.
 *
 * The archive directory is the durable rotation marker for exactly
 * `priorIdentity`. Retry preparation can restore that run's controller
 * checkpoint into the root after the archive was written. A restored copy
 * with the same schema and the exact archived identity belongs to authority
 * that this rotation already retired, so it is removed and the rotation
 * resumes from the archived snapshot. The restore can serialize the state
 * differently, so this compares identity, not bytes. Any other active state
 * fails closed.
 */
function resumeArchivedControlPlane(
  activeControlPlane: string,
  archivedControlPlane: string,
  priorIdentity: DurableRecoveryIdentity,
): Record<string, unknown> {
  assertRealDirectory(archivedControlPlane);
  const archivedState = readControlPlaneState(archivedControlPlane);
  if (!recoveryIdentityMatches(controlPlaneIdentity(archivedState), priorIdentity)) {
    throw new Error("native_runner_authority_archive_conflict");
  }
  if (existsSync(activeControlPlane)) {
    assertRealDirectory(activeControlPlane);
    if (!existsSync(resolve(activeControlPlane, "control-plane-state.json"))) {
      throw new Error("native_runner_authority_archive_conflict");
    }
    const activeState = readControlPlaneState(activeControlPlane);
    if (
      activeState.schema !== archivedState.schema ||
      !recoveryIdentityMatches(controlPlaneIdentity(activeState), priorIdentity)
    ) {
      throw new Error("native_runner_authority_archive_conflict");
    }
    rmSync(activeControlPlane, { recursive: true });
  }
  return archivedState;
}

/**
 * Recognize a rotation that an earlier attempt already committed.
 *
 * The epoch archive for the active control plane's exact identity means a
 * rotation away from that authority already started. A retry can restore the
 * prior run's controller checkpoint into the root after that, which makes the
 * root look as if the rotation never happened while its Runner state is
 * already archived. Returns the archived snapshot (and removes the restored
 * copy) so every caller continues from the same archive-only state, or null
 * when no rotation was committed. A copy that still holds an unfinished warm
 * transition, staged attachment, or pending attachment is not a plain restore
 * and fails closed.
 */
function takeCommittedRotation(
  root: string,
  activeState: Record<string, unknown>,
): Record<string, unknown> | null {
  const identity = controlPlaneIdentity(activeState);
  const archivedControlPlane = resolve(
    authorityArchiveDirectory(root, identity),
    "control-plane",
  );
  if (!existsSync(archivedControlPlane)) return null;
  const pendingAttachment =
    Array.isArray(activeState.commands) &&
    activeState.commands.some((entry) => {
      const command = record(entry);
      return command.type === "run.attach" && command.status === "pending";
    });
  if (
    activeState.warmTransition !== undefined ||
    activeState.stagedRunAttachment !== undefined ||
    pendingAttachment
  ) {
    throw new Error("native_runner_authority_archive_conflict");
  }
  return resumeArchivedControlPlane(
    resolve(root, "control-plane"),
    archivedControlPlane,
    identity,
  );
}

/** True only for two regular files with the same bytes. */
function sameRegularFile(left: string, right: string): boolean {
  const leftMetadata = lstatSync(left);
  const rightMetadata = lstatSync(right);
  return (
    leftMetadata.isFile() &&
    rightMetadata.isFile() &&
    leftMetadata.size === rightMetadata.size &&
    readFileSync(left).equals(readFileSync(right))
  );
}

function quarantineLocalRuntimeState(root: string, reason: unknown): never {
  assertRealDirectory(root);
  const quarantine = resolve(
    dirname(root),
    `${basename(root)}.quarantine-${randomUUID()}`,
  );
  renameSync(root, quarantine);
  mkdirSync(root, { mode: 0o700 });
  const detail = reason instanceof Error ? reason.message : String(reason);
  throw new Error(
    `native_runner_state_quarantined: ${detail}; the prior state was preserved for operator recovery`,
  );
}

function authorityArchiveDirectory(
  root: string,
  identity: DurableRecoveryIdentity,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 24);
  return resolve(root, "authority-epochs", `epoch-${digest}`);
}

function latestArchivedControlPlaneState(
  root: string,
  desired: DurableRecoveryIdentity,
): Record<string, unknown> | null {
  const archivesRoot = resolve(root, "authority-epochs");
  if (!existsSync(archivesRoot)) return null;
  assertRealDirectory(archivesRoot);
  const candidates = readdirSync(archivesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => resolve(archivesRoot, entry.name, "control-plane"))
    .filter((directory) =>
      existsSync(resolve(directory, "control-plane-state.json")),
    )
    .map((directory) => ({
      directory,
      modifiedAt: statSync(resolve(directory, "control-plane-state.json"))
        .mtimeMs,
    }))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const candidate of candidates) {
    assertRealDirectory(candidate.directory);
    const state = readControlPlaneState(candidate.directory);
    const identity = controlPlaneIdentity(state);
    if (
      identity.runnerInstanceId === desired.runnerInstanceId &&
      identity.environmentLeaseId === desired.environmentLeaseId &&
      identity.normalizedSessionId === desired.normalizedSessionId
    ) {
      return state;
    }
  }
  return null;
}

/**
 * Where an authority rotation reads and archives the prior run's Runner
 * state. Local and external Runners differ only here, so every provider and
 * placement shares one rotation path.
 */
interface RunnerStateArchive {
  archivedByLaunch?: true;
  /** Read the live Runner state before its control plane is archived. */
  read: () => Promise<Record<string, unknown>>;
  /**
   * Move the live Runner state into the epoch archive and return the archived
   * snapshot. A retry must succeed when the state is already archived, and
   * when a byte-identical live copy sits beside the archive.
   */
  archive: (input: {
    archiveKey: string;
    priorIdentity: DurableRecoveryIdentity;
  }) => Promise<Record<string, unknown>>;
}

/** Runner state that this controller owns under `<root>/runner`. */
function localRunnerStateArchive(root: string): RunnerStateArchive {
  const runnerDirectory = resolve(root, "runner");
  const live = resolve(runnerDirectory, "runner-state.json");
  const readLive = () => {
    if (!existsSync(live)) {
      throw new Error("native_runner_authority_rotation_state_unavailable");
    }
    assertRealDirectory(runnerDirectory);
    return readRunnerState(live);
  };
  return {
    read: async () => readLive(),
    archive: async ({ archiveKey, priorIdentity }) => {
      const archived = resolve(
        root,
        "authority-epochs",
        `epoch-${archiveKey}`,
        "runner-state.json",
      );
      if (existsSync(live)) {
        assertSuspendedRunnerState(readLive(), priorIdentity);
        if (!existsSync(archived)) {
          renameSync(live, archived);
        } else if (sameRegularFile(live, archived)) {
          rmSync(live);
        } else {
          throw new Error("native_runner_authority_archive_conflict");
        }
      }
      if (!existsSync(archived)) {
        throw new Error("native_runner_authority_archive_incomplete");
      }
      return readRunnerState(archived);
    },
  };
}

/**
 * Retire the prior run's PRP authority so a new run can attach to the same
 * durable session. The epoch archive directory is the durable transaction
 * marker: once it holds the control plane, every retry resumes the same
 * idempotent archive instead of reading live state again.
 */
async function rotateAuthorityEpoch(
  root: string,
  controlPlaneState: Record<string, unknown>,
  desired: DurableRecoveryIdentity,
  runnerState: RunnerStateArchive,
): Promise<Record<string, unknown>> {
  const priorIdentity = controlPlaneIdentity(controlPlaneState);
  if (
    priorIdentity.runnerInstanceId !== desired.runnerInstanceId ||
    priorIdentity.environmentLeaseId !== desired.environmentLeaseId ||
    priorIdentity.normalizedSessionId !== desired.normalizedSessionId ||
    priorIdentity.runId === desired.runId
  ) {
    throw new Error(
      "PRP recovery identity does not match the durable session binding",
    );
  }
  const archive = authorityArchiveDirectory(root, priorIdentity);
  const archivedControlPlane = resolve(archive, "control-plane");
  const activeControlPlane = resolve(root, "control-plane");
  const archivesRoot = resolve(root, "authority-epochs");
  if (existsSync(archivesRoot)) {
    assertRealDirectory(archivesRoot);
  } else {
    mkdirSync(archivesRoot, { mode: 0o700 });
  }
  if (existsSync(archive)) {
    assertRealDirectory(archive);
  } else {
    mkdirSync(archive, { mode: 0o700 });
  }
  assertRealDirectory(archive);
  let resumedState: Record<string, unknown> | null = null;
  if (existsSync(archivedControlPlane)) {
    // A prior attempt may have stopped before or after the Runner state
    // moved. Resume from the archived snapshot, and drop a restored copy of
    // the same retired authority (see resumeArchivedControlPlane).
    resumedState = resumeArchivedControlPlane(
      activeControlPlane,
      archivedControlPlane,
      priorIdentity,
    );
  } else {
    if (!runnerState.archivedByLaunch) assertSuspendedRunnerState(await runnerState.read(), priorIdentity);
    if (!existsSync(activeControlPlane)) {
      throw new Error("native_runner_authority_archive_incomplete");
    }
    assertRealDirectory(activeControlPlane);
    renameSync(activeControlPlane, archivedControlPlane);
  }
  if (runnerState.archivedByLaunch) return resumedState ?? controlPlaneState;
  const archivedRunnerState = await runnerState.archive({
    archiveKey: basename(archive).replace(/^epoch-/, ""),
    priorIdentity,
  });
  assertSuspendedRunnerState(archivedRunnerState, priorIdentity);
  return resumedState ?? controlPlaneState;
}

export function revertUnattachedRelaunchRotation(root: string, source: DurableRecoveryIdentity): boolean {
  const epoch = authorityArchiveDirectory(root, source);
  const archived = resolve(epoch, "control-plane");
  const active = resolve(root, "control-plane");
  if (!existsSync(resolve(archived, "control-plane-state.json")) || !existsSync(resolve(active, "control-plane-state.json"))) return false;
  assertRealDirectory(epoch);
  assertRealDirectory(archived);
  assertRealDirectory(active);
  if (existsSync(resolve(epoch, "runner-state.json"))) return false;
  if (!recoveryIdentityMatches(controlPlaneIdentity(readControlPlaneState(archived)), source)) return false;
  const target = readControlPlaneState(active);
  const identity = controlPlaneIdentity(target);
  const externallyPersisted = target.schema === "paperclip.runner.external-control-plane-state.v1";
  if (identity.runnerInstanceId !== source.runnerInstanceId || identity.normalizedSessionId !== source.normalizedSessionId
    || identity.runId === source.runId) return false;
  if (!externallyPersisted && (target.connectionCount !== 0 || target.ackedSourceSeq !== 0
    || !Array.isArray(target.committedEvents) || target.committedEvents.length !== 0
    || Object.keys(record(target.leases)).length !== 0
    || Object.values(record(target.tickets)).some(ticket => record(ticket).usedAt !== null))) return false;
  rmSync(active, { recursive: true });
  renameSync(archived, active);
  if (readdirSync(epoch).length === 0) rmdirSync(epoch);
  return true;
}

type PreActivationResumeSnapshot = {
  readonly controlPlaneStatePath: string;
  readonly launchPrepPath: string;
  readonly archivesRoot: string;
  readonly controlPlaneContents: string | null;
  readonly launchPrepContents: string | null;
  readonly sourceIdentity: DurableRecoveryIdentity | null;
  readonly archivesRootExisted: boolean;
  readonly priorEpochExisted: boolean;
};

function capturePreActivationResumeSnapshot(root: string): PreActivationResumeSnapshot {
  const controlPlaneStatePath = resolve(root, "control-plane", "control-plane-state.json");
  const launchPrepPath = resolve(root, "launch-preparation.json");
  const archivesRoot = resolve(root, "authority-epochs");
  const controlPlaneContents = existsSync(controlPlaneStatePath) ? readFileSync(controlPlaneStatePath, "utf8") : null;
  const launchPrepContents = existsSync(launchPrepPath) ? readFileSync(launchPrepPath, "utf8") : null;
  const archivesRootExisted = existsSync(archivesRoot);
  let sourceIdentity: DurableRecoveryIdentity | null = null;
  if (controlPlaneContents !== null) {
    try {
      sourceIdentity = controlPlaneIdentity(JSON.parse(controlPlaneContents) as Record<string, unknown>);
    } catch {
      sourceIdentity = null;
    }
  }
  const priorEpochExisted = sourceIdentity !== null && existsSync(authorityArchiveDirectory(root, sourceIdentity));
  return {
    controlPlaneStatePath,
    launchPrepPath,
    archivesRoot,
    controlPlaneContents,
    launchPrepContents,
    sourceIdentity,
    archivesRootExisted,
    priorEpochExisted,
  };
}

function restoreOptionalPrivateFile(targetPath: string, contents: string | null): void {
  if (contents === null) {
    rmSync(targetPath, { force: true });
    return;
  }
  atomicPrivateWrite(targetPath, contents);
}

function restorePreActivationResumeDirectory(
  root: string,
  snapshot: PreActivationResumeSnapshot,
  mode: "adopted" | "relaunch",
): void {
  if (mode === "relaunch" && snapshot.sourceIdentity !== null) {
    try {
      revertUnattachedRelaunchRotation(root, snapshot.sourceIdentity);
    } catch {
      // Restored directly below when active control-plane state was only partially initialized.
    }
  }
  if (snapshot.controlPlaneContents !== null) {
    mkdirSync(dirname(snapshot.controlPlaneStatePath), { recursive: true, mode: 0o700 });
    atomicPrivateWrite(snapshot.controlPlaneStatePath, snapshot.controlPlaneContents);
  }
  restoreOptionalPrivateFile(snapshot.launchPrepPath, snapshot.launchPrepContents);
  if (mode === "relaunch" && snapshot.sourceIdentity !== null) {
    if (!snapshot.priorEpochExisted) {
      const epochDir = authorityArchiveDirectory(root, snapshot.sourceIdentity);
      if (existsSync(epochDir) && !existsSync(resolve(epochDir, "runner-state.json"))) {
        rmSync(epochDir, { recursive: true, force: true });
      }
    }
    if (!snapshot.archivesRootExisted && existsSync(snapshot.archivesRoot)) {
      try {
        if (readdirSync(snapshot.archivesRoot).length === 0) rmdirSync(snapshot.archivesRoot);
      } catch {
        // Best-effort cleanup of empty created archive container.
      }
    }
  }
}

function isUnavailableRunnerReuseError(error: unknown): boolean {
  return error instanceof Error && error.message === "native_runner_reuse_unavailable";
}

function projectCopilotRunGrant(
  grant: NativeRunRuntimeGrant,
  runnerFilesystemRoot?: string,
): NativeRunRuntimeGrant {
  const projected = structuredClone(grant);
  const context = projected.runtimeContext;
  if (!runnerFilesystemRoot || !context) return projected;
  const sourceInstructionRoot = context.instructions.bundle.rootPath;
  context.instructions.bundle.rootPath = posix.join(runnerFilesystemRoot, "context", "instructions");
  context.skills.forEach((skill, index) => {
    skill.bundle.rootPath = posix.join(runnerFilesystemRoot, "context", "skills", `${index}-${skill.bundle.digest.slice(0, 12)}`);
  });
  projected.instructions = projected.instructions.replaceAll(sourceInstructionRoot, context.instructions.bundle.rootPath);
  return projected;
}

function rotatedRunAttachPayload(
  state: { commands?: unknown; runAttachTemplate?: unknown },
  desired: DurableRecoveryIdentity,
  authorizedTools: Record<string, unknown> | null,
  completionContract:
    { revision: string; criterionIds: readonly string[] } | undefined,
  runtimeContext?: NativeRuntimeContextSnapshot | null,
  currentInstructions?: { text: string; context: NativeRuntimeContextSnapshot | null },
  opencodeLaunch?: { command: string; args: readonly string[] },
): Record<string, unknown> {
  const commands = Array.isArray(state.commands)
    ? state.commands.map(record)
    : [];
  const persistedTemplate =
    state.runAttachTemplate !== null &&
    typeof state.runAttachTemplate === "object" &&
    !Array.isArray(state.runAttachTemplate)
      ? (state.runAttachTemplate as Record<string, unknown>)
      : null;
  const commandSeed = [...commands]
    .reverse()
    .find(
      (command) =>
        (command.type === "run.prepare" || command.type === "run.attach") &&
        record(command.payload).provider !== undefined,
    );
  const seed = persistedTemplate ?? record(commandSeed?.payload);
  if (seed.provider === undefined)
    throw new Error("native_runner_authority_rotation_seed_unavailable");
  return retargetRunAttachPayload(
    seed,
    desired,
    authorizedTools,
    completionContract,
    runtimeContext,
    currentInstructions,
    opencodeLaunch,
  );
}

function retargetRunAttachPayload(
  seedPayload: Record<string, unknown>,
  desired: DurableRecoveryIdentity,
  authorizedTools: Record<string, unknown> | null,
  completionContract:
    { revision: string; criterionIds: readonly string[] } | undefined,
  runtimeContext?: NativeRuntimeContextSnapshot | null,
  currentInstructions?: { text: string; context: NativeRuntimeContextSnapshot | null },
  opencodeLaunch?: { command: string; args: readonly string[] },
): Record<string, unknown> {
  const payload = structuredClone(seedPayload);
  const provider = record(payload.provider);
  if (provider.kind === "acpx" || provider.provider === "acpx") {
    provider.runId = desired.runId;
    provider.normalizedSessionId = desired.normalizedSessionId;
    // A run-scoped registered instruction copy is collected after shutdown.
    // Restore the durable provider identity with the current authenticated
    // context, never the prior run's now-stale filesystem grant.
    if (runtimeContext !== undefined) {
      if (currentInstructions !== undefined) {
        provider.instructions = currentInstructions.context
          ? retargetComposedInstructions(currentInstructions.text, currentInstructions.context, runtimeContext)
          : currentInstructions.text;
      } else if (typeof provider.instructions === "string" && provider.runtimeContext) {
        provider.instructions = retargetComposedInstructions(
          provider.instructions,
          provider.runtimeContext as NativeRuntimeContextSnapshot,
          runtimeContext,
        );
      }
      provider.runtimeContext = structuredClone(runtimeContext);
    }
    payload.provider = provider;
  } else if (
    (provider.kind === "cursor_cloud" ||
      provider.kind === "azure_foundry" ||
      (provider.kind === "aws_agentcore" && typeof provider.runtimeArn === "string")) &&
    currentInstructions !== undefined
  ) {
    provider.instructions = currentInstructions.context && runtimeContext !== undefined
      ? retargetComposedInstructions(currentInstructions.text, currentInstructions.context, runtimeContext)
      : currentInstructions.text;
    if ((provider.kind === "azure_foundry" || provider.kind === "aws_agentcore") && runtimeContext !== undefined) {
      provider.runtimeContext = structuredClone(runtimeContext);
    }
    payload.provider = provider;
  } else if (provider.kind === "opencode" && opencodeLaunch !== undefined) {
    provider.command = opencodeLaunch.command;
    provider.args = [...opencodeLaunch.args];
    payload.provider = provider;
  }
  if (authorizedTools !== null) payload.authorizedTools = authorizedTools;
  if (completionContract !== undefined) {
    payload.completionContract = {
      revision: completionContract.revision,
      criterionIds: [...completionContract.criterionIds],
    };
  }
  return payload;
}

/**
 * The provider turn accepted by this run's latest durable `turn.start`
 * command, which must follow the latest run attachment so a prior run's turn
 * on a reused Runner is never claimed. Either:
 * - the command completed and its authenticated result accepted a provider
 *   turn. ACPX echoes the requested id, so it must match; Codex and OpenCode
 *   assign their own, so the turn must instead be the runner's live active
 *   turn (`runnerActiveTurnId`): a turn the restored runner reports lost is
 *   left to the restart continuation; or
 * - the runner crashed after journaling the command, so it settled as
 *   `execution_indeterminate`, and its restored session reconciled that
 *   ambiguous start to the live active turn `runnerActiveTurnId`.
 * `runnerActiveTurnId` comes from the runner's authenticated `session.snapshot`.
 */
export function controllerAcceptedTurnStartId(commands: readonly unknown[], options: {
  requireRequestedIdentity?: boolean;
  runnerActiveTurnId?: string | null;
} = {}): string | null {
  const ordered = commands.map(record).filter(command => typeof command.controllerSeq === "number")
    .sort((left, right) => (left.controllerSeq as number) - (right.controllerSeq as number));
  const latestStart = ordered.findLast(command => command.type === "turn.start");
  if (!latestStart) return null;
  const latestAttachment = ordered.findLast(command => command.type === "run.attach" || command.type === "run.prepare");
  if (latestAttachment && (latestAttachment.controllerSeq as number) > (latestStart.controllerSeq as number)) return null;
  const requestedTurnId = record(latestStart.payload).turnId;
  const requireRequested = options.requireRequestedIdentity ?? true;
  const active = typeof options.runnerActiveTurnId === "string" && options.runnerActiveTurnId.length > 0
    ? options.runnerActiveTurnId : null;
  const bound = (providerTurnId: string) => requireRequested
    ? requestedTurnId === undefined || requestedTurnId === providerTurnId
    : providerTurnId === active;
  if (latestStart.status === "failed") {
    const indeterminate = record(record(latestStart.result).result).code === "execution_indeterminate";
    return indeterminate && active !== null && bound(active) ? active : null;
  }
  if (latestStart.status !== "completed") return null;
  const accepted = record(record(latestStart.result).result);
  const providerTurnId = accepted.providerTurnId;
  if (accepted.status !== "accepted" || typeof providerTurnId !== "string" || providerTurnId.length === 0) return null;
  return bound(providerTurnId) ? providerTurnId : null;
}

function recoveredRunAttachment(state: {
  commands: readonly {
    commandId: string;
    type: string;
    status: string;
  }[];
  committedEvents: readonly { eventType: string }[];
}): {
  commandId: string;
  status: string;
  providerIdentityEventIndex: number;
} | null {
  const command = [...state.commands]
    .reverse()
    .find((candidate) => candidate.type === "run.attach");
  if (!command) return null;
  const providerIdentityEventIndex =
    command.status === "completed"
      ? latestProviderIdentityEventIndex(state.committedEvents)
      : -1;
  return {
    commandId: command.commandId,
    status: command.status,
    providerIdentityEventIndex,
  };
}

// Committed events that show a provider turn or tool work started. Commands
// use the control plane's shared recovery-maintenance vocabulary instead.
const PROVIDER_WORK_EVENT_TYPES = new Set(["turn.accepted", "turn.started", "item.started", "tool.execution.started",
  "semantic_tool.input", "runtime_request.created", "mcp_app.tool_input"]);

/**
 * The payload of this run's own `run.attach` when a restart cut it off before
 * any provider work: the runner journaled it and then died, so the restored
 * runner settled it as `execution_indeterminate` and will not execute it
 * again. Attaching binds the run to its saved session and starts no turn, so a
 * new attachment with the same payload is safe while nothing after the old one
 * started provider work: every later command is recovery maintenance (see
 * isRunnerRecoveryMaintenanceCommand), and no committed event shows a turn or
 * tool work. Each runner refuses the new one unless its provider
 * session is settled. Warm transitions and staged attachments keep their own
 * exact replay paths and are never re-issued here.
 */
function cutOffRunAttachmentPayload(state: {
  commands: readonly { type: string; status: string; controllerSeq: number; payload: Record<string, unknown>; result?: unknown }[];
  committedEvents: readonly { eventType: string }[];
  warmTransition?: unknown;
  stagedRunAttachment?: unknown;
}): Record<string, unknown> | null {
  if (state.warmTransition != null || state.stagedRunAttachment != null) return null;
  const attach = state.commands.findLast(command => command.type === "run.attach");
  if (!attach || attach.payload.paperclipNextAuthority !== undefined) return null;
  const outcomeUnknown = attach.status === "indeterminate" || (attach.status === "failed"
    && record(record(attach.result).result).code === "execution_indeterminate");
  if (!outcomeUnknown) return null;
  if (state.commands.some(command => command.controllerSeq > attach.controllerSeq
    && !isRunnerRecoveryMaintenanceCommand(command.type))) return null;
  if (state.committedEvents.some(event => PROVIDER_WORK_EVENT_TYPES.has(event.eventType))) return null;
  return structuredClone(attach.payload);
}

function latestProviderIdentityEventIndex(
  events: readonly { eventType: string }[],
): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const eventType = events[index]?.eventType;
    if (
      eventType === "harness.ready" ||
      eventType === "session.started" ||
      eventType === "session.resumed"
    ) {
      return index;
    }
  }
  return -1;
}

function providerDrainStateFromSnapshot(state: Record<string, unknown>): {
  pendingEventCount: number;
  activeProviderTurnId: string | null;
  providerSettled: boolean;
} {
  if (
    !Array.isArray(state.pendingEvents) ||
    (state.queuedEvents !== undefined && !Array.isArray(state.queuedEvents)) ||
    [state.activeProviderTurnId, state.activeTurnId].some(
      (value) =>
        value !== undefined &&
        value !== null &&
        (typeof value !== "string" || value.length === 0),
    ) ||
    (state.ambiguousTurnStartPending !== undefined &&
      typeof state.ambiguousTurnStartPending !== "boolean") ||
    (state.providerExitUnconfirmed !== undefined &&
      typeof state.providerExitUnconfirmed !== "boolean")
  )
    throw new Error("Provider drain state is malformed.");
  const pending = Array.isArray(state.pendingEvents)
    ? state.pendingEvents.length
    : 0;
  const queued = Array.isArray(state.queuedEvents)
    ? state.queuedEvents.length
    : 0;
  const activeProviderTurnId =
    [state.activeProviderTurnId, state.activeTurnId].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    ) ?? null;
  return {
    pendingEventCount: pending + queued,
    activeProviderTurnId,
    providerSettled:
      activeProviderTurnId === null && state.ambiguousTurnStartPending !== true
      && state.providerExitUnconfirmed !== true,
  };
}

type ProviderDrainState =
  ReturnType<typeof providerDrainStateFromSnapshot> | "unreadable" | null;

async function awaitProviderDrainBarrier(input: {
  readProviderState: () => ProviderDrainState;
  semanticResultsSettled: () => boolean;
  commands: () => readonly {
    commandId: string;
    status: string;
    result?: unknown;
  }[];
  queueDrain: (commandId: string) => void;
  pump: () => void;
  deadline: number;
  /** True once the Runner has ended on its own and can answer nothing more. */
  runnerGone?: () => boolean;
  pollIntervalMs?: number;
}): Promise<boolean> {
  let receiptConfirmed = false;
  while (Date.now() < input.deadline) {
    input.pump();
    if (input.runnerGone?.()) return false;
    // A callback is not part of the provider FIFO until its result is durably
    // queued and completed. Never certify a temporarily empty prefix while
    // that admitted old-authority result is still being produced.
    if (!input.semanticResultsSettled()) {
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, input.pollIntervalMs ?? 5),
      );
      continue;
    }
    const state = input.readProviderState();
    // Remote roots still require the exact runner-owned receipt. Their
    // checkpoint separately verifies provider settlement on the remote host.
    if (
      receiptConfirmed &&
      (state === null ||
        (state !== "unreadable" &&
          state.pendingEventCount === 0 &&
          state.providerSettled))
    )
      return true;
    if (state === "unreadable") {
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, input.pollIntervalMs ?? 5),
      );
      continue;
    }
    const commandId = `command_close_drain_${randomUUID().replaceAll("-", "")}`;
    input.queueDrain(commandId);
    while (Date.now() < input.deadline) {
      input.pump();
      const command = input
        .commands()
        .find((candidate) => candidate.commandId === commandId);
      if (command?.status === "completed") {
        const proof = record(
          record(command.result).result,
        ).retainedEventsDrained;
        // Older runners and malformed/truthy values cannot certify closure.
        if (typeof proof !== "boolean") return false;
        receiptConfirmed = proof;
        break;
      }
      if (command !== undefined && command.status !== "pending") return false;
      if (input.runnerGone?.()) return false;
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, input.pollIntervalMs ?? 5),
      );
    }
  }
  return false;
}

function closeDrainCompletedBeforeSuspend(input: {
  commands: readonly {
    commandId: string;
    controllerSeq: number;
    type: string;
    status: string;
    result?: unknown;
  }[];
  drainCommandId: string | null;
  suspendCommandId: string | null;
}): boolean {
  if (input.drainCommandId === null) return false;
  const drainCommand = input.commands.find(
    (candidate) =>
      candidate.commandId === input.drainCommandId &&
      candidate.type === "runner.drain",
  );
  if (
    drainCommand?.status !== "completed" ||
    record(record(drainCommand.result).result).retainedEventsDrained !== true
  ) {
    return false;
  }
  const suspendCommand =
    input.suspendCommandId !== null
      ? input.commands.find(
          (candidate) =>
            candidate.commandId === input.suspendCommandId &&
            candidate.type === "runner.suspend" &&
            candidate.status === "completed",
        )
      : [...input.commands]
          .reverse()
          .find(
            (candidate) =>
              candidate.type === "runner.suspend" &&
              candidate.status === "completed",
          );
  if (!suspendCommand || drainCommand.controllerSeq >= suspendCommand.controllerSeq) {
    return false;
  }
  return !input.commands.some(
    (candidate) =>
      candidate.controllerSeq > drainCommand.controllerSeq &&
      candidate.controllerSeq < suspendCommand.controllerSeq &&
      candidate.type !== "runner.suspend",
  );
}

const RECOVERY_BINDING_PASSTHROUGH_EVENT_TYPES: ReadonlySet<string> = new Set([
  "harness.ready", "session.started", "session.resumed",
]);
const TURN_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled",
]);

export function firstCommittedEventAfter<T extends { sourceSeq: number }>(
  events: readonly T[],
  sourceSeq: number,
): T | undefined {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (events[mid]!.sourceSeq > sourceSeq) high = mid;
    else low = mid + 1;
  }
  return events[low];
}

export function committedEventWindowComplete(state: { committedEvents: readonly { sourceSeq: number }[]; ackedSourceSeq: number } | undefined): boolean {
  if (!state || state.committedEvents.length !== state.ackedSourceSeq) return false;
  const seen = new Set(state.committedEvents.map(event => event.sourceSeq));
  if (seen.size !== state.ackedSourceSeq) return false;
  for (let seq = 1; seq <= state.ackedSourceSeq; seq += 1) if (!seen.has(seq)) return false;
  return true;
}

function providerTurnIsActiveFromCommittedEvents(
  events: readonly { eventType: string }[],
): boolean {
  let active = false;
  for (const event of events) {
    if (event.eventType === "turn.started") active = true;
    else if (
      event.eventType === "turn.completed" ||
      event.eventType === "turn.failed" ||
      event.eventType === "turn.interrupted" ||
      event.eventType === "turn.cancelled"
    ) {
      active = false;
    }
  }
  return active;
}

function runnerHoldsRunTerminal(
  events: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[],
  runId: string,
): boolean {
  let held = false;
  for (const event of events) {
    if (event.envelope.runId !== runId) continue;
    if (event.eventType === "turn.completed") {
      held = record(record(event.envelope.payload).payload).awaitingProviderTurn === true;
    } else if (["run.terminal", "turn.started", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)) {
      held = false;
    }
  }
  return held;
}

function turnStartResponseReady(input: {
  responseEpoch: number;
  observedEpoch: number;
  expectedProviderTurnId: string;
  boundTurnId: string;
}): boolean {
  return (
    input.responseEpoch === input.observedEpoch &&
    input.expectedProviderTurnId.length > 0 &&
    input.boundTurnId === input.expectedProviderTurnId
  );
}

type RunnerdRecoveredTurnTerminal = {
  status: "completed" | "failed" | "interrupted" | "cancelled";
  error: unknown;
  awaitingProviderTurn?: true;
};

function awaitingProviderTurnMarker(eventType: string, payload: Record<string, unknown>): { awaitingProviderTurn?: true } {
  return eventType === "turn.completed" && payload.awaitingProviderTurn === true ? { awaitingProviderTurn: true } : {};
}

function runnerdPriorTurnTerminals(
  events: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[],
  runId: string | undefined,
  boundTurnId: string,
): Map<string, Record<string, unknown>> {
  const priorTerminals = new Map<string, Record<string, unknown>>();
  for (const event of events) {
    if (event.envelope.runId !== runId ||
        !["turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)) continue;
    const payload = record(record(event.envelope.payload).payload);
    const turnId = payload.providerTurnId ?? payload.turnId ?? record(payload.turn).id;
    if (typeof turnId !== "string" || !turnId || turnId === boundTurnId) continue;
    priorTerminals.set(turnId, {
      id: turnId,
      status: event.eventType.slice("turn.".length),
      error: payload.error ?? record(payload.turn).error ?? null,
      ...awaitingProviderTurnMarker(event.eventType, payload),
    });
  }
  return priorTerminals;
}


const TURN_START_AFTER_END_EVENTS = 64;

export function createRunnerdTurnStartCursor(runId: string | undefined, activeTurnId: string, boundTurnId: string) {
  let scannedSourceSeq = 0;
  let boundTurnEndSeq: number | null = null;
  let current = boundTurnId === "" || boundTurnId === activeTurnId;
  return {
    behind(events: readonly Pick<DurableRecoveryCommittedEvent, "sourceSeq" | "eventType" | "envelope">[]): boolean {
      const newestSourceSeq = events.at(-1)?.sourceSeq ?? 0;
      for (let index = events.length - 1; !current && index >= 0; index -= 1) {
        const event = events[index]!;
        if (event.sourceSeq <= scannedSourceSeq) break;
        const { eventType } = event;
        const isStart = eventType === "turn.started";
        if ((!isStart && !TURN_TERMINAL_EVENT_TYPES.has(eventType)) || event.envelope.runId !== runId) continue;
        const payload = record(record(event.envelope.payload).payload);
        const turnId = String(payload.providerTurnId ?? payload.turnId ?? record(payload.turn).id ?? "");
        if (isStart && turnId === activeTurnId) current = true;
        if (!isStart && turnId === boundTurnId) boundTurnEndSeq = event.sourceSeq;
      }
      scannedSourceSeq = Math.max(scannedSourceSeq, newestSourceSeq);
      return !current && (boundTurnEndSeq === null || newestSourceSeq - boundTurnEndSeq < TURN_START_AFTER_END_EVENTS);
    },
  };
}

const RUNNERD_TURN_TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

/**
 * The terminal the runner recorded for a provider turn that is no longer
 * active after restore. A provider terminal names the turn explicitly. When the
 * runner restores a conversation whose turn already ended with the semantic
 * result Paperclip accepted, it records `session.reconciled` (naming the ended
 * turn as previous, with no active turn) followed by the run terminal, and no
 * provider turn terminal. That run terminal settles the reconciled turn.
 */
function runnerdRecoveredTurnTerminal(
  events: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[],
  turnId: string,
): RunnerdRecoveredTurnTerminal | null {
  let terminal: RunnerdRecoveredTurnTerminal | null = null;
  let reconciledEndedTurn = false;
  for (const event of events) {
    const payload = record(record(event.envelope.payload).payload);
    const providerTurnId = payload.providerTurnId ?? payload.turnId ?? record(payload.turn).id;
    if (event.eventType === "turn.started") {
      reconciledEndedTurn = false;
    } else if (event.eventType === "session.reconciled") {
      reconciledEndedTurn = payload.previousProviderTurnId === turnId && payload.activeProviderTurnId == null;
    } else if (event.eventType.startsWith("turn.") && RUNNERD_TURN_TERMINAL_STATUSES.has(event.eventType.slice("turn.".length))) {
      if (providerTurnId !== turnId) continue;
      // Reconciliation must retain the cause, including the runner's explicit
      // process-loss marker, rather than inventing error:null.
      terminal = { status: event.eventType.slice("turn.".length) as RunnerdRecoveredTurnTerminal["status"],
        error: payload.error ?? record(payload.turn).error ?? null,
        ...awaitingProviderTurnMarker(event.eventType, payload) };
      reconciledEndedTurn = false;
    } else if (event.eventType === "run.terminal" && reconciledEndedTurn) {
      const status = String(payload.turnTerminalState);
      if (RUNNERD_TURN_TERMINAL_STATUSES.has(status)) {
        terminal = { status: status as RunnerdRecoveredTurnTerminal["status"], error: null };
      }
      reconciledEndedTurn = false;
    }
  }
  return terminal;
}

type RunnerdStoppedTurnCommand = Pick<DurableRecoveryCoreCommand, "type" | "status" | "result"> & {
  controllerSeq?: number;
  payload?: unknown;
};

function confirmedStopTurnId(command: RunnerdStoppedTurnCommand): string | null {
  if (command.type !== "turn.stop" || command.status !== "completed") return null;
  const result = record(record(command.result).result);
  return result.status === "stopped" && result.providerExitConfirmed === true
    && typeof result.providerTurnId === "string" && result.providerTurnId.length > 0 ? result.providerTurnId : null;
}

function runnerdTurnHasProposedResult(
  events: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[],
  turnId: string,
  runId?: string,
): boolean {
  let observedTurn = "";
  let hasProposedResult = false;
  for (const event of events) {
    if (runId !== undefined && event.envelope.runId !== runId) continue;
    const payload = record(record(event.envelope.payload).payload);
    if (event.eventType === "turn.started") {
      observedTurn = String(payload.providerTurnId ?? payload.turnId ?? record(payload.turn).id ?? "");
      continue;
    }
    if (event.eventType !== "run.result.proposed") continue;
    const eventTurnId =
      typeof payload.providerTurnId === "string" && payload.providerTurnId.length > 0
        ? payload.providerTurnId
        : observedTurn;
    if (eventTurnId !== turnId) continue;
    if (!stripRunnerFallbackMarker(payload).isRunnerFallback) {
      hasProposedResult = true;
    }
  }
  return hasProposedResult;
}

function readTurnConsumptionFailure(
  commands: readonly RunnerdStoppedTurnCommand[],
  stopIndex: number,
  startIndex: number,
  turnId: string,
): string | null | undefined {
  const stopPayload = record(commands[stopIndex]?.payload);
  const stopReason = typeof stopPayload.reason === "string" ? stopPayload.reason : "";
  const stopCause = typeof stopPayload.failureCause === "string" && stopPayload.failureCause.trim().length > 0
    ? stopPayload.failureCause.trim()
    : null;
  if (stopReason === "Native session event consumption failed." || stopCause !== null) {
    return stopCause;
  }
  for (let idx = stopIndex - 1; idx > startIndex; idx -= 1) {
    const cmd = commands[idx];
    if (cmd?.type !== "turn.interrupt") continue;
    const interruptPayload = record(cmd.payload);
    if (typeof interruptPayload.turnId === "string" && interruptPayload.turnId !== turnId) continue;
    if (interruptPayload.reason === "Native session event consumption failed.") {
      return typeof interruptPayload.failureCause === "string" && interruptPayload.failureCause.trim().length > 0
        ? interruptPayload.failureCause.trim()
        : null;
    }
  }
  return undefined;
}

function runnerdStoppedTurnTerminal(
  commands: readonly RunnerdStoppedTurnCommand[],
  turnId: string,
  events: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[] = [],
  runId?: string,
): RunnerdRecoveredTurnTerminal | null {
  if (!turnId) return null;
  let stoppedAt = -1;
  let startedAt = -1;
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index]!;
    if (command.type === "turn.stop" && command.status === "completed") {
      if (confirmedStopTurnId(command) === turnId) stoppedAt = index;
      continue;
    }
    if (
      command.type === "turn.start" &&
      command.status === "completed" &&
      record(record(command.result).result).providerTurnId === turnId
    ) {
      startedAt = index;
      stoppedAt = -1;
    }
  }
  if (stoppedAt < 0) return null;
  if (runnerdTurnHasProposedResult(events, turnId, runId)) {
    return { status: "completed", error: null };
  }
  const consumptionCause = readTurnConsumptionFailure(commands, stoppedAt, startedAt, turnId);
  if (consumptionCause !== undefined) {
    return {
      status: "failed",
      error: {
        code: "provider_turn_lost_on_restore",
        recoverable: true,
        eventConsumptionFailure: true,
        ...(consumptionCause ? { cause: consumptionCause } : {}),
        message: consumptionCause
          ? `Native session event consumption failed before runner suspension: ${consumptionCause}`
          : "Native session event consumption failed before runner suspension.",
      },
    };
  }
  return {
    status: "failed",
    error: {
      code: "provider_turn_lost_on_restore",
      recoverable: true,
      message: "The runner stopped this turn before suspension without a recorded terminal.",
    },
  };
}

export function runnerdTurnOutcome(
  state: {
    commands: readonly RunnerdStoppedTurnCommand[];
    committedEvents: readonly Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">[];
    identity: { runId: string };
  },
  turnId: string,
): { terminal: RunnerdRecoveredTurnTerminal; recorded: boolean } | null {
  const recorded = runnerdRecoveredTurnTerminal(state.committedEvents, turnId);
  if (recorded !== null) return { terminal: recorded, recorded: true };
  const stopped = runnerdStoppedTurnTerminal(state.commands, turnId, state.committedEvents, state.identity.runId);
  return stopped === null ? null : { terminal: stopped, recorded: false };
}

export function runnerdRestoredStopTerminal(
  state: Parameters<typeof runnerdTurnOutcome>[0],
  turnId: string,
  options: { restoredThroughControllerSeq: number; nextTurnStarts: boolean },
): RunnerdRecoveredTurnTerminal | null {
  const { commands, committedEvents } = state;
  const stopAt = commands.findLastIndex(command => confirmedStopTurnId(command) === turnId
    && (command.controllerSeq ?? Infinity) <= options.restoredThroughControllerSeq);
  if (stopAt < 0 || commands.slice(stopAt + 1).some(command => command.type === "turn.start" && command.status === "completed")) return null;
  const outcome = runnerdTurnOutcome(state, turnId);
  if (outcome === null || outcome.recorded) return null;
  if (options.nextTurnStarts) return outcome.terminal;
  const startedAt = committedEvents.findLastIndex(event => event.eventType === "turn.started");
  return committedEvents.slice(startedAt + 1).some(event => event.eventType === "session.resumed") ? outcome.terminal : null;
}

/** The provider turn a durable terminal names, when it names one explicitly. */
function runnerdTerminalProviderTurnId(eventType: string, payload: unknown): string | null {
  const named = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
  if (eventType !== "provider.event") return named(record(payload).providerTurnId);
  const terminal = unwrapRunnerdProviderNotifications(payload).find(
    (notification) => notification.method === "turn/completed",
  );
  const params = record(terminal?.params);
  return named(record(params.turn).id) ?? named(params.turnId);
}

/**
 * A terminal held while turn/start is pending keeps it behind the new turn's
 * accepted response. Once the durable command result names the new provider
 * turn, a terminal that explicitly names another turn (for example, a turn the
 * restored runner reports as lost on restore) cannot be the new turn's
 * terminal. Holding it would also hold the turn/started event behind it, so
 * the turn start could never be bound.
 */
function terminalMayBelongToPendingTurnStart(input: {
  expectedProviderTurnId: string | null;
  terminalProviderTurnId: string | null;
}): boolean {
  return (
    input.expectedProviderTurnId === null ||
    input.terminalProviderTurnId === null ||
    input.terminalProviderTurnId === input.expectedProviderTurnId
  );
}

/** Part of the turn-start bound kept for the accepted-turn adoption check. */
const TURN_START_ADOPTION_CHECK_RESERVE_MS = 5_000;
const TURN_START_EVENT_DEFAULT_TIMEOUT_MS = 90_000;
const TURN_START_PROGRESS_CEILING_MS = 180_000;

/**
 * The runner's own final failure of a turn whose start is still pending: a
 * non-recoverable turn terminal held for that start, or a failed run terminal.
 * Neither can be followed by a live start, so the start reports it at once.
 * A turn failure that names another provider turn (for example, the turn an
 * earlier generation lost on restore) is history, never this start's failure
 * (durable-ownership plan, section G).
 */
export function runnerdPendingTurnStartFailure(
  events: ReadonlyArray<{ eventType: string; envelope: { payload?: unknown } }>,
  expectedProviderTurnId: string | null = null,
): string | null {
  for (const event of events) {
    const payload = record(record(event.envelope.payload).payload);
    const error = record(payload.error);
    if (
      event.eventType === "turn.failed" &&
      (payload.recoverable === false || error.recoverable === false) &&
      terminalMayBelongToPendingTurnStart({
        expectedProviderTurnId,
        terminalProviderTurnId: runnerdTerminalProviderTurnId(event.eventType, payload),
      })
    ) {
      const code = typeof error.code === "string" ? error.code
        : typeof payload.code === "string" ? payload.code : "provider_turn_failed";
      const message = typeof error.message === "string" ? error.message
        : typeof payload.message === "string" ? payload.message : null;
      return message ? `${code}: ${message}` : code;
    }
    if (event.eventType === "run.terminal" && payload.runTerminalState === "failed") {
      return "run_terminal_failed";
    }
  }
  return null;
}

function turnStartNotificationDisposition(input: {
  responsePending: boolean;
  expectedProviderTurnId: string | null;
  observedProviderTurnId: string;
}): "accept" | "defer" | "reject" {
  if (!input.responsePending) return "accept";
  if (input.expectedProviderTurnId === null) return "defer";
  return input.observedProviderTurnId === input.expectedProviderTurnId
    ? "accept"
    : "reject";
}

function turnStartCommandResultValid(input: {
  requestedTurnId: string;
  providerTurnId: string;
  requireRequestedIdentity: boolean;
}): boolean {
  return (
    input.requestedTurnId.length > 0 &&
    input.providerTurnId.length > 0 &&
    (!input.requireRequestedIdentity ||
      input.providerTurnId === input.requestedTurnId)
  );
}

type ControlPlaneRegistration = Awaited<ReturnType<NonNullable<RunnerExecutionDriver["controlPlaneRegistration"]>>>;

type CloseCheckpointRetry = {
  checkpoint: () => Promise<void> | void;
  finish: (deadline: number) => Promise<void>;
};

async function releaseRunnerProcessOwnership(input: {
  runnerSettled: boolean;
  checkpoint:
    ((settlement: "settled" | "unsettled") => Promise<void> | void) | null;
  forceKill: () => Promise<void> | void;
  release: (() => Promise<void> | void) | null;
  retireController?: () => Promise<void>;
}): Promise<void> {
  let releaseFailure: unknown;
  try {
    if (input.release !== null) await input.release();
  } catch (error) {
    releaseFailure = error;
  }
  let checkpointFailure: unknown;
  try {
    // External ingress must stop reconnecting before admitted journal writes
    // can be joined. A failed retirement cannot authorize a new checkpoint.
    await input.retireController?.();
    if (input.checkpoint !== null) {
      // Release only the authenticated control route first. In provider-ingress
      // mode this stops its reconnect loop; it does not release the sandbox
      // lease or the runner process owner. The bounded process wait above may
      // observe the remote exec before this route has fully quiesced, while the
      // exact durable state becomes readable only after it has. Keep the
      // independently verified checkpoint ahead of process containment.
      await input.checkpoint(input.runnerSettled ? "settled" : "unsettled");
    }
  } catch (error) {
    checkpointFailure = error;
  } finally {
    await input.forceKill();
  }
  if (checkpointFailure !== undefined) throw checkpointFailure;
  if (releaseFailure !== undefined) throw releaseFailure;
}

const MAX_RUNNER_SUSPEND_ATTEMPTS = 3;
const RUNNER_SUSPEND_RETRY_DELAY_MS = 250;

const RUNNER_GONE_SETTLE_MS = 500;

async function awaitRunnerSuspensionBarrier(input: {
  commands: () => readonly {
    commandId: string;
    type: string;
    status: string;
  }[];
  queueSuspend: (commandId: string) => void;
  readRunnerState: () => Promise<Record<string, unknown>>;
  runnerHasExited: () => Promise<boolean>;
  pump: () => void;
  /** Called once the Runner's exit is certain: its suspend command completed. */
  onExitCommitted?: () => void;
  deadline: number;
  proofWindowMs?: number;
  proofSettleMs?: number;
  onProofRefutation?: (refutation: RunnerSuspensionProofRefutation | null) => void;
  /** True once the Runner has ended on its own and can answer nothing more. */
  runnerGone?: () => boolean;
  pollIntervalMs?: number;
}): Promise<boolean> {
  let proofDeadline: number | null = null;
  let notSuspendedSince: number | null = null;
  let refutation: RunnerSuspensionProofRefutation | null = null;
  let readGeneration = 0;
  const deadline = () => {
    if (proofDeadline === null) return input.deadline;
    if (refutation === "identity") return input.deadline;
    if (refutation === "lifecycle") {
      notSuspendedSince ??= Date.now();
      return Math.max(input.deadline, Math.min(proofDeadline, notSuspendedSince + (input.proofSettleMs ?? 0)));
    }
    return Math.max(input.deadline, proofDeadline);
  };
  if (Date.now() >= deadline()) return false;
  const commitExit = () => {
    if (proofDeadline !== null) return;
    proofDeadline = Date.now() + (input.proofWindowMs ?? 0);
    input.onExitCommitted?.();
  };
  const readRunnerState = async (): Promise<Record<string, unknown> | undefined> => {
    const remainingMs = deadline() - Date.now();
    if (remainingMs <= 0) return undefined;
    const generation = ++readGeneration;
    const startedAfterCompletion = proofDeadline !== null;
    let expired = false;
    const observe = (observed: RunnerSuspensionProofRefutation | null) => {
      if (expired || !startedAfterCompletion || generation !== readGeneration) return;
      refutation = observed;
      input.onProofRefutation?.(observed);
    };
    const read = input.readRunnerState().then(
      (state) => { observe(null); return state; },
      (error: unknown) => {
        if (error instanceof RunnerSuspensionProofRefutedError) observe(error.refutation);
        throw error;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read,
        new Promise<undefined>(resolveDeadline => {
          timer = setTimeout(() => { expired = true; resolveDeadline(undefined); }, remainingMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      read.catch(() => undefined);
    }
  };
  let existing = [...input.commands()]
    .reverse()
    .find(
      (command) =>
        command.type === "runner.suspend" &&
        (command.status === "pending" || command.status === "completed"),
    );
  if (existing?.status === "completed") {
    // A retained authority may have resumed since this command completed.
    // Reuse its receipt only when the current exact durable state is already
    // suspended; otherwise issue a new command rather than waiting on history.
    try {
      const state = await readRunnerState();
      if (state === undefined) return false;
      if (state.lifecycle === "suspended") {
        commitExit();
        return Date.now() < deadline();
      }
    } catch {
      // The normal bounded barrier below handles unavailable state.
    }
    existing = undefined;
  }
  if (Date.now() >= deadline()) return false;
  let commandId =
    existing?.commandId ??
    `command_close_suspend_${randomUUID().replaceAll("-", "")}`;
  if (!existing) input.queueSuspend(commandId);
  let suspendAttempts = 1;
  let lastPendingStateReadAt: number | null = null;

  for (;;) {
    input.pump();
    const command = input
      .commands()
      .find((candidate) => candidate.commandId === commandId);
    if (command?.status === "completed") commitExit();
    if (Date.now() >= deadline()) break;
    // Only a completed suspend can be proven from the saved state.
    if (command?.status !== "completed" && input.runnerGone?.()) return false;
    if (
      command !== undefined &&
      command.status !== "pending" &&
      command.status !== "completed"
    ) {
      // A provider can reject suspension while its just-finished turn is
      // still settling (an ACPX sidecar reports "not at a safe suspension
      // point"). The rejection changed nothing, so ask again with a fresh
      // command, a bounded number of times, within the same close deadline.
      // An exited runner cannot answer, and an exhausted budget fails closed.
      if (
        suspendAttempts >= MAX_RUNNER_SUSPEND_ATTEMPTS ||
        (await input.runnerHasExited())
      ) {
        return false;
      }
      await new Promise<void>((resolveWait) =>
        setTimeout(resolveWait, input.pollIntervalMs ?? RUNNER_SUSPEND_RETRY_DELAY_MS),
      );
      if (Date.now() >= deadline()) return false;
      suspendAttempts += 1;
      commandId = `command_close_suspend_${randomUUID().replaceAll("-", "")}`;
      input.queueSuspend(commandId);
      continue;
    }
    // The Runner exits right after it reports a completed suspend, so its exit
    // is certain before this barrier reads the durable state.
    if (command?.status === "completed") commitExit();
    if (
      command?.status !== "completed" &&
      lastPendingStateReadAt !== null &&
      Date.now() - lastPendingStateReadAt < RUNNER_SUSPENSION_PENDING_READ_INTERVAL_MS
    ) {
      await new Promise<void>((resolveWait) =>
        setTimeout(resolveWait, input.pollIntervalMs ?? 10),
      );
      continue;
    }
    let lifecycle: unknown;
    try {
      const state = await readRunnerState();
      if (command?.status !== "completed") {
        lastPendingStateReadAt = Date.now();
      }
      if (state === undefined) {
        input.pump();
        if (input.commands().find((candidate) => candidate.commandId === commandId)?.status === "completed") commitExit();
        if (Date.now() >= deadline()) return false;
        continue;
      }
      lifecycle = state.lifecycle;
    } catch {
      if (command?.status !== "completed") {
        lastPendingStateReadAt = Date.now();
      }
      // A remote filesystem can lag the command-result delivery by a small
      // amount. Keep the single close deadline as the fail-closed bound.
    }
    input.pump();
    const latestCommand = input
      .commands()
      .find((candidate) => candidate.commandId === commandId);
    if (latestCommand?.status === "completed") commitExit();
    if (Date.now() >= deadline()) return false;
    if (
      latestCommand?.status === "completed" &&
      lifecycle === "suspended" &&
      Date.now() < deadline()
    ) {
      return true;
    }
    // Process completion alone is not a suspension proof. The durable state
    // write precedes the terminal command result and process exit, so allow
    // either observation to arrive first while staying within the same bound.
    await input.runnerHasExited();
    await new Promise<void>((resolveWait) =>
      setTimeout(resolveWait, input.pollIntervalMs ?? 10),
    );
  }
  return false;
}

export type RunnerSuspensionProofRefutation = "identity" | "lifecycle";

export class RunnerSuspensionProofRefutedError extends Error {
  constructor(readonly refutation: RunnerSuspensionProofRefutation) {
    super("native_runner_authority_rotation_requires_settled_state");
  }
}

function runnerSuspensionProofRefutation(state: Record<string, unknown>, expected: DurableRecoveryIdentity): RunnerSuspensionProofRefutation | null {
  if (state.schema !== "paperclip.runner.durable.state.v1" || !recoveryIdentityMatches(state, expected)) return "identity";
  return state.lifecycle === "suspended" ? null : "lifecycle";
}

type RemoteRunnerCloseOptions = Pick<
  CapabilityRunnerdCodexTransportOptions,
  "externallySandboxed" | "runnerFilesystemRoot"
>;

function hasRemoteRunnerCloseOptions(options: RemoteRunnerCloseOptions): boolean {
  return options.runnerFilesystemRoot !== undefined || options.externallySandboxed === true;
}

function runnerCloseGraceMs(
  options: Pick<CapabilityRunnerdCodexTransportOptions, "provider" | "acpxAgent" | "closeGraceMs"> &
    RemoteRunnerCloseOptions,
): number {
  // Native Pi retirement allows thirty seconds for snapshot cleanup and five
  // for its lifetime fence. Remote and adopted runners cross plugin/sandbox
  // RPCs for drain, suspend, and state proof, matching the 30 s recovery grace.
  // Explicit caller deadlines remain authoritative; all settlement proofs stay
  // mandatory even when the provider already completed its task.
  if (options.closeGraceMs !== undefined) return options.closeGraceMs;
  if (options.provider === "acpx" && options.acpxAgent === "pi") return 45_000;
  return hasRemoteRunnerCloseOptions(options) ? 30_000 : 10_000;
}

const RUNNER_SUSPENSION_PROOF_READ_MS = 30_000;
const RUNNER_SUSPENSION_PROOF_SETTLE_MS = 3_000;
const RUNNER_SUSPENSION_PENDING_READ_INTERVAL_MS = 5_000;
const RUNNER_CLOSE_EXIT_PROBE_SLICE_MS = 5_000;
const RUNNER_CONNECTED_EXIT_PROBE_SLICE_MS = 1_000;

type CloseTimingStep = "exitProbe" | "barrierExitProbe" | "retainProbe" | "adoptedExitProbe" | "lateProofRead";
type CloseTimings = Record<string, number>;

async function closeStepWithin<T>(
  timings: CloseTimings,
  step: CloseTimingStep,
  operation: () => Promise<T>,
  deadline: number,
): Promise<{ answered: true; value: T } | { answered: false }> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = operation().then(value => ({ answered: true as const, value }));
  answer.catch(() => undefined);
  try {
    const outcome = await Promise.race([
      answer,
      new Promise<{ answered: false }>(resolveDeadline => {
        timer = setTimeout(() => resolveDeadline({ answered: false }), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (!outcome.answered) timings[`${step}Unanswered`] = (timings[`${step}Unanswered`] ?? 0) + 1;
    return outcome;
  } finally {
    clearTimeout(timer);
    timings[`${step}Ms`] = (timings[`${step}Ms`] ?? 0) + Date.now() - startedAt;
  }
}

function runnerProcessReconnectGraceMs(options: CapabilityRunnerdCodexTransportOptions): number | undefined {
  if (options.runnerProcessReconnectGraceMs === null) return undefined;
  return options.runnerProcessReconnectGraceMs ?? options.runnerReconnectGraceMs;
}

function runnerCloseDeadlines(
  startedAtMs: number,
  graceMs: number,
): {
  preparationDeadline: number;
  closeDeadline: number;
} {
  // Stopping a still-finishing provider and draining its suffix are best-effort
  // preparation. Neither may consume the entire budget and enqueue suspend
  // immediately before force-killing the runner. The suspension proof itself
  // must retain a finite opportunity to cross the durable command boundary.
  const suspensionReserveMs = Math.min(2_500, Math.ceil(graceMs / 2));
  return {
    preparationDeadline: startedAtMs + graceMs - suspensionReserveMs,
    closeDeadline: startedAtMs + graceMs,
  };
}

function formatAdoptedRunnerExitDetail(
  exitError?: Error | null,
  redact: (text: string) => string = redactProviderDiagnostic,
): string {
  if (!exitError || typeof exitError !== "object") return "";
  const record = exitError as Error & { code?: unknown; remoteRunnerRecovery?: unknown };
  const recovery =
    record.remoteRunnerRecovery && typeof record.remoteRunnerRecovery === "object"
      ? (record.remoteRunnerRecovery as Record<string, unknown>)
      : null;
  const parts: string[] = [];
  if (typeof exitError.message === "string") {
    const cleaned = redact(exitError.message).replace(/\s+/g, " ").trim();
    if (cleaned && cleaned !== "runner_remote_process_identity_unavailable") {
      parts.push(cleaned);
    }
  }
  if (recovery) {
    if (typeof recovery.runnerRecoverableFailure === "string" && recovery.runnerRecoverableFailure.trim()) {
      parts.push(`recoverableFailure=${redact(recovery.runnerRecoverableFailure).trim()}`);
    }
    if (typeof recovery.runnerLifecycle === "string" && recovery.runnerLifecycle.trim()) {
      parts.push(`lifecycle=${redact(recovery.runnerLifecycle).trim()}`);
    }
    if (Array.isArray(recovery.runnerDiagnostics)) {
      const diagnostics = recovery.runnerDiagnostics
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .slice(-3)
        .map((entry) => redact(entry).replace(/\s+/g, " ").trim());
      if (diagnostics.length > 0) parts.push(`diagnostics=${diagnostics.join(" | ")}`);
    }
    if (typeof recovery.runnerExitEvidence === "string" && recovery.runnerExitEvidence.trim()) {
      const evidence = redact(recovery.runnerExitEvidence).replace(/\s+/g, " ").trim();
      if (evidence) parts.push(evidence);
    }
  }
  const raw = parts.join("; ").trim();
  if (!raw) return "";
  return redact(raw).slice(-700);
}

function createAdoptedRunnerExitedError(
  message: string,
  exitError?: Error | null,
  redact?: (text: string) => string,
): Error {
  const record = exitError && typeof exitError === "object"
    ? (exitError as Error & { code?: unknown; remoteRunnerRecovery?: unknown })
    : null;
  const remoteRunnerRecovery =
    record?.code === "runner_remote_process_identity_unavailable" &&
    record.remoteRunnerRecovery &&
    typeof record.remoteRunnerRecovery === "object"
      ? record.remoteRunnerRecovery
      : {
          stage: "process_verification",
          reason: "process_not_running",
        };
  const detail = formatAdoptedRunnerExitDetail(exitError, redact);
  return Object.assign(
    new Error(detail ? `${message}: ${detail}` : message, exitError ? { cause: exitError } : undefined),
    {
      code: "runner_remote_process_identity_unavailable",
      remoteRunnerRecovery,
    },
  );
}

async function awaitAdoptedRunnerAuthentication(input: {
  activeConnectionCount: () => number;
  isAlive: () => Promise<boolean> | boolean;
  readExitError?: () => Promise<Error | null> | Error | null;
  redact?: (text: string) => string;
  isExitObserved?: () => boolean;
  waitForStateChange?: (maxDelayMs: number) => Promise<void>;
  probeIntervalMs?: number;
  throwIfFailed: () => void;
  failure: Promise<never>;
  ready?: () => Promise<void>;
  timeoutMs: number;
}): Promise<void> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new Error("runnerReconnectGraceMs must be a positive safe integer");
  }
  const deadline = Date.now() + input.timeoutMs;
  const probeIntervalMs = input.probeIntervalMs ?? 0;
  const timeoutError = () =>
    new Error(
      "native_adopted_runner_authentication_timeout: the existing runner did not authenticate within " +
        `${input.timeoutMs}ms; preserve its process and durable session for operator recovery`,
    );
  let cancelled = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw timeoutError();
  };
  const observe = async () => {
    await input.ready?.();
    let nextProbeAt = probeIntervalMs > 0 ? Date.now() + probeIntervalMs : 0;
    while (!cancelled) {
      input.throwIfFailed();
      checkDeadline();
      if (input.activeConnectionCount() === 1) return;
      if (input.isExitObserved?.()) {
        const exitError = await Promise.resolve(input.readExitError?.()).catch(() => null);
        throw createAdoptedRunnerExitedError(
          "native_adopted_runner_exited: runner exited before PRP authentication",
          exitError,
          input.redact,
        );
      }
      const now = Date.now();
      if (now >= nextProbeAt) {
        if (probeIntervalMs > 0) nextProbeAt = now + probeIntervalMs;
        let alive: boolean | undefined;
        try {
          alive = await input.isAlive();
        } catch {
          alive = undefined;
        }
        if (cancelled) return;
        input.throwIfFailed();
        checkDeadline();
        if (alive === false) {
          const exitError = await Promise.resolve(input.readExitError?.()).catch(() => null);
          throw createAdoptedRunnerExitedError(
            "native_adopted_runner_exited: runner exited before PRP authentication",
            exitError,
            input.redact,
          );
        }
        if (input.activeConnectionCount() === 1) return;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw timeoutError();
      const waitMs = Math.min(25, remainingMs);
      if (input.waitForStateChange) {
        await input.waitForStateChange(waitMs);
      } else {
        await new Promise<void>((resolveWait) => {
          pollTimer = setTimeout(resolveWait, waitMs);
        });
      }
    }
  };
  try {
    await Promise.race([
      observe(),
      input.failure,
      new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(
          () => reject(timeoutError()),
          input.timeoutMs,
        );
      }),
    ]);
  } finally {
    cancelled = true;
    clearTimeout(pollTimer);
    clearTimeout(deadlineTimer);
  }
}

/** Preserve the sidecar identity independently of Rust's opaque item ID. */
export function bridgedAcpxPermissionParams(
  event: Pick<DurableRecoveryCommittedEvent, "eventType" | "envelope">,
  threadId: string,
  turnId: string,
): Record<string, unknown> | null {
  const request = record(record(record(event.envelope.payload).payload).request);
  if (event.eventType !== "runtime_request.created") return null;
  return acpxPermissionRequestParams(request, threadId, turnId);
}

function acpxPermissionRequestParams(request: Record<string, unknown>, threadId: string, turnId: string): Record<string, unknown> | null {
  if (request.type !== "permission" || request.requestKind !== "permission_approval"
    || !["session/request_permission", "mcpServer/elicitation/request"].includes(String(record(request.origin).method))) return null;
  if (record(request.origin).method === "mcpServer/elicitation/request") {
    const details = record(request.details);
    return { threadId, turnId, message: request.prompt, choices: request.choices,
      serverName: details.serverName, mode: details.mode, _meta: details._meta, requestedSchema: details.requestedSchema, origin: request.origin };
  }
  const toolCallId = record(request.details).toolCallId;
  // Match the permission adapter's 240-character bound. Never truncate, trim,
  // hash, or substitute itemId: any of those would change the correlation key.
  const validToolCallId = typeof toolCallId === "string"
    && toolCallId.trim().length > 0 && toolCallId.length <= 240
    && !/[\u0000-\u001f\u007f-\u009f]/.test(toolCallId);
  return {
    threadId,
    turnId,
    itemId: request.itemId,
    reason: request.prompt,
    choices: request.choices,
    origin: record(request.origin),
    ...(validToolCallId ? { toolCallId } : {}),
  };
}

/** Rehydrate only the pending ledger attested by the same live ACP session. */
export function liveAcpxRuntimeRequests(snapshot: Record<string, unknown>, threadId: string, turnId: string, durableTurnId: string): CodexRpcServerRequest[] {
  if (snapshot.runtimeRequestsLive !== true || snapshot.provider !== "acpx"
    || snapshot.driverSessionId !== threadId || snapshot.activeProviderTurnId !== turnId
    || snapshot.runtimeRequestTurnId !== durableTurnId || !durableTurnId
    || !turnId || !Array.isArray(snapshot.pendingRuntimeRequests)
    || snapshot.pendingRuntimeRequests.length > 1024) {
    throw new Error("ACPX pending request snapshot binding is invalid");
  }
  const ids = new Set<string>();
  return snapshot.pendingRuntimeRequests.map(value => {
    const request = record(value), origin = record(request.origin);
    const id = request.requestId, method = origin.method;
    if (typeof id !== "string" || !id || id.length > 160 || ids.has(id)
      || request.schema !== "paperclip.runtime_request.v2" || request.status !== "pending"
      || request.turnId !== durableTurnId || typeof method !== "string") {
      throw new Error("ACPX pending request snapshot request is invalid");
    }
    ids.add(id);
    const permission = request.type === "permission" && request.requestKind === "permission_approval"
      && method === "session/request_permission";
    const params = permission
      ? acpxPermissionRequestParams(request, threadId, turnId)
      : request.type === "input" && request.requestKind === "runtime" && isAcpxCanonicalInputMethod(method)
        ? bridgedCodexQuestionParams(request, method, threadId, turnId) : null;
    if (!params) throw new Error("ACPX pending request snapshot form is invalid");
    return { id, method, params };
  });
}

export function bridgedCodexQuestionParams(
  request: Record<string, unknown>,
  method: string,
  threadId: string,
  turnId: string,
): Record<string, unknown> | null {
  const questionSet = record(request.input);
  if (
    questionSet.schema !== "paperclip.question_set.v1" ||
    !Array.isArray(questionSet.questions) ||
    questionSet.questions.length === 0
  )
    return null;
  const common = {
    threadId,
    turnId,
    itemId:
      typeof request.itemId === "string"
        ? request.itemId
        : String(request.requestId ?? "runtime-input"),
  };
  // ACPX has already normalized and bound these IDs in Rust. Reconstructing a
  // Codex form here would change option IDs and break the answer's return path.
  if (isAcpxCanonicalInputMethod(method)) {
    return { ...common, questionSet, origin: request.origin,
      message: questionSet.description ?? questionSet.title ?? "A tool needs your input" };
  }
  if (method === "mcpServer/elicitation/request") {
    const required: string[] = [];
    const properties = Object.fromEntries(
      questionSet.questions.map((candidate, index) => {
        const question = record(candidate);
        const id =
          typeof question.id === "string"
            ? question.id
            : `question-${index + 1}`;
        if (question.required === true) required.push(id);
        const validation = record(question.textValidation);
        const options = Array.isArray(question.options)
          ? question.options.map((candidateOption) => {
              const option = record(candidateOption);
              return {
                const: typeof option.id === "string" ? option.id : "option",
                title:
                  typeof option.label === "string" ? option.label : "Option",
                ...(typeof option.description === "string"
                  ? { description: option.description }
                  : {}),
              };
            })
          : [];
        const isBoolean =
          question.answerMode === "single_select" &&
          options.length === 2 &&
          options[0]?.const === "true" &&
          options[1]?.const === "false";
        const inputType =
          validation.inputType === "integer" ||
          validation.inputType === "number"
            ? validation.inputType
            : "string";
        const scalarSchema = isBoolean
          ? { type: "boolean" }
          : options.length > 0
            ? { type: "string", oneOf: options }
            : {
                type: inputType,
                ...(typeof validation.minLength === "number"
                  ? { minLength: validation.minLength }
                  : {}),
                ...(typeof validation.maxLength === "number"
                  ? { maxLength: validation.maxLength }
                  : {}),
                ...(typeof validation.minimum === "number"
                  ? { minimum: validation.minimum }
                  : {}),
                ...(typeof validation.maximum === "number"
                  ? { maximum: validation.maximum }
                  : {}),
                ...(typeof validation.pattern === "string"
                  ? { pattern: validation.pattern }
                  : {}),
              };
        return [
          id,
          {
            ...(question.answerMode === "multi_select"
              ? { type: "array", items: scalarSchema }
              : scalarSchema),
            ...(typeof question.header === "string"
              ? { title: question.header }
              : typeof question.prompt === "string"
                ? { title: question.prompt }
                : {}),
            ...(typeof question.helpText === "string"
              ? { description: question.helpText }
              : {}),
          },
        ];
      }),
    );
    return {
      ...common,
      message:
        typeof questionSet.description === "string"
          ? questionSet.description
          : typeof questionSet.title === "string"
            ? questionSet.title
            : "A tool needs your input",
      requestedSchema: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
    };
  }
  return {
    ...common,
    ...(typeof questionSet.title === "string"
      ? { title: questionSet.title }
      : {}),
    ...(typeof questionSet.description === "string"
      ? { description: questionSet.description }
      : {}),
    ...(typeof questionSet.submitLabel === "string"
      ? { submitLabel: questionSet.submitLabel }
      : {}),
    questions: questionSet.questions.map((candidate, index) => {
      const question = record(candidate);
      const validation = record(question.textValidation);
      return {
        id:
          typeof question.id === "string"
            ? question.id
            : `question-${index + 1}`,
        ...(typeof question.header === "string"
          ? { header: question.header }
          : {}),
        question:
          typeof question.prompt === "string"
            ? question.prompt
            : `Question ${index + 1}`,
        ...(typeof question.helpText === "string"
          ? { description: question.helpText }
          : {}),
        required: question.required === true,
        ...(question.answerMode === "multi_select"
          ? { multiSelect: true }
          : {}),
        ...(Array.isArray(question.options)
          ? {
              options: question.options.map((candidateOption, optionIndex) => {
                const option = record(candidateOption);
                return {
                  id:
                    typeof option.id === "string"
                      ? option.id
                      : `option-${optionIndex + 1}`,
                  label:
                    typeof option.label === "string"
                      ? option.label
                      : `Option ${optionIndex + 1}`,
                  ...(typeof option.description === "string"
                    ? { description: option.description }
                    : {}),
                };
              }),
            }
          : {}),
        ...(question.answerMode === "single_select" || question.answerMode === "multi_select"
          ? { isOther: record(question.customAnswer).enabled === true }
          : {}),
        ...(typeof validation.minLength === "number"
          ? { minLength: validation.minLength }
          : {}),
        ...(typeof validation.maxLength === "number"
          ? { maxLength: validation.maxLength }
          : {}),
      };
    }),
  };
}

export interface CapabilityRunnerdProcessEvidence {
  runnerPid: number | null;
  runnerProcessGroupId: number | null;
  providerPid: number | null;
  providerProcessStartedAt: string | null;
  codexPid: number | null;
  codexProcessStartedAt: string | null;
  sidecarPid: number | null;
  sidecarProcessStartedAt: string | null;
  agentPid: number | null;
  agentProcessStartedAt: string | null;
  providerDriver: string | null;
  /** Effective native mode, populated only from the admitted Pi identity. */
  piThinkingLevel?: "off" | "low" | "high" | "max";
  claudeEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  grokEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  grokDisableWebSearch?: boolean;
  providerVersion: string | null;
  acpxAgent: QualifiedAcpxAgent | null;
  agentServerVersion: string | null;
  agentRuntimeVersion: string | null;
  acpProtocolVersion: number | null;
  providerExecutionKind: "local_process" | "remote_service" | null;
  providerService:
    | "anthropic_managed_agents"
    | "aws_bedrock_agentcore_harness"
    | "aws_bedrock_agentcore_runtime"
    | null;
  runnerExited: boolean;
  runnerExitCode: number | null;
  runnerSignal: NodeJS.Signals | null;
  childEnvironmentKeys: string[];
  diagnostics: string[];
}

export interface CapabilityRunnerdCodexTransportOptions extends RunnerExecutionDriver {
  observability?: import("../drivers/agent-observability.js").ProviderObservabilityLaunch;
  homeMode?: "isolated" | "preconfigured";
  provider?: "cursor_cloud" | "codex" | "opencode" | "claude_managed" | "aws_agentcore" | "azure_foundry" | "acpx";
  observeCredentials?: boolean;
  onCredentialsUpdated?: (event: PrpEvent) => Promise<void>;
  onAccountingEvent?: (event: PrpEvent) => Promise<void>;
  onRecoveryAccountingEvent?: (event: PrpEvent, sourceIdentity: DurableRecoveryIdentity) => Promise<void>;
  recoverSemanticToolInput?: DurablePrpControlPlaneOptions["recoverSemanticToolInput"];
  cursorCloud?: import("../contracts/cursor-cloud.js").NativeCursorCloudConfig;
  cursorCloudProxyPath?: string;
  cursorCloudProxySha256?: string;
  recoveryPurpose?: "execution" | "stop_cleanup";
  /** Confines each local runnerd launch to its own session state (see runner-confinement.ts). */
  runnerConfinement?: import("../control-plane/runner-confinement.js").RunnerConfinementPolicy;
  /** Cacheless preparation requires an authenticated authorityRunId throughout this transport's lifetime. */
  recoveryLaunch?: { requirements: RunnerProviderLaunchRequirements };
  opencodePermissionMode?: NativeOpenCodePermissionMode;
  acpxAgent?: QualifiedAcpxAgent;
  providerStartedTurns?: boolean;
  /** Explicit evaluation-only candidate selection, never derived from persisted session input. */
  acpxCandidateProfile?: "pi" | "cursor" | "copilot" | "kimi";
  /** Server/operator authority; never derived from persisted agent or provider input. */
  acpxCandidateAdmission?: AcpxCandidateAdmission;
  acpxPermissionMode?: NativeAcpxPermissionMode;
  acpxMode?: string;
  piThinkingLevel?: "off" | "low" | "high" | "max";
  claudeEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  grokEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  grokDisableWebSearch?: boolean;
  acpxPermissionModePinned?: boolean;
  acpxSidecarPath?: string;
  /** SHA-256 verified by the provider-pack authority before runner startup. */
  acpxSidecarSha256?: string;
  /** Node executable in the runner filesystem; required for remote JS providers. */
  providerNodeCommand?: string;
  /** SHA-256 verified by the provider-pack authority before runner startup. */
  providerNodeCommandSha256?: string;
  /** Digest of the build-owned provider-pack manifest that authorized remote artifacts. */
  providerPackAuthorityDigest?: string;
  providerPackRoot?: string;
  acpxRuntimeDirectory?: string;
  harnessStateDirectory?: string;
  managedProfile?: {
    profileId: string;
    anthropicAgentId: string;
    agentVersion: string;
    environmentId: string;
    betaVersion: "managed-agents-2026-04-01";
    maxSessionListCostUsd: number;
    model: string;
  };
  agentCoreProfile?: {
    profileId: string;
    region: string;
    accountId: string;
    harnessArn: string;
    harnessVersion: string;
    endpointArn: string;
    endpointQualifier: string;
    agentRuntimeArn: string;
    memoryArn: string;
    memoryId: string;
    invocationRoleArn: string;
    contextBucket: string;
    contextPrefix: string;
    contextKmsKeyArn: string;
    qualificationRevision: string;
    eventExpiryDays: 90;
    maxEstimatedSessionCostUsd: number;
    maxIterations: number;
    maxOutputTokens: number;
    timeoutSeconds: number;
    model: string;
  };
  awsAgentCoreRuntimeProfile?: {
    profileId: string;
    connectionId: string;
    region: string;
    runtimeArn: string;
    agentName: string;
    qualifier?: string;
    protocol: "invocations" | "a2a";
    consoleUrl?: string;
    enablePaperclipMcp: boolean;
    companyContextInstructions?: string;
    maxEstimatedSessionCostUsd: number;
  };
  azureFoundryProfile?: {
    profileId: string;
    connectionId: string;
    projectEndpoint: string;
    agentName: string;
    agentVersion?: string;
    protocol: "responses" | "a2a";
    foundryPortalUrl?: string;
    enablePaperclipMcp: boolean;
    companyContextInstructions?: string;
    maxEstimatedSessionCostUsd: number;
  };
  runnerBinary?: string;
  /** Identity reported by an execution environment that owns its Runner artifact. */
  runnerArtifact?: { version: string; digest: string };
  codexCommand?: string;
  codexArgs?: string[];
  disableCodexProjectInstructions?: boolean;
  /** Restrict hosted search without changing the provider default for other runs. */
  disableCodexWebSearch?: boolean;
  /** Controller-visible Codex home used only to seed the isolated runner home. */
  sourceCodexHome?: string | null;
  opencodeCommand?: string;
  /** SHA-256 verified by the provider-pack authority before runner startup. */
  opencodeCommandSha256?: string;
  opencodeProxyPath?: string;
  /** SHA-256 verified by the provider-pack authority before runner startup. */
  opencodeProxySha256?: string;
  opencodeRuntimeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  inheritControllerNetworkSettings?: boolean;
  /** Provider system instructions supplied by a native execution caller. */
  baseInstructions?: string;
  closeGraceMs?: number;
  closeProofReadMs?: number;
  closeProofSettleMs?: number;
  /** Bounded provider turn-admission wait; defaults to 30 seconds. */
  turnStartTimeoutMs?: number;
  turnStartProgressCeilingMs?: number;
  snapshotTurnStartStallMs?: number;
  /** Controller-owned opt-in operation timing. No exporter lives in Runner. */
  measureOperation?<T>(phase: string, work: () => Promise<T>, attributes?: Record<string, number | boolean>): Promise<T>;
  recordTimingReceipt?(receipt: unknown): void;
  /**
   * Controller-owned startup sub-steps for the run log. Called synchronously
   * at each milestone; the controller must not wait on it before turn.start.
   */
  onStartupStep?(step: RunnerdStartupStep): void;
  onDiagnostic?: (message: string) => void;
  onEvidence?: (evidence: Readonly<CapabilityRunnerdProcessEvidence>) => void;
  /** Persist process ownership immediately after spawn, before waiting for
   * provider bootstrap or activating a deferred PRP registration. */
  onSpawn?: (meta: { pid: number; processGroupId: number | null; startedAt: string }) => Promise<void>;
  stateDirectory?: string;
  lifecyclePolicy?:
    | { mode: "per_turn"; idleTimeoutMs: null }
    | { mode: "warm"; idleTimeoutMs: number };
  runtimeContext?: NativeRuntimeContextSnapshot | null;
  /** Runtime-context paths rewritten for the runner-owned filesystem. */
  runnerRuntimeContext?: NativeRuntimeContextSnapshot | null;
  /** Core stages assigned skills with the remote launch assets after negotiation. */
  deferRemoteSkills?: boolean;
  /** Root path visible to runnerd when it is not on the Paperclip host. */
  runnerFilesystemRoot?: string;
  /** Workspace cwd to retain when a local provider session is reopened. */
  resumeWorkingDirectory?: string;
  /**
   * The provider process is already confined by a sandbox execution target.
   * Codex must use its explicit external-sandbox policy because container
   * runtimes such as Daytona intentionally omit nested namespace privileges.
   */
  externallySandboxed?: boolean;
  /** Current run's authority catalog, used when a suspended session is rebound. */
  resumeDynamicTools?: readonly Readonly<Record<string, unknown>>[];
  /** Current run's completion authority, rebound without changing provider identity. */
  resumeCompletionContract?: {
    revision: string;
    criterionIds: readonly string[];
  };
  /** Provider turn recorded by the owner checkpoint when restoring an active run. */
  resumeActiveTurnId?: string | null;
  /**
   * Exact provider identity from the database checkpoint. A verified adopted
   * runner may use this when its original identity event has left the bounded
   * PRP replay window. Recovery remains blocked until an authenticated live
   * snapshot or a fresh identity event matches this checkpoint.
   */
  resumeProviderSession?: {
    driverSessionId: string;
    providerSessionId?: string | null;
    providerIdentity?: PersistedHarnessProviderIdentity;
  };
  /** Explicitly permits ACPX to rotate its provider-native session after a governed wait. */
  providerRecoveryPolicy?:
    | "same_session_only"
    | "allow_replacement_after_resume_failure"
    | "allow_replacement_after_governed_wait";
  prpIdentity?: {
    runnerInstanceId: string;
    environmentLeaseId: string;
    runId: string;
    normalizedSessionId: string;
    turnId: string;
    itemId: string;
  };
  /** Existing server-owned routes only; never provision two ingress owners. */
  warmTransitionRegistrationMode?: "routed_connect" | "routed_same_endpoint";
  /** Rechecks the server-owned recovery claim after each asynchronous boundary. */
  authorizeWarmTransitionRecovery?: (
    stage: "before_bootstrap" | "before_spawn" | "before_authentication",
  ) => Promise<void>;
  /** Retires recovery-only caller fences after a fresh exact post-ACK snapshot. */
  onWarmTransitionRecoveryCompleted?: (input: {
    transitionId: string;
  }) => void | Promise<void>;
}

/** One measured startup sub-step, named for the run-log span it becomes. */
export interface RunnerdStartupStep {
  name: "runner.control_plane.open" | "runner.runtime.stage" | "runner.process.launch" | "provider.session.load";
  mode: "bootstrap" | "resume";
  startedAtMs: number;
  endedAtMs: number;
  outcome: "ok" | "failed";
}

export type RunnerdCodexTransportOptions =
  CapabilityRunnerdCodexTransportOptions;

export interface CapabilityRunnerdCodexTransport {
  transport: CodexAppServerTransport;
  evidence(): Readonly<CapabilityRunnerdProcessEvidence>;
  /** Relinquish controller authority without stopping the durable runner. */
  detachControllerForRestart(): Promise<void>;
  /** Setup-only retained cleanup; joins original work and proves physical retirement. */
  retireProbeResources?(timeoutMs?: number): Promise<void>;
  /** Whether the Runner process ended on its own, before this session stopped or released it. */
  runnerEndedEarly?(): boolean;
}

export type RunnerdCodexTransport = CapabilityRunnerdCodexTransport;

export function unwrapRunnerdProviderNotifications(
  input: unknown,
): Record<string, unknown>[] {
  const payload = record(input);
  if (typeof payload.method === "string") return [payload];
  if (Array.isArray(payload.events)) {
    return payload.events
      .map(record)
      .filter((event) => typeof event.method === "string");
  }
  const latest = record(payload.latest);
  return typeof latest.method === "string" ? [latest] : [];
}

export function unwrapRunnerdProviderNotification(
  input: unknown,
): Record<string, unknown> {
  const notifications = unwrapRunnerdProviderNotifications(input);
  return notifications.at(-1) ?? record(input);
}

export function latestRunnerdSessionReadiness(
  events: readonly unknown[],
): Record<string, unknown> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = record(events[index]);
    if (
      event.eventType !== "harness.ready" &&
      event.eventType !== "session.started" &&
      event.eventType !== "session.resumed"
    ) continue;
    return record(record(record(event.envelope).payload).payload);
  }
  return null;
}

export function unseenRunnerdCommittedEvents<
  T extends { sourceSeq: number },
>(events: readonly T[], lastSourceSeq: number): T[] {
  const unseen = events.filter((event) => event.sourceSeq > lastSourceSeq);
  if (unseen.length === 0) return [];
  let expectedSourceSeq = lastSourceSeq + 1;
  for (const event of unseen) {
    if (event.sourceSeq !== expectedSourceSeq) {
      throw new Error(
        `provider_notification_window_exceeded: expected source sequence ${expectedSourceSeq}, received ${event.sourceSeq}`,
      );
    }
    expectedSourceSeq += 1;
  }
  return unseen;
}

export function expandRunnerdCanonicalNotifications(
  method: string,
  input: unknown,
  eventType?: string,
): Array<{ method: string; params: Record<string, unknown> }> {
  const payload = record(input);
  const events = Array.isArray(payload.events) ? payload.events : [payload];
  return events.map((event) => {
    const params = record(event);
    // A coalesced envelope can contain different event kinds. Classify each
    // payload after expansion, never using the envelope's kind.
    return {
      method: eventType
        ? runnerdCanonicalNotificationMethod(eventType, params) ?? method
        : method,
      params,
    };
  });
}

/** Keep durable expiry visible to the facade before its terminal notification. */
export function runnerdRuntimeRequestExpiryNotification(
  eventType: string, payload: Record<string, unknown>, threadId: string | null, turnId: string | null,
): CodexRpcNotification | null {
  if (eventType !== "runtime_request.expired") return null;
  return { method: "paperclip/runtimeRequestExpired", params: {
    ...(threadId ? { threadId } : {}), ...(turnId ? { turnId } : {}),
    payload, itemId: payload.itemId,
  } };
}

export function runnerdCanonicalNotificationMethod(
  eventType: string,
  payload: Record<string, unknown>,
): string | undefined {
  // An empty open/resume snapshot is already returned by thread/goal/get and
  // is not a provider-side clear transition. Do not insert a synthetic clear
  // ahead of the first real turn notification.
  if (eventType === "session.goal.snapshot" && payload.goal === null) {
    return undefined;
  }
  // ACPX thoughts retain their reasoning kind through the notification facade.
  // Treating them as assistant deltas exposes them in the task transcript and
  // bypasses the existing reasoning redaction and progress handling.
  if (eventType === "item.delta" && payload.kind === "reasoning") {
    return payload.channel === "detail"
      ? "item/reasoning/textDelta"
      : "item/reasoning/summaryTextDelta";
  }
  return (
    {
      "turn.started": "turn/started",
      "item.started": "item/started",
      "item.delta": "item/agentMessage/delta",
      "item.completed": "item/completed",
      "turn.completed": "turn/completed",
      "turn.failed": "turn/completed",
      "turn.interrupted": "turn/completed",
      "turn.cancelled": "turn/completed",
      "usage.reported": "thread/tokenUsage/updated",
      "plan.updated": "turn/plan/updated",
      "workspace.change.updated": "paperclip/workspaceChange/updated",
      "run.result.proposed": "paperclip/runResult",
      "session.goal.snapshot": "thread/goal/updated",
      "session.goal.updated": "thread/goal/updated",
      "session.goal.cleared": "thread/goal/cleared",
      "session.updated":
        payload.status === "budget_reached"
          ? "provider/budgetReached"
          : "provider/sessionUpdated",
    } as Record<string, string>
  )[eventType];
}

export function resolveRunnerdSessionIdentity(input: unknown): {
  processId: number | null;
  threadId: string | null;
  sessionId: string | null;
} {
  const started = record(input);
  const runtimeIdentity = record(started.runtimeIdentity);
  const descriptor = record(started.providerDescriptor);
  const processId =
    runtimeIdentity.processId ??
    runtimeIdentity.process_id ??
    descriptor.processId ??
    started.processId ??
    started.pid;
  const threadId =
    started.threadId ?? started.driverSessionId ?? started.providerSessionId;
  const sessionId =
    started.sessionId ??
    started.providerAccountSessionId ??
    (started.driverSessionId === undefined
      ? undefined
      : started.providerSessionId);
  return {
    processId: typeof processId === "number" ? processId : null,
    threadId:
      typeof threadId === "string" && threadId.length > 0 ? threadId : null,
    sessionId:
      typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null,
  };
}

type NotificationQueueEntry =
  | { kind: "notification"; value: CodexRpcNotification; bytes: number }
  | { kind: "control"; dispatch(): void; bytes: number };

class NotificationQueue implements AsyncIterable<CodexRpcNotification> {
  #values: NotificationQueueEntry[] = [];
  #waiters: Array<() => void> = [];
  #bytes = 0;
  #closed = false;
  #error: Error | null = null;

  push(value: CodexRpcNotification): void {
    if (this.#closed) return;
    this.#push({ kind: "notification", value, bytes: Buffer.byteLength(JSON.stringify(value)) });
  }

  pushControl(value: CodexRpcServerRequest, dispatch: () => void): void {
    if (this.#closed) return;
    // Count the retained request just like notification payloads. The callback
    // is internal; a provider notification cannot create a control entry.
    this.#push({ kind: "control", dispatch, bytes: Buffer.byteLength(JSON.stringify(value)) });
  }

  #push(entry: NotificationQueueEntry): void {
    if (this.#closed) return;
    if (this.#values.length >= MAX_NOTIFICATION_COUNT || this.#bytes + entry.bytes > MAX_NOTIFICATION_BYTES) {
      throw new Error("PRP provider notification queue bound exceeded");
    }
    this.#values.push(entry);
    this.#bytes += entry.bytes;
    this.#waiters.shift()?.();
  }

  close(error?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error ?? null;
    this.#values = [];
    this.#bytes = 0;
    for (const wake of this.#waiters.splice(0)) wake();
  }

  [Symbol.asyncIterator](): AsyncIterator<CodexRpcNotification> {
    return {
      next: async () => {
        for (;;) {
          if (this.#error !== null) throw this.#error;
          if (this.#closed) return { value: undefined, done: true };
          const queued = this.#values.shift();
          if (queued !== undefined) {
            this.#bytes -= queued.bytes;
            if (queued.kind === "control") {
              // The consumer asks for next only after mapping the previous
              // notification. Start the request here without awaiting the
              // human response, so subsequent provider activity keeps flowing.
              queued.dispatch();
              continue;
            }
            return { value: queued.value, done: false };
          }
          await new Promise<void>(resolve => this.#waiters.push(resolve));
        }
      },
    };
  }
}

/** Internal marker: a thread/compact/start mapped onto the turn.start path. */
const COMPACTION_TURN = "paperclipCompactionTurn";

/**
 * Compaction runs as a provider turn so it keeps the normal turn binding.
 * Codex compacts through app-server `thread/compact/start`; Claude's ACP agent
 * compacts when prompted with its `/compact` command.
 */
export function runnerdCompactionTurnPayload(provider: string): Record<string, unknown> {
  if (provider === "codex") return { compact: true };
  if (provider === "acpx") return { text: "/compact" };
  throw new Error(`Context compaction is not supported by the ${provider} provider`);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function appServerThreadGoal(
  value: unknown,
  threadId: string,
): Record<string, unknown> | null {
  const goal = record(value);
  const objective = typeof goal.objective === "string"
    ? goal.objective.trim()
    : "";
  const rawStatus = typeof goal.status === "string" ? goal.status : "";
  const status = rawStatus === "usage_limited"
    ? "usageLimited"
    : rawStatus === "budget_limited"
      ? "budgetLimited"
      : rawStatus;
  if (
    objective.length === 0 ||
    ![
      "active",
      "paused",
      "blocked",
      "limited",
      "usageLimited",
      "budgetLimited",
      "complete",
    ].includes(status)
  ) return null;

  const epochSeconds = (timestamp: unknown): number => {
    if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
      return timestamp > 10_000_000_000 ? timestamp / 1_000 : timestamp;
    }
    if (typeof timestamp !== "string") return 0;
    const milliseconds = Date.parse(timestamp);
    return Number.isFinite(milliseconds) ? milliseconds / 1_000 : 0;
  };

  return {
    threadId,
    objective,
    status,
    tokenBudget:
      typeof goal.tokenBudget === "number" ? goal.tokenBudget : null,
    tokensUsed: typeof goal.tokensUsed === "number" ? goal.tokensUsed : 0,
    timeUsedSeconds:
      typeof goal.timeUsedSeconds === "number"
        ? goal.timeUsedSeconds
        : typeof goal.elapsedSeconds === "number"
          ? goal.elapsedSeconds
          : 0,
    createdAt: epochSeconds(goal.createdAt),
    updatedAt: epochSeconds(goal.updatedAt),
  };
}

type PendingTraceRehydration = {
  sourceEventId: string;
  eventType: string;
  visibleNotificationCount: number;
};

type PendingDriverTraceInterpretation = CodexTraceInterpretation;

function appendRunnerdRehydrationTrace(
  index: RunnerdTraceFrameIndex,
  tracePath: string | undefined,
  sourceEventId: string,
  eventType: string,
  visibleNotificationCount: number,
  debugSequence: number,
): "written" | "retry" | "not_applicable" {
  if (!tracePath) return "not_applicable";
  if (!existsSync(tracePath)) return "retry";
  try {
    const { frameId, nativeChannelSettled } = index.locate(
      tracePath,
      sourceEventId,
    );
    if (frameId === null)
      return nativeChannelSettled ? "not_applicable" : "retry";
    appendFileSync(
      `${tracePath}.rehydration`,
      `${JSON.stringify({
        kind: "interpretation",
        schema: "paperclip.provider_trace_interpretation.v1",
        debugChannel: "typescript_runnerd_rehydration",
        debugSequence,
        frameId,
        stage: "typescript_runnerd_rehydration",
        ruleId: `runnerd.rehydrate.${eventType}`,
        sourceEventId,
        sourceEventType: eventType,
        disposition: visibleNotificationCount > 0 ? "mapped" : "ignored",
        emittedEventIds: visibleNotificationCount > 0 ? [sourceEventId] : [],
        droppedFields: [],
        fieldMappings: [
          {
            inputPath: "sourceEventId",
            outputPath: "paperclipTrace.sourceEventId",
            action: "copied",
            reason:
              "Preserved the durable event identity while rehydrating the provider notification",
          },
          {
            inputPath: "eventType",
            outputPath: "paperclipTrace.sourceEventType",
            action: "renamed",
            reason:
              "Attached the canonical PRP type to the rehydrated notification",
          },
        ],
        reason:
          visibleNotificationCount > 0
            ? "Canonical PRP event was rehydrated into the Codex driver notification contract"
            : "Canonical PRP event did not produce a Codex driver notification",
      })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return "written";
  } catch {
    // Debug delivery is deliberately outside run authority and never fails it.
    return "retry";
  }
}

function appendCodexDriverInterpretationTrace(
  index: RunnerdTraceFrameIndex,
  tracePath: string | undefined,
  input: PendingDriverTraceInterpretation,
  debugSequence: number,
): "written" | "retry" | "not_applicable" {
  if (!tracePath) return "not_applicable";
  if (!existsSync(tracePath)) return "retry";
  try {
    const { frameId, nativeChannelSettled } = index.locate(
      tracePath,
      input.sourceEventId,
    );
    if (frameId === null) {
      return nativeChannelSettled ? "not_applicable" : "retry";
    }
    appendFileSync(
      `${tracePath}.rehydration`,
      `${JSON.stringify({
        kind: "interpretation",
        schema: "paperclip.provider_trace_interpretation.v1",
        debugChannel: "typescript_runnerd_rehydration",
        debugSequence,
        frameId,
        stage: "typescript_codex_driver_normalization",
        ruleId: `codex_driver.normalize.${input.providerMethod}`,
        sourceEventId: input.sourceEventId,
        sourceEventType: input.sourceEventType,
        disposition: input.disposition,
        emittedEventIds: input.emittedEventIds,
        droppedFields: [],
        fieldMappings: [
          {
            inputPath: "params",
            outputPath: "payload",
            action: "normalized",
            reason:
              "Codex notification fields were normalized into canonical PRP event payloads",
          },
          ...input.emittedEventIds.map((eventId) => ({
            outputPath: `event:${eventId}`,
            action: "derived",
            reason:
              "The driver emitted this canonical PRP event from the normalized notification",
          })),
        ],
        reason: input.reason,
      })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return "written";
  } catch {
    // Debug delivery is deliberately outside run authority and never fails it.
    return "retry";
  }
}

function appendRunnerdTraceStatus(
  tracePath: string,
  input: {
    status: "complete" | "incomplete";
    reason: string | null;
    debugSequence: number;
    acknowledgedDebugSequence: number;
  },
): void {
  appendFileSync(
    `${tracePath}.rehydration`,
    `${JSON.stringify({
      kind: "trace_status",
      debugChannel: "typescript_runnerd_rehydration",
      debugSequence: input.debugSequence,
      status: input.status,
      acknowledgedDebugSequence: input.acknowledgedDebugSequence,
      reason: input.reason,
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

export function rehydrateRunnerdUsageNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
): Record<string, unknown> {
  return {
    ...rawParams,
    // The normalized PRP usage event carries the provider session identity
    // rather than replaying the provider's original threadId field. Rehydrate
    // the Codex notification contract so the strict driver does not reject
    // valid accounting as a cross-thread event.
    // The strict facade is opened on the runner-owned harness thread. A
    // providerSessionId can be a distinct backend/agent session (ACPX is one
    // example), so it must remain metadata rather than become a thread bind.
    threadId: openedThreadId,
    // Before this run's first turn there is no turn to own the usage. A
    // shared thread can report usage from earlier work then; an empty owner
    // would make the driver reject it as unowned authority.
    ...(activeTurnId ? { turnId: activeTurnId } : {}),
    tokenUsage: {
      total: record(rawParams.cumulative),
      runDelta: record(rawParams.runDelta),
      // Normalized counters may contain placeholder zeroes. Keep the runner's
      // authority beside the counters so ACPX/managed driver projections and
      // durable replay cannot certify an incomplete delta as a free receipt.
      runDeltaComplete: rawParams.runDeltaAvailable === true,
      ...runnerdContextUsage(rawParams.context),
      ...runnerdUpstreamUsage(rawParams),
    },
  };
}

function runnerdUpstreamUsage(rawParams: Record<string, unknown>): { upstreamProvider?: string; providerRequestId?: string } {
  const value = (name: string) => {
    const field = rawParams[name];
    return typeof field === "string" && field.length > 0 && field.length <= 240 ? field : undefined;
  };
  const upstreamProvider = value("upstreamProvider");
  const providerRequestId = value("providerRequestId");
  return {
    ...(upstreamProvider ? { upstreamProvider } : {}),
    ...(providerRequestId ? { providerRequestId } : {}),
  };
}

/** Context-window occupancy carried on PRP `usage.reported`, when the provider reported it. */
function runnerdContextUsage(value: unknown): { context?: { usedTokens: number; windowTokens: number } } {
  const context = record(value);
  const usedTokens = context.usedTokens;
  const windowTokens = context.windowTokens;
  if (typeof usedTokens !== "number" || !Number.isSafeInteger(usedTokens) || usedTokens < 0) return {};
  if (typeof windowTokens !== "number" || !Number.isSafeInteger(windowTokens) || windowTokens < 1) return {};
  return { context: { usedTokens, windowTokens } };
}

export function rehydrateRunnerdThreadTokenUsage(
  cumulative: unknown,
): { total: Record<string, unknown> } | null {
  const total = record(cumulative);
  return Object.keys(total).length === 0 ? null : { total };
}

function stripRunnerFallbackMarker(result: Record<string, unknown>): {
  isRunnerFallback: boolean;
  canonicalResult: Record<string, unknown>;
} {
  const isRunnerFallback = result.runnerFallback === true;
  const canonicalResult = isRunnerFallback
    ? Object.fromEntries(
        Object.entries(result).filter(([key]) => key !== "runnerFallback"),
      )
    : result;
  return { isRunnerFallback, canonicalResult };
}

export function rehydrateRunnerdResultNotification(
  result: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
  itemId: string,
): Record<string, unknown> {
  const { isRunnerFallback, canonicalResult } = stripRunnerFallbackMarker(result);
  return {
    threadId: openedThreadId,
    // The durable controller turn belongs to the runner envelope, while a
    // protocol facade may expose a different provider-native turn. The result
    // is observed during the latter and must be bound to that active turn.
    turnId: activeTurnId,
    itemId,
    result: canonicalResult,
    ...(isRunnerFallback ? { [RUNNERD_SYNTHESIZED_FALLBACK]: true } : {}),
  };
}

export function rehydrateRunnerdTurnNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
  method: "turn/started" | "turn/completed",
): Record<string, unknown> {
  const rawTurn = record(rawParams.turn);
  const providerTurnId =
    typeof rawParams.providerTurnId === "string" &&
    rawParams.providerTurnId.length > 0
      ? rawParams.providerTurnId
      : null;
  const rawTurnId =
    providerTurnId ??
    (typeof rawTurn.id === "string" && rawTurn.id.length > 0
      ? rawTurn.id
      : typeof rawParams.turnId === "string" && rawParams.turnId.length > 0
        ? rawParams.turnId
        : activeTurnId);
  const boundTurnId =
    method === "turn/completed" ? (providerTurnId ?? activeTurnId) : rawTurnId;
  return {
    ...rawParams,
    // A canonical runnerd terminal is bound by the authenticated PRP envelope.
    // Its compact `turn.id` is the durable controller turn, not necessarily the
    // provider turn exposed by the Codex facade. Restore both strict bindings.
    threadId: openedThreadId,
    turnId: boundTurnId,
    turn: {
      ...rawTurn,
      id: boundTurnId,
      ...(rawTurn.status === undefined && rawParams.status !== undefined
        ? { status: rawParams.status }
        : {}),
      ...(rawTurn.error === undefined && rawParams.error !== undefined
        ? { error: rawParams.error }
        : {}),
    },
  };
}

export function rehydrateRunnerdDeltaNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
): Record<string, unknown> {
  // Canonical PRP events already passed runner identity validation. Restore the
  // provider binding just as for item starts/completions; the PRP controller
  // turn is deliberately different from the provider's turn ID.
  return {
    ...rawParams,
    threadId: openedThreadId,
    turnId: activeTurnId,
    delta: rawParams.delta ?? rawParams.text,
  };
}

export function rehydrateRunnerdItemNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
): Record<string, unknown> {
  const rawItem = record(rawParams.item);
  const channel = rawItem.channel ?? rawParams.channel;
  const providerPhase = rawItem.phase ?? rawParams.providerPhase;
  const phase =
    providerPhase ??
    (channel === "final"
      ? "final_answer"
      : channel === "progress"
        ? "commentary"
        : undefined);
  return {
    ...rawParams,
    threadId: openedThreadId,
    turnId: activeTurnId,
    item: {
      ...rawItem,
      [RUNNERD_CANONICAL_ITEM]: true,
      id: rawItem.id ?? rawParams.itemId,
      type: rawItem.type ?? rawParams.kind,
      status: rawItem.status ?? rawParams.status,
      text: rawItem.text ?? rawParams.text,
      ...(phase === undefined ? {} : { phase }),
      ...(channel === undefined ? {} : { channel }),
    },
  };
}

export function rehydrateRunnerdPlanNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
): Record<string, unknown> {
  const steps = Array.isArray(rawParams.steps) ? rawParams.steps : [];
  return {
    ...rawParams,
    threadId: openedThreadId,
    turnId: activeTurnId,
    // Rust has already normalized the provider's plan entries into PRP's
    // { stepId, body, status } shape. Rebuild Codex's notification contract
    // so the strict TypeScript driver can perform (and expose) its second
    // interpretation stage instead of silently dropping the plan.
    plan: Array.isArray(rawParams.plan)
      ? rawParams.plan
      : steps.map((value) => {
          const step = record(value);
          return {
            step: typeof step.body === "string" ? step.body : "",
            status: typeof step.status === "string" ? step.status : "pending",
          };
        }),
  };
}

export function rehydrateRunnerdWorkspaceChangeNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  activeTurnId: string,
): Record<string, unknown> {
  return {
    threadId: openedThreadId,
    turnId: activeTurnId,
    // Rust already parsed and bounded the complete Codex turn snapshot. Keep
    // that canonical value intact instead of consulting git or the workspace
    // again in the TypeScript driver.
    workspaceChange: structuredClone(rawParams),
  };
}

export function rehydrateRunnerdGoalNotification(
  rawParams: Record<string, unknown>,
  openedThreadId: string,
  method: "thread/goal/updated" | "thread/goal/cleared",
): Record<string, unknown> {
  if (method === "thread/goal/cleared") {
    return { ...rawParams, threadId: openedThreadId };
  }
  return {
    ...rawParams,
    threadId: openedThreadId,
    goal: appServerThreadGoal(rawParams.goal, openedThreadId),
  };
}

function commandDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(durableRecoveryInternals.canonicalJson(value)).digest("hex")}`;
}

function controllerCommandDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(durableRecoveryInternals.controllerJson(value)).digest("hex")}`;
}

function approvedRunnerArtifact(runnerBinaryPath: string): {
  version: string;
  digest: string;
} {
  return {
    version: RUNNER_CLIENT_VERSION,
    digest: `sha256:${createHash("sha256")
      .update(readFileSync(runnerBinaryPath))
      .digest("hex")}`,
  };
}

/** Reads the caller-selected artifact binding; does not approve or execute it. */
export function readRunnerdArtifactBinding(runnerBinaryPath: string): {
  version: string;
  digest: string;
} {
  return approvedRunnerArtifact(runnerBinaryPath);
}

export interface RetainedRunnerdCleanupProof {
  readonly binding: Readonly<NativeRunIdentity>;
  readonly identity: Readonly<DurableRecoveryIdentity>;
  /** Must match the quarantine domain, which every production backend builds with kind "runner". */
  readonly backend: Readonly<{ kind: "runner"; name: string }>;
  readonly providerSessionId: string;
  readonly activationDirectory: string;
  readonly sourceFingerprint: string;
  readonly settledFingerprint: string;
}

/** Content-free evidence for this controller's exact child handle. A launch
 * intent without a matching retirement is deliberately not absence proof. */
export type RetainedRunnerdMaintenanceEpochReceipt = {
  schema: "paperclip.native_cleanup_runner_epoch.v1";
  requestId: string;
  epoch: number;
  launchId: string;
  stateDirectory: string;
  initialFingerprint: string;
  runnerArtifact: { path: string; version: string; digest: string };
} & (
  | { phase: "launch_intent" }
  | {
      phase: "spawned";
      pid: number;
      processGroupId: number;
      processStartedAt: string;
      spawnedAt: string;
    }
  | {
      phase: "retired";
      pid: number;
      processGroupId: number;
      processStartedAt: string;
      spawnedAt: string;
      exitCode: number | null;
      exitSignal: NodeJS.Signals | null;
      processGroupAbsent: true;
      retiredAt: string;
      finalFingerprint: string;
    }
);

const retainedRunnerdCleanupProofs = new WeakMap<object, readonly number[]>();
const retainedMaintenanceOperations = new Map<string, Set<Promise<unknown>>>();
const activeMaintenanceRoots = new Set<string>();
const maintenanceIdleWaiters = new Map<string, { promise: Promise<void>; resolve: () => void }>();

/** No absence claim about an old child; only this controller's joined work. */
export function retainedRunnerdMaintenanceIsIdle(directory: string): boolean {
  const root = resolve(directory);
  return !activeMaintenanceRoots.has(root) && !retainedMaintenanceOperations.has(root);
}



export function waitForRetainedRunnerdMaintenanceIdle(directory: string): Promise<void> {
  const root = resolve(directory);
  if (retainedRunnerdMaintenanceIsIdle(root)) return Promise.resolve();
  const existing = maintenanceIdleWaiters.get(root);
  if (existing) return existing.promise;
  let release!: () => void;
  const promise = new Promise<void>(done => { release = done; });
  maintenanceIdleWaiters.set(root, { promise, resolve: release });
  return promise;
}

function releaseMaintenanceIdleWaiters(root: string) {
  if (!retainedRunnerdMaintenanceIsIdle(root)) return;
  const waiting = maintenanceIdleWaiters.get(root);
  maintenanceIdleWaiters.delete(root);
  waiting?.resolve();
}

/** A timeout revokes cleanup authority, not ownership of an already-started
 * callback. Shutdown must join the original operations, including any that
 * another retained callback registers while the current snapshot settles. */
export async function drainRetainedRunnerdMaintenanceOperations(): Promise<void> {
  while (activeMaintenanceRoots.size > 0 || retainedMaintenanceOperations.size > 0) {
    const roots = new Set([...activeMaintenanceRoots, ...retainedMaintenanceOperations.keys()]);
    await Promise.all([...roots].map(waitForRetainedRunnerdMaintenanceIdle));
  }
}

const MAINTENANCE_STATE_FILES = [
  "control-plane/control-plane-state.json",
  "runner/runner-state.json",
  "runner/codex-provider-state.json",
] as const;

function maintenanceDenied(): Error {
  return new Error("native_cleanup_maintenance_unproven");
}

function maintenanceProcessAbsent(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === "win32")
    return false;
  return [pid, -pid].every((target) => {
    try {
      process.kill(target, 0);
      return false;
    } catch (error) {
      return record(error).code === "ESRCH";
    }
  });
}

function readMaintenanceState(root: string) {
  assertRealDirectory(root);
  assertRealDirectory(resolve(root, "runner"));
  assertRealDirectory(resolve(root, "control-plane"));
  const bytes = MAINTENANCE_STATE_FILES.map((file) => {
    const path = resolve(root, file);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 32 * 1024 * 1024)
      throw maintenanceDenied();
    return readFileSync(path);
  });
  const [control, runner, provider] = bytes.map((value) =>
    record(JSON.parse(value.toString("utf8"))),
  );
  return {
    control: control!,
    runner: runner!,
    provider: provider!,
    providerFingerprint: createHash("sha256").update(bytes[2]!).digest("hex"),
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify(
          bytes.map((value) =>
            createHash("sha256").update(value).digest("hex"),
          ),
        ),
      )
      .digest("hex"),
  };
}

/** An exact completed receipt is delivery evidence, never launch authority.
 * The caller must additionally own the preceding retired maintenance epoch. */
function completedMaintenanceTerminalReceipt(
  state: ReturnType<typeof readMaintenanceState>,
) {
  const pending = record(state.runner.pendingTerminalDelivery);
  const commands = state.control.commands as Array<Record<string, unknown>>;
  if (
    state.runner.lifecycle !== "suspended" ||
    pending.commandType !== "runner.suspend" ||
    pending.lifecycle !== "suspended" ||
    typeof pending.commandId !== "string" ||
    !pending.commandId ||
    !Number.isSafeInteger(pending.controllerSeq) ||
    Number(pending.controllerSeq) <= 0 ||
    pending.controllerSeq !== state.runner.lastControllerCommandSeq ||
    state.runner.pendingProviderCleanup != null ||
    state.provider.lifecycle !== "prepared" ||
    state.provider.activeProviderTurnId != null ||
    !Array.isArray(commands)
  )
    return null;
  const matching = commands.filter(
    (command) => command.commandId === pending.commandId,
  );
  const command = matching[0];
  const result = record(
    record(state.runner.processedCommands)[pending.commandId],
  );
  if (
    matching.length !== 1 ||
    !command ||
    command.type !== pending.commandType ||
    command.controllerSeq !== pending.controllerSeq ||
    result.commandId !== pending.commandId ||
    result.commandType !== pending.commandType ||
    result.controllerSeq !== pending.controllerSeq ||
    result.status !== "completed" ||
    record(result.result).status !== "completed"
  )
    return null;
  // Match Rust's serialized Command, including nullable defaulted fields.
  const wire = {
    schema: command.schema,
    commandId: command.commandId,
    controllerSeq: command.controllerSeq,
    type: command.type,
    issuedAt: command.issuedAt,
    deadlineAt: command.deadlineAt ?? null,
    precondition: command.precondition ?? null,
    payload: command.payload,
  };
  if (
    record(state.runner.processedCommandFingerprints)[pending.commandId] !==
    controllerCommandDigest(wire).slice("sha256:".length)
  )
    return null;
  if (command.status === "pending") {
    // Welcome advertises only the first pending command. Absence from that
    // one-element list cannot prove a later terminal result was delivered.
    if (
      commands.find((entry) => entry.status === "pending") !== command ||
      command.result != null
    )
      return null;
  } else if (
    command.status !== "completed" ||
    commandDigest(command.result) !== commandDigest(result)
  ) {
    return null;
  }
  return { commandId: pending.commandId, result };
}

function completedMaintenanceTerminalReplayMatches(
  before: ReturnType<typeof readMaintenanceState>,
  after: ReturnType<typeof readMaintenanceState>,
) {
  const receipt = completedMaintenanceTerminalReceipt(before);
  if (!receipt) return false;
  const expectedCommands = (
    before.control.commands as Array<Record<string, unknown>>
  ).map((command) =>
    command.commandId === receipt.commandId
      ? { ...command, status: "completed", result: receipt.result }
      : command,
  );
  return (
    after.runner.lifecycle === "suspended" &&
    after.runner.pendingTerminalDelivery == null &&
    after.runner.pendingProviderCleanup == null &&
    after.providerFingerprint === before.providerFingerprint &&
    controllerCommandDigest(after.runner.processedCommands) ===
      controllerCommandDigest(before.runner.processedCommands) &&
    controllerCommandDigest(after.runner.processedCommandFingerprints) ===
      controllerCommandDigest(before.runner.processedCommandFingerprints) &&
    after.runner.lastControllerCommandSeq ===
      before.runner.lastControllerCommandSeq &&
    controllerCommandDigest(after.control.commands) === controllerCommandDigest(expectedCommands)
  );
}

function assertMaintenanceBinding(
  state: ReturnType<typeof readMaintenanceState>,
  identity: DurableRecoveryIdentity,
  providerSessionId: string,
  allowRestoringOpen = false,
) {
  if (
    !recoveryIdentityMatches(record(state.control.identity), identity) ||
    !recoveryIdentityMatches(state.runner, identity) ||
    state.runner.schema !== "paperclip.runner.durable.state.v1" ||
    state.provider.schema !== "paperclip.runner.codex-provider-state.v1" ||
    record(state.provider.config).provider !== "codex" ||
    state.provider.threadId !== providerSessionId ||
    !Array.isArray(state.runner.outbox) ||
    !Array.isArray(state.provider.pendingEvents) ||
    !Array.isArray(state.provider.queuedEvents) ||
    !Array.isArray(state.control.commands) ||
    !Array.isArray(state.control.committedEvents) ||
    Object.keys(record(record(state.provider.toolBridge).pending)).length !==
      0 ||
    state.provider.ambiguousTurnStartPending === true ||
    !(
      allowRestoringOpen
        ? ["turn_active", "prepared", "session_open"]
        : ["turn_active", "prepared"]
    ).includes(String(state.provider.lifecycle))
  )
    throw maintenanceDenied();
}

/** A proof cannot be manufactured by JSON or reused after the activated
 * checkpoint or any of its exact process owners changes. */
export function retainedRunnerdCleanupProofIsCurrent(
  proof: RetainedRunnerdCleanupProof,
): boolean {
  const pids = retainedRunnerdCleanupProofs.get(proof);
  if (!pids || !pids.every(maintenanceProcessAbsent)) return false;
  try {
    const state = readMaintenanceState(proof.activationDirectory);
    assertMaintenanceBinding(state, proof.identity, proof.providerSessionId);
    return (
      state.fingerprint === proof.settledFingerprint &&
      state.runner.lifecycle === "suspended" &&
      state.runner.pendingTerminalDelivery == null &&
      state.runner.pendingProviderCleanup == null
    );
  } catch {
    return false;
  }
}

/** Settle an inventoried COPY of one retained local Codex authority. This is
 * deliberately not a NativeSession: it has no turn-start, tool execution,
 * result selection, or authority-rotation API. The embedding server owns the
 * durable recovery lease, original-source proof, and atomic activation. */
export interface RetainedRunnerdMaintenanceInput {
  requestId: string;
  binding: NativeRunIdentity;
  identity: DurableRecoveryIdentity;
  backend: { kind: "runner"; name: string };
  stateDirectory: string;
  activationDirectory: string;
  sourceFingerprint: string;
  providerSessionId: string;
  originalRunnerPid: number;
  originalProviderPid: number;
  runnerBinary?: string;
  environment?: NodeJS.ProcessEnv;
  sourceCodexHome?: string | null;
  authorize: () => Promise<void>;
  appendEvent: (event: PrpEvent) => Promise<void>;
  recordEpoch: (
    receipt: RetainedRunnerdMaintenanceEpochReceipt,
  ) => Promise<void>;
  signal?: AbortSignal;
}

export async function settleRetainedRunnerdSession(
  input: RetainedRunnerdMaintenanceInput,
): Promise<RetainedRunnerdCleanupProof> {
  const root = resolve(input.stateDirectory);
  if (!retainedRunnerdMaintenanceIsIdle(root)) throw maintenanceDenied();
  activeMaintenanceRoots.add(root);
  try {
    return await settleRetainedRunnerdSessionOwned(input);
  } finally {
    activeMaintenanceRoots.delete(root);
    releaseMaintenanceIdleWaiters(root);
  }
}

async function settleRetainedRunnerdSessionOwned(
  input: RetainedRunnerdMaintenanceInput,
): Promise<RetainedRunnerdCleanupProof> {
  const root = resolve(input.stateDirectory);
  if (
    !input.requestId ||
    input.requestId.length > 160 ||
    /[\x00-\x1f]/.test(input.requestId) ||
    retainedMaintenanceOperations.has(root) ||
    root === resolve(input.activationDirectory) ||
    input.binding.runId !== input.identity.runId ||
    input.binding.sessionId !== input.identity.normalizedSessionId ||
    !input.providerSessionId
  )
    throw maintenanceDenied();
  const initial = readMaintenanceState(root);
  assertMaintenanceBinding(initial, input.identity, input.providerSessionId);
  if (initial.fingerprint !== input.sourceFingerprint)
    throw maintenanceDenied();
  const originalCommands = initial.control.commands as Array<
    Record<string, unknown>
  >;
  if (
    originalCommands.some(
      (command) =>
        command.status === "pending" &&
        !["turn.stop", "runner.drain", "runner.suspend"].includes(
          String(command.type),
        ),
    )
  )
    throw maintenanceDenied();
  const retainedEvents = [
    ...(initial.runner.outbox as unknown[]).map((event) =>
      record(record(record(event).envelope).payload),
    ),
    ...(initial.provider.pendingEvents as unknown[]).map(record),
    ...(initial.provider.queuedEvents as unknown[]).map(record),
  ];
  // This bounded recovery does not resolve or redeliver any tool input, even
  // a historical input whose result might already exist in the old journal.
  if (
    retainedEvents.some((event) =>
      [
        "semantic_tool.input",
        "mcp_app.tool_input",
        "runtime.input.requested",
        "runtime_request.created",
      ].includes(String(event.eventType)),
    )
  )
    throw maintenanceDenied();
  for (const event of retainedEvents) {
    if (
      !["session.started", "session.resumed", "harness.ready"].includes(
        String(event.eventType),
      )
    )
      continue;
    const identity = resolveRunnerdSessionIdentity(event.payload);
    // Replayed historical identities cannot grant authority to kill a PID
    // that may have since been reused by an unrelated process.
    if (
      identity.threadId !== input.providerSessionId ||
      identity.processId !== input.originalProviderPid
    )
      throw maintenanceDenied();
  }
  const pids = new Set([input.originalRunnerPid, input.originalProviderPid]);
  const providerProofs = new Map<
    number,
    { sourceEventId: string; digest: string; authenticated: boolean }
  >();
  if (pids.size !== 2 || ![...pids].every(maintenanceProcessAbsent))
    throw maintenanceDenied();
  const runnerBinary = input.runnerBinary ?? defaultCapabilityRunnerdBinary();
  const artifact = approvedRunnerArtifact(runnerBinary);
  const codexHome = resolve(root, "codex-home");
  const deadline = Date.now() + 30_000;
  let failure: unknown;
  const eventCommits = new Set<Promise<void>>();
  const bounded = async <T>(
    operation: Promise<T>,
    expiresAt = deadline,
    cleanup = false,
  ): Promise<T> => {
    const retained =
      retainedMaintenanceOperations.get(root) ?? new Set<Promise<unknown>>();
    retainedMaintenanceOperations.set(root, retained);
    retained.add(operation);
    const released = () => {
      retained.delete(operation);
      if (
        !retained.size &&
        retainedMaintenanceOperations.get(root) === retained
      )
        retainedMaintenanceOperations.delete(root);
      releaseMaintenanceIdleWaiters(root);
    };
    void operation.then(released, released);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          const fail = () => {
            failure ??= maintenanceDenied();
            reject(failure);
          };
          timer = setTimeout(fail, Math.max(0, expiresAt - Date.now()));
          abort = fail;
          if (!cleanup) {
            input.signal?.addEventListener("abort", abort, { once: true });
            if (input.signal?.aborted) fail();
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) input.signal?.removeEventListener("abort", abort);
    }
  };
  const authorize = async () => {
    input.signal?.throwIfAborted();
    if (failure) throw failure;
    if (Date.now() >= deadline) throw maintenanceDenied();
    await bounded(input.authorize());
    // A callback can synchronously revoke/abort and return a resolved promise;
    // that result must not win Promise.race over the already-latched denial.
    input.signal?.throwIfAborted();
    if (failure) throw failure;
    if (Date.now() >= deadline) throw maintenanceDenied();
  };
  await authorize();
  if (!usesPreconfiguredHome(input.environment)) {
    await bounded(
      releaseMaterializedNativeRuntimeSkills(resolve(codexHome, "skills")),
    );
    await bounded(
      prepareIsolatedCodexHome({
        context: null,
        codexHome,
        sourceCodexHome:
          input.sourceCodexHome ?? resolveSourceCodexHome(input.environment),
        apiKey:
          input.environment?.CODEX_API_KEY ?? input.environment?.OPENAI_API_KEY,
      }),
    );
  }
  // A previously journaled suspend must be honored before a later drain.
  // A second exact-authority connection can then drain the retained provider
  // prefix; no old command is removed, reordered, or treated as completed.
  let completedTerminalEpochFingerprint: string | null = null;
  for (let epoch = 0; epoch < 4; epoch++) {
    await authorize();
    if (![...pids].every(maintenanceProcessAbsent)) throw maintenanceDenied();
    const before = readMaintenanceState(root);
    assertMaintenanceBinding(before, input.identity, input.providerSessionId);
    const terminalOnly = before.runner.pendingTerminalDelivery != null;
    const pendingTerminal = record(before.runner.pendingTerminalDelivery);
    const completedTerminalOnly =
      terminalOnly &&
      completedTerminalEpochFingerprint === before.fingerprint &&
      completedMaintenanceTerminalReceipt(before) !== null;
    completedTerminalEpochFingerprint = null;
    if (
      terminalOnly &&
      !completedTerminalOnly &&
      !(before.control.commands as Array<Record<string, unknown>>).some(
        (command) =>
          command.commandId === pendingTerminal.commandId &&
          command.controllerSeq === pendingTerminal.controllerSeq &&
          command.type === "runner.suspend" &&
          pendingTerminal.commandType === "runner.suspend" &&
          pendingTerminal.lifecycle === "suspended" &&
          command.status === "failed",
      )
    )
      throw maintenanceDenied();
    const epochRestoresProvider =
      !terminalOnly && before.provider.lifecycle === "turn_active";
    const epochProviderPids = new Set<number>();
    const epochCompletedCommands = new Set(
      (before.control.commands as Array<Record<string, unknown>>)
        .filter((command) => command.status !== "pending")
        .map((command) => command.commandId),
    );
    if (
      !terminalOnly &&
      !epochRestoresProvider &&
      (before.provider.activeProviderTurnId != null ||
        (before.control.commands as Array<Record<string, unknown>>).some(
          (command) =>
            command.status === "pending" &&
            !["runner.drain", "runner.suspend"].includes(String(command.type)),
        ))
    ) {
      throw maintenanceDenied();
    }
    let releaseSpawnAdmission!: () => void;
    let rejectSpawnAdmission!: (error: unknown) => void;
    const spawnAdmission = new Promise<void>(
      (resolveAdmission, rejectAdmission) => {
        releaseSpawnAdmission = resolveAdmission;
        rejectSpawnAdmission = rejectAdmission;
      },
    );
    // A launch failure can reject this before any runner reaches authentication.
    void spawnAdmission.catch(() => undefined);
    const core = new DurablePrpControlPlane({
      stateDirectory: resolve(root, "control-plane"),
      identity: input.identity,
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
      beforeAuthenticatedConnection: async () => {
        await spawnAdmission;
        await authorize();
      },
      onProtocolIntegrityError: (error) => {
        failure = error;
      },
      onSemanticToolInput: async () => {
        // Never delegate a tool from a cleanup connection.
        throw maintenanceDenied();
      },
      onCommittedEvent: (event) => {
        const commit = (async () => {
          try {
            if (
              [
                "semantic_tool.input",
                "mcp_app.tool_input",
                "runtime.input.requested",
                "runtime_request.created",
              ].includes(event.eventType)
            ) {
              throw maintenanceDenied();
            }
            if (
              ["session.started", "session.resumed", "harness.ready"].includes(
                event.eventType,
              )
            ) {
              const identity = resolveRunnerdSessionIdentity(event.payload);
              if (
                identity.threadId !== input.providerSessionId ||
                identity.processId === null
              )
                throw maintenanceDenied();
              pids.add(identity.processId);
              if (identity.processId !== input.originalProviderPid) {
                const digest = commandDigest(event.payload);
                const prior = providerProofs.get(identity.processId);
                if (
                  prior &&
                  (prior.sourceEventId !== event.sourceEventId ||
                    prior.digest !== digest)
                )
                  throw maintenanceDenied();
                if (!prior) epochProviderPids.add(identity.processId);
                providerProofs.set(identity.processId, {
                  sourceEventId: event.sourceEventId,
                  digest,
                  authenticated: true,
                });
              }
            }
            await authorize();
            await bounded(input.appendEvent(event));
          } catch (error) {
            failure = error;
            throw error;
          }
        })();
        eventCommits.add(commit);
        void commit.then(
          () => eventCommits.delete(commit),
          () => eventCommits.delete(commit),
        );
        return commit;
      },
    });
    let handle: RunnerProcessHandle | null = null;
    let exited = false;
    let epochCompleted = false;
    let retiredFingerprint: string | null = null;
    const epochIdentity = {
      schema: "paperclip.native_cleanup_runner_epoch.v1" as const,
      requestId: input.requestId,
      epoch,
      launchId: randomUUID(),
      stateDirectory: root,
      initialFingerprint: before.fingerprint,
      runnerArtifact: { path: resolve(runnerBinary), ...artifact },
    };
    let spawnedReceipt: Extract<
      RetainedRunnerdMaintenanceEpochReceipt,
      { phase: "spawned" }
    > | null = null;
    try {
      const pending = core.store.state.commands.filter(
        (command) => command.status === "pending",
      );
      let terminalQueued = pending.some(
        (command) => command.type === "runner.suspend",
      );
      if (
        !terminalOnly &&
        !terminalQueued &&
        before.provider.activeProviderTurnId !== null &&
        before.provider.activeProviderTurnId !== undefined
      ) {
        core.queueCommand("turn.stop", {
          reason: "exact retained authority cleanup",
        });
      }
      await core.start();
      await authorize();
      epochIdentity.initialFingerprint = readMaintenanceState(root).fingerprint;
      await bounded(
        input.recordEpoch({ ...epochIdentity, phase: "launch_intent" }),
      );
      await authorize();
      const bootstrapTicket = core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
      await core.flushCheckpoint();
      handle = spawnRunner({
        connectUrl: core.connectUrl,
        stateDirectory: resolve(root, "runner"),
        identity: input.identity,
        ticket: bootstrapTicket,
        maxOutboxBytes: RUNNERD_MAX_OUTBOX_BYTES,
        p0ReserveBytes: RUNNERD_P0_RESERVE_BYTES,
        maxRuntimeMs: 30_000,
        reconnectGraceMs: 2_000,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
        runnerBinaryPath: runnerBinary,
        runnerVersion: artifact.version,
        runnerDigest: artifact.digest,
        environment: createCapabilityRunnerdProviderEnvironment({
          provider: "codex",
          options: { environment: input.environment },
          identity: input.identity,
          codexHome,
          runtimeContextPath: resolve(root, "runtime-context.json"),
          hasRuntimeContext: false,
        }),
      });
      if (!handle.child.pid) throw maintenanceDenied();
      pids.add(handle.child.pid);
      void handle.completion.then(
        () => {
          exited = true;
        },
        (error) => {
          exited = true;
          failure = error;
        },
      );
      const processStartedAt = readLocalProcessStartedAt(handle.child.pid);
      if (
        !processStartedAt ||
        !handle.startedAt ||
        handle.processGroupId !== handle.child.pid
      )
        throw maintenanceDenied();
      spawnedReceipt = {
        ...epochIdentity,
        phase: "spawned",
        pid: handle.child.pid,
        processGroupId: handle.processGroupId,
        processStartedAt,
        spawnedAt: handle.startedAt,
      };
      await bounded(input.recordEpoch(spawnedReceipt));
      await authorize();
      releaseSpawnAdmission();
      let drainQueued = false;
      while (!exited) {
        await authorize();
        const state = readMaintenanceState(root);
        assertMaintenanceBinding(
          state,
          input.identity,
          input.providerSessionId,
          epochRestoresProvider,
        );
        const provider = providerDrainStateFromSnapshot(state.provider);
        if (!terminalOnly && !terminalQueued && provider.providerSettled) {
          if (!drainQueued) {
            core.queueCommand("runner.drain", {}, undefined, true);
            drainQueued = true;
          } else if (
            provider.pendingEventCount === 0 &&
            (state.runner.outbox as unknown[]).length === 0 &&
            !core.store.state.commands.some(
              (command) => command.status === "pending",
            )
          ) {
            core.queueCommand("runner.suspend", {}, undefined, true);
            terminalQueued = true;
          }
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      await handle.completion;
      await authorize();
      epochCompleted = true;
    } finally {
      rejectSpawnAdmission(failure ?? maintenanceDenied());
      if (handle && !exited) {
        await waitForProcess(handle, 250).catch(() => undefined);
        // waitForProcess rejects when it dispatches SIGKILL, before the exact
        // child's exit notification necessarily arrives. Join that existing
        // completion separately; a kill attempt never stands in for proof.
        await bounded(handle.completion, Date.now() + 1_000, true).catch(
          () => undefined,
        );
      }
      await core.stop();
      let processingDrained = false;
      try {
        // Closing sockets does not join already queued JSON/auth callbacks.
        // No retirement fingerprint or new core may race an old store write.
        const normalRetirement = epochCompleted && !failure;
        await bounded(
          core.drainPendingConnectionProcessing(),
          normalRetirement ? deadline : Math.min(deadline, Date.now() + 1_000),
          !normalRetirement,
        );
        processingDrained = true;
      } catch (error) {
        failure ??= error;
      }
      // Do not mistake a bounded wait/kill attempt for retirement. Only the
      // exact child's settled completion plus absence of its entire group can
      // produce this durable receipt. A missing receipt remains unknown.
      if (handle && spawnedReceipt && exited && processingDrained) {
        try {
          const result = await handle.completion;
          if (!maintenanceProcessAbsent(spawnedReceipt.pid))
            throw maintenanceDenied();
          const finalFingerprint = readMaintenanceState(root).fingerprint;
          await bounded(
            input.recordEpoch({
              ...spawnedReceipt,
              phase: "retired",
              exitCode: result.code,
              exitSignal: result.signal,
              processGroupAbsent: true,
              retiredAt: new Date().toISOString(),
              finalFingerprint,
            }),
            Date.now() + 1_000,
            true,
          );
          retiredFingerprint = finalFingerprint;
        } catch (error) {
          failure ??= error;
        }
      } else if (handle) {
        failure ??= maintenanceDenied();
      }
      // Timed-out database operations remain observed in the retained map;
      // they cannot authorize another attempt or produce a cleanup proof.
      await bounded(
        Promise.allSettled([...eventCommits]),
        Date.now() + 1_000,
      ).catch(() => undefined);
      if (!epochCompleted || failure) {
        // Only a newly authenticated exact provider identity is kill
        // authority. An interrupted startup with no identity stays unknown
        // and cannot produce a settlement proof or clear quarantine.
        const owned = [...providerProofs]
          .filter(([, proof]) => proof.authenticated)
          .map(([pid]) => pid);
        for (const signal of ["SIGTERM", "SIGKILL"] as const) {
          for (const pid of owned) {
            if (!maintenanceProcessAbsent(pid)) {
              try {
                process.kill(-pid, signal);
              } catch {
                /* keep the failed owner retained */
              }
            }
          }
          const cleanupDeadline = Date.now() + 500;
          while (
            !owned.every(maintenanceProcessAbsent) &&
            Date.now() < cleanupDeadline
          ) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 10));
          }
        }
      }
    }
    if (failure) throw failure;
    // Retirement itself may await durable authorization callbacks. It proves
    // process exit, not permission to publish a reusable cleanup proof.
    await authorize();
    const settled = readMaintenanceState(root);
    assertMaintenanceBinding(settled, input.identity, input.providerSessionId);
    if (settled.runner.lifecycle !== "suspended") throw maintenanceDenied();
    if (terminalOnly) {
      if (completedTerminalOnly) {
        // The previous epoch durably completed this command but missed its
        // ACK. This epoch may only deliver that exact result and old outbox;
        // it cannot restore a provider or count as a new physical stop.
        if (
          !completedMaintenanceTerminalReplayMatches(before, settled) ||
          settled.fingerprint !== retiredFingerprint ||
          epochProviderPids.size !== 0 ||
          ![...pids].every(maintenanceProcessAbsent)
        )
          throw maintenanceDenied();
        continue;
      }
      // This epoch only confirms delivery of a failed old terminal receipt.
      // It cannot count as provider cleanup or create/execute a command. A
      // separate epoch must perform a NEW stop under the persistent marker.
      if (
        settled.providerFingerprint !== before.providerFingerprint ||
        settled.runner.pendingTerminalDelivery != null ||
        commandDigest(settled.runner.pendingProviderCleanup) !==
          commandDigest(pendingTerminal) ||
        controllerCommandDigest(settled.control.commands) !==
          controllerCommandDigest(before.control.commands) ||
        epochProviderPids.size !== 0 ||
        ![...pids].every(maintenanceProcessAbsent)
      )
        throw maintenanceDenied();
      continue;
    }
    // The old suspend can precede the restored process's identity event on
    // the wire. Keep that persisted identity provisional until the next
    // no-launch epoch authenticates the exact source event and payload.
    for (const raw of [
      ...(settled.provider.pendingEvents as unknown[]),
      ...(settled.provider.queuedEvents as unknown[]),
    ]) {
      const event = record(raw);
      if (event.eventType !== "session.resumed") continue;
      const identity = resolveRunnerdSessionIdentity(event.payload);
      if (
        identity.threadId !== input.providerSessionId ||
        identity.processId === null ||
        typeof event.executorEventId !== "string"
      )
        throw maintenanceDenied();
      if (identity.processId === input.originalProviderPid) continue;
      const sourceEventId = `event_executor_${createHash("sha256")
        .update("paperclip.executor-event.v1\0")
        .update(input.identity.runnerInstanceId)
        .update("\0")
        .update(event.executorEventId)
        .digest("hex")}`;
      const digest = commandDigest(event.payload);
      const prior = providerProofs.get(identity.processId);
      if (
        prior &&
        (prior.sourceEventId !== sourceEventId || prior.digest !== digest)
      )
        throw maintenanceDenied();
      if (!prior) {
        epochProviderPids.add(identity.processId);
        providerProofs.set(identity.processId, {
          sourceEventId,
          digest,
          authenticated: false,
        });
      }
      pids.add(identity.processId);
    }
    if (
      !Number.isSafeInteger(before.provider.providerProcessGeneration) ||
      settled.provider.providerProcessGeneration !==
        Number(before.provider.providerProcessGeneration) +
          (epochRestoresProvider ? 1 : 0)
    )
      throw maintenanceDenied();
    const provider = providerDrainStateFromSnapshot(settled.provider);
    const stops = (
      settled.control.commands as Array<Record<string, unknown>>
    ).filter(
      (command) =>
        command.type === "turn.stop" &&
        !epochCompletedCommands.has(command.commandId),
    );
    // A successful prior epoch must never cover an unidentified process from
    // a later startup. Prepared drain-only epochs cannot launch a provider;
    // every restoring epoch needs its own authenticated PID and exit proof.
    const stopProven = !epochRestoresProvider
      ? epochProviderPids.size === 0
      : epochProviderPids.size === 1 &&
        stops.length > 0 &&
        stops.every(
          (command) =>
            command.status === "completed" &&
            record(record(command.result).result).providerExitConfirmed ===
              true,
        );
    if (!stopProven || ![...pids].every(maintenanceProcessAbsent))
      throw maintenanceDenied();
    if (completedMaintenanceTerminalReceipt(settled)) {
      // Only a joined child whose retirement receipt committed in THIS
      // invocation can enable the next delivery-only epoch. A copied initial
      // terminal marker or an interrupted/unknown child remains quarantined.
      if (!retiredFingerprint || settled.fingerprint !== retiredFingerprint)
        throw maintenanceDenied();
      completedTerminalEpochFingerprint = settled.fingerprint;
    }
    if (
      settled.provider.lifecycle === "prepared" &&
      settled.runner.pendingTerminalDelivery == null &&
      settled.runner.pendingProviderCleanup == null &&
      stopProven &&
      [...providerProofs.values()].every((proof) => proof.authenticated) &&
      provider.providerSettled &&
      provider.pendingEventCount === 0 &&
      (settled.runner.outbox as unknown[]).length === 0 &&
      (settled.control.commands as Array<Record<string, unknown>>).every(
        (command) => command.status !== "pending",
      ) &&
      [...pids].every(maintenanceProcessAbsent)
    ) {
      const proof = Object.freeze({
        binding: Object.freeze({ ...input.binding }),
        identity: Object.freeze({ ...input.identity }),
        backend: Object.freeze({ ...input.backend }),
        providerSessionId: input.providerSessionId,
        activationDirectory: resolve(input.activationDirectory),
        sourceFingerprint: input.sourceFingerprint,
        settledFingerprint: settled.fingerprint,
      });
      retainedRunnerdCleanupProofs.set(proof, Object.freeze([...pids]));
      return proof;
    }
  }
  throw maintenanceDenied();
}

type BuildOwnedCliArtifact =
  "acpx-runtime-sidecar.cjs" | "opencode-app-server-proxy.cjs" | "cursor-cloud-app-server-proxy.cjs";

function buildOwnedCliArtifactCandidates(
  artifact: BuildOwnedCliArtifact,
): readonly string[] {
  return [
    fileURLToPath(new URL(`../cli/${artifact}`, import.meta.url)),
    resolve(packageRoot, "dist", "cli", artifact),
  ];
}

function resolveBuildOwnedCliArtifact(
  artifact: BuildOwnedCliArtifact,
  candidates: readonly string[] = buildOwnedCliArtifactCandidates(artifact),
): string {
  const resolved = candidates.find((candidate) => existsSync(candidate));
  if (resolved) return resolved;
  throw new Error(
    `runner_local_provider_artifact_missing: ${artifact} is absent; build @paperclipai/paperclip-runner TypeScript artifacts with build:typescript before starting a local JS-backed provider`,
  );
}

// Providers whose pinned native closures resolve through
// resolveRunnerProviderAssetsRoot. That guard requires the bound manifest to be
// the package.json directly inside the bound root, so these providers must never
// receive the workspace dependency root used by JS-package providers.
const NATIVE_ASSET_ACPX_AGENTS: ReadonlySet<QualifiedAcpxAgent> = new Set(NATIVE_ASSET_PROVIDERS);

function acpxProviderPackageAuthority(
  sidecarScript: string,
  ownerPackageRoot = packageRoot,
  agent?: QualifiedAcpxAgent,
): {
  root: string;
  manifest: string;
} {
  const cliDirectory = dirname(sidecarScript);
  // Public server packages vendor runner dist directly, without a nested dist
  // directory or a separately published runner package.
  if (basename(sidecarScript) === "acpx-runtime-sidecar.cjs" &&
      basename(cliDirectory) === "cli" && basename(dirname(cliDirectory)) === "paperclip-runner" &&
      basename(resolve(cliDirectory, "../..")) === "vendor" &&
      basename(resolve(cliDirectory, "../../..")) === "dist") {
    const serverRoot = resolve(cliDirectory, "../../../..");
    const workspaceRoot = dirname(serverRoot);
    // Source/Docker builds share the workspace's pnpm store. Published npm
    // bundles and self-rooted pnpm deployments retain their server authority.
    if ((agent === undefined || !NATIVE_ASSET_ACPX_AGENTS.has(agent)) && basename(serverRoot) === "server" &&
        !existsSync(resolve(serverRoot, "node_modules/.pnpm")) &&
        existsSync(resolve(workspaceRoot, "node_modules/.pnpm")) &&
        existsSync(resolve(workspaceRoot, "pnpm-workspace.yaml")) &&
        existsSync(resolve(workspaceRoot, "package.json"))) {
      const workspace = JSON.parse(readFileSync(resolve(workspaceRoot, "package.json"), "utf8"));
      const server = JSON.parse(readFileSync(resolve(serverRoot, "package.json"), "utf8"));
      if (workspace.name === "paperclip" && workspace.private === true && server.name === "@paperclipai/server") {
        return { root: workspaceRoot, manifest: resolve(serverRoot, "package.json") };
      }
    }
    return { root: serverRoot, manifest: resolve(serverRoot, "package.json") };
  }
  if (
    basename(sidecarScript) !== "acpx-runtime-sidecar.cjs" ||
    basename(cliDirectory) !== "cli" ||
    basename(dirname(cliDirectory)) !== "dist"
  ) {
    throw new Error(
      "runner_provider_package_root_incompatible: ACPX sidecar must use the provider package dist/cli layout",
    );
  }
  const sidecarPackageRoot = resolve(cliDirectory, "../..");
  // Native provider closures belong to the runner package itself. Their asset
  // guard requires the bound manifest directly inside that same package root;
  // the workspace dependency root used by JS providers is a different owner.
  if (agent !== undefined && NATIVE_ASSET_ACPX_AGENTS.has(agent)) {
    return {
      root: sidecarPackageRoot,
      manifest: resolve(sidecarPackageRoot, "package.json"),
    };
  }
  // A local source build lives at <workspace>/packages/paperclip-runner and
  // resolves dependencies from <workspace>/node_modules. `pnpm deploy` makes
  // the package itself the deployment root and owns <deploy>/node_modules/.pnpm.
  // The older npm-installed portable shape nests the scoped package at
  // <deploy>/node_modules/@paperclipai/paperclip-runner. The verifier always
  // receives the directory that owns node_modules, regardless of which
  // portable shape launched the already-authenticated sidecar.
  const sourceDependencyRoot = resolve(ownerPackageRoot, "../..");
  const localDependencyRoot = existsSync(
    resolve(ownerPackageRoot, "node_modules", ".pnpm"),
  )
    ? ownerPackageRoot
    : basename(sourceDependencyRoot) === "node_modules"
      ? resolve(sourceDependencyRoot, "..")
      : sourceDependencyRoot;
  return sidecarPackageRoot === ownerPackageRoot
    ? {
        root: localDependencyRoot,
        manifest: resolve(ownerPackageRoot, "package.json"),
      }
    : {
        root: sidecarPackageRoot,
        manifest: resolve(sidecarPackageRoot, "package.json"),
      };
}

function acpxRunnerLaunchProfile(
  options: CapabilityRunnerdCodexTransportOptions,
  command: string,
  sidecarScript: string,
  identity?: DurableRecoveryIdentity,
): {
  candidateAdmission?: AcpxCandidateStartupAdmission;
  authorityDigest: string;
  command: string;
  commandSha256: string;
  sidecarScript: string;
  sidecarScriptSha256: string;
} {
  const localDigest = (path: string) =>
    `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  let candidateAdmission: AcpxCandidateStartupAdmission | undefined;
  if (options.acpxCandidateAdmission) {
    if (!identity) throw new Error("ACPX candidate requires an actual authorized startup identity");
    candidateAdmission = bindAcpxCandidateAdmission(options.acpxCandidateAdmission, identity);
  }
  if (!options.runnerFilesystemRoot) {
    const buildCommand = process.execPath;
    const buildSidecarCandidates = buildOwnedCliArtifactCandidates(
      "acpx-runtime-sidecar.cjs",
    );
    if (
      options.providerNodeCommand !== undefined ||
      options.providerNodeCommandSha256 !== undefined ||
      options.acpxSidecarPath !== undefined ||
      options.acpxSidecarSha256 !== undefined ||
      options.providerPackAuthorityDigest !== undefined ||
      options.providerPackRoot !== undefined ||
      command !== buildCommand ||
      !buildSidecarCandidates.includes(sidecarScript)
    ) {
      throw new Error(
        "runner_local_provider_artifact_incompatible: ACPX local launch must use build-owned artifacts",
      );
    }
    const buildSidecar = resolveBuildOwnedCliArtifact(
      "acpx-runtime-sidecar.cjs",
      buildSidecarCandidates,
    );
    if (sidecarScript !== buildSidecar) {
      throw new Error(
        "runner_local_provider_artifact_incompatible: ACPX local launch must use build-owned artifacts",
      );
    }
    const commandSha256 = localDigest(buildCommand);
    const sidecarScriptSha256 = localDigest(buildSidecar);
    return {
      ...(candidateAdmission ? { candidateAdmission } : {}),
      authorityDigest: commandDigest({
        schema: "paperclip.runner.local-acpx-authority.v1",
        commandSha256,
        sidecarScriptSha256,
      }),
      command: buildCommand,
      commandSha256,
      sidecarScript: buildSidecar,
      sidecarScriptSha256,
    };
  }
  const commandSha256 = options.providerNodeCommandSha256;
  const sidecarScriptSha256 = options.acpxSidecarSha256;
  const authorityDigest = options.providerPackAuthorityDigest;
  if (!commandSha256 || !sidecarScriptSha256 || !authorityDigest) {
    throw new Error(
      "runner_remote_provider_launch_unprepared: ACPX launch profile omitted its provider-pack authority or verified artifact digests",
    );
  }
  return {
    ...(candidateAdmission ? { candidateAdmission } : {}),
    authorityDigest,
    command,
    commandSha256,
    sidecarScript,
    sidecarScriptSha256,
  };
}

function opencodeRunnerLaunchProfile(
  options: CapabilityRunnerdCodexTransportOptions,
  command: string,
  proxyScript: string,
  executable: string,
): {
  command: string;
  commandSha256: string;
  proxyScript: string;
  proxyScriptSha256: string;
  executable: string;
  executableSha256: string;
} {
  const localDigest = (path: string) =>
    `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  const usesLocalBuildOwnedDefaults =
    !options.runnerFilesystemRoot &&
    options.providerNodeCommand === undefined &&
    options.opencodeProxyPath === undefined &&
    options.opencodeCommand === undefined;
  const commandSha256 =
    options.providerNodeCommandSha256 ??
    (usesLocalBuildOwnedDefaults ? localDigest(command) : null);
  const proxyScriptSha256 =
    options.opencodeProxySha256 ??
    (usesLocalBuildOwnedDefaults ? localDigest(proxyScript) : null);
  const executableSha256 =
    options.opencodeCommandSha256 ??
    (usesLocalBuildOwnedDefaults ? localDigest(executable) : null);
  if (!commandSha256 || !proxyScriptSha256 || !executableSha256) {
    throw new Error(
      "runner_remote_provider_launch_unprepared: OpenCode launch profile omitted verified artifact digests",
    );
  }
  return {
    command,
    commandSha256,
    proxyScript,
    proxyScriptSha256,
    executable,
    executableSha256,
  };
}

function assertRemoteProviderPathsNotControllerHost(
  admittedPackRoot: string | undefined,
  providerPaths: readonly (readonly [string, string])[],
): void {
  const normalizedPackRoot = admittedPackRoot
    ? posix.normalize(admittedPackRoot).replace(/\/+$/, "")
    : "";
  const packRootPrefix =
    normalizedPackRoot.length > 1 && posix.isAbsolute(normalizedPackRoot)
      ? `${normalizedPackRoot}/`
      : null;
  for (const [label, candidate] of providerPaths) {
    const normalizedCandidate = posix.normalize(candidate);
    const insidePackRoot = packRootPrefix !== null && (
      normalizedCandidate === normalizedPackRoot ||
      normalizedCandidate.startsWith(packRootPrefix)
    );
    if (
      !insidePackRoot && (
        candidate.startsWith("/Users/") ||
        normalizedCandidate.startsWith("/Users/") ||
        /^[A-Za-z]:\\\\Users\\\\/.test(candidate)
      )
    ) {
      throw new Error(
        `runner_remote_provider_artifact_incompatible: ${label} path belongs to the controller host`,
      );
    }
  }
}

function resolveRunnerOpenCodeExecutable(options: RunnerdCodexTransportOptions): string {
  if (options.opencodeCommand !== undefined) return options.opencodeCommand;
  if (options.runnerFilesystemRoot) {
    // The controller did not pass the prepared pack's launch inputs. The pack
    // itself was not judged, so the controller prepares again and retries.
    throw new Error("runner_remote_provider_launch_unprepared: OpenCode executable is missing from the provider pack launch inputs");
  }
  return resolvePinnedOpenCodeCommand();
}

export const RUNNER_AUTHORIZED_TOOL_LIMIT = 256;
export const RUNNER_AUTHORIZED_TOOL_BYTES = 768 * 1024;

const FIT_PLACEHOLDER_CATALOG_DIGEST = `sha256:${"0".repeat(64)}`;

function authorizedToolSetOperations(
  tools: readonly Readonly<Record<string, unknown>>[],
) {
  return tools
    .map((tool) => ({
      operationId: String(tool.name ?? ""),
      version: 1,
      description: String(tool.description ?? ""),
      inputSchema: tool.name === PRP_COMPLETION_TOOL_NAME ? PRP_COMPLETION_RESULT_BRIDGE_INPUT_SCHEMA : record(tool.inputSchema),
      responseSchema: {},
    }))
    .sort((left, right) =>
      left.operationId < right.operationId
        ? -1
        : left.operationId > right.operationId
          ? 1
          : 0,
    );
}

export function authorizedToolSet(
  tools: readonly Readonly<Record<string, unknown>>[],
): Record<string, unknown> {
  const operations = authorizedToolSetOperations(tools);
  return {
    schema: "paperclip.runner.authorized-tools.v1",
    schemaVersion: 1,
    catalogDigest: controllerCommandDigest(operations),
    operations,
  };
}

export function authorizedToolSetForProvider(
  _provider: CapabilityRunnerdCodexTransportOptions["provider"],
  tools: readonly Readonly<Record<string, unknown>>[],
): Record<string, unknown> {
  // ACPX terminal calls are resolved through the authenticated semantic
  // bridge before the provider receives a result. Keep them in the provider
  // authority catalog so the sidecar can project the call and await
  // server-side completion feedback.
  return authorizedToolSet(tools);
}

/** Include the completion tools that the Codex driver adds at session startup. */
export function runnerCodexDynamicToolsFit(
  tools: readonly Readonly<Record<string, unknown>>[],
  reservedRunAttachBytes = 0,
): boolean {
  const supplied = [...tools, ...codexSemanticToolSpecs()];
  // Keep these bounds aligned with runner-core/provider_bridge.rs. Project
  // large optional catalogs before run.prepare; never raise the protocol caps.
  if (supplied.length > RUNNER_AUTHORIZED_TOOL_LIMIT) return false;
  try {
    const catalog = {
      schema: "paperclip.runner.authorized-tools.v1",
      schemaVersion: 1,
      catalogDigest: FIT_PLACEHOLDER_CATALOG_DIGEST,
      operations: authorizedToolSetOperations(supplied),
    };
    // Every SHA-256 catalogDigest has the exact same 71-byte ASCII length as
    // FIT_PLACEHOLDER_CATALOG_DIGEST, and canonicalJson(catalog) produces the
    // exact same UTF-8 byte length as JSON.stringify(catalog) while enforcing
    // node/depth/value bounds. Measure once without computing SHA-256.
    const bytes = runAttachToolCatalogBytes(catalog);
    return bytes <= RUNNER_AUTHORIZED_TOOL_BYTES && bytes <= runAttachToolCatalogByteLimit(reservedRunAttachBytes);
  } catch {
    return false;
  }
}

/**
 * Raw provider tracing is consumed by runnerd itself. The provider child still
 * receives the narrower allowlist enforced by Rust's `SupervisedProcess`, so
 * these controller-selected sidecar paths never enter the harness process.
 */
function withRunnerdProviderTrace(
  environment: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  for (const key of [
    "PAPERCLIP_PROVIDER_TRACE_PATH",
    "PAPERCLIP_PROVIDER_TRACE_MAX_BYTES",
    "PAPERCLIP_NATIVE_MCP_STDIO",
    "PAPERCLIP_NATIVE_MCP_PROXY",
  ] as const) {
    const value = source?.[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}
function createCapabilityRunnerdProviderEnvironmentBase(input: {
  provider: NonNullable<CapabilityRunnerdCodexTransportOptions["provider"]>;
  options: CapabilityRunnerdCodexTransportOptions;
  identity: DurableRecoveryIdentity;
  codexHome: string;
  runtimeContextPath: string;
  hasRuntimeContext: boolean;
  acpxSidecarPath?: string;
}): NodeJS.ProcessEnv {
  const commonIdentity = {
    PAPERCLIP_RUNNER_INSTANCE_ID: input.identity.runnerInstanceId,
    PAPERCLIP_RUN_ID: input.identity.runId,
    PAPERCLIP_NORMALIZED_SESSION_ID: input.identity.normalizedSessionId,
    ...(input.hasRuntimeContext
      ? { PAPERCLIP_NATIVE_RUNTIME_CONTEXT_PATH: input.runtimeContextPath }
      : {}),
  };
  if (input.provider === "cursor_cloud") {
    const env = input.options.environment ?? {};
    if (!env.CURSOR_API_KEY?.trim()) throw new Error("cursor_cloud_api_key_required");
    const selected: NodeJS.ProcessEnv = { CURSOR_API_KEY: env.CURSOR_API_KEY, ...commonIdentity };
    for (const name of ["PAPERCLIP_CURSOR_CLOUD_ARTIFACT_ROOT", "PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH", "PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH", "PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN", "PAPERCLIP_CURSOR_CLOUD_RELAY_URL", "PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT"]) {
      if (!env[name]) throw new Error("cursor_cloud_relay_binding_required");
      selected[name] = env[name];
    }
    return selected;
  }
  if (input.provider === "opencode") {
    return {
      ...createSanitizedOpenCodeRunnerEnvironment(input.options.environment, input.options.inheritControllerNetworkSettings),
      PAPERCLIP_OPENCODE_PERMISSION_MODE:
        input.options.opencodePermissionMode ?? "allow",
      PAPERCLIP_OPENCODE_RUNTIME_DIR:
        input.options.opencodeRuntimeDirectory ??
        resolve(input.options.stateDirectory ?? tmpdir(), "opencode"),
      ...(input.options.harnessStateDirectory === undefined
        ? {}
        : { PAPERCLIP_RUNNER_HARNESS_STATE_DIR: input.options.harnessStateDirectory }),
      ...commonIdentity,
    };
  }
  if (input.provider === "acpx") {
    const sidecarPath =
      input.acpxSidecarPath ??
      input.options.acpxSidecarPath ??
      resolve(packageRoot, "dist", "cli", "acpx-runtime-sidecar.cjs");
    const providerPackageAuthority = acpxProviderPackageAuthority(
      sidecarPath, packageRoot, input.options.acpxAgent,
    );
    const acpxAgent = input.options.acpxAgent ?? "codex";
    const acpxEnvironment = normalizeTransportHomeEnvironment({
      ...input.options,
      provider: "acpx",
      acpxAgent,
    });
    const credentialBinding = createAcpxCredentialBinding(
      acpxEnvironment, acpxAgent, input.identity.normalizedSessionId,
    );
    const credentialFile = assertAcpxCredentialFileAdmissible(acpxEnvironment, acpxAgent);
    return {
      ...createSanitizedAcpxSpawnInput(
        acpxEnvironment,
        acpxAgent,
      ).env,
      ...(credentialBinding === undefined ? {} : { [ACPX_CREDENTIAL_BINDING_ENV]: credentialBinding }),
      ...(input.options.acpxAgent === "grok" && input.options.environment?.PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET?.trim()
        ? { PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET: input.options.environment.PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET } : {}),
      ...(credentialFile === undefined ? {} : { [ACPX_AUTH_JSON_FILE_ENV]: credentialFile }),
      ...(input.options.acpxAgent === "antigravity" && input.options.environment?.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET?.trim()
        ? { PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET: input.options.environment.PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET } : {}),
      ...commonIdentity,
      // The verified sidecar bundle cannot use import.meta.url while Node
      // executes it through /proc/self/fd. Anchor its closed provider package
      // lookups at the package that owns the already-authenticated bundle.
      PAPERCLIP_ACPX_BUILTIN_ROOT: resolve(dirname(sidecarPath), "../providers"),
      PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT: providerPackageAuthority.root,
      PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST:
        providerPackageAuthority.manifest,
      ...(input.options.acpxCandidateAdmission?.agent !== "antigravity" && input.options.providerRecoveryPolicy ===
      "allow_replacement_after_governed_wait"
        ? {
            PAPERCLIP_ACPX_PROVIDER_RECOVERY_POLICY:
              "allow_replacement_after_governed_wait",
          }
        : {}),
    };
  }
  if (input.provider === "claude_managed") {
    return {
      ...createSanitizedClaudeManagedEnvironment(input.options.environment),
      ...commonIdentity,
    };
  }
  if (input.provider === "aws_agentcore") {
    return {
      ...createSanitizedAwsAgentCoreEnvironment(
        input.options.environment,
        input.codexHome,
      ),
      ...commonIdentity,
    };
  }
  if (input.provider === "azure_foundry") {
    return {
      ...createSanitizedAzureFoundryEnvironment(
        input.options.environment,
        input.codexHome,
      ),
      ...commonIdentity,
    };
  }
  const environment = createSanitizedCodexEnvironment({
    ...input.options.environment,
    HOME: input.options.homeMode === "preconfigured" ? input.options.environment?.HOME : input.codexHome,
    CODEX_HOME: input.codexHome,
  });
  if (input.options.homeMode === "preconfigured") environment.PAPERCLIP_RUNNER_HOME_MODE = "preconfigured";
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY"] as const) {
    const apiKey = input.options.environment?.[key];
    if (apiKey?.trim()) environment[key] = apiKey;
  }
  return environment;
}

export function createCapabilityRunnerdProviderEnvironment(input: Parameters<typeof createCapabilityRunnerdProviderEnvironmentBase>[0]): NodeJS.ProcessEnv {
  return applyProviderObservabilityEnvironment(createCapabilityRunnerdProviderEnvironmentBase(input), input.options.observability, input.provider === "acpx");
}

const CONTROLLER_NETWORK_ENVIRONMENT_KEYS = [
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
] as const;

export const OPEN_CODE_RUNNER_ENVIRONMENT_KEYS = new Set([
  "PAPERCLIP_AI_PROVIDER_KEY",
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
  "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
  "PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_AGENT_PUBLIC_KEY", "PAPERCLIP_AGENT_PRIVATE_KEY",
  "PATH",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SystemRoot",
  "PATHEXT",
  "WINDIR",
  "RUST_BACKTRACE",
  "OPENROUTER_API_KEY",
  ...OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS,
  "PAPERCLIP_AI_PROXY_BASE_URL",
  "PAPERCLIP_AI_PROXY_TOKEN",
  "PAPERCLIP_OPENROUTER_PROXY_URL",
  "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  OPENROUTER_IGNORED_HOSTS_ENV,
]);

export function createSanitizedOpenCodeRunnerEnvironment(
  source: NodeJS.ProcessEnv | undefined,
  inheritControllerNetworkSettings = true,
): NodeJS.ProcessEnv {
  const candidate = { ...process.env, ...source };
  if (!inheritControllerNetworkSettings) {
    for (const key of CONTROLLER_NETWORK_ENVIRONMENT_KEYS) {
      delete candidate[key];
      if (source?.[key] !== undefined) candidate[key] = source[key];
    }
  }
  for (const key of [
    "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
    "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
    "PAPERCLIP_AGENT_KEY_ID",
    "PAPERCLIP_AGENT_PUBLIC_KEY",
    "PAPERCLIP_AGENT_PRIVATE_KEY",
    "PAPERCLIP_AI_PROXY_BASE_URL",
    "PAPERCLIP_AI_PROXY_TOKEN",
    "PAPERCLIP_OPENROUTER_PROXY_URL",
    "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
    "OPENROUTER_API_KEY",
    ...OPENCODE_DIRECT_PROVIDER_API_KEY_ENV_KEYS,
  ]) {
    delete candidate[key];
    if (source?.[key] !== undefined) candidate[key] = source[key];
  }
  return { ...configuredEnvironment(source), ...githubCredentialEnvironment(source ?? {}), ...Object.fromEntries(
    Object.entries(candidate).filter(
      ([key, value]) =>
        typeof value === "string" &&
        (OPEN_CODE_RUNNER_ENVIRONMENT_KEYS.has(key) ||
          /^LC_[A-Z0-9_]{1,32}$/.test(key)),
    ),
  ) };
}

export function resolveSourceCodexHome(
  environment: NodeJS.ProcessEnv | undefined,
): string | null {
  const explicit = environment?.CODEX_HOME?.trim();
  if (explicit) return explicit;
  const home = environment?.HOME?.trim();
  return home ? resolve(home, ".codex") : null;
}

export function unwrapToolResponse(response: Record<string, unknown>, preserveEnvelope = false): {
  readonly __paperclipSemanticToolOutcome: true;
  readonly result: unknown;
  readonly isError: boolean;
} {
  const items = Array.isArray(response.contentItems)
    ? response.contentItems
    : [];
  const value = record(items[0]).text;
  let result: unknown = response;
  try {
    if (!preserveEnvelope && typeof value === "string") result = JSON.parse(value);
  } catch {
    result = response;
  }
  return {
    __paperclipSemanticToolOutcome: true as const,
    result,
    isError: response.success === false,
  };
}

/** Only a live session of an agent admitted for a control can enable it. */
export function parseAcpxTurnControlCapabilities(
  value: unknown,
  agent: unknown,
): NativeTurnControlCapabilities {
  const unsupported = { steering: false, queuedFollowUp: false };
  if (value === undefined) return unsupported;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("ACPX turn control capabilities are malformed");
  }
  const controls = value as Record<string, unknown>;
  if (Object.keys(controls).some(key => key !== "steering" && key !== "queuedFollowUp")
    || typeof controls.steering !== "boolean" || typeof controls.queuedFollowUp !== "boolean") {
    throw new Error("ACPX turn control capabilities are malformed");
  }
  return {
    steering: Boolean(controls.steering && GENERATED_ACPX_STEERING_AGENTS.includes(String(agent))),
    queuedFollowUp: Boolean(controls.queuedFollowUp && GENERATED_ACPX_QUEUED_FOLLOW_UP_AGENTS.includes(String(agent))),
  };
}

class DurablePrpCodexTransport implements CodexAppServerTransport {
  readonly #root: string;
  readonly #ownsRoot: boolean;
  readonly #queue = new NotificationQueue();
  readonly #startedAt = new Date().toISOString();
  readonly #evidence: CapabilityRunnerdProcessEvidence;
  #handler: CodexServerRequestHandler = async () => ({
    success: false,
    contentItems: [
      {
        type: "inputText",
        text: "No Paperclip control-plane tool handler is installed.",
      },
    ],
  });
  #handlerInstalled = false;
  readonly #terminalCallRefusals = new Map<string, string[]>();
  readonly #handlerReady: Promise<void>;
  #resolveHandlerReady!: () => void;
  #core: DurablePrpControlPlane | null = null;
  #handle: RunnerProcessHandle | null = null;
  /** The runnerd handle that exited on its own while the session was open. */
  #lostRunnerHandle: RunnerProcessHandle | null = null;
  /** The same loss, observed after close began but before close released the Runner. */
  #lostWhileClosing: { handle: RunnerProcessHandle; at: number } | null = null;
  #closeReleasedRunner = false;
  #adoptedRunnerMonitor: NodeJS.Timeout | null = null;
  #adoptedRunnerAuthenticated = false;
  #adoptedRunnerExitError: Error | null = null;
  /** Events are delivered only between session start and release, retirement, failure or close. */
  #pumpActive = false;
  #pumpWake: NodeJS.Immediate | null = null;
  #pumpRetry: NodeJS.Timeout | null = null;
  #stopFollowingCore: (() => void) | null = null;
  #eventSourceSeq = 0;
  #eventIdentity: DurableRecoveryIdentity | null = null;
  #sourceRecoveryIdentity: DurableRecoveryIdentity | null = null;
  // The event identity this transport's core started under while a later run
  // already owned the session (ordinary source recovery). The owner also moves
  // ahead during a live warm run attachment; that alone never makes the prior
  // run a source. Any later move of #eventIdentity ends source accounting.
  #retainedSourceIdentity: DurableRecoveryIdentity | null = null;
  #sourceAttachmentDeadline: number | null = null;
  #pendingWarmRecoveryCompletion: {
    transitionId: string;
    identity: DurableRecoveryIdentity;
  } | null = null;
  #warmRecoveryCompletionInFlight: Promise<void> | null = null;
  #deferredTurnStartEvents: DurableRecoveryCommittedEvent[] = [];
  #recoveryTurnBindingPending = false;
  #threadId = "";
  #observedProviderModel: string | undefined;
  #sessionId: string | null = null;
  #providerIdentity: Record<string, unknown> | null = null;
  #openingCommandId: string | null = null;
  #deferredRecoveryProbeUnqueued = false;
  #turnControls: NativeTurnControlCapabilities = { steering: false, queuedFollowUp: false };

  #attachmentDownloadSupport?: Promise<boolean>;
  #attachmentDownloadTail = Promise.resolve();

  downloadAttachment(grant: (turnId: string) => RunnerAttachmentDownloadGrant) {
    const pendingAttach = this.#attachmentOperation;
    const download = this.#attachmentDownloadTail.then(async () => {
      if (pendingAttach) await pendingAttach.catch(() => undefined);
      const turnId = this.#durableTurnId;
      return this.#downloadAttachment(turnId, grant);
    });
    this.#attachmentDownloadTail = download.then(() => undefined, () => undefined);
    return download;
  }

  async #downloadAttachment(turnId: string, grant: (turnId: string) => RunnerAttachmentDownloadGrant) {
    const core = this.#core;
    if (!turnId || this.#durableTurnId !== turnId || !core || (core.activeRunnerProtocolVersion() ?? 0) < 3) return null;
    this.#attachmentDownloadSupport ??= this.#commandResult("session.snapshot", {}, this.#waitNow() + 5_000, true)
      .then(result => result.attachmentDownloadVersion === 1);
    if (!await this.#attachmentDownloadSupport || this.#durableTurnId !== turnId) return null;
    const deadline = this.#waitNow() + 18_000;
    const started = await this.#commandResult("runner.attachment.download", {
      ...grant(turnId), turnId,
    }, deadline, true);
    const downloadId = started.downloadId;
    if (started.status !== "pending" || typeof downloadId !== "string") {
      throw new Error("runner_attachment_download_invalid_receipt");
    }
    let result: Record<string, unknown> = {};
    const attachmentPoll = createPollBackoff({ maxDelayMs: 50 });
    while (!this.#closed && this.#core === core && this.#durableTurnId === turnId && this.#waitNow() < deadline) {
      this.#throwIfFailed();
      this.#assertRunWorkAdmission("runner.attachment.download");
      const event = core.store.state.committedEvents.find(event => event.eventType === "runner.attachment.settled"
        && record(record(event.envelope.payload).payload).downloadId === downloadId);
      if (event) {
        result = record(record(event.envelope.payload).payload);
        break;
      }
      await waitPollDelay(attachmentPoll.nextDelayMs(deadline - this.#waitNow()));
    }
    const path = result.path;
    if (result.status !== "ready" || this.#durableTurnId !== turnId
      || typeof path !== "string" || path.length > 4096
      || !path.startsWith("/") || /[\x00-\x1f\x7f]/u.test(path)) {
      throw new Error("runner_attachment_download_invalid_path");
    }
    return path;
  }

  supportsTurnReasoning(): boolean {
    if (this.options.provider !== "opencode") return false;
    // Use the durable selected model on both fresh and recovered sessions.
    // Older states may retain the provider only in the preparation command.
    const state = this.#core?.store.state;
    const template = this.#runAttachTemplate ?? state?.runAttachTemplate
      ?? state?.commands.findLast(command =>
        (command.type === "run.prepare" || command.type === "run.attach")
        && record(command.payload).provider !== undefined,
      )?.payload;
    const model = record(record(template).provider).model;
    return typeof model === "string" && model.startsWith("openrouter/");
  }

  controllerAcceptedTurnId(): string | null {
    return controllerAcceptedTurnStartId(this.#core?.store.state.commands ?? [], {
      requireRequestedIdentity: this.options.provider === "acpx",
      runnerActiveTurnId: this.#snapshotActiveProviderTurnId,
    });
  }

  controllerAcceptedCompletedTurnId(): string | null {
    if (this.options.provider === "acpx") return null;
    const commands = this.#core?.store.state.commands ?? [];
    const latest = [...commands].map(command => command as unknown as Record<string, unknown>)
      .filter(command => command.type === "turn.start" && command.status === "completed").at(-1);
    const accepted = latest ? record(record(latest.result).result).providerTurnId : null;
    return typeof accepted === "string" && accepted.length > 0
      ? controllerAcceptedTurnStartId(commands, { requireRequestedIdentity: false, runnerActiveTurnId: accepted }) : null;
  }

  /** The active provider turn in the runner's latest authenticated session.snapshot. */
  #snapshotActiveProviderTurnId: string | null = null;

  turnControlCapabilities(): NativeTurnControlCapabilities | null {
    if (this.options.provider !== "acpx") return null;
    if (this.#closed || this.#failure) return { steering: false, queuedFollowUp: false };
    return { ...this.#turnControls };
  }
  #providerIdentityEventType:
    "harness.ready" | "session.started" | "session.resumed" | null = null;
  #checkpointProviderIdentityExpectation: {
    driverSessionId: string;
    providerSessionId: string;
    providerIdentity: Record<string, unknown> | null;
  } | null = null;
  #checkpointProviderIdentityConfirmed = false;
  #turnId = "";
  readonly #settledStoppedTurns = new Set<string>();
  readonly #deliveredProviderTurnStarts = new Set<string>();
  #turnStartResponsePending = false;
  #turnStartResponseSettled: Promise<void> = Promise.resolve();
  #turnStartResponseEpoch = 0;
  #observedTurnStartEpoch = 0;
  #expectedProviderTurnId: string | null = null;
  #turnStartAdmission: {
    settled: Promise<boolean>;
    resolve: (accepted: boolean) => void;
  } | null = null;
  #durableTurnId = "";
  #authorizedTools: Record<string, unknown> | null = null;
  #runAttachTemplate: Record<string, unknown> | null = null;
  #observedCredentialsRevision = 0;
  #cachedLivePreparedLaunch: {
    cacheKey: string;
    requirements: RunnerProviderLaunchRequirements;
    prepared: PreparedRunnerProviderLaunch;
  } | null = null;
  #lastPreparedRequirements: {
    identity: DurableRecoveryIdentity;
    requirements: RunnerProviderLaunchRequirements;
  } | null = null;
  #preparedWorkingDirectory: string | null = null;
  #closed = false;
  readonly #closedSignal: Promise<void>;
  #resolveClosedSignal!: () => void;
  #closePromise: Promise<void> | null = null;
  #closeTimings: CloseTimings = {};
  #retainUnsettledRemoteRunner = false;
  #consumptionFailure: SessionConsumptionFailureCause | null = null;
  #adoptedLivenessUnverifiedSince: number | null = null;
  #pendingCloseCheckpointRetry: CloseCheckpointRetry | null = null;
  #failedCloseCheckpoint: CloseCheckpointRetry | null = null;
  #shutdownSettled = false;
  #closeFinished = false;
  #probeRetirement: Promise<void> | null = null;
  readonly prepareConversationResume?: CodexAppServerTransport["prepareConversationResume"];
  #detachPromise: Promise<void> | null = null;
  #startupOperation: Promise<unknown> | null = null;
  #attachmentOperation: Promise<void> | null = null;
  #earlyClaim: { runId: string; operation: Promise<void> } | null = null;
  #releaseEpisode: {
    source: DurableRecoveryIdentity; confirmed: boolean; claimed?: boolean; adopted?: boolean;
    claimantRunId?: string; ticket?: string; ticketFlushed?: boolean; deadline?: number;
    parked?: { version: string; digest: string } | null;
    preClaimState?: ReturnType<DurablePrpControlPlane["capturePreClaimState"]>;
    claimAttempted?: boolean;
    claimRolledBack?: boolean;
  } | null = null;
  #relaunchedRunnerArtifact: { version: string; digest: string } | null = null;
  #startupDrainTimedOut = false;
  #controllerDetachedForRestart = false;
  #failure: Error | null = null;
  readonly #failureSignal: Promise<never>;
  #rejectFailureSignal!: (error: Error) => void;
  #runnerRecoveryInProgress = false;
  /** Controller commands journaled before this attempt queued any. */
  #carriedCommandCount: number | null = null;
  /** Each runner exit's carried-suspend classification, read once after exit. */
  readonly #carriedSuspendExits = new WeakMap<RunnerProcessHandle, Promise<boolean>>();
  #carriedSuspendRestartUsed = false;
  #lastRunnerRestoreAt: number | null = null;
  #unstableRunnerRestores = 0;
  #startupComplete = false;
  readonly #authorityRunId: () => string | undefined;
  #startupFailureCode = "native_runner_process_exited";
  #controlPlaneCheckpoint:
    ((settlement: "settled" | "unsettled") => Promise<void> | void) | null =
    null;
  #controlPlaneRelease: ((reason?: "detach") => Promise<void> | void) | null = null;
  /** Quiesce hooks of the registered routes that have not been released yet. */
  readonly #controlPlaneQuiesces = new Set<() => void>();
  #nextTraceDebugSequence = 1;
  #traceRehydrationSpoolOverflow = false;
  readonly #traceFrameIndex = new RunnerdTraceFrameIndex();
  /** Clock of the startup, recovery, or turn-start admission in progress, if any. */
  #admissionClock: RunnerStallLedger | null = null;
  #startupSteps: {
    begin(name: RunnerdStartupStep["name"]): void;
    /** Move on only from the named open step (later reconnects are not startup milestones). */
    advance(from: RunnerdStartupStep["name"], to: RunnerdStartupStep["name"]): void;
    end(): void;
  } | null = null;
  #pendingTraceRehydrations: PendingTraceRehydration[] = [];
  #pendingDriverTraceInterpretations: PendingDriverTraceInterpretation[] = [];
  #restoredRuntimeRequests: CodexRpcServerRequest[] = [];
  readonly #bridgedRuntimeInputs = new Map<string, { durableTurnId: string; permission?: boolean }>();

  constructor(readonly options: CapabilityRunnerdCodexTransportOptions) {
    this.#authorityRunId = options.recoveryLaunch ? () => {
      const owner = options.authorityRunId;
      if (typeof owner !== "string" || !owner.trim()) throw new Error("native_runner_recovery_launch_requirements_invalid");
      return owner;
    } : () => options.authorityRunId;
    if (options.recoveryLaunch) this.#authorityRunId();
    const requirements = options.recoveryLaunch?.requirements;
    if (options.recoveryLaunch && (!options.prepareLaunch || !options.resumeProviderSession?.driverSessionId
      || requirements?.schema !== "paperclip.runner.launch-requirements.v1"
      || requirements.provider !== (options.provider ?? "codex") || !options.prpIdentity
      || commandDigest(requirements.identity) !== commandDigest(options.prpIdentity))) {
      throw new Error("native_runner_recovery_launch_requirements_invalid");
    }
    if (options.adoptExistingRunner && options.authorizeRunnerAdoption && !options.prepareLaunch) {
      throw new Error("runner_adoption_authorization_requires_launch_preparation");
    }
    if (options.prepareLaunch && (!options.runnerProcessLauncher || !options.controlPlaneRegistration || !options.runnerArtifact)) {
      throw new Error("runner_launch_preparation_requires_process_owner_and_artifact");
    }
    resolveClaudeEffort(options.provider === "acpx" ? options.acpxAgent ?? "codex" : "", options.claudeEffort);
    resolveGrokEffort(options.provider === "acpx" ? options.acpxAgent ?? "codex" : "", options.grokEffort);
    resolveGrokDisableWebSearch(options.provider === "acpx" ? options.acpxAgent ?? "codex" : "", options.grokDisableWebSearch);
    resolvePiThinkingLevel(options.provider === "acpx" ? options.acpxAgent ?? "codex" : "", options.piThinkingLevel);
    if (options.acpxMode !== undefined && options.provider !== "acpx") {
      throw new Error("acpxMode requires the ACPX provider");
    }
    if (options.provider === "acpx") resolveAcpxProviderMode(options.acpxAgent ?? "codex", options.acpxMode);
    const normalizedEnvironment = normalizeTransportHomeEnvironment(options);
    if (normalizedEnvironment !== options.environment) {
      this.options = { ...options, environment: normalizedEnvironment };
    }
    if (options.adoptExistingRunner && !options.stateDirectory?.trim()) {
      throw new Error("native_adopted_runner_state_directory_required");
    }
    if (options.acpxCandidateAdmission !== undefined) {
      const candidate = options.acpxCandidateAdmission;
      if (options.provider !== "acpx") {
        throw new Error("ACPX candidate admission requires the exact ACPX provider");
      }
      const admitted = parseAcpxCandidateAdmission(candidate, { companyId: candidate.companyId, agent: options.acpxAgent ?? "", model: candidate.model });
      this.options = { ...this.options, acpxCandidateAdmission: Object.freeze(admitted), ...(candidate.agent === "antigravity" ? { providerRecoveryPolicy: "same_session_only" as const } : {}) };
      if (candidate.agent === "antigravity") this.prepareConversationResume = params => this.#prepareCandidateConversationResume(params);
      // A local grant names this host. A remote grant names the cloud pack's
      // only Antigravity target, linux-x64; the remote Runner checks that grant
      // again against its own host before it starts the provider.
      const remote = options.runnerFilesystemRoot !== undefined;
      if (candidate.agent === "antigravity" && (options.provider !== "acpx"
        || (remote ? admitted.platform !== "linux" || admitted.architecture !== "x64"
          : !isAntigravityNativeTarget(process.platform, process.arch) || admitted.platform !== process.platform || admitted.architecture !== process.arch
            || options.prepareLaunch || options.runnerProcessLauncher)
        || options.homeMode === "preconfigured" || options.lifecyclePolicy?.mode === "warm"
        || options.adoptExistingRunner || options.resumeActiveTurnId
        )) {
        throw new Error("ACPX candidate admission supports only a fresh isolated per-turn execution on its admitted platform");
      }
    }
    if (options.acpxCandidateAdmission?.agent === "antigravity" && options.resumeProviderSession) {
      const prior = options.resumeProviderSession;
      const identity = record(prior.providerIdentity);
      if (!prior.driverSessionId?.trim() || !prior.providerSessionId?.trim()
        || identity.kind !== "acpx" || identity.normalizedSessionId !== options.prpIdentity?.normalizedSessionId
        || identity.requestedModel !== options.acpxCandidateAdmission.model || identity.effectiveModel !== options.acpxCandidateAdmission.model
        || typeof identity.profileDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(identity.profileDigest)) {
        throw new Error("ACPX candidate continuation requires the exact retained native conversation identity");
      }
    }
    if (options.provider === "acpx" && options.acpxAgent !== undefined
      && ACPX_CAPABILITY_PROFILES[options.acpxAgent].qualification === "pending"
      && options.acpxCandidateProfile !== options.acpxAgent
      && !(options.acpxCandidateAdmission?.agent === options.acpxAgent)) {
      throw new Error("The candidate ACPX profile requires explicit evaluation opt-in");
    }
    this.#failureSignal = new Promise<never>((_resolve, reject) => {
      this.#rejectFailureSignal = reject;
    });
    this.#handlerReady = new Promise<void>(resolve => {
      this.#resolveHandlerReady = resolve;
    });
    this.#closedSignal = new Promise<void>(resolve => {
      this.#resolveClosedSignal = resolve;
    });
    // Failure is also observed by request/notification paths. Register an
    // internal handler so a process exit after the owner has closed the
    // session cannot become an unhandled process-level rejection.
    void this.#failureSignal.catch(() => undefined);
    this.#ownsRoot = options.stateDirectory === undefined;
    this.#turnId = options.resumeActiveTurnId ?? "";
    if (options.resumeActiveTurnId) this.#deliveredProviderTurnStarts.add(options.resumeActiveTurnId);
    this.#root =
      options.stateDirectory ??
      mkdtempSync(resolve(tmpdir(), "paperclip-runner-lab-prp-"));
    if (options.resumeDynamicTools !== undefined) {
      this.#authorizedTools = authorizedToolSetForProvider(options.provider, [
        ...options.resumeDynamicTools,
        ...codexSemanticToolSpecs(),
      ]);
    }
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#evidence = {
      runnerPid: null,
      runnerProcessGroupId: null,
      providerPid: null,
      providerProcessStartedAt: null,
      codexPid: null,
      codexProcessStartedAt: null,
      sidecarPid: null,
      sidecarProcessStartedAt: null,
      agentPid: null,
      agentProcessStartedAt: null,
      providerDriver: null,
      providerVersion: null,
      acpxAgent: null,
      agentServerVersion: null,
      agentRuntimeVersion: null,
      acpProtocolVersion: null,
      providerExecutionKind: null,
      providerService: null,
      runnerExited: false,
      runnerExitCode: null,
      runnerSignal: null,
      childEnvironmentKeys: Object.keys(
        options.provider === "acpx"
          ? createSanitizedAcpxSpawnInput(
              options.environment,
              options.acpxAgent ?? "codex",
            ).env
          : options.provider === "opencode"
            ? createSanitizedOpenCodeRunnerEnvironment(options.environment, options.inheritControllerNetworkSettings)
            : options.provider === "claude_managed"
              ? createSanitizedClaudeManagedEnvironment(options.environment)
              : options.provider === "aws_agentcore"
                ? createSanitizedAwsAgentCoreEnvironment(
                    options.environment,
                    resolve(this.#root, "codex-home"),
                  )
                : options.provider === "azure_foundry"
                  ? createSanitizedAzureFoundryEnvironment(
                      options.environment,
                      resolve(this.#root, "codex-home"),
                    )
                : createSanitizedCodexEnvironment(options.environment),
      ).sort(),
      diagnostics: ["lab transport selected authenticated durable PRP"],
    };
  }

  #assertRunWorkAdmission(commandType?: string): void {
    const held = this.#attachmentOperation !== null || (commandType !== undefined && this.#releaseEpisode !== null);
    if (this.options.releaseResume && held && (commandType === undefined || !isRunnerRecoveryMaintenanceCommand(commandType))) {
      throw new Error("native_runner_run_attachment_in_progress");
    }
  }

  #retainsSourceInputs(): boolean {
    const identity = this.#eventIdentity ?? this.options.prpIdentity;
    return this.#authorityRunId() !== undefined && identity !== undefined && identity !== null
      && this.#authorityRunId() !== identity.runId;
  }

  /** The source run whose committed events need recovery accounting, if any. */
  #sourceAccountingIdentity(): DurableRecoveryIdentity | undefined {
    if (this.#sourceRecoveryIdentity) return this.#sourceRecoveryIdentity;
    // A live warm attachment keeps this transport's prior run on ordinary
    // accounting. The executor drains that run's usage under the new owner.
    const retained = this.#retainedSourceIdentity;
    const identity = this.#eventIdentity ?? this.options.prpIdentity;
    if (!retained || !identity || !recoveryIdentityMatches(identity, retained) || !this.#retainsSourceInputs()) return undefined;
    return identity;
  }

  #captureRetainedSourceIdentity(): void {
    const identity = this.#eventIdentity ?? this.options.prpIdentity;
    this.#retainedSourceIdentity = identity && this.#retainsSourceInputs() ? structuredClone(identity) as DurableRecoveryIdentity : null;
  }

  evidence(): CapabilityRunnerdProcessEvidence {
    return structuredClone(this.#evidence);
  }

  /**
   * True only when this transport's startup failed before any provider
   * identity existed, its close has finished, and the runner process's exit
   * was observed (it suspended and exited, or close killed it and waited).
   * A runner that failed session.open cannot always suspend, and its
   * controller checkpoint can be refused for lack of a provider identity, so
   * neither is required. A remote same-run bootstrap retry may then launch a
   * new runner: the old one is gone, and its provider never opened a thread.
   */
  recoversForStop(): boolean {
    return this.options.recoveryPurpose === "stop_cleanup";
  }

  runnerExitConfirmed(): boolean {
    return this.#closeFinished && !this.#startupComplete
      && (this.#providerIdentity === null || this.#openingCommandUnanswered())
      && this.#evidence.runnerExited === true && this.#handle?.isExitConfirmed?.() !== false;
  }

  #openingCommandUnanswered(): boolean {
    return this.#openingCommandId !== null && (this.#deferredRecoveryProbeUnqueued || this.#core?.getCommand(this.#openingCommandId)?.status === "pending");
  }

  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.#closed) throw new Error("PRP Codex transport is closed");
    this.#throwIfFailed();
    if (!["initialize", "collaborationMode/list"].includes(method)) this.#assertRunWorkAdmission();
    if (this.#releaseEpisode && !(this.#releaseEpisode.claimed && ["initialize", "collaborationMode/list", "thread/read", "thread/resume", "thread/turns/list", "thread/items/list"].includes(method))) {
      throw new Error("native_runner_release_resume_pending");
    }
    const expectedThread = this.#threadId || this.options.resumeProviderSession?.driverSessionId;
    if (expectedThread && params.threadId !== undefined && params.threadId !== expectedThread
      && ["thread/read", "thread/resume", "thread/turns/list", "thread/items/list", "thread/goal/get"].includes(method)) {
      throw new Error("codex_history_identity_mismatch");
    }
    if (this.#sourceRecoveryIdentity && !["initialize", "collaborationMode/list"].includes(method)) {
      throw new Error("native_runner_source_attachment_pending");
    }
    if (
      this.#pendingWarmRecoveryCompletion !== null &&
      !["thread/read", "initialize", "collaborationMode/list"].includes(method)
    ) {
      throw new Error("native_runner_warm_transition_completion_pending");
    }
    if (method === "initialize") return { user: {} };
    if (method === "thread/start") return this.#trackStartup(() => this.#start(params));
    if (method === "collaborationMode/list") {
      // runnerd negotiates the real Codex preset or the provider-proxy-owned
      // planning contract during session.open. This transport-level mask
      // confirms that closed boundary; turn/start remains runner-managed and
      // never forwards this sentinel to the outer TypeScript driver.
      return this.options.provider === undefined ||
        this.options.provider === "codex" ||
        this.options.provider === "opencode" ||
        this.options.provider === "acpx"
        ? {
            data: [
              {
                name: "Plan",
                mode: "plan",
                model: "runner-managed",
                reasoning_effort: null,
              },
            ],
          }
        : { data: [] };
    }
    if (method === "turn/start") return this.#startTurn(params);
    if (method === "thread/compact/start") return this.#startTurn({ threadId: params.threadId, [COMPACTION_TURN]: true });
    if (method === "turn/steer") {
      const input = Array.isArray(params.input) ? params.input.map(record) : [];
      const text = input
        .map((item) => (typeof item.text === "string" ? item.text : ""))
        .join("\n");
      const expectedTurnId =
        typeof params.expectedTurnId === "string"
          ? params.expectedTurnId
          : this.#turnId;
      if (!text.trim()) throw new Error("turn/steer requires a message");
      if (params.mode !== undefined && params.mode !== "steer" && params.mode !== "follow_up") throw new Error("turn/steer mode is invalid");
      if (expectedTurnId !== this.#turnId)
        throw new Error("turn/steer named a stale turn");
      const correlationId =
        typeof params.correlationId === "string"
          ? params.correlationId
          : undefined;
      await this.#command(
        "turn.steer",
        {
          text,
          turnId: this.#durableTurnId,
          providerTurnId: expectedTurnId,
          ...(params.mode === "follow_up" ? { mode: "follow_up" } : {}),
          ...(correlationId ? { correlationId } : {}),
        },
        correlationId,
      );
      return {};
    }
    if (method === "turn/interrupt") {
      await this.#command("turn.interrupt", params);
      return {};
    }
    if (method === "thread/turns/list" || method === "thread/items/list") {
      if (params.threadId !== this.#threadId) throw new Error("codex_history_identity_mismatch");
      const snapshot = await this.request("thread/read", { threadId: this.#threadId, includeTurns: false });
      const turns = record(snapshot.thread).turns as Array<Record<string, unknown>>;
      let data: Array<Record<string, unknown>>;
      if (method === "thread/turns/list") {
        data = turns.map(turn => ({ ...turn, items: [], itemsView: "notLoaded" }));
      } else {
        if (!turns.some(turn => turn.id === params.turnId)) throw new Error("codex_history_unavailable: requested turn is outside the retained runner event window");
        const items = new Map<string, Record<string, unknown>>();
        let semanticResultItem: Record<string, unknown> | null = null;
        let observedTurn = "";
        let observedStart = false;
        for (const event of this.#core?.store.state.committedEvents ?? []) {
          if (event.envelope.runId !== this.#core?.store.state.identity.runId) continue;
          const payload = record(record(event.envelope.payload).payload);
          if (event.eventType === "turn.started") observedTurn = String(payload.providerTurnId ?? payload.turnId ?? record(payload.turn).id ?? "");
          if (event.eventType === "turn.started" && observedTurn === params.turnId) observedStart = true;
          if (event.eventType === "run.result.proposed" && observedTurn === params.turnId) {
            // Reconciliation can precede notification delivery. Recover the
            // runner's authoritative result with the exact retained turn,
            // rather than launching work again just to obtain a disposition.
            const id = `runner-result-${event.sourceSeq}`;
            const { isRunnerFallback, canonicalResult } = stripRunnerFallbackMarker(payload);
            semanticResultItem = {
              turnId: observedTurn,
              item: {
                id,
                type: "agentMessage",
                text: JSON.stringify(canonicalResult),
                ...(isRunnerFallback ? { [RUNNERD_SYNTHESIZED_FALLBACK]: true } : {}),
              },
            };
          }
          if (event.eventType !== "item.completed" || observedTurn !== params.turnId) continue;
          const item = record(rehydrateRunnerdItemNotification(payload, this.#threadId, observedTurn).item);
          if (typeof item.id === "string") items.set(item.id, { turnId: observedTurn, item });
        }
        if (!observedStart && !committedEventWindowComplete(this.#core?.store.state)) {
          throw new Error("codex_history_incomplete: requested turn start is outside the retained runner event window");
        }
        data = [...items.values()];
        // Runner authority wins over schema-shaped prose in an assistant item.
        if (semanticResultItem) data.push(semanticResultItem);
      }
      if (params.sortDirection === "desc") data.reverse();
      const offset = params.cursor == null ? 0 : Number(params.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.length) throw new Error("codex_history_invalid_cursor");
      const limit = typeof params.limit === "number" ? Math.max(1, Math.min(100, params.limit)) : 100;
      return { data: data.slice(offset, offset + limit), nextCursor: offset + limit < data.length ? String(offset + limit) : null };
    }
    if (method === "thread/read") {
      if (this.#core === null) {
        await this.#trackStartup(() => {
          this.#recoveryTurnBindingPending = true;
          return this.#resume();
        });
      }
      // Ask the authenticated runner for its live provider snapshot rather
      // than reading its filesystem. This both supports remote process owners
      // and proves any identity restored after PRP event compaction before the
      // checkpoint-backed thread is exposed to the driver.
      const restoreRuntimeRequests = this.#recoveryTurnBindingPending
        && this.options.adoptExistingRunner !== undefined && this.options.provider === "acpx"
        && this.#releaseEpisode === null;
      const snapshot = await this.#commandResult("session.snapshot", restoreRuntimeRequests
        ? { includePendingRuntimeRequests: true } : {});
      this.#confirmCheckpointProviderIdentity(
        snapshot,
        "authenticated session.snapshot",
      );
      const activeProviderTurnId =
        typeof snapshot.activeProviderTurnId === "string" &&
        snapshot.activeProviderTurnId.length > 0
          ? snapshot.activeProviderTurnId
          : null;
      if (activeProviderTurnId !== null && this.#recoveryTurnBindingPending) await this.#awaitSnapshotTurnStart(activeProviderTurnId);
      this.#snapshotActiveProviderTurnId = activeProviderTurnId;
      if (activeProviderTurnId !== null) this.#turnId = activeProviderTurnId;
      const recoveredTurns: Array<Record<string, unknown>> =
        activeProviderTurnId === null
          ? []
          : [{ id: activeProviderTurnId, status: "inProgress" }];
      if (activeProviderTurnId === null && this.#turnId.length > 0) {
        const recoveryDeadline = Date.now() + 5_000;
        let terminal: RunnerdRecoveredTurnTerminal | null = null;
        while (Date.now() < recoveryDeadline) {
          this.#throwIfFailed();
          this.#pumpEvents();
          terminal = this.#core ? runnerdTurnOutcome(this.#core.store.state, this.#turnId)?.terminal ?? null : null;
          if (terminal !== null) break;
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        if (terminal !== null) {
          if (this.#recoveryTurnBindingPending) this.#settledStoppedTurns.add(this.#turnId);
          recoveredTurns.push({ id: this.#turnId, ...terminal });
        }
      }
      if (restoreRuntimeRequests && activeProviderTurnId !== null) {
        this.#restoredRuntimeRequests = liveAcpxRuntimeRequests(snapshot, this.#threadId, activeProviderTurnId, this.#durableTurnId);
        for (const request of this.#restoredRuntimeRequests) {
          this.#bridgedRuntimeInputs.set(String(request.id), {
            durableTurnId: this.#durableTurnId,
            permission: request.method === "session/request_permission",
          });
        }
      }
      // A controller can lose the checkpoint after a continuation is accepted.
      // Keep its prior terminal as the history anchor, so driver recovery can
      // adopt the later accepted turn instead of submitting it again. Items
      // remain lazy and fail closed if their start left the retained window.
      const priorTerminals = runnerdPriorTurnTerminals(
        this.#core?.store.state.committedEvents ?? [], this.#core?.store.state.identity.runId, this.#turnId);
      recoveredTurns.unshift(...priorTerminals.values());
      this.#recoveryTurnBindingPending = false;
      this.#pumpEvents();
      const prepared = this.#preparedThreadWorkingDirectory();
      if (prepared.cwd !== undefined && typeof snapshot.cwd === "string"
        && snapshot.cwd.length > 0 && snapshot.cwd !== prepared.cwd) {
        throw new Error("runner_prepared_launch_working_directory_mismatch");
      }
      return {
        thread: {
          id: this.#threadId,
          sessionId: this.#sessionId,
          ...(this.#providerIdentity === null
            ? {}
            : { providerIdentity: structuredClone(this.#providerIdentity) }),
          // Some providers omit cwd from their snapshot. A prepared launch
          // supplies it; never fall back to a controller-local directory.
          cwd: prepared.cwd ?? (
            typeof snapshot.cwd === "string" && snapshot.cwd.length > 0
              ? snapshot.cwd
              : (this.options.environment?.PAPERCLIP_WORKSPACE_CWD ??
                this.options.runnerFilesystemRoot ??
                tmpdir())),
          turns: recoveredTurns,
        },
      };
    }
    if (method === "thread/goal/get") {
      const result = await this.#commandResult("session.goal.get", params);
      return {
        goal: appServerThreadGoal(result.goal, this.#threadId),
      };
    }
    if (method === "thread/goal/set") {
      const result = await this.#commandResult("session.goal.set", params);
      const snapshot = record(result.snapshot);
      return {
        goal: appServerThreadGoal(
          snapshot.goal ?? result.goal,
          this.#threadId,
        ),
      };
    }
    if (method === "thread/goal/clear") {
      await this.#commandResult("session.goal.clear", params);
      return {};
    }
    if (method === "session/budget/increase") {
      await this.#command("session.budget.increase", params);
      return {};
    }
    if (method === "session/destroy") {
      await this.#command("session.destroy", params);
      return {};
    }
    if (method === "thread/resume") {
      if (
        this.#checkpointProviderIdentityExpectation !== null &&
        !this.#checkpointProviderIdentityConfirmed
      ) {
        const snapshot = await this.#commandResult("session.snapshot", {});
        this.#confirmCheckpointProviderIdentity(
          snapshot,
          "authenticated session.snapshot",
        );
      }
      return {
        ...this.#preparedThreadWorkingDirectory(),
        thread: {
          id: this.#threadId,
          sessionId: this.#sessionId,
          ...(this.#providerIdentity === null
            ? {}
            : { providerIdentity: structuredClone(this.#providerIdentity) }),
        },
      };
    }
    throw new Error(
      `PRP Codex transport does not expose provider method ${method}`,
    );
  }

  async #awaitSnapshotTurnStart(activeTurnId: string): Promise<void> {
    const core = this.#core;
    if (core === null) return;
    const turnStarts = createRunnerdTurnStartCursor(core.store.state.identity.runId, activeTurnId, this.#turnId);
    const stallMs = this.options.snapshotTurnStartStallMs ?? RUNNER_ANSWERED_RESULT_STALL_MS;
    const clock = this.#admissionClock ?? new RunnerStallLedger();
    const lastDeadline = clock.now() + stallMs + RUNNER_REPLAY_PROGRESS_MAX_EXTENSION_MS;
    let progressAt = core.committedEventProgressAt(), stalledSince = clock.now();
    while (this.#core === core && turnStarts.behind(core.store.state.committedEvents)
      && this.#deferredTurnStartEvents.length < MAX_NOTIFICATION_COUNT / 2) {
      this.#throwIfFailed();
      if (this.#closed) throw new Error("runnerd transport closed while replaying Runner events");
      const now = clock.now(), latestProgressAt = core.committedEventProgressAt();
      if (latestProgressAt !== progressAt) [progressAt, stalledSince] = [latestProgressAt, now];
      const remainingMs = Math.min(stalledSince + stallMs, lastDeadline) - now;
      if (remainingMs <= 0) return;
      await this.#waitForStateChange(Math.min(remainingMs, 250));
    }
  }

  notify(_method: string, _params?: Record<string, unknown>): void {}

  notifications(): AsyncIterable<CodexRpcNotification> {
    return this.#queue;
  }

  takeRestoredRuntimeRequests(): CodexRpcServerRequest[] {
    this.#throwIfFailed();
    if (this.#retainsSourceInputs()) return [];
    const requests = this.#restoredRuntimeRequests;
    this.#restoredRuntimeRequests = [];
    return requests.filter(request => this.#bridgedRuntimeInputs.has(String(request.id))
      && request.params.threadId === this.#threadId && request.params.turnId === this.#turnId);
  }

  setServerRequestHandler(handler: CodexServerRequestHandler): void {
    this.#handler = handler;
    this.#handlerInstalled = true;
    this.#resolveHandlerReady();
    this.#recoverPendingSemanticInputsWhenReady();
  }

  #recoverPendingSemanticInputsWhenReady(atAttach = false): void {
    if (!this.#retainsSourceInputs() && this.options.recoveryPurpose !== "stop_cleanup"
      && (atAttach || (this.#startupComplete && this.#handlerInstalled))
      && this.#sourceRecoveryIdentity === null && this.#pendingWarmRecoveryCompletion === null) {
      void Promise.resolve().then(() => this.#core?.recoverPendingSemanticInputs())
        .catch(error => this.#failTransport(error instanceof Error ? error : new Error(String(error))));
    }
  }

  async #awaitWarmRunAttachmentReady(): Promise<void> {
    // Remote runner ingress already has a bounded reconnect budget. Reuse the
    // same budget here so a transient tunnel reconnect cannot trip the shorter
    // generic command timeout and replace an otherwise healthy warm runner.
    const reconnectGraceMs = Math.min(this.options.runnerReconnectGraceMs ?? 5_000,
      this.#sourceAttachmentDeadline === null ? Infinity : Math.max(0, this.#sourceAttachmentDeadline - Date.now()));
    await waitForWarmAttachmentReadiness({
      graceMs: Math.max(reconnectGraceMs, Math.min(WARM_PROVIDER_PREPARATION_GRACE_MS,
        this.#sourceAttachmentDeadline === null ? Infinity : Math.max(0, this.#sourceAttachmentDeadline - Date.now()))),
      confirmationGraceMs: this.#sourceAttachmentDeadline === null ? reconnectGraceMs : 0,
      waitForConnection: (deadline) => this.#awaitWarmRunnerConnection(Math.min(deadline, Date.now() + reconnectGraceMs)),
      snapshot: (deadline) => this.#commandResult(
        "session.snapshot",
        {
          quiesceForWarmAttach: true,
        },
        deadline,
        true,
      ),
      onBlocked: (blockers) => this.#diagnostic(`warm attachment awaiting quiescence: ${JSON.stringify(blockers)}`),
    });
  }

  async #raceStartupOpen<T>(operation: Promise<T>): Promise<T> {
    this.#assertStartupOpen();
    const value = await Promise.race([
      operation,
      this.#failureSignal,
      this.#closedSignal.then(() => {
        this.#assertStartupOpen();
        throw new Error("runnerd transport closed during startup");
      }),
    ]);
    this.#assertStartupOpen();
    return value;
  }

  async #awaitWarmRunnerConnection(deadline: number): Promise<void> {
    const core = this.#core;
    if (core === null) throw new Error("native_runner_authority_unavailable");
    let reportedReconnectWait = false;
    const reconnectPoll = createPollBackoff({ maxDelayMs: 25 });
    const exitProbe = { nextAdoptedProbeAt: Date.now() + 250 };
    while (Date.now() < deadline) {
      this.#assertStartupOpen();
      this.#throwIfFailed();
      const connectionCount = core.activeRunnerConnectionCount();
      if (connectionCount === 1) {
        if (reportedReconnectWait) {
          this.#diagnostic(
            "warm runner re-authenticated before authority rotation",
          );
        }
        return;
      }
      if (connectionCount > 1) {
        throw new Error(
          `native_runner_warm_attachment_ambiguous: expected one authenticated runner, found ${connectionCount}`,
        );
      }
      if (!reportedReconnectWait) {
        reportedReconnectWait = true;
        this.#diagnostic(
          "warm runner connection interrupted; waiting for re-authentication before authority rotation",
        );
      }
      if (await this.#runnerHasExitedDuringWait(exitProbe)) {
        throw new Error(
          "native_runner_warm_attachment_runner_exited: runner exited before authority rotation",
        );
      }
      await waitPollDelay(reconnectPoll.nextDelayMs(deadline - Date.now()), [this.#closedSignal, this.#failureSignal]);
    }
    this.#assertStartupOpen();
    throw new Error(
      `provider_transport_failed: warm runner did not re-authenticate within ${this.options.runnerReconnectGraceMs ?? 5_000}ms`,
    );
  }

  async #registerControlPlane(
    core: DurablePrpControlPlane,
    identity?: DurableRecoveryIdentity,
  ): Promise<ControlPlaneRegistration> {
    const registration = await this.options.controlPlaneRegistration!(core, identity);
    const quiesce = registration.quiesce;
    if (!quiesce) return registration;
    this.#controlPlaneQuiesces.add(quiesce);
    // Copy descriptors so a registration's getters (such as a lazily created
    // route's failure) stay live; only release changes.
    const release = registration.release;
    return Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(registration),
      release: {
        enumerable: true,
        value: (reason?: "detach") => {
          this.#controlPlaneQuiesces.delete(quiesce);
          return release.call(registration, reason);
        },
      },
    }) as ControlPlaneRegistration;
  }

  /** The Runner's exit is committed: its routes' drops are no longer transport loss. */
  #quiesceControlPlaneRoutes(): void {
    const routes = [...this.#controlPlaneQuiesces];
    this.#controlPlaneQuiesces.clear();
    for (const quiesce of routes) {
      try {
        quiesce();
      } catch (error) {
        this.#diagnostic(`control-plane route quiesce failed: ${String(error)}`);
      }
    }
  }

  #quietReleasedRunner(): void {
    this.#stopPump();
    if (this.#adoptedRunnerMonitor !== null) clearInterval(this.#adoptedRunnerMonitor);
    this.#adoptedRunnerMonitor = null;
  }

  async #releaseSettledRunner(): Promise<DurableRecoveryIdentity | false> {
    const pair = this.options.releaseResume;
    const core = this.#core;
    if (!pair || this.options.lifecyclePolicy?.mode !== "warm") return false;
    this.#assertStartupOpen();
    this.#throwIfFailed();
    if (!core || !this.#startupComplete) throw new Error("native_runner_release_unavailable");
    if (!this.#controlPlaneCheckpoint) return false;
    if (!this.#releaseEpisode) {
      const knownBusy = () => {
        const events = core.store.state.committedEvents;
        const goalEvent = events.findLast(event => event.eventType === "session.goal.updated" || event.eventType === "session.goal.cleared"
          || event.eventType === "session.goal.snapshot");
        const goalPayload = record(record(goalEvent?.envelope.payload).payload), goal = record(goalPayload.goal);
        return this.#turnStartResponsePending || this.#bridgedRuntimeInputs.size > 0
          || !core.semanticToolResultsSettled() || providerTurnIsActiveFromCommittedEvents(events)
          || goalPayload.workingNow === true
          || (goalEvent?.eventType !== "session.goal.cleared" && (goal.status === "active" || goal.workingNow === true));
      };
      if (knownBusy() || !await this.#drainSettledProviderEventsBeforeSuspend() || knownBusy()) return false;
      if (core.store.state.commands.some(command => command.status === "pending")) return false;
      await core.flushCheckpoint();
      this.#assertStartupOpen();
      this.#cachedLivePreparedLaunch = null;
      this.#releaseEpisode = { source: structuredClone(core.store.state.identity), confirmed: false };
    }
    const episode = this.#releaseEpisode;
    if (episode.ticket || !recoveryIdentityMatches(episode.source, core.store.state.identity)) {
      throw new Error("native_runner_release_identity_conflict");
    }
    this.#quietReleasedRunner();
    if (!episode.confirmed) {
      await pair.release(episode.source);
      this.#assertStartupOpen();
      core.disconnectActiveRunner();
      episode.confirmed = true;
    }
    return structuredClone(episode.source);
  }

  release(): Promise<DurableRecoveryIdentity | false> {
    if (this.#attachmentOperation) return Promise.reject(new Error("native_runner_run_attachment_in_progress"));
    const operation = Promise.resolve().then(() => this.#releaseSettledRunner());
    const pending = operation.then(() => {});
    this.#attachmentOperation = pending;
    void pending.catch(() => undefined);
    return operation.finally(() => { if (this.#attachmentOperation === pending) this.#attachmentOperation = null; });
  }

  retireReleasedController(): Promise<{ source: DurableRecoveryIdentity; runner: { version: string; digest: string } } | null> {
    const episode = this.#releaseEpisode;
    if (this.#detachPromise || this.#closePromise || this.#closed || this.#attachmentOperation !== null
      || !episode?.confirmed || episode.claimed || episode.ticket !== undefined || !this.#core
      || !recoveryIdentityMatches(episode.source, this.#core.store.state.identity)) return Promise.resolve(null);
    const source = structuredClone(episode.source);
    const runner = this.#core.expectedRunner();
    const operation = (async () => {
      const deadline = Date.now() + this.#effectiveCloseGraceMs();
      this.#controllerDetachedForRestart = true;
      this.#closed = true;
      this.#resolveClosedSignal();
      this.#turnStartAdmission?.resolve(false);
      this.#controlPlaneCheckpoint = null;
      await this.#retireControllerForRecovery(deadline, "keep_task");
      this.#handle = null;
      this.#diagnostic("released controller retired; the host keeps the stopped runner's task");
    })();
    this.#detachPromise = operation;
    return operation.then(() => ({ source, runner }));
  }

  async #claimReleasedRunner(claimantRunId: string): Promise<void> {
    const episode = this.#releaseEpisode;
    const pair = this.options.releaseResume;
    const core = this.#core;
    if (!episode || !episode.confirmed || !pair || !core || !recoveryIdentityMatches(episode.source, core.store.state.identity)
      || !claimantRunId || claimantRunId === episode.source.runId
      || (episode.claimantRunId && episode.claimantRunId !== claimantRunId)) {
      throw new Error("native_runner_resume_identity_conflict");
    }
    episode.claimantRunId = claimantRunId;
    episode.deadline ??= Date.now() + RUNNER_BOOTSTRAP_TICKET_TTL_MS;
    if (episode.claimed) return;
    episode.claimAttempted = true;
    episode.claimRolledBack = false;
    if (episode.ticket === undefined && episode.preClaimState === undefined) {
      episode.preClaimState = core.capturePreClaimState();
    }
    const rollbackUnavailableClaim = async () => {
      const issuedTicket = episode.ticket;
      const snapshot = episode.preClaimState;
      if (snapshot !== undefined && core.restoreUnclaimedPreClaimState(snapshot, issuedTicket)) {
        episode.claimRolledBack = true;
        if (episode.adopted) {
          core.suppressExternalMarkerWrite();
        }
        episode.ticket = undefined;
        episode.ticketFlushed = false;
        episode.claimantRunId = undefined;
        episode.preClaimState = undefined;
        await Promise.race([core.flushCheckpoint(), deadline, closed]).catch(() => undefined);
      }
    };
    const expired = new Error("native_runner_resume_reconciliation_expired");
    let lastError: unknown;
    let attempts = 0;
    const assertPending = () => {
      this.#assertStartupOpen();
      if (Date.now() >= episode.deadline!) throw expired;
    };
    assertPending();
    let deadlineTimer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => reject(expired), episode.deadline! - Date.now());
      deadlineTimer.unref?.();
    });
    const closed = this.#closedSignal.then(() => { throw new Error("runnerd transport closed during provider startup"); });
    void closed.catch(() => undefined);
    const retryPoll = createPollBackoff({ stepsMs: [5, 10, 25, 50, 100, 250] });
    try {
      while (!episode.claimed) {
        assertPending();
        attempts += 1;
        let outcome: "resumed" | "unavailable" | undefined;
        let relaunched: { version: string; digest: string } | undefined;
        try {
          if (!episode.ticket) {
            episode.ticket = core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
          }
          if (!episode.ticketFlushed) {
            await Promise.race([core.flushCheckpoint(), deadline, closed]);
            assertPending();
            episode.ticketFlushed = true;
          }
          assertPending();
          const result = await Promise.race([pair.resume(episode.source, episode.ticket), deadline, closed]);
          outcome = typeof result === "string" ? result : result.outcome;
          relaunched = typeof result === "string" ? undefined : result.runner;
        } catch (error) {
          // A generic RPC error cannot prove refusal. Keep this exact pending claim quiet.
          if (error !== expired && !this.#closed) lastError = error;
          assertPending();
          if (error === expired) throw error;
          await waitPollDelay(retryPoll.nextDelayMs(episode.deadline! - Date.now()), [deadline, closed]);
          continue;
        }
        assertPending();
        if (outcome === "unavailable") {
          await rollbackUnavailableClaim();
          throw new Error("native_runner_reuse_unavailable");
        }
        if (relaunched) {
          try {
            core.acceptRelaunchedRunner(episode.ticket!, relaunched, episode.parked);
            this.#relaunchedRunnerArtifact = structuredClone(relaunched);
            await Promise.race([core.flushCheckpoint(), deadline, closed]);
          } catch (error) {
            if (error instanceof Error && error.message === "native_runner_relaunched_build_unaccepted") {
              await rollbackUnavailableClaim();
              throw new Error("native_runner_reuse_unavailable");
            }
            if (error !== expired && !this.#closed) lastError = error;
            assertPending();
            if (error === expired) throw error;
            await waitPollDelay(retryPoll.nextDelayMs(episode.deadline! - Date.now()), [deadline, closed]);
            continue;
          }
        }
        episode.claimed = true;
        episode.preClaimState = undefined;
      }
    } catch (error) {
      if (error === expired && lastError !== undefined) {
        const detail = redactProviderDiagnostic(
          lastError instanceof Error ? lastError.message : String(lastError),
        ).replace(/\s+/g, " ").trim();
        this.#diagnostic(
          `released runner claim expired after ${attempts} attempt(s): ${detail}`,
        );
        throw new Error("native_runner_resume_reconciliation_expired", { cause: lastError });
      }
      throw error;
    } finally {
      clearTimeout(deadlineTimer!);
    }
  }

  async #resumeReleasedRunner(claimantRunId: string): Promise<void> {
    await this.#claimReleasedRunner(claimantRunId);
    const core = this.#core!;
    if (core.activeRunnerConnectionCount() !== 1) {
      const registration = this.options.controlPlaneRegistration
        ? await this.#registerControlPlane(core, this.#releaseEpisode!.source) : undefined;
      try {
        this.#assertStartupOpen();
        if (!registration?.checkpoint) throw new Error("native_runner_released_cleanup_unavailable");
      } catch (error) {
        await Promise.resolve().then(() => registration?.release()).catch(() => undefined);
        throw error;
      }
      this.#controlPlaneCheckpoint = registration.checkpoint;
      this.#controlPlaneRelease = registration?.release ?? null;
      await registration?.activate?.();
      await this.#awaitRegistrationReady(registration?.ready);
      this.#assertStartupOpen();
    }
    if (!this.#pumpActive) this.#startPump();
    if (this.options.adoptExistingRunner && this.#adoptedRunnerMonitor === null) this.#watchAdoptedRunner(this.options.adoptExistingRunner);
  }

  beginRunAttachment(input: { runId: string }): boolean {
    if (this.#attachmentOperation !== null || !this.#releaseEpisode?.confirmed || this.#releaseEpisode.claimed || !input.runId) return false;
    try {
      this.#assertStartupOpen();
      this.#assertRunAttachmentAdmission();
    } catch {
      return false;
    }
    const operation = this.#claimReleasedRunner(input.runId);
    void operation.catch(() => undefined);
    this.#attachmentOperation = operation;
    this.#earlyClaim = { runId: input.runId, operation };
    return true;
  }

  attachRun(input: {
    runId: string;
    turnId: string;
    itemId: string;
    currentRunGrant?: NativeRunRuntimeGrant;
    completionContract?: { revision: string; criterionIds: readonly string[] };
  }): Promise<void> {
    const earlyClaim = this.#earlyClaim !== null && this.#earlyClaim.runId === input.runId ? this.#earlyClaim.operation : undefined;
    if (this.#attachmentOperation !== null && earlyClaim === undefined) {
      return Promise.reject(new Error("native_runner_run_attachment_in_progress"));
    }
    this.#earlyClaim = null;
    const operation = Promise.resolve().then(() => {
      this.#assertStartupOpen();
      return this.#attachRun(input, earlyClaim);
    }).finally(() => { this.#attachmentOperation = null; });
    this.#attachmentOperation = operation;
    return operation;
  }

  async #attachRun(input: {
    runId: string;
    turnId: string;
    itemId: string;
    currentRunGrant?: NativeRunRuntimeGrant;
    completionContract?: { revision: string; criterionIds: readonly string[] };
  }, earlyClaim?: Promise<void>): Promise<void> {
    const previous = record(this.#runAttachTemplate?.provider).runtimeContext;
    const current = input.currentRunGrant?.runtimeContext;
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.attach", () => this.#attachRunWork(input, earlyClaim),
      previous === undefined ? undefined : {contextReused:current === undefined || controllerCommandDigest(current) === controllerCommandDigest(previous)}) : this.#attachRunWork(input, earlyClaim);
  }

  #assertRunAttachmentAdmission(): { core: DurablePrpControlPlane; retainingSource: boolean } {
    if (this.#pendingWarmRecoveryCompletion !== null) {
      throw new Error("native_runner_warm_transition_completion_pending");
    }
    const retainingSource = this.#retainsSourceInputs();
    const core = this.#core;
    if (!core || !this.#startupComplete) {
      throw new Error("native_runner_prp_run_rotation_unavailable");
    }
    if (retainingSource && this.#bridgedRuntimeInputs.size > 0) {
      throw new NativeRunnerSourceReconciliationRequiredError("runtime");
    }
    return { core, retainingSource };
  }

  #hasSettledCompletedTurnOnCurrentRun(core: DurablePrpControlPlane): boolean {
    const currentRunId = core.store.state.identity.runId;
    const events = core.store.state.committedEvents;
    const hasCompletedTurnForCurrentRun = events.some(
      (event) =>
        event.envelope.runId === currentRunId &&
        (event.eventType === "turn.completed" || event.eventType === "run.terminal"),
    );
    if (!hasCompletedTurnForCurrentRun) return false;
    const goalEvent = events.findLast(
      (event) =>
        event.eventType === "session.goal.updated" ||
        event.eventType === "session.goal.cleared" ||
        event.eventType === "session.goal.snapshot",
    );
    const goalPayload = record(record(goalEvent?.envelope.payload).payload);
    const goal = record(goalPayload.goal);
    const goalActive =
      goalPayload.workingNow === true ||
      (goalEvent?.eventType !== "session.goal.cleared" &&
        (goal.status === "active" || goal.workingNow === true));
    return (
      !this.#turnStartResponsePending &&
      this.#bridgedRuntimeInputs.size === 0 &&
      !providerTurnIsActiveFromCommittedEvents(events) &&
      !goalActive
    );
  }

  #isSourceRecoveryReconciliation(targetRunId?: string): boolean {
    if (
      this.#sourceRecoveryIdentity !== null ||
      this.#retainedSourceIdentity !== null ||
      this.#sourceAttachmentDeadline !== null
    ) {
      return true;
    }
    const authorityRunId = this.#authorityRunId();
    if (targetRunId !== undefined && authorityRunId !== undefined && authorityRunId !== targetRunId) {
      return true;
    }
    return false;
  }

  #isLiveWarmStreamVerifiedQuiescent(core: DurablePrpControlPlane, targetRunId?: string): boolean {
    if (
      this.#closed ||
      this.#failure !== null ||
      this.#isSourceRecoveryReconciliation(targetRunId) ||
      this.#releaseEpisode !== null ||
      this.#sourceAttachmentDeadline !== null ||
      this.#pendingWarmRecoveryCompletion !== null
    ) {
      return false;
    }
    return (
      core.isLiveConnectionVerifiedQuiescentForWarmAttach() &&
      this.#hasSettledCompletedTurnOnCurrentRun(core)
    );
  }

  #transportLaunchEnvironmentDigest(): string {
    return controllerCommandDigest({
      runnerArtifact: this.#relaunchedRunnerArtifact ?? this.options.runnerArtifact ?? null,
      runnerBinary: this.options.runnerBinary ?? null,
      homeMode: this.options.homeMode ?? null,
      runnerFilesystemRoot: this.options.runnerFilesystemRoot ?? null,
      externallySandboxed: this.options.externallySandboxed === true,
      acpxRuntimeDirectory: this.options.acpxRuntimeDirectory ?? null,
      harnessStateDirectory: this.options.harnessStateDirectory ?? null,
      codexCommand: this.options.codexCommand ?? null,
      codexArgs: this.options.codexArgs ?? null,
      providerNodeCommand: this.options.providerNodeCommand ?? null,
      providerNodeCommandSha256: this.options.providerNodeCommandSha256 ?? null,
      opencodeCommand: this.options.opencodeCommand ?? null,
      opencodeCommandSha256: this.options.opencodeCommandSha256 ?? null,
      opencodeProxyPath: this.options.opencodeProxyPath ?? null,
      opencodeProxySha256: this.options.opencodeProxySha256 ?? null,
      acpxSidecarPath: this.options.acpxSidecarPath ?? null,
      acpxCandidateAdmission: this.options.acpxCandidateAdmission ?? null,
      environment: this.options.environment ?? null,
      observedCredentialsRevision: this.#observedCredentialsRevision,
    });
  }

  #livePreparedLaunchCacheKey(requirements: RunnerProviderLaunchRequirements): string {
    return `${runnerLaunchPreparationDigest(requirements)}:${this.#transportLaunchEnvironmentDigest()}`;
  }

  #cacheLivePreparedLaunch(
    requirements: RunnerProviderLaunchRequirements,
    prepared: PreparedRunnerProviderLaunch,
  ): void {
    this.#cachedLivePreparedLaunch = {
      cacheKey: this.#livePreparedLaunchCacheKey(requirements),
      requirements: structuredClone(requirements),
      prepared: structuredClone(prepared),
    };
    this.#lastPreparedRequirements = {
      identity: structuredClone(requirements.identity),
      requirements: structuredClone(requirements),
    };
  }

  #retargetCachedPreparedLaunch(
    requirements: RunnerProviderLaunchRequirements,
  ): PreparedRunnerProviderLaunch | null {
    const cached = this.#cachedLivePreparedLaunch;
    if (!cached || cached.cacheKey !== this.#livePreparedLaunchCacheKey(requirements)) {
      return null;
    }
    try {
      return retargetPreparedRunnerProviderLaunch(cached.prepared, requirements);
    } catch {
      return null;
    }
  }

  async #attachRunWork(input: {
    runId: string;
    turnId: string;
    itemId: string;
    currentRunGrant?: NativeRunRuntimeGrant;
    completionContract?: { revision: string; criterionIds: readonly string[] };
  }, earlyClaim?: Promise<void>): Promise<void> {
    const { core, retainingSource } = this.#assertRunAttachmentAdmission();
    if (earlyClaim) {
      await earlyClaim;
      if (this.#releaseEpisode && Date.now() >= this.#releaseEpisode.deadline!) {
        throw new Error("native_runner_resume_reconciliation_expired");
      }
    }
    const measureAttachStep = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      this.options.measureOperation ? this.options.measureOperation(name, fn) : fn();
    const isSourceReconciliation = this.#isSourceRecoveryReconciliation(input.runId);
    const usedQuiescentReadinessFastPath =
      !isSourceReconciliation && !this.#releaseEpisode && this.#isLiveWarmStreamVerifiedQuiescent(core, input.runId);
    const runReadinessCheck = () =>
      usedQuiescentReadinessFastPath
        ? Promise.resolve()
        : this.#awaitWarmRunAttachmentReady();
    const canOverlapReadinessWithRegistration =
      !retainingSource && !this.#releaseEpisode && !this.options.prepareLaunch && !usedQuiescentReadinessFastPath && Boolean(this.options.controlPlaneRegistration);
    let overlappedRegistration: ControlPlaneRegistration | null = null;
    if (!canOverlapReadinessWithRegistration) {
      if (this.#releaseEpisode) await this.#resumeReleasedRunner(input.runId);
      await measureAttachStep("runner.attach.readiness", runReadinessCheck);
      if (retainingSource && !core.semanticToolResultsSettled()) await this.#settleOrphanedSourceToolInputs(core);
      if (retainingSource && !core.semanticToolResultsSettled()) {
        throw new NativeRunnerSourceReconciliationRequiredError("semantic");
      }
    }
    this.#assertStartupOpen();
    const currentRunGrant = input.currentRunGrant
      ? projectCopilotRunGrant(input.currentRunGrant, this.options.runnerFilesystemRoot)
      : undefined;
    if (this.options.provider === "acpx" && this.options.acpxAgent === "copilot" && !currentRunGrant) {
      throw new Error("native_runner_current_instruction_grant_unavailable");
    }
    const prior = core.store.state.identity;
    const desired: DurableRecoveryIdentity = {
      ...prior,
      runId: input.runId,
      turnId: input.turnId,
      itemId: input.itemId,
    };
    if (canOverlapReadinessWithRegistration) {
      const readinessPromise = measureAttachStep("runner.attach.readiness", runReadinessCheck);
      const registrationPromise = measureAttachStep("runner.attach.registration", () => this.#registerControlPlane(core, desired)).then(
        (acquired) => {
          acquired.prefetchEndpoint?.();
          return acquired;
        },
      );
      try {
        [, overlappedRegistration] = await Promise.all([readinessPromise, registrationPromise]);
      } catch (error) {
        void registrationPromise.then(
          (acquired) => Promise.resolve().then(() => acquired.release()).catch(() => undefined),
          () => undefined,
        );
        void readinessPromise.catch(() => undefined);
        throw error;
      }
    }
    const stagedCandidate = inspectStagedRunAttachment(core.store.state);
    const staged = stagedCandidate && recoveryIdentityMatches(stagedCandidate.targetIdentity, desired) ? stagedCandidate : undefined;
    const runAttachTemplate = staged ? structuredClone(staged.runAttachTemplate) : this.#runAttachTemplate
      ? retargetRunAttachPayload(
          this.#runAttachTemplate,
          desired,
          this.#authorizedTools,
          // A retained transport's options belong to its first run.
          input.completionContract ?? this.options.resumeCompletionContract,
          currentRunGrant?.runtimeContext,
          currentRunGrant ? { text: currentRunGrant.instructions, context: currentRunGrant.runtimeContext } : undefined,
        )
      : rotatedRunAttachPayload(
          core.store.state,
          desired,
          this.#authorizedTools,
          // A retained transport's options belong to its first run.
          input.completionContract ?? this.options.resumeCompletionContract,
          currentRunGrant?.runtimeContext,
          currentRunGrant ? { text: currentRunGrant.instructions, context: currentRunGrant.runtimeContext } : undefined,
        );
    let attachLaunchRequirements: RunnerProviderLaunchRequirements | undefined;
    if (this.options.prepareLaunch && !staged) {
      const priorProvider = record(runAttachTemplate.provider);
      const sourceRequirements = this.options.recoveryLaunch?.requirements;
      const inMemoryPriorRequirements =
        this.#lastPreparedRequirements && recoveryIdentityMatches(this.#lastPreparedRequirements.identity, prior)
          ? this.#lastPreparedRequirements.requirements
          : undefined;
      const priorRequirements = inMemoryPriorRequirements
        ?? new RunnerLaunchPreparationStore(this.#root).load(prior, core.preparedLaunchConfigurationId?.(prior))?.requirements
        ?? (sourceRequirements && recoveryIdentityMatches(sourceRequirements.identity, prior) ? sourceRequirements : undefined);
      const runtimeContext = currentRunGrant ? currentRunGrant.runtimeContext : priorRequirements?.runtimeContext
        ?? priorProvider.runtimeContext as NativeRuntimeContextSnapshot | null;
      const instructions = currentRunGrant?.instructions ?? priorRequirements?.instructions ?? String(priorProvider.instructions ?? "");
      let recordedRequirements: RunnerProviderLaunchRequirements | undefined;
      if (sourceRequirements && priorRequirements
        && priorRequirements.provider === sourceRequirements.provider
        && prior.runnerInstanceId === sourceRequirements.identity.runnerInstanceId
        && prior.environmentLeaseId === sourceRequirements.identity.environmentLeaseId
        && prior.normalizedSessionId === sourceRequirements.identity.normalizedSessionId) {
        // A recovered session keeps its frozen policy through later warm attaches.
        const selected = runnerProviderLaunchRequirements(this.options, desired, {}, runtimeContext, instructions);
        const settings = { ...priorRequirements.settings };
        for (const key of Object.keys({ ...settings, ...selected.settings }) as Array<keyof RunnerProviderLaunchRequirements["settings"]>) {
          if (this.options[key] !== undefined) Object.assign(settings, { [key]: selected.settings[key] });
        }
        recordedRequirements = { ...priorRequirements, identity: desired, runtimeContext, instructions };
        if (!runnerLaunchSettingsMatch(recordedRequirements, settings)) {
          throw new Error("native_runner_recovery_launch_policy_changed");
        }
      }
      attachLaunchRequirements = this.#buildOwnedProviderRequirements(
        runAttachTemplate, desired, runtimeContext, instructions, recordedRequirements,
      );
    }
    const canReuseLivePreparedLaunch =
      Boolean(attachLaunchRequirements) &&
      !staged &&
      !isSourceReconciliation &&
      this.#releaseEpisode === null &&
      this.#hasSettledCompletedTurnOnCurrentRun(core) &&
      core.activeRunnerConnectionCount() === 1;
    const cachedPreparedLaunch = canReuseLivePreparedLaunch && attachLaunchRequirements
      ? this.#retargetCachedPreparedLaunch(attachLaunchRequirements)
      : null;
    // Host task-adoption owners (`authorizeRunnerAdoption !== undefined`) rely
    // on `prepareLaunch` to advance host task identity before close/file RPCs
    // and must durably commit `desired`'s configurationId before `run.attach`
    // completes. When an external warm owner negotiates in-place socket rotation
    // and its launch/host inputs match `cachedPreparedLaunch`, pre-bind the
    // cached configurationId for crash safety and overlap registration + host
    // `prepareLaunch` concurrently with `run.attach`.
    const needsHostIdentityPrepare = Boolean(this.options.authorizeRunnerAdoption);
    const overlapHostPrepareWithAttach =
      cachedPreparedLaunch !== null &&
      needsHostIdentityPrepare &&
      usedQuiescentReadinessFastPath &&
      Boolean(this.options.controlPlaneRegistration) &&
      this.options.canOverlapWarmHostPrepareWithAttach?.(core) === true;
    const skipRemotePrepareLaunch =
      cachedPreparedLaunch !== null && !needsHostIdentityPrepare && !retainingSource;

    let prefetchedEndpointStarted = overlappedRegistration !== null;
    const registerAndPrefetch = async (): Promise<ControlPlaneRegistration> => {
      const acquired = await measureAttachStep("runner.attach.registration", () => this.#registerControlPlane(core, desired));
      if (!prefetchedEndpointStarted) {
        prefetchedEndpointStarted = true;
        acquired.prefetchEndpoint?.();
      }
      return acquired;
    };

    let registration: ControlPlaneRegistration | null = overlappedRegistration;
    let overlappedRegistrationPromise: Promise<ControlPlaneRegistration> | null = null;
    let overlappedPreparePromise: Promise<PreparedRunnerProviderLaunch> | null = null;
    let preparedLaunchResult: PromiseSettledResult<PreparedRunnerProviderLaunch> | undefined;
    let cachedStoreSavePromise: Promise<void> | undefined;
    let usedCachedStoreBinding = false;

    const priorCachedLivePreparedLaunch = this.#cachedLivePreparedLaunch
      ? structuredClone(this.#cachedLivePreparedLaunch)
      : null;
    const priorLastPreparedRequirements = this.#lastPreparedRequirements
      ? structuredClone(this.#lastPreparedRequirements)
      : null;
    const priorRunAttachTemplate = this.#runAttachTemplate
      ? structuredClone(this.#runAttachTemplate)
      : null;
    const priorPreparedWorkingDirectory = this.#preparedWorkingDirectory;
    const priorPreparedConfigurations = structuredClone(
      core.store.state.preparedLaunchConfigurations,
    );
    const targetCheckpointHold = overlapHostPrepareWithAttach
      ? core.holdCheckpointPersistenceForRun(desired.runId)
      : null;

    if (overlapHostPrepareWithAttach && attachLaunchRequirements && cachedPreparedLaunch) {
      preparedLaunchResult = { status: "fulfilled", value: cachedPreparedLaunch };
      usedCachedStoreBinding = true;
      if (registration === null && this.options.controlPlaneRegistration) {
        overlappedRegistrationPromise = registerAndPrefetch();
        void overlappedRegistrationPromise.catch(() => undefined);
      }
      overlappedPreparePromise = measureAttachStep("runner.attach.prepare_provider", () =>
        this.#prepareOwnedProviderLaunch(attachLaunchRequirements!),
      );
      void overlappedPreparePromise.catch(() => undefined);
    } else if (skipRemotePrepareLaunch && attachLaunchRequirements && cachedPreparedLaunch) {
      preparedLaunchResult = { status: "fulfilled", value: cachedPreparedLaunch };
      const cachedRuntimeContextChanged =
        durableRecoveryInternals.canonicalJson(this.#cachedLivePreparedLaunch?.requirements.runtimeContext ?? null) !==
        durableRecoveryInternals.canonicalJson(attachLaunchRequirements.runtimeContext);
      usedCachedStoreBinding = !cachedRuntimeContextChanged;
      if (cachedRuntimeContextChanged) {
        const sourceLaunch =
          this.options.recoveryLaunch &&
          recoveryIdentityMatches(desired, this.options.recoveryLaunch.requirements.identity);
        if (!sourceLaunch) {
          const currentActiveIdentity = core.store.state.identity;
          cachedStoreSavePromise = new RunnerLaunchPreparationStore(this.#root).saveAsync(
            attachLaunchRequirements,
            cachedPreparedLaunch,
            currentActiveIdentity,
            { activeConfigurationId: core.preparedLaunchConfigurationId?.(currentActiveIdentity) },
          );
          void cachedStoreSavePromise.catch(() => undefined);
        }
      }
      if (registration === null && this.options.controlPlaneRegistration) {
        registration = await registerAndPrefetch();
      }
    } else if (registration === null && this.options.controlPlaneRegistration && attachLaunchRequirements) {
      const [registrationResult, prepareResult] = await Promise.allSettled([
        registerAndPrefetch(),
        measureAttachStep("runner.attach.prepare_provider", () => this.#prepareOwnedProviderLaunch(attachLaunchRequirements!)),
      ]);
      if (registrationResult.status === "rejected") {
        throw registrationResult.reason;
      }
      registration = registrationResult.value;
      preparedLaunchResult = prepareResult;
    } else if (registration === null && this.options.controlPlaneRegistration) {
      registration = await registerAndPrefetch();
    } else if (attachLaunchRequirements) {
      const prepared = await measureAttachStep("runner.attach.prepare_provider", () => this.#prepareOwnedProviderLaunch(attachLaunchRequirements!));
      preparedLaunchResult = { status: "fulfilled", value: prepared };
    }
    const previousRelease = this.#controlPlaneRelease;
    const previousCheckpoint = this.#controlPlaneCheckpoint;
    const previousReleaseState: { promise: Promise<unknown> | null; done: boolean } = {
      promise: null,
      done: false,
    };
    let activationStarted = false;
    try {
      this.#assertStartupOpen();
      if (attachLaunchRequirements) {
        if (preparedLaunchResult?.status === "rejected") {
          throw preparedLaunchResult.reason;
        }
        if (preparedLaunchResult?.status === "fulfilled") {
          if (usedCachedStoreBinding) {
            this.#recordPreparedWorkingDirectory(preparedLaunchResult.value);
            runAttachTemplate.provider = preparedLaunchResult.value.provider;
            const sourceLaunch = this.options.recoveryLaunch
              && recoveryIdentityMatches(desired, this.options.recoveryLaunch.requirements.identity);
            if (!sourceLaunch) {
              core.persistPreparedLaunchConfiguration(
                desired,
                preparedLaunchResult.value.configurationId,
                preparedLaunchPolicy(attachLaunchRequirements),
              );
            }
            this.#cacheLivePreparedLaunch(attachLaunchRequirements, preparedLaunchResult.value);
          } else {
            await this.#commitPreparedOwnedProvider(
              runAttachTemplate,
              desired,
              attachLaunchRequirements,
              preparedLaunchResult.value,
              cachedStoreSavePromise,
            );
          }
        }
      }
      const connection: RunnerProcessConnection =
        overlapHostPrepareWithAttach && registration === null
          ? { mode: "external" }
          : registration?.connection ??
            (registration?.connectUrl
              ? { mode: "connect", connectUrl: registration.connectUrl }
              : { mode: "connect", connectUrl: core.connectUrl });
      const baseCommandId = `command_attach_${createHash("sha256")
        .update(`${prior.runId}:${desired.runId}:${desired.turnId}`)
        .digest("hex")
        .slice(0, 32)}`;
      let commandId = baseCommandId;
      this.#assertStartupOpen();
      this.#runAttachTemplate = structuredClone(runAttachTemplate);
      const isStagedRunAttachment =
        Boolean(staged) ||
        ((this.options.provider ?? "codex") === "codex" &&
          !this.options.prepareLaunch &&
          Boolean(this.options.onStagedRunAttachment));
      if (!staged && isStagedRunAttachment) {
        // Registration already installed the target writer. Stage and queue
        // share the existing attachment checkpoint; no duplicate owner reads.
        core.stageRunAttachment(desired, runAttachTemplate);
      }
      const payload = {
        ...runAttachTemplate,
        paperclipNextAuthority: { identity: desired, connection,
          ...(isStagedRunAttachment ? { staged: true as const } : {}),
          ...(this.options.acpxCandidateAdmission?.agent === "kimi"
            ? { candidateAdmission: bindAcpxCandidateAdmission(this.options.acpxCandidateAdmission, desired) } : {}),
        },
      };
      const attachDeadline = () =>
        this.#sourceAttachmentDeadline === null ? this.#coldAdmissionDeadline()
          : Math.min(Date.now() + 30_000, this.#sourceAttachmentDeadline);
      core.queueCommand("run.attach", payload, commandId, true);
      if (!prefetchedEndpointStarted) {
        prefetchedEndpointStarted = true;
        registration?.prefetchEndpoint?.();
      }
      // ACPX run attachment checkpoints the old sidecar and starts a fresh
      // provider process. Pi must use the same absolute cold-admission budget
      // as startup/recovery even though its Runner authority remains warm.
      // Other providers retain the ordinary command bound.
      try {
        await measureAttachStep("runner.attach.command", () => this.#waitCommand(
          "run.attach",
          commandId,
          attachDeadline(),
          true,
        ));
      } catch (attachCommandError) {
        if (
          usedQuiescentReadinessFastPath &&
          !this.#closed &&
          this.#failure === null &&
          core.store.state.warmTransition === undefined &&
          core.getCommand(commandId)?.status !== "completed"
        ) {
          // Fall back to explicit warm readiness probing if the live provider
          // reported a transient post-turn settlement blocker on fast attach.
          await measureAttachStep("runner.attach.readiness", () => this.#awaitWarmRunAttachmentReady());
          commandId = `${baseCommandId}_retry`;
          core.queueCommand("run.attach", payload, commandId, true);
          await measureAttachStep("runner.attach.command", () => this.#waitCommand(
            "run.attach",
            commandId,
            attachDeadline(),
            true,
          ));
        } else {
          throw attachCommandError;
        }
      }
      const attached = core.getCommand(commandId);
      if (attached?.status !== "completed") {
        throw new Error("native_runner_prp_run_rotation_failed");
      }

      let freshOverlappedPrepared: PreparedRunnerProviderLaunch | null = null;
      if (overlappedRegistrationPromise || overlappedPreparePromise) {
        const [regSettled, prepSettled] = await Promise.allSettled([
          overlappedRegistrationPromise ?? Promise.resolve(registration!),
          overlappedPreparePromise,
        ]);
        if (regSettled.status === "fulfilled") {
          registration = regSettled.value;
        }
        if (regSettled.status === "rejected") {
          throw regSettled.reason;
        }
        if (prepSettled.status === "rejected") {
          throw prepSettled.reason;
        }
        if (prepSettled.status === "fulfilled" && prepSettled.value) {
          freshOverlappedPrepared = prepSettled.value;
        }
      }

      targetCheckpointHold?.release();
      activationStarted = true;
      core.rotateRunIdentity(desired, runAttachTemplate);
      const needsPhysicalProof = Boolean(
        core.store.state.stagedRunAttachment && this.options.readRunnerState
        && (registration?.connection?.mode === "listen" || registration?.connection?.mode === "external"),
      );
      const isActivatedOnDesired = () =>
        registration?.connection?.mode === "listen"
        && recoveryIdentityMatches(core.store.state.identity, desired)
        && core.store.state.warmTransition === undefined
        && core.activeRunnerConnectionCount() > 0;
      const startPreviousRelease = () => {
        if (previousRelease) {
          previousReleaseState.promise = Promise.resolve().then(() => previousRelease());
          void previousReleaseState.promise.catch(() => undefined);
        } else {
          previousReleaseState.done = true;
        }
      };
      const runPhysicalProof = () => measureAttachStep("runner.attach.physical_proof", async () => {
        const deadline = Math.min(Date.now() + (this.options.runnerReconnectGraceMs ?? 5_000), this.#sourceAttachmentDeadline ?? Infinity);
        const artifact = this.#relaunchedRunnerArtifact ?? this.options.runnerArtifact
          ?? approvedRunnerArtifact(this.options.runnerBinary ?? defaultCapabilityRunnerdBinary());
        const statePoll = createPollBackoff({ maxDelayMs: 25 });
        const exitProbe = { nextAdoptedProbeAt: Date.now() + 250 };
        for (;;) {
          this.#assertStartupOpen();
          if (isActivatedOnDesired()) {
            startPreviousRelease();
            break;
          }
          const physical = await this.#raceStartupOpen(this.options.readRunnerState!());
          if (isActivatedOnDesired()) {
            startPreviousRelease();
            break;
          }
          const proof = inspectWarmRunTransition({ controlPlaneState: core.store.state, runnerState: physical,
            expectedNewIdentity: desired, expectedRunnerVersion: artifact.version, expectedRunnerDigest: artifact.digest });
          if (proof && recoveryIdentityMatches(proof.runnerIdentity, desired)) {
            // Runner has physically rotated to `desired` and is already listening
            // on `desired`'s route. Start closing the superseded route in parallel
            // with activating the new route; settle it before returning or failing.
            startPreviousRelease();
            break;
          }
          if (Date.now() >= deadline || await this.#runnerHasExitedDuringWait(exitProbe)) throw new Error("native_runner_warm_transition_activation_pending");
          if (registration?.connection?.mode === "listen") {
            await this.#waitForStateChange(statePoll.nextDelayMs(deadline - Date.now()));
          } else {
            await waitPollDelay(statePoll.nextDelayMs(deadline - Date.now()), [this.#closedSignal, this.#failureSignal]);
          }
        }
      });
      const runRegistrationActivate = () => measureAttachStep("runner.attach.registration_activate", async () => {
        if (registration?.activate) {
          await this.#raceStartupOpen(Promise.resolve(registration.activate()));
        }
        if (registration?.failure) {
          void registration.failure.catch((error: unknown) => {
            this.#failTransport(
              error instanceof Error ? error : new Error(String(error)),
            );
          });
        }
        await this.#awaitRegistrationReady(registration?.ready);
      });
      if (needsPhysicalProof && registration?.connection?.mode === "listen") {
        // A listen-mode target route uses a distinct listen path from the
        // superseded run, so activating it can overlap with physical proof.
        const proofPromise = runPhysicalProof();
        const activatePromise = runRegistrationActivate();
        void proofPromise.catch(() => undefined);
        void activatePromise.catch(() => undefined);
        await Promise.all([proofPromise, activatePromise]);
      } else {
        if (needsPhysicalProof) {
          await runPhysicalProof();
        }
        await runRegistrationActivate();
      }
      await measureAttachStep("runner.attach.activation_wait", async () => {
        const activationDeadline = Math.min(
          Date.now() + (this.options.runnerReconnectGraceMs ?? 5_000), this.#sourceAttachmentDeadline ?? Infinity);
        const activationPoll = createPollBackoff({ maxDelayMs: 10 });
        const exitProbe = { nextAdoptedProbeAt: Date.now() + 250 };
        while (
          !recoveryIdentityMatches(core.store.state.identity, desired) ||
          core.store.state.warmTransition !== undefined ||
          core.activeRunnerConnectionCount() === 0
        ) {
          this.#assertStartupOpen();
          if (
            Date.now() >= activationDeadline ||
            (await this.#runnerHasExitedDuringWait(exitProbe))
          ) {
            throw new Error("native_runner_warm_transition_activation_pending");
          }
          await this.#waitForStateChange(activationPoll.nextDelayMs(activationDeadline - Date.now()));
        }
        this.#assertStartupOpen();
        if (isSourceReconciliation) await core.flushCheckpoint();
      });
      if (freshOverlappedPrepared && attachLaunchRequirements) {
        if (
          controllerCommandDigest(freshOverlappedPrepared.provider) !==
          controllerCommandDigest(runAttachTemplate.provider)
        ) {
          this.#recordPreparedWorkingDirectory(freshOverlappedPrepared);
          runAttachTemplate.provider = freshOverlappedPrepared.provider;
          this.#runAttachTemplate = structuredClone(runAttachTemplate);
          const syncCommandId = `${baseCommandId}_provider_sync`;
          core.queueCommand("run.attach", runAttachTemplate, syncCommandId, true);
          await measureAttachStep("runner.attach.command", () =>
            this.#waitCommand("run.attach", syncCommandId, attachDeadline(), true),
          );
          if (core.getCommand(syncCommandId)?.status !== "completed") {
            throw new Error("native_runner_prp_run_rotation_failed");
          }
        }
        const sourceLaunch =
          this.options.recoveryLaunch &&
          recoveryIdentityMatches(desired, this.options.recoveryLaunch.requirements.identity);
        if (!sourceLaunch) {
          core.persistPreparedLaunchConfiguration(
            desired,
            freshOverlappedPrepared.configurationId,
            preparedLaunchPolicy(attachLaunchRequirements),
            { allowReplaceMatchingPolicy: true },
          );
          await new RunnerLaunchPreparationStore(this.#root).saveAsync(
            attachLaunchRequirements,
            freshOverlappedPrepared,
            desired,
            {
              activeConfigurationId: freshOverlappedPrepared.configurationId,
              replaceExisting: true,
            },
          );
        }
        this.#cacheLivePreparedLaunch(attachLaunchRequirements, freshOverlappedPrepared);
      }
      this.#eventIdentity = structuredClone(desired);
      this.#retainedSourceIdentity = null;
      this.#eventSourceSeq = 0;
      this.#deferredTurnStartEvents = [];
      this.#durableTurnId = desired.turnId;
      this.#wakePump();
      if (previousReleaseState.promise) {
        const pendingRelease = previousReleaseState.promise;
        previousReleaseState.promise = null;
        await pendingRelease;
      } else if (!previousReleaseState.done) {
        await previousRelease?.();
      }
      previousReleaseState.done = true;
      this.#controlPlaneRelease = registration?.release ?? null;
      this.#controlPlaneCheckpoint = registration?.checkpoint ?? null;
      this.#releaseEpisode = null;
      if (retainingSource) {
        core.enableSemanticInputDispatch(desired);
        this.#recoverPendingSemanticInputsWhenReady();
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!activationStarted) {
        targetCheckpointHold?.abort();
      } else {
        targetCheckpointHold?.release();
      }
      if (overlappedRegistrationPromise || overlappedPreparePromise) {
        const [settledRegistration] = await Promise.allSettled([
          overlappedRegistrationPromise,
          overlappedPreparePromise,
        ]);
        overlappedRegistrationPromise = null;
        overlappedPreparePromise = null;
        if (
          registration === null &&
          settledRegistration.status === "fulfilled" &&
          settledRegistration.value
        ) {
          registration = settledRegistration.value;
        }
      }
      const rotatedBeforeActivation =
        !activationStarted &&
        (recoveryIdentityMatches(core.store.state.identity, desired) ||
          core.store.state.warmTransition !== undefined);
      if (rotatedBeforeActivation) {
        targetCheckpointHold?.abort({ permanent: true });
      }
      if (!activationStarted) {
        if (!rotatedBeforeActivation) {
          core.rollbackPreActivationAttachment(desired, priorPreparedConfigurations);
        }
        this.#cachedLivePreparedLaunch = priorCachedLivePreparedLaunch;
        this.#lastPreparedRequirements = priorLastPreparedRequirements;
        this.#runAttachTemplate = priorRunAttachTemplate;
        this.#preparedWorkingDirectory = priorPreparedWorkingDirectory;
      }
      // The future route is ours from registration onward, including failures
      // in template construction, capability admission, and result waiting.
      // Keep the prior release owned by close until its handoff is confirmed.
      if (previousReleaseState.promise) {
        await previousReleaseState.promise.catch(() => undefined);
        previousReleaseState.promise = null;
        previousReleaseState.done = true;
      }
      if (!this.#closed) {
        this.#controlPlaneRelease = previousReleaseState.done ? null : previousRelease;
        this.#controlPlaneCheckpoint = previousReleaseState.done ? null : previousCheckpoint;
      }
      await Promise.resolve()
        .then(() => registration?.release())
        .catch(() => undefined);
      if (rotatedBeforeActivation) {
        // An in-place `run.attach` rotated `core` before overlapped host
        // preparation rejected. Keep `previousRelease` attached so `close()`
        // suspends the live socket cleanly, suppress any target checkpoint
        // callback, and mark the half-rotated transport failed closed.
        this.#controlPlaneCheckpoint = null;
        this.#failTransport(failure);
      } else if (activationStarted) {
        // Once the completed handoff is exposed, an activation failure makes
        // both routes unavailable; neither remains an ordinary-work owner.
        this.#controlPlaneRelease = null;
        this.#controlPlaneCheckpoint = null;
        if (!previousReleaseState.done) {
          await Promise.resolve()
            .then(() => previousRelease?.())
            .catch(() => undefined);
          previousReleaseState.done = true;
        }
        this.#failTransport(failure);
      }
      throw failure;
    }

    }

  async resolveRuntimeRequest(input: {
    requestId: string;
    turnId: string;
    resolution: HarnessRuntimeRequestResolution;
  }): Promise<void> {
    if (this.#retainsSourceInputs()) throw new Error("native_runner_source_attachment_pending");
    if (this.#pendingWarmRecoveryCompletion !== null) {
      throw new Error("native_runner_warm_transition_completion_pending");
    }
    const pending = this.#bridgedRuntimeInputs.get(input.requestId);
    if (!pending)
      throw new Error(
        `PRP runtime request ${input.requestId} is no longer pending`,
      );
    if (input.turnId !== this.#turnId) throw new Error("native_runner_runtime_response_stale_turn");
    if (!pending.permission && !("response" in input.resolution) && input.resolution.action !== "cancel" && input.resolution.action !== "decline") {
      throw new Error(
        "runnerd-native runtime requests require a canonical question response",
      );
    }
    const commandId = `command_runtime_input_${createHash("sha256")
      .update(`${input.requestId}:${pending.durableTurnId}`)
      .digest("hex")
      .slice(0, 24)}`;
    await this.#command(
      "request.resolve",
      {
        requestId: input.requestId,
        turnId: pending.durableTurnId,
        ...("response" in input.resolution ? { response: input.resolution.response } : { resolution: input.resolution }),
      },
      commandId,
    );
  }

  recordTraceInterpretation(input: CodexTraceInterpretation): void {
    const tracePath = this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH;
    if (!tracePath) return;
    const traceResult = appendCodexDriverInterpretationTrace(
      this.#traceFrameIndex,
      tracePath,
      input,
      this.#nextTraceDebugSequence,
    );
    if (traceResult === "written") {
      this.#nextTraceDebugSequence += 1;
    } else if (
      traceResult === "retry" &&
      this.#pendingDriverTraceInterpretations.length < 4_096
    ) {
      this.#pendingDriverTraceInterpretations.push(structuredClone(input));
      this.#retryPumpWhile(true);
    } else if (traceResult === "retry") {
      this.#traceRehydrationSpoolOverflow = true;
    }
  }

  processInfo(): CodexTransportProcessInfo {
    return {
      pid: this.#evidence.runnerPid,
      processGroupId: this.#evidence.runnerProcessGroupId,
      startedAt: this.options.adoptExistingRunner?.startedAt ?? this.#handle?.startedAt ?? this.#startedAt,
      exited: this.#evidence.runnerExited,
      exitCode: this.#evidence.runnerExitCode,
      signal: this.#evidence.runnerSignal,
    };
  }

  async #publishSpawnedProcess(handle: RunnerProcessHandle): Promise<void> {
    this.#evidence.runnerPid = handle.child.pid ?? null;
    this.#evidence.runnerProcessGroupId = handle.processGroupId ?? null;
    this.#publish();
    if (handle.child.pid !== undefined) {
      await this.options.onSpawn?.({
        pid: handle.child.pid,
        processGroupId: handle.processGroupId ?? null,
        startedAt: handle.startedAt ?? this.#startedAt,
      });
    }
  }

  async #readDurableRunnerState(): Promise<Record<string, unknown>> {
    if (this.options.readRunnerState) return this.options.readRunnerState();
    return record(
      JSON.parse(
        readFileSync(
          resolve(this.#root, "runner", "runner-state.json"),
          "utf8",
        ),
      ),
    );
  }

  #providerDrainState():
    | {
        pendingEventCount: number;
        activeProviderTurnId: string | null;
        providerSettled: boolean;
      }
    | "unreadable"
    | null {
    if (this.options.runnerFilesystemRoot !== undefined || this.options.prepareLaunch) return null;
    const provider = this.options.provider ?? "codex";
    const filename =
      provider === "acpx"
        ? "acpx-provider-state.json"
        : provider === "claude_managed" || provider === "aws_agentcore" || provider === "azure_foundry"
          ? "managed-provider-state.json"
          : "codex-provider-state.json";
    const stateDirectory =
      this.options.runnerStateDirectory ?? resolve(this.#root, "runner");
    const statePath = resolve(stateDirectory, filename);
    if (!existsSync(statePath)) {
      if (this.#startupComplete) return "unreadable";
      return {
        pendingEventCount: 0,
        activeProviderTurnId: null,
        providerSettled: true,
      };
    }
    try {
      const state = record(JSON.parse(readFileSync(statePath, "utf8")));
      return providerDrainStateFromSnapshot(state);
    } catch {
      return "unreadable";
    }
  }

  async #stopProviderBeforeSuspend(deadline: number): Promise<boolean> {
    const state = this.#providerDrainState();
    const core = this.#core;
    const inferredActiveProviderTurnId =
      state === null &&
      core !== null &&
      providerTurnIsActiveFromCommittedEvents(core.store.state.committedEvents)
        ? this.#turnId || this.#durableTurnId
        : null;
    const activeProviderTurnId =
      state !== null && state !== "unreadable"
        ? state.activeProviderTurnId
        : inferredActiveProviderTurnId;
    // Pi's idle RPC close can consume the entire suspension reserve. Retire
    // its already-settled process during preparation instead. Native turn.stop
    // independently checks the idle ledger and inherited lifetime fence;
    // drain and runner.suspend still prove exact durable settlement afterward.
    const stopIdlePi = this.options.provider === "acpx"
      && this.options.acpxAgent === "pi"
      && state !== "unreadable"
      && (state === null || (state.activeProviderTurnId === null && state.providerSettled));
    const releaseRunTerminal = activeProviderTurnId === null && core !== null
      && runnerHoldsRunTerminal(core.store.state.committedEvents, core.store.state.identity.runId);
    if (
      state === "unreadable" ||
      (activeProviderTurnId === null && !stopIdlePi && !releaseRunTerminal && this.options.recoveryPurpose !== "stop_cleanup") ||
      core === null
    ) {
      return false;
    }
    const commandId = `command_close_stop_${randomUUID().replaceAll("-", "")}`;
    const redactedCause = this.#consumptionFailure?.causeMessage
      ? this.#redactExitDiagnostic(this.#consumptionFailure.causeMessage)
      : "";
    core.queueCommand(
      "turn.stop",
      {
        reason: this.#consumptionFailure?.reason ?? "transport closing after durable run terminal",
        ...(redactedCause ? { failureCause: redactedCause } : {}),
      },
      commandId,
      true,
    );
    while (Date.now() < deadline) {
      this.#pumpEventsSafely();
      const command = core.store.state.commands.find(
        (candidate) => candidate.commandId === commandId,
      );
      if (command?.status === "completed") {
        this.#diagnostic(
          releaseRunTerminal
            ? "ended the provider turn wait before runner suspension"
            : activeProviderTurnId === null
            ? "stopped idle Pi provider before runner suspension"
            : `stopped active provider turn ${activeProviderTurnId} before runner suspension`,
        );
        return record(record(command.result).result).providerExitConfirmed === true;
      }
      if (command !== undefined && command.status !== "pending") {
        this.#diagnostic(
          `provider turn stop ${command.status} before runner suspension`,
        );
        return false;
      }
      if (await this.#runnerHasExited()) return false;
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    this.#diagnostic("provider turn stop timed out before runner suspension");
    return false;
  }

  // Release shares the warm admission budget: a turn-end restart can delay the drain receipt.
  async #drainSettledProviderEventsBeforeSuspend(
    timeoutMs = coldAdmissionTimeoutMs(this.options.provider ?? "codex", this.options.acpxAgent, false),
    providerStopConfirmed = false,
    onDrainQueued?: (commandId: string) => void,
  ): Promise<boolean> {
    const core = this.#core;
    if (!core) return false;
    try {
      const drained = await awaitProviderDrainBarrier({
        readProviderState: () => this.#providerDrainState(),
        semanticResultsSettled: () => core.semanticToolResultsSettled()
          || (this.options.recoveryPurpose === "stop_cleanup" && providerStopConfirmed),
        commands: () => core.store.state.commands,
        queueDrain: (commandId) => {
          onDrainQueued?.(commandId);
          core.queueCommand("runner.drain", {}, commandId, true);
        },
        pump: () => this.#pumpEventsSafely(),
        deadline: Date.now() + timeoutMs,
        runnerGone: () => this.#runnerGoneWhileClosing(),
      });
      if (drained) return true;
    } catch {
      // A failed drain still proceeds through bounded suspension/containment,
      // but can never authorize a reusable checkpoint or deletion of evidence.
    }
    const lastDrain = [...core.store.state.commands]
      .reverse()
      .find((command) => command.type === "runner.drain");
    this.#diagnostic(
      "provider suffix did not prove durable drain before bounded runner suspension: " +
        JSON.stringify({
          providerState: this.#providerDrainState(),
          semanticResultsSettled: core.semanticToolResultsSettled(),
          drainStatus: lastDrain?.status ?? null,
          retainedEventsDrained:
            record(record(lastDrain?.result).result).retainedEventsDrained ?? null,
        }),
    );
    return false;
  }

  close(reason?: string, options?: { retainUnsettledRemoteRunner?: boolean }): Promise<void> {
    this.#cachedLivePreparedLaunch = null;
    // Detachment relinquishes process ownership. A late execution finalizer
    // must not suspend or signal the runner now owned by the next controller.
    if (this.#controllerDetachedForRestart)
      return this.#detachPromise ?? Promise.resolve();
    if (this.#closePromise === null) {
      this.#retainUnsettledRemoteRunner = options?.retainUnsettledRemoteRunner === true;
      this.#consumptionFailure = readSessionConsumptionFailureCause(this) ?? null;
    }
    if (reason) {
      this.#diagnostic(
        `runner transport close requested: ${reason.replaceAll(/[\r\n]/g, " ").slice(0, 1_000)}`,
      );
    }
    const failedCheckpoint = this.#failedCloseCheckpoint;
    if (failedCheckpoint && this.#closePromise) {
      this.#failedCloseCheckpoint = null;
      this.#closePromise = this.#retryFailedCloseCheckpoint(failedCheckpoint);
    }
    this.#closePromise ??= this.#closeOnce();
    return this.#closePromise;
  }

  async #retryFailedCloseCheckpoint(failed: CloseCheckpointRetry): Promise<void> {
    try {
      await failed.checkpoint();
    } catch (error) {
      this.#failedCloseCheckpoint = failed;
      throw error;
    }
    await failed.finish(Date.now() + this.#effectiveCloseGraceMs());
  }

  async settleCancelledTurn(input: { turnId: string; reason: string }) {
    const core = this.#core;
    if (!core || this.#controllerDetachedForRestart || this.#releaseEpisode || this.#turnStartResponsePending
      || (this.controllerAcceptedCompletedTurnId() ?? this.#turnId) !== input.turnId) return null;
    const identity = structuredClone(core.store.state.identity);
    await this.close(input.reason);
    if (!this.#shutdownSettled || this.#controllerDetachedForRestart || this.#core !== core
      || !recoveryIdentityMatches(core.store.state.identity, identity)) return null;
    return { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId, turnId: input.turnId };
  }

  /** Whether the Runner process ended on its own, before this session stopped or released it. */
  runnerEndedEarly(): boolean {
    if (this.#handle === null) return false;
    if (this.#lostRunnerHandle === this.#handle) return true;
    // A Runner that still answered one of the close's own commands was alive when the session stopped it.
    return this.#lostWhileClosing?.handle === this.#handle && !this.#core?.store.state.commands.some(
      command => command.commandId.startsWith("command_close_") && command.status !== "pending");
  }

  // Its last messages may still be in transit, so allow them a moment after the exit.
  #runnerGoneWhileClosing(): boolean {
    const lost = this.#lostWhileClosing;
    return lost !== null && lost.handle === this.#handle && Date.now() - lost.at >= RUNNER_GONE_SETTLE_MS
      && this.#core?.activeRunnerConnectionCount() === 0;
  }

  retireProbeResources(timeoutMs?: number): Promise<void> {
    if (this.#probeRetirement) return this.#probeRetirement;
    const operation = (async () => {
      const deadline = Date.now() + probeCleanupBudget(timeoutMs);
      // Cancellation/timeouts revoke admission but cannot cancel an in-flight
      // filesystem request, registration, or child spawn. Join those originals.
      await awaitProbeCleanup(Promise.allSettled([this.#startupOperation, this.#attachmentOperation]), deadline, "joining the original launch");
      if (this.#closePromise) await awaitProbeCleanup(this.#closePromise.catch(() => undefined), deadline, "joining the original close");
      const handle = this.#handle;
      if (handle) {
        // Close already exercised the original owner's signal authority. Proof
        // must never dispatch another signal using a possibly reused PID/group.
        try { await awaitProbeCleanup(handle.completion, deadline, "waiting for the original child exit"); }
        catch (error) { if (handle.child.pid !== undefined) throw error; }
        await awaitProbeProof(() => handle.isExitConfirmed?.() !== false, deadline, "confirming the original owner exit");
      }
      // A remote owner must explicitly prove its own process retirement. An
      // absent local handle or a dispatched remote signal is not that proof.
      if (this.options.prepareLaunch || this.options.runnerFilesystemRoot || this.options.runnerProcessLauncher || this.options.adoptExistingRunner) {
        if (handle?.isExitConfirmed?.() !== true && this.#evidence.runnerPid !== null) throw new Error("Native probe remote retirement remains unconfirmed");
      }
      this.#pumpEventsSafely();
      const pids = [...new Set([this.#evidence.runnerPid, this.#evidence.sidecarPid, this.#evidence.agentPid, this.#evidence.providerPid])].filter((pid): pid is number => pid !== null);
      if (pids.length && process.platform === "win32") throw new Error("Native probe platform process retirement remains unconfirmed");
      await awaitProbeProof(() => pids.every(maintenanceProcessAbsent), deadline, "confirming recorded process absence");
      if (this.options.provider === "acpx" && this.options.acpxAgent === "antigravity") {
        const sessionId = this.#eventIdentity?.normalizedSessionId ?? this.options.prpIdentity?.normalizedSessionId;
        if (sessionId) await awaitProbeCleanup(confirmAntigravityProbeNativeRetirement(this.options.acpxRuntimeDirectory ?? resolve(this.#root, "acpx"), sessionId, this.options.harnessStateDirectory), deadline, "confirming the original Google owner retirement");
        else if (handle?.child.pid !== undefined) throw new Error("Native probe credential lifetime is unidentified");
      }
    })();
    this.#probeRetirement = operation;
    void operation.catch(() => { if (this.#probeRetirement === operation) this.#probeRetirement = null; });
    return operation;
  }

  detachControllerForRestart(): Promise<void> {
    this.#cachedLivePreparedLaunch = null;
    this.#detachPromise ??= this.#detachControllerOnce();
    return this.#detachPromise;
  }

  async #stopAndDrainAuthority(deadline: number): Promise<void> {
    const core = this.#core;
    if (!core) return;
    await core.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        core.drainPendingConnectionProcessing(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(
            "Controller journal drain timed out; preserve the session before replacing its writer.",
          )), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #detachControllerOnce(): Promise<void> {
    if (this.#closed) return;
    const deadline = Date.now() + this.#effectiveCloseGraceMs();
    this.#controllerDetachedForRestart = true;
    this.#closed = true;
    this.#resolveClosedSignal();
    this.#notifyStateChangeWaiters();
    this.#turnStartAdmission?.resolve(false);
    await this.#retireControllerForRecovery(deadline);
    this.#handle = null;
    this.#diagnostic(
      "controller authority detached for restart; durable runner left alive",
    );
  }

  async #retireControllerForRecovery(deadline: number, route: "detach" | "keep_task" = "detach"): Promise<void> {
    this.#stopPump();
    if (this.#adoptedRunnerMonitor !== null)
      clearInterval(this.#adoptedRunnerMonitor);
    this.#adoptedRunnerMonitor = null;
    this.#core?.disconnectActiveRunner();
    const release = this.#controlPlaneRelease;
    this.#controlPlaneRelease = null;
    await Promise.resolve(route === "detach" ? release?.("detach") : release?.()).catch((error: unknown) => {
      this.#diagnostic(
        `controller route release failed during retirement: ${String(error)}`,
      );
    });
    try {
      await this.#stopAndDrainAuthority(deadline);
    } finally {
      this.#queue.close();
    }
  }

  #trackStartup<T>(start: () => Promise<T>): Promise<T> {
    if (this.#startupOperation !== null) {
      return Promise.reject(new Error("PRP provider thread is already started"));
    }
    const operation = Promise.resolve().then(() => {
      this.#assertStartupOpen();
      return start();
    });
    this.#startupOperation = operation;
    return operation;
  }

  /** A local confined launch proves the host first without blocking the event loop. */
  async #awaitConfinementProbe(): Promise<void> {
    const confinement = this.options.runnerConfinement;
    if (!confinement || confinement.mode === "off" || this.options.runnerProcessLauncher) return;
    await ensureRunnerConfinementProbe();
  }

  async #refreshBootstrapTicket(core: DurablePrpControlPlane): Promise<string> {
    this.#assertStartupOpen();
    const ticket = core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
    await core.flushCheckpoint();
    this.#assertStartupOpen();
    return ticket;
  }

  async #refreshWarmTransitionBootstrapTicket(
    core: DurablePrpControlPlane,
    warmRecovery: {
      transitionId: string;
      runnerState: Record<string, unknown>;
    },
  ): Promise<string> {
    this.#assertStartupOpen();
    await this.options.authorizeWarmTransitionRecovery?.("before_spawn");
    this.#assertStartupOpen();
    const ticket = core.issueWarmTransitionBootstrapTicket(
      {
        transitionId: warmRecovery.transitionId,
        runnerState: warmRecovery.runnerState,
      },
      RUNNER_BOOTSTRAP_TICKET_TTL_MS,
    );
    await core.flushCheckpoint();
    this.#assertStartupOpen();
    return ticket;
  }

  #assertStartupOpen(): void {
    if (this.#closed) throw new Error("runnerd transport closed during provider startup");
  }

  #resolveCloseBudget(
    closeStartedAt = Date.now(),
    priorBudget?: { graceMs: number; drainCapMs: number },
  ): {
    graceMs: number;
    preparationDeadline: number;
    closeDeadline: number;
    liveSuspensionTarget: boolean;
    preStartupConnectedFailure: boolean;
    drainCapMs: number;
  } {
    const adoptedRunner = this.options.adoptExistingRunner;
    const protocolIntegrityFailed = this.#failure instanceof NativeSessionProtocolIntegrityError;
    const hasConnectedRunner =
      typeof this.#core?.activeRunnerConnectionCount === "function" &&
      this.#core.activeRunnerConnectionCount() > 0;
    const liveSuspensionTarget =
      this.#core !== null &&
      !protocolIntegrityFailed &&
      (hasConnectedRunner || (adoptedRunner !== undefined && this.#adoptedRunnerAuthenticated));
    const preStartupConnectedFailure =
      this.#failure !== null &&
      !this.#startupComplete &&
      !protocolIntegrityFailed &&
      hasConnectedRunner;
    const configuredGraceMs = runnerCloseGraceMs(this.options);
    // Failed or aborted pre-startup sessions with no live connected/adopted
    // runner never need remote suspension proof; keep cleanup within 10 s.
    // Once close grants a larger budget, keep it monotonic across startup wait.
    const computedGraceMs =
      this.options.closeGraceMs !== undefined ||
      this.#startupComplete ||
      (this.options.provider === "acpx" && this.options.acpxAgent === "pi") ||
      liveSuspensionTarget
        ? configuredGraceMs
        : Math.min(configuredGraceMs, 10_000);
    const graceMs = Math.max(priorBudget?.graceMs ?? 0, computedGraceMs);
    const { preparationDeadline, closeDeadline } = runnerCloseDeadlines(closeStartedAt, graceMs);
    const computedDrainCapMs =
      hasRemoteRunnerCloseOptions(this.options) && (this.#startupComplete || liveSuspensionTarget)
        ? 15_000
        : 5_000;
    const drainCapMs = Math.max(priorBudget?.drainCapMs ?? 0, computedDrainCapMs);
    return {
      graceMs,
      preparationDeadline,
      closeDeadline,
      liveSuspensionTarget,
      preStartupConnectedFailure,
      drainCapMs,
    };
  }

  #effectiveCloseGraceMs(): number {
    return this.#resolveCloseBudget().graceMs;
  }

  async #closeOnce(): Promise<void> {
    const closeStartedAt = Date.now();
    let fallbackDeadline = this.#resolveCloseBudget(closeStartedAt).closeDeadline;
    try {
      await this.#closeAndSettle(closeStartedAt, (recomputedDeadline) => {
        fallbackDeadline = recomputedDeadline;
      });
      this.#closeFinished = true;
    } catch (error) {
      this.#closeFinished = true;
      this.#queue.close();
      try {
        await this.#retireControllerForRecovery(
          fallbackDeadline,
          this.#releaseEpisode ? "keep_task" : "detach",
        );
      }
      catch (retirementError) {
        this.#diagnostic(`controller retirement after failed close is unconfirmed: ${String(retirementError)}`);
      }
      this.#failedCloseCheckpoint = this.#pendingCloseCheckpointRetry;
      this.#pendingCloseCheckpointRetry = null;
      throw error;
    }
  }

  async #runnerExitObservedWithin(deadline: number, step: CloseTimingStep): Promise<boolean> {
    const observed = await closeStepWithin(this.#closeTimings, step, () => this.#runnerHasExited(), deadline);
    return observed.answered && observed.value === true;
  }

  async #closeAndSettle(
    closeStartedAt = Date.now(),
    onCloseDeadline?: (deadline: number) => void,
  ): Promise<void> {
    this.#closed = true;
    this.#resolveClosedSignal();
    this.#notifyStateChangeWaiters();
    const timings = this.#closeTimings;
    const initialBudget = this.#resolveCloseBudget(closeStartedAt);
    onCloseDeadline?.(initialBudget.closeDeadline);
    let preparationConfirmed = true;
    const attachmentPending = this.#attachmentOperation !== null;
    if (this.#startupOperation !== null || attachmentPending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([this.#startupOperation, this.#attachmentOperation]),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Native preparation drain timed out")), Math.max(0, initialBudget.preparationDeadline - Date.now()));
          }),
        ]);
      } catch {
        preparationConfirmed = false;
        this.#startupDrainTimedOut = true;
      } finally { clearTimeout(timer); }
    }
    const {
      preparationDeadline,
      closeDeadline,
      preStartupConnectedFailure,
      drainCapMs,
    } = this.#resolveCloseBudget(closeStartedAt, initialBudget);
    const semanticWaitDeadline = hasRemoteRunnerCloseOptions(this.options)
      ? Math.max(closeStartedAt, preparationDeadline - drainCapMs)
      : preparationDeadline;
    onCloseDeadline?.(closeDeadline);
    this.#turnStartAdmission?.resolve(false);
    const adoptedRunner = this.options.adoptExistingRunner;
    // A release-parked runner that was claimed, authenticated, and completed
    // adoption (e.g. remoteWarmRecovery with reuseProcess=false) is live and
    // must suspend cleanly so checkpoint("settled") persists retained-session
    // proof on the predecessor lease before fallback relaunch.
    const claimedAdoptedRelease = Boolean(
      this.#releaseEpisode?.adopted &&
      this.#releaseEpisode.claimed &&
      adoptedRunner !== undefined &&
      this.#adoptedRunnerAuthenticated &&
      this.#startupComplete &&
      this.#failure === null &&
      this.#core !== null,
    );
    if (this.#releaseEpisode && !claimedAdoptedRelease) {
      this.#quietReleasedRunner();
      const checkpoint = this.#controlPlaneCheckpoint;
      this.#controlPlaneCheckpoint = null;
      if (!checkpoint) {
        await this.#retireControllerForRecovery(closeDeadline, "keep_task");
        throw new Error("native_runner_released_cleanup_unavailable");
      }
      let checkpointFailed = false;
      let retirementFailed = false;
      let closeError: unknown;
      try {
        await checkpoint("unsettled");
      } catch (error) {
        checkpointFailed = true;
        closeError = error;
      }
      try {
        await this.#retireControllerForRecovery(closeDeadline, "keep_task");
      } catch (error) {
        retirementFailed = true;
        closeError ??= error;
      }
      if (closeError !== undefined) {
        this.#pendingCloseCheckpointRetry = {
          checkpoint: async () => {
            if (retirementFailed) {
              await this.#retireControllerForRecovery(
                Date.now() + this.#effectiveCloseGraceMs(),
                "keep_task",
              );
              retirementFailed = false;
            }
            if (checkpointFailed) {
              await checkpoint("unsettled");
              checkpointFailed = false;
            }
          },
          finish: async () => {},
        };
        throw closeError;
      }
      return;
    }
    if (claimedAdoptedRelease) this.#releaseEpisode = null;
    // `settled` is a durable-state assertion, not merely the absence of a
    // process handle. Registration can install a remote checkpoint callback
    // before process launch; a synchronous launch failure must therefore stay
    // `unsettled` and preserve its original bootstrap diagnostic.
    let runnerSuspended = false;
    let providerDrained = false;
    let closeDrainCommandId: string | null = null;
    let closeSuspendCommandId: string | null = null;
    let cleanupProviderStopConfirmed = false;
    let suspensionRequired = false;
    // runnerd exited on its own, unsuspended, while the session was open: it
    // was lost (killed or crashed), not stopped or broken by this close.
    let runnerLost = false;
    let runnerForceStopped = false;
    let localRunnerReaped = false;
    let runnerRetained = false;
    const remoteRunnerRetainable = this.#retainUnsettledRemoteRunner
      && this.options.recoveryPurpose !== "stop_cleanup"
      && (this.options.runnerProcessLauncher !== undefined || adoptedRunner !== undefined);
    let lastSuspensionState: Record<string, unknown> | null = null;
    let suspensionExitCommitted = false;
    let proofWindowEnd: string | null = null;
    let suspensionProofRefutation: RunnerSuspensionProofRefutation | null = null;
    let suspensionState: {
      commandStatus: string | null;
      runnerLifecycle: string | null;
      runnerIdentityMatches: boolean | null;
    } | null = null;
    // A controller-side transport failure before startup finishes (for example
    // command_journal_full while recovering held semantic tool inputs right
    // after attach) leaves an authenticated Runner alive in lifecycle "ready".
    // Suspend it cleanly when its connection is still open so the next recovery
    // attempt sees a settled suspended state instead of a SIGKILLed "ready"
    // Runner that fails process verification.
    if (
      this.#core !== null &&
      (this.#handle !== null || adoptedRunner !== undefined) &&
      (adoptedRunner === undefined || this.#adoptedRunnerAuthenticated) &&
      (this.#failure === null || this.#startupComplete || preStartupConnectedFailure)
    ) {
      // A terminal provider frame can become visible one control loop before
      // its durable provider suffix is ACKed. Drain it before suspension so a
      // fresh run authority never inherits the prior run's pending events.

      const exitProbeDeadline = this.#core.activeRunnerConnectionCount() > 0
        ? Math.min(preparationDeadline, Date.now() + RUNNER_CONNECTED_EXIT_PROBE_SLICE_MS) : preparationDeadline;
      const runnerExitedBeforeClose = await this.#runnerExitObservedWithin(exitProbeDeadline, "exitProbe");
      if (!runnerExitedBeforeClose) {
        const stopStartedAt = Date.now();
        const stopProvider = async () => {
          try {
            return await this.#stopProviderBeforeSuspend(preparationDeadline);
          } catch (error) {
            if (!preStartupConnectedFailure) throw error;
            return false;
          }
        };
        if (this.options.recoveryPurpose === "stop_cleanup") {
          cleanupProviderStopConfirmed = await stopProvider();
        }
        // Let an already-admitted tool result reach its original provider
        // before turn.stop can retire that tool-call identity, while reserving
        // the remote drain budget and suspension reserve when closing remotely.
        while (
          !preStartupConnectedFailure &&
          !this.#core.semanticToolResultsSettled() && !cleanupProviderStopConfirmed &&
          Date.now() < semanticWaitDeadline
        ) {
          this.#pumpEventsSafely();
          await new Promise((resolveWait) => setTimeout(resolveWait, 5));
        }
        // The drain always needs one real command round trip to the runner
        // process, whether or not a turn was active: stopping an active
        // turn only changes how much trailing event traffic that round
        // trip may need to carry. Give both cases the same budget so a
        // slow-but-idle runner is not held to a tighter deadline than a
        // runner that just stopped a turn.
        if (this.options.recoveryPurpose !== "stop_cleanup") {
          await stopProvider();
        }
        timings.stopMs = Date.now() - stopStartedAt;
        const drainStartedAt = Date.now();
        if (!preStartupConnectedFailure || this.#core.semanticToolResultsSettled()) {
          providerDrained = await this.#drainSettledProviderEventsBeforeSuspend(
            Math.min(drainCapMs, Math.max(0, preparationDeadline - Date.now())),
            cleanupProviderStopConfirmed,
            (commandId) => { closeDrainCommandId = commandId; },
          );
        }
        timings.drainMs = Date.now() - drainStartedAt;
      }
      // Local durable roots are reused too. Process exit alone cannot prove
      // their authority is safe to rotate; require the same exact suspension
      // barrier even when there is no remote checkpoint callback.
      suspensionRequired = !preStartupConnectedFailure;
      // A runnerd lost while the session was open can never answer. A queued
      // suspend would stay pending in the saved control-plane state and reach
      // the next runnerd on this root as a stale terminal command.
      // A remote Runner that already completed a suspend may still prove it from its saved state.
      const runnerAlreadyGone =
        runnerExitedBeforeClose || (this.#handle !== null && this.#lostRunnerHandle === this.#handle);
      const lostRunner = runnerAlreadyGone
        && !((this.options.runnerProcessLauncher || adoptedRunner) && this.#core.store.state.commands.some(
          command => command.type === "runner.suspend" && command.status === "completed"));
      // Quiesce before the authority acknowledges a completed suspend: the
      // Runner exits on that acknowledgement, possibly while the barrier is
      // still reading durable state, and a Core-dialed route would otherwise
      // redial it. The release path quiesces its route the same way.
      const stopObservingExit = this.#core.onRunnerExitCommitted(() => this.#quiesceControlPlaneRoutes());
      const suspendStartedAt = Date.now();
      try {
        runnerSuspended = !lostRunner && await awaitRunnerSuspensionBarrier({
          commands: () => this.#core?.store.state.commands ?? [],
          queueSuspend: (commandId) => {
            timings.suspendQueuedAfterMs ??= Date.now() - closeStartedAt;
            closeSuspendCommandId = commandId;
            this.#core?.queueCommand("runner.suspend", {}, commandId, true);
          },
          readRunnerState: async () => {
            const readStartedAt = Date.now();
            try {
              const state = await this.#readDurableRunnerState();
              lastSuspensionState = state;
              const refuted = runnerSuspensionProofRefutation(state, this.#core!.store.state.identity);
              if (refuted) throw new RunnerSuspensionProofRefutedError(refuted);
              return state;
            } finally {
              timings.proofReadMs = (timings.proofReadMs ?? 0) + Date.now() - readStartedAt;
            }
          },
          runnerHasExited: () => this.#runnerExitObservedWithin(
            Math.min(closeDeadline, Date.now() + RUNNER_CLOSE_EXIT_PROBE_SLICE_MS), "barrierExitProbe"),
          pump: () => this.#pumpEventsSafely(),
          onExitCommitted: () => {
            suspensionExitCommitted = true;
            suspensionProofRefutation = null;
            this.#quiesceControlPlaneRoutes();
          },
          deadline: closeDeadline,
          proofWindowMs: this.options.closeProofReadMs ?? RUNNER_SUSPENSION_PROOF_READ_MS,
          proofSettleMs: this.options.closeProofSettleMs ?? RUNNER_SUSPENSION_PROOF_SETTLE_MS,
          onProofRefutation: (observed) => { suspensionProofRefutation = observed; },
          runnerGone: () => this.#runnerGoneWhileClosing(),
        });
      } catch (error) {
        if (!preStartupConnectedFailure) throw error;
        this.#diagnostic(`runner suspension failed after pre-startup transport failure: ${String(error)}`);
      } finally {
        stopObservingExit();
        timings.suspendMs = Date.now() - suspendStartedAt;
        proofWindowEnd = runnerSuspended ? "proven" : !suspensionExitCommitted ? "suspend_not_completed"
          : suspensionProofRefutation === "identity" ? "wrong_identity"
            : suspensionProofRefutation === "lifecycle" ? "not_suspended_after_settle" : "unreadable_after_window";
      }
      if (!providerDrained && closeDrainCommandId !== null && this.#core !== null) {
        this.#pumpEventsSafely();
        if (
          closeDrainCompletedBeforeSuspend({
            commands: this.#core.store.state.commands,
            drainCommandId: closeDrainCommandId,
            suspendCommandId: closeSuspendCommandId,
          })
        ) {
          providerDrained = true;
          this.#diagnostic("close drain proof completed before runner suspension");
        }
      }
      runnerLost = !runnerSuspended && runnerAlreadyGone;
      if (!runnerSuspended) {
        const command = [...this.#core.store.state.commands].reverse().find(
          (candidate) => candidate.type === "runner.suspend",
        );
        // Reuse the barrier's last observation. Diagnostic reads must not
        // extend the close deadline or depend on a now-unreachable remote root.
        let state = lastSuspensionState as Record<string, unknown> | null;
        if (lostRunner) {
          // The barrier was skipped, so nothing read this Runner's saved state.
          const read = await closeStepWithin(timings, "lateProofRead", () => this.#readDurableRunnerState().catch(() => null),
            Math.min(closeDeadline, Date.now() + RUNNER_CLOSE_EXIT_PROBE_SLICE_MS));
          if (read.answered) state = read.value;
        }
        suspensionState = {
          commandStatus: command?.status ?? null,
          runnerLifecycle: state !== null && [
            "ready", "suspended", "closed", "recoverable_failure",
          ].includes(String(state.lifecycle)) ? String(state.lifecycle) : null,
          runnerIdentityMatches: state === null ? null
            : state.schema === "paperclip.runner.durable.state.v1"
              && recoveryIdentityMatches(state, this.#core.store.state.identity),
        };
        this.#diagnostic(
          `runner did not prove durable suspension before checkpoint: ${JSON.stringify({
            ...suspensionState, providerDrained, proofWindowEnd, connections: this.#core.activeRunnerConnectionCount(),
            // A Runner that ended on its own explains a suspend nobody answered.
            runnerExited: this.#evidence.runnerExited, runnerExitCode: this.#evidence.runnerExitCode, runnerSignal: this.#evidence.runnerSignal,
            failureCode: /^[a-z]+(?:_[a-z0-9]+)+(?=:|$)/.exec(this.#failure?.message ?? "")?.[0] ?? null,
            runnerNotes: Array.isArray(state?.diagnostics) ? state.diagnostics.slice(-4) : [],
            timings: { ...timings, totalMs: Date.now() - closeStartedAt },
          })}`,
        );
        runnerRetained = remoteRunnerRetainable && !runnerLost
          && !(await this.#runnerExitObservedWithin(Date.now() + RUNNER_CLOSE_EXIT_PROBE_SLICE_MS, "retainProbe"));
        if (runnerRetained) this.#diagnostic("remote runner left alive unsettled for same-run reattachment");
      }
      try {
        if (runnerRetained) {
          this.#evidence.runnerExited = false;
        } else if ((preStartupConnectedFailure || (!this.#startupComplete && !runnerLost && this.#handle !== null)) && !runnerSuspended) {
          // Suspension could not complete before startup finished;
          // let releaseRunnerProcessOwnership retire the route and force-stop it.
        } else if (this.#handle) {
          const result = await waitForProcess(
            this.#handle,
            Math.max(0, closeDeadline - Date.now()),
          );
          this.#evidence.runnerExited = true;
          this.#evidence.runnerExitCode = result.code;
          this.#evidence.runnerSignal = result.signal as NodeJS.Signals | null;
          if (result.stderr.trim())
            this.#diagnostic(result.stderr.trim().slice(-4_096));
        } else if (adoptedRunner) {
          const adoptedAlive = async () => {
            const probe = await closeStepWithin(timings, "adoptedExitProbe", async () => adoptedRunner.isAlive(),
              Math.max(closeDeadline, Date.now() + RUNNER_CLOSE_EXIT_PROBE_SLICE_MS));
            return !probe.answered || probe.value;
          };
          const exitPoll = createPollBackoff({ maxDelayMs: 25 });
          while (
            (await adoptedAlive()) &&
            Date.now() < closeDeadline
          ) {
            await waitPollDelay(exitPoll.nextDelayMs(closeDeadline - Date.now()));
          }
          if (await adoptedAlive()) {
            await closeStepWithin(timings, "adoptedExitProbe", async () => adoptedRunner.signal?.("SIGKILL"),
              Date.now() + RUNNER_CLOSE_EXIT_PROBE_SLICE_MS);
          }
          this.#evidence.runnerExited = !(await adoptedAlive());
        }
      } catch (error) {
        runnerForceStopped = this.#handle !== null;
        this.#diagnostic(`runner shutdown failed: ${String(error)}`);
      }
    }
    this.#flushPendingTraceRehydrations();
    const tracePath = this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH;
    if (tracePath) {
      const incomplete =
        this.#traceRehydrationSpoolOverflow ||
        this.#pendingTraceRehydrations.length > 0 ||
        this.#pendingDriverTraceInterpretations.length > 0;
      const debugSequence = this.#nextTraceDebugSequence++;
      try {
        appendRunnerdTraceStatus(tracePath, {
          status: incomplete ? "incomplete" : "complete",
          reason: incomplete
            ? this.#traceRehydrationSpoolOverflow
              ? "typescript_rehydration_spool_full"
              : "typescript_rehydration_correlation_incomplete"
            : null,
          debugSequence,
          acknowledgedDebugSequence: debugSequence - 1,
        });
      } catch {
        // Raw trace failure is intentionally independent of run authority.
      }
      this.#pendingTraceRehydrations = [];
      this.#pendingDriverTraceInterpretations = [];
      this.#traceFrameIndex.clear();
    }
    this.#stopPump();
    this.#stopFollowingCore?.();
    this.#stopFollowingCore = null;
    if (this.#adoptedRunnerMonitor !== null)
      clearInterval(this.#adoptedRunnerMonitor);
    this.#adoptedRunnerMonitor = null;
    this.#queue.close();
    // A suspended remote runner still owns the only readable copy of its
    // provider state. Quiesce the authenticated route, then probe its
    // independently verified durable state before releasing the process owner;
    // an incomplete or identity-conflicting state remains fail-closed.
    const finalProviderState = this.#providerDrainState();
    const settledApartFromSuspension = () =>
      preparationConfirmed &&
      providerDrained &&
      (this.#core?.semanticToolResultsSettled() === true || cleanupProviderStopConfirmed) &&
      (finalProviderState === null ||
        (finalProviderState !== "unreadable" &&
          finalProviderState.pendingEventCount === 0 &&
          finalProviderState.providerSettled));
    let runnerSettled = runnerSuspended && settledApartFromSuspension();
    const closeIdentity = this.#core ? structuredClone(this.#core.store.state.identity) : null;
    const lateSuspensionProvable = () => suspensionRequired && !runnerSuspended && !runnerLost && suspensionProofRefutation === null
      && suspensionState?.commandStatus === "completed" && closeIdentity !== null && settledApartFromSuspension();
    const proveSuspensionLate = async () => {
      if (!lateSuspensionProvable()) return;
      const proof = await closeStepWithin(timings, "lateProofRead", async () => {
        const state = await this.#readDurableRunnerState();
        assertSuspendedRunnerState(state, closeIdentity!);
        return state;
      }, Date.now() + (this.options.closeProofReadMs ?? RUNNER_SUSPENSION_PROOF_READ_MS)).catch(() => ({ answered: false as const }));
      if (!proof.answered) return;
      runnerSuspended = true;
      runnerRetained = false;
      runnerSettled = settledApartFromSuspension();
      suspensionState = null;
      this.#diagnostic("runner suspension proven from its durable state after an earlier close could not read it");
    };
    const finishClose = async (finishDeadline: number) => {
      // A lost local runnerd cannot suspend, and its provider and tools were
      // re-parented when it died. When runnerd's own lineage journal proves
      // every one of them stopped, nothing owns the state root any more: the
      // session ends as a crash stop, and recovery decides from the durable
      // record how to continue. Anything less keeps the quarantine below.
      const runnerLossReaped = suspensionRequired && !runnerSettled && preparationConfirmed
        && !runnerSuspended && runnerLost
        && await this.#reapLostLocalRunnerLineage(finishDeadline);
      if (suspensionRequired && !runnerSettled && !runnerLossReaped) {
        const settlement = {
          runnerSuspended,
          runnerRetained,
          localRunnerReaped,
          providerDrained,
          suspensionState,
          semanticTools: this.#core?.semanticToolSettlementDiagnostics(),
          finalProviderState,
          timings: { ...timings, totalMs: Date.now() - closeStartedAt },
          proofWindowEnd,
        };
        try {
          this.options.onDiagnostic?.(`native_session_settlement_incomplete ${JSON.stringify(settlement)}`);
        } catch {
          // Keep the settlement failure authoritative if its observer fails.
        }
        // Sample after ingress retirement and its drain. A result observed before
        // that barrier cannot rule out one last admitted tool callback.
        throw new NativeSessionCloseUnrecoverableError(
          settlement, this.#core?.semanticToolResultsSettled() === true,
          await this.#localRunnerStopRecheck(closeStartedAt),
        );
      }
      if (!preparationConfirmed) {
        throw new Error(`Native runner ${attachmentPending ? "attachment" : "startup"} cleanup is unconfirmed; recovery state retained.`);
      }
      this.#shutdownSettled = runnerSettled;
      if (this.#ownsRoot && !adoptedRunner) {
        rmSync(this.#root, { recursive: true, force: true });
      }
      this.#publish();
    };
    const checkpoint = adoptedRunner && !this.#adoptedRunnerAuthenticated
      ? null
      : this.#controlPlaneCheckpoint;
    const release = this.#controlPlaneRelease;
    let checkpointFailed = false;
    let releaseFailed = false;
    let processStopFailed = false;
    let retirementFailed = false;
    this.#closeReleasedRunner = true;
    try {
      await releaseRunnerProcessOwnership({
        runnerSettled,
        // An alive PID does not authorize controlling or replacing a runner
        // that never authenticated to this controller (for example after an
        // executable upgrade). Retain its prior checkpoint without rewriting it.
        checkpoint: checkpoint && (async (settlement) => {
          const checkpointStartedAt = Date.now();
          try {
            await checkpoint(settlement);
          } catch (error) {
            checkpointFailed = true;
            throw error;
          } finally {
            timings.checkpointMs = Date.now() - checkpointStartedAt;
          }
        }),
        forceKill: async () => {
          const handle = this.#handle;
          if (!handle || runnerRetained) return;
          if (this.#evidence.runnerExited) {
            if (runnerForceStopped) localRunnerReaped = await this.#reapLostLocalRunnerLineage(closeDeadline);
            return;
          }
          handle.child.kill("SIGKILL");
          // A remote kill dispatches an asynchronous, ownership-fenced RPC.
          // Do not release the session for reuse until its process monitor has
          // settled: the successor would otherwise overwrite that ownership
          // marker while the previous runner still holds the fixed listener.
          let result: Awaited<ReturnType<typeof waitForProcess>>;
          try {
            result = await waitForProcess(handle, 15_000);
          } catch (error) {
            processStopFailed = true;
            throw error;
          }
          this.#evidence.runnerExited = true;
          this.#evidence.runnerExitCode = result.code;
          this.#evidence.runnerSignal = result.signal as NodeJS.Signals | null;
          localRunnerReaped = await this.#reapLostLocalRunnerLineage(closeDeadline);
        },
        release: release && (async () => {
          const releaseStartedAt = Date.now();
          try {
            await release();
          } catch (error) {
            releaseFailed = true;
            throw error;
          } finally {
            timings.releaseMs = Date.now() - releaseStartedAt;
          }
        }),
        retireController: async () => {
          const retireStartedAt = Date.now();
          try {
            await this.#stopAndDrainAuthority(closeDeadline);
          } catch (error) {
            retirementFailed = true;
            throw error;
          } finally {
            timings.retireMs = Date.now() - retireStartedAt;
          }
        },
      });
    } catch (error) {
      if (checkpoint && checkpointFailed && !releaseFailed && !processStopFailed) {
        this.#pendingCloseCheckpointRetry = {
          checkpoint: async () => {
            await proveSuspensionLate();
            await checkpoint(runnerSettled ? "settled" : "unsettled");
          },
          finish: finishClose,
        };
      } else if (retirementFailed && !releaseFailed && !processStopFailed) {
        this.#pendingCloseCheckpointRetry = {
          checkpoint: async () => {
            await this.#stopAndDrainAuthority(Date.now() + this.#effectiveCloseGraceMs());
            await proveSuspensionLate();
            await checkpoint?.(runnerSettled ? "settled" : "unsettled");
          },
          finish: finishClose,
        };
      }
      throw error;
    } finally {
      await this.#core?.stop();
      this.#controlPlaneCheckpoint = null;
      this.#controlPlaneRelease = null;
    }
    try {
      await finishClose(closeDeadline);
    } catch (error) {
      if (error instanceof NativeSessionCloseUnrecoverableError && !releaseFailed && !processStopFailed && lateSuspensionProvable()) {
        this.#pendingCloseCheckpointRetry = {
          checkpoint: async () => {
            await proveSuspensionLate();
            if (!runnerSuspended) await finishClose(Date.now());
            await checkpoint?.("settled");
          },
          finish: finishClose,
        };
      }
      throw error;
    }
  }

  #buildOwnedProviderRequirements(
    template: Record<string, unknown>, identity: DurableRecoveryIdentity,
    runtimeContext: NativeRuntimeContextSnapshot | null, instructions: string,
    recordedRequirements?: RunnerProviderLaunchRequirements,
  ): RunnerProviderLaunchRequirements {
    const policy =
      this.#core?.preparedLaunchPolicy(identity) ??
      (this.#core ? this.#core.preparedLaunchPolicy(this.#core.store.state.identity) : undefined);
    const requirements = recordedRequirements ?? runnerProviderLaunchRequirements(this.options, identity,
      recoveredRunnerLaunchParams(record(template.provider), policy),
      runtimeContext, instructions);
    if (requirements.schema !== "paperclip.runner.launch-requirements.v1"
      || commandDigest(requirements.identity) !== commandDigest(identity)) {
      throw new Error("runner_launch_recovery_requirements_unavailable");
    }
    return requirements;
  }

  async #prepareOwnedProviderLaunch(
    requirements: RunnerProviderLaunchRequirements,
    recovery?: PreparedRunnerProviderLaunch,
  ): Promise<PreparedRunnerProviderLaunch> {
    this.#assertStartupOpen();
    const prepared = await this.options.prepareLaunch!(requirements, recovery);
    validatePreparedRunnerLaunch(requirements, prepared);
    this.#assertStartupOpen();
    return prepared;
  }

  async #commitPreparedOwnedProvider(
    template: Record<string, unknown>, identity: DurableRecoveryIdentity,
    requirements: RunnerProviderLaunchRequirements,
    prepared: PreparedRunnerProviderLaunch,
    existingStoreSave?: Promise<void>,
  ): Promise<PreparedRunnerProviderLaunch> {
    this.#recordPreparedWorkingDirectory(prepared);
    template.provider = prepared.provider;
    const sourceLaunch = this.options.recoveryLaunch
      && recoveryIdentityMatches(identity, this.options.recoveryLaunch.requirements.identity);
    if (!sourceLaunch) {
      const currentActiveIdentity = this.#core!.store.state.identity;
      await (existingStoreSave ?? new RunnerLaunchPreparationStore(this.#root).saveAsync(
        requirements,
        prepared,
        currentActiveIdentity,
        { activeConfigurationId: this.#core!.preparedLaunchConfigurationId?.(currentActiveIdentity) },
      ));
      this.#core!.persistPreparedLaunchConfiguration(identity, prepared.configurationId, preparedLaunchPolicy(requirements));
    }
    this.#cacheLivePreparedLaunch(requirements, prepared);
    return prepared;
  }

  async #prepareOwnedProvider(
    template: Record<string, unknown>, identity: DurableRecoveryIdentity,
    runtimeContext: NativeRuntimeContextSnapshot | null, instructions: string,
    recovery?: PreparedRunnerProviderLaunch,
    recordedRequirements?: RunnerProviderLaunchRequirements,
  ): Promise<PreparedRunnerProviderLaunch> {
    const requirements = this.#buildOwnedProviderRequirements(
      template, identity, runtimeContext, instructions, recordedRequirements,
    );
    const prepared = await this.#prepareOwnedProviderLaunch(requirements, recovery);
    return this.#commitPreparedOwnedProvider(template, identity, requirements, prepared);
  }

  // The prepared launch is the only source of the provider directory. Core
  // records it in session metadata; the session cannot move to another one.
  #recordPreparedWorkingDirectory(prepared: Pick<PreparedRunnerProviderLaunch, "provider">): void {
    const workingDirectory = preparedRunnerLaunchWorkingDirectory(prepared);
    if (workingDirectory === null) {
      throw new Error("runner_prepared_launch_working_directory_unavailable");
    }
    if (this.#preparedWorkingDirectory !== null && this.#preparedWorkingDirectory !== workingDirectory) {
      throw new Error("runner_prepared_launch_working_directory_changed");
    }
    this.#preparedWorkingDirectory = workingDirectory;
  }

  #preparedThreadWorkingDirectory(): { cwd?: string } {
    if (!this.options.prepareLaunch) return {};
    if (this.#preparedWorkingDirectory === null) {
      throw new Error("runner_prepared_launch_working_directory_unavailable");
    }
    return { cwd: this.#preparedWorkingDirectory };
  }

  async #prepareLaunch(
    params: Record<string, unknown>, identity: DurableRecoveryIdentity,
    dynamicTools: Record<string, unknown>[],
  ) {
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.prepare", () => this.#prepareLaunchWork(params, identity, dynamicTools), {toolCount:dynamicTools.length, toolSchemaBytes:Buffer.byteLength(JSON.stringify(dynamicTools))}) : this.#prepareLaunchWork(params, identity, dynamicTools);
  }

  async #prepareLaunchWork(
    params: Record<string, unknown>, identity: DurableRecoveryIdentity,
    dynamicTools: Record<string, unknown>[],
  ) {
    if (this.options.acpxCandidateAdmission) {
      const candidate = this.options.acpxCandidateAdmission;
      parseAcpxCandidateAdmission(candidate, { companyId: candidate.companyId, agent: this.options.acpxAgent ?? "", model: String(params.model ?? "") });
    }
    if (this.options.prepareLaunch) {
      const provider = this.options.provider ?? "codex";
      this.#authorizedTools = authorizedToolSetForProvider(provider, dynamicTools);
      const requirements = runnerProviderLaunchRequirements(this.options, identity, params,
        this.options.runtimeContext ?? null,
        String(params.developerInstructions ?? params.baseInstructions ?? "You are a Paperclip agent."));
      const prepared = await this.options.prepareLaunch(requirements);
      validatePreparedRunnerLaunch(requirements, prepared);
      this.#recordPreparedWorkingDirectory(prepared);
      this.#cacheLivePreparedLaunch(requirements, prepared);
      this.#assertStartupOpen();
      const completionContract = record(params.completionContract);
      return {
        runAttachTemplate: { observeCredentials: this.options.observeCredentials !== false,
          authorizedTools: this.#authorizedTools,
          ...(completionContract.revision && Array.isArray(completionContract.criterionIds) ? { completionContract } : {}),
          provider: prepared.provider },
        preparedLaunch: { requirements, prepared },
        runnerAcpxLaunchProfile: undefined, runnerOpenCodeLaunchProfile: undefined,
        environment: {},
      };
    }
    const provider = this.options.provider ?? "codex";
    const sourceRuntimeContext = this.options.runtimeContext ?? null;
    if (provider === "codex" && this.options.runnerFilesystemRoot && !this.options.codexCommand) {
      throw new Error("runner_remote_provider_artifact_incompatible: remote Codex omitted its qualified guest executable; verify the selected environment's Codex artifacts");
    }
    const runtimeContext =
      this.options.runnerRuntimeContext ?? sourceRuntimeContext;
    const localRuntimeContextPath = resolve(this.#root, "runtime-context.json");
    const runtimeContextPath = this.options.runnerFilesystemRoot
      ? resolve(this.options.runnerFilesystemRoot, "runtime-context.json")
      : localRuntimeContextPath;
    if (runtimeContext !== null) {
      writeFileSync(
        localRuntimeContextPath,
        `${JSON.stringify(runtimeContext)}\n`,
        { mode: 0o600 },
      );
    }
    const localCodexHome = resolve(this.#root, "codex-home");
    const codexHome = this.options.homeMode === "preconfigured"
      ? preconfiguredCodexHome(this.options.environment)
      : this.options.runnerFilesystemRoot
        ? resolve(this.options.runnerFilesystemRoot, "codex-home")
        : localCodexHome;
    if (provider === "aws_agentcore" || provider === "azure_foundry") {
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    }
    if (provider === "codex" && this.options.homeMode !== "preconfigured") {
      if (this.#core?.unclaimedBootstrapCheckpoint()) {
        await releaseMaterializedNativeRuntimeSkills(resolve(localCodexHome, "skills"));
      }
      await prepareIsolatedCodexHome({
        context: sourceRuntimeContext,
        deferSkills: this.options.deferRemoteSkills,
        codexHome: localCodexHome,
        observability: this.options.observability,
        sourceCodexHome:
          this.options.sourceCodexHome ??
          resolveSourceCodexHome(this.options.environment),
        apiKey:
          this.options.environment?.CODEX_API_KEY ??
          this.options.environment?.OPENAI_API_KEY,
      });
    }
    this.#assertStartupOpen();
    const opencodeProxyPath =
      this.options.opencodeProxyPath ??
      (provider === "opencode" && !this.options.runnerFilesystemRoot
        ? resolveBuildOwnedCliArtifact("opencode-app-server-proxy.cjs")
        : fileURLToPath(
            new URL("../cli/opencode-app-server-proxy.cjs", import.meta.url),
          ));
    const acpxSidecarPath =
      this.options.acpxSidecarPath ??
      (provider === "acpx" && !this.options.runnerFilesystemRoot
        ? resolveBuildOwnedCliArtifact("acpx-runtime-sidecar.cjs")
        : fileURLToPath(
            new URL("../cli/acpx-runtime-sidecar.cjs", import.meta.url),
          ));
    const providerNodeCommand =
      this.options.providerNodeCommand ?? process.execPath;
    const cursorCloudProxyPath = provider === "cursor_cloud"
      ? this.options.cursorCloudProxyPath ?? resolveBuildOwnedCliArtifact("cursor-cloud-app-server-proxy.cjs") : undefined;
    const runnerCursorCloudLaunchProfile = cursorCloudProxyPath ? {
      command: providerNodeCommand,
      commandSha256: this.options.providerNodeCommandSha256 ?? `sha256:${createHash("sha256").update(readFileSync(providerNodeCommand)).digest("hex")}`,
      proxyScript: cursorCloudProxyPath,
      proxyScriptSha256: this.options.cursorCloudProxySha256 ?? `sha256:${createHash("sha256").update(readFileSync(cursorCloudProxyPath)).digest("hex")}`,
    } : undefined;

    const effectiveCodexCommand = provider === "codex"
      ? this.options.codexCommand ?? resolveCodexCommand(undefined, this.options.environment, String(params.cwd ?? tmpdir()))
      : undefined;
    const opencodeExecutable =
      provider === "opencode"
        ? resolveRunnerOpenCodeExecutable(this.options)
        : null;
    const runnerAcpxLaunchProfile =
      provider === "acpx"
        ? acpxRunnerLaunchProfile(
            this.options,
            providerNodeCommand,
            acpxSidecarPath,
            identity,
          )
        : undefined;
    const runnerOpenCodeLaunchProfile =
      provider === "opencode"
        ? opencodeRunnerLaunchProfile(
            this.options,
            providerNodeCommand,
            opencodeProxyPath,
            opencodeExecutable!,
          )
        : undefined;
    if (
      this.options.runnerFilesystemRoot &&
      (provider === "opencode" || provider === "acpx")
    ) {
      const providerPaths = [
        ["provider Node", providerNodeCommand],
        ...(provider === "opencode"
          ? [["OpenCode proxy", opencodeProxyPath], ["OpenCode executable", opencodeExecutable!]] as const
          : [["ACPX sidecar", acpxSidecarPath]] as const),
      ] as const;
      assertRemoteProviderPathsNotControllerHost(
        this.options.providerPackRoot,
        providerPaths,
      );
      if (!this.options.providerNodeCommand) {
        throw new Error(
          "runner_remote_provider_launch_unprepared: remote JS provider omitted its provider-pack Node executable",
        );
      }
      if (provider === "opencode" && !this.options.opencodeProxyPath) {
        throw new Error(
          "runner_remote_provider_launch_unprepared: remote OpenCode omitted its packaged proxy",
        );
      }
      if (provider === "acpx" && !this.options.acpxSidecarPath) {
        throw new Error(
          "runner_remote_provider_launch_unprepared: remote ACPX omitted its packaged sidecar",
        );
      }
    }
    this.#authorizedTools = authorizedToolSetForProvider(
      provider,
      dynamicTools,
    );
    const acpxAgent =
      provider === "acpx" ? (this.options.acpxAgent ?? "codex") : null;
    const unboundBaseInstructions = String(
      params.developerInstructions ?? params.baseInstructions ?? "You are a Paperclip agent.",
    );
    const baseInstructions =
      sourceRuntimeContext && runtimeContext
        ? unboundBaseInstructions.replaceAll(
            sourceRuntimeContext.instructions.bundle.rootPath,
            runtimeContext.instructions.bundle.rootPath,
          )
        : unboundBaseInstructions;
    const completionContract = record(params.completionContract);
    const runAttachTemplate = {
      observeCredentials: this.options.observeCredentials !== false,
      authorizedTools: this.#authorizedTools,
      ...(completionContract.revision && Array.isArray(completionContract.criterionIds)
        ? { completionContract } : {}),
      provider: createRunnerProviderLaunch(runnerProviderLaunchRequirements(
        this.options, identity, params, runtimeContext, baseInstructions,
      ), {
        options: this.options, root: this.#root, cwd: String(params.cwd ?? tmpdir()),
        codexHome, providerNodeCommand, codexCommand: effectiveCodexCommand,
        opencodeProxyPath, acpxSidecarPath, cursorCloudProxyPath,
      }),
    };
    return { runAttachTemplate, runnerAcpxLaunchProfile, runnerOpenCodeLaunchProfile, runnerCursorCloudLaunchProfile,
      environment: withRunnerdProviderTrace(
        createCapabilityRunnerdProviderEnvironment({
          provider,
          options: {
            ...this.options,
            stateDirectory: this.#root,
            acpxAgent: acpxAgent ?? undefined,
          },
          identity,
          codexHome,
          runtimeContextPath,
          hasRuntimeContext: runtimeContext !== null,
          acpxSidecarPath,
        }),
        this.options.environment,
      ),
      preparedLaunch: undefined,
    };

    }

  async #start(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const work = () => this.#withAdmissionClock(() => this.#withStartupSteps("bootstrap", () => this.#startWork(params)));
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.cold_start", work) : work();
  }

  /**
   * Time this startup's sub-steps for the controller's run log. A nested
   * startup (exact adoption from thread/start) keeps the outer clock.
   */
  async #withStartupSteps<T>(mode: RunnerdStartupStep["mode"], work: () => Promise<T>): Promise<T> {
    const onStep = this.options.onStartupStep;
    if (!onStep || this.#startupSteps !== null) return work();
    let open: { name: RunnerdStartupStep["name"]; startedAtMs: number } | null = null;
    const close = (outcome: RunnerdStartupStep["outcome"]) => {
      if (!open) return;
      const step = { ...open, mode, endedAtMs: Date.now(), outcome };
      open = null;
      try { onStep(step); } catch { /* Diagnostics never change startup. */ }
    };
    this.#startupSteps = {
      begin: name => { close("ok"); open = { name, startedAtMs: Date.now() }; },
      advance: (from, to) => {
        if (open?.name !== from) return;
        close("ok");
        open = { name: to, startedAtMs: Date.now() };
      },
      end: () => close("ok"),
    };
    try {
      const value = await work();
      close("ok");
      return value;
    } catch (error) {
      close("failed");
      throw error;
    } finally {
      this.#startupSteps = null;
    }
  }

  /** Runner state held by an external Runner host (a plugin task or a sandbox). */
  #externalRunnerStateArchive(source: Record<string, unknown>): RunnerStateArchive {
    const relaunched = this.options.relaunchReleasedRunner;
    if (relaunched) {
      if (!this.options.runnerProcessLauncher || !recoveryIdentityMatches(controlPlaneIdentity(source), relaunched)) {
        throw new Error("native_runner_released_source_mismatch");
      }
      const unavailable = () => Promise.reject(new Error("native_runner_released_state_archived_by_launch"));
      return { archivedByLaunch: true, read: unavailable, archive: unavailable };
    }
    const { readRunnerState, prepareExternalRunnerState, archiveExternalRunnerState } = this.options;
    if (readRunnerState === undefined || archiveExternalRunnerState === undefined) {
      throw new Error("native_runner_prp_run_rotation_unavailable");
    }
    return {
      // Prepare the host only to read live state. A resumed rotation finds
      // that state already archived, and preparing again could re-stage it.
      read: async () => {
        await prepareExternalRunnerState?.();
        return readRunnerState();
      },
      archive: archiveExternalRunnerState,
    };
  }

  async #startWork(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.#core !== null)
      throw new Error("PRP provider thread is already started");
    if (this.options.adoptExistingRunner) {
      // A crash can precede the first driver checkpoint even though runnerd
      // already opened the provider. Exact process adoption must reuse that
      // authority instead of enqueueing another run.prepare/session.open pair.
      await this.#resume();
      return this.#openedThreadResponse(params);
    }
    this.#startupSteps?.begin("runner.control_plane.open");
    const token = randomUUID().replaceAll("-", "");
    const identity = this.options.prpIdentity ?? {
      runnerInstanceId: `runner_lab_${token}`,
      environmentLeaseId: `lease_lab_${token}`,
      runId: `run_lab_${token}`,
      normalizedSessionId: `session_lab_${token}`,
      turnId: `turn_lab_${token}`,
      itemId: `item_lab_${token}`,
    };
    const runnerBinaryPath =
      this.options.runnerBinary ?? (this.options.prepareLaunch ? "paperclip-runnerd" : defaultCapabilityRunnerdBinary());
    const runnerArtifact = this.options.runnerArtifact ?? approvedRunnerArtifact(runnerBinaryPath);
    this.#durableTurnId = identity.turnId;
    this.#eventIdentity = structuredClone(identity);
    const dynamicTools = Array.isArray(params.dynamicTools)
      ? params.dynamicTools.map(record)
      : [];
    const authorityRunId = this.#authorityRunId;
    this.#captureRetainedSourceIdentity();
    const core = new DurablePrpControlPlane({
      stateDirectory: resolve(this.#root, "control-plane"),
      identity,
      expectedRunnerVersion: runnerArtifact.version,
      expectedRunnerDigest: runnerArtifact.digest,
      onProtocolIntegrityError: (error) => this.#failTransport(error),
      // The runner process is up once it authenticates; provider work follows.
      onAuthenticatedConnection: () => this.#startupSteps?.advance("runner.process.launch", "provider.session.load"),
      get authorityRunId() { return authorityRunId(); },
      semanticInputMode: this.#retainsSourceInputs() || this.options.recoveryPurpose === "stop_cleanup" ? "retain_only" : "dispatch",
      onSemanticToolInput: this.options.recoveryPurpose === "stop_cleanup" ? undefined : (call) => this.#dispatchSemanticToolInput(call),
      recoverSemanticToolInput: this.options.recoveryPurpose === "stop_cleanup" ? undefined : call => this.#recoverSemanticToolInput(call),
      onCommittedEvent: async (event) => {
        const source = this.#sourceAccountingIdentity();
        if (source && event.runId === source.runId) {
          if (!this.options.onRecoveryAccountingEvent && this.options.onAccountingEvent) throw new Error("native_runner_source_accounting_unavailable");
          await this.options.onRecoveryAccountingEvent?.(event, source);
        } else await this.options.onAccountingEvent?.(event);
        if (event.eventType === "auth.credentials.updated") {
          this.#observedCredentialsRevision += 1;
          this.#cachedLivePreparedLaunch = null;
          await this.options.onCredentialsUpdated?.(event);
        }
      },
      connectionLeaseTtlMs: 60 * 60 * 1_000,
    });
    this.#core = core;
    this.#followCommittedEvents(core);
    this.#carriedCommandCount = Math.max(
      core.store.state.compactedThroughControllerSeq ?? 0,
      core.store.state.commands.at(-1)?.controllerSeq ?? 0,
    );
    // Externally launched runners own their state directory (for example in a
    // Daytona sandbox). Do not create an empty controller-side placeholder:
    // prior-run authority checks must be able to distinguish absent remote
    // state from malformed direct state.
    if (this.options.runnerStateDirectory === undefined && !this.options.prepareLaunch) {
      mkdirSync(resolve(this.#root, "runner"), {
        recursive: true,
        mode: 0o700,
      });
    }
    const unclaimedBootstrap = core.unclaimedBootstrapCheckpoint();
    this.#startupSteps?.begin("runner.runtime.stage");
    const prepared = await this.#prepareLaunch(params, identity, dynamicTools);
    this.#startupSteps?.end();
    const { runAttachTemplate, preparedLaunch } = prepared;
    this.#runAttachTemplate = structuredClone(runAttachTemplate);
    if (unclaimedBootstrap) {
      core.replaceUnclaimedBootstrapAttachTemplate(
        runAttachTemplate,
        preparedLaunch
          ? { identity, configurationId: preparedLaunch.prepared.configurationId,
            launchPolicy: preparedLaunchPolicy(preparedLaunch.requirements) }
          : undefined,
      );
      if (preparedLaunch) {
        await new RunnerLaunchPreparationStore(this.#root).saveAsync(
          preparedLaunch.requirements,
          preparedLaunch.prepared,
          core.store.state.identity,
          { replaceExisting: true },
        );
      }
      this.#openingCommandId = core.store.state.commands[1]?.commandId ?? null;
    } else {
      if (preparedLaunch) {
        await new RunnerLaunchPreparationStore(this.#root).saveAsync(
          preparedLaunch.requirements,
          preparedLaunch.prepared,
          core.store.state.identity,
          { activeConfigurationId: core.preparedLaunchConfigurationId?.(core.store.state.identity) },
        );
        core.persistPreparedLaunchConfiguration(
          identity,
          preparedLaunch.prepared.configurationId,
          preparedLaunchPolicy(preparedLaunch.requirements),
        );
      }
      core.persistRunAttachTemplate(runAttachTemplate);
      core.queueCommand("run.prepare", runAttachTemplate);
      const opening: { commandId?: string } | undefined = core.queueCommand("session.open", { reuse: "same_session" });
      this.#openingCommandId = opening?.commandId ?? null;
    }
    const registration = this.options.controlPlaneRegistration
      ? await this.#registerControlPlane(core)
      : null;
    this.#startupFailureCode =
      registration?.startupFailureCode ?? "runner_local_connect_failed";
    if (registration === null) await core.start();
    else {
      this.#controlPlaneCheckpoint = registration.checkpoint ?? null;
      this.#controlPlaneRelease = registration.release;
    }
    if (this.#closed && this.#startupDrainTimedOut) {
      const release = this.#controlPlaneRelease;
      this.#controlPlaneRelease = null;
      await release?.();
    }
    this.#assertStartupOpen();
    const bootstrapTicket = core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
    const overlapBootstrapCheckpointFlush = Boolean(this.options.runnerProcessLauncher);
    const pendingBootstrapCheckpointFlush = overlapBootstrapCheckpointFlush
      ? core.flushCheckpoint().then(
          (): PromiseSettledResult<void> => ({ status: "fulfilled", value: undefined }),
          (reason): PromiseSettledResult<void> => ({ status: "rejected", reason }),
        )
      : null;
    if (!overlapBootstrapCheckpointFlush) {
      await core.flushCheckpoint();
    }
    let handle!: RunnerProcessHandle;
    try {
      this.#assertStartupOpen();
      // Prove confinement off the event loop; the launch below reads the cached result.
      if (prepared.runnerOpenCodeLaunchProfile) {
        await this.#awaitConfinementProbe();
        // A stop or close during the probe must not start a runner afterward.
        this.#assertStartupOpen();
      }
      this.#startupSteps?.begin("runner.process.launch");
      handle = spawnRunner({
        connection: registration?.connection ?? {
          mode: "connect",
          connectUrl: registration?.connectUrl ?? core.connectUrl,
        },
        stateDirectory:
          this.options.runnerStateDirectory ?? resolve(this.#root, "runner"),
        identity,
        ticket: bootstrapTicket,
        maxOutboxBytes: RUNNERD_MAX_OUTBOX_BYTES,
        p0ReserveBytes: RUNNERD_P0_RESERVE_BYTES,
        maxRuntimeMs: 0,
        ...(this.options.acpxCandidateAdmission ? { maxLifetimeMs: Math.max(1, this.options.acpxCandidateAdmission.expiresAt - Date.now()) } : {}),
        reconnectGraceMs: runnerProcessReconnectGraceMs(this.options),
        lifecyclePolicy: this.options.lifecyclePolicy,
        runnerBinaryPath,
        runnerVersion: runnerArtifact.version,
        runnerDigest: runnerArtifact.digest,
        acpxLaunchProfile: prepared.runnerAcpxLaunchProfile,
        opencodeLaunchProfile: prepared.runnerOpenCodeLaunchProfile,
        cursorCloudLaunchProfile: prepared.runnerCursorCloudLaunchProfile,
        environment: prepared.environment,
        diagnosticsDirectory: resolve(this.#root, "diagnostics"),
        confinement: this.options.runnerConfinement,
        processLauncher: this.options.runnerProcessLauncher,
        isRunnerConnected: () => core.activeRunnerConnectionCount() > 0,
        refreshBootstrapTicket: () => this.#refreshBootstrapTicket(core),
      });
      this.#handle = handle;
      this.#watchRunner(handle);
      if (!this.options.runnerProcessLauncher) crashPoint("runner.process.after_spawn_before_identity");
      await this.#publishSpawnedProcess(handle);
      this.#assertStartupOpen();
      registration?.prefetchEndpoint?.();
      await registration?.activate?.();
      this.#assertStartupOpen();
      if (registration?.failure) {
        void registration.failure.catch((error: unknown) => {
          this.#failTransport(
            error instanceof Error ? error : new Error(String(error)),
          );
        });
      }
      await this.#awaitRegistrationReady(registration?.ready);
      if (pendingBootstrapCheckpointFlush !== null) {
        const flushResult = await pendingBootstrapCheckpointFlush;
        if (flushResult.status === "rejected") throw flushResult.reason;
      }
      this.#assertStartupOpen();
    } finally {
      if (pendingBootstrapCheckpointFlush !== null) {
        await pendingBootstrapCheckpointFlush;
      }
    }
    this.#evidence.runnerPid = handle.child.pid ?? null;
    this.#evidence.runnerProcessGroupId = handle.processGroupId ?? null;
    this.#publish();
    this.#startPump();
    await this.#waitCommand("run.prepare", undefined, undefined, true);
    this.#startupSteps?.advance("runner.process.launch", "provider.session.load");
    // Compute the cold admission deadline after registration and run.prepare so
    // remote runtime staging does not spend the session.open budget.
    const admissionDeadline = this.#coldAdmissionDeadline();
    await this.#waitCommand("session.open", undefined, admissionDeadline, true);
    const openedCommand = this.#openingCommandId
      ? core.getCommand(this.#openingCommandId)
      : core.store.state.commands.find((candidate) => candidate.type === "session.open");
    const bootstrapTiming = record(record(openedCommand?.result).result).bootstrapTiming;
    if (bootstrapTiming && typeof bootstrapTiming === "object" && !Array.isArray(bootstrapTiming)) {
      this.#diagnostic(`codex_bootstrap_timing ${JSON.stringify(bootstrapTiming)}`);
    }
    await this.#waitForProviderIdentity(undefined, admissionDeadline);
    this.#startupSteps?.end();
    this.#startupComplete = true;
    this.#diagnostic("runnerd authenticated to the durable PRP control plane");
    return this.#openedThreadResponse(params);

    }

  #openedThreadResponse(params: Record<string, unknown>): Record<string, unknown> {
    const provider = this.options.provider ?? "codex";
    const acpxAgent = this.options.acpxAgent ?? "codex";
    return {
      model: this.#observedProviderModel,
      ...this.#preparedThreadWorkingDirectory(),
      thread: {
        id: this.#threadId,
        sessionId: this.#sessionId,
        ...(this.#providerIdentity === null
          ? {}
          : { providerIdentity: structuredClone(this.#providerIdentity) }),
        model: params.model,
        modelProvider: openedThreadModelProvider(provider, acpxAgent, params.model),
      },
    };
  }

  async #prepareCandidateConversationResume(params: Record<string, unknown>): Promise<void> {
    const candidate = this.options.acpxCandidateAdmission;
    const prior = this.options.resumeProviderSession;
    if (!candidate || !prior || this.#core || this.#startupOperation
      || params.threadId !== prior.driverSessionId || params.model !== candidate.model
      || typeof params.cwd !== "string" || params.cwd !== this.options.resumeWorkingDirectory
      || existsSync(resolve(this.#root, "control-plane", "control-plane-state.json"))
      || existsSync(resolve(this.#root, "runner", "runner-state.json"))) {
      throw new Error("ACPX candidate continuation requires a fresh daemon and the exact current conversation selection");
    }
    parseAcpxCandidateAdmission(candidate, { companyId: candidate.companyId, agent: "antigravity", model: String(params.model) });
    this.#checkpointProviderIdentityExpectation = {
      driverSessionId: prior.driverSessionId, providerSessionId: prior.providerSessionId!,
      providerIdentity: structuredClone(record(prior.providerIdentity)),
    };
    await this.#trackStartup(() => this.#start(params));
    if (!this.#checkpointProviderIdentityConfirmed) throw new Error("ACPX candidate continuation has no verified native conversation receipt");
  }

  async #resume(): Promise<void> {
    const canRefuseReleasedRunnerReuse = Boolean(
      this.options.relaunchReleasedRunner !== undefined ||
        (this.options.adoptExistingRunner !== undefined && this.options.releaseResume?.releasedSource),
    );
    const preResumeSnapshot = canRefuseReleasedRunnerReuse
      ? capturePreActivationResumeSnapshot(this.#root)
      : null;

    const work = async () => {
      try {
        return await this.#withAdmissionClock(() =>
          this.#withStartupSteps("resume", () => this.#resumeWork()),
        );
      } catch (error) {
        if (preResumeSnapshot !== null && isUnavailableRunnerReuseError(error)) {
          const core = this.#core;
          const adoptedClaimRefused =
            this.options.adoptExistingRunner !== undefined &&
            Boolean(this.options.releaseResume?.releasedSource) &&
            (core === null ||
              (this.#releaseEpisode?.claimAttempted === true
                ? this.#releaseEpisode.claimRolledBack === true
                : core.isUnauthenticatedPreActivationState()));
          const unauthenticatedRotationRefused =
            !adoptedClaimRefused &&
            preResumeSnapshot.sourceIdentity !== null &&
            (core === null || core.isUnauthenticatedPreActivationState());
          if (adoptedClaimRefused || unauthenticatedRotationRefused) {
            if (core !== null) {
              core.suppressExternalMarkerWrite();
              await core.stop().catch(() => undefined);
              this.#core = null;
            }
            this.#cachedLivePreparedLaunch = null;
            this.#lastPreparedRequirements = null;
            restorePreActivationResumeDirectory(
              this.#root,
              preResumeSnapshot,
              adoptedClaimRefused ? "adopted" : "relaunch",
            );
          }
        }
        throw error;
      }
    };
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.resume", work) : work();
  }

  /**
   * One stopped-time clock per admission (startup, recovery, or a turn start);
   * a nested admission keeps the outer one. It covers the Runner command
   * barriers, the provider-identity wait, and turn.start with its start-event
   * and snapshot waits. The warm-transition and source-attachment reconnect
   * polls keep their own wall-clock grace deadlines.
   */
  async #withAdmissionClock<T>(work: () => Promise<T>): Promise<T> {
    if (this.#admissionClock !== null) return work();
    const clock = new RunnerStallLedger();
    const stopWatching = clock.watch();
    this.#admissionClock = clock;
    try {
      return await work();
    } finally {
      stopWatching();
      if (this.#admissionClock === clock) this.#admissionClock = null;
    }
  }

  /** Wall time, or the admission clock while a startup, recovery, or turn start runs. */
  #waitNow(): number {
    return this.#admissionClock?.now() ?? Date.now();
  }

  /** Moves a wall-clock deadline onto the admission clock, without the stops already credited. */
  #onWaitClock(wallDeadline: number): number {
    const clock = this.#admissionClock;
    if (clock === null) return wallDeadline;
    clock.now();
    return wallDeadline - clock.creditedMs;
  }

  async #resumeWork(): Promise<void> {
    if (this.options.acpxCandidateAdmission?.agent === "antigravity") throw new Error("ACPX candidate durable runner recovery is not admitted");
    this.#startupSteps?.begin("runner.runtime.stage");
    let desiredIdentity = this.options.prpIdentity;
    if (desiredIdentity === undefined) {
      throw new Error("PRP provider resume state is unavailable");
    }
    const controlPlaneDirectory = resolve(this.#root, "control-plane");
    const controlPlaneStatePath = resolve(
      controlPlaneDirectory,
      "control-plane-state.json",
    );
    const supportsWarmRecovery =
      this.options.provider === undefined ||
      this.options.provider === "codex" ||
      this.options.provider === "opencode" ||
      this.options.provider === "acpx";
    const localStateOwner =
      this.options.readRunnerState === undefined &&
      this.options.runnerStateDirectory === undefined &&
      this.options.runnerFilesystemRoot === undefined && !this.options.prepareLaunch;
    const supportsColdRotation = supportsWarmRecovery ||
      ((this.options.provider === "cursor_cloud" ||
        this.options.provider === "azure_foundry" ||
        (this.options.provider === "aws_agentcore" && Boolean(this.options.awsAgentCoreRuntimeProfile))) &&
        localStateOwner);
    const localRunnerStatePath = resolve(
      this.#root,
      "runner",
      "runner-state.json",
    );
    let candidateRunnerState =
      localStateOwner && existsSync(localRunnerStatePath)
        ? readRunnerState(localRunnerStatePath)
        : null;
    const hasRunnerWarmBoundary =
      candidateRunnerState?.warmTransition !== undefined ||
      candidateRunnerState?.schema ===
        "paperclip.runner.durable.state.warm-transition.v1";
    let controlPlaneState: Record<string, unknown> | null;
    // Set when the active control plane was a restored copy of authority that
    // an earlier attempt already rotated away from (see takeCommittedRotation).
    let committedRotationSource: Record<string, unknown> | null = null;
    try {
      controlPlaneState = existsSync(controlPlaneStatePath)
        ? readControlPlaneState(controlPlaneDirectory)
        : null;
      // Normalize before any check trusts the active copy. Every later lane
      // then sees the same archive-only state that the rotation committed.
      if (controlPlaneState && supportsColdRotation) {
        committedRotationSource = takeCommittedRotation(this.#root, controlPlaneState);
        if (committedRotationSource) controlPlaneState = null;
      }
    } catch (error) {
      if (supportsColdRotation && localStateOwner && !hasRunnerWarmBoundary) {
        quarantineLocalRuntimeState(this.#root, error);
      }
      throw error;
    }
    let identity = controlPlaneState
      ? controlPlaneIdentity(controlPlaneState)
      : desiredIdentity;
    const predecessor = this.#authorityRunId() !== undefined
      && this.#authorityRunId() !== identity.runId && recoveryIdentityMatches(identity, desiredIdentity);
    const lostPredecessor = predecessor && !this.options.adoptExistingRunner;
    if (predecessor && (!controlPlaneState || !recoveryIdentityMatches(identity, desiredIdentity)
      || controlPlaneState.warmTransition || controlPlaneState.stagedRunAttachment
      || (Array.isArray(controlPlaneState.commands) && controlPlaneState.commands.some(entry => {
        const command = record(entry);
        return command.status === "pending" && !isRunnerRecoveryMaintenanceCommand(String(command.type));
      })))) {
      throw new Error("native_runner_source_reconciliation_requires_exact_authority");
    }
    if (lostPredecessor && (!["codex", "acpx"].includes(this.options.provider ?? "codex") || this.options.acpxCandidateAdmission)) throw new Error("native_runner_recovery_integrity_unsupported");
    const recoveryCapability = this.options.provider === "acpx" ? this.options.acpxSourceRecoveryVersion : this.options.codexSourceRecoveryVersion;
    if (lostPredecessor && recoveryCapability !== 1) {
      throw new Error("native_runner_recovery_integrity_unsupported");
    }
    const hasControlPlaneWarmBoundary =
      controlPlaneState?.warmTransition !== undefined ||
      controlPlaneState?.schema ===
        "paperclip.runner.durable.control-plane-state.warm-transition.v1";
    const hasPendingWarmAttachment =
      Array.isArray(controlPlaneState?.commands) &&
      controlPlaneState.commands.some((entry) => {
        const command = record(entry);
        return (
          command.type === "run.attach" &&
          command.status === "pending" &&
          record(command.payload).paperclipNextAuthority !== undefined
        );
      });
    if (
      !lostPredecessor && this.options.readRunnerState &&
      controlPlaneState &&
      (hasControlPlaneWarmBoundary ||
        controlPlaneState.completedWarmTransition !== undefined ||
        hasPendingWarmAttachment)
    ) {
      if (!this.options.adoptExistingRunner && !hasControlPlaneWarmBoundary && !hasPendingWarmAttachment) {
        await this.options.prepareExternalRunnerState?.();
      }
      candidateRunnerState = await this.options.readRunnerState();
    }
    const staged = inspectStagedRunAttachment(controlPlaneState, desiredIdentity);
    if (controlPlaneState?.stagedRunAttachment !== undefined && staged === null) {
      throw new Error("native_runner_staged_attachment_binding_mismatch");
    }
    let warmRecovery: {
      runnerState: Record<string, unknown>;
      runnerIdentity: DurableRecoveryIdentity;
      transitionId: string;
      commandId: string;
      proof: NonNullable<ReturnType<typeof inspectWarmRunTransition>>;
      port?: number;
    } | null = null;
    const hasWarmBoundary =
      hasControlPlaneWarmBoundary ||
      hasRunnerWarmBoundary ||
      candidateRunnerState?.warmTransition !== undefined ||
      candidateRunnerState?.schema ===
        "paperclip.runner.durable.state.warm-transition.v1";
    if (hasWarmBoundary) {
      // This lane must precede ordinary archive/identity-rebinding recovery.
      // No malformed or unsupported transition is reinterpreted as legacy.
      if (
        (!localStateOwner && !this.options.readRunnerState) ||
        !supportsWarmRecovery ||
        !controlPlaneState ||
        !candidateRunnerState ||
        (this.options.controlPlaneRegistration !== undefined &&
          this.options.warmTransitionRegistrationMode !== "routed_connect"
          && !(staged && this.options.adoptExistingRunner && this.options.warmTransitionRegistrationMode === "routed_same_endpoint")) ||
        (this.options.adoptExistingRunner !== undefined && !staged)
      ) {
        throw new Error(
          "native_runner_warm_transition_requires_exact_owned_endpoint",
        );
      }
      const artifact = this.options.runnerArtifact ?? approvedRunnerArtifact(
        this.options.runnerBinary ?? defaultCapabilityRunnerdBinary(),
      );
      const proof = inspectWarmRunTransition({
        controlPlaneState,
        runnerState: candidateRunnerState,
        expectedNewIdentity: desiredIdentity,
        expectedRunnerVersion: artifact.version,
        expectedRunnerDigest: artifact.digest,
      });
      if (!proof)
        throw new Error("native_runner_warm_transition_snapshot_mismatch");
      const receipt = proof.receipt;
      const connection = receipt.connection;
      const endpoint =
        typeof connection.connectUrl === "string"
          ? new URL(connection.connectUrl)
          : null;
      if (
        (connection.mode !== "connect" && !((connection.mode === "listen" || connection.mode === "external" && this.options.readRunnerState) && staged
          && this.options.adoptExistingRunner && this.options.controlPlaneRegistration
          && this.options.warmTransitionRegistrationMode === "routed_same_endpoint")) ||
        (connection.mode === "connect" && (endpoint === null || endpoint.search || endpoint.hash || endpoint.username || endpoint.password)) ||
        (!this.options.controlPlaneRegistration &&
          (endpoint === null || endpoint.protocol !== "ws:" ||
            endpoint.hostname !== "127.0.0.1" ||
            endpoint.pathname !== "/durableRecovery/connect" ||
            !endpoint.port))
      ) {
        throw new Error("native_runner_warm_transition_snapshot_mismatch");
      }
      warmRecovery = {
        runnerState: candidateRunnerState,
        runnerIdentity: proof.runnerIdentity,
        proof,
        transitionId: receipt.transitionId,
        commandId: receipt.commandId,
        ...(!this.options.controlPlaneRegistration
          ? { port: Number(endpoint!.port) }
          : {}),
      };
      // Fence concurrent public work before exposing the core or awaiting
      // route/materialization hooks, not merely after activation finishes.
      this.#pendingWarmRecoveryCompletion = {
        transitionId: receipt.transitionId,
        identity: structuredClone(desiredIdentity),
      };
    }
    const completedStaged = staged && recoveryIdentityMatches(identity, staged.targetIdentity)
      && record(record(controlPlaneState?.completedWarmTransition).receipt).commandId === staged.commandId;
    const queuedSourceAttachment = staged && staged.commandId !== null && warmRecovery === null
      && recoveryIdentityMatches(identity, staged.sourceIdentity) ? staged : null;
    if (queuedSourceAttachment && !this.options.adoptExistingRunner) {
      throw new Error("native_runner_queued_attachment_requires_verified_live_source");
    }
    let sourceAttachmentTarget: DurableRecoveryIdentity | null = null;
    if (controlPlaneState && warmRecovery === null && (this.options.provider ?? "codex") === "codex"
      && !this.options.prepareLaunch && (staged || this.options.onStagedRunAttachment || this.options.onRecoveryAccountingEvent)
      && identity.runId !== desiredIdentity.runId) {
      // Restore and acknowledge the source under its own authority. The target
      // remains a durable, undispatched intent until every old obligation settles.
      if (!this.options.adoptExistingRunner) {
        if (localStateOwner) {
          if (!candidateRunnerState) throw new Error("native_runner_authority_rotation_state_unavailable");
          assertStagedSourceSuspendState(candidateRunnerState, controlPlaneState, identity);
        } else {
          if (!this.options.readRunnerState || !this.options.prepareExternalRunnerState) throw new Error("native_runner_prp_run_rotation_unavailable");
          await this.options.prepareExternalRunnerState();
          candidateRunnerState = await this.options.readRunnerState();
          assertStagedSourceSuspendState(candidateRunnerState, controlPlaneState, identity);
        }
      } else if (candidateRunnerState === null && this.options.readRunnerState) {
        candidateRunnerState = await this.options.readRunnerState();
      }
      sourceAttachmentTarget = queuedSourceAttachment ? null : desiredIdentity;
      desiredIdentity = identity;
      this.#sourceRecoveryIdentity = structuredClone(identity);
      this.#sourceAttachmentDeadline = Date.now() + (this.options.runnerReconnectGraceMs ?? 5_000);
    } else if (staged && !completedStaged && !warmRecovery) {
      throw new Error("native_runner_staged_attachment_profile_unsupported");
    }
    if (warmRecovery && staged) {
      this.#sourceRecoveryIdentity = structuredClone(staged.sourceIdentity);
      this.#sourceAttachmentDeadline = Date.now() + (this.options.runnerReconnectGraceMs ?? 5_000);
    }
    const exactAuthority =
      controlPlaneState !== null &&
      identity.runnerInstanceId === desiredIdentity.runnerInstanceId &&
      identity.environmentLeaseId === desiredIdentity.environmentLeaseId &&
      identity.runId === desiredIdentity.runId &&
      identity.normalizedSessionId === desiredIdentity.normalizedSessionId &&
      identity.turnId === desiredIdentity.turnId &&
      identity.itemId === desiredIdentity.itemId;
    let rotatedAuthority = false;
    // One rotation path serves every provider and Runner placement. Only the
    // Runner state store differs between a local and an external Runner.
    let rotationSource: Record<string, unknown> | null = null;
    if (controlPlaneState === null) {
      if (!supportsColdRotation) {
        throw new NativeRunnerResumeStateUnavailableError();
      }
      // An interrupted rotation leaves only its archive marker.
      rotationSource = committedRotationSource ?? latestArchivedControlPlaneState(
        this.#root,
        desiredIdentity,
      );
      if (!rotationSource) {
        throw new NativeRunnerResumeStateUnavailableError();
      }
    } else if (!exactAuthority && warmRecovery === null) {
      if (!supportsColdRotation) {
        throw new Error("native_runner_prp_run_rotation_unavailable");
      }
      rotationSource = controlPlaneState;
    } else if (
      localStateOwner &&
      !existsSync(resolve(this.#root, "runner", "runner-state.json"))
    ) {
      quarantineLocalRuntimeState(
        this.#root,
        new Error("PRP provider resume state is unavailable"),
      );
    }
    const provider = this.options.provider ?? "codex";
    const measureResumeStep = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      this.options.measureOperation ? this.options.measureOperation(name, fn) : fn();
    let prefetchedPrepare: {
      template: Record<string, unknown>;
      requirements: RunnerProviderLaunchRequirements;
      promise: Promise<PreparedRunnerProviderLaunch>;
    } | null = null;
    if (rotationSource) {
      const priorRotationIdentity = controlPlaneIdentity(rotationSource);
      const rotationIdentityValid =
        priorRotationIdentity.runnerInstanceId === desiredIdentity.runnerInstanceId &&
        priorRotationIdentity.environmentLeaseId === desiredIdentity.environmentLeaseId &&
        priorRotationIdentity.normalizedSessionId === desiredIdentity.normalizedSessionId &&
        priorRotationIdentity.runId !== desiredIdentity.runId;
      const canPrefetchPrepareDuringRotation =
        rotationIdentityValid &&
        !localStateOwner &&
        !this.options.relaunchReleasedRunner &&
        this.options.readRunnerState !== undefined &&
        this.options.archiveExternalRunnerState !== undefined &&
        Boolean(this.options.prepareLaunch) &&
        !this.options.recoveryLaunch &&
        !this.options.adoptExistingRunner &&
        warmRecovery === null &&
        queuedSourceAttachment === null &&
        !staged &&
        sourceAttachmentTarget === null &&
        !(provider === "acpx" && this.options.acpxAgent === "copilot" && typeof this.options.baseInstructions !== "string");
      if (canPrefetchPrepareDuringRotation) {
        const preparations = new RunnerLaunchPreparationStore(this.#root);
        if (!preparations.load(desiredIdentity)) {
          const priorConfigId = Array.isArray(rotationSource.preparedLaunchConfigurations)
            ? (rotationSource.preparedLaunchConfigurations as Array<Record<string, unknown>>)
                .find((entry) => recoveryIdentityMatches(record(entry.identity), priorRotationIdentity))
                ?.configurationId
            : undefined;
          const priorTemplateProvider = record(record(rotationSource.runAttachTemplate).provider);
          const priorRecordedContext = "runtimeContext" in priorTemplateProvider
            ? ((priorTemplateProvider.runtimeContext as NativeRuntimeContextSnapshot | null) ?? null)
            : undefined;
          const previous = preparations.load(
            priorRotationIdentity,
            typeof priorConfigId === "string" ? priorConfigId : undefined,
            priorRecordedContext,
          );
          const template = rotatedRunAttachPayload(
            rotationSource,
            desiredIdentity,
            this.#authorizedTools,
            this.options.resumeCompletionContract,
          );
          const preparedContext = this.options.runtimeContext === undefined
            ? previous?.requirements.runtimeContext ?? null
            : this.options.runtimeContext;
          const preparedInstructions = this.options.baseInstructions
            ?? (previous?.requirements.runtimeContext
              ? retargetComposedInstructions(previous.requirements.instructions, previous.requirements.runtimeContext, preparedContext)
              : previous?.requirements.instructions ?? String(record(template.provider).instructions ?? ""));
          const requirements = this.#buildOwnedProviderRequirements(
            template,
            desiredIdentity,
            preparedContext,
            preparedInstructions,
          );
          const promise = measureResumeStep("runner.resume.prepare_provider", () =>
            this.#prepareOwnedProviderLaunch(requirements),
          );
          void promise.catch(() => undefined);
          prefetchedPrepare = { template, requirements, promise };
        }
      }
      try {
        controlPlaneState = await rotateAuthorityEpoch(
          this.#root,
          rotationSource,
          desiredIdentity,
          localStateOwner ? localRunnerStateArchive(this.#root) : this.#externalRunnerStateArchive(rotationSource),
        );
      } catch (error) {
        if (prefetchedPrepare !== null) {
          await prefetchedPrepare.promise.catch(() => undefined);
          prefetchedPrepare = null;
        }
        // Locally owned state is preserved aside for operator recovery.
        if (localStateOwner) quarantineLocalRuntimeState(this.#root, error);
        throw error;
      }
      identity = desiredIdentity;
      rotatedAuthority = true;
    }
    // A missing control plane either rotated from its archive above or threw.
    if (controlPlaneState === null) {
      throw new NativeRunnerResumeStateUnavailableError();
    }
    const runnerBinaryPath =
      this.options.runnerBinary ?? (this.options.prepareLaunch ? "paperclip-runnerd" : defaultCapabilityRunnerdBinary());
    let runnerArtifact = this.options.runnerArtifact ?? approvedRunnerArtifact(runnerBinaryPath);
    this.#durableTurnId = identity.turnId;
    this.#eventIdentity = structuredClone(identity);
    // Adoption authenticates the original artifact and process. Launch profiles
    // belong only to a new spawn and may reference a retired controller build.
    const preparesProviderLaunch = !this.options.prepareLaunch && !this.options.adoptExistingRunner;
    if (!this.options.prepareLaunch && provider === "codex" && (this.options.homeMode === "preconfigured" || record(record(controlPlaneState!.runAttachTemplate).provider).preconfiguredHome !== undefined)) {
      const seed = rotatedRunAttachPayload(controlPlaneState!, desiredIdentity, this.#authorizedTools, this.options.resumeCompletionContract);
      const priorHome = record(seed.provider).preconfiguredHome;
      const expectedHome = this.options.homeMode === "preconfigured"
        ? { HOME: this.options.environment!.HOME, CODEX_HOME: preconfiguredCodexHome(this.options.environment) } : undefined;
      if (JSON.stringify(priorHome) !== JSON.stringify(expectedHome)) throw new Error("runner_preconfigured_home_binding_changed");
    }
    const sourceRuntimeContext = this.options.runtimeContext ?? null;
    const runtimeContext =
      this.options.runnerRuntimeContext ?? sourceRuntimeContext;
    const localRuntimeContextPath = resolve(this.#root, "runtime-context.json");
    const runtimeContextPath = this.options.runnerFilesystemRoot
      ? resolve(this.options.runnerFilesystemRoot, "runtime-context.json")
      : localRuntimeContextPath;
    const localCodexHome = resolve(this.#root, "codex-home");
    const codexHome = this.options.homeMode === "preconfigured"
      ? preconfiguredCodexHome(this.options.environment)
      : this.options.runnerFilesystemRoot
        ? resolve(this.options.runnerFilesystemRoot, "codex-home")
        : localCodexHome;
    const opencodeProxyPath =
      (preparesProviderLaunch ? undefined : "") ?? this.options.opencodeProxyPath ??
      (provider === "opencode" && !this.options.runnerFilesystemRoot
        ? resolveBuildOwnedCliArtifact("opencode-app-server-proxy.cjs")
        : fileURLToPath(
            new URL("../cli/opencode-app-server-proxy.cjs", import.meta.url),
          ));
    const acpxSidecarPath =
      (preparesProviderLaunch ? undefined : "") ?? this.options.acpxSidecarPath ??
      (provider === "acpx" && !this.options.runnerFilesystemRoot
        ? resolveBuildOwnedCliArtifact("acpx-runtime-sidecar.cjs")
        : fileURLToPath(
            new URL("../cli/acpx-runtime-sidecar.cjs", import.meta.url),
          ));
    const providerNodeCommand =
      this.options.providerNodeCommand ?? process.execPath;
    const cursorCloudProxyPath = provider === "cursor_cloud"
      ? this.options.cursorCloudProxyPath ?? resolveBuildOwnedCliArtifact("cursor-cloud-app-server-proxy.cjs") : undefined;
    const runnerCursorCloudLaunchProfile = cursorCloudProxyPath ? {
      command: providerNodeCommand,
      commandSha256: this.options.providerNodeCommandSha256 ?? `sha256:${createHash("sha256").update(readFileSync(providerNodeCommand)).digest("hex")}`,
      proxyScript: cursorCloudProxyPath,
      proxyScriptSha256: this.options.cursorCloudProxySha256 ?? `sha256:${createHash("sha256").update(readFileSync(cursorCloudProxyPath)).digest("hex")}`,
    } : undefined;

    const opencodeExecutable =
      provider === "opencode" && preparesProviderLaunch
        ? resolveRunnerOpenCodeExecutable(this.options)
        : null;
    const runnerAcpxLaunchProfile =
      provider === "acpx" && preparesProviderLaunch
        ? acpxRunnerLaunchProfile(
            this.options,
            providerNodeCommand,
            acpxSidecarPath,
            identity,
          )
        : undefined;
    const runnerOpenCodeLaunchProfile =
      provider === "opencode" && preparesProviderLaunch
        ? opencodeRunnerLaunchProfile(
            this.options,
            providerNodeCommand,
            opencodeProxyPath,
            opencodeExecutable!,
          )
        : undefined;
    const authorityRunId = this.#authorityRunId;
    this.#captureRetainedSourceIdentity();
    const core = new DurablePrpControlPlane({
      stateDirectory: controlPlaneDirectory,
      identity,
      expectedRunnerVersion: runnerArtifact.version,
      expectedRunnerDigest: runnerArtifact.digest,
      onProtocolIntegrityError: (error) => this.#failTransport(error),
      // The runner process is up once it authenticates; provider work follows.
      onAuthenticatedConnection: () => this.#startupSteps?.advance("runner.process.launch", "provider.session.load"),
      get authorityRunId() { return authorityRunId(); },
      semanticInputMode: this.#retainsSourceInputs() || this.options.recoveryPurpose === "stop_cleanup" ? "retain_only" : "dispatch",
      onSemanticToolInput: this.options.recoveryPurpose === "stop_cleanup" ? undefined : (call) => this.#dispatchSemanticToolInput(call),
      recoverSemanticToolInput: this.options.recoveryPurpose === "stop_cleanup" ? undefined : call => this.#recoverSemanticToolInput(call),
      onCommittedEvent: async (event) => {
        const source = this.#sourceAccountingIdentity();
        if (source && event.runId === source.runId) {
          if (!this.options.onRecoveryAccountingEvent && this.options.onAccountingEvent) throw new Error("native_runner_source_accounting_unavailable");
          await this.options.onRecoveryAccountingEvent?.(event, source);
        } else await this.options.onAccountingEvent?.(event);
        if (event.eventType === "auth.credentials.updated") {
          this.#observedCredentialsRevision += 1;
          this.#cachedLivePreparedLaunch = null;
          await this.options.onCredentialsUpdated?.(event);
        }
      },
      ...(warmRecovery
        ? {
            beforeAuthenticatedConnection: async (admission) => {
              // Core policy already validated the current lease and tuple.
              // Receipt replay still needs the recovery claim, including the
              // completed-core/lost-final-ACK window. Ordinary post-ACK lease
              // reconnects no longer depend on that historical claim.
              if (
                core.store.state.warmTransition?.receipt.transitionId ===
                  warmRecovery.transitionId ||
                admission.warmTransitionId === warmRecovery.transitionId
              ) {
                await this.options.authorizeWarmTransitionRecovery?.(
                  "before_authentication",
                );
              }
            },
          }
        : {}),
      connectionLeaseTtlMs: 60 * 60 * 1_000,
    });
    this.#core = core;
    let relaunchCheckpointHold =
      this.options.relaunchReleasedRunner !== undefined
        ? core.holdCheckpointPersistenceForRun(identity.runId, { releaseOnAuthentication: true })
        : null;
    let relaunchHoldReleased = false;
    const settleRelaunchCheckpointHold = (error?: unknown): "aborted" | "released" | "none" => {
      const hold = relaunchCheckpointHold;
      if (hold === null) return "none";
      relaunchCheckpointHold = null;
      if (error !== undefined && isUnavailableRunnerReuseError(error) && core.isUnauthenticatedPreActivationState()) {
        hold.abort({ permanent: true });
        return "aborted";
      }
      relaunchHoldReleased = true;
      hold.release();
      return "released";
    };
    try {
    this.#followCommittedEvents(core);
    if (this.options.adoptExistingRunner) {
      const withdrawn = core.withdrawUndeliveredTerminalCommands();
      if (withdrawn.length > 0) {
        this.#diagnostic(`withdrew ${withdrawn.join(", ")} queued by an earlier attempt before reattaching the live runner`);
      }
    }
    this.#carriedCommandCount = Math.max(
      core.store.state.compactedThroughControllerSeq ?? 0,
      core.store.state.commands.at(-1)?.controllerSeq ?? 0,
    );
    // Reusing resources still requires current environment authorization. The
    // optional hook avoids re-preparation after controller storage is lost.
    // Existing consumers retain the preparation callback's authorization path.
    const resumeDesiredIdentity = desiredIdentity;
    const authorizeAdoption = !this.options.recoveryLaunch
      && this.options.adoptExistingRunner && this.options.authorizeRunnerAdoption;
    if (this.options.prepareLaunch && authorizeAdoption) {
      const configurationId = core.preparedLaunchConfigurationId(resumeDesiredIdentity);
      if (!configurationId) throw new Error("runner_launch_recovery_configuration_unavailable");
      await measureResumeStep("runner.resume.authorize_adoption", () => authorizeAdoption(configurationId, structuredClone(resumeDesiredIdentity)));
      this.#assertStartupOpen();
      this.#recordPreparedWorkingDirectory({ provider: record(record(controlPlaneState!.runAttachTemplate).provider) });
    }
    type RecoveryRegistration = Awaited<
      ReturnType<
        NonNullable<
          CapabilityRunnerdCodexTransportOptions["controlPlaneRegistration"]
        >
      >
    >;
    let overlappedResumeRegistration: RecoveryRegistration | null = null;
    let environmentPrepared: PreparedRunnerProviderLaunch | undefined;
    if (this.options.recoveryLaunch) {
      const requirements = this.options.recoveryLaunch.requirements;
      const template = rotatedRunAttachPayload(controlPlaneState!, resumeDesiredIdentity, this.#authorizedTools,
        this.options.resumeCompletionContract);
      environmentPrepared = await measureResumeStep("runner.resume.prepare_provider", () => this.#prepareOwnedProvider(template, resumeDesiredIdentity,
        requirements.runtimeContext, requirements.instructions, undefined, requirements));
      this.#runAttachTemplate = structuredClone(template);
    } else if (this.options.prepareLaunch && !authorizeAdoption) {
      const canOverlapResumeRegistration =
        Boolean(this.options.controlPlaneRegistration)
        && rotatedAuthority
        && !sourceAttachmentTarget
        && !warmRecovery
        && !queuedSourceAttachment
        && !staged
        && !this.options.adoptExistingRunner
        && !(provider === "acpx" && this.options.acpxAgent === "copilot" && typeof this.options.baseInstructions !== "string");
      if (prefetchedPrepare !== null) {
        const prefetched = prefetchedPrepare;
        prefetchedPrepare = null;
        if (canOverlapResumeRegistration) {
          const [prepareResult, registrationResult] = await Promise.allSettled([
            prefetched.promise,
            measureResumeStep("runner.resume.registration", () => this.#registerControlPlane(core, this.#retainsSourceInputs() ? identity : this.#sourceRecoveryIdentity ?? undefined)),
          ]);
          if (prepareResult.status === "rejected") {
            if (registrationResult.status === "fulfilled") {
              await Promise.resolve().then(() => registrationResult.value.release()).catch(() => undefined);
            }
            throw prepareResult.reason;
          }
          if (registrationResult.status === "rejected") {
            throw registrationResult.reason;
          }
          try {
            await this.#commitPreparedOwnedProvider(prefetched.template, resumeDesiredIdentity, prefetched.requirements, prepareResult.value);
          } catch (error) {
            await Promise.resolve().then(() => registrationResult.value.release()).catch(() => undefined);
            throw error;
          }
          environmentPrepared = prepareResult.value;
          overlappedResumeRegistration = registrationResult.value;
          this.#controlPlaneCheckpoint = overlappedResumeRegistration.checkpoint ?? null;
          this.#controlPlaneRelease = overlappedResumeRegistration.release;
        } else {
          const prepared = await prefetched.promise;
          await this.#commitPreparedOwnedProvider(prefetched.template, resumeDesiredIdentity, prefetched.requirements, prepared);
          environmentPrepared = prepared;
        }
        this.#runAttachTemplate = structuredClone(prefetched.template);
      } else {
      const preparations = new RunnerLaunchPreparationStore(this.#root);
      const { paperclipNextAuthority: _authority, ...savedAttachment } =
        warmRecovery ? core.getCommand(warmRecovery.commandId)!.payload : {};
      const template = warmRecovery ? structuredClone(savedAttachment)
        : rotatedRunAttachPayload(controlPlaneState!, desiredIdentity, this.#authorizedTools,
          this.options.resumeCompletionContract);
      const recordedProvider = warmRecovery
        ? core.getCommand(warmRecovery.commandId)?.payload.provider
        : exactAuthority ? record(controlPlaneState!.runAttachTemplate).provider : undefined;
      const recordedRuntimeContext =
        recordedProvider && typeof recordedProvider === "object" && "runtimeContext" in recordedProvider
          ? ((record(recordedProvider).runtimeContext as NativeRuntimeContextSnapshot | null) ?? null)
          : undefined;
      const saved = preparations.load(
        desiredIdentity,
        core.preparedLaunchConfigurationId(desiredIdentity),
        recordedRuntimeContext,
      );
      const previousControlPlaneIdentity = controlPlaneIdentity(controlPlaneState!);
      const previousTemplateProvider = controlPlaneState
        ? record(record(controlPlaneState.runAttachTemplate).provider)
        : {};
      const previousRecordedContext = "runtimeContext" in previousTemplateProvider
        ? ((previousTemplateProvider.runtimeContext as NativeRuntimeContextSnapshot | null) ?? null)
        : undefined;
      const previous = preparations.load(
        previousControlPlaneIdentity,
        core.preparedLaunchConfigurationId(previousControlPlaneIdentity),
        previousRecordedContext,
      );
      const preparedContext = this.options.runtimeContext === undefined
        ? previous?.requirements.runtimeContext
          ?? ((exactAuthority || warmRecovery !== null)
            ? (record(template.provider).runtimeContext as NativeRuntimeContextSnapshot | null | undefined) ?? null
            : null)
        : this.options.runtimeContext;
      const preparedInstructions = this.options.baseInstructions
        ?? (previous?.requirements.runtimeContext
          ? retargetComposedInstructions(previous.requirements.instructions, previous.requirements.runtimeContext, preparedContext)
          : previous?.requirements.instructions ?? String(record(template.provider).instructions ?? ""));
      let recoveryPrepared = saved?.prepared;
      let recoveryRequirements = saved?.requirements;
      if (saved) {
        if ((exactAuthority || warmRecovery !== null)
          && (recordedProvider === undefined || controllerCommandDigest(recordedProvider) !== controllerCommandDigest(saved.prepared.provider))) {
          throw new Error("runner_prepared_launch_recovery_changed");
        }
        template.provider = saved.prepared.provider;
      } else if (exactAuthority || warmRecovery !== null) {
        // Legacy adoption without authorizeRunnerAdoption still requires the
        // local launch-preparation record; fresh-controller relaunches can
        // reconstruct and validate it from the durable control-plane checkpoint.
        const configurationId = !this.options.adoptExistingRunner
          ? core.preparedLaunchConfigurationId(desiredIdentity)
          : undefined;
        if (!configurationId || !recordedProvider || typeof recordedProvider !== "object" || Array.isArray(recordedProvider)) {
          throw new Error("runner_launch_recovery_requirements_unavailable");
        }
        // The environment's configuration ID covers the whole requirements digest, so the policy a descriptor omits
        // comes from the binding rather than from the descriptor.
        const reconstructedRequirements = runnerProviderLaunchRequirements(this.options, desiredIdentity,
          recoveredRunnerLaunchParams(record(recordedProvider), core.preparedLaunchPolicy(desiredIdentity)),
          preparedContext, preparedInstructions);
        const reconstructedPrepared: PreparedRunnerProviderLaunch = {
          configurationId,
          requirementsDigest: runnerLaunchRequirementsDigest(reconstructedRequirements),
          provider: structuredClone(recordedProvider as Record<string, unknown>),
        };
        validatePreparedRunnerLaunch(reconstructedRequirements, reconstructedPrepared);
        recoveryPrepared = reconstructedPrepared;
        recoveryRequirements = reconstructedRequirements;
      }
      if (canOverlapResumeRegistration) {
        const [prepareResult, registrationResult] = await Promise.allSettled([
          measureResumeStep("runner.resume.prepare_provider", () => this.#prepareOwnedProvider(template, resumeDesiredIdentity,
            preparedContext, preparedInstructions, recoveryPrepared, recoveryRequirements)),
          measureResumeStep("runner.resume.registration", () => this.#registerControlPlane(core, this.#retainsSourceInputs() ? identity : this.#sourceRecoveryIdentity ?? undefined)),
        ]);
        if (prepareResult.status === "rejected") {
          if (registrationResult.status === "fulfilled") {
            await Promise.resolve().then(() => registrationResult.value.release()).catch(() => undefined);
          }
          throw prepareResult.reason;
        }
        if (registrationResult.status === "rejected") {
          throw registrationResult.reason;
        }
        environmentPrepared = prepareResult.value;
        overlappedResumeRegistration = registrationResult.value;
        this.#controlPlaneCheckpoint = overlappedResumeRegistration.checkpoint ?? null;
        this.#controlPlaneRelease = overlappedResumeRegistration.release;
      } else {
        environmentPrepared = await measureResumeStep("runner.resume.prepare_provider", () => this.#prepareOwnedProvider(template, resumeDesiredIdentity,
          preparedContext, preparedInstructions, recoveryPrepared, recoveryRequirements));
      }
      this.#runAttachTemplate = structuredClone(template);
      }
    }
    if (rotatedAuthority || sourceAttachmentTarget) {
      if (provider === "acpx" && this.options.acpxAgent === "copilot"
        && typeof this.options.baseInstructions !== "string") {
        throw new Error("native_runner_current_instruction_grant_unavailable");
      }
      const attachmentIdentity = sourceAttachmentTarget ?? desiredIdentity;
      const runAttachTemplate = rotatedRunAttachPayload(
        controlPlaneState,
        attachmentIdentity,
        this.#authorizedTools,
        this.options.resumeCompletionContract,
        runtimeContext,
        this.options.baseInstructions === undefined
          ? undefined
          : { text: this.options.baseInstructions, context: sourceRuntimeContext },
        preparesProviderLaunch && provider === "opencode"
          ? { command: providerNodeCommand, args: [opencodeProxyPath] }
          : undefined,
      );
      if (!this.options.prepareLaunch && provider === "codex") {
        // These controller-owned, token-free paths belong to the new run.
        // Keep the durable provider profile and thread identity unchanged.
        const recordedCommand = record(runAttachTemplate.provider).command;
        runAttachTemplate.runtimeLaunchArgs =
          createRunnerdCodexAppServerArgs({
            args: this.options.codexArgs,
            disableWebSearch: this.options.disableCodexWebSearch,
            environment: this.options.environment,
            codexHome,
            workingDirectory: this.options.resumeWorkingDirectory,
            runtimeStateRoot: this.options.runnerFilesystemRoot ?? this.#root,
            codexCommand: typeof recordedCommand === "string" ? recordedCommand : this.options.codexCommand,
            instructionWorkingCopyRoot: runtimeContext?.instructions.workingCopy?.rootPath,
            disableProjectInstructions: this.options.disableCodexProjectInstructions,
            readOnlyRoots: [
              ...trustedRuntimeReadOnlyRoots(this.options.environment),
              ...codexRuntimeContextReadOnlyRoots(
                codexHome,
                runtimeContext,
                this.options.runnerFilesystemRoot,
              ),
            ],
          });
      }
      if (environmentPrepared) {
        runAttachTemplate.provider = environmentPrepared.provider;
      }
      this.#runAttachTemplate = structuredClone(runAttachTemplate);
      if (sourceAttachmentTarget) {
        await this.options.onStagedRunAttachment?.(core, { sourceIdentity: desiredIdentity,
          targetIdentity: sourceAttachmentTarget, templateDigest: controllerCommandDigest(runAttachTemplate) });
        core.stageRunAttachment(sourceAttachmentTarget, runAttachTemplate);
      } else {
        core.persistRunAttachTemplate(runAttachTemplate);
        core.queueCommand("run.attach", runAttachTemplate);
      }
    }
    const committedEvents = core.store.state.committedEvents;
    const runAttachment = recoveredRunAttachment(core.store.state);
    // Reconnecting the exact run authority has no run.attach command to wake
    // provider restoration. Queue a unique, side-effect-free barrier before
    // runnerd starts so every provider backend restores its durable session.
    const providerCleanupStopCommandId =
      sourceAttachmentTarget !== null && candidateRunnerState?.pendingProviderCleanup != null
        ? core.prepareTurnStopForProviderCleanup(candidateRunnerState)
        : null;
    // Defer queuing runner.drain for released/cross-run adopted warm runners until
    // after the adopted connection authenticates, so a failed connection attempt does
    // not leave an unsettled runner.drain persisted in the predecessor's journal.
    const deferRecoveryProbeUntilAdoptedConnection =
      this.options.adoptExistingRunner !== undefined &&
      !sourceAttachmentTarget &&
      (this.options.releaseResume?.releasedSource !== undefined ||
        (this.#authorityRunId() !== undefined &&
          this.#authorityRunId() !== desiredIdentity.runId));
    const recoveryProbeCommandId =
      warmRecovery === null && exactAuthority && runAttachment === null
        ? `command_resume_probe_${randomUUID().replaceAll("-", "")}`
        : null;
    if (recoveryProbeCommandId !== null) {
      this.#openingCommandId = recoveryProbeCommandId;
      this.#deferredRecoveryProbeUnqueued = deferRecoveryProbeUntilAdoptedConnection;
      if (!deferRecoveryProbeUntilAdoptedConnection) {
        core.queueCommand(sourceAttachmentTarget ? "session.open" : "runner.drain", {}, recoveryProbeCommandId);
      }
    }
    // A controller retry can open the exact authority after run.attach has
    // already reached a durable outcome. Re-observe that command instead of
    // silently waiting for an identity that a failed command can never emit.
    // If attachment completed, replay only its latest identity event into the
    // transport's in-memory evidence; session events are consumed internally
    // and are not duplicated onto the provider notification stream.
    this.#eventSourceSeq =
      runAttachment !== null && runAttachment.providerIdentityEventIndex >= 0
        ? committedEvents[runAttachment.providerIdentityEventIndex]!.sourceSeq -
          1
        : core.store.state.ackedSourceSeq;
    const adoptedProviderIdentityIndex =
      latestProviderIdentityEventIndex(committedEvents);
    if (
      this.options.adoptExistingRunner &&
      exactAuthority &&
      adoptedProviderIdentityIndex >= 0
    ) {
      this.#applyProviderIdentityEvent(
        committedEvents[adoptedProviderIdentityIndex]!,
      );
    } else if (
      (exactAuthority || warmRecovery !== null) &&
      this.options.resumeProviderSession?.driverSessionId.trim() &&
      this.options.resumeProviderSession.providerSessionId?.trim()
    ) {
      this.#threadId = this.options.resumeProviderSession.driverSessionId;
      this.#sessionId = this.options.resumeProviderSession.providerSessionId;
      if (this.options.resumeProviderSession.providerIdentity !== undefined) {
        this.#providerIdentity = record(
          structuredClone(this.options.resumeProviderSession.providerIdentity),
        );
      }
      this.#checkpointProviderIdentityExpectation = {
        driverSessionId: this.#threadId,
        providerSessionId: this.#sessionId,
        providerIdentity:
          this.#providerIdentity === null
            ? null
            : structuredClone(this.#providerIdentity),
      };
      this.#diagnostic(
        this.options.adoptExistingRunner && adoptedProviderIdentityIndex < 0
          ? "restored adopted provider identity from the exact durable checkpoint after PRP event compaction; awaiting live confirmation"
          : "restored provider identity from the exact durable checkpoint; awaiting live confirmation",
      );
    }
    if (queuedSourceAttachment && this.#retainsSourceInputs() && this.options.recoveryPurpose !== "stop_cleanup"
      && this.#checkpointProviderIdentityExpectation === null) {
      if (!this.#threadId || !this.#sessionId) throw new Error("native_runner_warm_transition_completion_unproven");
      const saved = this.options.resumeProviderSession;
      this.#checkpointProviderIdentityExpectation = {
        driverSessionId: saved?.driverSessionId ?? this.#threadId,
        providerSessionId: saved?.providerSessionId ?? this.#sessionId,
        providerIdentity: saved?.providerIdentity === undefined ? this.#providerIdentity : record(saved.providerIdentity),
      };
      this.#confirmCheckpointProviderIdentity({ threadId: this.#threadId, sessionId: this.#sessionId,
        providerIdentity: this.#providerIdentity }, "committed queued attachment identity");
    }
    if (staged && !sourceAttachmentTarget) {
      await this.options.onStagedRunAttachment?.(core, { sourceIdentity: staged.sourceIdentity,
        targetIdentity: staged.targetIdentity, templateDigest: staged.templateDigest });
      if (warmRecovery && this.options.adoptExistingRunner) core.prepareWarmTransitionAdoption({
        transitionId: warmRecovery.transitionId, runnerState: warmRecovery.runnerState });
    }
    let oldTransitionRegistration: RecoveryRegistration | null = null;
    let newTransitionRegistration: RecoveryRegistration | null = null;
    this.#assertStartupOpen();
    const recoveringAttachment = warmRecovery || queuedSourceAttachment;
    const queuedCommand = queuedSourceAttachment ? core.getCommand(queuedSourceAttachment.commandId!) : undefined;
    const expectedRecoveryConnection = (warmRecovery?.proof.receipt.connection
      ?? record(queuedCommand?.payload.paperclipNextAuthority).connection) as RunnerProcessConnection | undefined;
    const recoverySource = warmRecovery?.proof.receipt.oldIdentity ?? queuedSourceAttachment?.sourceIdentity;
    const recoveryTarget = warmRecovery?.proof.receipt.newIdentity ?? queuedSourceAttachment?.targetIdentity;
    if (recoveringAttachment && this.options.controlPlaneRegistration) {
      try {
        if (!recoverySource || !recoveryTarget || !expectedRecoveryConnection
          || (expectedRecoveryConnection.mode !== "connect" && !(staged && this.options.adoptExistingRunner
            && this.options.warmTransitionRegistrationMode === "routed_same_endpoint"))) {
          throw new Error("native_runner_warm_transition_requires_exact_owned_endpoint");
        }
        oldTransitionRegistration = await measureResumeStep("runner.resume.registration", () => this.#registerControlPlane(core, recoverySource));
        this.#assertStartupOpen();
        newTransitionRegistration = await measureResumeStep("runner.resume.registration", () => this.#registerControlPlane(core, recoveryTarget));
        const connection = newTransitionRegistration.connection ?? { mode: "connect", connectUrl: newTransitionRegistration.connectUrl };
        if (durableRecoveryInternals.canonicalJson(connection) !== durableRecoveryInternals.canonicalJson(expectedRecoveryConnection)) {
          throw new Error("native_runner_warm_transition_registered_endpoint_mismatch");
        }
      } catch (error) {
        await Promise.allSettled([oldTransitionRegistration, newTransitionRegistration].map(entry => Promise.resolve().then(() => entry?.release())));
        throw error;
      }
    }
    const registration = oldTransitionRegistration && newTransitionRegistration
      ? recoveryIdentityMatches(warmRecovery?.runnerIdentity ?? queuedSourceAttachment!.sourceIdentity, recoverySource!)
        ? oldTransitionRegistration : newTransitionRegistration
      : overlappedResumeRegistration !== null
        ? overlappedResumeRegistration
        : this.options.controlPlaneRegistration
          ? await measureResumeStep("runner.resume.registration", () => this.#registerControlPlane(core, this.#retainsSourceInputs() ? identity : this.#sourceRecoveryIdentity ?? undefined)) : null;
    this.#startupFailureCode =
      registration?.startupFailureCode ?? "runner_local_connect_failed";
    if (registration === null) {
      let queuedPort: number | undefined;
      if (queuedSourceAttachment) {
        const endpoint = expectedRecoveryConnection?.mode === "connect" ? new URL(expectedRecoveryConnection.connectUrl) : null;
        if (!endpoint || endpoint.protocol !== "ws:" || endpoint.hostname !== "127.0.0.1" || endpoint.pathname !== "/durableRecovery/connect"
          || !endpoint.port || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) throw new Error("native_runner_warm_transition_snapshot_mismatch");
        queuedPort = Number(endpoint.port);
      }
      await core.start(warmRecovery?.port ?? queuedPort);
    }
    else {
      this.#controlPlaneCheckpoint = registration.checkpoint ?? null;
      this.#controlPlaneRelease =
        oldTransitionRegistration && newTransitionRegistration
          ? async () => {
              await Promise.all([
                oldTransitionRegistration!.release(),
                newTransitionRegistration!.release(),
              ]);
            }
          : registration.release;
    }
    if (this.#closed && this.#startupDrainTimedOut) {
      const release = this.#controlPlaneRelease;
      this.#controlPlaneRelease = null;
      await release?.();
    }
    this.#assertStartupOpen();
    // Route and immutable endpoint admission precedes every launch-material
    // write. A refused transition leaves its retained home/context untouched.
    if (runtimeContext !== null && preparesProviderLaunch && this.#sourceRecoveryIdentity === null) {
      writeFileSync(
        localRuntimeContextPath,
        `${JSON.stringify(runtimeContext)}\n`,
        { mode: 0o600 },
      );
    }
    if ((provider === "aws_agentcore" || provider === "azure_foundry") && preparesProviderLaunch)
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    if (preparesProviderLaunch && provider === "codex" && this.options.homeMode !== "preconfigured") {
      const auth = {
        codexHome: localCodexHome,
        sourceCodexHome: this.options.sourceCodexHome ?? resolveSourceCodexHome(this.options.environment),
        apiKey: this.options.environment?.CODEX_API_KEY ?? this.options.environment?.OPENAI_API_KEY,
      };
      if (this.#sourceRecoveryIdentity !== null) {
        await prepareIsolatedCodexRecoveryHome({
          ...auth,
          observability: this.options.observability,
        });
      } else {
        await releaseMaterializedNativeRuntimeSkills(resolve(localCodexHome, "skills"));
        this.#assertStartupOpen();
        await prepareIsolatedCodexHome({
          ...auth,
          context: sourceRuntimeContext,
          deferSkills: this.options.deferRemoteSkills,
          observability: this.options.observability,
        });
      }
    }
    const adoptedRunner = this.options.adoptExistingRunner;
    if (warmRecovery) {
      await this.options.authorizeWarmTransitionRecovery?.("before_bootstrap");
    }
    this.#assertStartupOpen();
    let checkpointFlushedByClaim = false;
    if (adoptedRunner && this.options.releaseResume?.releasedSource) {
      const source = this.options.releaseResume.releasedSource;
      if (!recoveryIdentityMatches(source, core.store.state.identity)) throw new Error("native_runner_released_source_mismatch");
      if (!this.#controlPlaneCheckpoint) throw new Error("native_runner_released_cleanup_unavailable");
      this.#releaseEpisode = { source: structuredClone(source), confirmed: true, adopted: true,
        parked: this.options.releaseResume.releasedSourceRunner ? structuredClone(this.options.releaseResume.releasedSourceRunner) : null };
      await measureResumeStep("runner.resume.claim_released", () => this.#claimReleasedRunner(this.#authorityRunId() ?? ""));
      checkpointFlushedByClaim = true;
      runnerArtifact = this.#relaunchedRunnerArtifact ?? runnerArtifact;
      registration?.prefetchEndpoint?.();
    } else if (adoptedRunner) {
      registration?.prefetchEndpoint?.();
    }
    const bootstrapTicket = adoptedRunner
      ? null
      : warmRecovery
        ? core.issueWarmTransitionBootstrapTicket(
            {
              transitionId: warmRecovery.transitionId,
              runnerState: warmRecovery.runnerState,
            },
            RUNNER_BOOTSTRAP_TICKET_TTL_MS,
          )
        : core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
    const overlapResumeCheckpointFlush = Boolean(this.options.runnerProcessLauncher)
      && !checkpointFlushedByClaim
      && !adoptedRunner
      && !warmRecovery;
    const pendingResumeCheckpointFlush = overlapResumeCheckpointFlush
      ? measureResumeStep("runner.resume.checkpoint_flush", () => core.flushCheckpoint()).then(
          (): PromiseSettledResult<void> => ({ status: "fulfilled", value: undefined }),
          (reason): PromiseSettledResult<void> => ({ status: "rejected", reason }),
        )
      : null;
    if (!checkpointFlushedByClaim && !overlapResumeCheckpointFlush) {
      await measureResumeStep("runner.resume.checkpoint_flush", () => core.flushCheckpoint());
    }
    let handle: RunnerProcessHandle | null = null;
    let targetRecoveryActivated = registration === newTransitionRegistration;
    try {
      if (warmRecovery) {
        await this.options.authorizeWarmTransitionRecovery?.("before_spawn");
      }
      this.#assertStartupOpen();
      if (adoptedRunner) this.#startupSteps?.end();
      else {
        // Prove confinement off the event loop; the launch below reads the cached result.
        if (runnerOpenCodeLaunchProfile) {
          await this.#awaitConfinementProbe();
          // A stop or close during the probe must not start a runner afterward.
          this.#assertStartupOpen();
        }
        this.#startupSteps?.begin("runner.process.launch");
      }
      handle = adoptedRunner
        ? null
        : spawnRunner({
            connection: registration?.connection ?? {
              mode: "connect",
              connectUrl: registration?.connectUrl ?? core.connectUrl,
            },
            stateDirectory:
              this.options.runnerStateDirectory ?? resolve(this.#root, "runner"),
            identity: warmRecovery?.runnerIdentity ?? identity,
            ticket: bootstrapTicket!,
            maxOutboxBytes: RUNNERD_MAX_OUTBOX_BYTES,
            p0ReserveBytes: RUNNERD_P0_RESERVE_BYTES,
            maxRuntimeMs: 0,
            reconnectGraceMs: runnerProcessReconnectGraceMs(this.options),
            lifecyclePolicy: this.options.lifecyclePolicy,
            runnerBinaryPath,
            runnerVersion: runnerArtifact.version,
            runnerDigest: runnerArtifact.digest,
            acpxLaunchProfile: runnerAcpxLaunchProfile,
            opencodeLaunchProfile: runnerOpenCodeLaunchProfile,
            cursorCloudLaunchProfile: runnerCursorCloudLaunchProfile,
            environment: this.options.prepareLaunch ? {} : withRunnerdProviderTrace(
              createCapabilityRunnerdProviderEnvironment({
                provider,
                options: {
                  ...this.options,
                  stateDirectory: this.#root,
                },
                identity,
                codexHome,
                runtimeContextPath,
                hasRuntimeContext: runtimeContext !== null,
                acpxSidecarPath,
              }),
              this.options.environment,
            ),
            diagnosticsDirectory: resolve(this.#root, "diagnostics"),
            confinement: this.options.runnerConfinement,
            processLauncher: this.options.runnerProcessLauncher,
            isRunnerConnected: () => core.activeRunnerConnectionCount() > 0,
            refreshBootstrapTicket: () => warmRecovery
              ? this.#refreshWarmTransitionBootstrapTicket(core, warmRecovery)
              : this.#refreshBootstrapTicket(core),
          });
      if (handle) {
        this.#handle = handle;
        this.#watchRunner(handle);
        if (!this.options.runnerProcessLauncher) crashPoint("runner.process.after_spawn_before_identity");
        await this.#publishSpawnedProcess(handle);
      }
      this.#assertStartupOpen();
      if (!adoptedRunner) {
        registration?.prefetchEndpoint?.();
      }
      if (oldTransitionRegistration && newTransitionRegistration) {
        const targetTransitionRegistration = newTransitionRegistration;
        await measureResumeStep("runner.resume.activate", async () => {
          await registration?.activate?.();
          this.#assertStartupOpen();
          if (registration === oldTransitionRegistration) {
            if (expectedRecoveryConnection?.mode !== "listen"
              && !(expectedRecoveryConnection?.mode === "external" && this.options.readRunnerState)) {
              await targetTransitionRegistration.activate?.(); targetRecoveryActivated = true;
            }
          }
        });
      } else await measureResumeStep("runner.resume.activate", async () => { await registration?.activate?.(); });
      this.#assertStartupOpen();
      if (registration?.failure && !recoveringAttachment) {
        void registration.failure.catch((error: unknown) => this.#failTransport(error instanceof Error ? error : new Error(String(error))));
      } else if (recoveringAttachment) {
        void oldTransitionRegistration?.failure?.catch(() => undefined);
        void newTransitionRegistration?.failure?.catch(() => undefined);
      }
      if (!adoptedRunner) {
        await measureResumeStep("runner.resume.registration_ready", () => this.#awaitRegistrationReady(registration?.ready));
      }
      settleRelaunchCheckpointHold();
      if (pendingResumeCheckpointFlush !== null) {
        const flushResult = await pendingResumeCheckpointFlush;
        if (flushResult.status === "rejected") throw flushResult.reason;
      }
      this.#assertStartupOpen();
    } catch (resumeLaunchError) {
      settleRelaunchCheckpointHold(resumeLaunchError);
      throw resumeLaunchError;
    } finally {
      settleRelaunchCheckpointHold();
      if (pendingResumeCheckpointFlush !== null) {
        await pendingResumeCheckpointFlush;
      }
    }
    if (adoptedRunner) {
      this.#evidence.runnerPid = adoptedRunner.pid;
      this.#evidence.runnerProcessGroupId = adoptedRunner.processGroupId;
      this.#watchAdoptedRunner(adoptedRunner);
    } else {
      this.#evidence.runnerPid = handle?.child.pid ?? null;
      this.#evidence.runnerProcessGroupId = handle?.processGroupId ?? null;
    }
    this.#publish();
    if (recoveringAttachment) {
      const deadline = Math.min(Date.now() + (this.options.runnerReconnectGraceMs ?? 5_000), this.#sourceAttachmentDeadline ?? Infinity);
      let sourceRouteRetired = false, nextPhysicalInspection = 0, previousConnections = core.activeRunnerConnectionCount();
      const exitProbe = { nextAdoptedProbeAt: Date.now() + 250 };
      while (
        !recoveryIdentityMatches(core.store.state.identity, recoveryTarget!) ||
        core.store.state.warmTransition !== undefined || core.activeRunnerConnectionCount() !== 1
      ) {
        this.#assertStartupOpen();
        const connections = core.activeRunnerConnectionCount();
        if (connections === 0 && previousConnections > 0) nextPhysicalInspection = 0;
        previousConnections = connections;
        if (!sourceRouteRetired && (expectedRecoveryConnection?.mode === "listen" || expectedRecoveryConnection?.mode === "external")
          && oldTransitionRegistration && newTransitionRegistration && this.options.readRunnerState && Date.now() >= nextPhysicalInspection) {
          nextPhysicalInspection = Date.now() + 250;
          const physical = await this.options.readRunnerState();
          const proof = inspectWarmRunTransition({ controlPlaneState: core.store.state, runnerState: physical,
            expectedNewIdentity: recoveryTarget!, expectedRunnerVersion: runnerArtifact.version, expectedRunnerDigest: runnerArtifact.digest });
          if (proof && recoveryIdentityMatches(proof.runnerIdentity, recoveryTarget!)) {
            // The same participant has consumed the old ACK and now serves
            // the target path. Stop obsolete ingress retries before they can
            // compete with the target's authenticated connection.
            await oldTransitionRegistration.release(); sourceRouteRetired = true;
            if (!targetRecoveryActivated) { await newTransitionRegistration.activate?.(); targetRecoveryActivated = true; }
          }
        }
        if (Date.now() >= deadline || (await this.#runnerHasExitedDuringWait(exitProbe))) {
          throw new Error("native_runner_warm_transition_recovery_pending");
        }
        await this.#waitForStateChange(50);
      }
      if (core.getCommand(warmRecovery?.commandId ?? queuedSourceAttachment!.commandId!)?.status !== "completed") {
        throw new Error("native_runner_warm_transition_result_unproven");
      }
      if (queuedSourceAttachment && this.#retainsSourceInputs() && this.options.recoveryPurpose !== "stop_cleanup") {
        const receipt = core.store.state.completedWarmTransition?.receipt;
        if (!receipt || receipt.commandId !== queuedSourceAttachment.commandId
          || !recoveryIdentityMatches(receipt.oldIdentity, queuedSourceAttachment.sourceIdentity)
          || !recoveryIdentityMatches(receipt.newIdentity, recoveryTarget!)) {
          throw new Error("native_runner_warm_transition_completion_unproven");
        }
        this.#pendingWarmRecoveryCompletion = { transitionId: receipt.transitionId, identity: structuredClone(recoveryTarget!) };
      }
      desiredIdentity = recoveryTarget!;
      this.#durableTurnId = desiredIdentity.turnId;
      this.#eventIdentity = structuredClone(desiredIdentity);
      this.#eventSourceSeq = 0;
      this.#deferredTurnStartEvents = [];
      if (oldTransitionRegistration && newTransitionRegistration) {
        await oldTransitionRegistration.release();
        this.#assertStartupOpen();
        this.#controlPlaneRelease = newTransitionRegistration.release;
        this.#controlPlaneCheckpoint = newTransitionRegistration.checkpoint ?? null;
        void newTransitionRegistration.failure?.catch(error => this.#failTransport(error instanceof Error ? error : new Error(String(error))));
      }
    }
    this.#assertStartupOpen();
    this.#startPump();
    this.#recoverPendingSemanticInputsWhenReady(true);
    if (adoptedRunner) {
      await measureResumeStep("runner.resume.adopted_connection", () => this.#awaitAdoptedRunnerConnection(
        adoptedRunner,
        newTransitionRegistration?.ready ?? registration?.ready,
      ));
      if (deferRecoveryProbeUntilAdoptedConnection && recoveryProbeCommandId !== null) {
        core.queueCommand("runner.drain", {}, recoveryProbeCommandId, true);
        this.#deferredRecoveryProbeUnqueued = false;
      }
    }
    // Only a replacement executor can be restoring a cold Pi process. Share
    // one deadline across every recovery barrier; live adoption stays at 30 s.
    // Compute after registration readiness so remote runtime staging does not
    // spend the cold recovery admission budget.
    const admissionDeadline = this.#sourceAttachmentDeadline === null
      ? this.#coldAdmissionDeadline(adoptedRunner === undefined)
      : Math.min(this.#waitNow() + 30_000, this.#onWaitClock(this.#sourceAttachmentDeadline));
    if (runAttachment) {
      await measureResumeStep("runner.resume.attach_command", async () => {
        try {
          await this.#waitCommand("run.attach", runAttachment.commandId, admissionDeadline, true);
        } catch (error) {
          // A restart can cut off this run's own attachment after the runner
          // journaled it. The restored runner settles it as
          // execution_indeterminate and never executes it again. Attach once
          // more with a new command; the runner admits it only for a settled
          // provider session.
          const reattachment = cutOffRunAttachmentPayload(core.store.state);
          if (!reattachment) throw error;
          const retry = core.queueCommand("run.attach", reattachment, undefined, true);
          await this.#waitCommand("run.attach", retry.commandId, admissionDeadline, true);
        }
      });
    }
    // A launched runner normally advanced at authentication, before run.attach
    // restores the provider. An adopted runner had no launch step.
    if (adoptedRunner) this.#startupSteps?.begin("provider.session.load");
    else this.#startupSteps?.advance("runner.process.launch", "provider.session.load");
    if (providerCleanupStopCommandId !== null) {
      await this.#waitCommand("turn.stop", providerCleanupStopCommandId, admissionDeadline, true);
    }
    if (recoveryProbeCommandId !== null) {
      await measureResumeStep("runner.resume.recovery_probe", async () => {
        await this.#waitCommand(sourceAttachmentTarget ? "session.open" : "runner.drain", recoveryProbeCommandId!, admissionDeadline, true);
        if (this.#checkpointProviderIdentityExpectation !== null) {
          // A replacement runner can restore the exact provider while its fresh
          // session.resumed event is compacted or delayed behind the completed
          // recovery barrier. Confirm the live session directly instead of
          // waiting only on the bounded event replay. The authenticated command
          // result is still checked against the exact database checkpoint, so a
          // missing or changed provider identity continues to fail closed.
          const snapshot = await this.#commandResult("session.snapshot", {}, admissionDeadline, true);
          this.#confirmCheckpointProviderIdentity(
            snapshot,
            "authenticated recovery session.snapshot",
          );
        }
      });
    }
    // A relaunched executor proves its restored provider with either its fresh
    // resume identity or the authenticated snapshot above. An adopted live
    // executor keeps the already-verified provider session, so its
    // authenticated drain plus the committed identity are the corresponding
    // continuity proof.
    await measureResumeStep("runner.resume.provider_identity", () => this.#waitForProviderIdentity(
      recoveryProbeCommandId !== null &&
        adoptedRunner === undefined &&
        !this.#checkpointProviderIdentityConfirmed
        ? "session.resumed"
        : undefined,
      admissionDeadline,
    ));
    this.#startupSteps?.end();
    this.#startupComplete = true;
    if (recoveringAttachment && staged) {
      this.#sourceRecoveryIdentity = null;
      this.#sourceAttachmentDeadline = null;
    }
    if (sourceAttachmentTarget) {
      await this.#awaitWarmRunAttachmentReady();
      if (!core.semanticToolResultsSettled()) await this.#settleOrphanedSourceToolInputs(core);
      if (!core.semanticToolResultsSettled()) throw new NativeRunnerSourceReconciliationRequiredError("semantic");
      if (runtimeContext !== null) writeFileSync(localRuntimeContextPath, `${JSON.stringify(runtimeContext)}\n`, { mode: 0o600 });
      await this.#attachRunWork(sourceAttachmentTarget);
      this.#sourceRecoveryIdentity = null;
      this.#sourceAttachmentDeadline = null;
    }
    this.#diagnostic(
      rotatedAuthority || sourceAttachmentTarget
        ? "runnerd attached the durable provider session to a fresh PRP run authority"
        : "runnerd restored its durable PRP session and provider thread",
    );
    this.#recoverPendingSemanticInputsWhenReady();
    } catch (resumeError) {
      settleRelaunchCheckpointHold(resumeError);
      if (relaunchHoldReleased) {
        await core.flushCheckpoint().catch(() => undefined);
      }
      throw resumeError;
    }

    }

  async #recoverSemanticToolInput(call: Parameters<NonNullable<DurablePrpControlPlaneOptions["recoverSemanticToolInput"]>>[0]) {
    if (this.#retainsSourceInputs() || (this.#authorityRunId() !== undefined && call.correlation.runId !== this.#authorityRunId())) return null;
    if (this.#sourceRecoveryIdentity) throw new NativeRunnerSourceReconciliationRequiredError("semantic");
    if (call.operationId === "paperclip_finish" || call.operationId === "paperclip_block") {
      return this.#startupComplete && this.#handlerInstalled ? this.#handleSemanticToolInput(call) : null;
    }
    const outcome = await this.options.recoverSemanticToolInput?.(call);
    return outcome ? this.#bindSemanticToolOutcome(call, outcome) : null;
  }

  async #dispatchSemanticToolInput(call: Parameters<NonNullable<DurablePrpControlPlaneOptions["onSemanticToolInput"]>>[0]) {
    try {
      return await this.#handleSemanticToolInput(call);
    } catch (error) {
      if (error instanceof SemanticToolNotDispatchedError && this.#controllerDetachedForRestart) throw new SemanticToolHandedOffError();
      throw error;
    }
  }

  async #handleSemanticToolInput(
    call: Parameters<
      NonNullable<DurablePrpControlPlaneOptions["onSemanticToolInput"]>
    >[0],
  ) {
    if (this.#sourceRecoveryIdentity) throw new NativeRunnerSourceReconciliationRequiredError("semantic");
    try {
      this.#throwIfFailed();
    } catch {
      throw new SemanticToolNotDispatchedError();
    }
    const core = this.#core;
    const threadId = this.#threadId;
    const epoch = this.#turnStartResponseEpoch;
    const admission = this.#turnStartAdmission;
    // This callback runs independently of the notification pump. Do not copy
    // its provisional turn_lab identity into a provider request before the
    // exact durable command result and matching turn/started bind that turn.
    const accepted =
      admission === null
        ? true
        : await Promise.race([admission.settled, this.#failureSignal]).catch(() => {
            throw new SemanticToolNotDispatchedError();
          });
    // An adopted Runner can authenticate and deliver queued tools before the
    // driver has finished reconstructing its session. Handler publication is
    // the dispatch barrier; the default RPC diagnostic is not a tool outcome.
    // The owning startup/transport lifetime bounds this wait, and the original
    // authority/epoch checks below still apply after it becomes ready.
    if (!this.#handlerInstalled) {
      await Promise.race([
        this.#handlerReady,
        this.#failureSignal,
        this.#closedSignal.then(() => { throw new SemanticToolNotDispatchedError(); }),
      ]).catch(() => { throw new SemanticToolNotDispatchedError(); });
    }
    if (this.#providerStartedTurns()) {
      const providerTurnCallSeq = providerTurnToolCallSourceSeq(core?.store.state.committedEvents ?? [], call.sourceEventId);
      if (providerTurnCallSeq !== null) await this.#deliverNotificationsBefore(providerTurnCallSeq);
    }
    try {
      this.#throwIfFailed();
    } catch {
      throw new SemanticToolNotDispatchedError();
    }
    if (
      !accepted ||
      this.#retainsSourceInputs() ||
      this.#closed ||
      epoch !== this.#turnStartResponseEpoch ||
      threadId !== this.#threadId ||
      core === null ||
      core !== this.#core ||
      call.correlation.runId !== core.store.state.identity.runId ||
      call.correlation.normalizedSessionId !==
        core.store.state.identity.normalizedSessionId ||
      call.correlation.turnId !== core.store.state.identity.turnId
    ) {
      throw new SemanticToolNotDispatchedError();
    }
    if (isTerminalOperation(call.operationId)) {
      // A finish or block decided while earlier Paperclip calls of this turn
      // had returned but not yet reached the agent (it was held across a
      // controller restart) is stale: refuse it so the agent continues with
      // those results instead of ending the task on a wait that is over.
      // After a reattach the held calls are recovered while this call is
      // delivered, so wait for earlier calls that have not returned yet
      // (restart chaos t05) before judging what the agent had seen.
      const settled = await settleEarlierToolCalls(
        () => this.#closed || core !== this.#core ? null : { events: core.store.state.committedEvents, commands: core.store.state.commands },
        { terminalSourceEventId: call.sourceEventId, turnId: call.correlation.turnId, refusals: this.#terminalCallRefusals },
      );
      if (!settled || this.#closed || core !== this.#core || epoch !== this.#turnStartResponseEpoch || threadId !== this.#threadId) {
        throw new SemanticToolNotDispatchedError();
      }
      if (settled.unseen.length || settled.pending.length) {
        this.#terminalCallRefusals.set(call.callId, settled.unseenCallIds);
        return staleTerminalCallResult(call.operationId, settled.unseen, settled.pending);
      }
    }
    const outcome = unwrapToolResponse(
      await this.#handler({
        id: call.callId,
        method: "item/tool/call",
        params: {
          threadId,
          turnId: this.#turnId,
          callId: call.callId,
          tool: call.operationId,
          arguments: call.input,
        },
        ...(call.sourceEventId && call.sourceEventType
          ? {
              paperclipTrace: {
                sourceEventId: call.sourceEventId,
                sourceEventType: call.sourceEventType,
              },
            }
          : {}),
      }),
      this.options.provider === "acpx" &&
        (call.operationId === "paperclip_finish" || call.operationId === "paperclip_block"),
    );
    return this.#bindSemanticToolOutcome(call, outcome);
  }

  #providerStartedTurns() {
    return this.options.providerStartedTurns === true && this.options.provider === "acpx" && this.options.acpxAgent === "claude";
  }

  async #deliverNotificationsBefore(sourceSeq: number) {
    while (this.#eventSourceSeq < sourceSeq - 1 || this.#deferredTurnStartEvents.some(event => event.sourceSeq < sourceSeq)) {
      if (this.#closed || this.#failure) throw new SemanticToolNotDispatchedError();
      this.#pumpEvents();
      await new Promise<void>(resolveWait => setTimeout(resolveWait, 10));
    }
    this.#deliverProviderTurnStart(this.#core?.store.state.committedEvents ?? [], sourceSeq);
    let delivered!: () => void;
    const barrier = new Promise<void>(resolveBarrier => { delivered = resolveBarrier; });
    this.#queue.pushControl({ id: `provider-turn-order:${sourceSeq}`, method: "paperclip/providerTurnOrder", params: {} }, () => delivered());
    await Promise.race([
      barrier,
      this.#failureSignal,
      this.#closedSignal.then(() => { throw new SemanticToolNotDispatchedError(); }),
    ]).catch(() => { throw new SemanticToolNotDispatchedError(); });
  }

  #deliverProviderTurnStart(events: readonly DurableRecoveryCommittedEvent[], sourceSeq: number) {
    const start = providerTurnStartBefore(events, sourceSeq);
    if (start === null) return;
    this.#turnId = start.turnId;
    if (this.#deliveredProviderTurnStarts.has(start.turnId)) return;
    this.#deliveredProviderTurnStarts.add(start.turnId);
    this.#queue.push({ method: "turn/started", params: rehydrateRunnerdTurnNotification(start.payload, this.#threadId, start.turnId, "turn/started") });
  }

  #bindSemanticToolOutcome(call: { operationId: string; callId: string }, outcome: { result: unknown; isError?: boolean }) {
    if (call.operationId === "call_api") {
      const result = record(outcome.result);
      if (
        result.operationId !== call.operationId ||
        result.callId !== call.callId
      ) {
        return {
          ...outcome,
          result: {
            ok: !outcome.isError,
            operationId: call.operationId,
            callId: call.callId,
            ...(outcome.isError
              ? { error: outcome.result }
              : { result: outcome.result }),
          },
        };
      }
    }
    return outcome;
  }

  async #startTurn(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // turn.start and its start-event and snapshot waits share one deadline, so
    // they share one stopped-time clock (chaos t05: a 61 s freeze failed a
    // 30 s turn.start before the Runner or its sidecar could answer).
    const work = () => this.#withAdmissionClock(() => this.#startTurnWork(params));
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.turn_start", work, {inputBytes:Buffer.byteLength(JSON.stringify(params)), tokenDataAvailable:false}) : work();
  }

  /**
   * Live-turn proof for adopting an accepted turn whose start event is late:
   * the runner still reports it active, the runner attributed no provider
   * launch to a command after this turn.start, and, when the accepting provider is a
   * local process, that exact process (pid and start time) is still alive.
   */
  #acceptedTurnProvablyLive(input: {
    snapshot: Record<string, unknown> | null;
    expectedProviderTurnId: string;
    acceptingProviderPid: number | null;
    acceptingProviderStartedAt: string | null;
    acceptingCommandSeq: number;
  }): boolean {
    if (input.snapshot?.activeProviderTurnId !== input.expectedProviderTurnId) return false;
    if (!Number.isSafeInteger(input.acceptingCommandSeq)) return false;
    if (this.#providerRelaunchedAfter(input.acceptingCommandSeq)) return false;
    if (input.acceptingProviderPid === null || this.#evidence.providerPid !== input.acceptingProviderPid) return false;
    // A remote provider's pid names no local process; the runner's own
    // launch reports above are its replacement evidence.
    if (input.acceptingProviderStartedAt === null) return true;
    return readLocalProcessStartedAt(input.acceptingProviderPid) === input.acceptingProviderStartedAt;
  }

  #providerRelaunchedAfter(acceptingCommandSeq: number): boolean {
    return (this.#core?.store.state.committedEvents ?? []).some((event) => {
      if (event.eventType !== "harness.diagnostic") return false;
      const payload = record(record(event.envelope.payload).payload);
      return payload.code === "provider_startup_ownership" &&
        Number(record(record(payload.startup).command).controllerSeq) > acceptingCommandSeq;
    });
  }

  #latestCommittedSourceSeq(): number {
    return this.#core?.store.state.committedEvents.at(-1)?.sourceSeq ?? 0;
  }

  #pendingTurnStartProgressSince(sourceSeq: number, expectedProviderTurnId: string): { progressed: boolean; latestSeq: number } {
    const events = this.#core?.store.state.committedEvents ?? [];
    let latestSeq = sourceSeq;
    let progressed = false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.sourceSeq <= sourceSeq) break;
      if (event.sourceSeq > latestSeq) latestSeq = event.sourceSeq;
      if (progressed) continue;
      if (event.eventType === "provider.notice.recorded") progressed = true;
      else if (event.eventType === "harness.diagnostic") {
        const payload = record(record(event.envelope.payload).payload);
        progressed = payload.expectedTurnId === expectedProviderTurnId;
      }
    }
    return { progressed, latestSeq };
  }

  async #startTurnWork(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.#assertStartupOpen();
    this.#throwIfFailed();
    this.#assertRunWorkAdmission("turn.start");
    const turnStartTimeoutMs = this.options.turnStartTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(turnStartTimeoutMs) || turnStartTimeoutMs <= 0) {
      throw new Error("turnStartTimeoutMs must be a positive safe integer");
    }
    let commandDeadline = this.#waitNow() + turnStartTimeoutMs;
    const heldCalls = this.#core;
    if (typeof heldCalls?.semanticToolResultsSettled === "function" && !heldCalls.semanticToolResultsSettled()) {
      let recovering = true;
      void Promise.resolve(heldCalls.recoverPendingSemanticInputs())
        .catch(error => this.#failTransport(error instanceof Error ? error : new Error(String(error))))
        .finally(() => { recovering = false; });
      while (recovering && this.#waitNow() < commandDeadline) {
        this.#assertStartupOpen();
        this.#throwIfFailed();
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
      }
      this.#assertStartupOpen();
      this.#throwIfFailed();
      if (recovering) throw new Error("native_turn_start_held_tool_calls_unresolved: recovering an earlier turn's held Paperclip tool calls did not finish before the turn-start deadline");
      commandDeadline = this.#waitNow() + turnStartTimeoutMs;
    }
    const compactionTurn = params[COMPACTION_TURN] === true;
    const compactionPayload = compactionTurn ? runnerdCompactionTurnPayload(this.options.provider ?? "codex") : null;
    const input = Array.isArray(params.input) ? params.input.map(record) : [];
    const message = input
      .filter((item) => item.type !== "skill")
      .map((item) => (typeof item.text === "string" ? item.text : ""))
      .join("\n");
    const reasoningMode = params.reasoningMode;
    if (reasoningMode !== undefined && (
      !this.supportsTurnReasoning()
      || (reasoningMode !== "default" && reasoningMode !== "disabled")
    )) throw new Error("turn.reasoningMode requires an OpenCode/OpenRouter model and must be default or disabled");
    const skills = resolveRunnerdCodexSkillInputs(
      input.filter((item) => item.type === "skill"),
      this.options.runtimeContext ?? null,
      this.options.homeMode === "preconfigured" ? preconfiguredCodexHome(this.options.environment) : resolve(this.options.runnerFilesystemRoot ?? this.#root, "codex-home"),
      this.options.prepareLaunch
        ? record((this.#runAttachTemplate ?? this.#core?.store.state.runAttachTemplate)?.provider).runtimeContext as NativeRuntimeContextSnapshot | undefined
        : undefined,
    );
    if (skills.length && (this.options.provider ?? "codex") !== "codex") {
      throw new Error("Explicit skill inputs are supported only by Codex");
    }
    const pendingTurnId = `turn_lab_${randomUUID().replaceAll("-", "")}`;
    this.#turnId = pendingTurnId;
    const responseEpoch = ++this.#turnStartResponseEpoch;
    this.#turnStartAdmission?.resolve(false);
    let resolveAdmission!: (accepted: boolean) => void;
    this.#turnStartAdmission = {
      settled: new Promise((resolve) => {
        resolveAdmission = resolve;
      }),
      resolve: (accepted) => resolveAdmission(accepted),
    };
    this.#turnStartResponsePending = true;
    let releaseStartResponse!: () => void;
    this.#turnStartResponseSettled = new Promise<void>(resolve => { releaseStartResponse = resolve; });
    this.#expectedProviderTurnId = null;
    let responseReady = false;
    try {
      // Persist a fresh requested identity with the durable command. ACPX uses
      // it as its provider request identity, so a same-run recovery turn cannot
      // alias an already-settled request from the retained provider session.
      // Codex and OpenCode continue to return their provider-assigned identity.
      const commandStarted = this.options.recordTimingReceipt ? performance.now() : 0;
      const startResult = await this.#commandResult(
        "turn.start",
        {
          ...(compactionPayload ?? { text: message }),
          ...(this.options.recordTimingReceipt ? {performance:true} : {}),
          ...((this.options.provider ?? "codex") === "codex" && params.effort !== undefined ? { effort: params.effort } : {}),
          ...(reasoningMode === undefined ? {} : { reasoningMode }),
          ...(skills.length ? { skills } : {}),
          ...(!compactionTurn && this.#providerStartedTurns() ? { providerStartedTurns: true } : {}),
          turnId: pendingTurnId,
        },
        commandDeadline,
      );
      try { this.options.recordTimingReceipt?.({...record(startResult.timing), roundTripMs:performance.now()-commandStarted}); } catch {}
      const expectedProviderTurnId =
        typeof startResult.providerTurnId === "string" &&
        startResult.providerTurnId.length > 0
          ? startResult.providerTurnId
          : null;
      if (expectedProviderTurnId === null) {
        const error = new Error(
          "runnerd turn.start omitted its provider turn identity",
        );
        this.#failTransport(error);
        throw error;
      }
      if (
        !turnStartCommandResultValid({
          requestedTurnId: pendingTurnId,
          providerTurnId: expectedProviderTurnId,
          requireRequestedIdentity: this.options.provider === "acpx",
        })
      ) {
        const error = new Error(
          "runnerd ACPX turn.start changed its requested provider turn identity",
        );
        this.#failTransport(error);
        throw error;
      }
      this.#expectedProviderTurnId = expectedProviderTurnId;
      // The exact local provider process that accepted this turn. Adoption
      // below requires that same process to still be alive.
      const acceptingProviderPid = this.#evidence.providerPid;
      const acceptingProviderStartedAt = this.#evidence.providerProcessStartedAt;
      // The durable controller sequence of this turn.start command. A provider
      // launch the runner attributes to a later command replaced the provider.
      const acceptingCommandSeq = Number(record([...(this.#core?.store.state.commands ?? [])]
        .reverse().find((command) => command.type === "turn.start")?.result).controllerSeq);
      // Command completion only means runnerd accepted the command. Bind the
      // provider turn from the subsequent turn/started event before answering
      // the strict driver. Correlate that event with the exact identity in this
      // command's durable result so a delayed prior-turn event cannot satisfy
      // the new response fence. ACPX echoes the requested identity, while
      // Codex and OpenCode return their provider-assigned identity.
      const quietWindowMs =
        this.options.turnStartTimeoutMs === undefined
          ? TURN_START_EVENT_DEFAULT_TIMEOUT_MS
          : Math.max(0, commandDeadline - this.#waitNow());
      let deadline = this.#waitNow() + quietWindowMs;
      const progressCeiling = this.#waitNow() + Math.max(quietWindowMs, this.options.turnStartProgressCeilingMs ?? TURN_START_PROGRESS_CEILING_MS);
      let progressSeq = this.#latestCommittedSourceSeq();
      const extendOnProgress = () => {
        const progress = this.#pendingTurnStartProgressSince(progressSeq, expectedProviderTurnId);
        progressSeq = progress.latestSeq;
        if (progress.progressed && !this.#providerRelaunchedAfter(acceptingCommandSeq))
          deadline = Math.min(progressCeiling, Math.max(deadline, this.#waitNow() + quietWindowMs));
      };
      const providerTurnStarted = () =>
        turnStartResponseReady({
          responseEpoch,
          observedEpoch: this.#observedTurnStartEpoch,
          expectedProviderTurnId,
          boundTurnId: this.#turnId,
        });
      const adoptionReserveMs = Math.min(
        TURN_START_ADOPTION_CHECK_RESERVE_MS,
        Math.floor(quietWindowMs / 4),
      );
      const throwIfRunnerFailedStart = () => {
        const failure = runnerdPendingTurnStartFailure([
          ...this.#deferredTurnStartEvents,
          ...(this.#core?.store.state.committedEvents ?? []).filter(
            (event) => event.sourceSeq > this.#eventSourceSeq,
          ),
        ], expectedProviderTurnId);
        if (failure !== null)
          throw new Error(`runnerd failed the provider turn before it started: ${failure}`);
      };
      const waitForStarted = async () => {
        let adoptionCheckedFor: number | null = null;
        while (!providerTurnStarted()) {
          this.#throwIfFailed();
          this.#pumpEvents();
          if (providerTurnStarted()) break;
          throwIfRunnerFailedStart();
          extendOnProgress();
          if (await this.#runnerHasExited())
            throw new Error("runnerd exited before provider turn startup");
          if (this.#waitNow() >= deadline - adoptionReserveMs && adoptionCheckedFor !== deadline) {
            adoptionCheckedFor = deadline;
            const snapshot = await this.#commandResult(
              "session.snapshot", {}, deadline,
            ).catch(() => null);
            this.#pumpEventsSafely();
            this.#throwIfFailed();
            if (providerTurnStarted()) break;
            throwIfRunnerFailedStart();
            if (this.#acceptedTurnProvablyLive({
              snapshot, expectedProviderTurnId, acceptingProviderPid,
              acceptingProviderStartedAt, acceptingCommandSeq,
            })) {
              this.#turnId = expectedProviderTurnId;
              this.#observedTurnStartEpoch = responseEpoch;
              this.#diagnostic(
                "provider turn start outlived its bound; adopting the durably accepted active provider turn",
              );
              break;
            }
            continue;
          }
          if (this.#waitNow() >= deadline)
            throw new Error("runnerd did not report the provider turn identity");
          await this.#waitForStateChange(50);
        }
      };
      if (this.options.measureOperation) await this.options.measureOperation("runner.transport.started_event", waitForStarted);
      else await waitForStarted();
      responseReady = true;
      return { turn: { id: this.#turnId, status: "inProgress" } };
    } finally {
      if (!responseReady) {
        resolveAdmission(false);
        if (this.#turnStartResponseEpoch === responseEpoch) {
          this.#turnStartResponsePending = false;
          this.#expectedProviderTurnId = null;
        }
      } else {
        // Resolving this async method schedules the strict driver's response
        // continuation as a microtask. Keep terminal frames held until the
        // following task so the driver can bind and emit turn.accepted first.
        // The epoch prevents a late release from clearing a newer turn fence.
        const release = setTimeout(() => {
          resolveAdmission(
            !this.#closed && this.#turnStartResponseEpoch === responseEpoch,
          );
          if (this.#turnStartResponseEpoch !== responseEpoch) return;
          this.#turnStartResponsePending = false;
          this.#expectedProviderTurnId = null;
          if (!this.#closed) this.#pumpEventsSafely();
        }, 0);
        release.unref();
      }
    }

    }

  async #command(
    type: string,
    payload: Record<string, unknown>,
    correlationId?: string,
  ): Promise<void> {
    this.#assertRunWorkAdmission(type);
    const core = this.#core;
    if (core === null) throw new Error("PRP provider thread is not started");
    const commandId = correlationId
      ? `command_steer_${createHash("sha256")
          .update(`${this.#durableTurnId}:${correlationId}`)
          .digest("hex")
          .slice(0, 32)}`
      : `command_lab_${randomUUID().replaceAll("-", "")}`;
    const existing = core.store.state.commands.find(
      (command) => command.commandId === commandId,
    );
    if (existing) {
      if (
        existing.type !== type ||
        durableRecoveryInternals.controllerJson(existing.payload) !==
          durableRecoveryInternals.controllerJson(payload)
      ) {
        throw new Error(
          `PRP steering correlation ${correlationId} was reused with different content`,
        );
      }
    } else {
      core.queueCommand(type, payload, commandId, true);
    }
    await this.#waitCommand(type, commandId);
  }

  async #commandResult(
    type: string,
    payload: Record<string, unknown>,
    deadline?: number,
    abortOnClose = false,
  ): Promise<Record<string, unknown>> {
    this.#assertRunWorkAdmission(type);
    const core = this.#core;
    if (core === null) throw new Error("PRP provider thread is not started");
    const commandId = `command_lab_${randomUUID().replaceAll("-", "")}`;
    core.queueCommand(type, payload, commandId, true);
    await this.#waitCommand(type, commandId, deadline, abortOnClose);
    const command = core.getCommand(commandId);
    if (command?.status !== "completed" || command.type !== type) {
      throw new Error(`PRP command ${type} omitted its durable result`);
    }
    const result = record(record(command.result).result);
    const completion = this.#pendingWarmRecoveryCompletion;
    if (completion && type === "session.snapshot") {
      const expectation = this.#checkpointProviderIdentityExpectation;
      const providerIdentity = resolveRunnerdSessionIdentity(result);
      if (
        command.type !== "session.snapshot" ||
        core.store.state.warmTransition !== undefined ||
        !recoveryIdentityMatches(
          core.store.state.identity,
          completion.identity,
        ) ||
        core.store.state.completedWarmTransition?.receipt.transitionId !==
          completion.transitionId ||
        expectation === null ||
        providerIdentity.threadId !== expectation.driverSessionId ||
        providerIdentity.sessionId !== expectation.providerSessionId ||
        !["prepared", "session_open", "turn_active"].includes(
          String(result.status),
        )
      ) {
        throw new Error("native_runner_warm_transition_completion_unproven");
      }
      this.#confirmCheckpointProviderIdentity(
        result,
        "fresh post-activation session.snapshot",
      );
      // This newly queued command completed only after runner consumed the
      // final activation ACK. Callback failure retains the completion gate;
      // retry observes a fresh snapshot, never repeats a provider turn.
      const completing = (this.#warmRecoveryCompletionInFlight ??=
        Promise.resolve().then(async () => {
          this.#assertStartupOpen();
          await core.flushCheckpoint();
          this.#assertStartupOpen();
          const owner = this.#authorityRunId();
          if (owner !== undefined && owner !== completion.identity.runId) throw new Error("native_runner_source_attachment_pending");
          if (!recoveryIdentityMatches(core.store.state.identity, completion.identity) || core.store.state.warmTransition !== undefined) {
            throw new Error("native_runner_warm_transition_completion_unproven");
          }
          await this.options.onWarmTransitionRecoveryCompleted?.({
            transitionId: completion.transitionId,
          });
        }));
      try {
        await completing;
        this.#assertStartupOpen();
        if (this.#pendingWarmRecoveryCompletion === completion) {
          if (this.options.recoveryPurpose !== "stop_cleanup") core.enableSemanticInputDispatch(completion.identity);
          this.#pendingWarmRecoveryCompletion = null;
          this.#recoverPendingSemanticInputsWhenReady();
        }
      } finally {
        if (this.#warmRecoveryCompletionInFlight === completing) {
          this.#warmRecoveryCompletionInFlight = null;
        }
      }
    }
    return result;
  }

  #coldAdmissionDeadline(coldProcess = true): number | undefined {
    const timeout = coldAdmissionTimeoutMs(this.options.provider ?? "codex", this.options.acpxAgent, coldProcess);
    // Preserve the existing independent waits for other providers and live adoption.
    return timeout === 60_000 ? this.#waitNow() + timeout : undefined;
  }

  async #waitForProviderIdentity(
    expectedEventType?: "harness.ready" | "session.started" | "session.resumed",
    deadline = this.#waitNow() + 30_000,
  ): Promise<void> {
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.provider_identity", () => this.#waitForProviderIdentityWork(expectedEventType, deadline)) : this.#waitForProviderIdentityWork(expectedEventType, deadline);
  }

  async #waitForProviderIdentityWork(
    expectedEventType?: "harness.ready" | "session.started" | "session.resumed",
    deadline = this.#waitNow() + 30_000,
  ): Promise<void> {
    for (;;) {
      this.#throwIfFailed();
      if (this.#closed) throw new Error("runnerd transport closed during provider startup");
      this.#pumpEvents();
      if (
        this.#threadId.length > 0 &&
        (this.#checkpointProviderIdentityExpectation !== null ||
          this.#evidence.providerExecutionKind === "remote_service" ||
          this.#evidence.providerPid !== null) &&
        (expectedEventType === undefined ||
          this.#providerIdentityEventType === expectedEventType)
      )
        return;
      if (await this.#runnerHasExited())
        throw new Error("runnerd exited before provider startup");
      if (this.#waitNow() >= deadline) break;
      await this.#waitForStateChange(50);
    }
    throw new Error("runnerd did not report its provider identity");

    }

  /**
   * Settle source tool inputs that a restart orphaned before a follow-up run
   * attaches (see `DurablePrpControlPlane.settleOrphanedSourceToolInputs`),
   * and wait until the Runner records each settlement.
   */
  async #settleOrphanedSourceToolInputs(core: DurablePrpControlPlane): Promise<void> {
    const commandIds = await core.settleOrphanedSourceToolInputs();
    if (commandIds.length === 0) return;
    this.#diagnostic(`settled ${commandIds.length} source tool input(s) a restart orphaned after their turn closed`);
    const deadline = this.#waitNow() + 30_000;
    for (const commandId of commandIds) await this.#waitCommand("semantic_tool.result", commandId, deadline, true);
  }

  async #waitCommand(
    type: string,
    commandId?: string,
    deadline = this.#waitNow() + 30_000,
    abortOnClose = false,
  ): Promise<void> {
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.command_ack", () => this.#waitCommandWork(type, commandId, deadline, abortOnClose)) : this.#waitCommandWork(type, commandId, deadline, abortOnClose);
  }

  async #waitCommandWork(
    type: string,
    commandId?: string,
    deadline = this.#waitNow() + 30_000,
    abortOnClose = false,
  ): Promise<void> {
    await waitForRunnerCommand({
      type,
      deadline,
      clock: this.#admissionClock,
      abortOnClose,
      isClosed: () => this.#closed,
      throwIfFailed: () => this.#throwIfFailed(),
      identity: this.#core?.store.state.identity,
      command: () => commandId === undefined
        ? this.#core?.store.state.commands.find((candidate) => candidate.type === type)
        : this.#core?.getCommand(commandId),
      runnerHasExited: () => this.#runnerHasExited(),
      failureCode: () => this.#startupComplete ? "provider_transport_failed" : this.#startupFailureCode,
      answeredProgressAt: () => {
        const core = this.#core;
        if (core === null) return null;
        const commands = core.store.state.commands;
        const target = commandId === undefined ? commands.find(candidate => candidate.type === type) : core.getCommand(commandId);
        if (target === undefined) return null;
        let progressAt: number | null = null;
        for (const command of commands) {
          if (command.controllerSeq > target.controllerSeq || command.status !== "pending") continue;
          const at = core.queuedCommandResultProgressAt(command.commandId);
          if (at !== null && (progressAt === null || at > progressAt)) progressAt = at;
        }
        return progressAt;
      },
      replayProgressAt: () => this.#core?.committedEventProgressAt() ?? null,
      describeStall: () => this.#core === null ? null : describeRunnerCommandStall({
        commands: this.#core.store.state.commands,
        commandId: commandId ?? this.#core.store.state.commands.find(candidate => candidate.type === type)?.commandId,
        connectedRunners: this.#core.activeRunnerConnectionCount(),
        disconnectedForMs: this.#core.runnerDisconnectedForMs(),
        committedEvents: this.#core.store.state.committedEvents,
        now: Date.now(),
      }),
      waitStep: (maxDelayMs) => this.#waitForStateChange(maxDelayMs),
    });

    }


  /**
   * Deliver every committed event that is ready. The control plane wakes this
   * when a reader can see a change, so an event never waits for a timer and an
   * idle session runs none. Only what this transport holds back itself, behind
   * a pending turn start, a recovery binding or a trace write, is retried on a
   * timer, and only for as long as it is held.
   */
  #pumpEvents(): void {
    const remaining = this.#deliverCommittedEvents();
    if (remaining === "next_task") this.#wakePump();
    this.#retryPumpWhile(
      remaining === "held" ||
        this.#pendingTraceRehydrations.length > 0 ||
        this.#pendingDriverTraceInterpretations.length > 0,
    );
  }

  /**
   * Returns what a later pass still has to deliver: nothing, events held
   * behind a gate, or events that only had to wait for the next task.
   */
  #deliverCommittedEvents(): "none" | "held" | "next_task" {
    const core = this.#core;
    // The controller may activate its new epoch before attachRun observes the
    // confirmed handoff. Never consume either epoch with the other's cursor.
    if (
      !core ||
      !this.#eventIdentity ||
      !recoveryIdentityMatches(core.store.state.identity, this.#eventIdentity)
    )
      return "none";
    this.#flushPendingTraceRehydrations();
    const events = core.store.state.committedEvents;
    for (;;) {
      const deferredEvent =
        !this.#recoveryTurnBindingPending &&
        (!this.#turnStartResponsePending || this.#expectedProviderTurnId !== null)
          ? this.#deferredTurnStartEvents[0]
          : undefined;
      const event =
        deferredEvent ??
        firstCommittedEventAfter(events, this.#eventSourceSeq);
      if (event === undefined) {
        this.#eventSourceSeq = Math.max(this.#eventSourceSeq, core.recoveredSourceSeq);
        if (this.#deferredTurnStartEvents.length > 0) return "held";
        this.#settleRestoredStoppedTurn(core, null);
        return "none";
      }
      const fromDeferredQueue = deferredEvent !== undefined;
      if (!fromDeferredQueue && event.sourceSeq > this.#eventSourceSeq + 1) {
        this.#eventSourceSeq = Math.max(this.#eventSourceSeq, Math.min(event.sourceSeq - 1, core.recoveredSourceSeq));
      }
      if (!fromDeferredQueue && event.sourceSeq !== this.#eventSourceSeq + 1) {
        throw new Error(
          `PRP provider event window advanced past source sequence ${this.#eventSourceSeq + 1}`,
        );
      }
      if (this.#recoveryTurnBindingPending && !RECOVERY_BINDING_PASSTHROUGH_EVENT_TYPES.has(event.eventType)) {
        // Reconnection can deliver mid-turn items before thread/read obtains
        // the authenticated active provider turn. Retain canonical events,
        // not notifications rehydrated with an empty/stale turn identity.
        // Identity events still advance startup; command results are consumed
        // independently, so session.snapshot cannot deadlock behind this gate.
        if (this.#deferredTurnStartEvents.length >= 4_096) {
          throw new Error("recovery produced too many events before its turn binding");
        }
        this.#eventSourceSeq = event.sourceSeq;
        this.#deferredTurnStartEvents.push(structuredClone(event));
        continue;
      }
      const eventPayload = record(event.envelope.payload).payload;
      const turnStartWhileCommandResultPending =
        this.#turnStartResponsePending &&
        this.#expectedProviderTurnId === null &&
        (event.eventType === "turn.started" ||
          (event.eventType === "provider.event" &&
            unwrapRunnerdProviderNotifications(eventPayload).some(
              (notification) => notification.method === "turn/started",
            )));
      // The durable command result is the only correlation authority for a
      // provider-assigned turn id. Copy an early start and its following
      // events out of the control plane's sliding window until that exact
      // expected identity is installed.
      if (
        !fromDeferredQueue &&
        (turnStartWhileCommandResultPending ||
          (this.#turnStartResponsePending &&
            this.#expectedProviderTurnId === null &&
            this.#deferredTurnStartEvents.length > 0))
      ) {
        if (this.#deferredTurnStartEvents.length >= 4_096) {
          throw new Error(
            "turn/start produced too many events before its durable command result",
          );
        }
        this.#eventSourceSeq = event.sourceSeq;
        this.#deferredTurnStartEvents.push(structuredClone(event));
        continue;
      }
      const terminalWhileTurnStartPending =
        this.#turnStartResponsePending &&
        (TURN_TERMINAL_EVENT_TYPES.has(event.eventType) ||
          (event.eventType === "provider.event" &&
            unwrapRunnerdProviderNotifications(eventPayload).some(
              (notification) => notification.method === "turn/completed",
            ))) &&
        terminalMayBelongToPendingTurnStart({
          expectedProviderTurnId: this.#expectedProviderTurnId,
          terminalProviderTurnId: runnerdTerminalProviderTurnId(event.eventType, eventPayload),
        });
      if (terminalWhileTurnStartPending) {
        if (!fromDeferredQueue) {
          this.#eventSourceSeq = event.sourceSeq;
          this.#deferredTurnStartEvents.push(structuredClone(event));
        }
        return "held";
      }
      // The control plane retains a sliding committed-event window. Track its
      // durable protocol cursor rather than an array index: once that array is
      // full, new events replace its prefix without increasing its length.
      if (fromDeferredQueue) this.#deferredTurnStartEvents.shift();
      else this.#eventSourceSeq = event.sourceSeq;
      if (event.eventType === "runner.attachment.settled") continue;
      if (event.eventType === "auth.credentials.updated" && this.options.onCredentialsUpdated) continue;
      if (event.eventType === "runtime.activity.recorded") {
        this.#queue.push({ method: "paperclip/runtimeActivityRecorded", params: {
          [RUNNERD_RUNTIME_ACTIVITY]: true,
          runId: event.envelope.runId,
          payload: eventPayload,
        } });
        continue;
      }
      if (
        event.eventType === "harness.ready" ||
        event.eventType === "session.started" ||
        event.eventType === "session.resumed"
      ) {
        this.#applyProviderIdentityEvent(event);
        continue;
      }
      if (event.eventType === "turn.started") this.#settleRestoredStoppedTurn(core, event);
      else if (this.#providerStartedTurns()) this.#deliverProviderTurnStart(events, event.sourceSeq);
      if (event.eventType === "session.capabilities.updated" && this.options.provider === "acpx") {
        const capabilities = record(record(event.envelope.payload).payload);
        if (capabilities.turnControls !== undefined) {
          this.#turnControls = parseAcpxTurnControlCapabilities(capabilities.turnControls, this.options.acpxAgent ?? "codex");
        }
      }
      if (event.eventType === "harness.diagnostic") {
        const diagnostic = record(record(event.envelope.payload).payload);
        if (
          diagnostic.providerMethod === "acpx/process" &&
          diagnostic.role === "acp_agent" &&
          typeof diagnostic.pid === "number"
        ) {
          const startedAt =
            this.#evidence.agentPid === diagnostic.pid &&
            this.#evidence.agentProcessStartedAt !== null
              ? this.#evidence.agentProcessStartedAt
              : readLocalProcessStartedAt(diagnostic.pid);
          this.#evidence.agentPid = diagnostic.pid;
          this.#evidence.agentProcessStartedAt = startedAt;
          this.#publish();
        }
      }
      if (event.eventType === "runtime_request.created") {
        const request = record(record(event.envelope.payload).payload).request;
        const normalizedRequest = record(request);
        const requestId =
          typeof normalizedRequest.requestId === "string"
            ? normalizedRequest.requestId
            : "";
        const origin = record(normalizedRequest.origin);
        const method = typeof origin.method === "string" ? origin.method : "";
        const permission = normalizedRequest.type === "permission" && normalizedRequest.requestKind === "permission_approval"
          && ["session/request_permission", "mcpServer/elicitation/request"].includes(method);
        const params = permission ? bridgedAcpxPermissionParams(
          event,
          this.#threadId,
          this.#turnId,
        ) : bridgedCodexQuestionParams(
          normalizedRequest,
          method,
          this.#threadId,
          this.#turnId,
        );
        if (
          requestId &&
          params &&
          (method === "item/tool/requestUserInput" ||
            method === "tool/requestUserInput" ||
            method === "mcpServer/elicitation/request" ||
            isAcpxCanonicalInputMethod(method) || permission) &&
          !this.#bridgedRuntimeInputs.has(requestId)
        ) {
          const binding = {
            permission,
            durableTurnId:
              typeof event.envelope.turnId === "string"
                ? event.envelope.turnId
                : this.#durableTurnId,
          };
          this.#bridgedRuntimeInputs.set(requestId, binding);
          const request: CodexRpcServerRequest = {
            id: requestId,
            method,
            params,
            paperclipTrace: {
              sourceEventId: event.sourceEventId,
              sourceEventType: event.eventType,
            },
          };
          const threadId = this.#threadId, turnId = this.#turnId, handler = this.#handler;
          const runId = core.store.state.identity.runId;
          this.#queue.pushControl(request, () => {
            // Recheck authority when the consumer resumes. Retain the durable
            // fact and pending binding while stale source presentation is held.
            const owner = this.#authorityRunId();
            if (this.#closed || this.#failure || this.#core !== core || this.#handler !== handler
              || this.#retainsSourceInputs()
              || core.store.state.identity.runId !== runId || owner !== undefined && owner !== runId
              || this.#threadId !== threadId || this.#turnId !== turnId
              || this.#bridgedRuntimeInputs.get(requestId) !== binding) return;
            try {
              void handler(request).catch((error) => {
                this.#failTransport(error instanceof Error ? error : new Error(String(error)));
              });
            } catch (error) {
              this.#failTransport(error instanceof Error ? error : new Error(String(error)));
            }
          });
        }
        continue;
      }
      if (
        event.eventType === "runtime_request.resolved" ||
        event.eventType === "runtime_request.cancelled" ||
        event.eventType === "runtime_request.expired"
      ) {
        const requestId = record(
          record(event.envelope.payload).payload,
        ).requestId;
        if (typeof requestId === "string")
          this.#bridgedRuntimeInputs.delete(requestId);
        // Operator resolution/Stop keep their existing acknowledgement path.
        const expiry = runnerdRuntimeRequestExpiryNotification(event.eventType, record(eventPayload), this.#threadId, this.#turnId);
        if (expiry) this.#queue.push({ ...expiry,
          ...(this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH ? { paperclipTrace: {
            sourceEventId: event.sourceEventId, sourceEventType: event.eventType,
          } } : {}),
        });
        continue;
      }
      if (event.eventType === "run.terminal" && this.#providerStartedTurns()) {
        this.#queue.push({ method: "paperclip/runTerminal", params: { [RUNNERD_RUN_TERMINAL]: true, threadId: this.#threadId } });
      }
      const sessionUpdatePayload = record(eventPayload);
      const canonicalMethod = runnerdCanonicalNotificationMethod(
        event.eventType,
        sessionUpdatePayload,
      );
      const notifications =
        isCanonicalProviderEventType(event.eventType) && !canonicalMethod
          ? [{ method: "paperclip/canonicalProviderEvent", params: {
              ...(this.#threadId ? { threadId: this.#threadId } : {}),
              ...(this.#turnId ? { turnId: this.#turnId } : {}),
              eventType: event.eventType, payload: eventPayload,
              itemId: event.envelope.itemId,
            } }]
          : event.eventType === "provider.event"
          ? unwrapRunnerdProviderNotifications(eventPayload)
          : canonicalMethod
            ? expandRunnerdCanonicalNotifications(canonicalMethod, eventPayload, event.eventType)
            : [];
      for (const payload of notifications) {
        const method = payload.method;
        if (typeof method !== "string") continue;
        const rawParams = record(payload.params);
        const rawTurn = record(rawParams.turn);
        // Correlate starts only with an explicit provider-native identity.
        // The later rehydration fallback may use the durable controller turn,
        // which is not evidence that the provider accepted this command.
        const explicitProviderTurnId =
          method === "turn/started"
            ? typeof rawParams.providerTurnId === "string" &&
              rawParams.providerTurnId.length > 0
              ? rawParams.providerTurnId
              : typeof rawTurn.id === "string" && rawTurn.id.length > 0
                ? rawTurn.id
                : event.eventType === "provider.event" &&
                    typeof rawParams.turnId === "string" &&
                    rawParams.turnId.length > 0
                  ? rawParams.turnId
                  : null
            : null;
        const params =
          method === "thread/tokenUsage/updated"
            ? rehydrateRunnerdUsageNotification(
                rawParams,
                this.#threadId,
                this.#turnId,
              )
            : method === "turn/plan/updated"
              ? rehydrateRunnerdPlanNotification(
                  rawParams,
                  this.#threadId,
                  this.#turnId,
                )
            : method === "paperclip/workspaceChange/updated"
              ? rehydrateRunnerdWorkspaceChangeNotification(
                  rawParams,
                  this.#threadId,
                  this.#turnId,
                )
            : method === "paperclip/runResult"
              ? rehydrateRunnerdResultNotification(
                  rawParams,
                  this.#threadId,
                  this.#turnId,
                  typeof event.envelope.itemId === "string"
                    ? event.envelope.itemId
                    : "semantic-result",
                )
            : method === "thread/goal/updated" ||
                method === "thread/goal/cleared"
              ? rehydrateRunnerdGoalNotification(
                  rawParams,
                  this.#threadId,
                  method,
                )
            : event.eventType === "item.delta"
              ? rehydrateRunnerdDeltaNotification(rawParams, this.#threadId, this.#turnId)
            : event.eventType !== "provider.event" &&
                (method === "item/started" || method === "item/completed")
              ? rehydrateRunnerdItemNotification(
                  rawParams,
                  this.#threadId,
                  this.#turnId,
                )
            : event.eventType !== "provider.event" &&
                (method === "turn/started" || method === "turn/completed")
              ? rehydrateRunnerdTurnNotification(
                  rawParams,
                  this.#threadId,
                  this.#turnId,
                  method,
                )
              : rawParams;
        if (
          params.turnId === undefined &&
          typeof event.envelope.turnId === "string" && event.envelope.turnId.length > 0
        ) {
          params.turnId = event.envelope.turnId;
        }
        // Only the canonical start establishes provider turn identity. Other
        // normalized events inherit the durable controller turn from the PRP
        // envelope; allowing one of them to update this binding would replace
        // the provider-native id before its terminal is rehydrated.
        if (method === "turn/started") {
          const providerTurnId = record(params.turn).id ?? params.turnId;
          const disposition = turnStartNotificationDisposition({
            responsePending: this.#turnStartResponsePending,
            expectedProviderTurnId: this.#expectedProviderTurnId,
            observedProviderTurnId: explicitProviderTurnId ?? "",
          });
          if (disposition === "defer") {
            throw new Error(
              "turn/started advanced before its durable command result",
            );
          }
          if (disposition === "reject") {
            const error = new Error(
              "turn/started identity disagreed with its durable command result",
            );
            this.#failTransport(error);
            throw error;
          }
          if (typeof providerTurnId === "string" && providerTurnId.length > 0) {
            this.#turnId = providerTurnId;
            this.#deliveredProviderTurnStarts.add(providerTurnId);
            if (this.#turnStartResponsePending) {
              this.#observedTurnStartEpoch = this.#turnStartResponseEpoch;
            }
          }
        }
        this.#queue.push({
          method,
          params,
          ...(this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH
            ? {
                paperclipTrace: {
                  sourceEventId: event.sourceEventId,
                  sourceEventType: event.eventType,
                },
              }
            : {}),
        });
      }
      if (this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH) {
        const pending = {
          sourceEventId: event.sourceEventId,
          eventType: event.eventType,
          visibleNotificationCount: notifications.length,
        };
        const traceResult = appendRunnerdRehydrationTrace(
          this.#traceFrameIndex,
          this.options.environment.PAPERCLIP_PROVIDER_TRACE_PATH,
          pending.sourceEventId,
          pending.eventType,
          pending.visibleNotificationCount,
          this.#nextTraceDebugSequence,
        );
        if (traceResult === "written") {
          this.#nextTraceDebugSequence += 1;
        } else if (
          traceResult === "retry" &&
          this.#pendingTraceRehydrations.length < 4_096
        ) {
          this.#pendingTraceRehydrations.push(pending);
        } else if (traceResult === "retry") {
          this.#traceRehydrationSpoolOverflow = true;
        }
      }
      // The strict Codex driver must bind the provider turn from the response
      // before it observes terminal notifications. A fast provider can commit
      // start and terminal events in one durable batch, so stop after exposing
      // turn/started while the request is pending. The next task drains the
      // remaining events; a terminal among them stays held until the response
      // is released.
      if (
        this.#turnStartResponsePending &&
        notifications.some(
          (notification) => notification.method === "turn/started",
        )
      ) {
        return "next_task";
      }
    }
  }

  #settleRestoredStoppedTurn(core: DurablePrpControlPlane, nextStart: DurableRecoveryCommittedEvent | null): void {
    const { state } = core.store;
    const restoredThroughControllerSeq = this.#carriedCommandCount ?? 0;
    if (this.#recoveryTurnBindingPending || this.#turnStartResponsePending
      || !state.commands.some(command => command.type === "turn.stop" && command.controllerSeq <= restoredThroughControllerSeq)) return;
    const boundary = nextStart?.sourceSeq ?? this.#eventSourceSeq + 1;
    const earlier = state.committedEvents.filter(
      (event) => event.sourceSeq < boundary && event.envelope.runId === state.identity.runId,
    );
    const turnId = (this.#providerStartedTurns() ? providerTurnStartBefore(earlier, boundary)?.turnId : null) ?? this.#turnId;
    const next = nextStart === null ? null : record(record(nextStart.envelope.payload).payload);
    if (this.#settledStoppedTurns.has(turnId) || next?.providerTurnId === turnId) return;
    const terminal = runnerdRestoredStopTerminal(state, turnId, { restoredThroughControllerSeq, nextTurnStarts: nextStart !== null });
    if (terminal === null) return;
    if (this.#providerStartedTurns()) this.#deliverProviderTurnStart(earlier, boundary);
    this.#settledStoppedTurns.add(turnId);
    this.#queue.push({ method: "turn/completed", params: {
      threadId: this.#threadId, turnId, turn: { id: turnId, items: [], ...terminal },
    } });
  }

  #applyProviderIdentityEvent(event: DurableRecoveryCommittedEvent): void {
    if (
      event.eventType !== "harness.ready" &&
      event.eventType !== "session.started" &&
      event.eventType !== "session.resumed"
    ) {
      return;
    }
    this.#providerIdentityEventType = event.eventType;
    const started = record(record(event.envelope.payload).payload);
    const runtimeIdentity = record(started.runtimeIdentity);
    const descriptor = record(started.providerDescriptor);
    const {
      processId: pid,
      threadId,
      sessionId,
    } = resolveRunnerdSessionIdentity(started);
    const providerIdentity = record(started.providerIdentity);
    const observedModel = this.options.provider === "acpx" ? providerIdentity.effectiveModel : descriptor.effectiveModel;
    if (typeof observedModel === "string" && observedModel.trim()) this.#observedProviderModel = observedModel;
    this.#confirmCheckpointProviderIdentity(started, event.eventType);
    if (this.options.provider === "acpx") {
      if (descriptor.turnControls !== undefined && descriptor.agent !== (this.options.acpxAgent ?? "codex")) {
        throw new Error("ACPX capability identity differs from the admitted profile");
      }
      const claudeEffort = admittedClaudeEffort(this.options.acpxAgent ?? "codex", this.options.claudeEffort, descriptor, providerIdentity);
      const grokEffort = admittedGrokEffort(this.options.acpxAgent ?? "codex", this.options.grokEffort, descriptor, providerIdentity);
      admittedGrokWebSearchPolicy(this.options.acpxAgent ?? "codex", this.options.grokDisableWebSearch, descriptor, providerIdentity);
      if (claudeEffort !== undefined) this.#evidence.claudeEffort = claudeEffort;
      if (grokEffort !== undefined) this.#evidence.grokEffort = grokEffort;
      if (this.options.grokDisableWebSearch !== undefined) this.#evidence.grokDisableWebSearch = this.options.grokDisableWebSearch;
      const piThinkingLevel = admittedPiThinkingLevel(this.options.acpxAgent ?? "codex", this.options.piThinkingLevel, descriptor, providerIdentity);
      if (piThinkingLevel !== undefined) this.#evidence.piThinkingLevel = piThinkingLevel;
      this.#turnControls = parseAcpxTurnControlCapabilities(descriptor.turnControls, descriptor.agent);
    }
    if (pid !== null) {
      const startedAt =
        this.#evidence.providerPid === pid &&
        this.#evidence.providerProcessStartedAt !== null
          ? this.#evidence.providerProcessStartedAt
          : readLocalProcessStartedAt(pid);
      this.#evidence.providerPid = pid;
      this.#evidence.providerProcessStartedAt = startedAt;
      if (descriptor.driver === "acpx_runtime") {
        this.#evidence.sidecarPid = pid;
        this.#evidence.sidecarProcessStartedAt = startedAt;
      } else {
        this.#evidence.codexPid = pid;
        this.#evidence.codexProcessStartedAt = startedAt;
      }
    }
    if (typeof descriptor.driver === "string")
      this.#evidence.providerDriver = descriptor.driver;
    if (typeof descriptor.providerVersion === "string")
      this.#evidence.providerVersion = descriptor.providerVersion;
    if (
      descriptor.agent === "pi" ||
      descriptor.agent === "claude" ||
      descriptor.agent === "codex" ||
      descriptor.agent === "cursor" ||
      descriptor.agent === "copilot" ||
      descriptor.agent === "antigravity" ||
      descriptor.agent === "grok"
    )
      this.#evidence.acpxAgent = descriptor.agent;
    if (typeof descriptor.agentServerVersion === "string")
      this.#evidence.agentServerVersion = descriptor.agentServerVersion;
    if (typeof descriptor.agentRuntimeVersion === "string")
      this.#evidence.agentRuntimeVersion = descriptor.agentRuntimeVersion;
    if (typeof descriptor.acpProtocolVersion === "number")
      this.#evidence.acpProtocolVersion = descriptor.acpProtocolVersion;
    if (typeof descriptor.agentProcessId === "number") {
      const startedAt =
        this.#evidence.agentPid === descriptor.agentProcessId &&
        this.#evidence.agentProcessStartedAt !== null
          ? this.#evidence.agentProcessStartedAt
          : readLocalProcessStartedAt(descriptor.agentProcessId);
      this.#evidence.agentPid = descriptor.agentProcessId;
      this.#evidence.agentProcessStartedAt = startedAt;
    }
    if (
      runtimeIdentity.executionKind === "local_process" ||
      runtimeIdentity.executionKind === "remote_service"
    ) {
      this.#evidence.providerExecutionKind = runtimeIdentity.executionKind;
    }
    if (runtimeIdentity.service === "anthropic_managed_agents") {
      this.#evidence.providerService = "anthropic_managed_agents";
    } else if (runtimeIdentity.service === "aws_bedrock_agentcore_harness") {
      this.#evidence.providerService = "aws_bedrock_agentcore_harness";
    } else if (runtimeIdentity.service === "aws_bedrock_agentcore_runtime") {
      this.#evidence.providerService = "aws_bedrock_agentcore_runtime";
    }
    if (threadId !== null) this.#threadId = threadId;
    if (sessionId !== null) this.#sessionId = sessionId;
    if (typeof providerIdentity.kind === "string") {
      this.#providerIdentity = structuredClone(providerIdentity);
    }
    this.#publish();
  }

  #confirmCheckpointProviderIdentity(input: unknown, source: string): void {
    const checkpointExpectation = this.#checkpointProviderIdentityExpectation;
    if (checkpointExpectation === null) return;
    const { threadId, sessionId } = resolveRunnerdSessionIdentity(input);
    const providerIdentity = record(record(input).providerIdentity);
    if (
      threadId === null &&
      sessionId === null &&
      typeof providerIdentity.kind !== "string"
    ) {
      return;
    }
    const providerIdentityMatches =
      checkpointExpectation.providerIdentity === null ||
      (typeof providerIdentity.kind === "string" &&
        durableRecoveryInternals.canonicalJson(providerIdentity) ===
          durableRecoveryInternals.canonicalJson(
            checkpointExpectation.providerIdentity,
          ));
    const mismatchFields = [
      ...(threadId === checkpointExpectation.driverSessionId
        ? []
        : ["driverSessionId"]),
      ...(sessionId === checkpointExpectation.providerSessionId
        ? []
        : ["providerSessionId"]),
      ...(providerIdentityMatches ? [] : ["providerIdentity"]),
    ];
    if (mismatchFields.length > 0) {
      throw new Error(
        `native_adopted_provider_identity_mismatch: ${source} did not match the exact durable checkpoint (${mismatchFields.join(", ")})`,
      );
    }
    if (this.#checkpointProviderIdentityConfirmed) return;
    this.#checkpointProviderIdentityConfirmed = true;
    this.#diagnostic(`confirmed adopted provider identity against ${source}`);
  }

  #flushPendingTraceRehydrations(): void {
    const tracePath = this.options.environment?.PAPERCLIP_PROVIDER_TRACE_PATH;
    if (!tracePath) return;
    const retry: PendingTraceRehydration[] = [];
    for (const pending of this.#pendingTraceRehydrations) {
      const traceResult = appendRunnerdRehydrationTrace(
        this.#traceFrameIndex,
        tracePath,
        pending.sourceEventId,
        pending.eventType,
        pending.visibleNotificationCount,
        this.#nextTraceDebugSequence,
      );
      if (traceResult === "written") this.#nextTraceDebugSequence += 1;
      else if (traceResult === "retry") retry.push(pending);
    }
    this.#pendingTraceRehydrations = retry;

    const driverRetry: PendingDriverTraceInterpretation[] = [];
    for (const pending of this.#pendingDriverTraceInterpretations) {
      const traceResult = appendCodexDriverInterpretationTrace(
        this.#traceFrameIndex,
        tracePath,
        pending,
        this.#nextTraceDebugSequence,
      );
      if (traceResult === "written") this.#nextTraceDebugSequence += 1;
      else if (traceResult === "retry") driverRetry.push(pending);
    }
    this.#pendingDriverTraceInterpretations = driverRetry;
  }

  #pumpEventsSafely(): void {
    try {
      this.#pumpEvents();
    } catch (error) {
      this.#failTransport(
        new Error(
          `provider_transport_failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }

  readonly #stateChangeWaiters = createStateChangeWaiterSet();

  #notifyStateChangeWaiters(): void {
    this.#stateChangeWaiters.notify();
  }

  #waitForStateChange(maxDelayMs: number): Promise<void> {
    return this.#stateChangeWaiters.wait(maxDelayMs);
  }

  #followCommittedEvents(core: DurablePrpControlPlane): void {
    this.#stopFollowingCore?.();
    this.#stopFollowingCore = core.onReadableStateChange(() => {
      if (this.#core === core) {
        this.#wakePump();
        this.#notifyStateChangeWaiters();
      }
    });
  }

  #startPump(): void {
    this.#pumpActive = true;
    this.#wakePump();
  }

  #stopPump(): void {
    this.#pumpActive = false;
    if (this.#pumpWake !== null) clearImmediate(this.#pumpWake);
    this.#pumpWake = null;
    this.#retryPumpWhile(false);
  }

  /**
   * Deliver in the next task. The control plane can report a change partway
   * through its own commit, so the pump never runs inside that call; several
   * changes in one task share a single pass.
   */
  #wakePump(): void {
    if (!this.#pumpActive || this.#pumpWake !== null) return;
    this.#pumpWake = setImmediate(() => {
      this.#pumpWake = null;
      if (this.#pumpActive) this.#pumpEventsSafely();
    });
  }

  #retryPumpWhile(held: boolean): void {
    if (held && this.#pumpActive) {
      this.#pumpRetry ??= setInterval(() => this.#pumpEventsSafely(), PUMP_HELD_RETRY_MS);
    } else if (this.#pumpRetry !== null) {
      clearInterval(this.#pumpRetry);
      this.#pumpRetry = null;
    }
  }

  /** True only when a runnerd this transport spawned on this host has exited
   * and its journalled provider and tool processes are proven stopped. */
  async #reapLostLocalRunnerLineage(closeDeadline: number): Promise<boolean> {
    const lineage = await this.#exitedLocalRunnerLineage();
    if (!lineage) return false;
    const report = await reapExitedRunnerLineage({
      ...lineage,
      // A small floor keeps the proof possible when close already used its budget.
      timeoutMs: Math.max(5_000, closeDeadline - Date.now()),
    });
    this.#diagnostic(`native_session_runner_loss_lineage ${JSON.stringify(report ?? { verified: false, reason: "report_unavailable" })}`);
    return report?.verified === true;
  }

  async #localRunnerStopRecheck(closeStartedAt: number): Promise<(() => Promise<boolean>) | undefined> {
    const lineage = await this.#exitedLocalRunnerLineage();
    return lineage
      ? () => exitedRunnerLineageStopped({ ...lineage, runnerStartedAt: new Date(closeStartedAt), timeoutMs: 5_000 })
      : undefined;
  }

  async #exitedLocalRunnerLineage(): Promise<{ runnerBinaryPath: string; stateDirectory: string; runnerPid: number } | null> {
    const handle = this.#handle;
    const runnerPid = handle?.child.pid;
    // A launcher-owned runnerd may run elsewhere (a remote sandbox), and an
    // adopted runnerd is not this process's child, so its exit is not ours to
    // confirm. Only a direct local spawn is reaped here.
    if (!handle || runnerPid === undefined || this.options.runnerProcessLauncher
      || this.options.adoptExistingRunner || !(await this.#runnerHasExited())) return null;
    return {
      runnerBinaryPath: this.options.runnerBinary
        ?? (this.options.prepareLaunch ? "paperclip-runnerd" : defaultCapabilityRunnerdBinary()),
      stateDirectory: this.options.runnerStateDirectory ?? resolve(this.#root, "runner"),
      runnerPid,
    };
  }

  async #runnerHasExitedDuringWait(
    state: { nextAdoptedProbeAt: number },
    probeIntervalMs = 250,
  ): Promise<boolean> {
    if (this.#handle) return this.#runnerHasExited();
    if (!this.options.adoptExistingRunner) return true;
    if (this.#evidence.runnerExited) return true;
    const now = Date.now();
    if (now < state.nextAdoptedProbeAt) return false;
    state.nextAdoptedProbeAt = now + probeIntervalMs;
    return this.#runnerHasExited();
  }

  async #runnerHasExited(): Promise<boolean> {
    // A runnerd killed by a signal reports exitCode null and its signalCode.
    if (this.#handle) {
      const handle = this.#handle;
      const exited = handle.isExitConfirmed?.()
        ?? (handle.child.exitCode !== null || (handle.child.signalCode ?? null) !== null);
      // A runner that only settled a suspend left by an earlier attempt is
      // being restarted in place; startup keeps waiting for its replacement.
      if (exited && !this.#startupComplete && await this.#carriedSuspendExits.get(handle))
        return this.#closed || this.#failure !== null;
      return exited;
    }
    const adoptedRunner = this.options.adoptExistingRunner;
    if (!adoptedRunner) return true;
    try {
      const alive = await adoptedRunner.isAlive();
      if (alive) this.#adoptedLivenessUnverifiedSince = null;
      return !alive;
    } catch (error) {
      const graceMs = this.options.runnerReconnectGraceMs ?? 0;
      if (graceMs > 0) {
        const now = Date.now();
        this.#adoptedLivenessUnverifiedSince ??= now;
        if (now - this.#adoptedLivenessUnverifiedSince < graceMs) {
          return false;
        }
      }
      throw error;
    }
  }

  #watchAdoptedRunner(
    adoptedRunner: NonNullable<
      CapabilityRunnerdCodexTransportOptions["adoptExistingRunner"]
    >,
  ): void {
    let checking = false;
    this.#adoptedRunnerMonitor = setInterval(() => {
      if (checking || this.#closed || (this.#releaseEpisode && !this.#releaseEpisode.claimed)) return;
      checking = true;
      void Promise.resolve(adoptedRunner.isAlive())
        .then(async (alive) => {
          this.#adoptedLivenessUnverifiedSince = null;
          if (alive || this.#closed || (this.#releaseEpisode && !this.#releaseEpisode.claimed)) return;
          const exitError = await Promise.resolve(adoptedRunner.readExitError?.()).catch(() => null);
          if (this.#closed || (this.#releaseEpisode && !this.#releaseEpisode.claimed)) return;
          this.#adoptedRunnerExitError = exitError ?? null;
          this.#evidence.runnerExited = true;
          this.#publish();
          this.#failTransport(
            createAdoptedRunnerExitedError(
              "native_adopted_runner_exited: the verified runner exited while its durable authority was active",
              exitError,
              (text) => this.#redactExitDiagnostic(text),
            ),
          );
        })
        .catch((error) => {
          const now = Date.now();
          this.#adoptedLivenessUnverifiedSince ??= now;
          if (now - this.#adoptedLivenessUnverifiedSince < (this.options.runnerReconnectGraceMs ?? 0)) return;
          if (!this.#closed && !(this.#releaseEpisode && !this.#releaseEpisode.claimed)) {
            const errRecord = error && typeof error === "object"
              ? (error as { code?: unknown; remoteRunnerRecovery?: unknown })
              : null;
            const unverifiable = new Error(
              "native_adopted_runner_identity_unverifiable: runner liveness could not be revalidated",
              error !== undefined ? { cause: error } : undefined,
            );
            if (
              errRecord?.code === "runner_remote_process_identity_unavailable" &&
              errRecord.remoteRunnerRecovery &&
              typeof errRecord.remoteRunnerRecovery === "object"
            ) {
              Object.assign(unverifiable, {
                code: "runner_remote_process_identity_unavailable",
                remoteRunnerRecovery: errRecord.remoteRunnerRecovery,
              });
            }
            this.#failTransport(unverifiable);
          }
        })
        .finally(() => {
          checking = false;
        });
    }, 250);
    this.#adoptedRunnerMonitor.unref?.();
  }

  async #awaitAdoptedRunnerConnection(
    adoptedRunner: NonNullable<
      CapabilityRunnerdCodexTransportOptions["adoptExistingRunner"]
    >,
    ready?: () => Promise<void>,
  ): Promise<void> {
    const core = this.#core;
    if (!core) throw new Error("native_runner_authority_unavailable");
    this.#diagnostic(
      `waiting for adopted runner ${adoptedRunner.pid} to authenticate to its durable PRP authority`,
    );
    try {
      await awaitAdoptedRunnerAuthentication({
        activeConnectionCount: () => core.activeRunnerConnectionCount(),
        isAlive: () => adoptedRunner.isAlive(),
        readExitError: () => this.#adoptedRunnerExitError ?? adoptedRunner.readExitError?.() ?? null,
        redact: (text) => this.#redactExitDiagnostic(text),
        isExitObserved: () => this.#evidence.runnerExited,
        waitForStateChange: (maxDelayMs) => this.#waitForStateChange(maxDelayMs),
        probeIntervalMs: 250,
        throwIfFailed: () => { this.#assertStartupOpen(); this.#throwIfFailed(); },
        failure: Promise.race([
          this.#failureSignal,
          this.#closedSignal.then(() => { throw new Error("runnerd transport closed during provider startup"); }),
        ]),
        ready,
        timeoutMs: this.options.runnerReconnectGraceMs ?? 30_000,
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.#failTransport(failure);
      throw failure;
    }
    this.#assertStartupOpen();
    this.#adoptedRunnerAuthenticated = true;
    this.#diagnostic(
      `adopted runner ${adoptedRunner.pid} authenticated to its durable PRP authority`,
    );
  }

  async #readPrivateTailText(filePath: string, maxTailBytes: number): Promise<string> {
    let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
    try {
      handle = await openAsync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size <= 0) return "";
      const toRead = Math.min(stats.size, maxTailBytes);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, Math.max(0, stats.size - toRead));
      return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
      return "";
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #readBoundedPrivateRunnerState(filePath: string, maxBytes: number): Promise<Record<string, unknown> | null> {
    let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
    try {
      handle = await openAsync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes) return null;
      const buffer = Buffer.allocUnsafe(stats.size);
      const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
      return record(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  #redactExitDiagnostic(text: string): string {
    return redactProviderDiagnostic(
      redactObservabilityDiagnostic(
        text,
        this.options.environment,
        this.options.observability?.otelConfig,
      ),
    );
  }

  async #readExitedRunnerDiagnosticFallback(
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<string> {
    const unexpectedExit = signal !== null || (exitCode !== null && exitCode !== 0);
    const redact = (text: string): string => this.#redactExitDiagnostic(text);
    const parts: string[] = [];
    const diagnosticsDir = resolve(this.#root, "diagnostics");
    for (const fileName of ["runnerd.stderr.log", "runnerd.process-stderr.log"]) {
      const filePath = resolve(diagnosticsDir, fileName);
      // Read only a bounded tail via O_NOFOLLOW + fstat and redact before truncating
      // so secrets spanning a slice boundary cannot remain partially unredacted.
      const tailText = await this.#readPrivateTailText(filePath, 16_384);
      const redactedTail = redact(tailText).trim();
      if (redactedTail) {
        parts.push(redactedTail.slice(-700));
        break;
      }
    }
    const localStatePath = resolve(
      this.options.runnerStateDirectory ?? resolve(this.#root, "runner"),
      "runner-state.json",
    );
    let runnerState = await this.#readBoundedPrivateRunnerState(localStatePath, 1_048_576);
    if (!runnerState && this.options.readRunnerState && unexpectedExit) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const candidate = await Promise.race([
          this.options.readRunnerState(),
          new Promise<null>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout(null), 1_000);
            timer.unref?.();
          }),
        ]);
        if (candidate && typeof candidate === "object") {
          runnerState = record(candidate);
        }
      } catch {
        // Best-effort remote state read on unexpected exit.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (runnerState) {
      const failure =
        typeof runnerState.recoverableFailure === "string"
          ? runnerState.recoverableFailure
          : typeof runnerState.recoverable_failure === "string"
            ? runnerState.recoverable_failure
            : null;
      const diagnostics = Array.isArray(runnerState.diagnostics)
        ? runnerState.diagnostics
            .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
            .slice(-3)
        : [];
      const lifecycle = typeof runnerState.lifecycle === "string" ? runnerState.lifecycle : null;
      const stateParts: string[] = [];
      if (failure) stateParts.push(`recoverableFailure=${failure}`);
      if (unexpectedExit && lifecycle) stateParts.push(`lifecycle=${lifecycle}`);
      if (diagnostics.length > 0) stateParts.push(`diagnostics=${diagnostics.join(" | ")}`);
      if (stateParts.length > 0) {
        parts.push(redact(stateParts.join(" ")).slice(-300));
      }
    }
    const raw = parts.join("; ").trim();
    if (!raw) return "";
    return redact(raw).slice(-1_000);
  }

  #watchRunner(handle: RunnerProcessHandle): void {
    const carriedSuspendExit = handle.completion.then(
      (result) => this.#settledOnlyCarriedSuspend(handle, result.code),
      () => false,
    );
    this.#carriedSuspendExits.set(handle, carriedSuspendExit);
    void handle.completion.then(
      async (result) => {
        const exitConfirmed = handle.isExitConfirmed?.() ?? true;
        this.#evidence.runnerExited = exitConfirmed;
        this.#evidence.runnerExitCode = result.code;
        this.#evidence.runnerSignal = result.signal as NodeJS.Signals | null;
        const detail =
          result.stderr.trim() ||
          result.stdout.trim() ||
          (result.code !== 0 || result.signal !== null
            ? await this.#readExitedRunnerDiagnosticFallback(result.code, result.signal as NodeJS.Signals | null)
            : "");
        if (detail) this.#diagnostic(detail.slice(-4_096));
        this.#publish();
        // runnerd exited on its own while the session was still open, without
        // a clean suspend: it was lost (killed or crashed). Close may reap its
        // journalled lineage. An exit during close is never treated as loss.
        if (exitConfirmed && !(result.code === 0 &&
          this.#core?.store.state.committedEvents.some((event) => event.eventType === "runner.suspending"))) {
          if (!this.#closed) this.#lostRunnerHandle = handle;
          else if (!this.#closeReleasedRunner) this.#lostWhileClosing = { handle, at: Date.now() };
        }
        if (this.#closed || this.#failure !== null || this.#handle !== handle || (this.#releaseEpisode && !this.#releaseEpisode.claimed))
          return;
        if (await carriedSuspendExit) {
          if (this.#closed || this.#failure !== null || this.#handle !== handle) return;
          this.#carriedSuspendRestartUsed = true;
          this.#diagnostic("runner settled a suspend left by an earlier attempt and exited; restarting it in place");
          void this.#recoverRunnerProcess(handle, detail, CARRIED_SUSPEND_RESTART_GRACE_MS);
          return;
        }
        if (this.#closed || this.#failure !== null || this.#handle !== handle) return;
        // A per-turn runner exits after its terminal suffix is durably ACKed.
        // Drain that suffix into the provider-facing queue before classifying
        // process completion; clean terminal exit is the expected lifecycle.
        this.#pumpEventsSafely();
        const expectedPerTurnExit =
          exitConfirmed &&
          result.code === 0 &&
          (this.options.lifecyclePolicy?.mode ?? "per_turn") === "per_turn" &&
          (this.#core?.store.state.committedEvents.some(
            (event) => event.eventType === "runner.suspending",
          ) ??
            false);
        if (expectedPerTurnExit) return;
        const code = !exitConfirmed
          ? "runner_process_termination_unconfirmed"
          : /provider_frame_too_large|stdout frame exceeded/i.test(detail)
            ? "provider_frame_too_large"
            : /runner_ingress_bind_conflict/i.test(detail)
              ? "runner_ingress_bind_conflict"
              : /transport[_ ]reconnect[_ ]grace[_ ]exceeded/i.test(detail)
                ? "transport_reconnect_grace_exceeded"
                : this.#startupComplete
                  ? "native_runner_process_exited"
                  : this.#startupFailureCode;
        if (
          code === "native_runner_process_exited" &&
          exitConfirmed &&
          this.options.runnerReconnectGraceMs !== undefined &&
          handle.restart
        ) {
          this.#recoverOrFailRunnerProcess(handle, detail);
          return;
        }
        this.#failTransport(
          new Error(
            `${code}: runnerd ${exitConfirmed ? "exited unexpectedly" : "process supervision ended"}${result.code === null ? "" : ` with code ${result.code}`}${detail ? `: ${detail.slice(-1_000)}` : ""}`,
          ),
        );
      },
      (error) => {
        const exitConfirmed = handle.isExitConfirmed?.() ?? true;
        const detail = error instanceof Error ? error.message : String(error);
        if (this.#handle === handle) {
          this.#evidence.runnerExited = exitConfirmed;
          if (detail) this.#diagnostic(detail.slice(-4_096));
          this.#publish();
        }
        if (exitConfirmed) {
          if (!this.#closed) this.#lostRunnerHandle = handle;
          else if (!this.#closeReleasedRunner) this.#lostWhileClosing = { handle, at: Date.now() };
        }
        if (this.#closed || this.#failure !== null || this.#handle !== handle)
          return;
        if (
          this.#startupComplete &&
          exitConfirmed &&
          this.options.runnerReconnectGraceMs !== undefined &&
          handle.restart
        ) {
          this.#recoverOrFailRunnerProcess(handle, detail);
          return;
        }
        const code = !exitConfirmed
          ? "runner_process_termination_unconfirmed"
          : this.#startupComplete
            ? "native_runner_process_exited"
            : this.#startupFailureCode;
        this.#failTransport(
          new Error(
            `${code}: runnerd ${!exitConfirmed ? "process supervision" : "process"} failed: ${detail}`,
            { cause: error },
          ),
        );
      },
    );
  }

  /**
   * A freeze or restart during `runner.suspend` leaves that command pending in
   * the controller journal. The next attempt's runner settles it from the
   * welcome and exits as suspended before it accepts this attempt's work. Only
   * that exit is restarted in place, once, and only when the durable runner
   * journal proves it: the runner's last command is exactly that earlier
   * suspend, settled by the controller, and the runner rests suspended with no
   * fence. It then executed nothing this attempt queued, so no turn started and
   * no provider work can repeat. The runner file is read only after an exit.
   */
  async #settledOnlyCarriedSuspend(handle: RunnerProcessHandle, code: number | null): Promise<boolean> {
    const core = this.#core;
    const carried = this.#carriedCommandCount;
    if (code !== 0 || handle.isExitConfirmed?.() === false || !handle.restart || core === null || carried === null
      || this.#carriedSuspendRestartUsed || this.#startupComplete || this.#closed || this.#failure !== null
      || this.options.adoptExistingRunner || this.options.runnerProcessLauncher || this.options.readRunnerState
      || this.options.runnerStateDirectory !== undefined) return false;
    let state: Record<string, unknown>;
    try {
      state = await this.#readDurableRunnerState();
    } catch {
      return false;
    }
    return carriedSuspendSettlementProven({
      runnerState: state,
      identity: core.store.state.identity,
      commands: core.store.state.commands,
      carriedCommandCount: carried,
    });
  }

  #recoverOrFailRunnerProcess(handle: RunnerProcessHandle, detail: string): void {
    this.#unstableRunnerRestores = unstableRunnerRestoreCount(
      this.#unstableRunnerRestores,
      this.#lastRunnerRestoreAt,
      Date.now(),
    );
    if (this.#unstableRunnerRestores >= MAX_UNSTABLE_RUNNER_RESTORES) {
      this.#failTransport(
        new Error(
          `native_runner_process_exited: runnerd exited ${this.#unstableRunnerRestores} times within ${RUNNER_RESTORE_STABLE_MS}ms of being restored${detail ? `: ${detail.slice(-1_000)}` : ""}`,
        ),
      );
      return;
    }
    void this.#recoverRunnerProcess(handle, detail);
  }

  async #recoverRunnerProcess(
    failedHandle: RunnerProcessHandle,
    initialDetail: string,
    graceOverrideMs?: number,
  ): Promise<void> {
    if (
      this.#runnerRecoveryInProgress ||
      this.#closed ||
      this.#failure !== null ||
      this.#handle !== failedHandle ||
      this.#core === null ||
      !failedHandle.restart
    )
      return;
    this.#runnerRecoveryInProgress = true;
    const graceMs = graceOverrideMs ?? this.options.runnerReconnectGraceMs ?? 0;
    const deadline = Date.now() + graceMs;
    const delays = [250, 500, 1_000, 2_000, 5_000] as const;
    let attempt = 0;
    let restart = failedHandle.restart;
    let lastDetail = initialDetail;
    this.#diagnostic(
      `runner process disconnected; recovery is allowed for ${graceMs}ms`,
    );
    try {
      while (!this.#closed && this.#failure === null && Date.now() < deadline) {
        if (attempt > 0) {
          const base = delays[Math.min(attempt - 1, delays.length - 1)]!;
          const jittered = Math.max(
            1,
            Math.round(base * (0.75 + Math.random() * 0.5)),
          );
          await new Promise((resolveWait) => setTimeout(resolveWait, jittered));
        }
        if (this.#closed || this.#failure !== null) return;
        if (Date.now() >= deadline) break;
        const priorConnectionCount = this.#core.store.state.connectionCount;
        let recoveredHandle: RunnerProcessHandle;
        try {
          const ticket = this.#core.issueBootstrapTicket(RUNNER_BOOTSTRAP_TICKET_TTL_MS);
          await this.#core.flushCheckpoint();
          if (this.#closed || this.#failure !== null) return;
          recoveredHandle = restart(ticket);
        } catch (error) {
          lastDetail = error instanceof Error ? error.message : String(error);
          attempt += 1;
          continue;
        }
        this.#handle = recoveredHandle;
        if (recoveredHandle.restart) restart = recoveredHandle.restart;
        this.#evidence.runnerExited = false;
        this.#evidence.runnerExitCode = null;
        this.#evidence.runnerSignal = null;
        this.#evidence.runnerPid = recoveredHandle.child.pid ?? null;
        this.#evidence.runnerProcessGroupId =
          recoveredHandle.processGroupId ?? null;
        this.#publish();

        let processSettled = false;
        let observationError: unknown;
        let observationDetail = "";
        const completion = recoveredHandle.completion.then(
          (result) => {
            processSettled = true;
            observationDetail = result.stderr.trim() || result.stdout.trim();
            lastDetail = observationDetail;
            return false;
          },
          (error) => {
            processSettled = true;
            observationError = error;
            observationDetail = error instanceof Error ? error.message : String(error);
            lastDetail = observationDetail;
            return false;
          },
        );
        const authenticated = (async () => {
          const authPoll = createPollBackoff({ maxDelayMs: 25 });
          while (
            !processSettled &&
            !this.#closed &&
            this.#failure === null &&
            Date.now() < deadline
          ) {
            if (
              this.#core !== null &&
              this.#core.store.state.connectionCount > priorConnectionCount &&
              this.#core.activeRunnerConnectionCount() === 1
            )
              return true;
            await waitPollDelay(authPoll.nextDelayMs(deadline - Date.now()));
          }
          return false;
        })();
        if (await Promise.race([completion, authenticated])) {
          this.#diagnostic("runner process restored its durable PRP session");
          this.#lastRunnerRestoreAt = Date.now();
          this.#watchRunner(recoveredHandle);
          return;
        }
        if (recoveredHandle.isExitConfirmed?.() === false) {
          this.#failTransport(
            new Error(
              `runner_process_termination_unconfirmed: replacement runner health could not be verified${observationDetail ? `: ${observationDetail.slice(-1_000)}` : ""}`,
              { cause: observationError },
            ),
          );
          return;
        }
        // The launcher already released everything Paperclip holds on that
        // disk. The same launch fails the same way for the rest of the grace.
        if (isSandboxDiskFullFailure(observationError)) {
          this.#failTransport(new Error(observationDetail.slice(0, 1_000), { cause: observationError }));
          return;
        }
        attempt += 1;
      }
      if (!this.#closed) {
        this.#failTransport(
          new Error(
            `transport_reconnect_grace_exceeded: runner process recovery exceeded ${graceMs}ms${lastDetail ? `: ${lastDetail.slice(-1_000)}` : ""}`,
          ),
        );
      }
    } finally {
      this.#runnerRecoveryInProgress = false;
    }
  }

  #failTransport(error: Error): void {
    if (this.#failure !== null || this.#closed) return;
    this.#failure = error;
    this.#rejectFailureSignal(error);
    this.#stopPump();
    this.#notifyStateChangeWaiters();
    try {
      this.#diagnostic(error.message);
    } finally {
      // An observer is not allowed to leave notification consumers waiting
      // after the request path has already received this terminal failure.
      this.#queue.close(error);
    }
  }

  #throwIfFailed(): void {
    if (this.#failure !== null) throw this.#failure;
  }

  async #awaitRegistrationReady(
    ready: (() => Promise<void>) | undefined,
  ): Promise<void> {
    return this.options.measureOperation ? this.options.measureOperation("runner.transport.registration", () => this.#awaitRegistrationReadyWork(ready)) : this.#awaitRegistrationReadyWork(ready);
  }

  async #awaitRegistrationReadyWork(
    ready: (() => Promise<void>) | undefined,
  ): Promise<void> {
    this.#assertStartupOpen();
    if (ready === undefined) {
      this.#throwIfFailed();
      return;
    }
    await Promise.race([
      ready(), this.#failureSignal,
      this.#closedSignal.then(() => { this.#assertStartupOpen(); }),
    ]);
    this.#assertStartupOpen();
    this.#throwIfFailed();

    }

  #diagnostic(message: string): void {
    message = redactObservabilityDiagnostic(message, this.options.environment, this.options.observability?.otelConfig);
    this.#evidence.diagnostics.push(message);
    if (this.#evidence.diagnostics.length > 64)
      this.#evidence.diagnostics.shift();
    this.options.onDiagnostic?.(message);
    this.#publish();
  }

  #publish(): void {
    this.options.onEvidence?.(this.evidence());
  }
}

export function defaultCapabilityRunnerdBinary(platform = process.platform, architecture = process.arch): string {
  // Standalone builds use dist/live; the server vendors that compiled tree
  // directly under vendor/paperclip-runner. Resolve beside our own live module.
  const outputRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
  const staged = resolvePackagedRunnerBinary(outputRoot, platform, architecture)
    ?? resolvePackagedRunnerBinary(resolve(packageRoot, "dist"), platform, architecture);
  return staged ?? unstagedCapabilityRunnerdBinary(platform, architecture);
}

/** `defaultCapabilityRunnerdBinary` without blocking the event loop. */
export async function defaultCapabilityRunnerdBinaryAsync(platform = process.platform, architecture = process.arch): Promise<string> {
  const outputRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
  const staged = await resolvePackagedRunnerBinaryAsync(outputRoot, platform, architecture)
    ?? await resolvePackagedRunnerBinaryAsync(resolve(packageRoot, "dist"), platform, architecture);
  return staged ?? unstagedCapabilityRunnerdBinary(platform, architecture);
}

function unstagedCapabilityRunnerdBinary(platform: string, architecture: string): string {
  if (platform !== process.platform || architecture !== process.arch) {
    throw new Error(`runner_remote_artifact_unavailable: install the Paperclip release containing the ${platform}-${architecture} daemon or configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH`);
  }
  return resolve(
    packageRoot,
    `runner/target/debug/paperclip-runnerd${executableSuffix}`,
  );
}

/** Starts an authenticated durable PRP authority, runnerd, and Codex provider transport. */
export function createCapabilityRunnerdCodexTransport(
  options: CapabilityRunnerdCodexTransportOptions = {},
): CapabilityRunnerdCodexTransport {
  const transport = new DurablePrpCodexTransport(options);
  return {
    transport,
    evidence: () => transport.evidence(),
    detachControllerForRestart: () => transport.detachControllerForRestart(),
    retireProbeResources: timeoutMs => transport.retireProbeResources(timeoutMs),
    runnerEndedEarly: () => transport.runnerEndedEarly(),
  };
}

export const createRunnerdCodexTransport =
  createCapabilityRunnerdCodexTransport;

const retainedNativeProbeCleanups = new Set<{ run: () => Promise<void> }>();

function probeCleanupBudget(timeoutMs = 10_000): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : 10_000;
}
async function awaitProbeCleanup<T>(pending: Promise<T>, deadline: number, detail: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Native probe retirement timed out while ${detail}; recovery state retained.`)), Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timeout); }
}
async function awaitProbeProof(proven: () => boolean, deadline: number, detail: string): Promise<void> {
  const probePoll = createPollBackoff({ maxDelayMs: 100 });
  while (!proven()) {
    if (Date.now() >= deadline) throw new Error(`Native probe retirement remains unconfirmed while ${detail}; recovery state retained.`);
    await waitPollDelay(probePoll.nextDelayMs(deadline - Date.now()));
  }
}

export class NativeEnvironmentProbeCleanupError extends AggregateError {
  readonly code = "NATIVE_ENVIRONMENT_PROBE_CLEANUP_PENDING";
  constructor(
    readonly retired: Promise<void>,
    readonly operationError: unknown,
    readonly cleanupErrors: readonly unknown[],
    readonly retryCleanup?: () => Promise<void>,
  ) {
    const errors = [...(operationError === undefined ? [] : [operationError]), ...cleanupErrors];
    super(errors, errors.map(error => error instanceof Error ? error.message : "Native probe cleanup failed.").join("; "), { cause: operationError ?? cleanupErrors[0] });
    this.name = "NativeEnvironmentProbeCleanupError";
  }
}

/** The test stopped because its Runner process ended, so it says nothing about the account. */
export class NativeEnvironmentProbeInterruptedError extends Error {
  readonly code = "NATIVE_ENVIRONMENT_PROBE_INTERRUPTED";
  constructor(cause: unknown) {
    super("The Runner ended before the native environment probe finished.", { cause });
    this.name = "NativeEnvironmentProbeInterruptedError";
  }
}

function retainNativeProbeCleanup(cleanup: (retry: boolean) => Promise<void>) {
  let operation: Promise<void> | undefined;
  let attempts = 0;
  const owner = { run: (): Promise<void> => {
    if (operation) return operation;
    const retry = attempts++ > 0;
    operation = Promise.resolve().then(() => cleanup(retry)).then(() => {
      retainedNativeProbeCleanups.delete(owner);
    }, error => { operation = undefined; throw error; });
    // The HTTP caller may retain only the error, without awaiting retirement.
    // Keep awaited failures observable while preventing detached rejections.
    void operation.catch(() => undefined);
    return operation;
  } };
  retainedNativeProbeCleanups.add(owner);
  return { retired: owner.run(), retryCleanup: owner.run };
}

export async function probeNativeRunnerEnvironment(options: {
  runtimeDirectory: string;
  provider: "codex" | "opencode" | "acpx";
  model: string | null;
  reasoningEffort?: string;
  /** Verify native session identity/model and cleanup without a billable turn. */
  admissionOnly?: boolean;
  environment: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** A finite cleanup budget, capped at the ordinary ten-second boundary. */
  cleanupTimeoutMs?: number;
  workingDirectory?: string;
  transportOptions?: CapabilityRunnerdCodexTransportOptions;
  onCodexCredentialRefresh?: (filename: string) => Promise<void>;
  onCleanupConfirmed?: () => Promise<void>;
}): Promise<{
  provider: "codex" | "opencode" | "acpx";
  providerDriver: string;
  effectiveModel: string;
  helloProbePassed: boolean;
  admissionOnly?: true;
  sessionAdmissionPassed?: true;
}> {
  const environment = { ...options.environment };
  const remoteFilesystemRoot = options.transportOptions?.runnerFilesystemRoot;
  const ownsPreparation = options.transportOptions?.prepareLaunch !== undefined;
  const preconfiguredHome = options.transportOptions?.homeMode === "preconfigured";
  if (options.workingDirectory !== undefined && !remoteFilesystemRoot && !ownsPreparation) throw new Error("Native setup remote working directory requires a remote runner filesystem.");
  const workingDirectory = options.workingDirectory ?? resolve(options.runtimeDirectory, "workspace");
  if (!remoteFilesystemRoot && !ownsPreparation) mkdirSync(workingDirectory, { mode: 0o700 });
  const controller = new AbortController();
  let registrationTeardownError: unknown;
  let registrationOperation: Promise<unknown> | undefined;
  let registrationReleaseOperation: Promise<void> | undefined;
  let registrationReleaseFailed = false;
  let releaseRegistration: (() => Promise<void>) | undefined;
  let cleanupCallbackOperation: Promise<void> | undefined;
  let cleanupCallbackFailed = false;
  let credentialRefreshOperation: Promise<void> | undefined;
  let credentialRefreshFailed = false;
  const preserveCredentialRefresh = (retry = false) => {
    if (retry && credentialRefreshFailed) { credentialRefreshOperation = undefined; credentialRefreshFailed = false; }
    return credentialRefreshOperation ??= Promise.resolve()
      .then(() => options.onCodexCredentialRefresh?.(resolve(remoteFilesystemRoot ?? options.runtimeDirectory, "codex-home", "auth.json")))
      .catch(error => { credentialRefreshFailed = true; throw error; });
  };
  let registrationCleanupConfirmed = true;
  const cleanupBudget = probeCleanupBudget(options.cleanupTimeoutMs);
  const sourceCodexHome = ownsPreparation || preconfiguredHome ? undefined : options.transportOptions?.sourceCodexHome ?? resolveSourceCodexHome(environment);
  delete environment.PAPERCLIP_RUNNER_EXTERNAL_SANDBOX;
  if (!ownsPreparation && !preconfiguredHome) {
    environment.HOME = resolve(remoteFilesystemRoot ?? options.runtimeDirectory, "probe-home");
    environment.CODEX_HOME = resolve(remoteFilesystemRoot ?? options.runtimeDirectory, "codex-home");
  }
  // A prepared launch reports its own directory; Core does not assign one.
  if (!ownsPreparation) environment.PAPERCLIP_WORKSPACE_CWD = workingDirectory;
  const bundle = createRunnerdCodexTransport({
    ...options.transportOptions,
    ...(options.transportOptions?.controlPlaneRegistration ? { controlPlaneRegistration: (authority, identity) => {
      const operation = (async () => {
        controller.signal.throwIfAborted();
        registrationCleanupConfirmed = false;
        const registration = await options.transportOptions!.controlPlaneRegistration!(authority, identity, controller.signal);
        const release = () => registrationReleaseOperation ??= Promise.resolve()
          .then(() => registration.release())
          .then(() => { registrationCleanupConfirmed = true; }, error => {
            registrationReleaseFailed = true;
            registrationTeardownError = error;
            throw error;
          });
        releaseRegistration = release;
        if (controller.signal.aborted) {
          await release();
          controller.signal.throwIfAborted();
        }
        return { ...registration, release };
      })();
      registrationOperation = operation;
      return operation;
    } } : {}),
    ...(options.transportOptions?.runnerProcessLauncher ? { runnerProcessLauncher: spec => {
      controller.signal.throwIfAborted();
      return options.transportOptions!.runnerProcessLauncher!(spec);
    } } : {}),
    provider: options.provider,
    sourceCodexHome: sourceCodexHome ?? "",
    stateDirectory: options.runtimeDirectory,
    environment,
    externallySandboxed: options.transportOptions?.externallySandboxed === true,
    disableCodexProjectInstructions: true,
    disableCodexWebSearch: options.provider === "codex",
    closeGraceMs: cleanupBudget,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
  });
  const driver = new CodexAppServerDriver({
    taskEnvelope: {
      schema: "paperclip.skillless_task.v1", objective: "Verify the selected native account and model.",
      completionContract: { revision: "environment-probe-v1", criteria: [] },
      constraints: [], expectedResultSchema: "paperclip.run_result.v1",
    },
    ...(options.model ? { model: options.model } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    conversationMode: "direct",
    requestedCollaborationMode: "plan",
    approvalPolicy: "never",
    includeCollaborationModeInstructions: false,
    dynamicTools: [],
    environment,
    transportFactory: () => bundle.transport,
    requireProviderSessionIdentity: true,
    ...(ownsPreparation ? { workingDirectoryAuthority: "runner_prepared_launch" as const }
      : remoteFilesystemRoot ? { workingDirectoryAuthority: "remote_runner" as const } : {}),
  });
  let rejectAborted!: (error: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAborted = reject; });
  const timer = setTimeout(() => {
    const error = new Error("Native provider hello probe timed out.");
    controller.abort(error);
    rejectAborted(error);
  }, Math.max(1, Math.min(options.timeoutMs ?? 45_000, 120_000)));
  let session: HarnessSession | undefined;
  let completed = false;
  // The runtime answered and the test refused the answer. A Runner that ends afterwards does not change that.
  let refused = false;
  const refuse = (message: string): never => { refused = true; throw new Error(message); };
  let effectiveModel: string | undefined;
  let failure: unknown;
  const operation = (async () => {
    session = await driver.openSession({ runId: options.transportOptions?.prpIdentity?.runId ?? "environment-probe", normalizedSessionId: options.transportOptions?.prpIdentity?.normalizedSessionId ?? "environment-probe",
      workingDirectory, signal: controller.signal });
    controller.signal.throwIfAborted();
    const ids = session.ids();
    const expectedDriver = { codex: "codex_app_server", opencode: "opencode_server", acpx: "acpx_runtime" }[options.provider];
    if (!ids.driverSessionId || !ids.providerSessionId || bundle.evidence().providerDriver !== expectedDriver) {
      refuse(`The native environment probe returned no matching provider identity (${bundle.evidence().providerDriver ?? "missing driver"}).`);
    }
    const events = session.events()[Symbol.asyncIterator]();
    const first = await events.next();
    const context = record(first.value?.payload.context);
    if (first.value?.eventType !== "session.started" || !context.model || record(record(context.sandbox).permissionProfile).id !== "paperclip-runner-workspace-read-only") {
      refuse("The native environment probe returned no observed model or read-only runtime identity.");
    }
    {
      effectiveModel = typeof context.model === "string" && context.model.trim() && context.model !== "unknown" ? context.model : undefined;
      if (!effectiveModel || (options.model !== null && effectiveModel !== options.model)) refuse("The selected native runtime returned a missing or mismatched provider model.");
    }
    controller.signal.throwIfAborted();
    if (options.admissionOnly) { completed = true; return; }
    const { turnId } = await session.startTurn({ message: { role: "user", text: "Respond only with hello. Do not use tools or inspect files." } });
    let responseObserved = false;
    while (true) {
      const next = await events.next();
      if (next.done) break;
      const event = next.value;
      if (event.turnId !== turnId) continue;
      if (event.eventType === "item.completed" && event.payload.kind === "agentMessage"
        && typeof event.payload.text === "string" && event.payload.text.trim()) {
        responseObserved = true;
      }
      if (event.eventType === "turn.completed") {
        if (!responseObserved || !effectiveModel) refuse("The native provider hello probe returned no response or observed model.");
        completed = true;
        return;
      }
      if (event.eventType === "turn.failed" || event.eventType === "turn.interrupted" || event.eventType === "turn.cancelled") {
        const detail = record(event.payload.error).message;
        const providerFailure = readProviderFailure(record(event.payload.error).providerFailure)
          ?? readProviderFailure(event.payload.providerFailure);
        throw Object.assign(new Error(typeof detail === "string" ? detail : "The native provider hello probe failed."),
          providerFailure ? { providerFailure } : {});
      }
    }
    throw new Error("The native provider hello probe ended without a successful turn.");
  })();
  try {
    await Promise.race([operation, aborted]);
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timer);
    controller.abort(failure ?? new Error("Native provider hello probe complete."));
    const teardownErrors: unknown[] = [];
    const teardownDeadline = Date.now() + cleanupBudget;
    const awaitTeardown = async (pending: Promise<unknown>, detail: string): Promise<void> => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error(`Native setup probe cleanup timed out while ${detail}; recovery state retained.`)), Math.max(0, teardownDeadline - Date.now()));
          }),
        ]);
      } finally { clearTimeout(timeout); }
    };
    const closingOperation = session ? session.close({ reason: "environment probe complete" }) : bundle.transport.close("environment probe complete");
    try {
      await awaitTeardown(closingOperation, "closing the selected runtime");
      if (bundle.evidence().runnerPid !== null && !bundle.evidence().runnerExited) throw new Error("Native setup probe cleanup is incomplete.");
    } catch (error) { teardownErrors.push(error); }
    try { await awaitTeardown(operation.catch(() => undefined), "draining native setup"); }
    catch (error) { teardownErrors.push(error); }
    if (registrationOperation) {
      try { await awaitTeardown(registrationOperation.catch(() => undefined), "draining authority registration"); }
      catch (error) { teardownErrors.push(error); }
    }
    if (registrationTeardownError !== undefined && !teardownErrors.includes(registrationTeardownError)) teardownErrors.push(registrationTeardownError);
    if (!registrationCleanupConfirmed) teardownErrors.push(new Error("Native setup probe authority release is unconfirmed; recovery state retained."));
    if (bundle.evidence().runnerPid !== null && bundle.evidence().runnerExited && options.provider === "codex" && options.onCodexCredentialRefresh) {
      try {
        await awaitTeardown(preserveCredentialRefresh(), "preserving credential refresh");
      }
      catch (error) { teardownErrors.push(error); }
    }
    const confirmCleanup = (retry = false) => {
      if (retry && cleanupCallbackFailed) { cleanupCallbackOperation = undefined; cleanupCallbackFailed = false; }
      return cleanupCallbackOperation ??= Promise.resolve().then(() => options.onCleanupConfirmed?.())
        .catch(error => { cleanupCallbackFailed = true; throw error; });
    };
    if (!teardownErrors.length && options.onCleanupConfirmed) {
      try { await awaitTeardown(confirmCleanup(), "confirming credential handoff"); }
      catch (error) { teardownErrors.push(error); }
    }
    if (teardownErrors.length) {
      const retained = retainNativeProbeCleanup(async retry => {
        const deadline = Date.now() + cleanupBudget;
        await awaitProbeCleanup(Promise.allSettled([operation, closingOperation, registrationOperation]), deadline, "joining original probe operations");
        if (!bundle.retireProbeResources) throw new Error("Native probe physical retirement proof is unavailable");
        await awaitProbeCleanup(bundle.retireProbeResources(Math.max(1, deadline - Date.now())), deadline, "confirming physical retirement");
        if (retry && registrationReleaseFailed) { registrationReleaseOperation = undefined; registrationReleaseFailed = false; }
        if (!registrationCleanupConfirmed && releaseRegistration) await awaitProbeCleanup(releaseRegistration(), deadline, "releasing original probe authority");
        if (bundle.evidence().runnerPid !== null && options.provider === "codex" && options.onCodexCredentialRefresh) {
          await awaitProbeCleanup(preserveCredentialRefresh(retry), deadline, "preserving credential refresh");
        }
        if (!registrationCleanupConfirmed) throw new Error("Native probe authority release remains unconfirmed");
        await awaitProbeCleanup(confirmCleanup(retry), deadline, "confirming credential handoff");
      });
      // A Runner that ended on its own cannot suspend, so its close always fails.
      // Once cleanup is confirmed, the test's own outcome is the useful answer.
      const confirmed = Date.now() < teardownDeadline
        && await awaitTeardown(retained.retired, "confirming retained cleanup").then(() => true, () => false);
      if (!confirmed) throw new NativeEnvironmentProbeCleanupError(retained.retired, failure, teardownErrors, retained.retryCleanup);
    }
  }
  // The same exit can surface as a rejected request, a failed turn or a timeout. The process state names it.
  if (failure !== undefined) throw !refused && !providerFailureFromError(failure) && bundle.runnerEndedEarly?.() ? new NativeEnvironmentProbeInterruptedError(failure) : failure;
  if (!completed) throw new Error("The native provider hello probe did not complete.");
  return Object.freeze({ provider: options.provider, providerDriver: bundle.evidence().providerDriver!, effectiveModel: effectiveModel!,
    ...(options.admissionOnly ? { helloProbePassed: false, admissionOnly: true as const, sessionAdmissionPassed: true as const } : { helloProbePassed: true }) });
}

/** The transport provider identifies the biller, independently of model family. */
function openedThreadModelProvider(
  provider: CapabilityRunnerdCodexTransportOptions["provider"],
  acpxAgent: QualifiedAcpxAgent,
  model: unknown,
): string {
  if (provider === "opencode" && typeof model === "string") return model.split("/", 1)[0]!;
  if (provider === "cursor_cloud") return "cursor";
  if (provider === "claude_managed") return "anthropic";
  if (provider === "aws_agentcore") return "aws";
  if (provider === "azure_foundry") return "microsoft_foundry";
  if (provider === "acpx") {
    if (acpxAgent === "pi") return "openrouter";
    if (acpxAgent === "grok") return "xai";
    if (acpxAgent === "claude") return "anthropic";
    if (acpxAgent === "cursor") return "cursor";
    if (acpxAgent === "copilot") return "github";
    if (acpxAgent === "antigravity") return "google";
  }
  return "openai";
}

export const runnerdLaunchProfileInternals = Object.freeze({
  openedThreadModelProvider,
  acpxProviderPackageAuthority,
  acpxRunnerLaunchProfile,
  assertRemoteProviderPathsNotControllerHost,
  resolveBuildOwnedCliArtifact,
  resolveRunnerOpenCodeExecutable,
  maxOutboxBytes: RUNNERD_MAX_OUTBOX_BYTES,
  p0ReserveBytes: RUNNERD_P0_RESERVE_BYTES,
});

function unstableRunnerRestoreCount(previous: number, restoredAt: number | null, now: number): number {
  return restoredAt !== null && now - restoredAt < RUNNER_RESTORE_STABLE_MS ? previous + 1 : 0;
}

/** The durable proof that a runner's clean exit only settled a suspend that an
 * earlier attempt journaled: its last command is exactly that suspend, which
 * the controller has settled; it rests suspended with no fence; and nothing
 * this attempt queued has a result, so no turn or provider work ran. */
function carriedSuspendSettlementProven(input: {
  runnerState: Record<string, unknown>;
  identity: DurableRecoveryIdentity;
  commands: readonly { commandId: string; controllerSeq: number; type: string; status: string }[];
  carriedCommandCount: number;
}): boolean {
  const { runnerState: state, commands, carriedCommandCount: carried } = input;
  const seq = state.lastControllerCommandSeq;
  if (state.schema !== "paperclip.runner.durable.state.v1"
    || !recoveryIdentityMatches(state, input.identity)
    || state.lifecycle !== "suspended" || state.pendingTerminalDelivery != null
    || state.pendingProviderCleanup != null || state.warmTransition != null
    || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > carried) return false;
  const suspend = commands.find((command) => command.controllerSeq === seq);
  if (suspend?.type !== "runner.suspend" || suspend.status === "pending") return false;
  if (commands.some((command) => command.controllerSeq > carried && command.status !== "pending")) return false;
  const processed = record(record(state.processedCommands)[suspend.commandId]);
  return processed.commandId === suspend.commandId && processed.commandType === "runner.suspend"
    && processed.controllerSeq === seq && processed.status !== "pending";
}

export const runnerdRecoveryInternals = Object.freeze({
  carriedSuspendSettlementProven,
  unstableRunnerRestoreCount,
  projectCopilotRunGrant,
  completedMaintenanceTerminalReceipt,
  completedMaintenanceTerminalReplayMatches,
  readControlPlaneState,
  awaitProviderDrainBarrier,
  closeDrainCompletedBeforeSuspend,
  awaitAdoptedRunnerAuthentication,
  awaitRunnerSuspensionBarrier,
  RunnerSuspensionProofRefutedError,
  providerDrainStateFromSnapshot,
  providerTurnIsActiveFromCommittedEvents,
  runnerHoldsRunTerminal,
  recoveredRunAttachment,
  cutOffRunAttachmentPayload,
  releaseRunnerProcessOwnership,
  runnerCloseDeadlines,
  runnerCloseGraceMs,
  rotatedRunAttachPayload,
  localRunnerStateArchive,
  rotateAuthorityEpoch,
  runnerdPriorTurnTerminals,
  runnerdRecoveredTurnTerminal,
  runnerdStoppedTurnTerminal,
  runnerdTerminalProviderTurnId,
  terminalMayBelongToPendingTurnStart,
  turnStartCommandResultValid,
  turnStartNotificationDisposition,
  turnStartResponseReady,
});


/** Map controller asset paths to the assigned copy on the provider filesystem. */
export function resolveRunnerdCodexSkillInputs(
  inputs: Record<string, unknown>[],
  context: NativeRuntimeContextSnapshot | null,
  codexHome: string,
  preparedContext?: NativeRuntimeContextSnapshot,
): Array<{ type: "skill"; name: string; path: string }> {
  if (inputs.length > 64) throw new Error("Too many explicit skill inputs");
  const seen = new Set<string>();
  return inputs.map((input) => {
    const assigned = context?.skills.find((skill) => skill.runtimeName === input.name);
    if (
      !assigned || !/^[a-zA-Z0-9_-]+$/.test(assigned.runtimeName)
      || input.path !== resolve(assigned.bundle.rootPath, "SKILL.md")
      || seen.has(assigned.runtimeName)
    ) {
      throw new Error("Explicit skill input must reference a unique assigned runtime skill");
    }
    seen.add(assigned.runtimeName);
    const preparedSkill = preparedContext?.skills.find(skill => skill.key === assigned.key && skill.runtimeName === assigned.runtimeName);
    if (preparedContext && !preparedSkill) throw new Error("Prepared launch omitted an assigned explicit skill");
    return {
      type: "skill",
      name: assigned.runtimeName,
      path: preparedSkill ? resolve(preparedSkill.bundle.rootPath, "SKILL.md")
        : resolve(codexHome, "skills", assigned.runtimeName, "SKILL.md"),
    };
  });
}

/**
 * Controller admission budget; ordinary command and turn deadlines are independent.
 * Cold ACPX Claude and Antigravity session.open handshakes exceeded the old 30 s
 * bound on loaded hosts, so they share Pi's, OpenCode's, and Codex's 60 s budget
 * (matching Codex's separate 30 s initialize and 30 s thread/start or thread/resume
 * bounds in runnerd).
 * The runner's sidecar session.open bound matches.
 */
export function coldAdmissionTimeoutMs(provider: string | undefined, agent: string | undefined, _coldProcess: boolean): number {
  return (provider === "acpx" && (agent === "pi" || agent === "claude" || agent === "antigravity")) || provider === "opencode" || provider === "codex" ? 60_000 : 30_000;
}

/**
 * Total startup admission window when resuming a released warm sandbox Runner
 * across remote registration (`RUNNER_BOOTSTRAP_TICKET_TTL_MS`) and post-registration
 * provider recovery (`coldAdmissionTimeoutMs`).
 */
export function releasedResumeAdmissionTimeoutMs(
  provider: string | undefined,
  agent: string | undefined,
): number {
  return RUNNER_BOOTSTRAP_TICKET_TTL_MS + coldAdmissionTimeoutMs(provider, agent, true);
}

export interface RunnerCommandFailure extends Error {
  /** Private diagnostic value copied from the authenticated command result. */
  readonly runnerCommandResult: unknown;
}

// Runner composes this whole ACPX rejection from closed codes; provider text
// travels only in providerFailure. Keep its classification in the reported error.
function closedAcpxRejection(message: unknown): string | null {
  return typeof message === "string"
    && /^failed to start ACPX provider: ACPX sidecar command [a-z.]+ was rejected \(retryable=(?:true|false), classification=[a-z0-9_]+\)$/.test(message)
    ? message : null;
}

/**
 * A gap this long between two observations by a running process (its poll
 * loops sleep 10 ms, its ticker 1 s) means the process was not running:
 * SIGSTOP, host sleep, or a whole-process stall.
 */
export const RUNNER_STALL_THRESHOLD_MS = 5_000;
const RUNNER_STALL_TICK_MS = 1_000;
/** After a stop, the thawed Runner keeps at least this long to answer. */
export const RUNNER_POST_STOP_GRACE_MS = 5_000;
/** One admission never credits more stopped time than this in total. */
export const RUNNER_MAX_STOPPED_CREDIT_MS = 15 * 60_000;

/**
 * The clock for one startup or recovery admission. Time this process spends
 * stopped is not waiting time: the Runner it waits on is usually stopped with
 * it (same host sleep or process tree), and could not answer. The wall clock
 * still passes the deadline, so a thaw used to report a timeout before either
 * process ran (chaos t01: "runner.drain timed out" 45 s into a 30 s wait that
 * held a 44 s freeze).
 *
 * `now()` is wall time minus the stopped time observed since the ledger
 * started. Poll loops and a 1 s ticker share one last-observation time, so a
 * stop is credited once, wherever the process was when it stopped (a poll
 * loop, a checkpoint flush, a spawn). A stop is credited in full plus a
 * grace, so a stop near a deadline still leaves the Runner time to answer
 * after the thaw. Gaps below the threshold are running time, and total credit
 * is capped, so a slow process still reaches its deadlines. Deadlines
 * compared with `now()` must be taken from `now()`.
 */
export class RunnerStallLedger {
  #creditedMs = 0;
  #last: number;
  constructor(private readonly wallNow: () => number = Date.now) {
    this.#last = wallNow();
  }

  get creditedMs(): number {
    return this.#creditedMs;
  }

  credit(ms: number): void {
    this.now();
    this.#creditedMs += Math.max(0, ms);
  }

  now(): number {
    const at = this.wallNow();
    if (at - this.#last > RUNNER_STALL_THRESHOLD_MS) {
      this.#creditedMs = Math.min(RUNNER_MAX_STOPPED_CREDIT_MS,
        this.#creditedMs + at - this.#last + RUNNER_POST_STOP_GRACE_MS);
    }
    this.#last = Math.max(this.#last, at);
    return at - this.#creditedMs;
  }

  /** Observes stops between poll loops; runs only while its admission runs. */
  watch(): () => void {
    const ticker = setInterval(() => this.now(), RUNNER_STALL_TICK_MS);
    ticker.unref?.();
    return () => clearInterval(ticker);
  }
}

/** Shared polling path keeps startup cancellation separate from owned cleanup commands. */
const RUNNER_ANSWERED_RESULT_STALL_MS = 30_000;
export const RUNNER_REPLAY_PROGRESS_MAX_EXTENSION_MS = 300_000;

export function createStateChangeWaiterSet() {
  const waiters = new Set<() => void>();
  return {
    get size() { return waiters.size; },
    notify(): void {
      if (waiters.size === 0) return;
      for (const wake of [...waiters]) wake();
    },
    wait(maxDelayMs: number): Promise<void> {
      const delay = Math.max(0, maxDelayMs);
      if (delay === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        waiters.add(done);
      });
    },
  };
}

export function rejectedInitialCatalogCommand(error: unknown, identity: InitialCatalogIdentity, input: {
  reserved: readonly Readonly<Record<string, unknown>>[];
  direct: readonly Readonly<Record<string, unknown>>[];
}): string | null {
  if (!(error instanceof Error) || input.direct.length === 0) return null;
  const receipt = initialCatalogRejections.get(error);
  if (!receipt || receipt.runId !== identity.runId || receipt.runnerInstanceId !== identity.runnerInstanceId
      || receipt.normalizedSessionId !== identity.normalizedSessionId) return null;
  const required = [...input.reserved, ...codexSemanticToolSpecs()];
  const initial = authorizedToolSet([...required, ...input.direct]);
  if (initial.catalogDigest !== receipt.catalogDigest
      || runAttachToolCatalogBytes(initial) - runAttachToolCatalogBytes(authorizedToolSet(required)) < receipt.requiredReduction) return null;
  return receipt.commandId;
}

export async function waitForRunnerCommand(input: {
  type: string;
  deadline: number;
  /** Startup or recovery admission clock; `deadline` was taken from it. */
  clock?: RunnerStallLedger | null;
  abortOnClose: boolean;
  isClosed: () => boolean;
  throwIfFailed: () => void;
  identity?: DurableRecoveryIdentity;
  command: () => { status: string; result?: unknown; commandId?: string; controllerSeq?: number; payload?: unknown } | undefined;
  runnerHasExited: () => Promise<boolean>;
  failureCode: () => string;
  /** Bounded, content-free evidence of what the command waited behind. */
  describeStall?: () => string | null;
  answeredProgressAt?: () => number | null;
  replayProgressAt?: () => number | null;
  waitStep?: (maxDelayMs: number) => Promise<void>;
}): Promise<void> {
  const now = () => input.clock ? input.clock.now() : Date.now();
  const answeredAndAdvancing = () => {
    const progressAt = input.answeredProgressAt?.() ?? null;
    return progressAt !== null && Date.now() - progressAt < RUNNER_ANSWERED_RESULT_STALL_MS;
  };
  const replayExtensionEndsAt = Date.now() + Math.max(0, input.deadline - now()) + RUNNER_REPLAY_PROGRESS_MAX_EXTENSION_MS;
  const replayAdvancing = () => {
    const progressAt = input.replayProgressAt?.() ?? null;
    return progressAt !== null && Date.now() < replayExtensionEndsAt
      && Date.now() - progressAt < RUNNER_ANSWERED_RESULT_STALL_MS;
  };
  let extended = false;
  const settled = () => {
    const command = input.command();
    if (command?.status === "completed") return true;
    if (command !== undefined && command.status !== "pending") {
      const detail = record(record(command.result).result);
      const reportedResult = readProviderFailure(detail.providerFailure)
        ? { ...record(command.result), result: { code: detail.code,
          classification: input.type === "run.attach" ? runAttachRecoveryClass(detail) : undefined,
          message: closedAcpxRejection(detail.message) ?? "Provider request failed" } } : command.result;
      const error = new Error(`PRP command ${input.type} ${command.status}: ${JSON.stringify(reportedResult,
        (key, value) => key === "providerFailure" ? undefined : value)}`) as RunnerCommandFailure;
      Object.defineProperty(error, "runnerCommandResult", { value: structuredClone(command.result), enumerable: false });
      if (input.identity && input.type === "run.prepare" && command.controllerSeq === 1 && command.status === "failed"
          && detail.code === "command_execution_failed" && detail.classification === "initial_tool_catalog_capacity"
          && detail.providerFailure === undefined && detail.sidecarRejection === undefined) {
        const result = record(command.result);
        const catalogDigest = record(record(command.payload).authorizedTools).catalogDigest;
        if (command.commandId && result.commandId === command.commandId && result.commandType === input.type
            && result.controllerSeq === command.controllerSeq && result.status === command.status && typeof catalogDigest === "string") {
          const { runId, runnerInstanceId, normalizedSessionId } = input.identity;
          initialCatalogRejections.set(error, { runId, runnerInstanceId, normalizedSessionId, catalogDigest, commandId: command.commandId, requiredReduction: 1 });
        }
      }
      throw error;
    }
    return false;
  };
  const completeExtended = () => {
    input.clock?.credit(Math.max(0, now() - input.deadline) + RUNNER_POST_STOP_GRACE_MS);
  };
  let observed = false;
  while (now() < input.deadline || answeredAndAdvancing() || replayAdvancing()) {
    observed = true;
    if (now() >= input.deadline) extended = true;
    input.throwIfFailed();
    if (input.abortOnClose && input.isClosed()) {
      throw new Error(`runnerd transport closed while waiting for ${input.type}`);
    }
    if (settled()) {
      if (extended) completeExtended();
      return;
    }
    if (await input.runnerHasExited()) {
      throw new Error(`runnerd exited while waiting for ${input.type}`);
    }
    if (input.waitStep) await input.waitStep(10);
    else await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  if (observed && settled()) {
    if (extended) completeExtended();
    return;
  }
  let stall: string | null = null;
  try { stall = input.describeStall?.() ?? null; } catch { stall = null; }
  throw new Error(`${input.failureCode()}: PRP command ${input.type} timed out${stall ? ` (${stall})` : ""}`);
}

/**
 * What a command that got no answer was waiting behind: whether a Runner was
 * connected, the older commands still pending ahead of it (types only), and
 * how long ago the last Runner event arrived. Types, counts and durations
 * only, never payloads, so it is safe in run logs.
 */
export function describeRunnerCommandStall(input: {
  commands: ReadonlyArray<{ commandId: string; controllerSeq: number; type: string; status: string; issuedAt: string }>;
  commandId: string | undefined;
  connectedRunners: number;
  disconnectedForMs: number | null;
  committedEvents: ReadonlyArray<{ sourceSeq: number; envelope?: Record<string, unknown> }>;
  now: number;
}): string {
  const target = input.commands.find(command => command.commandId === input.commandId);
  const ahead = target === undefined ? [] : input.commands.filter(command =>
    command.status === "pending" && command.controllerSeq < target.controllerSeq);
  const types = [...new Set(ahead.map(command => command.type))].slice(0, 6);
  const oldestAhead = ahead.reduce<number | null>((oldest, command) => {
    const issued = Date.parse(command.issuedAt);
    return Number.isFinite(issued) && (oldest === null || issued < oldest) ? issued : oldest;
  }, null);
  const last = input.committedEvents.at(-1);
  // A committed event keeps the Runner's emission time inside its PRP payload.
  const emittedAt = (last?.envelope?.payload as Record<string, unknown> | undefined)?.emittedAt
    ?? last?.envelope?.emittedAt;
  const lastEmitted = typeof emittedAt === "string" ? Date.parse(emittedAt) : NaN;
  const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;
  return [
    `runner ${input.connectedRunners > 0 ? "connected" : input.disconnectedForMs === null ? "never connected" : `disconnected ${seconds(input.disconnectedForMs)}`}`,
    `pending ahead ${ahead.length}${types.length ? ` [${types.join(",")}]` : ""}${oldestAhead === null ? "" : ` oldest ${seconds(input.now - oldestAhead)}`}`,
    `last runner event ${last === undefined ? "none" : `seq ${last.sourceSeq}${Number.isFinite(lastEmitted) ? ` ${seconds(input.now - lastEmitted)} ago` : ""}`}`,
  ].join("; ");
}
