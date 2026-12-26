import { readNativeAcceptedOutcome } from "./native-accepted-outcome.js";
import { NATIVE_SANDBOX_DISK_FULL, nativeSandboxDiskFullSourceCode } from "./native-sandbox-disk-full.js";
import { isNativeRunPayloadTooLarge, NATIVE_RUN_PAYLOAD_TOO_LARGE } from "./native-run-payload-too-large.js";
import { runFailureMessage } from "@paperclipai/shared";
import { NATIVE_PROVIDER_DURABLE_EVENT_TYPES } from "./native-retired-backup-source.js";
import { NATIVE_CLEANUP_SETTLING_MESSAGE, NATIVE_COMPLETED_TURN_CLEANUP_MESSAGE } from "./completed-turn-cleanup.js";
import { sandboxProviderFailureLabel } from "../remote-workspace-transport.js";
import { providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import { isProviderQuotaActionRequired } from "../provider-quota-reset.js";
import { nativeCancellationHasUnsettledOwner, notifyNativeCancellation, waitForNativeCancellation } from "./native-cancellation-delivery.js";
import { notifyNativeResultCommit } from "../native-result-commit-notifications.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { classifyPluginTaskResumeRefusal } from "../plugin-task-resume.js";
import { isNonRetryablePluginTaskError, PLUGIN_TASK_OPERATION_FAILED_CODE, PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE, readPluginTaskError, type PluginTaskDescription, type PluginTaskOperationErrorMetadata } from "../environment-task-runtime.js";
import { isRunnerRevisionMismatch, RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { findPermanentWorkspaceProviderFailureCode, findRetryableWorkspaceStorageSetupCode, WORKSPACE_PROVIDER_FAILED_CODE, type WorkspaceStorageRetryCode } from "../workspace-provider-failure.js";
import { hasPortableTaskOwnershipUnverifiedError, PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX } from "../plugin-task-ownership.js";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { retireResumedPluginRunnerTask } from "./plugin-runner-task-retirement.js";
import { findNativeFailedBeforeProviderTurn, NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE } from "./failed-before-provider-turn.js";
import { findNativePredecessorRetirementUnproven, NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE, NativePredecessorRetirementUnprovenError } from "./predecessor-retirement.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { nativeRetryCancellationEligible, rethrowNativeCancellationLockConflict, assertCancellationRequest, cancellationIntentId as callerCancellationIntentId, cancellationRequestId } from "./native-cancellation-request.js";
import { NativePermissionDeclinedError } from "./native-permission-decline.js";
import { AntigravityConnectionConfigurationError } from "./antigravity-connection-policy.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "../antigravity-swarm-refusal.js";
import { NATIVE_PREPARATION_FENCING_VERSION } from "./native-active-runs.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES, loadNativeRunnerCheckpointHeader, loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerNeverAuthenticated } from "./native-runner-checkpoint.js";
import { dirname, join, resolve } from "node:path";
import type { DurableRecoveryIdentity, HarnessRuntimeRequestResolution, PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { NativeFinalizationMissingError, NativeProviderSideEffectPendingError, NativeProviderStateIncompatibleError, NativeProviderTerminalFailure, NativeGovernedWaitSettlementPendingError, NativeSessionCleanupQuarantinedError, NativeSessionProtocolIntegrityError, inspectDurablePrpCheckpointHeader, inspectStagedRunAttachmentHeader } from "../../vendor/paperclip-runner/index.js";
import { type AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { NativeRunnerIngressAcquisitionError } from "./native-runner-execution-driver.js";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults } from "@paperclipai/db";
import { NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ, NATIVE_CURRENT_WAKE_COMMENTS_UNREAD } from "./current-wake-comments.js";
import { NATIVE_PROVIDER_SIDE_EFFECT_PENDING, NATIVE_PROVIDER_STATE_INCOMPATIBLE } from "./native-session-resume.js";
import { deterministicRunAttachFailure } from "./native-run-attach-failure.js";
import { REMOTE_RUNNER_RECOVERY_ERROR_CODE, attachRemoteRunnerRecoveryDiagnostic, formatRemoteRunnerRecoveryLabel, readRemoteRunnerRecoveryError, type RemoteRunnerRecoveryDiagnostic } from "./remote-runner-recovery-diagnostics.js";
import { classifyNativeAttachmentStagingRefusal, hasDeterministicStagedAttachmentRefusal, PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED, PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED, STAGED_ATTACHMENT_REFUSAL_ACTION, type NativeAttachmentStagingRefusalCode } from "./native-staged-attachment-diagnostics.js";
import { type RemoteWarmSessionRecovery } from "./remote-warm-session-recovery.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION, type NativeAuthoritativeIssueStatus, type NativeStatusDecision } from "./status-arbiter.js";
import { conflict } from "../../errors.js";
import { redactSensitiveText } from "../../redaction.js";
import { NativeRunnerOwnershipUnverifiedError, isNativeRunnerOwnershipHeld, nativeManualAdmissionHoldMatches, nativeManualAdmissionOwnerColumns, NATIVE_ADOPTED_RUNNER_AUTHENTICATION_TIMEOUT } from "./native-runner-ownership.js";
import { NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT, type NativeRestartRecoveryClaim, carriesSettledPredecessorSession } from "./native-restart-recovery.js";
import { NativeCancellationPendingRecoveryError, activeNativeSessions, nativeSessionStartups, waitForNativeSessionStartup } from "./native-session-registry.js";
import { NATIVE_SESSION_CANCELLATION_CLEANUP_GRACE_MS, nativeRuntimeRequestResolutions, pruneNativeRuntimeRequestResolutionCache } from "./native-session-executor.js";
import type { NativeRuntimeRequestResolution } from "./native-session-executor.js";

/**
 * The run's error text. A refused /swarm carries one plain sentence for the
 * person who asked (its provider failure), so the board and the agent's error
 * reason never show the Runner's command JSON; the raw text stays in the
 * recovery history's stderr tail for diagnostics.
 */
export function nativeStartupFailureMessage(
  sourceFailureCode: string,
  originalMessage: string,
  providerFailure: { message: string } | null,
): string {
  if (sourceFailureCode === ANTIGRAVITY_SWARM_UNAVAILABLE && providerFailure?.message.trim()) return providerFailure.message.trim();
  return runFailureMessage({ errorCode: sourceFailureCode, error: originalMessage })!;
}

export function nativeSessionFailureDisposition(
  attempt: number,
  now = new Date(),
  sourceFailureCode?: ReturnType<typeof nativeSessionFailureSourceCode>,
  options: { freshBootstrap?: boolean } = {},
) {
  const permanentFailure =
    // A same-run retry would meet the same unretired owner on the same sandbox;
    // the next run starts on a fresh one instead.
    sourceFailureCode === NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE ||
    sourceFailureCode === "runner_task_admission_rejected" ||
    sourceFailureCode === "runner_ingress_access_rejected" ||
    sourceFailureCode === "native_provider_runtime_missing" ||
    sourceFailureCode === "native_provider_model_rejected" ||
    sourceFailureCode === "native_provider_approval_required" ||
    sourceFailureCode === "native_event_replay_conflict" ||
    sourceFailureCode === "runner_remote_provider_artifact_incompatible" ||
    sourceFailureCode === "runner_remote_artifact_platform_mismatch" ||
    sourceFailureCode === "runner_remote_codex_artifact_unavailable" ||
    sourceFailureCode === "runner_remote_artifact_verification_failed" ||
    sourceFailureCode === "runner_remote_provider_verification_unavailable" && !options.freshBootstrap ||
    sourceFailureCode === "native_provider_terminal_failed" ||
    sourceFailureCode === NATIVE_PROVIDER_STATE_INCOMPATIBLE ||
    sourceFailureCode === NATIVE_PROVIDER_SIDE_EFFECT_PENDING ||
    sourceFailureCode === NATIVE_CURRENT_WAKE_COMMENTS_UNREAD ||
    sourceFailureCode === NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ ||
    sourceFailureCode === "native_session_cleanup_quarantined" ||
    sourceFailureCode === "native_adopted_runner_authentication_timeout" ||
    sourceFailureCode === "native_provider_usage_limit" ||
    sourceFailureCode === NATIVE_PROVIDER_SESSION_CLOSED ||
    sourceFailureCode === NATIVE_PROVIDER_STARTUP_REJECTED ||
    sourceFailureCode === NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER ||
    sourceFailureCode === NATIVE_HARNESS_STATE_MISMATCH ||
    sourceFailureCode === NATIVE_SANDBOX_DISK_FULL ||
    sourceFailureCode === NATIVE_RUN_PAYLOAD_TOO_LARGE ||
    sourceFailureCode === ANTIGRAVITY_SWARM_UNAVAILABLE ||
    sourceFailureCode === PLUGIN_TASK_OPERATION_FAILED_CODE ||
    sourceFailureCode === PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX ||
    sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED ||
    sourceFailureCode === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED ||
    sourceFailureCode === "dot_remote_workspace_access_unavailable";
  const permissionDeclined = sourceFailureCode === "native_permission_declined";
  const exhausted = permanentFailure || permissionDeclined || attempt >= 3;
  return {
    phase: exhausted
      ? ("terminal_failure" as const)
      : ("retryable_failure" as const),
    failureCode: permanentFailure || permissionDeclined || sourceFailureCode === "native_governed_wait_settlement_pending"
      ? sourceFailureCode!
      : exhausted
        ? ("native_session_retry_exhausted" as const)
        : ("native_session_interrupted" as const),
    nextAttemptAt: exhausted ? null : new Date(now.getTime() + 30_000),
  };
}

export function nativeAdmittedProviderAttemptLimit(claim: NativeRestartRecoveryClaim | null | undefined): number {
  return claim?.kind === "reattach_remote_runner" && claim.replaceUnansweredRunner === true
    ? NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT + 1 : NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT;
}

export function nativeUnansweredRunnerReplacementDisposition(
  disposition: ReturnType<typeof nativeSessionFailureDisposition>,
  input: { attempt: number; now: Date; adoptedRunnerUnanswered: boolean; replacing: boolean },
): ReturnType<typeof nativeSessionFailureDisposition> {
  if (!input.adoptedRunnerUnanswered || input.replacing || input.attempt !== NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT
    || disposition.failureCode !== "native_session_retry_exhausted") return disposition;
  return { phase: "retryable_failure", failureCode: "native_session_interrupted",
    nextAttemptAt: new Date(input.now.getTime() + 30_000) };
}

export function nativeSessionRecoveryProjection(input: {
  phase: "retryable_failure" | "terminal_failure";
  failureCode: string;
  agentId: string;
}) {
  const exhausted = input.phase === "terminal_failure";
  return {
    exhausted,
    issueStatus:
      exhausted &&
      input.failureCode !== NATIVE_ADOPTED_RUNNER_AUTHENTICATION_TIMEOUT
        ? ("blocked" as const)
        : null,
    recoveryOwner: exhausted
      ? { kind: "board" as const }
      : { kind: "agent" as const, agentId: input.agentId },
    recoveryActionOwnerType: exhausted
      ? ("board" as const)
      : ("agent" as const),
    recoveryActionOwnerAgentId: exhausted ? null : input.agentId,
    recoveryActionCause: input.failureCode,
    supersedeOnIdentityChange: true as const,
  };
}

/**
 * The Runner closed this run's provider session after a turn start whose prompt
 * may have reached the provider. Every later same-run `turn.start` is refused
 * the same way, and resending could duplicate the prompt, so the run stops and
 * the board offers Retry (a new run with a fresh provider session). A start the
 * Runner proved never dispatched is not classified and still retries.
 */
export const NATIVE_PROVIDER_SESSION_CLOSED = "native_provider_session_closed";
export const NATIVE_PROVIDER_SESSION_CLOSED_ACTION =
  "The provider session closed after a turn start that may have reached the provider, and this run cannot reopen it. Retry starts a new run with a fresh provider conversation and the saved task context.";
export const RUNNER_PROVIDER_SESSION_CLOSED = "provider_session_closed";

export const NATIVE_HARNESS_STATE_MISMATCH = "runner_harness_state_mismatch";

export function formatRemoteRunnerRecoverySummary(diagnostic: RemoteRunnerRecoveryDiagnostic): string {
  const parts = [formatRemoteRunnerRecoveryLabel(diagnostic)];
  const lastDiagnostic = diagnostic.runnerDiagnostics?.at(-1)?.trim();
  if (lastDiagnostic) {
    parts.push(redactSensitiveText(lastDiagnostic).replaceAll(/[\r\n]+/g, " ").slice(0, 200));
  }
  return parts.join(" ");
}

export function collectUnprovenCauseMessages(cause: unknown, reason: string | undefined): string {
  const seen = new Set<object>();
  const messages: string[] = [];
  let cursor = cause;
  for (let depth = 0; depth < 5 && cursor !== undefined && cursor !== null; depth++) {
    const raw =
      cursor instanceof Error
        ? cursor.message
        : typeof cursor === "string"
          ? cursor
          : "";
    const cleaned = redactSensitiveText(raw).replaceAll(/[\r\n]+/g, " ").trim();
    if (cleaned && cleaned !== REMOTE_RUNNER_RECOVERY_ERROR_CODE && !messages.some(entry => entry.includes(cleaned))) {
      messages.push(cleaned);
    }
    if (typeof cursor !== "object" || seen.has(cursor)) break;
    seen.add(cursor);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  const fallbackReason = typeof reason === "string"
    ? redactSensitiveText(reason).replaceAll(/[\r\n]+/g, " ").trim()
    : "";
  if (
    messages.length === 0 &&
    fallbackReason &&
    fallbackReason !== REMOTE_RUNNER_RECOVERY_ERROR_CODE
  ) {
    messages.push(fallbackReason);
  }
  return messages.join("; ").slice(0, 400);
}

export function formatRemoteWarmSessionUnprovenDetail(
  cause: unknown,
  reason: string | undefined,
  diagnostic: RemoteRunnerRecoveryDiagnostic | null,
): string {
  const diagnosticSummary = diagnostic ? formatRemoteRunnerRecoverySummary(diagnostic) : "";
  const causeText = collectUnprovenCauseMessages(cause, reason);
  const parts: string[] = [];
  if (diagnosticSummary) parts.push(`[${diagnosticSummary}]`);
  if (causeText) parts.push(causeText);
  return redactSensitiveText(parts.join(" ")).trim();
}

export async function retireAndRelaunchSettledWarmPluginTask<TBackend>(input: {
  target: AdapterExecutionTarget | null | undefined;
  warmConfigDigest: string | null;
  pluginTaskDescriptionTaskId?: string;
  recovery: Pick<RemoteWarmSessionRecovery, "identity" | "portableSourceTaskId" | "remote">;
  recovered?: { reason?: string; failureClass?: string; cause?: unknown } | null;
  failureCause: unknown;
  controlPlaneStatePath: string | null | undefined;
  preRecoveryControlPlaneStateBytes: Buffer | null;
  rotateStartupContext: () => Promise<NativeExecutionContext | undefined>;
  activateRelaunch: (options: {
    resumeFrom: string;
    replacementDescription: PluginTaskDescription;
  }) => Promise<void>;
  createBackend: () => Promise<TBackend>;
  signal?: AbortSignal;
  pollMs?: number;
  stopTimeoutMs?: number;
}): Promise<
  | { kind: "not_applicable" }
  | { kind: "relaunched"; backend: TBackend }
  | { kind: "unproven"; error: Error }
> {
  if (
    input.warmConfigDigest === null ||
    input.target?.kind !== "remote" ||
    input.target.transport !== "sandbox" ||
    !input.target.runnerTask
  ) {
    return { kind: "not_applicable" };
  }
  const runnerTask = input.target.runnerTask;
  const retainedTaskId =
    input.pluginTaskDescriptionTaskId ?? input.target.sandboxLeaseAcquisition?.providerLeaseId;
  const unprovenResult = (retirementError?: unknown): { kind: "unproven"; error: Error } => {
    const priorReason =
      input.recovered?.reason ??
      (input.failureCause instanceof Error ? input.failureCause.message : input.failureCause !== undefined ? String(input.failureCause) : "");
    if (retirementError === undefined) {
      return {
        kind: "unproven",
        error: createRemoteWarmSessionUnprovenError(
          input.recovery,
          input.recovered ?? {
            reason: priorReason,
            cause: input.failureCause,
          },
        ),
      };
    }
    const retirementMsg = retirementError instanceof Error ? retirementError.message : String(retirementError);
    const wrapped = new Error(priorReason ? `${retirementMsg}; prior_exit: ${priorReason}` : retirementMsg, {
      cause: retirementError,
    });
    const preservedDiagnostic =
      readRemoteRunnerRecoveryError(retirementError) ?? readRemoteRunnerRecoveryError(input.failureCause);
    if (preservedDiagnostic) {
      attachRemoteRunnerRecoveryDiagnostic(wrapped, preservedDiagnostic);
    }
    return {
      kind: "unproven",
      error: createRemoteWarmSessionUnprovenError(input.recovery, {
        reason: wrapped.message,
        cause: wrapped,
      }),
    };
  };
  if (!retainedTaskId) {
    return unprovenResult();
  }
  try {
    const retired = await retireResumedPluginRunnerTask(runnerTask, {
      expectedTaskId: retainedTaskId,
      requireRetainedSession: true,
      signal: input.signal,
      pollMs: input.pollMs,
      stopTimeoutMs: input.stopTimeoutMs,
    });
    if (!retired) {
      return unprovenResult(new Error("Plugin Runner retirement cancelled"));
    }
  } catch (retirementError) {
    return unprovenResult(retirementError);
  }
  // Rotate any startup context locked to `retainedTaskId` (e.g. via prefetchEndpoint
  // during `runner.resume.claim_released`) so `describe`'s replacement creation still
  // receives an active startup context without failing `native_execution_context_target_changed`.
  // Rotation runs outside the retirement catch so cancellation/expiry/authority errors propagate directly.
  const replacementContext = await input.rotateStartupContext();
  let description: PluginTaskDescription | undefined;
  try {
    const inspect = () =>
      runnerTask(
        { kind: "describe" },
        replacementContext ? { executionContext: replacementContext } : undefined,
      );
    const parsed = environmentTaskResultSchema.parse(
      await (replacementContext ? replacementContext.wait(inspect) : inspect()),
    );
    if (parsed.kind !== "description" || parsed.taskId === retainedTaskId) {
      return unprovenResult();
    }
    description = parsed;
  } catch (describeError) {
    return unprovenResult(describeError);
  }
  // Once `describe` has rotated the lease to the replacement task, post-retirement
  // filesystem, relaunch, or backend-creation errors must surface directly rather than
  // being misclassified as `NativePredecessorRetirementUnprovenError`.
  if (input.controlPlaneStatePath) {
    if (input.preRecoveryControlPlaneStateBytes) {
      mkdirSync(dirname(input.controlPlaneStatePath), { recursive: true, mode: 0o700 });
      const temporary = `${input.controlPlaneStatePath}.${randomUUID()}.tmp`;
      writeFileSync(temporary, input.preRecoveryControlPlaneStateBytes, { flag: "wx", mode: 0o600 });
      renameSync(temporary, input.controlPlaneStatePath);
    } else {
      rmSync(input.controlPlaneStatePath, { force: true });
    }
  }
  await input.activateRelaunch({
    resumeFrom: retainedTaskId,
    replacementDescription: description,
  });
  return { kind: "relaunched", backend: await input.createBackend() };
}

/**
 * Builds the error thrown when `remoteWarmRecovery` fails to adopt the idle
 * warm Runner (`recoverSession` returned `{ recovered: false }`).
 *
 * When reusing the predecessor's sandbox (`!portableSourceTaskId`), the prior
 * run was already proven succeeded/committed/settled and the current run has
 * started no provider work. Wrapping in `NativePredecessorRetirementUnprovenError`
 * triggers the bounded fresh-sandbox fallback instead of looping on the same
 * reused sandbox in `native_session_interrupted`. Portable moves already run on
 * a fresh sandbox and fail deterministically without replacing the sandbox.
 */
export function createRemoteWarmSessionUnprovenError(
  recovery: Pick<RemoteWarmSessionRecovery, "identity" | "portableSourceTaskId" | "remote">,
  recovered?: { reason?: string; failureClass?: string; cause?: unknown } | null,
): Error {
  const cause = recovered?.cause !== undefined
    ? recovered.cause
    : typeof recovered?.reason === "string" && recovered.reason.trim()
      ? new Error(recovered.reason.trim())
      : undefined;
  const diagnostic = readRemoteRunnerRecoveryError(cause);
  const detail = formatRemoteWarmSessionUnprovenDetail(cause, recovered?.reason, diagnostic);
  const refusal = new Error(
    detail
      ? `runner_state_identity_mismatch: remote_warm_session_unproven: ${detail}`
      : "runner_state_identity_mismatch: remote_warm_session_unproven",
    cause !== undefined ? { cause } : undefined,
  );
  let result: Error;
  if (!recovery.portableSourceTaskId && recovery.remote.providerLeaseId) {
    result = new NativePredecessorRetirementUnprovenError(
      recovery.identity.runId ?? null,
      recovery.remote.providerLeaseId,
      refusal,
    );
  } else if (recovered?.failureClass === "provider_state_incompatible") {
    result = new NativeProviderStateIncompatibleError(refusal.message, { cause: refusal });
  } else {
    result = refusal;
  }
  if (diagnostic) attachRemoteRunnerRecoveryDiagnostic(result, diagnostic);
  return result;
}
export const PERMANENT_HARNESS_STATE_MISMATCH_REASONS = new Set([
  "backup_without_reusable_lease",
  "backup_provider_identity_missing",
  "backup_directory_missing",
  "runner_state_invalid_json",
  "runner_identity",
  "provider_identity_incomplete",
  "provider_identity_changed",
  "restored_provider_identity_changed",
  "created_not_suspended",
  "checkpoint_identity_incomplete",
  "checkpoint_directory_missing",
]);
export function hasDeterministicPluginResumeRefusal(error: unknown): boolean {
  return classifyPluginTaskResumeRefusal(error) === "permanent";
}
export const PLUGIN_RESUME_REFUSAL_ACTION =
  "The saved plugin Runner session could not be authorized against its persisted lease state, so automatic retries stopped. Retry starts a new run with a fresh provider session.";
export const REFUSED_INTERRUPTED_START_ACTION =
  "The server restarted while this run was starting, and its saved session could not be restored there. A new run continues the task.";

export function harnessStateMismatchAction(error: unknown): string {
  if (hasDeterministicPluginResumeRefusal(error)) return PLUGIN_RESUME_REFUSAL_ACTION;
  if (hasDeterministicStagedAttachmentRefusal(error)) return STAGED_ATTACHMENT_REFUSAL_ACTION;
  return REFUSED_INTERRUPTED_START_ACTION;
}
export const NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER = "native_controller_journal_behind_runner";
export const NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER_ACTION =
  "The saved controller journal was behind its Runner, so the Runner refused this run's commands and no provider work began. Retry starts a new run, which reconciles the journal from the saved checkpoint before it opens the session, or stops with a precise error if it cannot.";
export const NATIVE_PROVIDER_STARTUP_REJECTED = "native_provider_startup_rejected";
export const NATIVE_PROVIDER_STARTUP_REJECTED_ACTION =
  "The provider refused to start a session, so no provider work began. Read the provider message and fix its cause in the agent's environment or AI connection if needed, then Retry. Retry starts a new run with a fresh provider session.";

export function deterministicProviderStartupFailure(error: unknown): boolean {
  const failure = providerFailureFromError(error);
  return failure?.phase === "startup" && (
    isProviderQuotaActionRequired({ resultJson: { providerFailure: failure } })
    || failure.retryability === "requires_action" && ["authentication", "permission", "invalid_request"].includes(failure.category)
  );
}

/** The Runner transport proved the failed runner settled and its process exited. */
export function nativeRunnerExitConfirmed(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (value.runnerExitConfirmed === true) return true;
  return nativeRunnerExitConfirmed(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => nativeRunnerExitConfirmed(item, depth + 1)));
}

export function runnerExitBeforeSessionOpenMessage(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (typeof value.message === "string" && /runnerd exited (?:while waiting for session\.open|unexpectedly)/.test(value.message)) return true;
  return runnerExitBeforeSessionOpenMessage(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => runnerExitBeforeSessionOpenMessage(item, depth + 1)));
}

export function nativeRunnerExitedBeforeSessionOpen(error: unknown): boolean {
  return nativeRunnerExitConfirmed(error) && runnerExitBeforeSessionOpenMessage(error);
}

export function nativeRecoveryCommandUnanswered(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  const message = typeof value.message === "string" ? value.message : "";
  if (message.startsWith("native_session_recovery_failed:")
    && /PRP command [\w.]+ timed out|runnerd exited while waiting for [\w.]+/.test(message)
    && !/mismatch|different|identity|authority|integrity|incompatible/i.test(message)) return true;
  if (value.code === "native_provider_recovery_deadline"
    || /^native session provider recovery timed out after \d+ms$/.test(message)) return true;
  return nativeRecoveryCommandUnanswered(value.cause, depth + 1);
}

/** Same provider, category and message (numbers ignored): a retry would meet the same fault. */
export function nativeStartupFailureSignature(failure: unknown): string | null {
  const value = record(failure);
  if (value.phase !== "startup" || typeof value.message !== "string" || !value.message.trim()) return null;
  return JSON.stringify([value.provider ?? null, value.category ?? null, value.message.replace(/\d+/g, "#").trim()]);
}

/**
 * On a remote target, a definite startup rejection retries on the same run
 * only when the Runner proved its failed runner exited (so no second runner
 * can own the sandbox) and the previous attempt did not fail with the same
 * startup error. Otherwise it ends at once with Retry. A deterministic
 * rejection never reaches here: it is already NATIVE_PROVIDER_STARTUP_REJECTED.
 *
 * A rate limit or an allowance with a reported reset can end as a usage-limit
 * hold, which retries the task at the reset like a limit reported on a turn.
 * A quota with no reset is already classified as an action-required refusal.
 */
export function nativeRemoteStartupRejectionCode<Code extends string>(
  sourceFailureCode: Code,
  error: unknown,
  remoteTarget: boolean,
  previousStartupSignature?: string | null,
): Code | typeof NATIVE_PROVIDER_STARTUP_REJECTED | "native_provider_usage_limit" {
  if (!remoteTarget || sourceFailureCode !== "provider_session_open_rejected") return sourceFailureCode;
  const failure = providerFailureFromError(error);
  if (failure?.phase !== "startup") return sourceFailureCode;
  if (nativeRunnerExitConfirmed(error) && !nativeRepeatedStartupFailure(error, previousStartupSignature)) return sourceFailureCode;
  return failure.category === "rate_limit" || failure.category === "quota_exhausted"
    ? "native_provider_usage_limit" : NATIVE_PROVIDER_STARTUP_REJECTED;
}

export function nativeRepeatedStartupFailure(error: unknown, previousStartupSignature: string | null | undefined): boolean {
  const current = nativeStartupFailureSignature(providerFailureFromError(error));
  return current !== null && current === previousStartupSignature;
}

/** The startup failure signature this run's previous failed attempt recorded. The
 * execution claim clears the saved failure, but its history entry remains. */
export function nativePreviousStartupFailureSignature(recoveryHistory: unknown): string | null {
  if (!Array.isArray(recoveryHistory)) return null;
  for (let index = recoveryHistory.length - 1; index >= 0; index -= 1) {
    const entry = record(recoveryHistory[index]);
    if (entry.disposition === "retryable_failure" || entry.disposition === "terminal_failure") {
      return typeof entry.startupFailureSignature === "string" ? entry.startupFailureSignature : null;
    }
  }
  return null;
}

export function nativeRepeatedStartupFailureAction(message: string): string {
  return `Provider startup failed the same way on consecutive attempts, so automatic retries stopped: "${message.slice(0, 500)}". No provider work began. Fix the cause in the agent's environment if needed, then Retry. Retry starts a new run with a fresh provider session.`;
}

/** Reads the Runner's closed class from an authenticated turn.start failure. */
export function runnerClosedTurnStartSession(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  const result = record(value.runnerCommandResult);
  if (result.commandType === "turn.start" && record(result.result).classification === RUNNER_PROVIDER_SESSION_CLOSED) {
    return true;
  }
  // The structured result can be lost when the failure is rewrapped; the
  // authenticated command failure text carries the same closed class.
  const message = error instanceof Error ? error.message : "";
  if (/\bPRP command turn\.start failed: \{.*"classification":"provider_session_closed"/.test(message)) return true;
  return runnerClosedTurnStartSession(value.cause, depth + 1);
}

export async function readSavedNativeAcceptedOutcome(db: Db, binding: { runId: string; companyId: string; issueId: string }, turnId: string | null) {
  const [row] = await db.select({ resultJson: nativeRunResults.resultJson }).from(nativeRunResults).where(and(
    eq(nativeRunResults.runId, binding.runId), eq(nativeRunResults.companyId, binding.companyId),
    eq(nativeRunResults.issueId, binding.issueId), eq(nativeRunResults.schemaStatus, "accepted"),
    turnId ? eq(nativeRunResults.turnId, turnId) : isNull(nativeRunResults.turnId),
  )).limit(1);
  return readNativeAcceptedOutcome(row?.resultJson);
}

export function nativeSessionFailureSourceCode(error: unknown, runnerSandboxDiskFull = false) {
  return nativeSandboxDiskFullSourceCode(classifyNativeSessionFailure(error), error, runnerSandboxDiskFull);
}

export function classifyNativeSessionFailure(
  error: unknown,
):
  | "native_permission_declined"
  | typeof NATIVE_RUN_PAYLOAD_TOO_LARGE
  | "native_provider_terminal_failed"
  | "native_governed_wait_settlement_pending"
  | typeof NATIVE_PROVIDER_STATE_INCOMPATIBLE
  | typeof NATIVE_PROVIDER_SIDE_EFFECT_PENDING
  | "native_provider_approval_required"
  | "native_provider_usage_limit"
  | typeof NATIVE_PROVIDER_SESSION_CLOSED
  | typeof NATIVE_PROVIDER_STARTUP_REJECTED
  | typeof NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER
  | typeof NATIVE_HARNESS_STATE_MISMATCH
  | "native_session_cleanup_quarantined"
  | "native_adopted_runner_authentication_timeout"
  | "runner_remote_provider_artifact_incompatible"
  | "runner_remote_artifact_platform_mismatch"
  | "runner_remote_codex_artifact_unavailable"
  | "runner_remote_artifact_verification_failed"
  | "runner_remote_provider_launch_unprepared"
  | "runner_remote_provider_verification_unavailable"
  | "provider_process_exited"
  | "provider_stdout_closed"
  | "provider_process_output_closed"
  | "provider_process_status_failed"
  | "provider_initialize_timeout"
  | "provider_initialize_protocol_error"
  | "provider_request_timeout"
  | "provider_request_protocol_error"
  | "provider_frame_too_large"
  | "provider_transport_failed"
  | "native_runner_process_exited"
  | "planning_mode_unsupported"
  | "native_event_replay_conflict"
  | "native_provider_runtime_missing"
  | "native_provider_model_rejected"
  | typeof NATIVE_CURRENT_WAKE_COMMENTS_UNREAD
  | typeof NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ
  | "provider_session_open_rejected"
  | typeof ANTIGRAVITY_SWARM_UNAVAILABLE
  | "provider_session_open_timeout"
  | "runner_task_admission_rejected"
  | "runner_ingress_access_rejected"
  | "runner_ingress_acquisition_failed"
  | "runner_ingress_startup_failed"
  | "local_runtime_api_listener_unavailable"
  | "dot_remote_workspace_access_unavailable"
  | typeof NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE
  | typeof NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE
  | typeof RUNNER_REVISION_MISMATCH_CODE
  | WorkspaceStorageRetryCode
  | typeof WORKSPACE_PROVIDER_FAILED_CODE
  | typeof PLUGIN_TASK_OPERATION_FAILED_CODE
  | typeof PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE
  | typeof PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX
  | NativeAttachmentStagingRefusalCode
  | "configuration_incomplete"
  | "native_session_interrupted" {
  if (findNativePredecessorRetirementUnproven(error)) return NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE;
  if (findNativeFailedBeforeProviderTurn(error)) return NATIVE_FAILED_BEFORE_PROVIDER_TURN_CODE;
  if (isRunnerRevisionMismatch(error)) return RUNNER_REVISION_MISMATCH_CODE;
  const retryableWorkspaceCode = findRetryableWorkspaceStorageSetupCode(error);
  if (retryableWorkspaceCode) return retryableWorkspaceCode;
  const permanentWorkspaceCode = findPermanentWorkspaceProviderFailureCode(error);
  if (permanentWorkspaceCode) return permanentWorkspaceCode;
  const pluginTaskError = readPluginTaskError(error);
  if (pluginTaskError && !pluginTaskError.workspaceFailureReason) {
    if (isNonRetryablePluginTaskError(pluginTaskError)) return PLUGIN_TASK_OPERATION_FAILED_CODE;
    if (pluginTaskError.rpcErrorCode) return PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE;
  }
  if (error instanceof NativePermissionDeclinedError) return "native_permission_declined";
  // A saved connection its target cannot use: no provider work began, and a
  // retry would meet the same configuration.
  if (error instanceof AntigravityConnectionConfigurationError) return NATIVE_PROVIDER_STARTUP_REJECTED;
  if (error instanceof NativeGovernedWaitSettlementPendingError) return "native_governed_wait_settlement_pending";
  if (error instanceof NativeProviderStateIncompatibleError) return NATIVE_PROVIDER_STATE_INCOMPATIBLE;
  if (error instanceof NativeProviderSideEffectPendingError) return NATIVE_PROVIDER_SIDE_EFFECT_PENDING;
  if (error instanceof NativeProviderTerminalFailure) {
    const terminalError = error as any;
    if (terminalError.providerCode === "approval_required") return "native_provider_approval_required";
    // A /swarm turn the swarm route failed by its own closed code (no result,
    // helpers timed out, a blocked escape): each automatic attempt is a full,
    // billed swarm, so the person decides whether to retry it. Interruptions
    // (a lost CLI process) keep their own code and still recover on their own.
    if (/^ANTIGRAVITY_SWARM_[A-Z_]+$/.test(terminalError.providerCode)) return ANTIGRAVITY_SWARM_UNAVAILABLE;
    // Failed terminals retain their security meaning across the provider facade.
    // A stopped process is insufficient evidence to recover an integrity breach.
    if (
      /(?:binding_mismatch|start_mismatch|replay_conflict|digest_mismatch|invalid_semantic_result|conflicting_semantic_result|provider_event_type_invalid)/.test(
        terminalError.providerCode,
      )
    )
      return "native_event_replay_conflict";
    // The runner marks a non-recoverable rejection of the selected model in the
    // terminal message; it needs a model choice, not a generic provider failure.
    if (!terminalError.recoverable && /^native_provider_model_rejected:/.test(terminalError.message))
      return "native_provider_model_rejected";
    // The event stream closed because the runner process itself exited. The
    // runner transport names that cause first in the closed-stream message; it
    // is runner loss, not a provider verdict on its session.
    if (terminalError.providerCode === "notification_transport_failed"
      && /^Notification transport failed closed: (?:native_runner_process_exited|native_adopted_runner_exited): /.test(terminalError.message))
      return "native_runner_process_exited";
    if (isNativeRunPayloadTooLarge(error)) return NATIVE_RUN_PAYLOAD_TOO_LARGE;
    return "native_provider_terminal_failed";
  }
  if (error instanceof NativeFinalizationMissingError) {
    return (error as any).dispositionRecoveryAttempted
      ? "native_provider_terminal_failed"
      : "native_session_interrupted";
  }
  if (error instanceof NativeSessionProtocolIntegrityError)
    return "native_event_replay_conflict";
  if (error instanceof NativeSessionCleanupQuarantinedError)
    return "native_session_cleanup_quarantined";
  if (error instanceof NativeRunnerIngressAcquisitionError) {
    return error.failure.httpStatus === 401 || error.failure.httpStatus === 403
      ? "runner_ingress_access_rejected" : "runner_ingress_acquisition_failed";
  }
  if (runnerClosedTurnStartSession(error)) return NATIVE_PROVIDER_SESSION_CLOSED;
  const message = error instanceof Error ? error.message : String(error);
  if (/"code":"controller_sequence_mismatch"/.test(message)) return NATIVE_CONTROLLER_JOURNAL_BEHIND_RUNNER;
  if (isNativeRunPayloadTooLarge(error)) return NATIVE_RUN_PAYLOAD_TOO_LARGE;
  if (/^(?:runner_ingress_unavailable: runnerd exited unexpectedly with code 1: )?runner_task_admission_rejected: (session_state_unavailable|account_binding_mismatch)$/.test(message)) {
    return "runner_task_admission_rejected";
  }
  // Permanent saved-identity and backup-state mismatches cannot be resolved by
  // retrying unchanged state, so classify them as runner_harness_state_mismatch.
  // Transient/read failures (provider_state_unreadable, resumed_unavailable,
  // resumed_not_suspended, restore_target_unavailable, checkpoint_source_unavailable,
  // bootstrap_target_unavailable) stay retryable on reusable sandboxes (non-reusable
  // restarts are handled by refusedInterruptedStart).
  const harnessStateMismatch = /\brunner_harness_state_mismatch:\s*([a-z0-9_]+)\b/i.exec(message)?.[1]?.toLowerCase();
  if (harnessStateMismatch && PERMANENT_HARNESS_STATE_MISMATCH_REASONS.has(harnessStateMismatch)) {
    return NATIVE_HARNESS_STATE_MISMATCH;
  }
  // Plugin Runner lease/resume identity refusals, unproven portable warm
  // recovery, and unproven staged attachment recovery are deterministic
  // saved-state mismatches: retrying the same run against unchanged persisted
  // lease/checkpoint/sandbox state repeats the refusal.
  if (
    /\bPlugin Runner (?:resume|state) identity mismatch\b/.test(message)
    || /\brunner_state_identity_mismatch:\s*remote_warm_session_unproven\b/.test(message)
    || hasDeterministicPluginResumeRefusal(error)
    || hasDeterministicStagedAttachmentRefusal(error)
  ) {
    return NATIVE_HARNESS_STATE_MISMATCH;
  }
  if (hasPortableTaskOwnershipUnverifiedError(error)) {
    return PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX;
  }
  const attachmentStagingRefusal = classifyNativeAttachmentStagingRefusal(error);
  if (attachmentStagingRefusal) {
    return attachmentStagingRefusal;
  }
  if (/classification=runtime_package_missing\)/.test(message))
    return "native_provider_runtime_missing";
  if (/native_provider_model_rejected/i.test(message))
    return "native_provider_model_rejected";
  if (/native_adopted_runner_authentication_timeout/i.test(message)) {
    return "native_adopted_runner_authentication_timeout";
  }
  // Match a leading runner-exit cause before scanning appended diagnostics so
  // saved runner stderr/diagnostics text (such as "Codex provider failed")
  // cannot hijack runner-loss classification.
  if (
    !/\brunner_process_termination_unconfirmed\b/i.test(message) &&
    /^(?:codex_turn_start_protocol_failure:\s*notification_transport_failed:\s*Notification transport failed closed:\s*)?(?:native_adopted_runner_exited|native_runner_process_exited): /i.test(
      message,
    )
  ) {
    return "native_runner_process_exited";
  }
  if (/runner_remote_provider_launch_unprepared/i.test(message)) {
    return "runner_remote_provider_launch_unprepared";
  }
  if (/runner_remote_provider_artifact_incompatible/i.test(message)) {
    return "runner_remote_provider_artifact_incompatible";
  }
  if (/runner_remote_artifact_platform_mismatch/i.test(message)) {
    return "runner_remote_artifact_platform_mismatch";
  }
  if (/runner_remote_codex_artifact_unavailable/i.test(message)) {
    return "runner_remote_codex_artifact_unavailable";
  }
  if (/runner_remote_artifact_verification_failed/i.test(message) && !/\btimedOut=true\b/i.test(message)) {
    return "runner_remote_artifact_verification_failed";
  }
  if (/runner_remote_provider_verification_unavailable/i.test(message)) {
    return "runner_remote_provider_verification_unavailable";
  }
  if (/provider_process_exited/i.test(message)) {
    return "provider_process_exited";
  }
  if (/provider_stdout_closed/i.test(message)) {
    return "provider_stdout_closed";
  }
  if (/provider_process_output_closed/i.test(message)) {
    return "provider_process_output_closed";
  }
  if (/provider_process_status_failed/i.test(message)) {
    return "provider_process_status_failed";
  }
  if (/provider_initialize_timeout/i.test(message)) {
    return "provider_initialize_timeout";
  }
  if (/provider_initialize_protocol_error/i.test(message)) {
    return "provider_initialize_protocol_error";
  }
  if (/provider_request_timeout/i.test(message)) {
    return "provider_request_timeout";
  }
  if (/provider_request_protocol_error/i.test(message)) {
    return "provider_request_protocol_error";
  }
  if (/provider_frame_too_large|stdout frame exceeded/i.test(message)) {
    return "provider_frame_too_large";
  }
  if (
    /provider_transport_failed|invalid JSON-RPC|provider failed/i.test(message)
  ) {
    return "provider_transport_failed";
  }
  if (/native_event_replay_conflict/i.test(message)) {
    return "native_event_replay_conflict";
  }
  if (
    !/\brunner_process_termination_unconfirmed\b/i.test(message) &&
    /native_runner_process_exited|native_adopted_runner_exited|runnerd exited|runnerd? process failed/i.test(
      message,
    )
  ) {
    return "native_runner_process_exited";
  }
  if (/planning_mode_unsupported/i.test(message)) {
    return "planning_mode_unsupported";
  }
  if (message.toLowerCase().includes(NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ.toLowerCase())) {
    return NATIVE_CURRENT_WAKE_COMMENTS_CHANGED_AFTER_READ;
  }
  if (message.toLowerCase().includes(NATIVE_CURRENT_WAKE_COMMENTS_UNREAD.toLowerCase())) {
    return NATIVE_CURRENT_WAKE_COMMENTS_UNREAD;
  }
  // A definite run.attach command rejection cannot succeed on a same-run retry:
  // the Runner already refused the saved session/profile or found unsettled
  // prior work and exited. Unsettled work requires reconciliation; profile or
  // session incompatibility stops this run so the next run starts fresh.
  const runAttachRefusal = deterministicRunAttachFailure(message);
  if (runAttachRefusal) return runAttachRefusal;
  // The runner reported a definite session.open outcome. That command runs
  // before any prompt, so provider work cannot have started. An indeterminate
  // outcome stays generic.
  if (/\bPRP command session\.open (?:failed|rejected): /.test(message)) {
    // The sidecar's closed classification says the provider cannot run the
    // selected model. A same-run bootstrap retry would open the same session
    // and fail the same way, so this needs a model choice, not a retry.
    if (/classification=(?:requested_model_unsupported|grok_model_mismatch)\)/.test(message)) {
      return "native_provider_model_rejected";
    }
    // The swarm route refused this /swarm (typed, with its own plain message).
    // Every automatic attempt would refuse the same way, so it waits for the user.
    if (/classification=antigravity_swarm_[a-z_]+\)/.test(message)) return ANTIGRAVITY_SWARM_UNAVAILABLE;
    // The Runner and its provider process disagree on the request contract, or the
    // operator grant does not cover this execution: the same run cannot open again.
    if (/classification=(?:sidecar_request_invalid|candidate_admission_invalid)\)/.test(message)) {
      return NATIVE_PROVIDER_STARTUP_REJECTED;
    }
    if (deterministicProviderStartupFailure(error)) return NATIVE_PROVIDER_STARTUP_REJECTED;
    return "provider_session_open_rejected";
  }
  // The controller stopped waiting for session.open while runner startup was
  // still incomplete: the transport reports its startup failure code only
  // before startup completes, and session.open precedes every prompt. The
  // outcome is unknown, so durable evidence (no provider event, no checkpoint)
  // still decides whether a same-run bootstrap retry is safe.
  if (/^(?:runner_local_connect_failed|runner_direct_wss_failed|runner_ingress_unavailable): PRP command session\.open timed out(?: \([^()]*\))?$/.test(message)) {
    return "provider_session_open_timeout";
  }
  // This process has no HTTP listener (graceful shutdown closes it first), so
  // the control plane cannot hand a runner its callback origin. The lookup runs
  // before any runner or provider process is created.
  if (/\blocal_runtime_api_listener_unavailable\b/.test(message)) {
    return "local_runtime_api_listener_unavailable";
  }
  if (runnerIngressConnectionFailure(error)) return "runner_ingress_startup_failed";
  if (/\bdot_remote_workspace_access_unavailable\b/.test(message)) {
    return "dot_remote_workspace_access_unavailable";
  }
  if (sandboxProviderFailureLabel(error).label === "sandbox_not_running") {
    return "provider_transport_failed";
  }
  return "native_session_interrupted";
}

