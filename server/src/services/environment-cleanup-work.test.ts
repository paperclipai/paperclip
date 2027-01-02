import { describe, expect, it, vi } from "vitest";
import { registerEnvironmentCleanupWork, runEnvironmentLeaseCleanupSweep } from "./environment-cleanup-work.js";

describe("environment lease cleanup sweep composition", () => {
  it("recovers orphaned active leases before pending cleanup, after plugins are ready", async () => {
    const order: string[] = [];
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "database_restore_in_progress",
      pluginsReady: async () => { order.push("plugins"); },
      sweepOrphanedActiveLeases: async () => { order.push("orphaned"); return { recovered: 1 }; },
      sweepPendingCleanupLeases: async () => { order.push("pending"); return { swept: 1, destroyed: 1, capped: 0 }; },
    });
    expect(order).toEqual(["plugins", "orphaned", "pending"]);
    expect(result).toEqual({ recovered: 1, swept: 1, destroyed: 1, capped: 0, deferredDeadlineAt: null });
  });

  it("still runs pending cleanup when the orphan sweep fails", async () => {
    const onOrphanError = vi.fn();
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "task_drain",
      pluginsReady: async () => undefined,
      sweepOrphanedActiveLeases: async () => { throw new Error("boom"); },
      sweepPendingCleanupLeases: async () => ({ swept: 2, destroyed: 0, capped: 0 }),
      onOrphanError,
    });
    expect(onOrphanError).toHaveBeenCalledOnce();
    expect(result).toEqual({ recovered: 0, swept: 2, destroyed: 0, capped: 0, deferredDeadlineAt: null });
  });

  it("keeps the worktree suppression for orphaned leases", async () => {
    const sweepOrphanedActiveLeases = vi.fn(async () => ({ recovered: 1 }));
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => "worktree_instance",
      pluginsReady: async () => undefined,
      sweepOrphanedActiveLeases,
      sweepPendingCleanupLeases: async () => ({ swept: 0, destroyed: 0, capped: 0 }),
    });
    expect(sweepOrphanedActiveLeases).not.toHaveBeenCalled();
    expect(result).toMatchObject({ recovered: 0, deferredDeadlineAt: null });
  });

  it("reports the earliest deferred deadline for leases it cannot act on yet", async () => {
    const result = await runEnvironmentLeaseCleanupSweep({
      backoffMs: 0,
      suppressionReason: async () => null,
      pluginsReady: async () => undefined,
      sweepOrphanedActiveLeases: async opts => {
        opts.onDeferredDeadline?.(2_000);
        opts.onDeferredDeadline?.(1_000);
        return { recovered: 0 };
      },
      sweepPendingCleanupLeases: async () => ({ swept: 0, destroyed: 0, capped: 0 }),
    });
    expect(result.deferredDeadlineAt).toBe(1_000);
  });

  it("registers the cleanup queue to run during a task drain", () => {
    const registrations: Array<{ queue: string; task: { runDuringDrain?: boolean } }> = [];
    const coordinator = {
      register: (queue: string, task: { runDuringDrain?: boolean }) => {
        registrations.push({ queue, task });
        return { ready: Promise.resolve(), wake: () => undefined };
      },
    };
    const worker = registerEnvironmentCleanupWork({} as never, coordinator as never, {
      sweepPending: async () => undefined,
      canRun: () => true,
    });
    expect(registrations).toHaveLength(1);
    expect(registrations[0]!.task.runDuringDrain).toBe(true);
    worker.stop();
  });
});
