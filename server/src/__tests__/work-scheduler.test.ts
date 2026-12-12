import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals, publishDatabaseWorkSettled, signalDatabaseWork } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { createWorkScheduler } from "../services/work-scheduler.js";
afterEach(() => vi.useRealTimers());
describe("delivery work coordinator settlement deadlines", () => {
  it.each(["committed", "aborted"])("restores the saved deadline after a replacement reconciles a %s write", async status => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const execute = vi.fn(async () => [{ xid: "1", status: "in progress" }]);
    const owner = installDatabaseWorkSignals({
      execute,
      transaction: async (callback: (tx: object) => Promise<unknown>) => {
        await callback({ execute, transaction: async () => {} });
        throw new Error("lost commit response");
      },
    });
    const queue = DELIVERY_QUEUES.chatGitHubWebhookRecovery;
    const previous = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: () => {} });
    await previous.register(queue, { retryMs: 5_000, run: async () => {}, hasPending: async () => false }).ready;
    await expect(owner.transaction(tx => signalDatabaseWork(tx, queue))).rejects.toThrow("lost commit response");
    await previous.stop();
    execute.mockResolvedValue([{ xid: "1", status }]);
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: () => {} });
    const run = vi.fn(async () => {});
    try {
      await coordinator.register(queue, {
        retryMs: 5_000, run, hasPending: async () => false, nextRunAt: () => 30_000,
      }).ready;
      expect(coordinator.nextWakeAt()).toBe(30_000);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { await coordinator.stop(); }
  });

  it("keeps reconcile backoff when an earlier settlement wakes the same pass", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const execute = vi.fn(async () => [{ xid: "1", status: "committed" }]);
    const owner = installDatabaseWorkSignals({
      execute,
      transaction: async (callback: (tx: object) => Promise<unknown>) => {
        await callback({ execute, transaction: async () => {} });
        throw new Error("lost commit response");
      },
    });
    const queue = DELIVERY_QUEUES.chatGitHubWebhookRecovery;
    for (let i = 0; i < 2; i++) {
      await expect(owner.transaction(tx => signalDatabaseWork(tx, queue))).rejects.toThrow("lost commit response");
    }
    const failure = new Error("status probe failed");
    execute.mockResolvedValueOnce([{ xid: "1", status: "committed" }]).mockRejectedValueOnce(failure);
    const onError = vi.fn(), run = vi.fn(async () => {});
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      await coordinator.register(queue, { retryMs: 5_000, run, hasPending: async () => false }).ready;
      expect(onError).toHaveBeenCalledWith(failure, queue);
      expect(run).not.toHaveBeenCalled();
      expect(coordinator.nextWakeAt()).toBe(5_000);
    } finally { await coordinator.stop(); }
  });

  it.each([false, true])("retains a settlement wake during a run with failure %s", async fails => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = installDatabaseWorkSignals({ execute: async () => [], transaction: async () => {} });
    const queue = DELIVERY_QUEUES.chatGitHubWebhookRecovery;
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: () => {} });
    try {
      await coordinator.register(queue, {
        retryMs: 5_000,
        run: async () => {
          publishDatabaseWorkSettled(owner, queue);
          if (fails) throw new Error("run failed");
        },
        hasPending: async () => false,
        nextRunAt: () => 30_000,
      }).ready;
      expect(coordinator.nextWakeAt()).toBe(0);
    } finally { await coordinator.stop(); }
  });
});
describe("work scheduler", () => {
  it("owns one timer, replaces named deadlines, and exposes the earliest wake", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const s = createWorkScheduler();
    const first = vi.fn(), second = vi.fn();
    s.schedule("first", 100, first);
    s.schedule("second", 50, second);
    s.schedule("first", 20, first);
    expect(vi.getTimerCount()).toBe(1);
    expect(s.nextWakeAt()).toBe(20);
    await vi.advanceTimersByTimeAsync(20);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(s.nextWakeAt()).toBe(50);
    s.cancel("second");
    expect(s.nextWakeAt()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("honors cancellation during dispatch and isolates a failing callback", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const s = createWorkScheduler(), cancelled = vi.fn(), later = vi.fn();
    s.schedule("first", 10, () => { s.cancel("cancelled"); throw new Error("failure"); });
    s.schedule("cancelled", 10, cancelled);
    s.schedule("later", 20, later);
    await vi.advanceTimersByTimeAsync(20);
    expect(cancelled).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore(); s.stop();
  });
  it("does not fire distant deadlines early and cannot restart after stop", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const s = createWorkScheduler(), run = vi.fn();
    s.schedule("far", 3_000_000_000, run);
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(852_516_353);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop(); s.schedule("late", Date.now(), run);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => createWorkScheduler().schedule("bad", NaN, run)).toThrow("finite");
  });
});
describe("delivery work coordinator error backoff deadlines", () => {
  function createOwner() {
    let xid = 0;
    const owner = {
      execute: async () => [{ xid: String(++xid), status: "committed" }],
      transaction: async (callback: (tx: object) => Promise<unknown>) => callback({ ...owner }),
    };
    return installDatabaseWorkSignals(owner);
  }
  it("honors a future retryAtOnError deadline beyond retryMs without waking early while keeping nextRunAtOnError capped at retryMs", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    const calls: number[] = [];
    let retryAt: number | null = null;
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: () => {} });
    const worker = coordinator.register(DELIVERY_QUEUES.mcpClientMirror, {
      retryMs: 5_000,
      run: async () => {
        calls.push(Date.now());
        retryAt = Date.now() + 80_000;
        throw new Error("backed off");
      },
      hasPending: async () => false,
      nextRunAt: () => retryAt,
      retryAtOnError: () => retryAt,
    });
    await worker.ready;
    expect(calls).toEqual([0]);
    expect(coordinator.nextWakeAt()).toBe(80_000);
    await vi.advanceTimersByTimeAsync(79_999);
    expect(calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([0, 80_000]);

    const staleDeadlineWorker = coordinator.register(DELIVERY_QUEUES.scheduledBoardPosts, {
      retryMs: 5_000,
      run: async () => { throw new Error("temporary db error"); },
      hasPending: async () => false,
      nextRunAt: () => Date.now() + 86_400_000,
      nextRunAtOnError: () => Date.now() + 86_400_000,
    });
    await staleDeadlineWorker.ready;
    expect(coordinator.nextWakeAt()).toBe(85_000);
    await coordinator.stop();
  });
  it("falls back to retryMs when retryAtOnError returns null, non-finite, or database work is pending", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const owner = createOwner();
    const errors: unknown[] = [];
    let nextValue: number | null = null;
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError: error => errors.push(error) });
    const worker = coordinator.register(DELIVERY_QUEUES.mcpClientMirror, {
      retryMs: 5_000,
      run: async () => { throw new Error("boom"); },
      hasPending: async () => false,
      retryAtOnError: () => nextValue,
    });
    await worker.ready;
    expect(coordinator.nextWakeAt()).toBe(5_000);

    nextValue = Number.NaN;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(coordinator.nextWakeAt()).toBe(10_000);
    expect(errors.at(-1)).toBeInstanceOf(AggregateError);

    nextValue = Date.now() + 120_000;
    let releaseTx!: () => void;
    const pendingTx = owner.transaction(async tx => {
      await signalDatabaseWork(tx, DELIVERY_QUEUES.mcpClientMirror);
      await new Promise<void>(resolve => { releaseTx = resolve; });
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(coordinator.nextWakeAt()).toBe(15_000);
    releaseTx();
    await pendingTx;
    await coordinator.stop();
  });
});
