import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { registerScopedDeadlineWork } from "./scoped-deadline-work.js";

function createTestOwner() {
  return installDatabaseWorkSignals({
    transaction: async <T>(cb: (tx: unknown) => Promise<T>) => cb({}),
    execute: async () => [],
  });
}

type Entry = {
  id: string;
  companyId: string;
  dueAt: number;
  keys: string[];
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("registerScopedDeadlineWork concurrent admission", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("avoids O(N^2) key scans when draining due work alongside many future entries", async () => {
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const slow = deferred<Entry | null>();
      const entries: Entry[] = [
        { id: "entry-000-slow", companyId: "c1", dueAt: now - 10_000, keys: ["k:slow"] },
      ];
      for (let i = 1; i <= 100; i++) {
        const id = `entry-${String(i).padStart(3, "0")}-due`;
        entries.push({ id, companyId: "c1", dueAt: now - 5_000 + i, keys: [`k:due:${i}`, `shared:${i % 20}`] });
      }
      for (let i = 1; i <= 400; i++) {
        const id = `entry-${String(i).padStart(3, "0")}-future`;
        entries.push({ id, companyId: "c1", dueAt: now + 60_000 + i, keys: [`k:future:${i}`] });
      }

      let keyCalls = 0;
      const checked: string[] = [];
      const allDueChecked = deferred();

      const worker = registerScopedDeadlineWork<Entry, undefined>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeResponsePresentation,
          batchSize: 25,
          minimumPassIntervalMs: 1000,
          concurrentChecks: {
            limit: 4,
            admitDueWhileActive: true,
            key: (entry) => {
              keyCalls += 1;
              return entry.keys;
            },
          },
          decodeScope: () => undefined,
          matches: () => true,
          load: async () => entries,
          check: async (entry) => {
            if (entry.id === "entry-000-slow") return slow.promise;
            await Promise.resolve();
            checked.push(entry.id);
            if (checked.length === 100) allDueChecked.resolve();
            return null;
          },
        },
        () => true,
      );

      await allDueChecked.promise;
      slow.resolve(null);
      await worker.ready;

      expect(checked).toHaveLength(100);
      expect(onError).not.toHaveBeenCalled();
      // With indexed admission + lazy key caching, key() is called once per
      // batch/admitted entry and at most once for the earliest future entry —
      // never O(N^2) across all 501 entries on every admission.
      expect(keyCalls).toBeLessThanOrEqual(110);
    } finally {
      await coordinator.stop();
    }
  });

  it("does not spin when future deadlines exceed Node's 32-bit setTimeout limit", async () => {
    vi.useFakeTimers();
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const slow = deferred<Entry | null>();
      const farFuture = now + 35 * 24 * 60 * 60 * 1000; // 35 days > 2^31 - 1 ms
      const entries: Entry[] = [
        { id: "slow", companyId: "c1", dueAt: now - 1000, keys: ["k:slow"] },
        ...Array.from({ length: 20 }, (_, i) => ({
          id: `far-${i}`,
          companyId: "c1",
          dueAt: farFuture + i * 1000,
          keys: [`k:far:${i}`],
        })),
      ];

      let keyCalls = 0;
      const slowStarted = deferred();

      const worker = registerScopedDeadlineWork<Entry, undefined>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeWorkspaceFinalization,
          concurrentChecks: {
            limit: 4,
            admitDueWhileActive: true,
            key: (entry) => {
              keyCalls += 1;
              return entry.keys;
            },
          },
          decodeScope: () => undefined,
          matches: () => true,
          load: async () => entries,
          check: async (entry) => {
            if (entry.id === "slow") {
              slowStarted.resolve();
              return slow.promise;
            }
            return null;
          },
        },
        () => true,
      );

      await slowStarted.promise;
      const callsBefore = keyCalls;
      await vi.advanceTimersByTimeAsync(100);
      const callsAfter = keyCalls;

      slow.resolve(null);
      await worker.ready;

      expect(callsAfter - callsBefore).toBe(0);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it("enforces multi-key mutual exclusion and unparks entries only when all blocking keys are free", async () => {
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const holdA = deferred<Entry | null>();
      const holdB = deferred<Entry | null>();
      const startedA = deferred();
      const startedB = deferred();
      const completedBlocked = deferred();

      const activeKeys = new Set<string>();
      const order: string[] = [];

      const entries: Entry[] = [
        { id: "a", companyId: "c1", dueAt: now - 300, keys: ["k1"] },
        { id: "b", companyId: "c1", dueAt: now - 200, keys: ["k2"] },
        // Blocked by BOTH k1 and k2; put outside batchSize=2 so it goes through admission.
        { id: "c-both", companyId: "c1", dueAt: now - 100, keys: ["k1", "k2"] },
        { id: "d-free", companyId: "c1", dueAt: now - 50, keys: ["k3"] },
      ];

      const worker = registerScopedDeadlineWork<Entry, undefined>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeResponsePresentation,
          batchSize: 2,
          concurrentChecks: {
            limit: 4,
            admitDueWhileActive: true,
            key: (entry) => entry.keys,
          },
          decodeScope: () => undefined,
          matches: () => true,
          load: async () => entries,
          check: async (entry) => {
            for (const k of entry.keys) {
              expect(activeKeys.has(k)).toBe(false);
              activeKeys.add(k);
            }
            order.push(`start:${entry.id}`);
            try {
              if (entry.id === "a") {
                startedA.resolve();
                return await holdA.promise;
              }
              if (entry.id === "b") {
                startedB.resolve();
                return await holdB.promise;
              }
              if (entry.id === "c-both") {
                completedBlocked.resolve();
              }
              return null;
            } finally {
              order.push(`end:${entry.id}`);
              for (const k of entry.keys) activeKeys.delete(k);
            }
          },
        },
        () => true,
      );

      await Promise.all([startedA.promise, startedB.promise]);
      // d-free should run immediately without waiting for a or b.
      await vi.waitFor(() => expect(order).toContain("end:d-free"));
      expect(order).not.toContain("start:c-both");

      // Releasing only k1 must NOT unblock c-both because k2 is still held.
      holdA.resolve(null);
      await vi.waitFor(() => expect(order).toContain("end:a"));
      await Promise.resolve();
      await Promise.resolve();
      expect(order).not.toContain("start:c-both");

      // Releasing k2 unblocks c-both.
      holdB.resolve(null);
      await completedBlocked.promise;
      await worker.ready;

      expect(order).toContain("end:c-both");
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it("admits saved future deadlines and retries on schedule behind a slow check in (dueAt, id) order", async () => {
    vi.useFakeTimers();
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const slow = deferred<Entry | null>();
      const slowStarted = deferred();
      const events: Array<{ id: string; elapsed: number }> = [];
      let retryAttempts = 0;

      const entries: Entry[] = [
        { id: "slow", companyId: "c1", dueAt: now - 1000, keys: ["k:slow"] },
        { id: "b-later", companyId: "c1", dueAt: now + 2000, keys: ["k:b"] },
        { id: "a-tie-2", companyId: "c1", dueAt: now + 1000, keys: ["k:a2"] },
        { id: "a-tie-1", companyId: "c1", dueAt: now + 1000, keys: ["k:a1"] },
      ];

      const worker = registerScopedDeadlineWork<Entry, undefined>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeWorkspaceFinalization,
          minimumPassIntervalMs: 500,
          concurrentChecks: {
            limit: 2, // 1 slot held by slow, 1 slot admitting in deterministic order
            admitDueWhileActive: true,
            key: (entry) => entry.keys,
          },
          decodeScope: () => undefined,
          matches: () => true,
          load: async () => entries,
          check: async (entry) => {
            if (entry.id === "slow") {
              slowStarted.resolve();
              return slow.promise;
            }
            events.push({ id: entry.id, elapsed: Date.now() - now });
            if (entry.id === "a-tie-1" && retryAttempts === 0) {
              retryAttempts += 1;
              return { ...entry, dueAt: Date.now() + 1500 };
            }
            return null;
          },
        },
        () => true,
      );

      await slowStarted.promise;
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(events.map((e) => e.id)).toEqual(["a-tie-1", "a-tie-2"]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(events.map((e) => e.id)).toEqual(["a-tie-1", "a-tie-2", "b-later"]);

      await vi.advanceTimersByTimeAsync(500);
      expect(events.map((e) => e.id)).toEqual(["a-tie-1", "a-tie-2", "b-later", "a-tie-1"]);

      slow.resolve(null);
      await worker.ready;
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it("cleans up admission timers on stop and skips worker startup when no entries are due", async () => {
    vi.useFakeTimers();
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    const now = Date.now();
    let keyCalls = 0;

    const worker = registerScopedDeadlineWork<Entry, undefined>(
      coordinator,
      {
        queue: DELIVERY_QUEUES.nativeResponsePresentation,
        concurrentChecks: {
          limit: 4,
          admitDueWhileActive: true,
          key: (entry) => {
            keyCalls += 1;
            return entry.keys;
          },
        },
        decodeScope: () => undefined,
        matches: () => true,
        load: async () => [
          { id: "future-1", companyId: "c1", dueAt: now + 30_000, keys: ["k1"] },
          { id: "future-2", companyId: "c1", dueAt: now + 60_000, keys: ["k2"] },
        ],
        check: async () => null,
      },
      () => true,
    );

    await worker.ready;
    // Empty batch should not spin up admission workers or scan future entries.
    expect(keyCalls).toBe(0);
    // Coordinator still schedules the next saved deadline for sleep-aware wakeup.
    expect(coordinator.nextWakeAt()).toBe(now + 30_000);

    await coordinator.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it("backs off failed admitted entries and clears active admission timers on stop", async () => {
    vi.useFakeTimers();
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    const now = Date.now();
    const slow = deferred<Entry | null>();
    const slowStarted = deferred();
    let flakyAttempts = 0;

    registerScopedDeadlineWork<Entry, undefined>(
      coordinator,
      {
        queue: DELIVERY_QUEUES.nativeWorkspaceFinalization,
        batchSize: 1,
        minimumPassIntervalMs: 500,
        concurrentChecks: {
          limit: 3,
          admitDueWhileActive: true,
          key: (entry) => entry.keys,
        },
        decodeScope: () => undefined,
        matches: () => true,
        load: async () => [
          { id: "slow", companyId: "c1", dueAt: now - 1000, keys: ["k:slow"] },
          { id: "flaky", companyId: "c1", dueAt: now - 500, keys: ["k:flaky"] },
          { id: "later", companyId: "c1", dueAt: now + 60_000, keys: ["k:later"] },
        ],
        check: async (entry) => {
          if (entry.id === "slow") {
            slowStarted.resolve();
            return slow.promise;
          }
          if (entry.id === "flaky") {
            flakyAttempts += 1;
            throw new Error("transient failure");
          }
          return null;
        },
      },
      () => true,
    );

    await slowStarted.promise;
    // Wait for flaky to be admitted once and fail.
    await vi.advanceTimersByTimeAsync(0);
    expect(flakyAttempts).toBe(1);

    // Must not re-admit before the 30s failure backoff elapses.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(flakyAttempts).toBe(1);

    // At 30s, flaky is retried once more.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flakyAttempts).toBe(2);

    // Stopping while slow is still active and idle workers are parked clears all timers.
    const stopPromise = coordinator.stop();
    slow.resolve(null);
    await stopPromise;
    expect(vi.getTimerCount()).toBe(0);
  });
});
