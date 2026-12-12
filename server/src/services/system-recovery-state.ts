import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ENVIRONMENT_LEASE_POLICIES, WORKSPACE_SOURCE_VERIFICATION_REASONS,
  type WorkspaceSourceVerificationFailure } from "@paperclipai/shared";
import { REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION } from "./remote-workspace-snapshot-archive.js";

export const SYSTEM_RECOVERY_POLICY_VERSION = 1;
export const SYSTEM_RECOVERY_MAX_RETRIES = 5;
export const SYSTEM_RECOVERY_WINDOW_MS = 30 * 60_000;
export function infrastructureRetryDelayMs(retryNumber: number, sample: number) {
  return Math.round(30_000 * 2 ** (retryNumber - 1) * (0.8 + Math.min(1, Math.max(0, sample)) * 0.4));
}
/** Assumed provider limit cooldown when the provider reports no reset time. */
export const PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS = 60 * 60_000;

export const recoveryFailureCodes = [
  "historical_source_missing", "source_binding_invalid", "allocation_ownership_ambiguous",
  "agent_stop_unconfirmed", "copyback_stop_unconfirmed", "workspace_writer_active",
  "provider_unavailable", "export_interrupted", "archive_unsafe", "snapshot_verification_failed",
  "source_unavailable", "effect_unresolved",
] as const;
export type RecoveryFailureCode = typeof recoveryFailureCodes[number];
export const recoveryRetryClasses = [
  "retry_transient", "recheck_evidence", "use_alternative_strategy", "service_required", "user_action_required",
] as const;
export type RecoveryRetryClass = typeof recoveryRetryClasses[number];

export class SystemRecoveryFailure extends Error {
  constructor(readonly code: RecoveryFailureCode, readonly retryClass: RecoveryRetryClass, message = code,
    readonly sourceVerification?: WorkspaceSourceVerificationFailure) {
    super(message);
  }
}

export const workspaceSourceVerificationFailureSchema = z.object({
  reason: z.enum(WORKSPACE_SOURCE_VERIFICATION_REASONS),
  observedLeasePolicy: z.enum([...ENVIRONMENT_LEASE_POLICIES, "unrecognized"]).optional(),
});

/** Why an attempt failed, in closed labels only. Provider text never appears. */
export const recoveryFailureCauseSchema = z.object({
  label: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/).nullable(),
  status: z.number().int().min(100).max(599).nullable(),
});
export type RecoveryFailureCause = z.infer<typeof recoveryFailureCauseSchema>;

export const systemRecoverySchema = z.object({
  schema: z.literal("paperclip.system-recovery.v1"),
  policyVersion: z.literal(SYSTEM_RECOVERY_POLICY_VERSION),
  sourceRunId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  generationId: z.string().uuid(),
  intentId: z.string().uuid().nullable(),
  phase: z.enum(["verify_execution", "preserve_files", "reconcile_effects", "settle_result_or_dispatch"]),
  state: z.enum(["scheduled", "running", "awaiting_evidence", "exhausted", "complete"]),
  attemptId: z.string().uuid().nullable(),
  attempts: z.number().int().nonnegative(),
  retriesUsed: z.number().int().min(0).max(SYSTEM_RECOVERY_MAX_RETRIES),
  firstFailureAt: z.number().nullable(),
  nextAttemptAt: z.number().nullable(),
  deadlineAt: z.number().nullable(),
  providerCooldownAt: z.number().nullable().default(null),
  failure: z.object({
    code: z.enum(recoveryFailureCodes),
    retryClass: z.enum(recoveryRetryClasses),
    evidenceFingerprint: z.string(),
    sourceVerification: workspaceSourceVerificationFailureSchema.optional(),
    cause: recoveryFailureCauseSchema.optional(),
  }).nullable(),
  preservationOperationIds: z.array(z.string().uuid()),
  freshAttemptRunId: z.string().uuid().nullable(),
  /** The workspace capture policy this generation saves with. Absent on
   * generations written before the field existed; those used version 1. */
  capturePolicyVersion: z.number().int().positive().optional(),
});
export type SystemRecoveryState = z.infer<typeof systemRecoverySchema>;
type RecoveryFailure = NonNullable<SystemRecoveryState["failure"]>;