export function runnerIngressConnectionFailure(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  if (value.code === "runner_connection_lease_expired") return false;
  if (typeof value.message === "string"
    && /^runner_ingress_(?:auth_failed|unavailable): (?:Runner ingress did not complete PRP authentication before the deadline|Runner ingress connection failed)\.$/.test(value.message)) return true;
  return runnerIngressConnectionFailure(value.cause, depth + 1);
}

export const NATIVE_PROVIDER_SIDE_EFFECT_PENDING_ACTION =
  "The saved provider session has an unfinished provider turn, or a tool call whose result never reached the runner, so Paperclip did not replace the session or retry it. Reconcile the action: check whether it ran and record the outcome. The task then continues in a fresh provider session in the same workspace. The saved session and workspace are unchanged.";

export const RUNNER_TASK_ADMISSION_REJECTED_ACTION =
  "The execution provider refused to start this task. Review the admission reason before retrying. Automatic retries are stopped.";

export const NATIVE_PROVIDER_STATE_INCOMPATIBLE_ACTION =
  "The current runner cannot restore this task's saved provider session, so retrying this run cannot succeed. Retry the task to continue in a fresh provider session with the same workspace. The earlier provider conversation is not carried over.";

export const NATIVE_STARTUP_MODEL_REJECTED_ACTION =
  "The provider could not start the selected model before any provider work began. Choose a supported model for this agent, then retry the task. Automatic retries are stopped.";

