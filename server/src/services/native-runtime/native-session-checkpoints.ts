import { logger } from "../../middleware/logger.js";
import { durableNativeHarnessStorage, NATIVE_HARNESS_DOWNLOAD_IDLE_TIMEOUT_MS, restoreDurableNativeHarnessBackup } from "./native-harness-backup-storage.js";
import { type NativeProviderArtifactReceipt } from "./native-provider-artifacts.js";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { AgentDirectoryOperationBusyError } from "../agent-directory-working-copies.js";
import { agentDirectoryBusyRetryDelayMs } from "../heartbeat/agent-directory-busy.js";
import { NATIVE_CONTINUITY_ARCHIVE_ENTRY, NATIVE_CONTINUITY_STATE_ENTRIES, NATIVE_SESSION_ROOT_RETIRED_ENTRIES } from "./native-session-root-entries.js";
import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironment, PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS } from "../../vendor/paperclip-runner/index.js";
import { isProviderMode } from "../../vendor/paperclip-runner/index.js";
import { codexUsageBaselineForNextRun } from "../../vendor/paperclip-runner/index.js";
import { antigravityForcesSameSessionRecovery } from "./antigravity-release.js";
import { RUNNERD_CONTROL_PLANE_STATE_SCHEMAS, runnerdStateIsUnconnectedAuthority, type UnconnectedAuthorityIdentity } from "./native-bootstrap-proof.js";
import { reconcileControllerJournalWithRunner } from "./warm-controller-journal.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { loadNativeRunnerCheckpoint, nativeRunnerCheckpointError, restoreNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";
import { basename, dirname, join, posix, resolve } from "node:path";
import type { DurableRecoveryIdentity, NativeExecutionInput, PersistedNativeSession } from "../../vendor/paperclip-runner/index.js";
import { acpxRuntimeSessionDirectoryName, opencodeRuntimeSessionDirectoryName, inspectReconcilableSuspendReceiptState, parseNativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations } from "@paperclipai/db";
import { assertNativeRetainedSandboxBinding, NativeControllerRecoveryWaitingError, resolveNativeControllerRecovery } from "./native-controller-recovery.js";
import { canonicalNativeJson, nativeSha256 } from "./canonical.js";
import { lockSourceRecoveryCoordinators } from "./native-source-recovery-ownership.js";
import { nativeRunNeverOpened, nativeRunStartNeverReachedRunner, priorRemoteSandboxLeasesExcludeCurrent } from "./native-never-opened-run.js";
import { nativeRuntimeContextsMatch, type NativeToolExecutionTargetKind } from "./native-session-resume.js";
import { isSettledRemoteWarmControlState } from "./remote-warm-session-recovery.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { noteNativeRunnerEvidence } from "./native-runner-evidence-signal.js";
import { type NativeRestartRecoveryClaim } from "./native-restart-recovery.js";
import { activeNativeSessions, nativeSessionStartups } from "./native-session-registry.js";
import { record } from "./native-session-failure-steering.js";
import { executingRunnerdSessionScopes, legacyCompanyNativeSessionScopeKey, nativeSessionKey, nativeSessionScopeKey, pluginRunnerdAuthorityLifecycle, readBoundedNativeFile, readPluginRunnerReceiptRunId, releaseIdleSessionToolAuthority, runnerdAuthorityLifecycle, savePluginRunnerCheckpoint, scopedRunnerdStateRoot } from "./native-session-authority-plan.js";
import { ACPX_PROVIDER_STATE_SCHEMA, ACPX_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES, CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES, CODEX_HOME_REMOTE_BACKUP_EXCLUDED_ENTRIES, CODEX_PROVIDER_STATE_SCHEMA, MANAGED_PROVIDER_STATE_SCHEMA, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, NATIVE_RUNNER_STATE_MAX_BYTES, NATIVE_WARM_CHECKPOINT_MAX_BYTES, OPENCODE_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES, RUNNERD_BINARY_CONTRACT_VERSION, armWarmIdleCloseRetry, closeWarmNativeSession, closingWarmNativeSessions, describeWarmCloseFailure, detachReleasedWarmNativeSession, durableIdentityMatchesExecution, durableIdentityMatchesSession, executePaperclipNativeSession, forgetWarmNativeSession, inspectFinishedPerTurnRunnerdOwner, isSafeNativeStateDirectory, moveNativeContinuityState, nativeSessionConfigDigest, readRemoteRunnerState, readRunnerdControlPlaneState, readRunnerdDurableIdentity, readSafeRunnerdControlPlaneState, readUnconnectedSameRunContinuationControl, recordedToolContractFingerprintFromProfile, remoteRunnerStateDirectory, waitForPriorRemoteSandboxLeasesToEnd, warmCloseFailureProvesOwnerGone, warmIdleCloseDelay, warmNativeSessions } from "./native-session-executor.js";
import type { NativeSessionConfigDigestOptions, RemoteWarmExecutionMatchOptions, RunnerdDurableIdentity, WarmNativeSession } from "./native-session-executor.js";

export function matchesRemoteWarmExecution(
  previous: NativeExecutionInput,
  current: NativeExecutionInput,
  options: RemoteWarmExecutionMatchOptions,
): boolean {
  if (nativeSessionScopeKey(previous) !== nativeSessionScopeKey(current)) return false;
  const currentDigest = nativeSessionConfigDigest(current, {
    executionTargetKind: "remote",
    installableRoutinesEnabled: options.installableRoutinesEnabled,
    codeModeEnabled: options.codeModeEnabled,
    interactiveDecisionViewsEnabled: options.interactiveDecisionViewsEnabled,
    recordedToolContractFingerprint: options.recordedCurrentToolContractFingerprint,
  });
  const previousOptions: NativeSessionConfigDigestOptions = {
    executionTargetKind: "remote",
    installableRoutinesEnabled: options.previousInstallableRoutinesEnabled ?? options.installableRoutinesEnabled,
    codeModeEnabled: options.codeModeEnabled,
    interactiveDecisionViewsEnabled: options.interactiveDecisionViewsEnabled,
    recordedToolContractFingerprint: options.recordedPreviousToolContractFingerprint,
  };
  if (nativeSessionConfigDigest(previous, previousOptions) === currentDigest) return true;
  return options.toolRefreshOnResume === true && "runtimeContext" in previous && "runtimeContext" in current &&
    nativeRuntimeContextsMatch(previous.runtimeContext, current.runtimeContext, options.toolRefreshOnResume) &&
    nativeSessionConfigDigest({ ...previous, runtimeContext: current.runtimeContext }, previousOptions) === currentDigest;
}

export function matchesStagedAttachmentExecution(
  previous: NativeExecutionInput,
  current: NativeExecutionInput,
  options: RemoteWarmExecutionMatchOptions,
): boolean {
  if (matchesRemoteWarmExecution(previous, current, options)) return true;
  // Managed remote workspaces (executionWorkspaceId !== runId) get a new
  // per-sandbox remoteCwd when a follow-up resumes on a newly created sandbox.
  // Continuity is already scoped to executionWorkspaceId by nativeSessionScopeKey
  // and rebindNativeSessionCheckpoint, and target.remoteCwd is bound separately
  // to the claimed sandbox lease.
  const managedSameWorkspace =
    previous.binding.executionWorkspaceId !== previous.binding.runId &&
    current.binding.executionWorkspaceId !== current.binding.runId &&
    previous.binding.executionWorkspaceId === current.binding.executionWorkspaceId &&
    typeof previous.workspace.cwd === "string" &&
    typeof current.workspace.cwd === "string" &&
    previous.workspace.cwd !== current.workspace.cwd;
  if (!managedSameWorkspace) return false;
  return matchesRemoteWarmExecution(
    { ...previous, workspace: { ...previous.workspace, cwd: current.workspace.cwd } } as NativeExecutionInput,
    current,
    options,
  );
}

export function nativeControllerMigrationDescriptor(execution: NativeExecutionInput, recordedToolContractFingerprint: unknown) {
  if (typeof recordedToolContractFingerprint !== "string" || !/^sha256:[a-f0-9]{64}$/.test(recordedToolContractFingerprint)) {
    throw new Error("native_controller_migration_tool_contract_missing");
  }
  return {
    root: scopedRunnerdStateRoot(execution),
    supervisorPath: resolve(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", "sessions",
      `${createHash("sha256").update(nativeSessionScopeKey(execution)).digest("hex")}.json`),
    configDigest: nativeSessionConfigDigest(execution, {
      executionTargetKind: "remote",
      recordedToolContractFingerprint,
    }),
  };
}

export function idleWarmNativeSessionOwnerRunId(input: {
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  ignoreWarmOwner?: boolean;
}): string | undefined {
  if (input.ignoreWarmOwner || input.execution.session.lifecyclePolicy.mode !== "warm") return undefined;
  const entry = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
  if (!entry || (entry.busy && entry.instructionPreparationRunId !== input.execution.binding.runId)) return undefined;
  const environmentId = input.runnerExecutionTarget?.environmentId ?? null;
  return entry.companyId === input.execution.binding.companyId && entry.environmentId === environmentId
    ? entry.runId
    : undefined;
}

export function neverOpenedRunnerdOwner(root: string, execution: NativeExecutionInput): UnconnectedAuthorityIdentity | null {
  if (!isSafeNativeStateDirectory(root)) return null;
  const journaled = readRunnerdDurableIdentity(root);
  const identity = journaled ?? readRunnerdDurableIdentity(root, true);
  if (!durableIdentityMatchesSession(identity, execution) || identity.runId === execution.binding.runId
    || runnerdAuthorityLifecycle(root, identity) !== "absent") return null;
  const { runId, normalizedSessionId, runnerInstanceId, environmentLeaseId, turnId, itemId } = identity;
  if (![runId, normalizedSessionId, runnerInstanceId, environmentLeaseId, turnId, itemId].every(value => typeof value === "string" && value)) return null;
  const owner = { runId, normalizedSessionId, runnerInstanceId, environmentLeaseId, turnId, itemId } as UnconnectedAuthorityIdentity;
  if (!journaled) return owner;
  const state = readRunnerdControlPlaneState(root), deliveries = state.commandDeliveryCounts;
  return runnerdStateIsUnconnectedAuthority(state, owner) && state.replayDeliveries === 0
    && typeof deliveries === "object" && deliveries !== null && Object.keys(deliveries).length === 0
    && (state.commands as unknown[]).map(record).every(command => command.status === "pending" && command.result == null) ? owner : null;
}

export function archiveRunnerdStateKeepingBackup(root: string, extraEntries: readonly string[] = []): void {
  const archivedAt = Date.now();
  const archiveRoot = resolve(root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
  mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
  if (!isSafeNativeStateDirectory(archiveRoot)) throw new Error("runner_state_directory_unsafe");
  noteNativeRunnerEvidence(archivedAt);
  const entries = [
    ...NATIVE_CONTINUITY_STATE_ENTRIES.filter(name => name !== basename(harnessBackupRoot(root))),
    ...extraEntries,
  ];
  for (const name of [...entries.filter(name => name !== "control-plane"), "control-plane"]) {
    const source = resolve(root, name);
    if (existsSync(source)) renameSync(source, resolve(archiveRoot, name));
  }
}

export async function archiveNeverOpenedRunnerdOwner(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  restartRecovery?: NativeRestartRecoveryClaim;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}, root: string): Promise<void> {
  const target = input.runnerExecutionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || target.runnerTask || !target.runner
    || input.execution.session.lifecyclePolicy.mode !== "per_turn"
    || (input.restartRecovery && input.restartRecovery.kind !== "bootstrap_incomplete")) return;
  const currentProviderLeaseId = target.sandboxLeaseAcquisition?.providerLeaseId;
  const owner = neverOpenedRunnerdOwner(root, input.execution);
  if (!owner || !currentProviderLeaseId) return;
  const { companyId, agentId, issueId, runId: currentRunId } = input.execution.binding;
  const prior = { companyId, agentId, issueId, runId: owner.runId, normalizedSessionId: owner.normalizedSessionId, currentProviderLeaseId };
  if (!await waitForPriorRemoteSandboxLeasesToEnd(input.db, prior)) return;
  const archived = await input.db.transaction(async tx => {
    await lockSourceRecoveryCoordinators(tx, companyId, [owner.runId, currentRunId]);
    if (activeNativeSessions.has(owner.runId) || nativeSessionStartups.has(owner.runId)
      || !await nativeRunNeverOpened(tx, prior)
      || neverOpenedRunnerdOwner(root, input.execution)?.runId !== owner.runId) return false;
    archiveRunnerdStateKeepingBackup(root);
    return true;
  });
  if (archived) await input.onLog?.("stdout",
    "[paperclip-runner] The previous run never started its runner; continuing from the session saved before it.\n");
}

