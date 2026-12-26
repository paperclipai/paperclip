import { type NativeDiagnosticLease } from "./native-session-diagnostics.js";
import { logger } from "../../middleware/logger.js";
import { readClaimedNativeStopRecovery } from "./native-cancellation-request.js";
import { releaseRetainedNativeSessionCleanup } from "../retained-native-session-cleanup-notifications.js";
import { releaseUnstartedNativeExecutionClaim } from "./native-execution-lease.js";
import { type PluginTaskDescription } from "../environment-task-runtime.js";
import { hasPortableTaskOwnershipUnverifiedError, PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX } from "../plugin-task-ownership.js";
import { NativeStartupCleanupPendingError } from "./native-startup-cleanup.js";
import { coldAdmissionTimeoutMs, releasedResumeAdmissionTimeoutMs } from "../../vendor/paperclip-runner/index.js";
import { applyObservabilityEnvironment, type ProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";
import { createRunPreparationTiming } from "../execution-preparation-timing.js";
import { isCloudManagedInstance } from "../cloud-instance.js";
import { type AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import type { ManagedAiCredentialWritebackBinding } from "../managed-ai-credential-writeback.js";
import { setNativeExecutionActive } from "./native-active-runs.js";
import type { NativeTaskSessionPublicationContext } from "./native-task-session-publication.js";
import { resolve } from "node:path";
import type { AdapterExecutionResult, AdapterRuntimeEvent } from "../../adapters/index.js";
import type { NativeExecutionInput, NativeSession, NativeSessionBackend, PersistedNativeSession } from "../../vendor/paperclip-runner/index.js";
import { parseNativeExecutionInput, type NativeSessionGoalControl } from "../../vendor/paperclip-runner/index.js";
import { type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { createNativeSshCommandRunner } from "./native-ssh-command-runner.js";
import { createRemoteAttachmentStager } from "./remote-attachment-staging.js";
import { createRunnerAttachmentGrant, runnerAttachmentDownloadUrl } from "./runner-attachment-download.js";
import type { NativeRunnerAttachmentDownload, NativeRunnerAttachmentStage } from "./native-runner-file-handoff.js";
import type { Db } from "@paperclipai/db";
import { and, eq, isNull, notInArray } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations } from "@paperclipai/db";
import { deferNativeControllerRecovery, NativeControllerRecoveryWaitingError } from "./native-controller-recovery.js";
import { nativeSha256 } from "./canonical.js";
import { NativeChatAttachmentReadScope } from "./chat-attachment-read.js";
import { renderNativeRunnerStagedAttachmentPrompt, stageNativeRunnerWakeAttachments } from "./native-runner-file-handoff.js";
import { readRemoteRunnerRecoveryError } from "./remote-runner-recovery-diagnostics.js";
import { nativeWarmIngressAllocation, nativeWarmIngressIdentity } from "./native-warm-ingress-ownership.js";
import { type NativeRunHistoricalSpan } from "./native-run-trace.js";
import { NativeRunnerOwnershipUnverifiedError } from "./native-runner-ownership.js";
import { type NativeRestartRecoveryClaim } from "./native-restart-recovery.js";
import { NativeCancellationPendingRecoveryError, NativeControllerDetachedForRestartError, nativeRunsDetachingForRestart, nativeRunRecoveryFlushers, nativeSessionStartups, type ActiveNativeSession, type NativeSessionStartup } from "./native-session-registry.js";
import { record } from "./native-session-failure-steering.js";
import { executingNativeIngressAllocations, executingNativeOwnerScopes, executingRunnerdSessionScopes, nativeSessionKey, nativeSessionOwnerScope, nativeSessionScopeKey, releaseIdleSessionToolAuthority, resolveNativeProviderEnvironment, retireSupersededWarmNativeSessions, settlingNativeSessionScopes } from "./native-session-authority-plan.js";
import { closingWarmNativeSessions, executePaperclipNativeSessionAttempt, takeRemoteBootstrapRestartProof, warmNativeSessions } from "./native-session-executor.js";
import type { NativeInstructionWorkingCopy, NativePreparedExecutionAdmission } from "./native-session-executor.js";

export async function executePaperclipNativeSession(input: {
  responsibilitiesEnabled?: boolean;
  installableRoutinesEnabled?: boolean;
  codeModeEnabled?: boolean;
  interactiveDecisionViewsEnabled?: boolean;
  getFreshSessionHandoff?: () => Promise<string | null>;
  /** Retire a retained transport so recovery can replace provider tool declarations. */
  refreshTools?: boolean;
  toolRefreshOnResume?: boolean;
  db: Db;
  execution: NativeExecutionInput;
  /** Private server preparation proof; never persisted or accepted from a tool. */
  preparedExecutionAdmission?: NativePreparedExecutionAdmission;
  runnerInstanceId: string;
  /** True when runtime selection minted a brand-new native session with no prior run. */
  brandNewNativeSession?: boolean;
  /** Trusted task identity from the heartbeat orchestration. */
  conversationMode?: boolean;
  /** Configured total turn bound; zero/unset is unlimited. */
  turnTimeoutMs?: number;
  leaseOwner?: string;
  restartRecovery?: NativeRestartRecoveryClaim;
  /** Release recovery preparation's renewal after execution owns its reference. */
  onExecutionLeaseAcquired?: () => Promise<void>;
  onSpawn?: (meta: {
    pid: number;
    processGroupId: number | null;
    startedAt: string;
  }) => Promise<void>;
  /** Test seam at the provider boundary; production uses a qualified package backend. */
  backend?: NativeSessionBackend;
  useRunnerd?: boolean;
  /** Paperclip adapter identity used to scope the durable goal projection. */
  adapterType?: string;
  /** Internal, run-owned file inspection lifetime; never supplied by tool arguments. */
  chatAttachmentReadScope?: NativeChatAttachmentReadScope;
  bindAttachmentSession?: (session: NativeSession | null) => void;
  prepareAttachmentPrompt?: () => Promise<string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  onPersistedNativeLog?: (cursor: number, chunk: string) => Promise<void>;
  onEvent?: (event: AdapterRuntimeEvent) => Promise<void>;
  onEventBatch?: (events: readonly AdapterRuntimeEvent[]) => Promise<void>;
  /** Only this run's registered private instruction entry.
   * Probe at terminal; persist only after owned shutdown. */
  instructionWorkingCopy?: NativeInstructionWorkingCopy;
  /** Persist task-level continuity before a durable goal can outlive this run. */
  onUsage?: (receipt: AdapterUsageCheckpoint) => Promise<void>;
  onGoalCheckpoint?: (snapshot: PersistedNativeSession) => Promise<void>;
  /** Prepared continuity metadata; published with the accepted terminal checkpoint. */
  taskSessionPublication?: NativeTaskSessionPublicationContext;
  sessionGoalControl?: NativeSessionGoalControl | null;
  resumeSessionGoalHeartbeat?: boolean;
  /** Compact the resumed provider session instead of running a task turn. */
  sessionCompaction?: { requestId: string; contextTokensBefore?: number } | null;
  preparationSpans?: NativeRunHistoricalSpan[];
  /** Use a session-owned GitHub broker, rebound only after run ownership is acquired. */
  managedGitHub?: boolean;
  /** Resolved adapter env; the runner transport applies a provider allowlist before spawn. */
  dotWorkspaceRoot?: string;
  observability?: ProviderObservabilityLaunch;
  runnerEnvironment?: NodeJS.ProcessEnv;
  outputSecrets?: readonly string[];
  /** Private grant materialization; never a user-configured host path. */
  managedAiCredentialHome?: string;
  managedAiCredentialIdentity?: string;
  managedAiAccountIdentity?: string;
  /** The Google account of an Antigravity subscription grant (Runner compares only its digest). */
  managedAiAccountEmail?: string;
  managedAiCredentialWriteback?: ManagedAiCredentialWritebackBinding;
  billingIdentity?: Pick<AdapterExecutionResult, "provider" | "biller" | "billingType">;
  onTaskDispatched?: () => Promise<void> | void;
  pluginTaskDescription?: PluginTaskDescription;
  runnerExecutionTarget?: AdapterExecutionTarget | null;
  /** Resolved per-run authorization; not an independent instance setting. */
  runnerIngressAuthorized?: boolean;
  runnerPublicUrl?: string | null;
  runnerCaBundlePath?: string | null;
  runnerRemoteBinaryPath?: string | null;
  runnerRemoteCodexPath?: string | null;
  runnerRemoteCodexNpmSpec?: string | null;
  runnerRemoteProviderPackPath?: string | null;
  stopTaskForReassignment?: (target: { companyId: string; issueId: string; agentId: string; runId: string | null }) => Promise<void>;
  syncIssueExternalObjects?: (issueId: string) => Promise<void>;
  enqueueWakeup?: (
    agentId: string,
    options: {
      source: "assignment" | "automation";
      triggerDetail: "system";
      reason: "issue_assigned" | "issue_commented";
      payload: Record<string, unknown>;
      idempotencyKey: string;
      requestedByActorType: "agent";
      requestedByActorId: string;
      contextSnapshot: Record<string, unknown>;
    },
  ) => Promise<unknown>;
}): Promise<AdapterExecutionResult> {
  const agentKeyId = input.runnerEnvironment?.PAPERCLIP_AGENT_KEY_ID;
  if (agentKeyId) {
    // Recovered pre-upgrade inputs also need the current public identity marker
    // before deciding whether an already-running provider can be reused.
    input = { ...input, execution: { ...input.execution,
      binding: { ...input.execution.binding, agentKeyId },
    } };
  }
  if (input.observability) {
    const preconfiguredCodex = input.observability.kind === "codex" && "homeMode" in input.execution && input.execution.homeMode === "preconfigured";
    if (preconfiguredCodex) {
      await input.onLog?.("stderr", "[paperclip] Company observability is unavailable for a caller-owned Codex home.\n");
      input = { ...input, observability: undefined };
    } else {
      const environment = { ...resolveNativeProviderEnvironment(input.execution.provider, input.runnerEnvironment, input.runnerExecutionTarget) };
      applyObservabilityEnvironment(environment, input.observability);
      if (input.execution.provider.kind === "acpx" && input.observability.kind === "codex") environment.PAPERCLIP_OBSERVABILITY_CODEX_CONFIG = JSON.stringify(input.observability.otelConfig);
      input = { ...input, runnerEnvironment: environment };
    }
  }
  const runId = input.execution.binding.runId;
  if (nativeRunsDetachingForRestart.has(runId) && input.restartRecovery?.runId !== runId) {
    throw new NativeControllerDetachedForRestartError();
  }
  if (nativeSessionStartups.has(runId)) {
    throw new Error("native_session_supervisor_busy");
  }
  // Register before the first asynchronous operation on either backend path.
  // A duplicate execution must not replace the original startup handoff.
  let resolveStartup!: (session: ActiveNativeSession | null) => void;
  let settle!: () => void;
  const startup: NativeSessionStartup = {
    providerPackSourceAbort: new AbortController(),
    priorRestartDetach: nativeRunsDetachingForRestart.get(runId),
    providerWorkMayPrecede: Boolean(input.restartRecovery),
    settled: new Promise<void>(resolve => { settle = resolve; }),
    settle: () => settle(),
    promise: new Promise<ActiveNativeSession | null>(resolve => { resolveStartup = resolve; }),
    resolve: session => resolveStartup(session),
  };
  nativeSessionStartups.set(runId, startup);
  setNativeExecutionActive(runId, true);
  const diagnosticLeases: NativeDiagnosticLease[] = [];
  const ownDiagnosticLease = (lease: NativeDiagnosticLease) => { diagnosticLeases.push(lease); };
  let preparedInput: typeof input = input;
  let cleanupStagedAttachments: () => Promise<void> = async () => undefined;
  let sessionScopeId: string | null = null;
  let ownsSessionScope = false;
  let executionFailure: unknown;
  const ownerScope = nativeSessionOwnerScope(
    input.execution,
    input.runnerExecutionTarget?.environmentId ?? null,
  );
  const ownerToken = Symbol("native execution owner");
  const physicalIngress = input.useRunnerd ? nativeWarmIngressIdentity(input.execution, input.runnerExecutionTarget) : undefined;
  const physicalIngressKey = physicalIngress ? nativeWarmIngressAllocation(physicalIngress) : undefined;
  let ownsPhysicalIngress = false;
  try {
    if (physicalIngressKey) {
      const retained = warmNativeSessions.get(nativeSessionScopeKey(input.execution));
      if (retained && retained.issueId !== input.execution.binding.issueId) throw new Error("native_session_supervisor_busy");
      if (executingNativeIngressAllocations.has(physicalIngressKey)) throw new Error("native_session_supervisor_busy");
      executingNativeIngressAllocations.set(physicalIngressKey, ownerToken);
      ownsPhysicalIngress = true;
    }
    // Reserve across session identities before retiring or staging anything.
    if (executingNativeOwnerScopes.has(ownerScope)) {
      throw new Error("native_session_supervisor_busy");
    }
    executingNativeOwnerScopes.set(ownerScope, ownerToken);
    if (!input.useRunnerd) await retireSupersededWarmNativeSessions(
      ownerScope, nativeSessionScopeKey(input.execution), nativeSessionKey(input.execution), runId,
      undefined, input.runnerExecutionTarget,
    );
    if ((input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") && isCloudManagedInstance()
        && (!input.useRunnerd || input.runnerExecutionTarget?.kind !== "remote"
          || input.runnerExecutionTarget.transport !== "sandbox")) {
      throw new Error(input.execution.provider.kind === "muse" ? "muse_cloud_requires_managed_runner" : "dot_cloud_requires_managed_runner");
    }
    if (!input.useRunnerd) {
      return await executePaperclipNativeSessionWithinScope(input, undefined, false, ownDiagnosticLease);
    }
    // The session scope is unaffected by appending server-staged attachment
    // descriptors. Claim it before any workspace scrub/write so a duplicate
    // execution cannot truncate or replace the active turn's staging inode.
    sessionScopeId = nativeSessionScopeKey(input.execution);
    if (executingRunnerdSessionScopes.has(sessionScopeId)) {
      throw new Error("native_session_supervisor_busy");
    }
    executingRunnerdSessionScopes.set(
      sessionScopeId,
      input.execution.binding.runId,
    );
    ownsSessionScope = true;
    // The shutdown sweep can have removed an idle owner while its remote
    // checkpoint is still being saved. The scope reservation also prevents
    // a later sweep from closing an owner this turn is about to acquire.
    await closingWarmNativeSessions.get(sessionScopeId);

    if (input.execution.schema === "paperclip.native-execution-input.v6" || input.execution.schema === "paperclip.native-execution-input.v8") {
      return await executePaperclipNativeSessionWithinScope(input, undefined, false, ownDiagnosticLease);
    }
    if (input.restartRecovery?.kind === "reattach_remote_runner"
      && input.restartRecovery.runId === input.execution.binding.runId
      && input.restartRecovery.leaseOwner === input.leaseOwner) {
      const [stoppedRun] = await input.db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, input.execution.binding.runId), eq(heartbeatRuns.companyId, input.execution.binding.companyId),
        eq(heartbeatRuns.agentId, input.execution.binding.agentId), eq(heartbeatRuns.nativeIssueId, input.execution.binding.issueId),
      )).limit(1);
      if (stoppedRun && await readClaimedNativeStopRecovery(input.db, stoppedRun, input.leaseOwner)) {
        return await executePaperclipNativeSessionWithinScope(input, undefined, true, ownDiagnosticLease);
      }
    }
    const workspaceRoot = input.execution.workspace.cwd;
    if (workspaceRoot === null) throw new Error("native_workspace_required");
    const needsWarmRetirement = [...warmNativeSessions].some(([scope, entry]) =>
      scope !== sessionScopeId && (entry.ownerScope === ownerScope || physicalIngress && entry.ingressOwner
        && nativeWarmIngressAllocation(entry.ingressOwner.ingress) === nativeWarmIngressAllocation(physicalIngress)));
    const prepareAttachments = async () => {
      const admissionSha256 = nativeSha256(input.execution);
      const target = input.runnerExecutionTarget;
      const targetKind = target?.kind ?? "local";
      const remoteRunner = target?.kind === "remote"
        ? target.transport === "ssh"
          ? createNativeSshCommandRunner({ spec: target.spec, defaultCwd: target.remoteCwd })
          : target.runnerTask ? undefined : target.runner
        : undefined;
      const stageRemoteAttachment = target?.kind === "remote" && remoteRunner
        ? createRemoteAttachmentStager(target.remoteCwd, remoteRunner)
        : undefined;
      const downloadUrl = targetKind === "remote" ? runnerAttachmentDownloadUrl() : null;
      let attachmentSession: NativeSession | null = null;
      let useCommandFallback = false;
      const downloadRemoteAttachment: NativeRunnerAttachmentDownload | undefined = downloadUrl
        ? async source => {
            if (!attachmentSession?.downloadAttachment || useCommandFallback) return null;
            try {
              const path = await attachmentSession.downloadAttachment((turnId: any) =>
                createRunnerAttachmentGrant(input.execution.binding, source, turnId, downloadUrl));
              if (path) return path;
            } catch {
              // The bound command transport can still stage files without tenant egress.
            }
            useCommandFallback = stageRemoteAttachment !== undefined;
            return null;
          }
        : undefined;
      const chatAttachmentReadScope = new NativeChatAttachmentReadScope({
        db: input.db,
        binding: input.execution.binding,
        workspaceRoot,
        executionTargetKind: targetKind,
        stageRemoteAttachment,
        downloadRemoteAttachment,
      });
      const wakeStages: Promise<NativeRunnerAttachmentStage>[] = [];
      let closed = false;
      const prepareAttachmentPrompt = async () => {
        if (closed) throw new Error("paperclip_runner_attachment_staging_scope_closed");
        const wakeStage = stageNativeRunnerWakeAttachments({
          db: input.db,
          stageRemoteAttachment,
          downloadRemoteAttachment,
          binding: {
            companyId: input.execution.binding.companyId,
            issueId: input.execution.binding.issueId,
            runId: input.execution.binding.runId,
            agentId: input.execution.binding.agentId,
            workspaceRoot,
            executionTargetKind: targetKind,
          },
        });
        wakeStages.push(wakeStage);
        return renderNativeRunnerStagedAttachmentPrompt((await wakeStage).attachments);
      };
      cleanupStagedAttachments = async () => {
        closed = true;
        const cleanupResults = await Promise.allSettled([
          chatAttachmentReadScope.close(),
          ...wakeStages.map(wake => wake.then(stage => stage.cleanup(), () => undefined)),
        ]);
        await stageRemoteAttachment?.close();
        if (cleanupResults.some(result => result.status === "rejected")) {
          throw new Error("paperclip_runner_attachment_staging_cleanup_failed");
        }
      };
      preparedInput = { ...input, chatAttachmentReadScope };
      if (downloadRemoteAttachment) {
        return {
          ...preparedInput,
          bindAttachmentSession: (session: NativeSession | null) => {
            if (session !== attachmentSession) useCommandFallback = false;
            attachmentSession = session;
          },
          prepareAttachmentPrompt,
        };
      }
      const stagedPrompt = await prepareAttachmentPrompt();
      if (nativeSha256(input.execution) !== admissionSha256) throw new Error("native_attachment_admission_changed");
      if (stagedPrompt) {
        const preparedExecution = parseNativeExecutionInput({
          ...input.execution,
          task: { ...input.execution.task, prompt: `${input.execution.task.prompt}\n\n${stagedPrompt}` },
        });
        preparedInput = {
          ...preparedInput,
          execution: preparedExecution,
          preparedExecutionAdmission: { admissionSha256, preparedSha256: nativeSha256(preparedExecution) },
        };
      }
      return preparedInput;
    };
    const stageAttachments = () => createRunPreparationTiming(runId, "native.controller")("attachment_staging", prepareAttachments);
    return needsWarmRetirement
      ? await executePaperclipNativeSessionWithinScope(input, stageAttachments, false, ownDiagnosticLease)
      : await executePaperclipNativeSessionWithinScope(await stageAttachments(), undefined, false, ownDiagnosticLease);
  } catch (error) {
    executionFailure = error;
    if (error instanceof NativeControllerRecoveryWaitingError) {
      await deferNativeControllerRecovery(input.db, { ...input.execution.binding,
        leaseOwner: input.leaseOwner, retryAt: error.retryAt, waitingForOwner: error.owner });
    }
    if (!(error instanceof NativeRunnerOwnershipUnverifiedError) && !(error instanceof NativeStartupCleanupPendingError) && startup.stopRequested && startup.executionContext?.signal.reason instanceof Error &&
        startup.executionContext.signal.reason.message === "native_session_cancelled") {
      throw new NativeCancellationPendingRecoveryError();
    }
    const remoteRunnerRecovery = readRemoteRunnerRecoveryError(error);
    if (remoteRunnerRecovery) {
      await input.onEvent?.({
        eventType: "native.remote_runner_recovery_failed",
        level: "error",
        message: "Could not verify the existing remote runner.",
        payload: { remoteRunnerRecovery },
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    try {
      startup.providerPackSourceAbort.abort(new Error("native_execution_startup_completed"));
      for (const lease of diagnosticLeases) lease.retire();
      let startupUnsettled = false;
      if (startup.executionContext) {
        if (startup.executionContext.active) startup.executionContext.abort(new Error("native_execution_startup_completed"));
        startupUnsettled = !(await startup.executionContext.drain());
        startup.executionContext.finish();
      }
      // Join preparation cleanup before release; keep cancellation reachable
      // until the exact retained owner has finished the handover.
      await startup.executionLeaseRenewal?.stop().catch(() => undefined);
      if (startup.unstartedClaim && !nativeRunsDetachingForRestart.has(runId)) {
        await releaseUnstartedNativeExecutionClaim({ db: input.db, runId, companyId: input.execution.binding.companyId,
          issueId: input.execution.binding.issueId, ...startup.unstartedClaim }).catch(error => {
          logger.warn({ err: error, runId }, "Native preparation claim release failed; the control deadline will settle it");
        });
      }
      let stagedCleanupFailed = false;
      try {
        await cleanupStagedAttachments();
      } catch (cleanupError) {
        stagedCleanupFailed = true;
        // Cleanup is a confidentiality incident, but it occurs after the native
        // provider may already have completed the turn. Reclassifying that turn
        // as failed could replay provider side effects. Emit a private runtime
        // health event while preserving the provider result/error disposition.
        await input
          .onEvent?.({
            eventType: "native.attachment_staging_cleanup_failed",
            level: "error",
            message: "Native inbound attachment staging cleanup failed.",
            payload: {
              runId: input.execution.binding.runId,
              issueId: input.execution.binding.issueId,
              executionAlreadyFailed: executionFailure !== undefined,
            },
          })
          .catch(() => undefined);
      }
      releaseRetainedNativeSessionCleanup(input.db, {
        companyId: input.execution.binding.companyId, agentId: input.execution.binding.agentId,
      }, { companyId: input.execution.binding.companyId, runId: input.execution.binding.runId,
        issueId: input.execution.binding.issueId });
      const pendingRelease = ownsSessionScope && sessionScopeId
        && executingRunnerdSessionScopes.get(sessionScopeId) === runId
        ? warmNativeSessions.get(sessionScopeId) : undefined;
      try {
        const release = pendingRelease;
        if (release && release.runId === runId && release.finishRelease) {
          if (executionFailure !== undefined || startupUnsettled || stagedCleanupFailed) {
            release.closeOnReleaseReason = "warm native session final cleanup failed";
          }
          await release.finishRelease();
        }
      } finally {
        if (ownsPhysicalIngress && physicalIngressKey && executingNativeIngressAllocations.get(physicalIngressKey) === ownerToken) {
          executingNativeIngressAllocations.delete(physicalIngressKey);
        }
        if (executingNativeOwnerScopes.get(ownerScope) === ownerToken) {
          executingNativeOwnerScopes.delete(ownerScope);
        }
        if (
          ownsSessionScope &&
          sessionScopeId !== null &&
          executingRunnerdSessionScopes.get(sessionScopeId) ===
            input.execution.binding.runId
        ) {
          executingRunnerdSessionScopes.delete(sessionScopeId);
        }
        startup.resolve(null);
        startup.settle();
        if (nativeSessionStartups.get(runId) === startup) {
          nativeSessionStartups.delete(runId);
          setNativeExecutionActive(runId, false);
          takeRemoteBootstrapRestartProof(runId);
        }
      }
      if (startupUnsettled) throw new NativeStartupCleanupPendingError(startup.executionContext!.id,
        startup.executionContext!.deadlineAtMs, startup.leaseOwner!, startup.executionContext!.pluginSupported,
        input.runnerExecutionTarget?.kind === "remote" ? input.runnerExecutionTarget.leaseId ?? undefined : undefined);
    } finally {
      // Always hand the settling mark back, even if a cleanup step throws.
      const settledScope = nativeSessionScopeKey(input.execution);
      if (settlingNativeSessionScopes.get(settledScope) === runId) settlingNativeSessionScopes.delete(settledScope);
      releaseIdleSessionToolAuthority(settledScope);
    }
  }
}

export async function executePaperclipNativeSessionWithinScope(
  input: Parameters<typeof executePaperclipNativeSession>[0],
  prepareAfterClaim?: () => Promise<Parameters<typeof executePaperclipNativeSession>[0]>,
  cleanupOnly = false,
  ownDiagnosticLease?: (lease: NativeDiagnosticLease) => void,
): Promise<AdapterExecutionResult> {
  // Drop this attempt's restart-recovery flush however it ends (a failure that
  // never finishes its trace included), without touching a newer attempt's.
  const runId = input.execution.binding.runId;
  const priorFlush = nativeRunRecoveryFlushers.get(runId);
  try {
    return await executePaperclipNativeSessionAttempt(input, prepareAfterClaim, cleanupOnly, ownDiagnosticLease);
  } finally {
    const current = nativeRunRecoveryFlushers.get(runId);
    if (current !== undefined && current !== priorFlush) nativeRunRecoveryFlushers.delete(runId);
  }
}

export function partitionProviderPerformanceSpans(
  spans: readonly NativeRunHistoricalSpan[],
): {
  runtimeSpans: NativeRunHistoricalSpan[];
  openCodeStartupSpans: NativeRunHistoricalSpan[];
} {
  const runtimeSpans: NativeRunHistoricalSpan[] = [];
  const openCodeStartupSpans: NativeRunHistoricalSpan[] = [];
  for (const span of spans) {
    if (span.name.startsWith("opencode.")) {
      openCodeStartupSpans.push({
        name: span.name,
        parentName: "runner.session.startup",
        startedAtMs: span.startedAtMs,
        endedAtMs: span.endedAtMs,
        outcome: span.outcome,
      });
    } else {
      runtimeSpans.push(span);
    }
  }
  return { runtimeSpans, openCodeStartupSpans };
}

export const ACPX_BOOTSTRAP_TIMING_SPAN_NAMES = new Set([
  "acpx.verify_installation",
  "acpx.sandbox",
  "acpx.credential",
  "acpx.configuration",
  "acpx.command_and_bridge",
  "acpx.spawn",
  "acpx.initialize",
  "acpx.session_open",
  "acpx.ensure_session",
  "acpx.config_admission",
  "acpx.plan_mode",
  "acpx.lifetime_ownership",
  "acpx.runtime_open",
  "acpx.identity",
]);

/** Bounded reader for numeric ACPX bootstrap sub-spans emitted via harness.diagnostic. */
export function parseAcpxBootstrapTimingSpans(
  payload: unknown,
  anchorStartedAtMs: number,
  observedAtMs: number,
): NativeRunHistoricalSpan[] {
  const row = record(payload);
  if (row.code !== "acpx_bootstrap_timing" || typeof row.message !== "string" || row.message.length > 4_096) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.message);
  } catch {
    return [];
  }
  const timing = record(parsed);
  const totalMs = timing.totalMs;
  if (typeof totalMs !== "number" || !Number.isFinite(totalMs) || totalMs < 0 || totalMs > 300_000) {
    return [];
  }
  if (!Array.isArray(timing.spans)) return [];
  const baseMs = Math.max(anchorStartedAtMs, observedAtMs - totalMs);
  const spans: NativeRunHistoricalSpan[] = [];
  for (const raw of timing.spans.slice(0, 32)) {
    const entry = record(raw);
    const name = entry.name;
    const startOffsetMs = entry.startOffsetMs;
    const durationMs = entry.durationMs;
    if (
      typeof name !== "string" ||
      !ACPX_BOOTSTRAP_TIMING_SPAN_NAMES.has(name) ||
      typeof startOffsetMs !== "number" || !Number.isFinite(startOffsetMs) || startOffsetMs < 0 || startOffsetMs > 300_000 ||
      typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 300_000
    ) {
      continue;
    }
    const startedAtMs = Math.round(baseMs + startOffsetMs);
    const endedAtMs = Math.round(baseMs + startOffsetMs + durationMs);
    spans.push({
      name,
      parentName: "runner.session.bootstrap",
      startedAtMs,
      endedAtMs: Math.max(startedAtMs, endedAtMs),
    });
  }
  return spans;
}

export function supportsWarmSandboxExecutionContext(provider: NativeExecutionInput["provider"]): boolean {
  return provider.kind === "codex"
    || (provider.kind === "acpx" && (provider.agent === "claude" || provider.agent === "antigravity"));
}

export function warmSandboxExecutionContextTimeoutMs(
  execution: NativeExecutionInput,
  releasedResume: boolean,
): number {
  const agent = execution.provider.kind === "acpx" ? execution.provider.agent : undefined;
  return releasedResume
    ? releasedResumeAdmissionTimeoutMs(execution.provider.kind, agent)
    : coldAdmissionTimeoutMs(execution.provider.kind, agent, false);
}

export function preExecutionTerminalFailureCodeForMessage(message: string): string | null {
  if (
    message === PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX ||
    message.startsWith(`${PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX} `) ||
    message.startsWith(`${PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX}:`)
  ) {
    return PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX;
  }
  if (
    message.startsWith("native_controller_recovery_unsupported:") ||
    message.startsWith("native_controller_recovery_missing_evidence:") ||
    message === "runner_harness_state_mismatch: resumed_unavailable"
  ) {
    return "native_continuation_requires_reconciliation";
  }
  return null;
}

export function preExecutionTerminalFailureCode(error: unknown): string | null {
  if (hasPortableTaskOwnershipUnverifiedError(error)) {
    return PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX;
  }
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const matched = preExecutionTerminalFailureCodeForMessage(message);
    if (matched) return matched;
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

export async function settlePreExecutionTerminalFailure(
  db: Db,
  execution: NativeExecutionInput,
  leaseOwner: string | null | undefined,
  error: unknown,
): Promise<void> {
  const failureCode = preExecutionTerminalFailureCode(error);
  if (!failureCode || typeof db?.update !== "function") return;
  try {
    const now = new Date();
    const applyUpdates = async (tx: Db) => {
      const query = tx
        .update(nativeRunFinalizations)
        .set({
          phase: "terminal_failure",
          failureCode,
          recoveryState: "blocked",
          controlDeadlineAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(nativeRunFinalizations.runId, execution.binding.runId),
            eq(nativeRunFinalizations.companyId, execution.binding.companyId),
            eq(nativeRunFinalizations.issueId, execution.binding.issueId),
            isNull(nativeRunFinalizations.resultId),
            notInArray(nativeRunFinalizations.phase, ["committed", "terminal_failure"]),
            leaseOwner ? eq(nativeRunFinalizations.leaseOwner, leaseOwner) : isNull(nativeRunFinalizations.leaseOwner),
          ),
        );
      const updated = typeof (query as { returning?: unknown }).returning === "function"
        ? await (query as unknown as {
            returning: (fields: Record<string, unknown>) => Promise<Array<{ runId: string }>>;
          }).returning({ runId: nativeRunFinalizations.runId })
        : await query;
      if (Array.isArray(updated) && updated.length === 0) {
        logger.warn(
          { runId: execution.binding.runId, failureCode },
          "pre-execution native terminal failure settlement matched no finalization rows",
        );
        return;
      }
      await tx
        .update(heartbeatRuns)
        .set({
          nativePhase: "terminal_failure",
          nativePhaseUpdatedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(heartbeatRuns.id, execution.binding.runId),
            eq(heartbeatRuns.companyId, execution.binding.companyId),
          ),
        );
    };
    if (typeof db.transaction === "function") {
      await db.transaction(async tx => {
        await applyUpdates(tx as unknown as Db);
      });
    } else {
      await applyUpdates(db);
    }
  } catch (settlementError) {
    logger.warn(
      { err: settlementError, runId: execution.binding.runId, failureCode },
      "failed to record pre-execution native terminal failure code",
    );
  }
}

