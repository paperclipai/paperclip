import { notifyQueuedRunDispatch } from "../run-dispatch-notifications.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, sandboxCreationOperations, type Db } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { hasRemoteTerminationReceipt } from "../remote-execution-termination.js";
import { clearWarmPreparedLeaseIdentitySynced } from "../plugin-task-ownership.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";

export const NATIVE_STARTUP_CLEANUP_PENDING = "native_startup_cleanup_pending";

export class NativeStartupCleanupPendingError extends Error {
  constructor(readonly contextId: string, readonly deadlineAtMs: number, readonly leaseOwner: string,
    readonly requiresPreparationStop: boolean, readonly leaseId?: string) {
    super(NATIVE_STARTUP_CLEANUP_PENDING);
    this.name = "NativeStartupCleanupPendingError";
  }
}

type Run = typeof heartbeatRuns.$inferSelect;
export interface NativeStartupCleanup {
  schema: "paperclip.native-startup-cleanup.v1";
  companyId: string; agentId: string; runId: string;
  contextId: string; deadlineAtMs: number; leaseOwner: string;
  controllerGeneration: number; attempt: number; leaseId: string; taskId: string;
  requiresPreparationStop: boolean; state: "pending" | "complete"; auditId: string;
  beforeProviderWork?: boolean;
}

export function readNativeStartupCleanup(run: Pick<Run, "id" | "companyId" | "agentId" | "resultJson">): NativeStartupCleanup | null {
  const marker = run.resultJson?.nativeStartupCleanup as NativeStartupCleanup | undefined;
  return marker?.schema === "paperclip.native-startup-cleanup.v1" && marker.companyId === run.companyId &&
    marker.runId === run.id && marker.agentId === run.agentId && ["contextId", "leaseOwner", "leaseId", "taskId", "auditId"].every(key =>
      typeof marker[key as keyof NativeStartupCleanup] === "string" && String(marker[key as keyof NativeStartupCleanup]).length > 0) &&
    Number.isSafeInteger(marker.deadlineAtMs) && Number.isSafeInteger(marker.controllerGeneration) && marker.controllerGeneration > 0 &&
    Number.isSafeInteger(marker.attempt) && marker.attempt > 0 && typeof marker.requiresPreparationStop === "boolean" &&
    ["pending", "complete"].includes(marker.state) ? marker : null;
}

export function readNativeStartupContext(run: Run,
  owner: { leaseOwner: string | null; controllerGeneration: number; attempt: number; resultId: string | null }) {
  const value = run.runnerProfileJson?.nativeStartupContext as { schema?: unknown; companyId?: unknown; agentId?: unknown; runId?: unknown;
    contextId?: unknown; deadlineAtMs?: unknown; leaseId?: unknown; leaseOwner?: unknown; controllerGeneration?: unknown; attempt?: unknown } | undefined;
  if (run.runtimeMode !== "native" || run.status !== "running" || run.sessionIdAfter || owner.resultId || isNativeRunnerOwnershipHeld(run) ||
      !owner.leaseOwner || owner.controllerGeneration < 1 || owner.attempt < 1 || value?.schema !== "paperclip.native-startup-context.v1" ||
      value.companyId !== run.companyId || value.agentId !== run.agentId || value.runId !== run.id || value.leaseOwner !== owner.leaseOwner ||
      value.controllerGeneration !== owner.controllerGeneration || value.attempt !== owner.attempt ||
      typeof value.contextId !== "string" || !value.contextId || typeof value.leaseId !== "string" || !value.leaseId ||
      !Number.isSafeInteger(value.deadlineAtMs)) return null;
  return { contextId: value.contextId, leaseId: value.leaseId, deadlineAtMs: Number(value.deadlineAtMs) };
}