export function startsInOwnSandbox(target: AdapterExecutionTarget | null | undefined): boolean {
  return target?.kind === "remote" && target.transport === "sandbox" && !target.runnerTask && target.reusableLeaseConfigured === false;
}

export async function ownStartNeverReachedRunner(input: {
  db: Db; execution: NativeExecutionInput; runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<boolean> {
  return startsInOwnSandbox(input.runnerExecutionTarget)
    && await nativeRunStartNeverReachedRunner(input.db, input.execution.binding, nativeSessionKey(input.execution));
}

export async function restorePerTurnRunnerdController(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  restartRecovery?: NativeRestartRecoveryClaim;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<void> {
  if ((input.restartRecovery && input.restartRecovery.kind !== "bootstrap_incomplete") ||
      input.runnerExecutionTarget?.kind !== "remote" ||
      input.execution.session.lifecyclePolicy.mode !== "per_turn") return;
  const root = scopedRunnerdStateRoot(input.execution);
  if (input.restartRecovery) {
    const prior = readRunnerdDurableIdentity(root) ?? readRunnerdDurableIdentity(root, true);
    if (prior ? prior.runId === input.execution.binding.runId : !await ownStartNeverReachedRunner(input)) return;
  }
  const interruptedStart = input.restartRecovery !== undefined && startsInOwnSandbox(input.runnerExecutionTarget);
  const restoreHarness = () => interruptedStart
    ? restoreInterruptedStartHarness(input, root) : restoreDurableHarnessForExecution(input.db, input.execution, root);
  const retiredContinuityBreak = hasRetiredSessionContinuityBreak(root, input.execution);
  const identity = readRunnerdDurableIdentity(root);
  const reference = identity ?? readRunnerdDurableIdentity(root, true);
  if (!reference) {
    if (existsSync(resolve(root, "control-plane", "control-plane-state.json"))) return;
    if (!await restoreNativeControllerProjections(input.db, input.execution, root, {
      allowLocalUnsupportedFallback: retiredContinuityBreak, interruptedStart,
    })) return;
    await restoreHarness();
  } else {
    if (!durableIdentityMatchesSession(reference, input.execution)) return;
    if (identity?.runId === input.execution.binding.runId) return;
    if (!retiredContinuityBreak) {
      await restoreHarness();
    }
    const referenceBytes = readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
    if (reference.runId === input.execution.binding.runId) {
      const checkpoint = await loadNativeRunnerCheckpoint(input.db, input.execution.binding);
      if (!checkpoint) throw new Error("native_runner_checkpoint_missing");
      const scratch = mkdtempSync(join(tmpdir(), "paperclip-current-controller-"));
      try {
        checkpoint.restoreSessionDirectory(scratch);
        const saved = readRunnerdDurableIdentity(scratch);
        if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
          .some(key => saved?.[key] !== reference[key])) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
        if (readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
          throw new Error("native_runner_checkpoint_projection_held:journal_changed");
        }
        checkpoint.restoreSessionDirectory(root);
      } finally { rmSync(scratch, { recursive: true, force: true }); }
      return;
    }
    const recovered = await resolveNativeControllerRecovery(input.db, {
      ...input.execution.binding, currentRunId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
    });
    if (recovered.kind === "recoverable") {
      await refreshFinishedPerTurnRunnerdProjection(input, root, reference, recovered.checkpoint.runId, !identity, referenceBytes);
    } else {
      if (recovered.kind === "waiting_for_owner") throw new NativeControllerRecoveryWaitingError(recovered.deadline);
      if (recovered.kind !== "unsupported" && recovered.kind !== "no_prior_execution") {
        throw new Error(`native_controller_recovery_${recovered.kind}:${"reason" in recovered ? recovered.reason : "prior_reference"}`);
      }
      const restored = await restoreNativeRunnerCheckpoint(input.db,
        { companyId: input.execution.binding.companyId, issueId: input.execution.binding.issueId, runId: reference.runId },
        root, nativeSessionKey(input.execution));
      if (!restored && !identity) throw new Error("native_runner_checkpoint_missing");
    }
  }
  await restoreRemoteSuspendedRunnerCheckpoint(input, root);
}

export async function refreshFinishedPerTurnRunnerdProjection(
  input: Parameters<typeof restorePerTurnRunnerdController>[0], root: string, reference: RunnerdDurableIdentity, sourceRunId: string, external: boolean, referenceBytes: string,
): Promise<void> {
  const refuse = (reason: string): never => { throw new Error(`native_runner_checkpoint_projection_held:${reason}`); };
  await input.db.transaction(async tx => {
    await lockSourceRecoveryCoordinators(tx, input.execution.binding.companyId,
      [reference.runId, sourceRunId, input.execution.binding.runId]);
    const recovered = await resolveNativeControllerRecovery(tx as unknown as Db, {
      ...input.execution.binding, currentRunId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
    });
    if (recovered.kind !== "recoverable" || recovered.checkpoint.runId !== sourceRunId) return refuse("source_changed");
    const scratch = mkdtempSync(join(tmpdir(), "paperclip-controller-projection-"));
    const sourceRoot = resolve(scratch, "source"), oldRoot = resolve(scratch, "prior");
    try {
      recovered.checkpoint.restoreSessionDirectory(sourceRoot);
      const sourceIdentity = readRunnerdDurableIdentity(sourceRoot);
      if (!durableIdentityMatchesSession(sourceIdentity, input.execution) || sourceIdentity.runId !== sourceRunId) return refuse("source_identity");
      const statePath = resolve(root, "control-plane", "control-plane-state.json");
      const sourceBytes = readBoundedNativeFile(resolve(sourceRoot, "control-plane", "control-plane-state.json"),
        NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      const originalBytes = readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      if (originalBytes !== referenceBytes) return refuse("journal_changed");
      if (!external && sourceRunId === reference.runId && originalBytes === sourceBytes) return;
      let projectedControlBytes: string | undefined;
      if (external) {
        const marker = record(JSON.parse(originalBytes));
        if (marker.schema !== "paperclip.runner.external-control-plane-state.v1" ||
          ["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
            .some(key => record(marker.identity)[key] !== reference[key])) return refuse("prior_identity");
        if (sourceRunId === reference.runId) {
          if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
            .some(key => sourceIdentity[key] !== reference[key])) return refuse("prior_identity");
          if (readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
            return refuse("journal_changed");
          }
          recovered.checkpoint.restoreSessionDirectory(root);
          return;
        }
        const previous = await loadNativeRunnerCheckpoint(tx as unknown as Db, { ...input.execution.binding, runId: reference.runId });
        if (!previous) return refuse("prior_checkpoint_missing");
        previous.restoreSessionDirectory(oldRoot);
        const previousIdentity = readRunnerdDurableIdentity(oldRoot);
        if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
          .some(key => previousIdentity?.[key] !== reference[key])) return refuse("prior_identity");
        projectedControlBytes = readBoundedNativeFile(resolve(oldRoot, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      }
      const oldProof = await inspectFinishedPerTurnRunnerdOwner({ ...input, db: tx as unknown as Db, root, identity: reference, projectedControlBytes });
      if (!oldProof.finished) return refuse(oldProof.refused);
      const sourceProof = await inspectFinishedPerTurnRunnerdOwner({ ...input, db: tx as unknown as Db, root: sourceRoot, identity: sourceIdentity });
      if (!sourceProof.finished) return refuse(`source_${sourceProof.refused}`);
      if (reference.runId !== sourceRunId && oldProof.run.createdAt >= sourceProof.run.createdAt) return refuse("source_not_newer");
      for (const run of [oldProof.run, sourceProof.run]) {
        let previous: NativeExecutionInput;
        try { previous = parseNativeExecutionInput(record(run.runnerProfileJson).nativeExecutionInput); }
        catch { return refuse("source_scope"); }
        if (previous.binding.runId !== run.id || nativeSessionScopeKey(previous) !== nativeSessionScopeKey(input.execution)) {
          return refuse("source_scope");
        }
      }
      const sourceChanged = await sourceProof.recheck(), oldChanged = await oldProof.recheck();
      if (sourceChanged || oldChanged) return refuse(sourceChanged ?? oldChanged!);
      if (readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
        return refuse("journal_changed");
      }
      const archiveParent = resolve(root, "continuity-breaks");
      mkdirSync(archiveParent, { recursive: true, mode: 0o700 });
      if (!isSafeNativeStateDirectory(archiveParent)) return refuse("archive_unsafe");
      const archivedAt = Date.now(), archiveRoot = resolve(archiveParent, `${archivedAt}-${randomUUID()}`);
      mkdirSync(archiveRoot, { mode: 0o700 });
      renameSync(resolve(root, "control-plane"), resolve(archiveRoot, "control-plane"));
      recovered.checkpoint.restoreSessionDirectory(root);
      noteNativeRunnerEvidence(archivedAt);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

export function archivedRunnerStatePathForIdentity(
  sessionRoot: string,
  identity: Record<string, unknown> | null | undefined,
): string | null {
  if (!identity || ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"]
    .some(key => typeof identity[key] !== "string" || !identity[key])) {
    return null;
  }
  const archiveKey = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
  return posix.join(sessionRoot, "authority-epochs", `epoch-${archiveKey}`, "runner-state.json");
}

/** The controller checkpoint and Runner lifecycle have separate authorities.
 * Rehydrate a missing suspension receipt before choosing live warm adoption.
 * Exported for the provider-boundary regression only. */
export async function restoreRemoteSuspendedRunnerCheckpoint(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}, root: string): Promise<void> {
  const target = input.runnerExecutionTarget;
  const prior = readRunnerdDurableIdentity(root);
  // PRP and lifecycle evidence have different owners. A failed remote read can
  // leave a valid PRP projection, so its presence must not suppress this retry.
  // Never overwrite contradictory local Runner evidence with a remote receipt.
  if (target?.kind !== "remote" || target.transport !== "sandbox" || target.sandboxLeaseAcquisition?.outcome !== "resumed"
    || !durableIdentityMatchesSession(prior, input.execution) || prior.runId === input.execution.binding.runId
    || runnerdAuthorityLifecycle(root, prior) !== "absent") return;
  // Skip retained-sandbox checkpoint reads when the resumed sandbox never
  // belonged to `prior.runId` (for instance, a restart resuming this run's
  // own bootstrap sandbox after a replaced workspace while `prior` stays retained).
  if (!target.runnerTask && target.sandboxLeaseAcquisition.providerLeaseId && await priorRemoteSandboxLeasesExcludeCurrent(input.db, {
    companyId: input.execution.binding.companyId,
    runId: prior.runId,
    currentProviderLeaseId: target.sandboxLeaseAcquisition.providerLeaseId,
  })) return;
  let state: Record<string, unknown>;
  // A Runner left in an abandoned allocation is never adopted live: the new
  // execution restored the last save into its own root of the same sandbox.
  let movedAllocation = false;
  if (target.runnerTask) {
    // The admitted task owner binds this read to the surviving physical task;
    // its suspended identity still belongs to the previous business turn.
    const result = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "read_state", identity: prior }));
    if (result.kind !== "state") throw new Error("Plugin Runner checkpoint unavailable");
    state = result.state;
  } else {
    if (!target.runner) throw new Error("native_controller_recovery_dependency_unavailable:runner_state_reader");
    // The retained Runner wrote under its own lease's directory, which differs
    // from this target when the workspace moved within the same sandbox.
    const retained = await assertNativeRetainedSandboxBinding(input.db, { ...input.execution.binding, runId: prior.runId, target });
    movedAllocation = retained.remoteCwd !== target.remoteCwd;
    const stateDirectory = remoteRunnerStateDirectory(retained.remoteCwd, nativeSessionKey(input.execution));
    try {
      state = await readRemoteRunnerState({ runner: target.runner, stateDirectory });
    } catch (error) {
      const archivedStatePath = archivedRunnerStatePathForIdentity(posix.dirname(stateDirectory), prior);
      if (!archivedStatePath) throw error;
      state = await readRemoteRunnerState({
        runner: target.runner,
        stateDirectory: posix.dirname(archivedStatePath),
      }).catch(() => { throw error; });
    }
  }
  await reconcileControllerJournalWithRunner({ ...controllerProjectionInput(input, { runId: prior.runId, issueId: input.execution.binding.issueId }), runnerState: state });
  // A running warm source keeps the existing live-adoption identity, idle,
  // controller-fencing and physical-process checks. Only suspension is cached.
  if (!movedAllocation && input.execution.session.lifecyclePolicy.mode === "warm" && state.lifecycle !== "suspended") return;
  if (!readsControlPlaneSuspendSettlement(state, root)) {
    throw new Error("native_controller_recovery_missing_evidence:runner_not_settled");
  }
  savePluginRunnerCheckpoint(root, state, prior);
}

/**
 * Only staged follow-ups (which persist `stagedRunAttachment`) carry the client
 * cleanup step that clears `pendingProviderCleanup` and drops unexecuted probes.
 * Non-staged checkpoint restores still admit only an exact undelivered
 * `runner.suspend` terminal receipt with no trailing commands.
 */
export function readsControlPlaneSuspendSettlement(state: Record<string, unknown>, root: string): boolean {
  try {
    const control = record(JSON.parse(readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "runner_durable_identity_too_large").toString("utf8")));
    const staged = Boolean(control.stagedRunAttachment && typeof control.stagedRunAttachment === "object");
    return inspectReconcilableSuspendReceiptState({
      runnerState: state,
      controlPlaneState: control,
      allowPendingProviderCleanup: staged,
      allowReadyCleanupWindow: staged,
      allowTrailingRecoveryProbes: staged,
    }).ok;
  } catch {
    return false;
  }
}

export function controllerProjectionInput(input: { db: Db; execution: NativeExecutionInput }, owner: { runId: string; issueId: string }) {
  const root = scopedRunnerdStateRoot(input.execution);
  const statePath = resolve(root, "control-plane", "control-plane-state.json");
  return {
    db: input.db, root, normalizedSessionId: nativeSessionKey(input.execution),
    binding: { companyId: input.execution.binding.companyId, issueId: owner.issueId, runId: owner.runId },
    readControlState: () => existsSync(statePath)
      ? readBoundedNativeFile(statePath, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8")
      : null,
  };
}

/**
 * Returns true only when `root` holds no active/held/unexpected entries and
 * contains a `continuity-breaks/<archive>` entry for a retired prior run of
 * this same native session.
 */
export function hasRetiredSessionContinuityBreak(
  root: string,
  execution: NativeExecutionInput,
): boolean {
  if (!isSafeNativeStateDirectory(root)) return false;
  let rootEntries: string[];
  try {
    rootEntries = readdirSync(root);
  } catch {
    return false;
  }
  if (!rootEntries.includes(NATIVE_CONTINUITY_ARCHIVE_ENTRY) ||
      rootEntries.some(entry => !NATIVE_SESSION_ROOT_RETIRED_ENTRIES.includes(entry))) {
    return false;
  }
  return hasRetiredPriorRunArchive(root, execution);
}

/** Returns archived prior identities in `continuity-breaks/` for this session, keyed by runId. */
export function retiredPriorArchiveIdentities(root: string, execution: NativeExecutionInput): Map<string, RunnerdDurableIdentity[]> {
  const byRunId = new Map<string, RunnerdDurableIdentity[]>();
  const archiveRoot = resolve(root, "continuity-breaks");
  if (!isSafeNativeStateDirectory(archiveRoot)) return byRunId;
  let archiveEntries: string[];
  try {
    archiveEntries = readdirSync(archiveRoot);
  } catch {
    return byRunId;
  }
  for (const entry of archiveEntries) {
    const archiveDir = resolve(archiveRoot, entry);
    if (!isSafeNativeStateDirectory(archiveDir)) continue;
    const identity = readRunnerdDurableIdentity(archiveDir) ?? readRunnerdDurableIdentity(archiveDir, true);
    if (identity && durableIdentityMatchesSession(identity, execution) && identity.runId !== execution.binding.runId) {
      const list = byRunId.get(identity.runId);
      if (list) list.push(identity);
      else byRunId.set(identity.runId, [identity]);
    }
  }
  return byRunId;
}

/** True when `continuity-breaks/` archives a retired prior run of this session. */
export function hasRetiredPriorRunArchive(root: string, execution: NativeExecutionInput): boolean {
  return retiredPriorArchiveIdentities(root, execution).size > 0;
}

/**
 * The runner lineage that a continuity break retired. A saved backup of this
 * session made by another runner instance belongs to that retired lineage: no
 * restore path accepts it (each verifies the current runner instance), so it
 * must not hold the fresh runner's untouched session either.
 */
export type RetiredRunnerLineage = { normalizedSessionId: string; currentRunnerInstanceIds: readonly string[] };

export function retiredRunnerLineage(input: {
  root: string; execution: NativeExecutionInput; currentRunnerInstanceIds: readonly string[];
}): RetiredRunnerLineage | undefined {
  return hasRetiredPriorRunArchive(input.root, input.execution)
    ? { normalizedSessionId: nativeSessionKey(input.execution), currentRunnerInstanceIds: input.currentRunnerInstanceIds }
    : undefined;
}

export function harnessBackupHoldsSession(root: string, retiredLineage: RetiredRunnerLineage | undefined): boolean {
  return harnessBackupCandidates(root).some((candidate) => {
    const manifestPath = resolve(candidate, "manifest.json");
    if (!existsSync(manifestPath)) return false;
    if (!retiredLineage) return true;
    try {
      const manifest = record(JSON.parse(readFileSync(manifestPath, "utf8")));
      const runnerInstanceId = manifest.runnerInstanceId;
      const retired = manifest.schema === "paperclip.native-harness-backup.v1"
        && manifest.normalizedSessionId === retiredLineage.normalizedSessionId
        && typeof runnerInstanceId === "string" && runnerInstanceId.length > 0
        && !retiredLineage.currentRunnerInstanceIds.includes(runnerInstanceId);
      return !retired;
    } catch {
      return true;
    }
  });
}

export async function resolveResumedIncompleteHarnessRecovery(input: {
  root: string;
  backupAvailable: boolean;
  incompleteReason: string | null | undefined;
  reusableLeaseConfigured: boolean | undefined;
  restartableBootstrap: boolean;
  restoreDurableBackup: () => Promise<void>;
  takeProvenBootstrapRestart: () => Promise<boolean>;
  retiredSourceBackupAuthorized: () => Promise<boolean>;
  claimUntouchedRemoteSession: () => Promise<boolean>;
  /** Present only after a continuity break retired this session's prior runner. */
  retiredLineage?: RetiredRunnerLineage;
}): Promise<"proven_restart" | "restore_retired_source" | "untouched_session" | "fail_closed"> {
  let resumedBackupAvailable = input.backupAvailable
    && (input.retiredLineage === undefined || harnessBackupHoldsSession(input.root, input.retiredLineage));
  if (!resumedBackupAvailable) {
    // A warm fast path may have skipped eager failover backup prefetch when a
    // live owner was retained; lazily load any durable backup now that resumed
    // remote state is incomplete.
    await input.restoreDurableBackup();
    resumedBackupAvailable = harnessBackupHoldsSession(input.root, input.retiredLineage);
  }
  const provenRestart = input.restartableBootstrap && !resumedBackupAvailable
    && await input.takeProvenBootstrapRestart();
  // A resumed allocation that never held this session (for example the created
  // lease of a run that failed before restoring) takes the backup under the
  // same retired-or-idle source proof.
  const restoresRetiredSource = !provenRestart && input.incompleteReason === "unavailable"
    && resumedBackupAvailable && input.reusableLeaseConfigured === true
    && await input.retiredSourceBackupAuthorized();
  if (restoresRetiredSource) return "restore_retired_source";
  if ((input.incompleteReason !== "unavailable" && !provenRestart) || resumedBackupAvailable
    || !(await input.claimUntouchedRemoteSession())) {
    return "fail_closed";
  }
  return provenRestart ? "proven_restart" : "untouched_session";
}

export function shouldFastPathWarmControllerRestore(input: {
  execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  retiredContinuityBreak: boolean;
  retainedRunId: string | undefined;
  existingIdentity: Record<string, unknown> | null;
}): boolean {
  if (input.retiredContinuityBreak || !input.retainedRunId) return false;
  if (input.runnerExecutionTarget?.kind !== "remote") return false;
  // Require explicit proven sandbox lease reuse for sandbox targets; created,
  // replacement, or unproven leases still prefetch durable failover backups.
  if (input.runnerExecutionTarget.transport === "sandbox"
    && input.runnerExecutionTarget.sandboxLeaseAcquisition?.outcome !== "resumed") {
    return false;
  }
  return durableIdentityMatchesSession(input.existingIdentity, input.execution)
    && input.existingIdentity.runId === input.retainedRunId;
}

export function shouldFastPathBrandNewWarmControllerRestore(input: {
  brandNewNativeSession?: boolean;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  retiredContinuityBreak: boolean;
  retainedRunId: string | undefined;
  unconnected: unknown;
  existingIdentity: Record<string, unknown> | null;
  existingBackupIdentity: Record<string, unknown> | null;
  hasLocalCheckpoint: boolean;
}): boolean {
  return (
    input.brandNewNativeSession === true &&
    input.runnerExecutionTarget?.kind === "remote" &&
    !input.retiredContinuityBreak &&
    !input.retainedRunId &&
    !input.unconnected &&
    input.existingIdentity === null &&
    input.existingBackupIdentity === null &&
    !input.hasLocalCheckpoint
  );
}

/** Materialize opaque controller state before ordinary warm admission reads it.
 * A retained owner or server checkpoint identifies the last completed run;
 * the original external marker can precede several in-process warm turns. */
export async function restoreWarmRunnerdController(input: {
  db: Db; execution: NativeExecutionInput;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  restartRecovery?: NativeRestartRecoveryClaim;
  ignoreWarmOwner?: boolean;
  brandNewNativeSession?: boolean;
}): Promise<void> {
  if (input.restartRecovery || input.runnerExecutionTarget?.kind !== "remote" ||
      input.execution.session.lifecyclePolicy.mode !== "warm") return;
  const root = scopedRunnerdStateRoot(input.execution);
  const retiredContinuityBreak = hasRetiredSessionContinuityBreak(root, input.execution);
  const initialRetainedRunId = idleWarmNativeSessionOwnerRunId(input);
  const existingIdentity = readRunnerdDurableIdentity(root);
  // Fast-path an active in-memory warm owner reusing a proven resumed sandbox
  // when the durable identity on disk already matches that owner. Retaining
  // that owner makes the checkpoint restore steps below no-ops; if a resumed
  // sandbox later discovers incomplete remote harness state, that path lazily
  // restores the durable backup before deciding recovery or fail-closed.
  if (shouldFastPathWarmControllerRestore({
    execution: input.execution,
    runnerExecutionTarget: input.runnerExecutionTarget,
    retiredContinuityBreak,
    retainedRunId: initialRetainedRunId,
    existingIdentity,
  })) {
    return;
  }
  const unconnected = readUnconnectedSameRunContinuationControl(root, input.execution);
  // A freshly minted session ID with no prior run, no retained owner, and no
  // local identity/checkpoint cannot have a durable harness backup or prior
  // controller projection; skip the two no-op DB/S3 restore round-trips.
  if (shouldFastPathBrandNewWarmControllerRestore({
    brandNewNativeSession: input.brandNewNativeSession,
    runnerExecutionTarget: input.runnerExecutionTarget,
    retiredContinuityBreak,
    retainedRunId: initialRetainedRunId,
    unconnected,
    existingIdentity,
    existingBackupIdentity: existingIdentity ? null : readRunnerdDurableIdentity(root, true),
    hasLocalCheckpoint: existsSync(nativeSessionCheckpointPath(input.execution)),
  })) {
    return;
  }
  // Preserve an unconnected same-run continuation or replacement-bootstrap root
  // until rollBackUnconnectedContinuationRotation rolls it back. Only skip the
  // harness download when retiring an unconnected replacement bootstrap; for
  // [] / [run.attach] continuation rollbacks and connected same-run warm
  // retries, download the durable harness backup first and then return before
  // predecessor controller projections can overwrite current-run state.
  if (!retiredContinuityBreak && !unconnected?.replacementBootstrap) {
    await restoreDurableHarnessForExecution(input.db, input.execution, root);
  }
  const identity = readRunnerdDurableIdentity(root);
  if (unconnected || identity?.runId === input.execution.binding.runId) {
    return;
  }
  const reference = identity ?? readRunnerdDurableIdentity(root, true);
  if (!idleWarmNativeSessionOwnerRunId(input)) {
    if (!identity && reference?.runId === input.execution.binding.runId
      && durableIdentityMatchesSession(reference, input.execution)) {
      const referenceBytes = readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
        NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8");
      const checkpoint = await loadNativeRunnerCheckpoint(input.db, input.execution.binding);
      if (!checkpoint) throw new Error("native_runner_checkpoint_missing");
      if (checkpoint.recoveryEvidence.normalizedSessionId !== nativeSessionKey(input.execution)) {
        throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
      }
      const scratch = mkdtempSync(join(tmpdir(), "paperclip-current-warm-controller-"));
      try {
        checkpoint.restoreSessionDirectory(scratch);
        const saved = readRunnerdDurableIdentity(scratch);
        if (["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"]
          .some(key => saved?.[key] !== reference[key])) throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
        if (readBoundedNativeFile(resolve(root, "control-plane", "control-plane-state.json"),
          NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, "native_runner_checkpoint_invalid").toString("utf8") !== referenceBytes) {
          throw new Error("native_runner_checkpoint_projection_held:journal_changed");
        }
        checkpoint.restoreSessionDirectory(root);
      } finally { rmSync(scratch, { recursive: true, force: true }); }
      return;
    }
    const ownCheckpoint = await loadNativeRunnerCheckpoint(input.db, input.execution.binding);
    if (ownCheckpoint) {
      if (ownCheckpoint.recoveryEvidence.normalizedSessionId !== nativeSessionKey(input.execution)) {
        throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
      }
      const scratch = mkdtempSync(join(tmpdir(), "paperclip-own-warm-controller-"));
      let ownIdentity: Record<string, unknown> | null = null;
      let ownControlState: Record<string, unknown> | null = null;
      try {
        ownCheckpoint.restoreSessionDirectory(scratch);
        ownIdentity = readRunnerdDurableIdentity(scratch);
        ownControlState = readSafeRunnerdControlPlaneState(scratch);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      const bootstrapHistory = ownControlState ? record(ownControlState.bootstrapHistory) : {};
      const originIdentity = record(bootstrapHistory.originIdentity);
      const continuityReplaced = ownCheckpoint.predecessor === null
        && bootstrapHistory.schema === "paperclip.runner.bootstrap-history.v1"
        && originIdentity.runId === input.execution.binding.runId
        && bootstrapHistory.adopted === false;
      const verifiedOwnIdentity = ownIdentity !== null
        && durableIdentityMatchesExecution(ownIdentity, input.execution)
        && typeof ownIdentity.runnerInstanceId === "string"
        ? ownIdentity as RunnerdDurableIdentity
        : null;
      const ownBackup = verifiedOwnIdentity
        ? verifyNativeHarnessBackup({
            root,
            execution: input.execution,
            runnerInstanceId: verifiedOwnIdentity.runnerInstanceId,
          })
        : null;
      const hasOwnHarnessBackup = ownBackup !== null
        && verifiedOwnIdentity !== null
        && runnerdAuthorityLifecycle(ownBackup.root, verifiedOwnIdentity) !== "absent";
      if (continuityReplaced) {
        const pluginReceiptPath = resolve(root, "plugin-runner-state.json");
        const stalePluginReceipt = existsSync(pluginReceiptPath)
          && readPluginRunnerReceiptRunId(root) !== input.execution.binding.runId;
        if (existsSync(root) && ((reference !== null && reference.runId !== input.execution.binding.runId)
          || existsSync(resolve(root, "control-plane"))
          || existsSync(resolve(root, "runner")) || stalePluginReceipt)) {
          if (hasOwnHarnessBackup) {
            archiveRunnerdStateKeepingBackup(root, stalePluginReceipt ? ["plugin-runner-state.json"] : []);
          } else {
            const archivedAt = Date.now();
            noteNativeRunnerEvidence(archivedAt);
            const breakRoot = resolve(root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
            mkdirSync(breakRoot, { recursive: true, mode: 0o700 });
            moveNativeContinuityState(root, breakRoot, stalePluginReceipt ? ["plugin-runner-state.json"] : []);
          }
        }
      } else if (identity && durableIdentityMatchesSession(identity, input.execution)
        && identity.runId !== input.execution.binding.runId) {
        const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
        const epochDir = resolve(root, "authority-epochs", `epoch-${digest}`);
        mkdirSync(epochDir, { recursive: true, mode: 0o700 });
        const archiveOverflow = (sourcePath: string, name: string) => {
          const archivedAt = Date.now();
          noteNativeRunnerEvidence(archivedAt);
          const breakRoot = resolve(root, "continuity-breaks", `${archivedAt}-${randomUUID()}`);
          mkdirSync(breakRoot, { recursive: true, mode: 0o700 });
          renameSync(sourcePath, resolve(breakRoot, name));
        };
        const liveControlPlane = resolve(root, "control-plane");
        const epochControlPlane = resolve(epochDir, "control-plane");
        if (existsSync(liveControlPlane)) {
          const liveControlState = resolve(liveControlPlane, "control-plane-state.json");
          const epochControlState = resolve(epochControlPlane, "control-plane-state.json");
          if (!existsSync(epochControlPlane)) {
            renameSync(liveControlPlane, epochControlPlane);
          } else if (existsSync(epochControlState) && existsSync(liveControlState)
            && readFileSync(epochControlState, "utf8") === readFileSync(liveControlState, "utf8")) {
            rmSync(liveControlPlane, { recursive: true, force: true });
          } else {
            archiveOverflow(liveControlPlane, "control-plane");
          }
        }
        if (readPluginRunnerReceiptRunId(root) === identity.runId) {
          const pluginReceiptPath = resolve(root, "plugin-runner-state.json");
          const epochRunnerState = resolve(epochDir, "runner-state.json");
          if (typeof identity.runnerInstanceId === "string"
            && typeof identity.environmentLeaseId === "string"
            && pluginRunnerdAuthorityLifecycle(root, identity as RunnerdDurableIdentity) === "suspended") {
            if (!existsSync(epochRunnerState)) {
              renameSync(pluginReceiptPath, epochRunnerState);
            } else if (readFileSync(epochRunnerState, "utf8") === readFileSync(pluginReceiptPath, "utf8")) {
              rmSync(pluginReceiptPath, { force: true });
            } else {
              archiveOverflow(pluginReceiptPath, "plugin-runner-state.json");
            }
          } else {
            archiveOverflow(pluginReceiptPath, "plugin-runner-state.json");
          }
        }
      }
      ownCheckpoint.restoreSessionDirectory(root);
      return;
    }
  }
  if (!idleWarmNativeSessionOwnerRunId(input) && (!reference || !existsSync(nativeSessionCheckpointPath(input.execution)))) {
    if (await restoreNativeControllerProjections(input.db, input.execution, root, {
      allowLocalUnsupportedFallback: reference !== null || retiredContinuityBreak,
    })) {
      if (retiredContinuityBreak) {
        await restoreDurableHarnessForExecution(input.db, input.execution, root);
      }
      await restoreRemoteSuspendedRunnerCheckpoint(input, root);
      return;
    }
  }
  if (!durableIdentityMatchesSession(reference, input.execution)) return;
  const retainedRunId = idleWarmNativeSessionOwnerRunId(input);
  let runId = retainedRunId ?? reference.runId;
  let issueId = retainedRunId ? warmNativeSessions.get(nativeSessionScopeKey(input.execution))!.issueId
    : input.execution.binding.issueId;
  if (!retainedRunId) {
    const saved = nativeSessionCheckpointPath(input.execution);
    if (existsSync(saved)) {
      const envelope = record(JSON.parse(readBoundedNativeFile(saved,
        NATIVE_WARM_CHECKPOINT_MAX_BYTES, "native_session_supervisor_checkpoint_too_large").toString("utf8")));
      const prior = record(record(envelope.snapshot).identity);
      if (envelope.schema !== "paperclip.native-session-supervisor.v1" ||
          prior.companyId !== input.execution.binding.companyId || prior.agentId !== input.execution.binding.agentId ||
          prior.sessionId !== nativeSessionKey(input.execution) || typeof prior.runId !== "string" || !prior.runId ||
          typeof prior.issueId !== "string" || !prior.issueId) throw new Error("native_session_supervisor_checkpoint_mismatch");
      runId = prior.runId;
      issueId = prior.issueId;
    }
  }
  // A prior admission can leave a full projection before later commits under
  // the same run ID. Without a retained owner, refresh it from its canonical
  // checkpoint; current-run state still belongs to the active controller.
  if (identity?.runId !== runId || (!retainedRunId && runId !== input.execution.binding.runId)) {
    const restored = await restoreNativeRunnerCheckpoint(input.db,
      { companyId: input.execution.binding.companyId, issueId, runId }, root, nativeSessionKey(input.execution));
    // A legacy file-backed root still follows its existing prior-owner checks.
    if (!restored && !identity) throw new Error("native_runner_checkpoint_missing");
  }
  if (!retainedRunId) await restoreRemoteSuspendedRunnerCheckpoint(input, root);
}

export async function restoreNativeControllerProjections(
  db: Db,
  execution: NativeExecutionInput,
  root: string,
  options: { allowLocalUnsupportedFallback?: boolean; interruptedStart?: boolean } = {},
): Promise<boolean> {
  const recovered = await resolveNativeControllerRecovery(db, {
    ...execution.binding, currentRunId: execution.binding.runId, normalizedSessionId: nativeSessionKey(execution),
  });
  if (recovered.kind === "no_prior_execution") return false;
  if (recovered.kind === "waiting_for_owner") {
    throw new NativeControllerRecoveryWaitingError(recovered.deadline);
  }
  if (recovered.kind === "unsupported" &&
      recovered.reason === "metadata_format" &&
      options.allowLocalUnsupportedFallback) {
    return false;
  }
  if (options.interruptedStart && recovered.kind !== "recoverable") {
    if (recovered.kind === "missing_evidence" && recovered.reason === "current_execution_progress") return false;
    throw new Error("runner_harness_state_mismatch: resumed_unavailable", { cause: recovered });
  }
  if (recovered.kind !== "recoverable") throw new Error(`native_controller_recovery_${recovered.kind}:${recovered.reason}`, { cause: recovered.cause });
  recovered.checkpoint.restoreSessionDirectory(root);
  if (execution.session.lifecyclePolicy.mode === "warm") {
    persistWarmNativeCheckpoint(execution, recovered.metadata.configDigest, recovered.snapshot,
      recovered.metadata.processConfigDigest ?? undefined);
  }
  return true;
}

export function nativeHarnessEnvironmentFingerprint(
  execution: NativeExecutionInput,
): string {
  return `sha256:${createHash("sha256")
    .update(
      canonicalJson({
        companyId: execution.binding.companyId,
        ...(execution.binding.agentKeyId ? { agentKeyId: execution.binding.agentKeyId } : {}),
        agentId: execution.binding.agentId,
        issueId: execution.binding.issueId,
        normalizedSessionId: nativeSessionKey(execution),
        workspace: {
          cwd: execution.workspace.cwd,
          repoUrl: execution.workspace.repoUrl,
          repoRef: execution.workspace.repoRef,
          branchName: execution.workspace.branchName,
        },
        provider: execution.provider,
        driverKind: execution.session.driverKind,
      }),
    )
    .digest("hex")}`;
}

export type NativeProviderKind = NativeExecutionInput["provider"]["kind"];
export type NativeDriverKind = NativeExecutionInput["session"]["driverKind"];

export interface NativeHarnessPersistenceDirectory {
  name: "runner" | "codex-home" | "opencode" | "acpx";
  location: "runner" | "filesystem";
  excludeEntries: readonly string[];
}

export interface NativeHarnessPersistenceProfile {
  providerKind: NativeProviderKind;
  driverKind: NativeDriverKind;
  directories: readonly NativeHarnessPersistenceDirectory[];
}

export interface NativeHarnessBackupManifest {
  schema: "paperclip.native-harness-backup.v1";
  normalizedSessionId: string;
  runnerInstanceId: string;
  providerKind: NativeProviderKind;
  driverKind: NativeDriverKind;
  providerSessionIdentity: unknown;
  sourceProviderLeaseId: string;
  environmentFingerprint: string;
  runnerContractVersion: number;
  directories: Array<{
    name: string;
    sha256: string;
    bytes: number;
  }>;
  completedAt: string;
  providerArtifacts?: NativeProviderArtifactReceipt;
}

export function resolveNativeHarnessPersistenceProfile(
  execution: NativeExecutionInput,
): NativeHarnessPersistenceProfile {
  const providerDirectory: NativeHarnessPersistenceDirectory | null =
    execution.provider.kind === "codex"
      ? ("homeMode" in execution && execution.homeMode === "preconfigured" ? null : {
          name: "codex-home",
          location: "filesystem",
          // Codex session history lives below this home, but these files are
          // launch-time material: auth.json is copied from the configured
          // credential source and config.toml can contain the native MCP
          // bearer token. Re-materialize both for a replacement sandbox
          // instead of putting credentials into the disaster-recovery copy.
          excludeEntries: CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES,
        })
      : execution.provider.kind === "opencode"
        ? {
            name: "opencode",
            location: "filesystem",
            excludeEntries: OPENCODE_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES.map(
              (entry) =>
                `${opencodeRuntimeSessionDirectoryName(nativeSessionKey(execution))}/${entry}`,
            ),
          }
        : execution.provider.kind === "acpx"
          ? {
              name: "acpx",
              location: "filesystem",
              // ACPX stores each provider beneath a stable session directory.
              // Codex creates process-local executable aliases in tmp/arg0;
              // they may point outside the runtime tree and are neither safe
              // nor necessary to restore. Credentials and launch-time config
              // are also re-materialized in the replacement sandbox. Grok
              // diagnostics can contain auth fields and are not session state.
              excludeEntries: [
                ...ACPX_RUNTIME_CHECKPOINT_EXCLUDED_ENTRIES.map((entry) =>
                  `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/${entry}`),
                ...(execution.provider.agent === "grok"
                  ? ["auth.json", "auth-refresh.json", "auth-refresh.json.tmp", "config.toml", "logs"].map((entry) =>
                    `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/grok-home/${entry}`)
                  : execution.provider.agent === "antigravity"
                  ? ["acp_token.json", "auth-refresh.json", "auth-refresh.json.tmp", "logs"].map((entry) =>
                    `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/antigravity-home/antigravity-acp/${entry}`)
                  : execution.provider.agent === "codex"
                  ? CODEX_HOME_CHECKPOINT_EXCLUDED_ENTRIES.map(
                      (entry) =>
                        `acpx/${acpxRuntimeSessionDirectoryName(nativeSessionKey(execution))}/codex-home/${entry}`,
                    )
                  : []),
              ],
            }
          : null;
  return {
    providerKind: execution.provider.kind,
    driverKind: execution.session.driverKind,
    directories: [
      { name: "runner", location: "runner", excludeEntries: [] },
      ...(providerDirectory ? [providerDirectory] : []),
    ],
  };
}

/**
 * Entries excluded during remote sandbox checkpoint backup (`syncOut`).
 * Remote Codex launches unconditionally wipe and re-stage `codex-home/skills`
 * from the control plane (`clearRemoteCodexSkills`), so downloading and
 * hashing skills back out of the sandbox on every turn settle is wasted I/O.
 * Kept separate from `resolveNativeHarnessPersistenceProfile` so local
 * Railway-volume WEB-evidence verification continues to preserve local skills.
 */
export function remoteHarnessBackupExcludeEntries(
  directory: Pick<NativeHarnessPersistenceDirectory, "name" | "excludeEntries">,
): readonly string[] {
  if (directory.name === "codex-home") {
    return [
      ...directory.excludeEntries,
      ...CODEX_HOME_REMOTE_BACKUP_EXCLUDED_ENTRIES,
    ];
  }
  return directory.excludeEntries;
}

export function canonicalJson(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    let out = "[";
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) out += ",";
      if (index in value) out += canonicalJson(value[index]);
    }
    return `${out}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let index = 1; index < keys.length; index += 1) {
      if (keys[index - 1]!.localeCompare(keys[index]!) > 0) {
        keys.sort((left, right) => left.localeCompare(right));
        break;
      }
    }
    let out = "{";
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      if (index > 0) out += ",";
      out += `${JSON.stringify(key)}:${canonicalJson(record[key])}`;
    }
    return `${out}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const nativeSessionCanonicalJson = canonicalJson;

export function runnerProviderStateFilename(execution: NativeExecutionInput): string {
  switch (execution.provider.kind) {
    case "muse": return "muse-provider-state.json";
    case "grok_bot":
    case "openai_dot":
      return "dot-provider-state.json";
    case "cursor_cloud":
    case "codex":
    case "opencode":
      return "codex-provider-state.json";
    case "acpx":
      return "acpx-provider-state.json";
    case "claude_managed":
    case "aws_agentcore":
    case "azure_foundry":
      return "managed-provider-state.json";
  }
  return "codex-provider-state.json";
}

/**
 * The v2 runner owns PRP identity/lifecycle in runner-state.json and keeps
 * provider recovery identity in a sibling provider state file. Never infer a
 * resumable provider from the outer PRP journal alone.
 */
export function providerSessionIdentityFromDurableProviderState(input: {
  execution: NativeExecutionInput;
  providerState: unknown;
}): Record<string, unknown> {
  const state = record(input.providerState);
  const expectedSessionId = nativeSessionKey(input.execution);
  const nonEmptyString = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const sha256 = (value: unknown): value is string =>
    typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
  const emptyIdentity = () => ({
    providerSessionId: null,
    providerBackendSessionId: null,
    providerSessionIdentity: null,
  });
  switch (input.execution.provider.kind) {
    case "muse":
    case "grok_bot":
    case "openai_dot":
      // External checkpoints recover the bridge only; there is no native provider thread.
      return emptyIdentity();
    case "acpx": {
      const descriptor = record(state.descriptor);
      const identity = record(state.identity);
      const expectedModel = input.execution.provider.model;
      const requiredIdentityFields = [
        "kind",
        "normalizedSessionId",
        "acpxRecordId",
        "backendSessionId",
        "agentSessionId",
        "profileDigest",
        "workspaceDigest",
        "requestedModel",
        "effectiveModel",
      ] as const;
      if (
        state.schema !== ACPX_PROVIDER_STATE_SCHEMA ||
        state.lifecycle !== "suspended" ||
        state.providerExitUnconfirmed !== false ||
        state.activeTurnId !== null ||
        descriptor.kind !== "acpx" ||
        descriptor.provider !== "acpx" ||
        descriptor.driver !== "acpx_runtime" ||
        descriptor.agent !== input.execution.provider.agent ||
        descriptor.model !== expectedModel ||
        descriptor.normalizedSessionId !== expectedSessionId ||
        identity.kind !== "acpx" ||
        identity.normalizedSessionId !== expectedSessionId ||
        requiredIdentityFields.some(
          (field) => !nonEmptyString(identity[field]),
        ) ||
        !sha256(identity.profileDigest) ||
        !sha256(identity.workspaceDigest) ||
        identity.profileDigest !== descriptor.commandDigest ||
        identity.requestedModel !== expectedModel ||
        identity.effectiveModel !== expectedModel ||
        identity.permissionMode !== input.execution.provider.permissionMode ||
        !acpxRecoveryModeMatches(input.execution.provider, descriptor.mode, identity.mode) ||
        !acpxRecoveryPiThinkingMatches(input.execution.provider, descriptor.piThinkingLevel, identity.piThinkingLevel) ||
        !acpxRecoveryClaudeEffortMatches(input.execution.provider, descriptor.claudeEffort, identity.claudeEffort) ||
        !acpxRecoveryGrokEffortMatches(input.execution.provider, descriptor.grokEffort, identity.grokEffort) ||
        !acpxRecoveryGrokWebSearchMatches(input.execution.provider, descriptor.grokDisableWebSearch, identity.grokDisableWebSearch) ||
        !["approve-all", "approve-paperclip", "approve-reads", "deny-all"].includes(
          String(identity.permissionMode),
        ) ||
        !Array.isArray(identity.providerLifetimeFenceCandidates) ||
        identity.providerLifetimeFenceCandidates.length !== 3 ||
        new Set(identity.providerLifetimeFenceCandidates).size !== 3 ||
        identity.providerLifetimeFenceCandidates.some(
          (port) =>
            !Number.isInteger(port) ||
            Number(port) < 49_152 ||
            Number(port) > 65_535,
        )
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: identity.acpxRecordId ?? null,
        providerBackendSessionId: identity.backendSessionId ?? null,
        providerSessionIdentity: structuredClone(identity),
      };
    }
    case "cursor_cloud":
    case "codex":
    case "opencode": {
      const config = record(state.config);
      const expectedDriver =
        input.execution.provider.kind === "cursor_cloud" ? "cursor_cloud_api" : input.execution.provider.kind === "codex"
          ? "codex_app_server"
          : "opencode_server";
      if (
        state.schema !== CODEX_PROVIDER_STATE_SCHEMA ||
        !["prepared", "session_open", "provider_exited"].includes(
          String(state.lifecycle),
        ) ||
        !nonEmptyString(state.threadId) ||
        (state.providerSessionId !== null &&
          state.providerSessionId !== undefined &&
          !nonEmptyString(state.providerSessionId)) ||
        state.activeProviderTurnId !== null ||
        state.ambiguousTurnStartPending === true ||
        config.provider !== input.execution.provider.kind ||
        config.driver !== expectedDriver
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: state.threadId ?? null,
        providerBackendSessionId: state.providerSessionId ?? null,
        providerSessionIdentity: null,
      };
    }
    case "claude_managed":
    case "aws_agentcore":
    case "azure_foundry": {
      const descriptor = record(state.descriptor);
      if (
        state.schema !== MANAGED_PROVIDER_STATE_SCHEMA ||
        state.lifecycle !== "suspended" ||
        state.normalizedSessionId !== expectedSessionId ||
        descriptor.kind !== input.execution.provider.kind ||
        !nonEmptyString(state.providerSessionId) ||
        state.activeTurnId !== null
      ) {
        return emptyIdentity();
      }
      return {
        providerSessionId: state.providerSessionId ?? null,
        providerBackendSessionId: state.providerSessionId ?? null,
        providerSessionIdentity: null,
      };
    }
  }
  return emptyIdentity();
}

export function providerSessionIdentityIsPresent(value: unknown): boolean {
  const identity = record(value);
  return (
    (identity.providerSessionId !== null &&
      identity.providerSessionId !== undefined) ||
    (identity.providerBackendSessionId !== null &&
      identity.providerBackendSessionId !== undefined) ||
    (identity.providerSessionIdentity !== null &&
      identity.providerSessionIdentity !== undefined)
  );
}

/**
 * The provider session a suspended Runner resumes in place. A turn start
 * whose outcome a transport timeout or a process loss hid leaves the session
 * open with `ambiguousTurnStartPending`. That is turn state, not session
 * identity: the restored Runner settles it from the provider's own history
 * (Codex thread turns, OpenCode stored messages) and starts the turn once, or
 * fails closed when the provider may have run it. Refusing the identity here
 * made that proof unreachable, so every same-run resume failed.
 */
export function remoteResumeProviderSessionIdentity(input: {
  execution: NativeExecutionInput;
  providerState: unknown;
}): Record<string, unknown> {
  const identity = providerSessionIdentityFromDurableProviderState(input);
  const state = record(input.providerState);
  if (providerSessionIdentityIsPresent(identity) || state.ambiguousTurnStartPending !== true
    || !["codex", "opencode"].includes(input.execution.provider.kind)) return identity;
  // Every other condition of a resumable session still applies.
  return providerSessionIdentityFromDurableProviderState({
    execution: input.execution,
    providerState: { ...state, ambiguousTurnStartPending: false },
  });
}

export function remoteProviderStateNeverOpened(execution: NativeExecutionInput, providerState: unknown): boolean {
  const state = record(providerState);
  if (state.lifecycle !== "prepared") return false;
  switch (execution.provider.kind) {
    case "acpx":
      return state.schema === ACPX_PROVIDER_STATE_SCHEMA && (state.identity ?? null) === null
        && (state.activeTurnId ?? null) === null && (state.providerExitUnconfirmed ?? false) === false;
    case "cursor_cloud":
    case "codex":
    case "opencode":
      return state.schema === CODEX_PROVIDER_STATE_SCHEMA && (state.threadId ?? null) === null
        && (state.providerSessionId ?? null) === null && (state.activeProviderTurnId ?? null) === null
        && state.ambiguousTurnStartPending !== true;
    default:
      return false;
  }
}

/** Closed diagnostic categories; durable state may contain private provider data. */
export function durableProviderCheckpointFailureReason(execution: NativeExecutionInput, providerState: unknown): string {
  if (execution.provider.kind !== "acpx") return "identity_binding";
  const state = record(providerState);
  if (state.schema !== ACPX_PROVIDER_STATE_SCHEMA) return "state_schema";
  if (state.lifecycle !== "suspended") return "provider_not_suspended";
  if (state.providerExitUnconfirmed !== false) return "provider_exit_unconfirmed";
  if (state.activeTurnId !== null) return "provider_turn_unsettled";
  if (!acpxRecoveryModeMatches(execution.provider, record(state.descriptor).mode, record(state.identity).mode)) return "mode_binding";
  return "identity_binding";
}

// Recovery consumes observed identities; it must never apply the fresh-config
// default to a missing persisted mode. Provider capability checks belong to admission.
export function acpxRecoveryModeMatches(
  provider: NativeExecutionInput["provider"],
  ...observedModes: unknown[]
): boolean {
  const expected = record(provider).mode;
  return (expected === undefined || isProviderMode(expected))
    && observedModes.every(mode => mode === expected);
}

export function acpxRecoveryClaudeEffortMatches(provider: unknown, projected: unknown, observed: unknown): boolean {
  const config = record(provider);
  const expected = config.claudeEffort;
  if (config.kind !== "acpx" || config.agent !== "claude") return expected === undefined && projected === undefined && observed === undefined;
  return expected === projected && expected === observed && (expected === undefined || ["low", "medium", "high", "xhigh", "max"].includes(String(expected)));
}

export function acpxRecoveryGrokEffortMatches(provider: unknown, projected: unknown, observed: unknown): boolean {
  const config = record(provider);
  const expected = config.grokEffort;
  if (config.kind !== "acpx" || config.agent !== "grok") return expected === undefined && projected === undefined && observed === undefined;
  return expected === projected && expected === observed && (expected === undefined || ["minimal", "low", "medium", "high", "xhigh"].includes(String(expected)));
}

export function acpxRecoveryGrokWebSearchMatches(provider: unknown, ...observed: unknown[]): boolean {
  const config = record(provider), expected = config.grokDisableWebSearch;
  return (expected === undefined || (config.kind === "acpx" && config.agent === "grok" && typeof expected === "boolean"))
    && observed.every(value => value === expected);
}

export function acpxRecoveryPiThinkingMatches(provider: NativeExecutionInput["provider"], ...observed: unknown[]): boolean {
  const expected = record(provider).piThinkingLevel;
  if (provider.kind === "acpx" && provider.agent === "pi") return ["off", "low", "high", "max"].includes(String(expected)) && observed.every(value => value === expected);
  return expected === undefined && observed.every(value => value === undefined);
}

export function providerSessionIdentityTransitionIsAllowed(input: {
  execution: NativeExecutionInput;
  previous: unknown;
  current: unknown;
}): boolean {
  if (input.execution.provider.kind === "acpx" && !acpxRecoveryModeMatches(
    input.execution.provider,
    record(record(input.previous).providerSessionIdentity).mode,
    record(record(input.current).providerSessionIdentity).mode,
  )) return false;
  if (!acpxRecoveryPiThinkingMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).piThinkingLevel, record(record(input.current).providerSessionIdentity).piThinkingLevel)) return false;
  if (!acpxRecoveryClaudeEffortMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).claudeEffort, record(record(input.current).providerSessionIdentity).claudeEffort)) return false;
  if (!acpxRecoveryGrokEffortMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).grokEffort, record(record(input.current).providerSessionIdentity).grokEffort)) return false;
  if (!acpxRecoveryGrokWebSearchMatches(input.execution.provider, record(record(input.previous).providerSessionIdentity).grokDisableWebSearch, record(record(input.current).providerSessionIdentity).grokDisableWebSearch)) return false;
  if (canonicalJson(input.previous) === canonicalJson(input.current)) {
    return true;
  }
  if (
    input.execution.provider.kind !== "acpx" ||
    input.execution.interactionResponses.length === 0
  ) {
    return false;
  }

  const previousOuter = record(input.previous);
  const currentOuter = record(input.current);
  const previous = record(previousOuter.providerSessionIdentity);
  const current = record(currentOuter.providerSessionIdentity);
  if (previous.kind !== "acpx" || current.kind !== "acpx") return false;

  const stableFields = [
    "normalizedSessionId",
    "profileDigest",
    "workspaceDigest",
    "requestedModel",
    "effectiveModel",
    "permissionMode",
  ] as const;
  if (
    current.normalizedSessionId !== nativeSessionKey(input.execution) ||
    stableFields.some(
      (field) =>
        typeof previous[field] !== "string" ||
        previous[field] !== current[field],
    )
  ) {
    return false;
  }

  return (
    typeof previous.acpxRecordId === "string" &&
    typeof previous.backendSessionId === "string" &&
    typeof previous.agentSessionId === "string" &&
    typeof current.acpxRecordId === "string" &&
    typeof current.backendSessionId === "string" &&
    typeof current.agentSessionId === "string" &&
    previousOuter.providerSessionId === previous.acpxRecordId &&
    previousOuter.providerBackendSessionId === previous.backendSessionId &&
    currentOuter.providerSessionId === current.acpxRecordId &&
    currentOuter.providerBackendSessionId === current.backendSessionId
  );
}