export function readSystemRecovery(evidence: Record<string, unknown> | null | undefined): SystemRecoveryState | null {
  const parsed = systemRecoverySchema.safeParse(evidence?.systemRecovery);
  return parsed.success ? parsed.data : null;
}

/** New generations require new intent or one-time policy adoption, never a sweep. */
export function createSystemRecovery(sourceRunId: string, intentId: string | null = null): SystemRecoveryState {
  return {
    schema: "paperclip.system-recovery.v1", policyVersion: SYSTEM_RECOVERY_POLICY_VERSION,
    sourceRunId, revision: 0, generationId: intentId ?? randomUUID(), intentId,
    phase: "verify_execution", state: "scheduled", attemptId: null, attempts: 0, retriesUsed: 0,
    firstFailureAt: null, nextAttemptAt: null, deadlineAt: null, providerCooldownAt: null, failure: null,
    preservationOperationIds: [], freshAttemptRunId: null,
    capturePolicyVersion: REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION,
  };
}

export function reserveSystemRecoveryAttempt(state: SystemRecoveryState, now = Date.now()): SystemRecoveryState | null {
  if (state.state === "complete" || state.state === "exhausted" ||
      (state.nextAttemptAt !== null && state.nextAttemptAt > now)) return null;
  // A reclaimed physical owner first reconciles the same interrupted attempt.
  // Starting another call is not evidence that the prior call failed.
  if (state.state === "running" && state.attemptId) return { ...state, revision: state.revision + 1 };
  if ((state.deadlineAt !== null && now >= state.deadlineAt) ||
      (state.attempts > 0 && state.retriesUsed >= SYSTEM_RECOVERY_MAX_RETRIES)) return null;
  return { ...state, revision: state.revision + 1, state: "running", attemptId: randomUUID(),
    attempts: state.attempts + 1, retriesUsed: state.retriesUsed + (state.attempts > 0 ? 1 : 0), nextAttemptAt: null };
}

/** The caller persists this timestamp. A restart must not recalculate jitter. */
export function failSystemRecovery(
  state: SystemRecoveryState, failure: SystemRecoveryFailure,
  options: { now?: number; retryAfterAt?: number; evidenceFingerprint?: string; cause?: RecoveryFailureCause } = {},
): SystemRecoveryState {
  const now = options.now ?? Date.now();
  const firstFailureAt = state.firstFailureAt ?? now;
  const deadlineAt = state.deadlineAt ?? firstFailureAt + SYSTEM_RECOVERY_WINDOW_MS;
  const retryNumber = state.retriesUsed + 1;
  const entropy = createHash("sha256").update(`${state.generationId}:${retryNumber}`).digest().readUInt32BE(0) / 0xffffffff;
  const delay = infrastructureRetryDelayMs(retryNumber, entropy);
  const nextAttemptAt = Math.max(now + delay, options.retryAfterAt ?? 0);
  const retryable = ["retry_transient", "recheck_evidence"].includes(failure.retryClass);
  const retry = retryable && retryNumber <= SYSTEM_RECOVERY_MAX_RETRIES && nextAttemptAt < deadlineAt;
  const sourceVerification = workspaceSourceVerificationFailureSchema.safeParse(failure.sourceVerification);
  const cause = recoveryFailureCauseSchema.safeParse(options.cause);
  return { ...state, revision: state.revision + 1, firstFailureAt, deadlineAt,
    providerCooldownAt: options.retryAfterAt ?? null,
    state: retry ? failure.retryClass === "recheck_evidence" ? "awaiting_evidence" : "scheduled" : "exhausted",
    nextAttemptAt: retry ? nextAttemptAt : null,
    failure: { code: failure.code, retryClass: failure.retryClass,
      ...(sourceVerification.success ? { sourceVerification: sourceVerification.data } : {}),
      ...(cause.success ? { cause: cause.data } : {}),
      evidenceFingerprint: options.evidenceFingerprint ?? createHash("sha256").update(`${state.sourceRunId}:${failure.code}`).digest("hex") },
  };
}

/**
 * A save that failed while preserving files under an older workspace capture
 * policy. The current policy may accept what the older one refused (for
 * example a workspace with a symlink out of it), so recovery retries it once
 * under the current policy (workspace-recovery-capture-policy). The new
 * generation carries the current version, so the retry is bounded per policy.
 */
