import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { NATIVE_PLUGIN_RECOVERY_TERMINATION_UNCONFIRMED } from "../continuation-cause.js";
import { deferNativeRunForPluginTaskCleanup } from "../native-runtime/native-controller-recovery.js";

// Persistent agent computers under heavy post-timeout load can take several
// minutes to confirm prior task termination via `/stop`, while ephemeral
// sandboxes tear down immediately. Hold the same resumed run on a strictly
// bounded progressive schedule (6 deferrals, 4m45s max total wait, zero new
// executor starts while waiting) before failing terminally.
export const PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS = [
  30_000,
  30_000,
  45_000,
  60_000,
  60_000,
  60_000,
] as const;
export const PLUGIN_TASK_CLEANUP_RESUME_MAX_DEFERRALS =
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS.length;
export const PLUGIN_TASK_CLEANUP_RESUME_RETRY_MS =
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS[0];
export const PLUGIN_TASK_CLEANUP_RESUME_MAX_TOTAL_WAIT_MS =
  PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);

export type PluginTaskCleanupResumeDeferralOutcome = "not_applicable" | "deferred" | "pre_admission" | "refused";

export function pluginTaskCleanupResumeRetryDelayMs(priorDeferrals: number): number {
  const index = Number.isFinite(priorDeferrals)
    ? Math.min(
        Math.max(0, Math.trunc(priorDeferrals)),
        PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS.length - 1,
      )
    : 0;
  return PLUGIN_TASK_CLEANUP_RESUME_RETRY_DELAYS_MS[index]!;
}

function readPriorPluginTaskCleanupDeferrals(contextSnapshot: unknown): number {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) {
    return 0;
  }
  const value = (contextSnapshot as Record<string, unknown>).pluginTaskCleanupDeferrals;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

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
  const [current] = await db
    .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId)))
    .limit(1);
  const priorDeferrals = readPriorPluginTaskCleanupDeferrals(current?.contextSnapshot);
  const retryAt = new Date(Date.now() + pluginTaskCleanupResumeRetryDelayMs(priorDeferrals));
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