export function digestBackupDirectory(directory: string): {
  sha256: string;
  bytes: number;
} {
  const hash = createHash("sha256");
  let bytes = 0;
  const visit = (current: string, relative: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    if (entries.length === 0) hash.update(`directory:${relative}\0`);
    for (const entry of entries) {
      const entryPath = resolve(current, entry.name);
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const stats = lstatSync(entryPath);
      if (entry.isDirectory()) {
        hash.update(`directory:${entryRelative}:${stats.mode & 0o777}\0`);
        visit(entryPath, entryRelative);
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink:${entryRelative}:${readlinkSync(entryPath)}\0`);
      } else if (entry.isFile()) {
        const contents = readFileSync(entryPath);
        bytes += contents.byteLength;
        hash.update(
          `file:${entryRelative}:${stats.mode & 0o777}:${contents.byteLength}\0`,
        );
        hash.update(contents);
      } else {
        throw new Error(
          `runner_harness_backup_unsupported_entry:${entryRelative}`,
        );
      }
    }
  };
  visit(directory, "");
  return { sha256: `sha256:${hash.digest("hex")}`, bytes };
}

// `digestBackupDirectory` for run paths: the same digest, streamed. A harness
// backup can hold large provider databases, and hashing it synchronously
// blocked every lease renewal for the whole read.
export async function digestBackupDirectoryStreamed(directory: string): Promise<{
  sha256: string;
  bytes: number;
}> {
  let hash = createHash("sha256");
  let bytes = 0;
  const visit = async (current: string, relative: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    if (entries.length === 0) hash.update(`directory:${relative}\0`);
    for (const entry of entries) {
      const entryPath = resolve(current, entry.name);
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const stats = await lstat(entryPath);
      if (entry.isDirectory()) {
        hash.update(`directory:${entryRelative}:${stats.mode & 0o777}\0`);
        await visit(entryPath, entryRelative);
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink:${entryRelative}:${await readlink(entryPath)}\0`);
      } else if (entry.isFile()) {
        // The record names the byte count before the contents. Stream with the
        // size from lstat; if the file changed size meanwhile, hash the bytes
        // actually read, exactly as the synchronous digest would.
        const before = hash.copy();
        const header = (size: number) => `file:${entryRelative}:${stats.mode & 0o777}:${size}\0`;
        hash.update(header(stats.size));
        let fileBytes = 0;
        for await (const chunk of createReadStream(entryPath)) {
          fileBytes += (chunk as Buffer).byteLength;
          hash.update(chunk as Buffer);
        }
        if (fileBytes !== stats.size) {
          const contents = await readFile(entryPath);
          hash = before;
          hash.update(header(contents.byteLength));
          hash.update(contents);
          fileBytes = contents.byteLength;
        }
        bytes += fileBytes;
      } else {
        throw new Error(
          `runner_harness_backup_unsupported_entry:${entryRelative}`,
        );
      }
    }
  };
  await visit(directory, "");
  return { sha256: `sha256:${hash.digest("hex")}`, bytes };
}

