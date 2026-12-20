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

export const STAGED_ATTACHMENT_REFUSAL_PERMANENT: Record<NativeStagedAttachmentRefusal, boolean> = {
  restart_not_remote_reattach: true,
  target_not_sandbox_runner: true,
  sandbox_replaced: true,
  provider_lease_changed: true,
  remote_cwd_changed: true,
  run_not_running: true,
  checkpoint_header_missing: true,
  recovery_unresolved: true,
  admission_changed: true,
  preparation_changed: true,
  template_changed: true,
  source_identity_changed: true,
  local_stage_changed: true,
  warm_transition_unproven: true,
  target_identity_changed: true,
};

const STAGED_ATTACHMENT_REFUSAL_PATTERN = /\bnative_runner_staged_attachment_recovery_unproven\b/;

/** Returns true when a staged attachment refusal is deterministic against unchanged persisted state. */
export function hasDeterministicStagedAttachmentRefusal(error: unknown, depth = 0): boolean {
  if (!error || depth > 5) return false;
  const diagnostic = readNativeStagedAttachmentError(error);
  if (diagnostic) {
    return diagnostic.refusedBy.length > 0
      ? diagnostic.refusedBy.some((reason) => STAGED_ATTACHMENT_REFUSAL_PERMANENT[reason])
      : true;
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