// The provider session opened, then the provider refused the selected model on
// the turn. The task needs a model choice, not a reconciliation of session state.
export const NATIVE_TURN_MODEL_REJECTED_ACTION =
  "The provider rejected the selected model. Choose a supported model for this agent, then retry the task. Automatic retries are stopped.";

// The cleanup gate needs no person: environment release proves the old
// runner, provider and tools stopped, and the agent continues on its next wake.
export const nativeCleanupRefusalAction = (completedTurnCleanup: boolean) => completedTurnCleanup
  ? NATIVE_COMPLETED_TURN_CLEANUP_MESSAGE
  : `${NATIVE_CLEANUP_SETTLING_MESSAGE} Send a message to continue; it starts once the previous session has stopped.`;

export const PROVIDER_DURABLE_EVENT_TYPES = NATIVE_PROVIDER_DURABLE_EVENT_TYPES;

export type NativeRecoveryMode =
  "bootstrap_retry" | "exact_checkpoint_resume" | "ambiguous_state";

export const PRE_SESSION_PLUGIN_TASK_OPERATIONS: ReadonlySet<PluginTaskOperationErrorMetadata["operation"]> = new Set([
  "describe",
  "prepare",
  "check_project_auth",
]);

export async function nativeProviderRecoveryEvidence(input: {
  db: Db;
  runId: string;
  sourceFailureCode: ReturnType<typeof nativeSessionFailureSourceCode>;
  pluginTaskError?: PluginTaskOperationErrorMetadata | null;
  bootstrap?: {
    binding: { companyId: string; issueId: string; runId: string };
    identity: DurableRecoveryIdentity;
    transientIngressFailure: boolean;
  };
} & (
  | { executionTargetKind: AdapterExecutionTarget["kind"]; metadataOnly?: never }
  | { metadataOnly: true; executionTargetKind?: never }
)): Promise<{
  recoveryMode: NativeRecoveryMode;
  providerSessionEstablished: boolean;
  providerEventsExist: boolean;
  checkpointExists: boolean;
  unclaimedBootstrap?: { fingerprint: string };
}> {
  const needsPersistedPluginTaskError =
    input.sourceFailureCode === PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE
    && input.pluginTaskError === undefined;
  const run = await input.db
    .select({
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
      ...(needsPersistedPluginTaskError
        ? {
            pluginTaskError: sql<unknown>`case when coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? 'pluginTaskError' then ${heartbeatRuns.resultJson}->'pluginTaskError' else null end`,
          }
        : {}),
      companyId: heartbeatRuns.companyId, nativeIssueId: heartbeatRuns.nativeIssueId,
      nativeSessionId: heartbeatRuns.nativeSessionId, runnerInstanceId: heartbeatRuns.runnerInstanceId,
      id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, input.runId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const checkpoint = record(run?.runnerProfileJson).sessionCheckpoint;
  const checkpointRecord = record(checkpoint);
  const checkpointExists = Object.keys(checkpointRecord).length > 0;
  const providerSessionEstablished =
    (typeof checkpointRecord.providerSessionId === "string" &&
      checkpointRecord.providerSessionId.length > 0) ||
    Object.keys(record(checkpointRecord.providerIdentity)).length > 0;
  const durableEvents = await input.db
    .select({ eventType: heartbeatRunEvents.eventType })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.runId, input.runId),
        inArray(heartbeatRunEvents.eventType, [
          ...PROVIDER_DURABLE_EVENT_TYPES,
        ]),
      ),
    )
    .limit(1);
  const providerEventsExist = durableEvents.some((event) =>
    PROVIDER_DURABLE_EVENT_TYPES.has(event.eventType),
  );
  const unclaimedBootstrap = !checkpointExists && !providerEventsExist && input.bootstrap
    && input.bootstrap.binding.runId === input.runId && run?.companyId === input.bootstrap.binding.companyId
    && run.nativeIssueId === input.bootstrap.binding.issueId && run.nativeSessionId === input.bootstrap.identity.normalizedSessionId
    && run.runnerInstanceId === input.bootstrap.identity.runnerInstanceId
    ? await loadNativeUnclaimedBootstrapCheckpoint(input.db, input.bootstrap.binding, input.bootstrap.identity)
    : null;
  const checkpointLooksCarriedAdmissionOnly = checkpointExists && !providerEventsExist && !!run
    && checkpointRecord.cursor == null && checkpointRecord.activeTurnId == null
    && checkpointRecord.semanticResult == null && checkpointRecord.terminal == null
    && (!Array.isArray(checkpointRecord.terminalTurns) || checkpointRecord.terminalTurns.length === 0)
    && (checkpointRecord.pendingRuntimeRequests == null || (Array.isArray(checkpointRecord.pendingRuntimeRequests)
      && checkpointRecord.pendingRuntimeRequests.length === 0));
  let controllerCheckpointMatches = true;
  let controllerCheckpointAbsent = false;
  let controllerCheckpointNeverAuthenticated = false;
  if (input.executionTargetKind === "remote" && checkpointRecord.backendKind === "runner"
    && record(run?.runnerProfileJson).nativePreparationFencingVersion === NATIVE_PREPARATION_FENCING_VERSION) {
    controllerCheckpointMatches = false;
    if (run?.nativeIssueId && run.nativeSessionId && run.runnerInstanceId) {
      const binding = { companyId: run.companyId, issueId: run.nativeIssueId, runId: input.runId };
      const header = await loadNativeRunnerCheckpointHeader(input.db, binding);
      controllerCheckpointAbsent = !header;
      if (header && Buffer.byteLength(header) <= NATIVE_CHECKPOINT_HEADER_INSPECTION_MAX_BYTES) {
        const identity = inspectDurablePrpCheckpointHeader(header);
        const staged = inspectStagedRunAttachmentHeader(header);
        const expected = { runId: input.runId, normalizedSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId };
        const matches = (candidate: unknown) => Object.entries(expected).every(([key, value]) => record(candidate)[key] === value);
        controllerCheckpointMatches = matches(identity) || Boolean(staged && matches(staged.attachment.targetIdentity));
        if (controllerCheckpointMatches && checkpointLooksCarriedAdmissionOnly) {
          controllerCheckpointNeverAuthenticated = await nativeRunnerNeverAuthenticated(
            input.db,
            binding,
            expected,
            { allowContinuationRotation: true },
          );
        }
      }
    }
  }
  const persistedPluginTaskError =
    run && "pluginTaskError" in run ? run.pluginTaskError : undefined;
  const pluginTaskError = input.pluginTaskError !== undefined
    ? input.pluginTaskError
    : readPluginTaskError({ pluginTaskError: persistedPluginTaskError });
  const preSessionPluginTaskUnavailable =
    input.sourceFailureCode === PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE
    && pluginTaskError !== null
    && pluginTaskError.retryable === true
    && !isNonRetryablePluginTaskError(pluginTaskError)
    && PRE_SESSION_PLUGIN_TASK_OPERATIONS.has(pluginTaskError.operation);
  const definitelyPreSession = new Set<
    ReturnType<typeof nativeSessionFailureSourceCode>
  >([
    "runner_remote_provider_artifact_incompatible",
    "runner_remote_provider_launch_unprepared",
    "provider_process_exited",
    "provider_stdout_closed",
    "provider_process_output_closed",
    "provider_process_status_failed",
    "provider_initialize_timeout",
    "provider_initialize_protocol_error",
    "provider_request_timeout",
    "provider_request_protocol_error",
    "native_runner_process_exited",
    "provider_session_open_rejected",
    NATIVE_PROVIDER_STARTUP_REJECTED,
    "provider_session_open_timeout",
    "local_runtime_api_listener_unavailable",
    "dot_remote_workspace_access_unavailable",
  ]).has(input.sourceFailureCode)
    || preSessionPluginTaskUnavailable
    || input.sourceFailureCode === "runner_remote_provider_verification_unavailable" && !!input.bootstrap
    || (input.sourceFailureCode === "runner_ingress_startup_failed"
    && !checkpointExists && !providerEventsExist && !!run?.nativeIssueId && !!run.nativeSessionId && !!run.runnerInstanceId
    && await nativeRunnerNeverAuthenticated(input.db, { companyId: run.companyId, issueId: run.nativeIssueId, runId: run.id },
      { runId: run.id, normalizedSessionId: run.nativeSessionId, runnerInstanceId: run.runnerInstanceId }));
  // A pre-session failure (such as a graceful drain's closed runtime API
  // listener or runnerd exiting before PRP authentication) before any provider
  // work may still carry its settled predecessor's provider session, rebound at
  // admission with no cursor, turn, result or request of its own. When this run
  // has no controller checkpoint or only an unauthenticated bootstrap/rotation
  // checkpoint and no provider event, that carried session is not this run's
  // provider work: retry its startup on the same run instead of claiming an
  // exact checkpoint resume or holding the task for a manual Retry.
  const carriedAdmissionCheckpointOnly = checkpointLooksCarriedAdmissionOnly
    && (definitelyPreSession
      || (input.sourceFailureCode === "runner_ingress_startup_failed" && controllerCheckpointNeverAuthenticated))
    && (controllerCheckpointAbsent || controllerCheckpointNeverAuthenticated)
    && await carriesSettledPredecessorSession(input.db, run, checkpointRecord.providerSessionId);
  if (carriedAdmissionCheckpointOnly) {
    return {
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: true,
    };
  }
  if (
    checkpointExists &&
    providerSessionEstablished &&
    controllerCheckpointMatches &&
    record(checkpointRecord.terminal).runTerminalState !== "failed"
  ) {
    return {
      recoveryMode: "exact_checkpoint_resume",
      providerSessionEstablished: true,
      providerEventsExist,
      checkpointExists,
    };
  }
  if (!checkpointExists && !providerEventsExist && (definitelyPreSession
    || unclaimedBootstrap && input.bootstrap?.transientIngressFailure)) {
    return {
      recoveryMode: "bootstrap_retry",
      providerSessionEstablished: false,
      providerEventsExist: false,
      checkpointExists: false,
      ...(unclaimedBootstrap ? { unclaimedBootstrap: { fingerprint: unclaimedBootstrap.fingerprint } } : {}),
    };
  }
  return {
    recoveryMode: "ambiguous_state",
    providerSessionEstablished:
      providerSessionEstablished || providerEventsExist,
    providerEventsExist,
    checkpointExists,
    ...(unclaimedBootstrap ? { unclaimedBootstrap: { fingerprint: unclaimedBootstrap.fingerprint } } : {}),
  };
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export type FirstAgentEventKind =
  | "reasoning"
  | "agentMessage"
  | "toolCall"
  | "dynamicToolCall";