export function harnessBackupRoot(root: string): string {
  return resolve(root, "failover-backups");
}

export const interruptedStartDownloadLimits = { idleMs: 60_000, totalMs: 13 * 60_000 };

export async function restoreInterruptedStartHarness(input: {
  db: Db; execution: NativeExecutionInput; onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}, root: string, options: { replaceLocal?: boolean } = {}): Promise<void> {
  try {
    await restoreDurableHarnessForExecution(input.db, input.execution, root, { ...interruptedStartDownloadLimits, ...options });
  } catch (error) {
    if (nativeSessionStartups.get(input.execution.binding.runId)?.providerPackSourceAbort.signal.aborted) throw error;
    await input.onLog?.("stderr", "[paperclip-runner] The saved session could not be loaded in time after the restart; a new run continues the task.\n");
    throw new Error("runner_harness_state_mismatch: resumed_unavailable", { cause: error });
  }
}

export async function restoreDurableHarnessForExecution(db: Db, execution: NativeExecutionInput, root: string,
  limits: { idleMs: number; totalMs?: number; replaceLocal?: boolean } = { idleMs: NATIVE_HARNESS_DOWNLOAD_IDLE_TIMEOUT_MS }) {
  const storage = durableNativeHarnessStorage();
  if (!storage) return;
  // Stop or lease loss during startup aborts this source, including before this
  // restore begins. Only a completed startup's signal is not reused.
  const startupSignal = nativeSessionStartups.get(execution.binding.runId)?.providerPackSourceAbort.signal;
  const completed = startupSignal?.aborted && startupSignal.reason instanceof Error
    && startupSignal.reason.message === "native_execution_startup_completed";
  const stop = completed ? undefined : startupSignal;
  await restoreDurableNativeHarnessBackup({ db, storage, companyId: execution.binding.companyId,
    scopeDigest: createHash("sha256").update(nativeSessionScopeKey(execution)).digest("hex"),
    backupRoot: harnessBackupRoot(root), signal: stop,
    downloadIdleTimeoutMs: limits.idleMs, restoreMaxMs: limits.totalMs, replaceLocal: limits.replaceLocal,
    onRestored: timings => logger.info({ runId: execution.binding.runId, provider: execution.provider.kind, ...timings },
      "Native harness backup downloaded") });
}

