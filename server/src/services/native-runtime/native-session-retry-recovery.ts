import { withReleasedNativeRunProcess } from "../native-local-process-stop.js";
import { closeSync, lstatSync, opendirSync, readSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { inspectWarmRunTransition, parseNativeExecutionInput, readRunnerdArtifactBinding } from "../../vendor/paperclip-runner/index.js";
import { type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { nativeSha256 } from "./canonical.js";
import { resolvePaperclipRunnerBinary } from "./native-codex-runner.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { currentNativeControllerIdentity, type NativeRestartRecoveryClaim } from "./native-restart-recovery.js";
import { CLEANUP_ACTIVATION_FILE, NATIVE_CONTROL_PLANE_STATE_MAX_BYTES, NATIVE_RUNNER_STATE_MAX_BYTES, RUNNERD_STATE_SCHEMA, TERMINAL_HEARTBEAT_RUN_STATUSES, assertCleanupActivationCommitted, assertRetainedNativeSourceArchiveSettled, cleanupProcessAbsent, cleanupStateSnapshot, durableIdentityMatchesExecution, durableIdentityMatchesSession, executingRunnerdSessionScopes, initializingSessionToolAuthorities, isSafeNativeStateDirectory, legacyCompanyRunnerdStateRoot, legacyRunnerdStateRoot, nativeSessionKey, nativeSessionScopeKey, providerSessionIdentityFromDurableProviderState, readBoundedNativeFile, readRunnerdDurableIdentity, record, runnerProviderStateFilename, runnerdAuthorityLifecycle, runnerdAuthorityLifecycleWithVerifiedBackup, runnerdStateBase, scopedRunnerdStateRoot, verifyNativeHarnessBackup, warmNativeSessions } from "./native-session-executor.js";
import type { PriorRunnerdStateVerification, RunnerdDurableIdentity } from "./native-session-executor.js";

export function nativeFailedRunRetryStateIsSafe(input: {
  execution: unknown;
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  nativeSessionId: string;
  runnerInstanceId: string;
  providerSessionId: string | null;
  providerBackendSessionId: string | null;
  processPid: number | null;
  processGroupId: number | null;
  recoveryMode: "bootstrap_retry" | "exact_checkpoint_resume";
  allowVerifiedBackup: boolean;
}): boolean {
  try {
    const execution = parseNativeExecutionInput(input.execution);
    if (
      execution.binding.companyId !== input.companyId ||
      execution.binding.issueId !== input.issueId ||
      execution.binding.agentId !== input.agentId ||
      execution.binding.runId !== input.runId ||
      nativeSessionKey(execution) !== input.nativeSessionId ||
      !input.runnerInstanceId
    )
      return false;
    const scope = nativeSessionScopeKey(execution);
    if (
      executingRunnerdSessionScopes.has(scope) ||
      initializingSessionToolAuthorities.has(scope) ||
      warmNativeSessions.has(scope)
    )
      return false;
    for (const [id, group] of [
      [input.processPid, false],
      [input.processGroupId, true],
    ] as const) {
      if (id === null) continue;
      if (!Number.isSafeInteger(id) || id <= 0) return false;
      try {
        process.kill(group ? -id : id, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
      }
    }
    const root = scopedRunnerdStateRoot(execution);
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      if (
        input.recoveryMode !== "bootstrap_retry" ||
        lstatSync(legacyRunnerdStateRoot(execution), {
          throwIfNoEntry: false,
        }) ||
        lstatSync(legacyCompanyRunnerdStateRoot(execution), {
          throwIfNoEntry: false,
        })
      )
        return false;
      // A missing root after quarantine is not proof of a clean bootstrap.
      const quarantine = resolve(runnerdStateBase(), "quarantine");
      if (lstatSync(quarantine, { throwIfNoEntry: false })) {
        if (!isSafeNativeStateDirectory(quarantine)) return false;
        const directory = opendirSync(quarantine);
        try {
          const prefixes = [
            root,
            legacyRunnerdStateRoot(execution),
            legacyCompanyRunnerdStateRoot(execution),
          ].map((path) => `${basename(path)}.`);
          for (let count = 0; ; count++) {
            const entry = directory.readSync();
            if (!entry) break;
            if (
              count >= 4096 ||
              prefixes.some((prefix) => entry.name.startsWith(prefix))
            )
              return false;
          }
        } finally {
          directory.closeSync();
        }
      }
      return true;
    }
    const identity = readRunnerdDurableIdentity(root);
    if (
      !durableIdentityMatchesSession(identity, execution) ||
      !durableIdentityMatchesExecution(identity, execution) ||
      identity.runnerInstanceId !== input.runnerInstanceId
    )
      return false;
    let stateRoot = root;
    const direct = runnerdAuthorityLifecycle(root, identity);
    if (direct === "absent" && input.allowVerifiedBackup) {
      const backup = verifyNativeHarnessBackup({
        root,
        execution,
        runnerInstanceId: input.runnerInstanceId,
      });
      if (!backup) return false;
      stateRoot = backup.root;
    }
    if (runnerdAuthorityLifecycle(stateRoot, identity) !== "suspended")
      return false;
    const runnerState = record(
      JSON.parse(
        readBoundedNativeFile(
          resolve(stateRoot, "runner", "runner-state.json"),
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      runnerState.schema !== RUNNERD_STATE_SCHEMA ||
      runnerState.lifecycle !== "suspended" ||
      runnerState.runId !== identity.runId ||
      runnerState.runnerInstanceId !== identity.runnerInstanceId ||
      runnerState.normalizedSessionId !== identity.normalizedSessionId ||
      runnerState.environmentLeaseId !== identity.environmentLeaseId ||
      !Array.isArray(runnerState.outbox) ||
      runnerState.outbox.length !== 0
    )
      return false;
    const providerFile = resolve(
      stateRoot,
      "runner",
      runnerProviderStateFilename(execution),
    );
    if (input.recoveryMode === "bootstrap_retry") return false;
    const providerState = record(
      JSON.parse(
        readBoundedNativeFile(
          providerFile,
          NATIVE_RUNNER_STATE_MAX_BYTES,
          "runner_provider_state_too_large",
        ).toString("utf8"),
      ),
    );
    if (
      !Array.isArray(providerState.pendingEvents) ||
      providerState.pendingEvents.length !== 0 ||
      !Array.isArray(providerState.queuedEvents) ||
      providerState.queuedEvents.length !== 0 ||
      Object.keys(record(record(providerState.toolBridge).pending)).length !==
        0 ||
      providerState.activeProviderResultFingerprint != null
    )
      return false;
    const providerIdentity = providerSessionIdentityFromDurableProviderState({
      execution,
      providerState,
    });
    return (
      !!input.providerSessionId &&
      providerIdentity.providerSessionId === input.providerSessionId &&
      providerIdentity.providerBackendSessionId ===
        input.providerBackendSessionId
    );
  } catch {
    return false;
  }
}

/** Physical half of retrying a request rejected before provider admission.
 * The caller separately proves the failed receipt/coordinator has no native
 * events or result and selects exactly one committed cleanup owner. */
export function nativePreProviderRetryAfterCleanupStateIsSafe(input: {
  failedExecution: unknown;
  retiredExecution: unknown;
  companyId: string;
  issueId: string;
  agentId: string;
  failedRunId: string;
  retiredRunId: string;
  nativeSessionId: string;
  runnerInstanceId: string;
  providerSessionId: string;
  providerBackendSessionId: string | null;
  processPid: number;
  processGroupId: number;
  receipt: Record<string, unknown>;
}): boolean {
  try {
    const failed = parseNativeExecutionInput(input.failedExecution);
    const retired = parseNativeExecutionInput(input.retiredExecution);
    if (
      input.failedRunId === input.retiredRunId ||
      failed.binding.runId !== input.failedRunId ||
      retired.binding.runId !== input.retiredRunId ||
      failed.binding.companyId !== input.companyId ||
      failed.binding.issueId !== input.issueId ||
      failed.binding.agentId !== input.agentId ||
      nativeSessionScopeKey(failed) !== nativeSessionScopeKey(retired) ||
      input.receipt.kind !== "native_cleanup_maintenance" ||
      input.receipt.version !== 1 ||
      input.receipt.phase !== "settled" ||
      input.receipt.nativeSessionId !== input.nativeSessionId ||
      input.receipt.runnerInstanceId !== input.runnerInstanceId ||
      input.receipt.providerSessionId !== input.providerSessionId ||
      typeof input.receipt.requestId !== "string" ||
      input.receipt.requestId.length === 0 ||
      typeof input.receipt.sourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.receipt.sourceFingerprint) ||
      typeof input.receipt.settledFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.receipt.settledFingerprint) ||
      !nativeFailedRunRetryStateIsSafe({
        execution: retired,
        companyId: input.companyId,
        issueId: input.issueId,
        agentId: input.agentId,
        runId: input.retiredRunId,
        nativeSessionId: input.nativeSessionId,
        runnerInstanceId: input.runnerInstanceId,
        providerSessionId: input.providerSessionId,
        processPid: input.processPid,
        processGroupId: input.processGroupId,
        providerBackendSessionId: input.providerBackendSessionId,
        recoveryMode: "exact_checkpoint_resume",
        allowVerifiedBackup: false,
      })
    )
      return false;
    const root = scopedRunnerdStateRoot(retired);
    const markerPath = resolve(root, CLEANUP_ACTIVATION_FILE);
    if (lstatSync(markerPath, { throwIfNoEntry: false })) {
      // A crash after receipt commit may leave the activation marker. This
      // read-only proof accepts only that exact committed handoff; normal
      // executor admission independently reconciles the marker before launch.
      const marker = record(
        JSON.parse(
          readBoundedNativeFile(
            markerPath,
            4096,
            "native_cleanup_maintenance_unproven",
          ).toString("utf8"),
        ),
      );
      if (
        marker.schema !== "paperclip.native_cleanup_activation.v1" ||
        marker.companyId !== input.companyId ||
        marker.issueId !== input.issueId ||
        marker.runId !== input.retiredRunId ||
        marker.requestId !== input.receipt.requestId ||
        marker.sourceFingerprint !== input.receipt.sourceFingerprint ||
        marker.settledFingerprint !== input.receipt.settledFingerprint
      )
        return false;
    }
    return (
      cleanupStateSnapshot(root).fingerprint ===
      input.receipt.settledFingerprint
    );
  } catch {
    return false;
  }
}

export type VerifiedTerminalPriorRun = {
  status: string;
  runnerProfileJson: unknown;
};

export type TerminalPriorRunLoader = (
  companyId: string,
  agentId: string,
  runId: string,
) => Promise<VerifiedTerminalPriorRun | null>;

export function createTerminalPriorRunLoader(db: Db): TerminalPriorRunLoader {
  const cache = new Map<string, VerifiedTerminalPriorRun>();
  return async (companyId, agentId, runId) => {
    const key = `${companyId}:${agentId}:${runId}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const row = await db
      .select({
        status: heartbeatRuns.status,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (row && TERMINAL_HEARTBEAT_RUN_STATUSES.has(row.status)) {
      cache.set(key, row);
    }
    return row;
  };
}

export async function verifyPriorRunnerdStateForSessionScope(input: {
  db: Db;
  root: string;
  identity: RunnerdDurableIdentity;
  execution: NativeExecutionInput;
  allowVerifiedBackup: boolean;
  retainedWarmOwnerRunId?: string;
  loadPriorRun?: TerminalPriorRunLoader;
}): Promise<PriorRunnerdStateVerification> {
  const loadPriorRun = input.loadPriorRun ?? createTerminalPriorRunLoader(input.db);
  let priorRun: VerifiedTerminalPriorRun | null;
  try {
    priorRun = await loadPriorRun(
      input.execution.binding.companyId,
      input.execution.binding.agentId,
      input.identity.runId,
    );
  } catch {
    return "unavailable";
  }
  if (!priorRun) return "authority_indeterminate";
  if (!TERMINAL_HEARTBEAT_RUN_STATUSES.has(priorRun.status)) {
    return "active";
  }
  const persistedInput = record(
    priorRun.runnerProfileJson,
  ).nativeExecutionInput;
  if (persistedInput === undefined) return "authority_indeterminate";
  try {
    const priorExecution = parseNativeExecutionInput(persistedInput);
    const sameScope =
      priorExecution.binding.runId === input.identity.runId &&
      nativeSessionScopeKey(priorExecution) ===
        nativeSessionScopeKey(input.execution);
    if (!sameScope) return "scope_mismatch";
    const lifecycle = runnerdAuthorityLifecycleWithVerifiedBackup(input);
    if (lifecycle === "suspended") return "verified";
    const directLifecycle = runnerdAuthorityLifecycle(
      input.root,
      input.identity,
    );
    if (
      input.retainedWarmOwnerRunId === input.identity.runId &&
      (lifecycle === "not_suspended" ||
        // A remote runner keeps runner-state.json in the sandbox rather than
        // beside the controller's PRP journal. During a genuinely warm handoff
        // there is intentionally no suspended failover backup yet. The exact
        // idle in-memory session owner is the authority for this one case;
        // after a restart that owner is absent and this remains fail-closed.
        (input.allowVerifiedBackup && directLifecycle === "absent"))
    ) {
      return "retained_warm_runner";
    }
    return "terminal_state_indeterminate";
  } catch {
    return "authority_indeterminate";
  }
}

export function isWarmTransitionSchema(state: Record<string, unknown> | null): boolean {
  return state !== null && (
    state.schema === "paperclip.runner.durable.control-plane-state.warm-transition.v1" ||
    state.schema === "paperclip.runner.durable.state.warm-transition.v1"
  );
}

export function hasRetainedWarmTransitionEvidence(root: string): boolean {
  for (const [directory, filename, maximum] of [
    [
      "control-plane",
      "control-plane-state.json",
      NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
    ],
    ["runner", "runner-state.json", NATIVE_RUNNER_STATE_MAX_BYTES],
  ] as const) {
    const path = resolve(root, directory, filename);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    let bytes: string;
    try {
      bytes = readBoundedNativeFile(
        path,
        maximum,
        "runner_state_too_large",
      ).toString("utf8");
    } catch {
      // The ordinary verifier still owns unreadable legacy state. Inspect the
      // other file before deciding whether this is a forward-protocol fence.
      continue;
    }
    try {
      const state = record(JSON.parse(bytes));
      if (
        Object.prototype.hasOwnProperty.call(state, "warmTransition") ||
        isWarmTransitionSchema(state)
      )
        return true;
    } catch {
      // This is detection only, never admission. A damaged forward receipt
      // must remain available to its owner rather than become legacy state.
      if (
        bytes.includes("warm-transition.v1") ||
        bytes.includes('"warmTransition"')
      )
        return true;
    }
  }
  return false;
}

export type VerifiedWarmTransitionBinding = {
  runnerInstanceId: string;
  environmentLeaseId: string;
  transitionId: string;
  stateFingerprint: string;
};

export function readWarmTransitionSnapshot(root: string) {
  if (
    ![root, resolve(root, "control-plane"), resolve(root, "runner")].every(
      isSafeNativeStateDirectory,
    )
  ) {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  }
  const core = readBoundedNativeFile(
    resolve(root, "control-plane", "control-plane-state.json"),
    NATIVE_CONTROL_PLANE_STATE_MAX_BYTES,
    "native_runner_warm_transition_recovery_unproven",
  );
  const runner = readBoundedNativeFile(
    resolve(root, "runner", "runner-state.json"),
    NATIVE_RUNNER_STATE_MAX_BYTES,
    "native_runner_warm_transition_recovery_unproven",
  );
  try {
    return {
      controlPlaneState: JSON.parse(core.toString("utf8")) as unknown,
      runnerState: JSON.parse(runner.toString("utf8")) as unknown,
      stateFingerprint: nativeSha256([
        core.toString("base64"),
        runner.toString("base64"),
      ]),
    };
  } catch {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  }
}

/** Forward receipts select a protocol boundary, never a process owner. */
export async function verifyWarmTransitionRestart(input: {
  db: Db;
  execution: NativeExecutionInput;
  restartRecovery?: NativeRestartRecoveryClaim;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
}): Promise<VerifiedWarmTransitionBinding> {
  const deny = (): never => {
    throw new Error("native_runner_warm_transition_recovery_unproven");
  };
  const claim = input.restartRecovery;
  // A surviving runner needs its own authenticated reattach path. Do not
  // reinterpret that claim, remote evidence, or an incomplete bootstrap as
  // permission to launch another process against a retained transition.
  if (
    claim?.kind !== "resume_dead_runner" ||
    input.runnerExecutionTarget?.kind === "remote" ||
    input.execution.provider.kind !== "codex" ||
    input.execution.session.driverKind !== "codex_app_server" ||
    claim.runId !== input.execution.binding.runId
  )
    return deny();
  const root = scopedRunnerdStateRoot(input.execution);
  const snapshot = readWarmTransitionSnapshot(root);
  const artifact = readRunnerdArtifactBinding(resolvePaperclipRunnerBinary());
  const controller = await currentNativeControllerIdentity();
  const binding = input.execution.binding;
  let finalAuthorityCheck: (() => boolean) | undefined;
  const verified = await input.db.transaction(async (tx) => {
    const current = await tx
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, binding.runId),
          eq(heartbeatRuns.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const coordinator = await tx
      .select()
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.runId, binding.runId),
          eq(nativeRunFinalizations.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const issue = await tx
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.id, binding.issueId),
          eq(issues.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const now = new Date();
    if (
      !current ||
      !coordinator ||
      !issue ||
      issue.executionRunId !== binding.runId ||
      current.agentId !== binding.agentId ||
      current.nativeIssueId !== binding.issueId ||
      current.runtimeMode !== "native" ||
      current.status !== "running" ||
      current.finishedAt !== null ||
      current.nativeSessionId !== nativeSessionKey(input.execution) ||
      !current.runnerInstanceId ||
      isNativeRunnerOwnershipHeld(current) ||
      coordinator.issueId !== binding.issueId ||
      coordinator.phase !== "observed" ||
      coordinator.resultId !== null ||
      coordinator.leaseOwner !== claim.leaseOwner ||
      !coordinator.leaseExpiresAt ||
      coordinator.leaseExpiresAt <= now ||
      coordinator.controllerBootId !== controller.bootId ||
      coordinator.controllerPid !== controller.pid ||
      coordinator.controllerProcessStartedAt?.getTime() !==
        controller.processStartedAt.getTime() ||
      coordinator.controllerGeneration !== claim.controllerGeneration
    )
      return deny();
    const profile = record(current.runnerProfileJson);
    let frozen: NativeExecutionInput;
    try {
      frozen = parseNativeExecutionInput(profile.nativeExecutionInput);
    } catch {
      return deny();
    }
    if (nativeSha256(frozen) !== nativeSha256(input.execution)) return deny();
    const cancellation = record(record(current.resultJson).nativeCancellation);
    if (
      cancellation.scope === "run" &&
      ["pending", "acknowledged"].includes(String(cancellation.dispatchState))
    )
      return deny();
    let expectedEnvironmentLeaseId = binding.executionWorkspaceId;
    if (binding.executionWorkspaceId === binding.runId) {
      // Projectless runs retain the first run's lease while their workspace
      // placeholder changes. The receipt only SELECTS that origin: its frozen
      // DB execution, full scope and terminal ownership independently prove it.
      const selectedLease = record(
        record(record(snapshot.runnerState).warmTransition).receipt,
      ).newIdentity;
      const originId = record(selectedLease).environmentLeaseId;
      if (
        typeof originId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          originId,
        )
      )
        return deny();
      const origin = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, originId),
            eq(heartbeatRuns.companyId, binding.companyId),
          ),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0]);
      if (
        !origin ||
        origin.agentId !== binding.agentId ||
        origin.nativeIssueId !== binding.issueId ||
        origin.runtimeMode !== "native" ||
        !["succeeded", "failed", "cancelled", "timed_out"].includes(
          origin.status,
        ) ||
        origin.finishedAt === null ||
        isNativeRunnerOwnershipHeld(origin) ||
        origin.runnerInstanceId !== current.runnerInstanceId ||
        origin.nativeSessionId !== current.nativeSessionId
      )
        return deny();
      let originExecution: NativeExecutionInput;
      try {
        originExecution = parseNativeExecutionInput(
          record(origin.runnerProfileJson).nativeExecutionInput,
        );
      } catch {
        return deny();
      }
      if (
        originExecution.binding.runId !== origin.id ||
        originExecution.binding.executionWorkspaceId !== origin.id ||
        originExecution.binding.companyId !== binding.companyId ||
        originExecution.binding.agentId !== binding.agentId ||
        originExecution.binding.issueId !== binding.issueId ||
        nativeSessionScopeKey(originExecution) !==
          nativeSessionScopeKey(input.execution)
      )
        return deny();
      expectedEnvironmentLeaseId = origin.id;
    }
    const inspectionInput = {
      ...snapshot,
      expectedNewIdentity: {
        runnerInstanceId: current.runnerInstanceId,
        environmentLeaseId: expectedEnvironmentLeaseId,
        runId: binding.runId,
        normalizedSessionId: nativeSessionKey(input.execution),
        turnId: `turn-${binding.runId}`,
        itemId: `item-${binding.runId}`,
      },
      expectedRunnerVersion: artifact.version,
      expectedRunnerDigest: artifact.digest,
    };
    const proof = inspectWarmRunTransition({
      ...inspectionInput,
      now: Date.now(),
    });
    if (!proof) return deny();
    const priorRow = await tx
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, proof.receipt.oldIdentity.runId),
          eq(heartbeatRuns.companyId, binding.companyId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows[0]);
    const prior = priorRow
      ? await withReleasedNativeRunProcess(tx as unknown as Db, priorRow)
      : priorRow;
    if (
      !prior ||
      prior.agentId !== binding.agentId ||
      prior.nativeIssueId !== binding.issueId ||
      prior.runtimeMode !== "native" ||
      !["succeeded", "failed", "cancelled", "timed_out"].includes(
        prior.status,
      ) ||
      prior.finishedAt === null ||
      isNativeRunnerOwnershipHeld(prior) ||
      prior.runnerInstanceId !== current.runnerInstanceId ||
      prior.nativeSessionId !== current.nativeSessionId ||
      proof.receipt.oldIdentity.runnerInstanceId !== prior.runnerInstanceId ||
      proof.receipt.oldIdentity.normalizedSessionId !== prior.nativeSessionId ||
      proof.receipt.oldIdentity.environmentLeaseId !==
        expectedEnvironmentLeaseId ||
      proof.receipt.oldIdentity.turnId !== `turn-${prior.id}` ||
      proof.receipt.oldIdentity.itemId !== `item-${prior.id}`
    )
      return deny();
    let previousExecution: NativeExecutionInput;
    try {
      previousExecution = parseNativeExecutionInput(
        record(prior.runnerProfileJson).nativeExecutionInput,
      );
    } catch {
      return deny();
    }
    if (
      previousExecution.binding.runId !== prior.id ||
      previousExecution.binding.companyId !== binding.companyId ||
      previousExecution.binding.agentId !== binding.agentId ||
      previousExecution.binding.issueId !== binding.issueId ||
      nativeSessionScopeKey(previousExecution) !==
        nativeSessionScopeKey(input.execution)
    )
      return deny();
    const history = coordinator.recoveryHistory.at(-1);
    const checkpoint = record(profile.sessionCheckpoint);
    const checkpointIdentity = record(checkpoint.identity);
    const processEvidence = record(checkpoint.process);
    if (
      !history ||
      history.disposition !== claim.kind ||
      history.controllerBootId !== controller.bootId ||
      history.controllerPid !== controller.pid ||
      history.controllerGeneration !== claim.controllerGeneration ||
      history.recoveryRequestId !== claim.recoveryRequestId ||
      history.providerAttempt !== claim.providerAttempt ||
      history.stateRootAction !== "reuse_exact_root" ||
      history.hasCheckpoint !== true ||
      history.checkpointIdentityMatches !== true ||
      history.hasProviderEvidence !== true ||
      checkpointIdentity.runId !== binding.runId ||
      checkpointIdentity.companyId !== binding.companyId ||
      checkpointIdentity.issueId !== binding.issueId ||
      checkpointIdentity.agentId !== binding.agentId ||
      checkpointIdentity.sessionId !== current.nativeSessionId ||
      history.processPid !== prior.processPid ||
      history.processStartedAt !== prior.processStartedAt?.toISOString() ||
      processEvidence.runnerPid !== prior.processPid ||
      processEvidence.runnerProcessGroupId !== prior.processGroupId ||
      prior.processGroupId !== prior.processPid ||
      !cleanupProcessAbsent(prior.processPid)
    )
      return deny();
    // Recheck every independently retained provider owner, including process
    // groups. These are DB/checkpoint facts, not claims in a copied journal.
    const known = history.knownProviderPids;
    if (
      !Array.isArray(known) ||
      known.length === 0 ||
      known.length > 16 ||
      ![
        history.liveProviderPids,
        history.ambiguousProviderPids,
        history.recycledProviderPids,
      ].every((pids) => Array.isArray(pids) && pids.length === 0)
    )
      return deny();
    const checkpointPids = new Set<number>();
    for (const [pidKey, startedKey] of [
      ["providerPid", "providerProcessStartedAt"],
      ["codexPid", "codexProcessStartedAt"],
      ["sidecarPid", "sidecarProcessStartedAt"],
      ["agentPid", "agentProcessStartedAt"],
    ] as const) {
      const pid = processEvidence[pidKey];
      if (pid === null || pid === undefined) continue;
      if (
        typeof processEvidence[startedKey] !== "string" ||
        !Number.isFinite(Date.parse(processEvidence[startedKey] as string)) ||
        !cleanupProcessAbsent(pid)
      )
        return deny();
      checkpointPids.add(pid);
    }
    if (
      checkpointPids.size === 0 ||
      new Set(known).size !== checkpointPids.size ||
      known.some(
        (pid) =>
          typeof pid !== "number" ||
          !checkpointPids.has(pid) ||
          !cleanupProcessAbsent(pid),
      )
    )
      return deny();
    // These fences remain relevant if maintenance evidence appears after
    // initial construction. Every later registration/launch/auth gate repeats
    // them; no settled receipt or pending transition bypasses quarantine.
    await assertRetainedNativeSourceArchiveSettled(tx as unknown as Db, {
      companyId: binding.companyId,
      issueId: binding.issueId,
      stateKey: basename(root),
    });
    await assertCleanupActivationCommitted(
      tx as unknown as Db,
      root,
      input.execution,
    );
    finalAuthorityCheck = () => {
      if (
        readWarmTransitionSnapshot(root).stateFingerprint !==
        snapshot.stateFingerprint
      )
        return false;
      const selected = readRunnerdArtifactBinding(
        resolvePaperclipRunnerBinary(),
      );
      if (
        selected.version !== artifact.version ||
        selected.digest !== artifact.digest
      )
        return false;
      const finalProof = inspectWarmRunTransition({
        ...inspectionInput,
        now: Date.now(),
      });
      return (
        coordinator.leaseExpiresAt!.getTime() > Date.now() &&
        finalProof?.receipt.transitionId === proof.receipt.transitionId &&
        finalProof.receipt.leaseExpiresAtUnixMs > Date.now()
      );
    };
    if (!finalAuthorityCheck()) return deny();
    return {
      runnerInstanceId: current.runnerInstanceId,
      environmentLeaseId: expectedEnvironmentLeaseId,
      transitionId: proof.receipt.transitionId,
      stateFingerprint: snapshot.stateFingerprint,
    };
  });
  // A lock wait or the transaction completion itself can outlive a lease.
  // Never carry a timestamp sampled before those awaits into admission.
  if (!finalAuthorityCheck?.()) return deny();
  return verified;
}

/** A new task may be admitted only by its description and refuse every earlier operation, so its first read follows one. */
