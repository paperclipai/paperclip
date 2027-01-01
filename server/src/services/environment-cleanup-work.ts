import type { Db } from "@paperclipai/db";
import { ENVIRONMENT_CLEANUP_RETRY_MS, nextEnvironmentCleanupAt } from "./environment-cleanup-state.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "./delivery-work-notifications.js";
import { subscribeDeferredEnvironmentCleanup } from "./environment-cleanup-notifications.js";

export type EnvironmentCleanupSuppressionReason =
  | "worktree_instance" | "database_restore_in_progress" | "task_drain" | null;

/**
 * One cleanup sweep. An active lease of an ended run moves to cleanup first,
 * so this sweep can stop its sandbox. This runs while scheduling is
 * suppressed or the scheduler is disabled. It starts no run. A worktree
 * instance keeps its suppression: its database can be a copy of another
 * instance, so its leases can belong to that instance. A failure of the
 * orphan sweep never stops the pending cleanup sweep.
 */
export async function runEnvironmentLeaseCleanupSweep(input: {
  backoffMs: number;
  suppressionReason: () => Promise<EnvironmentCleanupSuppressionReason>;
  /** The sandbox provider plugin must answer before a lease is recovered. */
  pluginsReady: () => Promise<unknown>;
  sweepOrphanedActiveLeases: (opts: { backoffMs: number; onDeferredDeadline?: (at: number) => void }) => Promise<{ recovered: number }>;
  sweepPendingCleanupLeases: (opts: { backoffMs: number }) => Promise<{ swept: number; destroyed: number; capped: number }>;
  onOrphanError?: (error: unknown) => void;
}): Promise<{ recovered: number; swept: number; destroyed: number; capped: number; deferredDeadlineAt: number | null }> {
  let recovered = 0;
  // Leases the sweep cannot act on yet name their actual retry deadline
  // (a deferral, a live holder, unfinished preservation). Leases kept by a
  // live holder or another obligation wake through that owner, so an
  // untouched lease never keeps this worker scanning on a spacing timer.
  let deferredDeadlineAt: number | null = null;
  if (await input.suppressionReason() !== "worktree_instance") {
    try {
      await input.pluginsReady();
      recovered = (await input.sweepOrphanedActiveLeases({
        backoffMs: input.backoffMs,
        onDeferredDeadline: at => {
          if (Number.isFinite(at)) deferredDeadlineAt = deferredDeadlineAt === null ? at : Math.min(deferredDeadlineAt, at);
        },
      })).recovered;
    } catch (error) {
      input.onOrphanError?.(error);
    }
  }
  const pending = await input.sweepPendingCleanupLeases({ backoffMs: input.backoffMs });
  return { recovered, ...pending, deferredDeadlineAt };
}

export function registerEnvironmentCleanupWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  input: {
    sweepPending: (backoffMs: number) => Promise<unknown>;
    historical?: { sweep: () => Promise<unknown>; hasPending: () => Promise<boolean> };
    canRun: () => boolean;
    minimumSpacingMs?: number;
  },
) {
  const spacing = input.minimumSpacingMs ?? 30_000;
  function register(queue: DeliveryQueue, run: () => Promise<unknown>, deadline: () => Promise<number | null>, minimumSpacing = spacing, runDuringDrain = false) {
    let requested = 1, reconciled = 0, next: number | null = null, earliest = 0;
    let sweepComplete = false;
    let lastDeadlineCheckAt = 0;
    const deadlineRecheckMinMs = Math.min(5_000, minimumSpacing);
    const worker = coordinator.register(queue, {
      retryMs: spacing, coalesceMs: Math.min(1_000, minimumSpacing), pausePassiveMaintenance: true,
      // Cleanup stops sandboxes and starts no run, so it continues in drain.
      runDuringDrain,
      onSettled: () => { requested++; },
      run: async () => {
        if (!input.canRun()) { requested++; next = null; return; }
        const now = Date.now();
        if (now < earliest) {
          next = earliest;
          const generation = requested;
          if (sweepComplete && now - lastDeadlineCheckAt >= deadlineRecheckMinMs) {
            lastDeadlineCheckAt = now;
            if (await deadline() === null) { next = null; reconciled = generation; }
          }
          return;
        }
        const generation = ++requested;
        earliest = now + minimumSpacing;
        sweepComplete = false;
        await run();
        const due = await deadline();
        lastDeadlineCheckAt = Date.now();
        next = due === null ? null : Math.max(due, earliest);
        reconciled = generation;
        sweepComplete = true;
      },
      hasPending: async () => requested !== reconciled,
      nextRunAt: () => next,
    });
    return { ready: worker.ready, wake: () => { requested++; worker.wake(); } };
  }
  let initial = true;
  let deferredDeadlineAt: number | null = null;
  const pending = register(DELIVERY_QUEUES.environmentCleanup, async () => {
    const result = await input.sweepPending(initial ? 0 : ENVIRONMENT_CLEANUP_RETRY_MS) as
      { deferredDeadlineAt?: number | null } | undefined;
    deferredDeadlineAt = result?.deferredDeadlineAt ?? null;
    initial = false;
  }, async () => {
    const saved = await nextEnvironmentCleanupAt(db);
    if (deferredDeadlineAt === null) return saved;
    return saved === null ? deferredDeadlineAt : Math.min(saved, deferredDeadlineAt);
  }, spacing, true);
  const unsubscribe = subscribeDeferredEnvironmentCleanup(db, pending.wake);
  const historical = input.historical;
  if (historical) register(DELIVERY_QUEUES.historicalCleanup, historical.sweep,
    async () => await historical.hasPending() ? Date.now() + ENVIRONMENT_CLEANUP_RETRY_MS : null,
    Math.max(spacing, ENVIRONMENT_CLEANUP_RETRY_MS));
  // The coordinator tracks and joins historical work; provider checks must not
  // delay server readiness or starting the heartbeat scheduler.
  return { ready: pending.ready, stop: unsubscribe };
}