export async function recordedSessionProviderArtifacts(db: Db, execution: NativeExecutionInput,
  runId: string): Promise<NativeProviderArtifactReceipt | undefined> {
  const [run] = await db.select({ runnerProfileJson: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, execution.binding.companyId),
    eq(heartbeatRuns.agentId, execution.binding.agentId), eq(heartbeatRuns.nativeSessionId, nativeSessionKey(execution)))).limit(1);
  const receipt = run?.runnerProfileJson?.nativeProviderArtifacts as NativeProviderArtifactReceipt | undefined;
  return receipt?.schema === "paperclip.native-provider-artifacts.v1" ? receipt : undefined;
}

export function harnessBackupCandidates(root: string): string[] {
  const backupRoot = harnessBackupRoot(root);
  return [resolve(backupRoot, "current"), resolve(backupRoot, "previous")];
}

export type VerifiedHarnessBackup = {
  root: string;
  manifest: NativeHarnessBackupManifest;
  bytes: number;
};

export function shouldRestoreNativeHarnessBackupIntoSandbox(input: {
  acquisitionOutcome: "created" | "resumed" | "replacement" | null;
  reusableLeaseConfigured: boolean | null | undefined;
  backupAvailable: boolean;
  migratedSessionContinuation?: boolean;
  retiredSourceContinuation?: boolean;
}): boolean {
  return (
    input.acquisitionOutcome === "created" &&
    (input.reusableLeaseConfigured === false || input.migratedSessionContinuation === true
      || input.retiredSourceContinuation === true) &&
    input.backupAvailable
  );
}

