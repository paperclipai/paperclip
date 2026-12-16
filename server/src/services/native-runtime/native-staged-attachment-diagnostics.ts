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