export const CAPTURE_POLICY_RECOVERY_KEY = "capturePolicyRecovery";
export const CAPTURE_POLICY_RECOVERY_SCHEMA = "paperclip.capture-policy-recovery.v1";
// Capture refusals surface as export_interrupted. archive_unsafe names a restore
// refusal, which the capture policy does not change, so it is not re-armed.
export const CAPTURE_POLICY_REARM_CODES = ["export_interrupted"] as const;

export function isCapturePolicyRearmable(state: Pick<SystemRecoveryState, "state" | "phase" | "failure" | "capturePolicyVersion"> | null | undefined) {
  return state?.state === "exhausted" && state.phase === "preserve_files"
    && (CAPTURE_POLICY_REARM_CODES as readonly string[]).includes(state.failure?.code ?? "")
    && (state.capturePolicyVersion ?? 1) < REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION;
}

/**
 * An exhausted save whose last failure was an unproven agent stop is not a
 * permanent refusal: once the source run has ended, a later attempt can prove
 * the stop. Recovery re-arms it a bounded number of times on a backoff
 * (workspace-recovery-stop-proof), then an export hold continues from the last
 * save with the unsaved files attached, like a refused source.
 */
export const STOP_PROOF_RECOVERY_KEY = "stopProofRecovery";
export const STOP_PROOF_RECOVERY_SCHEMA = "paperclip.stop-proof-recovery.v1";
export const STOP_PROOF_MAX_REARMS = 4;
export const STOP_PROOF_WAIT_CODE = "agent_stop_unconfirmed";
/** Coordinator phases after which no finalizer or provider work runs under the coordinator. */
export const FINISHED_COORDINATOR_PHASES = ["committed", "terminal_failure", "applied"] as const;

export function readStopProofRecovery(evidence: Record<string, unknown> | null | undefined): { rearms: number; nextRearmAt: number | null } | null {
  const marker = evidence?.[STOP_PROOF_RECOVERY_KEY] as Record<string, unknown> | undefined;
  if (!marker || marker.schema !== STOP_PROOF_RECOVERY_SCHEMA || typeof marker.rearms !== "number") return null;
  return { rearms: marker.rearms, nextRearmAt: typeof marker.nextRearmAt === "number" ? marker.nextRearmAt : null };
}

export function isExhaustedStopProofWait(state: Pick<SystemRecoveryState, "state" | "failure"> | null | undefined) {
  return state?.state === "exhausted" && state.failure?.code === STOP_PROOF_WAIT_CODE
    && state.failure.retryClass === "recheck_evidence";
}

/** Every bounded re-arm of an unproven stop is spent. */
export function stopProofRearmsSpent(evidence: Record<string, unknown> | null | undefined) {
  return (readStopProofRecovery(evidence)?.rearms ?? 0) >= STOP_PROOF_MAX_REARMS;
}

/** User-facing text for a spent recovery budget. It names what happens next and
 * never asks a person to inspect a sandbox or environment. The code stays for support. */
export function exhaustedSystemRecoveryAction(state: SystemRecoveryState, evidence?: Record<string, unknown> | null): string {
  // Another Retry cannot release a copyback owner that stopped without reporting.
  if (state.failure?.code === "copyback_stop_unconfirmed")
    return "Recovery of saved work is waiting for the previous server's file copy to stop. "
      + "Recovery resumes once Paperclip can confirm that it stopped. No provider turn is submitted.";
  // An unproven agent stop is re-proven automatically once the run is over
  // (workspace-recovery-stop-proof), while a bounded re-arm remains.
  if (evidence !== undefined && isExhaustedStopProofWait(state) && !stopProofRearmsSpent(evidence))
    return "Recovery of saved work is waiting to confirm that the previous run stopped. "
      + "Paperclip tries again automatically, and the agent will not repeat its work.";
  if (state.failure?.cause?.label === "sandbox_disk_full")
    return "Saving the agent's files stopped because the sandbox disk is full. Paperclip automatically reclaims safe tool "
      + "and dependency caches, and that did not free enough space. Automatic recovery does not repeat a save that fails the same way. "
      + "Retry saves the files again. The agent's result is kept, and the agent will not repeat its work.";
  if (state.failure?.cause?.label === "git_operation_in_progress")
    return "Saving the agent's files stopped because a Git operation (such as a merge or rebase) is still in progress in the workspace. "
      + "Automatic recovery does not repeat a save that fails the same way. "
      + "Finish or abort the Git operation, then use Retry to save the files again. The agent's result is kept, and the agent will not repeat its work.";
  const lostFiles = unrecoverableSavedFilesFailure(state);
  if (lostFiles)
    return `Paperclip cannot recover the unsaved files from the previous run: ${unrecoverableSavedFilesReason(lostFiles)}. `
      + "Retry continues the task in a new workspace from its recorded work, without those files. The agent will not repeat its completed actions.";
  if (isDeterministicRecoveryRefusal(state)) {
    const code = state.failure!.code;
    // Never promise a release. A retained-file hold the fallback settles
    // (workspace-recovery-fallback) replaces this text with its own outcome.
    return `Paperclip refused to recover the saved files: ${recoveryRefusalReasons[code] ?? "a safety check on the saved files did not pass"}. `
      + "Automatic recovery does not repeat this check, because the same saved state gives the same result. "
      + "Retry runs the check again. The agent's result is saved, and the agent will not repeat its work.";
  }
  const tries = state.attempts > 1 ? ` after ${state.attempts} tries` : "";
  return `Paperclip could not recover the agent's saved files${tries}. `
    + "Press Retry to try again; the agent will not repeat its work.";
}