export function compatibleNativeHarnessBackupManifests(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): Array<{ root: string; manifest: NativeHarnessBackupManifest }> {
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const expectedNames = profile.directories
    .map((directory) => directory.name)
    .sort();
  const compatible: Array<{
    root: string;
    manifest: NativeHarnessBackupManifest;
  }> = [];
  for (const candidateRoot of harnessBackupCandidates(input.root)) {
    const manifestPath = resolve(candidateRoot, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    let manifest: NativeHarnessBackupManifest;
    try {
      manifest = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ) as NativeHarnessBackupManifest;
    } catch {
      continue;
    }
    if (
      manifest.schema !== "paperclip.native-harness-backup.v1" ||
      manifest.normalizedSessionId !== nativeSessionKey(input.execution) ||
      manifest.runnerInstanceId !== input.runnerInstanceId ||
      manifest.providerKind !== profile.providerKind ||
      manifest.driverKind !== profile.driverKind ||
      manifest.environmentFingerprint !==
        nativeHarnessEnvironmentFingerprint(input.execution) ||
      manifest.runnerContractVersion !== RUNNERD_BINARY_CONTRACT_VERSION ||
      !providerSessionIdentityIsPresent(manifest.providerSessionIdentity) ||
      !Array.isArray(manifest.directories)
    )
      continue;
    const manifestNames = manifest.directories
      .map((directory) => directory.name)
      .sort();
    if (canonicalJson(expectedNames) !== canonicalJson(manifestNames)) continue;
    compatible.push({ root: candidateRoot, manifest });
  }
  return compatible;
}

