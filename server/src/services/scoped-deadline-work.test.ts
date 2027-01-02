import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals, publishDatabaseWorkSettled } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { createAdmissionIndex, registerScopedDeadlineWork } from "./scoped-deadline-work.js";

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

  it("clamps future deadlines above Node's 32-bit setTimeout limit and schedules the remainder after the boundary", async () => {
    vi.useFakeTimers();
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const slow = deferred<Entry | null>();
      const totalDelayMs = 35 * 24 * 60 * 60 * 1000; // 35 days > 2^31 - 1 ms
      const farFuture = now + totalDelayMs;
      const entries: Entry[] = [
        { id: "slow", companyId: "c1", dueAt: now - 1000, keys: ["k:slow"] },
        ...Array.from({ length: 20 }, (_, i) => ({
          id: `far-${i}`,
          companyId: "c1",
          dueAt: farFuture + i * 1000,
          keys: [`k:far:${i}`],
        })),
      ];

      const slowStarted = deferred();
      const admittedFar: string[] = [];

      const worker = registerScopedDeadlineWork<Entry, undefined>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeWorkspaceFinalization,
          concurrentChecks: {
            limit: 4,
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
            admittedFar.push(entry.id);
            return null;
          },
        },
        () => true,
      );

      await slowStarted.promise;
      await Promise.resolve();
      const admissionDelays = () =>
        setTimeoutSpy.mock.calls.map(([, delay]) => delay).filter((d): d is number => typeof d === "number");

      // The single shared admission timer is clamped to MAX_TIMEOUT_MS.
      expect(admissionDelays()).toContain(MAX_TIMEOUT_MS);
      const timerCallsAfterArm = setTimeoutSpy.mock.calls.length;

      // Advancing 100 ms must not trigger any timer wakes or re-arms.
      await vi.advanceTimersByTimeAsync(100);
      expect(setTimeoutSpy.mock.calls.length).toBe(timerCallsAfterArm);
      expect(admittedFar).toEqual([]);

      // Advance across the clamp boundary and verify the remaining delay is scheduled.
      const remainingDelay = totalDelayMs - MAX_TIMEOUT_MS;
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS - 100);
      expect(admittedFar).toEqual([]);
      expect(admissionDelays()).toContain(remainingDelay);

      // Advancing the remaining delay admits the far-future entry on schedule.
      await vi.advanceTimersByTimeAsync(remainingDelay);
      expect(admittedFar).toContain("far-0");

      slow.resolve(null);
      await worker.ready;
      expect(onError).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
      await coordinator.stop();
    }
  });

  it("keeps shared-key contention O(N log N) without re-parking every waiter on each completion", () => {
    const now = 10_000;
    const count = 200;
    const entries = new Map<string, Entry>();
    for (let i = 0; i < count; i++) {
      const id = `shared-${String(i).padStart(3, "0")}`;
      entries.set(id, { id, companyId: "c1", dueAt: now - count + i, keys: [`issue:${i}`, "endpoint:hot"] });
    }
    const owned = new Set<string>();
    const busyKeys = new Map<string, number>();
    let heapOps = 0;

    const index = createAdmissionIndex({
      entries,
      owned,
      busyKeys,
      keysOf: (entry) => entry.keys,
      readyAtOf: (entry) => entry.dueAt,
      onHeapOp: () => {
        heapOps += 1;
      },
    });

    const admittedOrder: string[] = [];
    while (true) {
      const first = index.next(now);
      if (first.kind !== "candidate") break;
      owned.add(first.candidate.id);
      index.reserve(first.keys);
      admittedOrder.push(first.candidate.id);

      // Simulate 3 other idle workers probing while the hot endpoint key is held.
      for (let w = 0; w < 3; w++) {
        expect(index.next(now)).toEqual({ kind: "wait", wakeAt: null });
      }

      // Complete the entry and release its keys.
      entries.delete(first.candidate.id);
      owned.delete(first.candidate.id);
      index.release(first.keys, now);
    }

    expect(admittedOrder).toHaveLength(count);
    expect(admittedOrder[0]).toBe("shared-000");
    expect(admittedOrder[count - 1]).toBe(`shared-${String(count - 1).padStart(3, "0")}`);
    // Dumping all remaining waiters back into readyHeap on every release would
    // perform ~40,000+ heap ops for 200 entries. Promoting one representative
    // per key release keeps total heap ops linear in N (~1,000).
    expect(heapOps).toBeLessThan(1500);
  });

  it("promotes a replacement waiter when a key representative is parked on a different busy key", () => {
    const now = 10_000;
    const entries = new Map<string, Entry>([
      ["e0", { id: "e0", companyId: "c1", dueAt: now - 300, keys: ["ep:1"] }],
      ["e1", { id: "e1", companyId: "c1", dueAt: now - 200, keys: ["ep:1", "k2"] }],
      ["e2", { id: "e2", companyId: "c1", dueAt: now - 100, keys: ["ep:1"] }],
    ]);
    const owned = new Set<string>();
    const busyKeys = new Map<string, number>();

    const index = createAdmissionIndex({
      entries,
      owned,
      busyKeys,
      keysOf: (entry) => entry.keys,
      readyAtOf: (entry) => entry.dueAt,
    });

    // e0 reserves ep:1; probing parks e1 and e2 on ep:1.
    const a0 = index.next(now);
    expect(a0.kind === "candidate" && a0.candidate.id).toBe("e0");
    if (a0.kind !== "candidate") return;
    owned.add(a0.candidate.id);
    index.reserve(a0.keys);
    expect(index.next(now)).toEqual({ kind: "wait", wakeAt: null });

    // Release ep:1 while k2 is free: e1 is promoted to readyHeap as ep:1's representative.
    entries.delete("e0");
    owned.delete("e0");
    index.release(a0.keys, now);

    // Before e1 runs, another worker reserves k2.
    index.reserve(["k2"]);

    // Next admission pops e1, parks e1 on k2, and immediately promotes e2 from ep:1!
    const a2 = index.next(now);
    expect(a2.kind === "candidate" && a2.candidate.id).toBe("e2");
  });

  it("preserves (dueAt, id) ordering when promoting tied future entries sharing a key", () => {
    const now = 10_000;
    const tiedDeadline = now + 5_000;
    const entries = new Map<string, Entry>([
      ["holder", { id: "holder", companyId: "c1", dueAt: now - 100, keys: ["ep:1"] }],
      ["z-entry", { id: "z-entry", companyId: "c1", dueAt: tiedDeadline, keys: ["ep:1"] }],
      ["a-entry", { id: "a-entry", companyId: "c1", dueAt: tiedDeadline, keys: ["ep:1"] }],
    ]);
    const owned = new Set<string>();
    const busyKeys = new Map<string, number>();

    const index = createAdmissionIndex({
      entries,
      owned,
      busyKeys,
      keysOf: (entry) => entry.keys,
      readyAtOf: (entry) => entry.dueAt,
    });

    // holder reserves ep:1; probing parks z-entry and a-entry in ep:1's future heap.
    const held = index.next(now);
    expect(held.kind === "candidate" && held.candidate.id).toBe("holder");
    if (held.kind !== "candidate") return;
    owned.add(held.candidate.id);
    index.reserve(held.keys);
    expect(index.next(now)).toEqual({ kind: "wait", wakeAt: null });

    // Release ep:1 before tiedDeadline; a-entry must be promoted ahead of z-entry.
    entries.delete("holder");
    owned.delete("holder");
    index.release(held.keys, now);
    expect(index.next(now)).toEqual({ kind: "wait", wakeAt: tiedDeadline });

    const first = index.next(tiedDeadline);
    expect(first.kind === "candidate" && first.candidate.id).toBe("a-entry");
    if (first.kind !== "candidate") return;
    owned.add(first.candidate.id);
    index.reserve(first.keys);
    entries.delete("a-entry");
    owned.delete("a-entry");
    index.release(first.keys, tiedDeadline);

    const second = index.next(tiedDeadline);
    expect(second.kind === "candidate" && second.candidate.id).toBe("z-entry");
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

describe("registerScopedDeadlineWork scope matching and draining", () => {
  it("avoids O(entries * scopes) matches in run() and next() when due entries fill a batch", async () => {
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const now = Date.now();
      const entries: Entry[] = [];
      for (let i = 0; i < 1000; i++) {
        entries.push({
          id: `due-${String(i).padStart(4, "0")}`,
          companyId: `c${i % 3}`,
          dueAt: now - 10_000 + i,
          keys: [],
        });
      }
      for (let i = 0; i < 1000; i++) {
        entries.push({
          id: `future-${String(i).padStart(4, "0")}`,
          companyId: `c${i % 3}`,
          dueAt: now + 60_000 + i,
          keys: [],
        });
      }

      let matchCalls = 0;
      const checked: string[] = [];
      const batchDone = deferred();
      let initialLoaded = false;

      const worker = registerScopedDeadlineWork<Entry, { scopeId: string }>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeHarnessBackupExpiration,
          batchSize: 10,
          minimumPassIntervalMs: 1000,
          decodeScope: (hint) => (hint === "*" ? undefined : { scopeId: hint }),
          matches: (entry, scope) => {
            if (!scope) return true;
            matchCalls += 1;
            return entry.id.endsWith(scope.scopeId);
          },
          load: async (scope) => {
            if (scope) return [];
            if (!initialLoaded) {
              initialLoaded = true;
              // Enqueue 50 deferred dirty scopes before the first batch finishes.
              for (let i = 0; i < 50; i++) {
                publishDatabaseWorkSettled(owner, DELIVERY_QUEUES.nativeHarnessBackupExpiration, `s${i}`);
              }
              return entries;
            }
            return [];
          },
          check: async (entry) => {
            checked.push(entry.id);
            if (checked.length === 10) batchDone.resolve();
            return null;
          },
        },
        () => true,
      );

      await batchDone.promise;
      await worker.ready;

      expect(checked).toHaveLength(10);
      expect(onError).not.toHaveBeenCalled();
      // Without lazy matching in takeCompanyWorkBatch and early cutoff in next(),
      // 2000 entries x 50 scopes would be 100,000+ matches() calls per pass.
      expect(matchCalls).toBeGreaterThan(0);
      expect(matchCalls).toBeLessThan(2_000);
    } finally {
      await coordinator.stop();
    }
  });

  it("drains up to maxScopesPerPass scopes while yielding every 25 scopes and bounding excess work", async () => {
    const owner = createTestOwner();
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, onError });
    try {
      const loadedScopes: string[] = [];
      let yieldedDuringPass = false;
      let passCount = 0;
      const firstPassDone = deferred();

      const worker = registerScopedDeadlineWork<Entry, { scopeId: string }>(
        coordinator,
        {
          queue: DELIVERY_QUEUES.nativeHarnessBackupExpiration,
          batchSize: 5,
          minimumPassIntervalMs: 50,
          maxScopesPerPass: 60,
          beforePass: async () => {
            passCount += 1;
          },
          decodeScope: (hint) => (hint === "*" ? undefined : { scopeId: hint }),
          matches: () => true,
          load: async (scope) => {
            if (!scope) {
              for (let i = 0; i < 80; i++) {
                publishDatabaseWorkSettled(owner, DELIVERY_QUEUES.nativeHarnessBackupExpiration, `scope-${i}`);
              }
              return [];
            }
            if (loadedScopes.length === 0) {
              setImmediate(() => {
                yieldedDuringPass = true;
              });
            }
            loadedScopes.push(scope.scopeId);
            if (loadedScopes.length === 60) firstPassDone.resolve();
            return [];
          },
          check: async () => null,
        },
        () => true,
      );

      await firstPassDone.promise;
      await worker.ready;

      expect(passCount).toBe(2);
      expect(loadedScopes).toHaveLength(60);
      expect(yieldedDuringPass).toBe(true);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });
});