export const UNVERIFIABLE_SOURCE_CODES = ["allocation_ownership_ambiguous", "source_binding_invalid", "source_unavailable", "historical_source_missing"] as const;
export const PERMANENT_SOURCE_RETRY_CLASSES = ["service_required", "use_alternative_strategy"] as const;
const UNRECOVERABLE_SOURCE_CODES = ["allocation_ownership_ambiguous", "source_unavailable", "historical_source_missing"] as const;

export function canAdoptNativeSourceRetention(state: SystemRecoveryState) {
  return state.state === "exhausted" && state.phase === "verify_execution" && state.attempts === 1
    && state.retriesUsed === 0 && state.failure?.code === "source_binding_invalid"
    && (!state.failure.sourceVerification || state.failure.sourceVerification.reason === "lease_policy_not_retained")
    && state.preservationOperationIds.length === 0 && !state.freshAttemptRunId;
}

export function unrecoverableSavedFilesFailure(state: SystemRecoveryState | null | undefined): RecoveryFailure | null {
  const failure = state?.failure;
  if (!state || !failure || state.state !== "exhausted" || state.freshAttemptRunId || canAdoptNativeSourceRetention(state)) return null;
  return (UNRECOVERABLE_SOURCE_CODES as readonly string[]).includes(failure.code)
    && (PERMANENT_SOURCE_RETRY_CLASSES as readonly string[]).includes(failure.retryClass) ? failure : null;
}

export function savedFilesUnrecoverable(state: SystemRecoveryState | null | undefined) {
  return unrecoverableSavedFilesFailure(state) !== null;
}

function unrecoverableSavedFilesReason(failure: RecoveryFailure) {
  return recoveryRefusalReasons[failure.code] ?? "a safety check on the saved files did not pass";
}

export function unrecoverableSavedFilesNotice(failure: RecoveryFailure) {
  return `Paperclip could not recover the unsaved files from the previous run: ${unrecoverableSavedFilesReason(failure)}. `
    + "Retry continued this task in a new workspace from its recorded work: comments, documents, attachments and pushed commits. "
    + "Files that run did not save or push are not included. Its completed actions stay recorded and are not repeated.";
}

export function isDeterministicRecoveryRefusal(state: Pick<SystemRecoveryState, "state" | "failure"> | null | undefined) {
  return state?.state === "exhausted" && state.failure?.retryClass === "service_required";
}

const recoveryRefusalReasons: Partial<Record<RecoveryFailureCode, string>> = {
  allocation_ownership_ambiguous: "Paperclip cannot prove which runs used the sandbox that holds the saved files",
  source_binding_invalid: "the recorded source of the saved files does not match the run that saved them",
  snapshot_verification_failed: "the saved snapshot of the files did not pass verification",
  archive_unsafe: "the saved file archive contains entries that are not safe to apply",
  source_unavailable: "the saved files are no longer available where the run recorded them",
  historical_source_missing: "Paperclip has no record of where the run kept the saved files",
};