export type NativeHarnessBackupManifestInput = {
  backupRoot: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
  providerSessionIdentity: unknown;
  sourceProviderLeaseId: string;
  completedAt?: string;
};

export function buildNativeHarnessBackupManifest(input: NativeHarnessBackupManifestInput): NativeHarnessBackupManifest {
  if (!providerSessionIdentityIsPresent(input.providerSessionIdentity)) {
    throw new Error("runner_harness_state_mismatch: backup_provider_identity_missing");
  }
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const directories = profile.directories.map((directory) => {
    const path = resolve(input.backupRoot, directory.name);
    if (!existsSync(path)) throw new Error("runner_harness_state_mismatch: backup_directory_missing");
    return { name: directory.name, ...digestBackupDirectory(path) };
  });
  return nativeHarnessBackupManifest(input, profile, directories);
}

/** `buildNativeHarnessBackupManifest` for run paths: the backup is hashed by streaming. */
export async function buildNativeHarnessBackupManifestStreamed(
  input: NativeHarnessBackupManifestInput,
): Promise<NativeHarnessBackupManifest> {
  if (!providerSessionIdentityIsPresent(input.providerSessionIdentity)) {
    throw new Error("runner_harness_state_mismatch: backup_provider_identity_missing");
  }
  const profile = resolveNativeHarnessPersistenceProfile(input.execution);
  const directories: NativeHarnessBackupManifest["directories"] = [];
  for (const directory of profile.directories) {
    const path = resolve(input.backupRoot, directory.name);
    if (!existsSync(path)) throw new Error("runner_harness_state_mismatch: backup_directory_missing");
    directories.push({ name: directory.name, ...await digestBackupDirectoryStreamed(path) });
  }
  return nativeHarnessBackupManifest(input, profile, directories);
}

export function nativeHarnessBackupManifest(
  input: NativeHarnessBackupManifestInput,
  profile: ReturnType<typeof resolveNativeHarnessPersistenceProfile>,
  directories: NativeHarnessBackupManifest["directories"],
): NativeHarnessBackupManifest {
  return {
    schema: "paperclip.native-harness-backup.v1",
    normalizedSessionId: nativeSessionKey(input.execution),
    runnerInstanceId: input.runnerInstanceId,
    providerKind: profile.providerKind,
    driverKind: profile.driverKind,
    providerSessionIdentity: input.providerSessionIdentity,
    sourceProviderLeaseId: input.sourceProviderLeaseId,
    environmentFingerprint: nativeHarnessEnvironmentFingerprint(
      input.execution,
    ),
    runnerContractVersion: RUNNERD_BINARY_CONTRACT_VERSION,
    directories,
    completedAt: input.completedAt ?? new Date().toISOString(),
  };
}

/** `verifyNativeHarnessBackup` for run paths: the same checks, streamed. */
export async function verifyNativeHarnessBackupStreamed(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): Promise<VerifiedHarnessBackup | null> {
  for (const {
    root: candidateRoot,
    manifest,
  } of compatibleNativeHarnessBackupManifests(input)) {
    let bytes = 0;
    let valid = true;
    for (const declared of manifest.directories) {
      const directoryPath = resolve(candidateRoot, declared.name);
      if (!existsSync(directoryPath)) {
        valid = false;
        break;
      }
      try {
        const digest = await digestBackupDirectoryStreamed(directoryPath);
        if (
          digest.sha256 !== declared.sha256 ||
          digest.bytes !== declared.bytes
        ) {
          valid = false;
          break;
        }
        bytes += digest.bytes;
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) return { root: candidateRoot, manifest, bytes };
  }
  return null;
}

export function verifyNativeHarnessBackup(input: {
  root: string;
  execution: NativeExecutionInput;
  runnerInstanceId: string;
}): VerifiedHarnessBackup | null {
  for (const {
    root: candidateRoot,
    manifest,
  } of compatibleNativeHarnessBackupManifests(input)) {
    let bytes = 0;
    let valid = true;
    for (const declared of manifest.directories) {
      const directoryPath = resolve(candidateRoot, declared.name);
      if (!existsSync(directoryPath)) {
        valid = false;
        break;
      }
      try {
        const digest = digestBackupDirectory(directoryPath);
        if (
          digest.sha256 !== declared.sha256 ||
          digest.bytes !== declared.bytes
        ) {
          valid = false;
          break;
        }
        bytes += digest.bytes;
      } catch {
        valid = false;
        break;
      }
    }
    if (valid) return { root: candidateRoot, manifest, bytes };
  }
  return null;
}

export function nativeHarnessBackupCursorConflict(input: {
  backupRoot: string;
  stateRoot: string;
  controllerState?: { schema: string; identity: { runnerInstanceId: string }; ackedSourceSeq: number };
}): string | null {
  const read = (path: string, maxBytes: number) => {
    try {
      return existsSync(path)
        ? record(JSON.parse(readBoundedNativeFile(path, maxBytes, "runner_durable_identity_too_large").toString("utf8")))
        : null;
    } catch {
      return null;
    }
  };
  const control = input.controllerState ?? read(resolve(input.stateRoot, "control-plane", "control-plane-state.json"),
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES);
  if (!control || !RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(control.schema))) return null;
  const runner = read(resolve(input.backupRoot, "runner", "runner-state.json"), NATIVE_RUNNER_STATE_MAX_BYTES);
  if (!runner) return null;
  const acked = control.ackedSourceSeq;
  const next = runner.nextSourceSeq;
  if (!Number.isSafeInteger(acked) || !Number.isSafeInteger(next) || (next as number) < 1 ||
      record(control.identity).runnerInstanceId !== runner.runnerInstanceId) return null;
  const produced = (next as number) - 1;
  return (acked as number) > produced
    ? `native_event_replay_conflict: failover backup is behind the controller cursor (backup produced ${produced}, controller acknowledged ${acked as number})`
    : null;
}

export function nativeSessionCheckpointDirectory(): string {
  const directory = resolve(
    resolvePaperclipInstanceRoot(),
    "runtime",
    "paperclip-runner",
    "sessions",
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

export function nativeSessionCheckpointPath(execution: NativeExecutionInput): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(nativeSessionScopeKey(execution))
      .digest("hex")}.json`,
  );
}

export function legacyCompanyNativeSessionCheckpointPath(
  execution: NativeExecutionInput,
): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(legacyCompanyNativeSessionScopeKey(execution))
      .digest("hex")}.json`,
  );
}

export function legacyNativeSessionCheckpointPath(
  execution: NativeExecutionInput,
): string {
  return resolve(
    nativeSessionCheckpointDirectory(),
    `${createHash("sha256")
      .update(nativeSessionKey(execution))
      .digest("hex")}.json`,
  );
}

export const RELEASED_SOURCE_KEYS = ["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"] as const;

export function releasedDurableIdentity(identity: Record<string, unknown> | null): DurableRecoveryIdentity | undefined {
  if (!identity || RELEASED_SOURCE_KEYS.some(key => typeof identity[key] !== "string" || !identity[key])) return undefined;
  const field = (key: typeof RELEASED_SOURCE_KEYS[number]) => identity[key] as string;
  return { runnerInstanceId: field("runnerInstanceId"), environmentLeaseId: field("environmentLeaseId"), runId: field("runId"),
    normalizedSessionId: field("normalizedSessionId"), turnId: field("turnId"), itemId: field("itemId") };
}

export function releasedWarmSource(input: Parameters<typeof executePaperclipNativeSession>[0], taskId: string | null): DurableRecoveryIdentity {
  const target = input.runnerExecutionTarget;
  const source = releasedDurableIdentity(readRunnerdDurableIdentity(scopedRunnerdStateRoot(input.execution)));
  if (!source || target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask
    || taskId !== target.sandboxLeaseAcquisition?.providerLeaseId) {
    throw new Error("native_session_released_owner_scope_mismatch");
  }
  return source;
}

export function writeWarmNativeEnvelope(execution: NativeExecutionInput, envelope: Record<string, unknown>): void {
  const path = nativeSessionCheckpointPath(execution);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

export function persistWarmNativeCheckpoint(
  execution: NativeExecutionInput,
  configDigest: string,
  snapshot: PersistedNativeSession,
  processConfigDigest?: string,
): void {
  writeWarmNativeEnvelope(execution, {
    schema: "paperclip.native-session-supervisor.v1", configDigest, processConfigDigest,
    updatedAt: new Date().toISOString(), snapshot,
  });
}

export function needsCoreGitHubAccess(input: Pick<Parameters<typeof executePaperclipNativeSession>[0], "managedGitHub" | "runnerExecutionTarget">): boolean {
  const target = input.runnerExecutionTarget;
  return Boolean(input.managedGitHub && !(target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask));
}

export function pluginTaskConfiguredEnvironment(environment: NodeJS.ProcessEnv | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(configuredEnvironment(environment)).flatMap(([key, value]) =>
    key !== CONFIGURED_ENVIRONMENT_KEYS && typeof value === "string" ? [[key, value]] : []));
}

export function nativeProcessReuseKey(input: Parameters<typeof executePaperclipNativeSession>[0]): string | undefined {
  const environment = input.runnerEnvironment;
  if (!input.managedGitHub && environment?.PAPERCLIP_GITHUB_BROKER_TOKEN) return undefined;
  const schema = "paperclip.native-process-reuse.v2";
  const providerCredentials = PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS.flatMap((key: any) => environment?.[key] ? [[key, environment[key]]] : []);
  return nativeSha256({
    schema,
    environment: configuredEnvironment(environment),
    providerCredentials: createHmac("sha256", `${schema}:${nativeSessionScopeKey(input.execution)}`)
      .update(canonicalNativeJson(providerCredentials)).digest("hex"),
    managedAiCredentialIdentity: input.managedAiCredentialIdentity ?? null,
    observabilityCompatibilityKey: input.observability?.compatibilityKey ?? null,
    githubAuthenticationMode: environment?.PAPERCLIP_GITHUB_AUTH_MODE ?? null,
    networkAccess: environment?.PAPERCLIP_RUNNER_NETWORK_ACCESS === "enabled",
    coreGitHubAccess: needsCoreGitHubAccess(input),
    instructionRoot: input.instructionWorkingCopy?.root ?? null,
  });
}

export function canReuseNativeProcess(input: Parameters<typeof executePaperclipNativeSession>[0], processConfigDigest: unknown): boolean {
  return input.refreshTools !== true && typeof processConfigDigest === "string" && processConfigDigest === nativeProcessReuseKey(input);
}

/**
 * Rebinds a committed predecessor warm checkpoint to the next execution run,
 * preserving its provider session identity while clearing per-run turn/terminal state.
 */
export function rebindWarmNativeCheckpointForExecution(
  checkpoint: PersistedNativeSession,
  execution: NativeExecutionInput,
): PersistedNativeSession {
  return {
    ...checkpoint,
    identity: {
      runId: execution.binding.runId,
      sessionId: nativeSessionKey(execution),
      companyId: execution.binding.companyId,
      issueId: execution.binding.issueId,
      agentId: execution.binding.agentId,
    },
    // A warm provider can be rebound only after the previous run settled.
    // Its provider identity survives, but run-scoped turn, result, and
    // request authority must not cross into the new heartbeat run.
    semanticResult: null,
    terminal: null,
    activeTurnId: null,
    terminalTurns: [],
    pendingRuntimeRequests: [],
    dispositionOnlyRecoveryConsumed: false,
    dispositionOnlyRecoveryTurnId: null,
    governedWait: undefined,
    ...(checkpoint.codexUsageBaseline
      ? { codexUsageBaseline: codexUsageBaselineForNextRun(checkpoint.codexUsageBaseline) }
      : {}),
  };
}

