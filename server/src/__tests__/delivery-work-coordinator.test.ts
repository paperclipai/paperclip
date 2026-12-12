import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals, publishDatabaseWorkSettled, signalDatabaseWork } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";

afterEach(() => vi.useRealTimers());

describe("delivery work coordinator settlement deadlines", () => {
  const queue = DELIVERY_QUEUES.mcpClientMirror;
  function createOwner() {
    const execute = vi.fn(async () => [{ xid: "1", status: "in progress" }]);
    const owner = {
      execute,
      transaction: async (callback: (tx: object) => Promise<unknown>) => {
        await callback({ ...owner });
        throw new Error("commit outcome unknown");
      },
    };
    return installDatabaseWorkSignals(owner);
  }

  it.each(["committed", "aborted"])("preserves the restored deadline after a replacement reconciles a %s write", async status => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    const input = { owner, canRun: () => true, onError: vi.fn() };
    const previous = createDeliveryWorkCoordinator(input);
    const task = { retryMs: 5_000, run: vi.fn(async () => {}), hasPending: async () => false, nextRunAt: () => 30_000 };
    await previous.register(queue, task).ready;
    await expect(owner.transaction(tx => signalDatabaseWork(tx, queue))).rejects.toThrow();
    await previous.stop();
    owner.execute.mockResolvedValue([{ xid: "1", status }]);
    task.run.mockClear();
    const coordinator = createDeliveryWorkCoordinator(input);
    try {
      await coordinator.register(queue, task).ready;
      expect(task.run).toHaveBeenCalledTimes(1);
      expect(coordinator.nextWakeAt()).toBe(30_000);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(task.run).toHaveBeenCalledTimes(1);
    } finally { await coordinator.stop(); }
  });

  it("keeps the reconcile retry backoff when a settlement arrives before reconciliation fails", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    await expect(owner.transaction(tx => signalDatabaseWork(tx, queue))).rejects.toThrow();
    const error = new Error("status lookup failed");
    owner.execute.mockImplementation(async () => {
      publishDatabaseWorkSettled(owner, queue);
      throw error;
    });
    const onError = vi.fn(), run = vi.fn(async () => {});
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      await coordinator.register(queue, { retryMs: 5_000, run, hasPending: async () => false }).ready;
      expect(run).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(error, queue);
      expect(coordinator.nextWakeAt()).toBe(5_000);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally { await coordinator.stop(); }
  });

  it("consumes the initial wake when dispatch is skipped during drain", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    const run = vi.fn(async () => {});
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => false, canReconcile: () => true, onError: vi.fn() });
    try {
      const worker = coordinator.register(queue, { retryMs: 5_000, coalesceMs: 10, run, hasPending: async () => true });
      worker.wake();
      await worker.ready;
      expect(run).not.toHaveBeenCalled();
      expect(coordinator.nextWakeAt()).toBe(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(coordinator.nextWakeAt()).toBe(10_000);
    } finally { await coordinator.stop(); }
  });

  it.each([false, true])("retains a settlement wake during a run that fails: %s", async fails => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: vi.fn() });
    const run = vi.fn(async () => {
      publishDatabaseWorkSettled(owner, queue);
      if (fails) throw new Error("run failed");
    });
    try {
      await coordinator.register(queue, { retryMs: 5_000, run, hasPending: async () => false, nextRunAt: () => 30_000 }).ready;
      expect(run).toHaveBeenCalledTimes(1);
      expect(coordinator.nextWakeAt()).toBe(0);
    } finally { await coordinator.stop(); }
  });
});
