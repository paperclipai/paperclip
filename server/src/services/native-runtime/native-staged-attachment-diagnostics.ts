export const NATIVE_STAGED_ATTACHMENT_CHECKS = [
  "restart_proof", "remote_runner_state", "warm_authorization", "connect_recheck",
] as const;
export const NATIVE_STAGED_ATTACHMENT_REFUSALS = [
  "restart_not_remote_reattach", "target_not_sandbox_runner", "sandbox_replaced", "provider_lease_changed",
  "remote_cwd_changed", "run_not_running", "checkpoint_header_missing", "recovery_unresolved", "admission_changed",
  "preparation_changed", "template_changed", "source_identity_changed", "local_stage_changed",
  "warm_transition_unproven", "target_identity_changed",
] as const;

export type NativeStagedAttachmentCheck = typeof NATIVE_STAGED_ATTACHMENT_CHECKS[number];
export type NativeStagedAttachmentRefusal = typeof NATIVE_STAGED_ATTACHMENT_REFUSALS[number];
export type NativeStagedAttachmentDiagnostic = {
  check: NativeStagedAttachmentCheck;
  refusedBy: NativeStagedAttachmentRefusal[];
};

const MESSAGE = "native_runner_staged_attachment_recovery_unproven";
const checks: ReadonlySet<string> = new Set(NATIVE_STAGED_ATTACHMENT_CHECKS);
const refusals: ReadonlySet<string> = new Set(NATIVE_STAGED_ATTACHMENT_REFUSALS);

export function nativeStagedAttachmentRefusal(diagnostic: NativeStagedAttachmentDiagnostic): Error {
  return Object.assign(new Error(MESSAGE), { nativeStagedAttachment: diagnostic });
}

export function readNativeStagedAttachmentDiagnostic(value: unknown): NativeStagedAttachmentDiagnostic | null {
  if (!value || typeof value !== "object") return null;
  try {
    const { check, refusedBy } = value as Record<string, unknown>;
    if (typeof check !== "string" || !checks.has(check)) return null;
    const known = Array.isArray(refusedBy)
      ? [...new Set(refusedBy.filter((entry): entry is NativeStagedAttachmentRefusal => typeof entry === "string" && refusals.has(entry)))]
      : [];
    return { check: check as NativeStagedAttachmentCheck, refusedBy: known };
  } catch {
    return null;
  }
}

export function readNativeStagedAttachmentError(error: unknown): NativeStagedAttachmentDiagnostic | null {
  let candidate = error;
  for (let depth = 0; depth < 4 && candidate && typeof candidate === "object"; depth++) {
    try {
      const record = candidate as Record<string, unknown>;
      if (record.message === MESSAGE && record.nativeStagedAttachment) {
        return readNativeStagedAttachmentDiagnostic(record.nativeStagedAttachment);
      }
      candidate = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}

export const STAGED_ATTACHMENT_REFUSAL_ACTION =
  "The staged Runner attachment could not be verified against its current sandbox and checkpoint state, so automatic retries stopped. Retry starts a new run with a fresh provider session.";

const STAGED_ATTACHMENT_REFUSAL_PATTERN = /\bnative_runner_staged_attachment_recovery_unproven\b/;

/** Returns true when a staged attachment refusal is deterministic against unchanged persisted state. */
export function hasDeterministicStagedAttachmentRefusal(error: unknown, depth = 0): boolean {
  if (!error || depth > 5) return false;
  if (readNativeStagedAttachmentError(error)) {
    return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (STAGED_ATTACHMENT_REFUSAL_PATTERN.test(message)) {
    return true;
  }
  if (typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  return hasDeterministicStagedAttachmentRefusal(value.cause, depth + 1)
    || (Array.isArray(value.errors)
      && value.errors.slice(0, 3).some((item) => hasDeterministicStagedAttachmentRefusal(item, depth + 1)));
}

export const PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED =
  "paperclip_runner_attachment_staging_not_authorized" as const;
export const PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED =
  "paperclip_runner_attachment_staging_count_denied" as const;

export type NativeAttachmentStagingRefusalCode =
  | typeof PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED
  | typeof PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED;

export const ATTACHMENT_STAGING_NOT_AUTHORIZED_ACTION =
  "Attachment staging was refused because this run, agent, or task assignment is no longer active or authorized, so automatic retries stopped. Check the task status and assignee before starting a new run.";
export const ATTACHMENT_STAGING_COUNT_DENIED_ACTION =
  "This wake includes more attachments than the per-run staging limit allows, so automatic retries stopped. Reduce the number of attachments on the message or split it into smaller batches before retrying.";

export function nativeAttachmentStagingRefusalAction(code: NativeAttachmentStagingRefusalCode): string {
  return code === PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED
    ? ATTACHMENT_STAGING_NOT_AUTHORIZED_ACTION
    : ATTACHMENT_STAGING_COUNT_DENIED_ACTION;
}

/**
 * Classifies deterministic wake attachment staging refusals from `resolveNativeRunnerWakeAttachmentSelections`
 * across direct errors, wrapped messages, `cause` chains, and `AggregateError.errors`.
 */
export function classifyNativeAttachmentStagingRefusal(
  error: unknown,
  depth = 0,
): NativeAttachmentStagingRefusalCode | null {
  if (!error || depth > 5) return null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/\bpaperclip_runner_attachment_staging_not_authorized\b/.test(message)) {
    return PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED;
  }
  if (/\bpaperclip_runner_attachment_staging_count_denied\b/.test(message)) {
    return PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED;
  }
  if (typeof error !== "object") return null;
  const value = error as Record<string, unknown>;
  const fromCause = classifyNativeAttachmentStagingRefusal(value.cause, depth + 1);
  if (fromCause) return fromCause;
  if (Array.isArray(value.errors)) {
    for (const item of value.errors.slice(0, 3)) {
      const fromItem = classifyNativeAttachmentStagingRefusal(item, depth + 1);
      if (fromItem) return fromItem;
    }
  }
  return null;
}
