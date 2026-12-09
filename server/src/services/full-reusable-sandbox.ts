import { and, eq, ne, sql } from "drizzle-orm";
import { environmentLeases, type Db } from "@paperclipai/db";
import type { EnvironmentLease } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { supersedeReusableSandboxLease } from "./environment-lease-handoff.js";

export const REUSABLE_SANDBOX_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

async function supersedeReusableLeaseForRun(
  db: Db,
  lease: EnvironmentLease,
  runId: string,
  options: {
    requireEarlierLease: boolean;
    allowedStatuses: readonly string[];
    reason: "sandbox_disk_full" | "sandbox_low_space";
    logMessage: string;
  },
): Promise<boolean> {
  if (lease.leasePolicy !== "reuse_by_environment" || !lease.providerLeaseId || lease.heartbeatRunId !== runId) return false;
  try {
    if (options.requireEarlierLease) {
      const [earlier] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
        eq(environmentLeases.companyId, lease.companyId),
        eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
        ne(environmentLeases.id, lease.id),
        sql`${environmentLeases.provider} is not distinct from ${lease.provider ?? null}`,
      )).limit(1);
      if (!earlier) return false;
    }
    const [current] = await db.select().from(environmentLeases)
      .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId)));
    if (!current || !options.allowedStatuses.includes(current.status)
      || current.heartbeatRunId !== runId || !current.metadata?.reusableSandboxLease) return false;
    return await supersedeReusableSandboxLease(db, current, { reason: options.reason, supersededByRunId: runId });
  } catch (error) {
    logger.warn({ err: error, runId, leaseId: lease.id }, options.logMessage);
    return false;
  }
}

/**
 * Takes a reused sandbox whose disk is full out of reuse for this workspace.
 *
 * An earlier run on the same sandbox can leave it full (its own files, a save
 * that could not finish). Every later run that resumes it fails the same way,
 * so the task never recovers. A sandbox made for this run has nothing of an
 * earlier run; a new one has the same disk, so this returns false for it and
 * the refusal stays with the board.
 *
 * It never throws: a failed write keeps the restore's own refusal.
 */
export async function retireFullReusableSandbox(db: Db, lease: EnvironmentLease, runId: string): Promise<boolean> {
  return supersedeReusableLeaseForRun(db, lease, runId, {
    requireEarlierLease: true,
    allowedStatuses: ["active"],
    reason: "sandbox_disk_full",
    logMessage: "Could not take a full reused sandbox out of reuse; the restore refusal stands",
  });
}

/**
 * Proactively retires a reusable sandbox after a final workspace save commits
 * when the sandbox either needed the zero-write fallback or dropped below the
 * free-space floor. The snapshot is already durable, so retiring even a first-run
 * sandbox lets the next run start cleanly without accumulated caches or build output.
 *
 * Never throws: failing to retire never fails an already-committed save.
 */
export async function retireLowSpaceReusableSandbox(
  db: Db,
  lease: EnvironmentLease,
  runId: string,
  reason: "sandbox_disk_full" | "sandbox_low_space" = "sandbox_low_space",
): Promise<boolean> {
  return supersedeReusableLeaseForRun(db, lease, runId, {
    requireEarlierLease: false,
    allowedStatuses: ["active", "retained", "pending_cleanup"],
    reason,
    logMessage: "Could not proactively retire a low-space reusable sandbox after save",
  });
}