/** Returns the first provider activity worth measuring after turn.started. */
export function firstMeaningfulAgentEventKind(
  event: Pick<PrpEvent, "eventType" | "payload">,
): FirstAgentEventKind | null {
  const payload = record(event.payload);
  if (event.eventType === "tool.execution.started") {
    return typeof payload.executionId === "string" &&
      payload.executionId.trim()
      ? "toolCall"
      : null;
  }
  if (
    event.eventType !== "item.started" &&
    event.eventType !== "item.delta" &&
    event.eventType !== "item.completed"
  ) return null;
  const kind = payload.kind;
  if (
    kind !== "reasoning" &&
    kind !== "agentMessage" &&
    kind !== "toolCall" &&
    kind !== "dynamicToolCall"
  ) return null;
  if (event.eventType !== "item.delta") return kind;
  const text = [payload.text, payload.delta, payload.content].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return text ? kind : null;
}

export type NativeSessionSteeringState = {
  disposition: "available" | "unsupported" | "temporarily_unavailable";
  activeTurnId: string | null;
};

export class NativeSessionSteeringError extends Error {
  constructor(
    readonly code:
      | "steering_unsupported"
      | "steering_temporarily_unavailable"
      | "steering_stale_turn"
      | "steering_timeout"
      | "steering_rejected",
    message: string,
  ) {
    super(message);
    this.name = "NativeSessionSteeringError";
  }
}

