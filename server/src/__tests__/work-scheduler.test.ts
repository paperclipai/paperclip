import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals, signalDatabaseWork } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { createWorkScheduler } from "../services/work-scheduler.js";
import { currentSkillActor, withSkillActor } from "../services/skill-access.js";
import type { AuthorizationActor } from "../services/authorization.js";
afterEach(() => vi.useRealTimers());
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
  it("does not leak a request actor into timer callbacks", async () => {
    const otherActor: AuthorizationActor = { type: "board", userId: "other-user", source: "session", companyIds: ["other-company"] };
    const seen: Array<ReturnType<typeof currentSkillActor>> = [];
    const s = createWorkScheduler();
    s.schedule("first", Date.now() + 25, () => { seen.push(currentSkillActor()); });
    withSkillActor(otherActor, () => { s.schedule("second", Date.now() + 100, () => {}); });
    await new Promise(resolve => setTimeout(resolve, 150));
    s.stop();
    expect(seen).toEqual([undefined]);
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