export function loadWarmNativeCheckpoint(
  execution: NativeExecutionInput,
  configDigest: string,
  options: {
    executionTargetKind: NativeToolExecutionTargetKind;
    installableRoutinesEnabled?: boolean;
    codeModeEnabled: boolean;
    interactiveDecisionViewsEnabled?: boolean;
    requireSettledPredecessor?: boolean;
  },
): PersistedNativeSession | null {
  const scopedPath = nativeSessionCheckpointPath(execution);
  const path = [
    scopedPath,
    legacyCompanyNativeSessionCheckpointPath(execution),
    legacyNativeSessionCheckpointPath(execution),
  ].find((candidate) => existsSync(candidate));
  if (!path) return null;
  const envelope = JSON.parse(
    readBoundedNativeFile(
      path,
      NATIVE_WARM_CHECKPOINT_MAX_BYTES,
      "native_session_supervisor_checkpoint_too_large",
    ).toString("utf8"),
  ) as {
    schema?: string;
    configDigest?: string;
    snapshot?: PersistedNativeSession;
  };
  if (
    envelope.schema !== "paperclip.native-session-supervisor.v1" ||
    !envelope.snapshot
  ) {
    throw new Error("native_session_supervisor_checkpoint_mismatch");
  }
  const persistedIdentity = record(envelope.snapshot.identity);
  if (
    persistedIdentity.sessionId !== nativeSessionKey(execution) ||
    persistedIdentity.companyId !== execution.binding.companyId ||
    persistedIdentity.agentId !== execution.binding.agentId
  ) {
    throw new Error("native_session_supervisor_checkpoint_mismatch");
  }
  // Upgrade old projectless checkpoints using their validated prior run id.
  // Every provider/model/runtime-context/permission field must still match;
  // only the old per-run workspace placeholder is normalized away.
  const legacyDigest =
    execution.binding.executionWorkspaceId === execution.binding.runId &&
    typeof persistedIdentity.runId === "string"
      ? nativeSessionConfigDigest(execution, {
          executionTargetKind: options.executionTargetKind,
          installableRoutinesEnabled: options.installableRoutinesEnabled,
          codeModeEnabled: options.codeModeEnabled,
          interactiveDecisionViewsEnabled: options.interactiveDecisionViewsEnabled,
          legacyProjectlessRunId: persistedIdentity.runId,
        })
      : null;
  if (
    envelope.configDigest !== configDigest &&
    envelope.configDigest !== legacyDigest
  ) {
    return null;
  }
  const sameRunRecovery =
    persistedIdentity.runId === execution.binding.runId &&
    persistedIdentity.issueId === execution.binding.issueId;
  // Check original predecessor state before rebinding clears turn and pending-request fields.
  if (
    options.requireSettledPredecessor &&
    !sameRunRecovery &&
    (envelope.snapshot.activeTurnId !== null ||
      !Array.isArray(envelope.snapshot.pendingRuntimeRequests) ||
      envelope.snapshot.pendingRuntimeRequests.length !== 0)
  ) {
    throw new Error("runner_state_identity_mismatch: plugin_checkpoint_recovery_unproven: checkpoint_unsettled");
  }
  const resumed = sameRunRecovery
    ? structuredClone(envelope.snapshot)
    : rebindWarmNativeCheckpointForExecution(envelope.snapshot, execution);
  if (path !== scopedPath || envelope.configDigest !== configDigest) {
    // Upgrade the validated checkpoint atomically. When moving from a legacy
    // path, retain that file so an interrupted migration remains replayable.
    persistWarmNativeCheckpoint(execution, configDigest, resumed);
  }
  return resumed;
}

/**
 * Resolves and validates a settled predecessor's warm checkpoint when a stopped
 * remote plugin task was replaced before checkpoint loading (such as tool refresh).
 */
export async function resolveReplacementWarmCheckpoint(input: {
  db: Db;
  execution: NativeExecutionInput;
  toolRefreshOnResume?: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled: boolean;
  interactiveDecisionViewsEnabled?: boolean;
}): Promise<{ checkpoint: PersistedNativeSession | null; refusal: string | null }> {
  const replacementRoot = scopedRunnerdStateRoot(input.execution);
  const priorIdentity = readRunnerdDurableIdentity(replacementRoot);
  if (
    !durableIdentityMatchesSession(priorIdentity, input.execution) ||
    priorIdentity.runId === input.execution.binding.runId
  ) {
    return { checkpoint: null, refusal: null };
  }
  const [[priorRun], [priorOwner]] = await Promise.all([
    input.db
      .select({
        status: heartbeatRuns.status,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, priorIdentity.runId),
        eq(heartbeatRuns.companyId, input.execution.binding.companyId),
        eq(heartbeatRuns.agentId, input.execution.binding.agentId),
        eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId),
      ))
      .limit(1),
    input.db
      .select({
        phase: nativeRunFinalizations.phase,
        resultId: nativeRunFinalizations.resultId,
        leaseOwner: nativeRunFinalizations.leaseOwner,
        controllerPid: nativeRunFinalizations.controllerPid,
        controllerProcessStartedAt: nativeRunFinalizations.controllerProcessStartedAt,
        controllerBootId: nativeRunFinalizations.controllerBootId,
      })
      .from(nativeRunFinalizations)
      .where(and(
        eq(nativeRunFinalizations.runId, priorIdentity.runId),
        eq(nativeRunFinalizations.companyId, input.execution.binding.companyId),
        eq(nativeRunFinalizations.issueId, input.execution.binding.issueId),
      ))
      .limit(1),
  ]);
  let controlSettled = false;
  try {
    const control = record(JSON.parse(readBoundedNativeFile(
      resolve(replacementRoot, "control-plane", "control-plane-state.json"),
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
      "runner_durable_identity_too_large",
    ).toString("utf8")));
    controlSettled = isSettledRemoteWarmControlState(control, priorIdentity);
  } catch {
    controlSettled = false;
  }
  if (!controlSettled) return { checkpoint: null, refusal: "journal_not_settled" };
  if (
    priorRun?.status !== "succeeded" ||
    priorOwner?.phase !== "committed" ||
    priorOwner.leaseOwner ||
    !priorOwner.resultId ||
    !priorOwner.controllerPid ||
    !priorOwner.controllerProcessStartedAt ||
    !priorOwner.controllerBootId
  ) {
    return { checkpoint: null, refusal: "owner_unsettled" };
  }
  const previousProfile = priorRun.runnerProfileJson ?? undefined;
  const previous = parseNativeExecutionInput(previousProfile?.nativeExecutionInput);
  const recordedFingerprint = recordedToolContractFingerprintFromProfile(previousProfile);
  if (
    previous.binding.runId !== priorIdentity.runId ||
    !matchesRemoteWarmExecution(previous, input.execution, {
      toolRefreshOnResume: input.toolRefreshOnResume,
      installableRoutinesEnabled: input.installableRoutinesEnabled,
      codeModeEnabled: input.codeModeEnabled,
      interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled,
      recordedPreviousToolContractFingerprint: recordedFingerprint,
    })
  ) {
    return { checkpoint: null, refusal: null };
  }
  const previousCheckpoint = loadWarmNativeCheckpoint(
    previous,
    nativeSessionConfigDigest(previous, {
      executionTargetKind: "remote",
      installableRoutinesEnabled: input.installableRoutinesEnabled,
      codeModeEnabled: input.codeModeEnabled,
      interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled,
      recordedToolContractFingerprint: recordedFingerprint,
    }),
    {
      executionTargetKind: "remote",
      installableRoutinesEnabled: input.installableRoutinesEnabled,
      codeModeEnabled: input.codeModeEnabled,
      interactiveDecisionViewsEnabled: input.interactiveDecisionViewsEnabled,
    },
  );
  if (!previousCheckpoint) return { checkpoint: null, refusal: null };
  if (
    previousCheckpoint.identity.runId !== priorIdentity.runId ||
    previousCheckpoint.identity.companyId !== input.execution.binding.companyId ||
    previousCheckpoint.identity.issueId !== input.execution.binding.issueId ||
    previousCheckpoint.identity.agentId !== input.execution.binding.agentId ||
    previousCheckpoint.identity.sessionId !== priorIdentity.normalizedSessionId ||
    previousCheckpoint.driverKind !== previous.session.driverKind ||
    !previousCheckpoint.providerSessionId ||
    previousCheckpoint.activeTurnId !== null ||
    !Array.isArray(previousCheckpoint.pendingRuntimeRequests) ||
    previousCheckpoint.pendingRuntimeRequests.length !== 0
  ) {
    return { checkpoint: null, refusal: "checkpoint_unsettled" };
  }
  return {
    checkpoint: rebindWarmNativeCheckpointForExecution(previousCheckpoint, input.execution),
    refusal: null,
  };
}

export function providerSessionReplaceableAfterStateLoss(
  checkpoint: Pick<PersistedNativeSession, "goal">,
  execution: Pick<NativeExecutionInput, "provider">,
): boolean {
  if (antigravityForcesSameSessionRecovery(execution.provider)) return false;
  return checkpoint.goal == null || checkpoint.goal.status === "complete";
}

export async function releaseWarmNativeSession(
  sessionId: string,
  ownerToken: symbol,
  idleTimeoutMs: number,
  failed: boolean,
): Promise<void> {
  const entry = warmNativeSessions.get(sessionId);
  // A late completion or cleanup callback from an older execution must never
  // release a replacement that has since claimed the same logical session.
  if (!entry || entry.ownerToken !== ownerToken) return;
  entry.busy = false;
  entry.lastActivityAt = new Date().toISOString();
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  if (failed || entry.closeOnReleaseReason !== undefined) {
    const requireCleanClose = entry.closeOnReleaseReason !== undefined;
    entry.closeOnReleaseReason ??= "warm native session failed";
    entry.busy = true;
    try {
      await closeWarmNativeSession(entry, entry.closeOnReleaseReason);
      forgetWarmNativeSession(sessionId, entry);
    } catch (error) {
      if (error instanceof AgentDirectoryOperationBusyError) {
        armWarmNativeSessionIdleTimer(sessionId, entry, agentDirectoryBusyRetryDelayMs());
        return;
      }
      if (requireCleanClose) throw error;
    } finally { entry.busy = false; }
    return;
  }
  armWarmNativeSessionIdleTimer(sessionId, entry, warmIdleCloseDelay(idleTimeoutMs));
}

export function armWarmNativeSessionIdleTimer(
  sessionId: string,
  entry: WarmNativeSession,
  idleTimeoutMs: number,
): void {
  entry.idleTimer = setTimeout(() => {
    const current = warmNativeSessions.get(sessionId);
    if (current !== entry || current.busy) return;
    if (current.preparingRunId || executingRunnerdSessionScopes.has(sessionId)) {
      // A continuation has reserved this scope and is still preparing. It
      // verifies this idle owner as the prior run's authority; suspending it
      // underneath that check makes the ready state look indeterminate.
      armWarmNativeSessionIdleTimer(sessionId, current, idleTimeoutMs);
      return;
    }
    current.busy = true;
    const released = current.released === true;
    if (!released) current.closeOnReleaseReason = "warm native session idle timeout";
    const closing = (released ? detachReleasedWarmNativeSession(current) : closeWarmNativeSession(current, current.closeOnReleaseReason!))
      .then(() => { forgetWarmNativeSession(sessionId, current); })
      .catch(error => {
        if (released) current.closeOnReleaseReason = "released Runner local detach is unconfirmed";
        if (!released && error instanceof AgentDirectoryOperationBusyError) {
          armWarmNativeSessionIdleTimer(sessionId, current, agentDirectoryBusyRetryDelayMs());
          return;
        }
        logger.warn({ runId: current.runId, issueId: current.issueId, environmentId: current.environmentId,
          providerLeaseId: current.providerLeaseId ?? null, closeFailure: describeWarmCloseFailure(error),
          closeAttempt: (current.idleCloseRetries ?? 0) + 1 },
        released ? "idle warm native session detach failed" : "idle warm native session close failed");
        if (released) return;
        return warmCloseFailureProvesOwnerGone(current, error).then(gone => {
          if (gone) {
            logger.warn({ runId: current.runId, issueId: current.issueId, environmentId: current.environmentId,
              providerLeaseId: current.providerLeaseId ?? null },
            "warm native session's Runner or sandbox is gone; released its owner");
            forgetWarmNativeSession(sessionId, current);
            return;
          }
          armWarmIdleCloseRetry(sessionId, current);
        });
      })
      .finally(() => {
        current.busy = false;
        if (closingWarmNativeSessions.get(sessionId) === closing) closingWarmNativeSessions.delete(sessionId);
        releaseIdleSessionToolAuthority(sessionId);
      });
    // Admission waits for this checkpoint like a restart sweep's close.
    closingWarmNativeSessions.set(sessionId, closing);
  }, idleTimeoutMs);
  entry.idleTimer.unref();
}