export class NativeRuntimeRequestResolutionError extends Error {
  constructor(
    readonly code:
      | "native_session_not_active"
      | "runtime_request_resolution_unsupported"
      | "runtime_request_stale_turn"
      | "runtime_request_resolution_conflict",
    message: string,
  ) {
    super(message);
    this.name = "NativeRuntimeRequestResolutionError";
  }
}

/** Resolve a provider runtime request on an in-process native backend. */
export async function resolveNativeRuntimeRequest(input: {
  runId: string;
  requestId: string;
  turnId: string;
  resolution: HarnessRuntimeRequestResolution;
  commandId?: string;
  /**
   * Revalidate the caller's durable lifecycle and authorization immediately
   * before the provider mutation. Capability and snapshot reads above this
   * edge are asynchronous, so route-level checks performed before entering
   * this helper are not sufficient to authorize the eventual dispatch.
   */
  authorizeBeforeDispatch: () => Promise<void>;
}): Promise<{ commandId: string }> {
  const active = activeNativeSessions.get(input.runId);
  if (!active) {
    throw new NativeRuntimeRequestResolutionError(
      "native_session_not_active",
      "The active native session is not attached.",
    );
  }
  const capabilities = await active.session.capabilities();
  if (
    !capabilities.runtimeRequestResolution ||
    active.session.resolveRuntimeRequest === undefined
  ) {
    throw new NativeRuntimeRequestResolutionError(
      "runtime_request_resolution_unsupported",
      "This native session does not resolve runtime requests in-process.",
    );
  }
  const snapshot = await active.session.snapshot();
  if (snapshot.activeTurnId !== input.turnId) {
    throw new NativeRuntimeRequestResolutionError(
      "runtime_request_stale_turn",
      "The runtime request belongs to a turn that is no longer active.",
    );
  }

  const key = `${input.runId}:${input.requestId}`;
  const fingerprint = JSON.stringify({
    turnId: input.turnId,
    resolution: input.resolution,
  });
  const prior = nativeRuntimeRequestResolutions.get(key);
  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      throw new NativeRuntimeRequestResolutionError(
        "runtime_request_resolution_conflict",
        "A different response was already submitted for this runtime request.",
      );
    }
    await prior.pending;
    return { commandId: prior.commandId };
  }

  const commandId = input.commandId ?? `native-runtime-response:${randomUUID()}`;
  // Reserve the request key before yielding to authorization or provider I/O.
  // This makes duplicate retries join one dispatch and makes a conflicting
  // response fail closed even while the first authorization check is pending.
  const pending = Promise.resolve().then(async () => {
    await input.authorizeBeforeDispatch();
    if (activeNativeSessions.get(input.runId) !== active) {
      throw new NativeRuntimeRequestResolutionError(
        "native_session_not_active",
        "The active native session changed before the response was dispatched.",
      );
    }
    await active.session.resolveRuntimeRequest!({
      requestId: input.requestId,
      turnId: input.turnId,
      resolution: input.resolution,
      commandId,
    });
  });
  const resolution: NativeRuntimeRequestResolution = {
    runId: input.runId,
    fingerprint,
    commandId,
    pending,
    completedAt: null,
  };
  nativeRuntimeRequestResolutions.set(key, resolution);
  try {
    await pending;
    resolution.completedAt = Date.now();
    pruneNativeRuntimeRequestResolutionCache();
    return { commandId };
  } catch (error) {
    if (nativeRuntimeRequestResolutions.get(key) === resolution) {
      nativeRuntimeRequestResolutions.delete(key);
    }
    throw error;
  }
}