export async function clearNativeStartupContext(db: Db, input: {
  companyId: string; runId: string; contextId: string; leaseOwner: string; controllerGeneration: number;
}): Promise<void> {
  const cleared = await db.update(heartbeatRuns).set({
    runnerProfileJson: sql`${heartbeatRuns.runnerProfileJson} - 'nativeStartupContext'`,
  }).where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId),
    eq(heartbeatRuns.status, "running"),
    sql`coalesce(${heartbeatRuns.resultJson}->'nativeStartupCleanup'->>'state', '') != 'pending'`,
    sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'contextId' = ${input.contextId}`,
    sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'leaseOwner' = ${input.leaseOwner}`,
    sql`${heartbeatRuns.runnerProfileJson}->'nativeStartupContext'->>'controllerGeneration' = ${String(input.controllerGeneration)}`,
    sql`exists (select 1 from ${nativeRunFinalizations} where ${nativeRunFinalizations.runId} = ${input.runId}
      and ${nativeRunFinalizations.leaseOwner} = ${input.leaseOwner}
      and ${nativeRunFinalizations.controllerGeneration} = ${input.controllerGeneration})`,
  )).returning({ id: heartbeatRuns.id });
  if (cleared.length !== 1) throw new Error("Native startup fallback lost authority");
}

export async function promoteNativeStartupCleanup(db: Db, run: Run,
  owner: { leaseOwner: string | null; leaseExpiresAt: Date | null; controllerGeneration: number; attempt: number; resultId: string | null },
  now: Date): Promise<boolean> {
  const startup = readNativeStartupContext(run, owner);
  if (!startup || startup.deadlineAtMs > now.getTime() || !owner.leaseOwner || !owner.leaseExpiresAt || owner.leaseExpiresAt > now || isNativeRunnerOwnershipHeld(run)) return false;
  const [lease] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.id, startup.leaseId),
    eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
    sql`${environmentLeases.metadata}->>'runnerTaskLease' = 'true'`));
  if (!lease) return false;
  const prepared = lease.metadata?.runnerTaskStartup as { contextId?: unknown; runId?: unknown } | undefined;
  return requestNativeStartupCleanup(db, { companyId: run.companyId, agentId: run.agentId, runId: run.id,
    ...startup, leaseOwner: owner.leaseOwner,
    requiresPreparationStop: prepared?.contextId === startup.contextId && prepared.runId === run.id }, { publish: false });
}

