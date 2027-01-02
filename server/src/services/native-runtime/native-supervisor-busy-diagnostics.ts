export const NATIVE_SUPERVISOR_BUSY_OWNERS = ["task", "ingress", "task_and_ingress"] as const;
export const NATIVE_SUPERVISOR_BUSY_REASONS = [
  "busy", "other_run_preparing", "runner_executing", "replaced_during_ingress_check", "ingress_owner_changed",
] as const;

export type NativeSupervisorBusyOwner = typeof NATIVE_SUPERVISOR_BUSY_OWNERS[number];
export type NativeSupervisorBusyReason = typeof NATIVE_SUPERVISOR_BUSY_REASONS[number];
export type NativeSupervisorBusyDiagnostic = {
  stage: "warm_retirement" | "warm_ingress_recheck";
  owner: NativeSupervisorBusyOwner;
  reasons: NativeSupervisorBusyReason[];
};

const owners: ReadonlySet<string> = new Set(NATIVE_SUPERVISOR_BUSY_OWNERS);
const reasons: ReadonlySet<string> = new Set(NATIVE_SUPERVISOR_BUSY_REASONS);
const stages: ReadonlySet<string> = new Set(["warm_retirement", "warm_ingress_recheck"]);

export function nativeSupervisorBusyError(diagnostic: NativeSupervisorBusyDiagnostic): Error {
  return Object.assign(new Error("native_session_supervisor_busy"), { nativeSupervisorBusy: diagnostic });
}

export function readNativeSupervisorBusyDiagnostic(value: unknown): NativeSupervisorBusyDiagnostic | null {
  if (!value || typeof value !== "object") return null;
  try {
    const { stage, owner, reasons: listed } = value as Record<string, unknown>;
    if (typeof stage !== "string" || !stages.has(stage) || typeof owner !== "string" || !owners.has(owner)) return null;
    const known = Array.isArray(listed)
      ? [...new Set(listed.filter((entry): entry is NativeSupervisorBusyReason => typeof entry === "string" && reasons.has(entry)))]
      : [];
    return { stage: stage as NativeSupervisorBusyDiagnostic["stage"], owner: owner as NativeSupervisorBusyOwner, reasons: known };
  } catch {
    return null;
  }
}

export function readNativeSupervisorBusyError(error: unknown): NativeSupervisorBusyDiagnostic | null {
  let candidate = error;
  for (let depth = 0; depth < 4 && candidate && typeof candidate === "object"; depth++) {
    try {
      const record = candidate as Record<string, unknown>;
      if (record.message === "native_session_supervisor_busy" && record.nativeSupervisorBusy) {
        return readNativeSupervisorBusyDiagnostic(record.nativeSupervisorBusy);
      }
      candidate = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}