export async function getNativeSessionSteeringState(
  runId: string,
): Promise<NativeSessionSteeringState> {
  const active = activeNativeSessions.get(runId);
  if (!active)
    return { disposition: "temporarily_unavailable", activeTurnId: null };
  const capabilities = await active.session.capabilities();
  if (!capabilities.steering || !active.session.steer) {
    return { disposition: "unsupported", activeTurnId: null };
  }
  const snapshot = await active.session.snapshot();
  return {
    disposition: snapshot.activeTurnId
      ? "available"
      : "temporarily_unavailable",
    activeTurnId: snapshot.activeTurnId ?? null,
  };
}

// Receipts live as long as this controller process. Durable identity reservations
// hold credential acquisition after a restart until a provider receipt is known.
export const steeringDeliveries = new Map<string, Promise<{ turnId: string }>>();
export function clearSteeringDeliveries(runId: string) {
  for (const key of steeringDeliveries.keys())
    if (key.startsWith(`${runId}:`)) steeringDeliveries.delete(key);
}

/** Dispatches a true same-turn steering message and resolves only after ack. */
export async function steerNativeSession(input: {
  runId: string;
  message: string;
  correlationId: string;
  timeoutMs?: number;
  onAcknowledged?: () => Promise<void>;
}): Promise<{ turnId: string }> {
  const active = activeNativeSessions.get(input.runId);
  if (!active) {
    throw new NativeSessionSteeringError(
      "steering_temporarily_unavailable",
      "The active native session is not attached.",
    );
  }
  const capabilities = await active.session.capabilities();
  if (!capabilities.steering || !active.session.steer) {
    throw new NativeSessionSteeringError(
      "steering_unsupported",
      "This provider does not support same-turn steering.",
    );
  }
  const snapshot = await active.session.snapshot();
  const turnId = snapshot.activeTurnId ?? null;
  if (!turnId) {
    throw new NativeSessionSteeringError(
      "steering_stale_turn",
      "The target turn is no longer active.",
    );
  }

  const deliveryKey = `${input.runId}:${input.correlationId}`;
  let delivery = steeringDeliveries.get(deliveryKey);
  if (!delivery) {
    delivery = active.session
      .steer({
        turnId,
        message: { role: "user", text: input.message },
        correlationId: input.correlationId,
      })
      .then(() => ({ turnId }));
    steeringDeliveries.set(deliveryKey, delivery!);
    void delivery!.catch(() => {
      steeringDeliveries.delete(deliveryKey);
    });
  }
  // The route still serializes queue mutations on the task until acknowledgement.
  // Reconciliation can acquire that task lock after success or a timeout; never
  // join it from the provider's acknowledgement path.
  if (input.onAcknowledged)
    void delivery!.then(input.onAcknowledged).catch(() => undefined);
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    const acknowledged = await Promise.race([
      delivery!,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new NativeSessionSteeringError(
                "steering_timeout",
                "The provider did not acknowledge steering in time.",
              ),
            ),
          input.timeoutMs ?? 10_000,
        );
      }),
    ]);
    return acknowledged;
  } catch (error) {
    if (error instanceof NativeSessionSteeringError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/stale|terminal|active turn/i.test(message)) {
      throw new NativeSessionSteeringError(
        "steering_stale_turn",
        "The target turn is no longer active.",
      );
    }
    if (/unsupported|unavailable|capability/i.test(message)) {
      throw new NativeSessionSteeringError(
        "steering_unsupported",
        "This provider does not support same-turn steering.",
      );
    }
    throw new NativeSessionSteeringError(
      "steering_rejected",
      "The provider rejected the steering message.",
    );
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export const nativeCancellationsInFlight = new Map<string, Promise<unknown>>();

export function cancelNativeSession(
  runId: string,
  reason: string,
): Promise<boolean>;
export function cancelNativeSession(
  runId: string,
  reason: string,
  options: {
    db: Db;
    scope?: "turn" | "run" | "issue";
    replacementAccepted?: boolean;
    cancellationRequestId?: string;
    /** Internal: the startup owner fenced this Stop before any provider turn. */
    beforeProviderTurn?: boolean;
    /** Internal: this process's fresh executor for the run exited before
     * dispatch, so no owner exists whose acknowledgement this Stop could await. */
    localExecutorExitedBeforeDispatch?: boolean;
  },
): Promise<{
  dispatched: boolean;
  decision: NativeStatusDecision | null;
  decisionId: string | null;
  auditId: string | null;
}>;
export async function cancelNativeSession(
  runId: string,
  reason: string,
  options?: {
    db: Db;
    scope?: "turn" | "run" | "issue";
    replacementAccepted?: boolean;
    cancellationRequestId?: string;
    /** Internal: the startup owner fenced this Stop before any provider turn. */
    beforeProviderTurn?: boolean;
    /** Internal: this process's fresh executor for the run exited before
     * dispatch, so no owner exists whose acknowledgement this Stop could await. */
    localExecutorExitedBeforeDispatch?: boolean;
  },
): Promise<
  | boolean
  | {
      dispatched: boolean;
      decision: NativeStatusDecision | null;
      decisionId: string | null;
      auditId: string | null;
    }
> {
  // HTTP and the overlap command worker can observe the same durable intent.
  // Join the entire cleanup/ACK lifetime before re-reading that intent, rather
  // than treating cancelRequested as proof that provider cleanup has finished.
  while (nativeCancellationsInFlight.has(runId)) {
    await nativeCancellationsInFlight.get(runId)!.catch(() => undefined);
  }
  const pending = performNativeCancellation(runId, reason, options);
  nativeCancellationsInFlight.set(runId, pending);
  try { return await pending; }
  finally { nativeCancellationsInFlight.delete(runId); }
}

export async function performNativeCancellation(
  runId: string,
  reason: string,
  options?: { db: Db; scope?: "turn" | "run" | "issue"; replacementAccepted?: boolean; cancellationRequestId?: string;
    beforeProviderTurn?: boolean; localExecutorExitedBeforeDispatch?: boolean },
) {
  const runStop = (options?.scope ?? "run") === "run";
  let decision: NativeStatusDecision | null = null;
  let decisionContext: {
    companyId: string;
    issueId: string;
    assessmentId: string | null;
    priorStatus: string;
    priorStatusVersion: number;
    priorDecisionId: string | null;
    coordinatorDecisionId: string | null;
    agentId: string;
  } | null = null;
  if (options) {
    const run = await options.db
      .select({
        agentId: heartbeatRuns.agentId,
        companyId: heartbeatRuns.companyId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        runtimeMode: heartbeatRuns.runtimeMode,
        status: heartbeatRuns.status,
        nativePhase: heartbeatRuns.nativePhase,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (run?.runtimeMode === "native") {
      if (isNativeRunnerOwnershipHeld(run))
        throw new NativeRunnerOwnershipUnverifiedError();
      const issueId = run.nativeIssueId;
      if (!issueId) throw new Error("native_cancellation_binding_missing");
      const issue = await options.db
        .select({
          status: issues.status,
          statusVersion: issues.statusVersion,
          lastStatusDecisionId: issues.lastStatusDecisionId,
        })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!issue) throw new Error("native_cancellation_binding_missing");
      const coordinator = await options.db
        .select({
          assessmentId: nativeRunFinalizations.assessmentId,
          decisionId: nativeRunFinalizations.decisionId,
        })
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, runId),
            eq(nativeRunFinalizations.companyId, run.companyId),
            eq(nativeRunFinalizations.issueId, issueId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!coordinator)
        throw new Error("native_cancellation_coordinator_missing");
      decision = resolveNativeCancellationStatus({
        scope: options.scope ?? "run",
        priorIssueStatus: issue.status as NativeAuthoritativeIssueStatus,
        agentId: run.agentId,
        replacementAccepted: options.replacementAccepted,
      });
      decisionContext = {
        companyId: run.companyId,
        issueId,
        assessmentId: coordinator.assessmentId ?? null,
        priorStatus: issue.status,
        priorStatusVersion: Number(issue.statusVersion),
        priorDecisionId: issue.lastStatusDecisionId,
        coordinatorDecisionId: coordinator.decisionId ?? null,
        agentId: run.agentId,
      };
    }
  }
  let decisionId: string | null = null;
  let auditId: string | null = null;
  let cancellationIntentId: string | null = null;
  let recoveringCancellationIntent = false;
  let priorCoordinatorDecisionIdAtIntent: string | null = null;
  if (options && decision && decisionContext) {
    const cancellationDecision = decision;
    const cancellationContext = decisionContext;
    const effects = cancellationDecision.effects.map((effect) => effect.kind);
    let intentPublication: Parameters<typeof publishActivity>[0] | null = null;
    const intent = await options.db.transaction(async (tx) => {
      await notifyNativeCancellation(tx);
      const lockedRun = await tx
        .select({
          agentId: heartbeatRuns.agentId,
          companyId: heartbeatRuns.companyId,
          nativeIssueId: heartbeatRuns.nativeIssueId,
          resultJson: heartbeatRuns.resultJson,
          runtimeMode: heartbeatRuns.runtimeMode,
          status: heartbeatRuns.status,
          nativePhase: heartbeatRuns.nativePhase,
          errorCode: heartbeatRuns.errorCode,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !lockedRun ||
        lockedRun.runtimeMode !== "native" ||
        lockedRun.companyId !== cancellationContext.companyId ||
        lockedRun.agentId !== cancellationContext.agentId ||
        lockedRun.nativeIssueId !== cancellationContext.issueId
      ) {
        throw new Error("native_cancellation_binding_changed");
      }
      if (isNativeRunnerOwnershipHeld(lockedRun))
        throw new NativeRunnerOwnershipUnverifiedError();
      const retryCancellation = lockedRun.status === "failed"
        || record(record(lockedRun.resultJson).startupCancellation).retryCancellation === true;
      const coordinatorQuery = tx
        .select(nativeManualAdmissionOwnerColumns)
        .from(nativeRunFinalizations)
        .where(
          and(
            eq(nativeRunFinalizations.runId, runId),
            eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
            eq(nativeRunFinalizations.issueId, cancellationContext.issueId),
          ),
        );
      // Recheck after reservation, at the same transaction that records intent
      // and disables the retry. NOWAIT avoids coordinator -> run lock inversion.
      const coordinator = await (retryCancellation
        ? coordinatorQuery.for("update", { noWait: true }) : coordinatorQuery)
        .limit(1).then((rows) => rows[0] ?? null);
      if (!coordinator)
        throw new Error("native_cancellation_coordinator_missing");

      const resultJson = record(lockedRun.resultJson);
      // A default Stop joins an already reserved caller intent; it cannot
      // replace that intent while the originating request is still dispatching.
      const requestedId = options.cancellationRequestId
        ?? cancellationRequestId(record(resultJson.startupCancellation).cancellationRequestId);
      if (requestedId) assertCancellationRequest(resultJson, requestedId);
      if (retryCancellation && !nativeRetryCancellationEligible({
        runId, companyId: cancellationContext.companyId, issueId: cancellationContext.issueId,
        resultJson, requestId: requestedId, scope: options.scope ?? "run",
      }, coordinator)) throw conflict("Native retry is no longer cancellable");
      const fenceManualAdmission = coordinator.failureCode === "native_restart_recovery_blocked" && nativeManualAdmissionHoldMatches({
          companyId: cancellationContext.companyId, runId, issueId: cancellationContext.issueId,
        }, coordinator);
      const fenceRetryCancellation = async () => {
        if (coordinator.phase !== "retryable_failure" && !fenceManualAdmission) return;
        await tx
          .update(nativeRunFinalizations)
          .set({
            phase: "terminal_failure",
            nextAttemptAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            recoveryState: "blocked",
            failureCode: "native_retry_cancelled",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(nativeRunFinalizations.runId, runId),
              eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
              eq(nativeRunFinalizations.phase, coordinator.phase),
            ),
          );
      };
      const existing = record(resultJson.nativeCancellation);
      const existingIntentId =
        typeof existing.intentId === "string" && existing.intentId.length > 0
          ? existing.intentId
          : null;
      if (existingIntentId) {
        const matchingIntent =
          existing.schema === "paperclip.native-cancellation.v1" &&
          existing.companyId === cancellationContext.companyId &&
          existing.runId === runId &&
          existing.issueId === cancellationContext.issueId &&
          existing.scope === (options.scope ?? "run") &&
          existing.reasonCode === cancellationDecision.reasonCode &&
          JSON.stringify(existing.effects) === JSON.stringify(effects);
        if (!matchingIntent)
          throw new Error("native_cancellation_intent_conflict");
        const existingAuditId =
          typeof existing.intentAuditId === "string" &&
          existing.intentAuditId.length > 0
            ? existing.intentAuditId
            : null;
        if (!existingAuditId)
          throw new Error("native_cancellation_intent_audit_missing");
        if (retryCancellation && (coordinator.phase === "retryable_failure" || fenceManualAdmission)) {
          await notifyNativeResultCommit(tx, { companyId: cancellationContext.companyId, runId });
          await fenceRetryCancellation();
        }
        return {
          intentId: existingIntentId,
          auditId: existingAuditId,
          acknowledged: existing.dispatchState === "acknowledged",
          dispatched: existing.dispatched === true,
          decisionId:
            typeof existing.decisionId === "string"
              ? existing.decisionId
              : null,
          priorCoordinatorDecisionId:
            typeof existing.priorCoordinatorDecisionId === "string"
              ? existing.priorCoordinatorDecisionId
              : null,
          existing: true,
        };
      }

      const intentId = requestedId
        ? callerCancellationIntentId(requestedId)
        : `native-cancellation:${randomUUID()}`;
      const activity = await persistActivity(tx as unknown as Db, {
        companyId: cancellationContext.companyId,
        actorType: "system",
        actorId: "native-session-cancellation",
        action: "native.cancellation_intent_recorded",
        entityType: "heartbeat_run",
        entityId: runId,
        agentId: cancellationContext.agentId,
        runId,
        issueId: cancellationContext.issueId,
        details: {
          intentId,
          scope: options.scope ?? "run",
          reasonCode: cancellationDecision.reasonCode,
          effects,
        },
      });
      const intentAuditId = activity.activity?.id ?? null;
      if (!intentAuditId)
        throw new Error("native_cancellation_intent_audit_missing");
      const written = await tx
        .update(heartbeatRuns)
        .set({
          resultJson: {
            ...resultJson,
            nativeCancellation: {
              schema: "paperclip.native-cancellation.v1",
              intentId,
              intentAuditId,
              companyId: cancellationContext.companyId,
              runId,
              issueId: cancellationContext.issueId,
              scope: options.scope ?? "run",
              reasonCode: cancellationDecision.reasonCode,
              effects,
              dispatchState: "pending",
              dispatched: false,
              decisionId: null,
              priorCoordinatorDecisionId:
                cancellationContext.coordinatorDecisionId,
              recordedAt: new Date().toISOString(),
            },
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(heartbeatRuns.id, runId),
            eq(heartbeatRuns.companyId, cancellationContext.companyId),
            eq(heartbeatRuns.agentId, cancellationContext.agentId),
            eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
          ),
        )
        .returning({ id: heartbeatRuns.id })
        .then((rows) => rows[0] ?? null);
      if (!written) throw new Error("native_cancellation_binding_changed");
      // Cancellation is also an authority fence for a durable retry whose
      // preceding provider has already failed. No in-memory session is needed.
      await notifyNativeResultCommit(tx, { companyId: cancellationContext.companyId, runId });
      await fenceRetryCancellation();
      intentPublication = activity.publication;
      return {
        intentId,
        auditId: intentAuditId,
        acknowledged: false,
        dispatched: false,
        decisionId: null,
        priorCoordinatorDecisionId: cancellationContext.coordinatorDecisionId,
        existing: false,
      };
    }).catch(rethrowNativeCancellationLockConflict);
    if (intentPublication) publishActivity(intentPublication);
    cancellationIntentId = intent.intentId;
    auditId = intent.auditId;
    decisionId = intent.decisionId;
    recoveringCancellationIntent = intent.existing;
    priorCoordinatorDecisionIdAtIntent = intent.priorCoordinatorDecisionId;
    // The unsettled owner is another server, or this one after a restart
    // detach. A fresh executor that exited here before dispatch cannot
    // acknowledge itself, and no provider work exists to stop.
    if (!options.localExecutorExitedBeforeDispatch && !activeNativeSessions.has(runId) && !nativeSessionStartups.has(runId)
      && await nativeCancellationHasUnsettledOwner(options.db, runId)) {
      const acknowledged = await waitForNativeCancellation(options.db, {
        companyId: cancellationContext.companyId, runId, intentId: intent.intentId,
      });
      return { ...acknowledged, decision };
    }
    if (intent.acknowledged && (!runStop || intent.dispatched ||
        (!nativeSessionStartups.has(runId) && !activeNativeSessions.has(runId)))) {
      return {
        dispatched: intent.dispatched,
        decision,
        decisionId,
        auditId,
      };
    }
  }
  // Startup already owns a provider lifetime even before publishing its handle.
  // Do not acknowledge a no-op Stop and let that owner submit a turn afterwards.
  const startup = runStop && !activeNativeSessions.has(runId) ? nativeSessionStartups.get(runId) : undefined;
  let settleStartupCancellation: (() => void) | undefined;
  let settleActiveCancellation: (() => void) | undefined;
  // Proof for the acknowledgement: this Stop reached startup before it
  // published a provider handle. Publication then fences that handle, so no
  // provider turn can follow. A reattached provider may already have worked.
  const beforeProviderTurn = runStop && (options?.beforeProviderTurn === true || Boolean(startup
    && startup.sessionPublished !== true && startup.providerWorkMayPrecede !== true));
  if (startup) {
    startup.stopRequested = true;
    startup.providerPackSourceAbort.abort(new NativeCancellationPendingRecoveryError());
    startup.executionContext?.abort(new Error("native_session_cancelled"));
    startup.cancellationSettled = new Promise<void>(resolve => { settleStartupCancellation = resolve; });
  }
  try {
    const active = activeNativeSessions.get(runId) ??
      (startup ? await waitForNativeSessionStartup(runId, () => new NativeCancellationPendingRecoveryError()) : null);
    let dispatched = false;
    if (active) {
      dispatched = true;
      if (!active.cancelRequested) {
        active.cancelRequested = true;
        active.admissionAbort?.abort(new NativeCancellationPendingRecoveryError());
        active.cancellationSettled = new Promise<void>(resolve => { settleActiveCancellation = resolve; });
        try {
          if (active.session.cancel) {
            const cancellationAbort = new AbortController();
            const cleanup = active.session.cancel({
              reason,
              signal: cancellationAbort.signal,
            }).cleanup;
            let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
            const settled = await Promise.race([
              cleanup.then(
                () => true,
                () => true,
              ),
              new Promise<false>((resolve) => {
                cleanupTimer = setTimeout(
                  () => resolve(false),
                  NATIVE_SESSION_CANCELLATION_CLEANUP_GRACE_MS,
                );
              }),
            ]);
            if (cleanupTimer) clearTimeout(cleanupTimer);
            if (!settled) {
              cancellationAbort.abort(
                new Error("native session cancellation cleanup timed out"),
              );
              void cleanup.catch(() => undefined);
            }
          } else if (active.session.interrupt)
            await active.session.interrupt({ reason });
        } catch (error) {
          active.cancelRequested = false;
          throw error;
        }
      }
    }
    if (!options) return dispatched;

    if (decision && decisionContext) {
      const cancellationDecision = decision;
      const cancellationContext = decisionContext;
      if (!cancellationIntentId || !auditId)
        throw new Error("native_cancellation_intent_audit_missing");
      if (
        recoveringCancellationIntent &&
        cancellationContext.coordinatorDecisionId !==
          priorCoordinatorDecisionIdAtIntent
      ) {
        decisionId ??= cancellationContext.coordinatorDecisionId;
      }
      if (
        cancellationContext.assessmentId &&
        cancellationDecision.reasonCode !== null &&
        !decisionId
      ) {
        const committed = await commitNativeStatusDecision({
          db: options.db,
          companyId: cancellationContext.companyId,
          issueId: cancellationContext.issueId,
          runId,
          assessmentId: cancellationContext.assessmentId,
          priorStatus: cancellationContext.priorStatus,
          priorStatusVersion: cancellationContext.priorStatusVersion,
          priorDecisionId: cancellationContext.priorDecisionId,
          decision: cancellationDecision,
        });
        decisionId = committed.decision.id;
      }
      const acknowledgement = await options.db.transaction(async (tx) => {
        await notifyNativeCancellation(tx);
        const lockedRun = await tx
          .select({
            agentId: heartbeatRuns.agentId,
            companyId: heartbeatRuns.companyId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
            resultJson: heartbeatRuns.resultJson,
            runtimeMode: heartbeatRuns.runtimeMode,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, runId))
          .for("update")
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (
          !lockedRun ||
          lockedRun.runtimeMode !== "native" ||
          lockedRun.companyId !== cancellationContext.companyId ||
          lockedRun.agentId !== cancellationContext.agentId ||
          lockedRun.nativeIssueId !== cancellationContext.issueId
        ) {
          throw new Error("native_cancellation_binding_changed");
        }
        const coordinator = await tx
          .select({ runId: nativeRunFinalizations.runId })
          .from(nativeRunFinalizations)
          .where(
            and(
              eq(nativeRunFinalizations.runId, runId),
              eq(nativeRunFinalizations.companyId, cancellationContext.companyId),
              eq(nativeRunFinalizations.issueId, cancellationContext.issueId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!coordinator)
          throw new Error("native_cancellation_coordinator_missing");

        const resultJson = record(lockedRun.resultJson);
        const intent = record(resultJson.nativeCancellation);
        const matchingIntent =
          intent.schema === "paperclip.native-cancellation.v1" &&
          intent.intentId === cancellationIntentId &&
          intent.intentAuditId === auditId &&
          intent.companyId === cancellationContext.companyId &&
          intent.runId === runId &&
          intent.issueId === cancellationContext.issueId;
        if (!matchingIntent)
          throw new Error("native_cancellation_intent_conflict");
        if (intent.dispatchState === "acknowledged" && (intent.dispatched === true || !dispatched)) {
          return {
            publication: null,
            decisionId:
              typeof intent.decisionId === "string"
                ? intent.decisionId
                : decisionId,
          };
        }

        if (
          options.replacementAccepted &&
          cancellationDecision.effects.some(
            (effect) => effect.kind === "accept_replacement_turn",
          )
        ) {
          await tx
            .update(heartbeatRuns)
            .set({
              status: "running",
              continuationAttempt: sql`${heartbeatRuns.continuationAttempt} + 1`,
              nextAction: "Accept a replacement native turn on the existing run.",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(heartbeatRuns.id, runId),
                eq(heartbeatRuns.companyId, cancellationContext.companyId),
                eq(heartbeatRuns.agentId, cancellationContext.agentId),
                eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
              ),
            );
        }
        const activity = await persistActivity(tx as unknown as Db, {
          companyId: cancellationContext.companyId,
          actorType: "system",
          actorId: "native-session-cancellation",
          action: "native.cancellation_dispatch_acknowledged",
          entityType: "heartbeat_run",
          entityId: runId,
          agentId: cancellationContext.agentId,
          runId,
          issueId: cancellationContext.issueId,
          details: {
            intentId: cancellationIntentId,
            intentAuditId: auditId,
            scope: options.scope ?? "run",
            reasonCode: cancellationDecision.reasonCode,
            effects: cancellationDecision.effects.map((effect) => effect.kind),
            dispatched,
            decisionId,
          },
        });
        const acknowledgementAuditId = activity.activity?.id ?? null;
        if (!acknowledgementAuditId)
          throw new Error("native_cancellation_ack_audit_missing");
        await notifyCancelledWorkspacePreservation(tx, { companyId: cancellationContext.companyId, runId });
        const cancellationWrite = await tx
          .update(heartbeatRuns)
          .set({
            resultJson: {
              ...resultJson,
              nativeCancellation: {
                ...intent,
                dispatchState: "acknowledged",
                dispatched,
                decisionId,
                acknowledgementAuditId,
                acknowledgedAt: new Date().toISOString(),
                ...(beforeProviderTurn ? { beforeProviderTurn: true } : {}),
              },
            },
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(heartbeatRuns.id, runId),
              eq(heartbeatRuns.companyId, cancellationContext.companyId),
              eq(heartbeatRuns.agentId, cancellationContext.agentId),
              eq(heartbeatRuns.nativeIssueId, cancellationContext.issueId),
            ),
          )
          .returning({ id: heartbeatRuns.id })
          .then((rows) => rows[0] ?? null);
        if (!cancellationWrite)
          throw new Error("native_cancellation_binding_changed");
        return { publication: activity.publication, decisionId };
      });
      decisionId = acknowledgement.decisionId;
      if (acknowledgement.publication)
        publishActivity(acknowledgement.publication);
    }
    return { dispatched, decision, decisionId, auditId };
  } finally {
    settleStartupCancellation?.();
    settleActiveCancellation?.();
  }
}

/** Authenticated cancellation scope projected through the shared arbiter. */
export function resolveNativeCancellationStatus(input: {
  scope: "turn" | "run" | "issue";
  priorIssueStatus: NativeAuthoritativeIssueStatus;
  agentId: string;
  replacementAccepted?: boolean;
}): NativeStatusDecision {
  if (input.scope === "turn") {
    return {
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      statusAction: "preserve",
      toStatus: input.priorIssueStatus,
      reasonCode: input.replacementAccepted ? null : "cancellation_turn_only",
      unblockDescriptor: null,
      effects: [{ kind: "accept_replacement_turn" }],
    };
  }
  if (input.scope === "run") {
    return {
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      statusAction: "preserve",
      toStatus: input.priorIssueStatus,
      reasonCode: "cancellation_run_only",
      unblockDescriptor: null,
      effects: [{ kind: "release_run_resources" }],
    };
  }
  return {
    policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
    statusAction: "cancelled",
    toStatus: "cancelled",
    reasonCode: "cancellation_issue_authorized",
    unblockDescriptor: null,
    effects: [{ kind: "release_checkout" }, { kind: "cancel_continuations" }],
  };
}