export async function requestNativeStartupCleanup(db: Db, input: {
  companyId: string; agentId: string; runId: string; contextId: string; deadlineAtMs: number; leaseOwner: string;
  requiresPreparationStop: boolean;
  leaseId?: string;
}, options: { publish?: boolean } = {}): Promise<boolean> {
  let publication: Parameters<typeof publishActivity>[0] | null = null;
  const [binding] = await db.select({ issueId: nativeRunFinalizations.issueId }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, input.runId)));
  if (!binding) return false;
  const requested = await db.transaction(async tx => {
    await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, binding.issueId))).for("update");
    const [coordinator] = await tx.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, input.runId))).for("update");
    const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.agentId, input.agentId))).for("update");
    if (!run || !coordinator || run.runtimeMode !== "native" || run.status !== "running" || run.sessionIdAfter || coordinator.resultId ||
        isNativeRunnerOwnershipHeld(run)) return false;
    const existing = readNativeStartupCleanup(run);
    if (existing) return existing.contextId === input.contextId;
    if (coordinator.leaseOwner !== input.leaseOwner) return false;
    const leases = await tx.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.heartbeatRunId, input.runId), input.leaseId ? eq(environmentLeases.id, input.leaseId) : undefined,
      sql`${environmentLeases.metadata}->>'runnerTaskLease' = 'true'`)).for("update");
    if (leases.length !== 1 || !leases[0]!.providerLeaseId) throw new Error("Native startup cleanup lease unavailable");
    const lease = leases[0]!;
    const activity = await persistActivity(tx as unknown as Db, { companyId: input.companyId, actorType: "system",
      actorId: "native-startup-cleanup", action: "native.startup_cleanup_requested", entityType: "heartbeat_run", entityId: run.id,
      agentId: run.agentId, runId: run.id, issueId: run.nativeIssueId ?? undefined,
      details: { contextId: input.contextId, deadlineAtMs: input.deadlineAtMs, leaseId: lease.id,
        controllerGeneration: coordinator.controllerGeneration, reason: "startup_worker_unsettled" } });
    if (!activity.activity?.id) throw new Error("Native startup cleanup audit unavailable");
    publication = activity.publication;
    const preparation = lease.metadata?.runnerTaskStartup as { contextId?: unknown; runId?: unknown } | undefined;
    const marker: NativeStartupCleanup = { schema: "paperclip.native-startup-cleanup.v1", companyId: run.companyId, agentId: run.agentId,
      runId: run.id, contextId: input.contextId, deadlineAtMs: input.deadlineAtMs, leaseOwner: input.leaseOwner,
      controllerGeneration: coordinator.controllerGeneration, attempt: coordinator.attempt, leaseId: lease.id,
      taskId: lease.providerLeaseId!, requiresPreparationStop: input.requiresPreparationStop ||
        (preparation?.contextId === input.contextId && preparation.runId === run.id), state: "pending", auditId: activity.activity.id };
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionFinalization);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.environmentCleanup);
    await tx.update(heartbeatRuns).set({ errorCode: NATIVE_STARTUP_CLEANUP_PENDING,
      error: "Native startup timed out. Cancellation and verified cleanup are pending.",
      resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ nativeStartupCleanup: marker,
        startupCancellation: { ...run.resultJson?.startupCancellation as object, requestedAt: new Date().toISOString() } })}::jsonb`,
      updatedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    await tx.update(nativeRunFinalizations).set({ phase: "terminal_failure", failureCode: NATIVE_STARTUP_CLEANUP_PENDING,
      nextAttemptAt: null, controlDeadlineAt: new Date(), recoveryState: "blocked", updatedAt: new Date() })
      .where(eq(nativeRunFinalizations.runId, run.id));
    await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
      runnerTaskRetiring: true, runnerTaskStartupCleanup: { contextId: marker.contextId, requiresPreparationStop: marker.requiresPreparationStop },
    })}::jsonb`, updatedAt: new Date() }).where(eq(environmentLeases.id, lease.id));
    clearWarmPreparedLeaseIdentitySynced(db, { companyId: input.companyId, leaseId: lease.id });
    return true;
  });
  if (publication && options.publish !== false) publishActivity(publication);
  return requested;
}

async function assertStartupCreationsStopped(db: Db, marker: NativeStartupCleanup): Promise<void> {
  const creations = await db.select({ creation: sandboxCreationOperations, lease: environmentLeases }).from(sandboxCreationOperations)
    .leftJoin(environmentLeases, eq(environmentLeases.id, sandboxCreationOperations.leaseId)).where(and(
      eq(sandboxCreationOperations.companyId, marker.companyId), eq(sandboxCreationOperations.runId, marker.runId),
      sql`${sandboxCreationOperations.metadata}->>'runnerTaskLease' = 'true'`));
  if (creations.some(({ creation, lease }) => creation.state !== "attached" &&
      (!["cleanup_pending", "resolved"].includes(creation.state) || !lease || lease.companyId !== marker.companyId || lease.heartbeatRunId !== marker.runId ||
        lease.providerLeaseId !== creation.metadata.creationProviderLeaseId || lease.cleanupStatus !== "success" || !hasRemoteTerminationReceipt(lease)))) {
    throw conflict("Task cleanup is still pending", { code: NATIVE_STARTUP_CLEANUP_PENDING });
  }
}

