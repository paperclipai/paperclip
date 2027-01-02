import type { Db } from "@paperclipai/db";
import { NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED } from "../continuation-cause.js";
import { deferNativeRunForPluginTaskCleanup } from "../native-runtime/native-controller-recovery.js";

// The same bound and first delay as the bounded retry a new run gets for
// transient setup waits (BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS): two more attempts.
export const PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS = 2;
export const PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS = 30_000;

export type PluginTaskCleanupResumeDeferralOutcome = "not_applicable" | "deferred" | "pre_admission" | "refused";

export function isRetryableNativePluginRecoveryCleanupPendingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; retryableCleanupPending?: unknown };
  return (
    candidate.code === NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED &&
    candidate.retryableCleanupPending === true
  );
}

/**
 * A resumed native run settles its prior plugin Runner task lease before
 * acquiring a replacement lease. When that stop/cleanup fails transiently,
 * keep the same run on its bounded same-run retry schedule so cleanup can
 * finish instead of terminating the run and stranding its recovery hold.
 */
export async function deferResumedRunForPluginTaskCleanup(db: Db, input: {
  run: { id: string; companyId: string };
  error: unknown;
  leaseOwner?: string;
  restartRecovery?: { leaseOwner: string };
  schedule: (runId: string, retryAt: Date, mode?: "restart") => void;
  record: (retryAt: Date) => Promise<void>;
}): Promise<PluginTaskCleanupResumeDeferralOutcome> {
  if (!isRetryableNativePluginRecoveryCleanupPendingError(input.error)) return "not_applicable";
  const leaseOwner = input.leaseOwner ?? input.restartRecovery?.leaseOwner;
  if (!leaseOwner) return "not_applicable";
  const retryAt = new Date(Date.now() + PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS);
  const outcome = await deferNativeRunForPluginTaskCleanup(db, {
    companyId: input.run.companyId,
    runId: input.run.id,
    leaseOwner,
    retryAt,
    maxDeferrals: PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS,
  });
  if (outcome !== "deferred") return outcome;
  await input.record(retryAt).catch(() => undefined);
  input.schedule(input.run.id, retryAt, input.restartRecovery ? "restart" : undefined);
  return "deferred";
}