export async function verifyNativeStartupCleanup(db: Db, run: Run, release: () => Promise<unknown>): Promise<void> {
  const marker = readNativeStartupCleanup(run);
  if (!marker || isNativeRunnerOwnershipHeld(run) || !["running", "cancelled"].includes(run.status)) throw conflict("Native startup cleanup intent unavailable");
  const read = async () => {
    const [lease] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.id, marker.leaseId)));
    if (!lease || lease.heartbeatRunId !== run.id || lease.providerLeaseId !== marker.taskId) throw conflict("Native startup cleanup target changed");
    return lease;
  };
  const [owner] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id));
  if (!owner || owner.controllerGeneration !== marker.controllerGeneration || owner.attempt !== marker.attempt ||
      owner.leaseOwner !== marker.leaseOwner || owner.resultId) throw conflict("Native startup cleanup ownership changed");
  let lease = await read();
  const stopped = (value: typeof lease) => hasRemoteTerminationReceipt(value) && value.cleanupStatus === "success" &&
    (!marker.requiresPreparationStop || value.metadata?.runnerTaskPreparationStopped === true);
  if (!stopped(lease)) { await release(); lease = await read(); }
  if (!stopped(lease)) throw conflict("Task cleanup is still pending", { code: NATIVE_STARTUP_CLEANUP_PENDING });
  await assertStartupCreationsStopped(db, marker);
  await db.transaction(async tx => {
    await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, run.companyId), eq(issues.id, run.nativeIssueId!))).for("update");
    const [coordinator] = await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run.id)).for("update");
    const [current] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).for("update");
    const observed = current && readNativeStartupCleanup(current);
    const [receipt] = await tx.select().from(environmentLeases).where(eq(environmentLeases.id, marker.leaseId)).for("update");
    if (!coordinator || !current || isNativeRunnerOwnershipHeld(current) || coordinator.resultId || coordinator.controllerGeneration !== marker.controllerGeneration ||
        coordinator.attempt !== marker.attempt || coordinator.leaseOwner !== marker.leaseOwner || observed?.contextId !== marker.contextId ||
        !receipt || receipt.providerLeaseId !== marker.taskId || receipt.heartbeatRunId !== run.id || !stopped(receipt)) {
      throw conflict("Native startup cleanup ownership changed");
    }
    await assertStartupCreationsStopped(tx as unknown as Db, marker);
    await tx.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson}, '{nativeStartupCleanup,state}', '"complete"'::jsonb)`, updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));
  });
}

export async function acknowledgeNativeStartupCleanup(db: Db, input: { companyId: string; runId: string }): Promise<boolean> {
  const [binding] = await db.select({ issueId: nativeRunFinalizations.issueId }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.runId, input.runId)));
  if (!binding) return false;
  return db.transaction(async tx => {
    await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, binding.issueId))).for("update");
    const [owner] = await tx.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, input.runId)).for("update");
    const [run] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId)).for("update");
    const marker = run && readNativeStartupCleanup(run);
    if (!owner || !run || run.status !== "cancelled" || !marker || marker.state !== "complete" || owner.resultId ||
        owner.failureCode !== NATIVE_STARTUP_CLEANUP_PENDING || owner.controllerGeneration !== marker.controllerGeneration ||
        owner.attempt !== marker.attempt || owner.leaseOwner !== marker.leaseOwner) return false;
    const [lease] = await tx.select().from(environmentLeases).where(eq(environmentLeases.id, marker.leaseId)).for("update");
    if (!lease || lease.heartbeatRunId !== run.id || lease.providerLeaseId !== marker.taskId || !hasRemoteTerminationReceipt(lease) ||
        (marker.requiresPreparationStop && lease.metadata?.runnerTaskPreparationStopped !== true)) return false;
    await assertStartupCreationsStopped(tx as unknown as Db, marker);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.environmentCleanup);
    await notifyQueuedRunDispatch(tx, { companyId: run.companyId });
    await tx.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, controlDeadlineAt: null, recoveryState: null,
      failureCode: "native_retry_cancelled", updatedAt: new Date() }).where(and(eq(nativeRunFinalizations.runId, input.runId), isNull(nativeRunFinalizations.resultId)));
    return true;
  });
}
