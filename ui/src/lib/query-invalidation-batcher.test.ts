import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver, type InvalidateQueryFilters } from "@tanstack/react-query";
import {
  AMBIENT_INVALIDATION_SPACING_MS,
  CALM_INBOX_MINE_SPACING_MS,
  OFF_SURFACE_ATTENTION_SPACING_MS,
  createCoalescingQueryClient,
  createInvalidationBatcher,
  createMultiLaneBatcher,
  excludingQueryKeys,
} from "./query-invalidation-batcher";

function fakeClient() {
  const calls: unknown[] = [];
  const client = {
    invalidateQueries: vi.fn((filters?: unknown) => {
      calls.push(filters);
      return Promise.resolve();
    }),
  };
  return { client, calls };
}

describe("createInvalidationBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("marks queries stale without refetching when the tab hides before flush", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client);
    const pending = batcher.schedule({ queryKey: ["dashboard", "c1"] });
    vi.stubGlobal("document", { visibilityState: "hidden" });
    await batcher.flush();
    await pending;
    expect(client.invalidateQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: ["dashboard", "c1"], refetchType: "none" });
  });

  it("coalesces repeated invalidations of the same key into one call per window", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    for (let i = 0; i < 20; i++) batcher.schedule({ queryKey: ["dashboard", "c1"] });
    expect(client.invalidateQueries).not.toHaveBeenCalled(); // nothing until flush

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["dashboard", "c1"] });
  });

  it("keeps distinct keys and distinct refetchType variants separate", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    batcher.schedule({ queryKey: ["b"] });
    batcher.schedule({ queryKey: ["a"] }); // dup of first
    batcher.schedule({ queryKey: ["a"], refetchType: "inactive" }); // distinct variant

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(3);
  });

  it("never coalesces predicate-based invalidations", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    // Two distinct predicate filters must both run — they can't be proven equal.
    batcher.schedule({ predicate: () => true });
    batcher.schedule({ predicate: () => false });

    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("schedule() resolves only after the flush has invalidated", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    let resolved = false;
    const p = batcher.schedule({ queryKey: ["a"] }).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false); // not yet — window still open
    expect(client.invalidateQueries).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    await p;
    expect(resolved).toBe(true);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh window after flushing", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);

    batcher.schedule({ queryKey: ["a"] });
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("dispose cancels a pending flush and keeps the batcher reusable after tab return", async () => {
    let resolveSlow!: () => void;
    const invalidateQueries = vi.fn(() => {
      if (invalidateQueries.mock.calls.length === 1) {
        return new Promise<void>((resolve) => { resolveSlow = resolve; });
      }
      return Promise.resolve();
    });
    const batcher = createInvalidationBatcher({ invalidateQueries }, 300, { minSpacingMs: 5_000 });

    // Cancel before flush fires.
    batcher.schedule({ queryKey: ["dropped"] });
    batcher.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(invalidateQueries).not.toHaveBeenCalled();

    // Start a slow flush, hide the tab mid-flush (dispose), then return and schedule again.
    void batcher.schedule({ queryKey: ["in-flight"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    batcher.dispose();
    // Old slow flush settles after dispose; must not corrupt inFlightFlushes or arm stale timers.
    resolveSlow();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    // Subsequent live events on the resumed tab flush normally.
    const resumed = batcher.schedule({ queryKey: ["resumed"] });
    await vi.advanceTimersByTimeAsync(300);
    await resumed;
    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenLastCalledWith({ queryKey: ["resumed"] });
  });

  it("flush() invalidates immediately", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);

    batcher.schedule({ queryKey: ["a"] });
    batcher.flush();
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
  });
});

describe("createInvalidationBatcher with minimum spacing", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("flushes a quiet lane after the batch interval and spaces a busy lane", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, { minSpacingMs: 5000 });
    batcher.schedule({ queryKey: ["issues", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
    // A continuous stream after that flush waits for the spacing window.
    for (let elapsed = 0; elapsed < 4500; elapsed += 500) {
      batcher.schedule({ queryKey: ["issues", "c1"] });
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("returns to the batch interval once the spacing window has passed", async () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, { minSpacingMs: 5000 });
    batcher.schedule({ queryKey: ["a"] });
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(10_000);
    batcher.schedule({ queryKey: ["a"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("never drops an invalidation scheduled during the spacing window", async () => {
    const { client, calls } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300, { minSpacingMs: 5000 });
    batcher.schedule({ queryKey: ["a"] });
    vi.advanceTimersByTime(300);
    const pending = batcher.schedule({ queryKey: ["b"] });
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(calls).toEqual([{ queryKey: ["a"] }, { queryKey: ["b"] }]);
  });

  it("holds subsequent flushes until a full spacing window after a slow in-flight flush completes", async () => {
    let resolveFirst!: () => void;
    let inFlight = 0;
    let maxInFlight = 0;
    const invalidateQueries = vi.fn(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (invalidateQueries.mock.calls.length === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = () => {
            inFlight -= 1;
            resolve();
          };
        });
      }
      inFlight -= 1;
      return Promise.resolve();
    });
    const batcher = createInvalidationBatcher({ invalidateQueries }, 300, { minSpacingMs: 10_000 });

    // First flush starts at t=300ms and runs for 12s (longer than minSpacingMs=10s).
    const first = batcher.schedule({ queryKey: ["issues", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    // Events arrive at t=1.3s and t=11.3s while the first flush is still in flight.
    await vi.advanceTimersByTimeAsync(1_000);
    const second = batcher.schedule({ queryKey: ["issues", "c1"] });
    await vi.advanceTimersByTimeAsync(10_000);
    // Must not overlap or cancel the still-running flush even past 10s from start.
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBe(1);

    // First flush finishes at t=12.3s; second flush waits a full 10s after completion.
    await vi.advanceTimersByTimeAsync(1_000);
    resolveFirst();
    await first;
    await vi.advanceTimersByTimeAsync(9_900);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);
    batcher.dispose();
  });
});

describe("createMultiLaneBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("routes ambient keys to the spaced lane and every other filter to the fast lane", async () => {
    const { client, calls } = fakeClient();
    const batcher = createMultiLaneBatcher(
      {
        fast: createInvalidationBatcher(client, 300),
        ambient: createInvalidationBatcher(client, 300, { minSpacingMs: 5000 }),
      },
      (filters) => (filters.queryKey?.[0] === "issues" && filters.queryKey?.[1] === "c1" ? "ambient" : "fast"),
    );
    batcher.schedule({ queryKey: ["issues", "c1"] });
    await vi.advanceTimersByTimeAsync(300);
    batcher.schedule({ queryKey: ["issues", "c1", "summaries"] });
    batcher.schedule({ queryKey: ["issues", "detail", "t1"] });
    batcher.schedule({});
    await vi.advanceTimersByTimeAsync(300);
    // The detail and key-less filters do not wait behind the ambient spacing.
    expect(calls).toEqual([{ queryKey: ["issues", "c1"] }, { queryKey: ["issues", "detail", "t1"] }, {}]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.at(-1)).toEqual({ queryKey: ["issues", "c1", "summaries"] });
    batcher.schedule({ queryKey: ["issues", "c1"] });
    batcher.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(4);
  });

  it("defers the first spaced-lane flush after markBaseline while keeping the fast lane responsive", async () => {
    const calls: InvalidateQueryFilters[] = [];
    const invalidateQueries = vi.fn((filters: InvalidateQueryFilters) => {
      calls.push(filters);
      return Promise.resolve();
    });
    const client = { invalidateQueries } as unknown as QueryClient;
    const fast = createInvalidationBatcher(client, 300);
    const ambient = createInvalidationBatcher(client, 300, { minSpacingMs: 10_000 });
    const calmAttention = createInvalidationBatcher(client, 300, { minSpacingMs: OFF_SURFACE_ATTENTION_SPACING_MS });
    const batcher = createMultiLaneBatcher(
      { fast, ambient, calmAttention },
      (filters) => {
        const root = filters.queryKey?.[0];
        if (root === "attention") return "calmAttention";
        if (root === "issues") return "ambient";
        return "fast";
      },
    );

    // Seed baseline at boot / initial healthy socket open.
    batcher.markBaseline(Date.now());
    void batcher.schedule({ queryKey: ["issues", "c1"] });
    void batcher.schedule({ queryKey: ["attention", "c1"] });
    void batcher.schedule({ queryKey: ["issue", "t-1"] });

    // 1 second later: only the fast lane flushed; ambient & calmAttention wait for their spacing.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual([{ queryKey: ["issue", "t-1"] }]);

    // At 10s: ambient flushes, calmAttention still waits for 45s.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(calls).toEqual([{ queryKey: ["issue", "t-1"] }, { queryKey: ["issues", "c1"] }]);

    // Navigating onto /decisions flushes the calmAttention lane immediately.
    await batcher.flushLane("calmAttention");
    expect(calls).toEqual([
      { queryKey: ["issue", "t-1"] },
      { queryKey: ["issues", "c1"] },
      { queryKey: ["attention", "c1"] },
    ]);

    // clearPending cancels queued entries and resolves awaiters cleanly.
    const pendingPromise = calmAttention.schedule({ queryKey: ["attention", "c1"] });
    calmAttention.clearPending?.();
    await pendingPromise;
    await vi.advanceTimersByTimeAsync(OFF_SURFACE_ATTENTION_SPACING_MS);
    expect(calls).toHaveLength(3);
    expect(OFF_SURFACE_ATTENTION_SPACING_MS).toBe(45_000);
    expect(CALM_INBOX_MINE_SPACING_MS).toBe(60_000);
    batcher.dispose();
  });
});

describe("createCoalescingQueryClient", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("batches invalidateQueries but passes other methods straight through", () => {
    const setQueryData = vi.fn();
    const getQueryData = vi.fn(() => ({ some: "data" }));
    const realInvalidate = vi.fn(() => Promise.resolve());
    const real = { invalidateQueries: realInvalidate, setQueryData, getQueryData } as unknown as QueryClient;

    const batcher = createInvalidationBatcher(
      { invalidateQueries: realInvalidate } as unknown as QueryClient,
      300,
    );
    const proxied = createCoalescingQueryClient(real, batcher);

    // setQueryData / getQueryData pass through immediately.
    proxied.setQueryData(["k"], 1);
    expect(setQueryData).toHaveBeenCalledWith(["k"], 1);
    expect(proxied.getQueryData(["k"])).toEqual({ some: "data" });

    // invalidateQueries is deferred through the batcher.
    void proxied.invalidateQueries({ queryKey: ["k"] });
    void proxied.invalidateQueries({ queryKey: ["k"] });
    expect(realInvalidate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(realInvalidate).toHaveBeenCalledTimes(1);
  });

  it("forwards cancelRefetch: false through coalescing and multi-lane batchers without aborting in-flight reads", () => {
    const realInvalidate = vi.fn(() => Promise.resolve());
    const real = { invalidateQueries: realInvalidate } as unknown as QueryClient;
    const batcher = createMultiLaneBatcher(
      {
        fast: createInvalidationBatcher(real, 300),
        ambient: createInvalidationBatcher(real, 300, { minSpacingMs: AMBIENT_INVALIDATION_SPACING_MS }),
      },
      (filters) => (filters.queryKey?.[0] === "issues" ? "ambient" : "fast"),
    );
    const proxied = createCoalescingQueryClient(real, batcher);

    void proxied.invalidateQueries({ queryKey: ["attention", "c1"] }, { cancelRefetch: false });
    void proxied.invalidateQueries({ queryKey: ["attention", "c1"] }, { cancelRefetch: false });
    vi.advanceTimersByTime(300);
    expect(realInvalidate).toHaveBeenCalledTimes(1);
    expect(realInvalidate).toHaveBeenCalledWith({ queryKey: ["attention", "c1"] }, { cancelRefetch: false });

    // If a stricter (default cancelRefetch: true) caller joins the same batch, cancellation is preserved.
    realInvalidate.mockClear();
    void proxied.invalidateQueries({ queryKey: ["attention", "c1"] }, { cancelRefetch: false });
    void proxied.invalidateQueries({ queryKey: ["attention", "c1"] });
    vi.advanceTimersByTime(300);
    expect(realInvalidate).toHaveBeenCalledTimes(1);
    expect(realInvalidate).toHaveBeenCalledWith({ queryKey: ["attention", "c1"] });
    expect(AMBIENT_INVALIDATION_SPACING_MS).toBe(10_000);
    batcher.dispose();
  });
});

describe("overlapping live invalidations", () => {
  it.each([false, true])("does not restart a request already covered by its collection invalidation (child first=%s)", async childFirst => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["issues", "company-1", "mine-by-me", "index"];
    client.setQueryData(key, "cached");
    const completions: Array<() => void> = [];
    const aborted = vi.fn();
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<string>((resolve, reject) => {
      completions.push(() => resolve("fresh"));
      signal.addEventListener("abort", () => { aborted(); reject(signal.reason); }, { once: true });
    }));
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
    const unsubscribe = observer.subscribe(() => undefined);
    const batcher = createInvalidationBatcher(client);
    try {
      const filters = [{ queryKey: ["issues", "company-1"] }, { queryKey: ["issues", "company-1", "mine-by-me"] }];
      for (const filter of childFirst ? filters.reverse() : filters) void batcher.schedule(filter);
      const flushed = batcher.flush();
      completions.forEach(complete => complete());
      await flushed;
      expect(client.getQueryData(key)).toBe("fresh");
      expect(read).toHaveBeenCalledOnce();
      expect(aborted).not.toHaveBeenCalled();
    } finally {
      batcher.dispose();
      unsubscribe();
      client.clear();
    }
  });

  it.each(["exact", "type", "stale", "refetch", "predicate"])("preserves a child refresh when the parent has a different %s constraint", async constraint => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["issues", "company-1", "mine-by-me"];
    client.setQueryData(key, "cached");
    const read = vi.fn(async () => "fresh");
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
    const unsubscribe = observer.subscribe(() => undefined);
    const batcher = createInvalidationBatcher(client);
    try {
      const parent = {
        queryKey: ["issues", "company-1"],
        ...(constraint === "exact" ? { exact: true } : {}),
        ...(constraint === "type" ? { type: "inactive" as const } : {}),
        ...(constraint === "stale" ? { stale: true } : {}),
        ...(constraint === "refetch" ? { refetchType: "none" as const } : {}),
        ...(constraint === "predicate" ? { predicate: () => false } : {}),
      };
      void batcher.schedule(parent);
      void batcher.schedule({ queryKey: key });
      await batcher.flush();
      expect(client.getQueryData(key)).toBe("fresh");
      expect(read).toHaveBeenCalledOnce();
    } finally {
      batcher.dispose();
      unsubscribe();
      client.clear();
    }
  });

  it.each(["stale", "fetchStatus"])("retains distinct %s filters on the same key", async constraint => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["issues", "company-1"];
    client.setQueryData(key, "cached");
    const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => "fresh" });
    const unsubscribe = observer.subscribe(() => undefined);
    const batcher = createInvalidationBatcher(client);
    try {
      if (constraint === "stale") {
        void batcher.schedule({ queryKey: key, stale: false });
        void batcher.schedule({ queryKey: key, stale: true });
      } else {
        void batcher.schedule({ queryKey: key, fetchStatus: "idle" });
        void batcher.schedule({ queryKey: key, fetchStatus: "paused" });
      }
      await batcher.flush();
      expect(client.getQueryData(key)).toBe("fresh");
    } finally {
      batcher.dispose();
      unsubscribe();
      client.clear();
    }
  });

  it("starts a newer read when another event arrives in a later batch", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["issues", "company-1", "mine-by-me"];
    client.setQueryData(key, 0);
    let serverValue = 1;
    const completions: Array<() => void> = [];
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<number>((resolve, reject) => {
      const snapshot = serverValue;
      completions.push(() => resolve(snapshot));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read });
    const unsubscribe = observer.subscribe(() => undefined);
    const batcher = createInvalidationBatcher(client);
    try {
      void batcher.schedule({ queryKey: ["issues", "company-1"] });
      const first = batcher.flush();
      serverValue = 2;
      void batcher.schedule({ queryKey: key });
      const second = batcher.flush();
      completions.forEach(complete => complete());
      await Promise.all([first, second]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(key)).toBe(2);
    } finally {
      batcher.dispose();
      unsubscribe();
      client.clear();
    }
  });
});

describe("excludingQueryKeys", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces a burst of keyed exclusions into one invalidation per window", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);
    for (let i = 0; i < 25; i += 1) {
      batcher.schedule({ queryKey: ["issues", "c1"], predicate: excludingQueryKeys(["issues", "c1", "mention-pool"]) });
    }
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it("keeps different exclusions separate", () => {
    const { client } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);
    batcher.schedule({ queryKey: ["issues", "c1"], predicate: excludingQueryKeys(["issues", "c1", "a"]) });
    batcher.schedule({ queryKey: ["issues", "c1"], predicate: excludingQueryKeys(["issues", "c1", "b"]) });
    vi.advanceTimersByTime(300);
    expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it("covers non-excluded children but never the excluded subtree", () => {
    const { client, calls } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);
    const broad = { queryKey: ["issues", "c1"], predicate: excludingQueryKeys(["issues", "c1", "mention-pool"]) };
    batcher.schedule(broad);
    batcher.schedule({ queryKey: ["issues", "c1", "search", "q"] });
    batcher.schedule({ queryKey: ["issues", "c1", "mention-pool"] });
    batcher.schedule({ queryKey: ["issues", "c1"] });
    vi.advanceTimersByTime(300);
    // The plain prefix is not covered by the exclusion filter: it also reaches the pool.
    expect(calls).toEqual([{ queryKey: ["issues", "c1"] }]);
  });

  it("is covered by a plain shorter prefix and covers a sibling child", () => {
    const { client, calls } = fakeClient();
    const batcher = createInvalidationBatcher(client, 300);
    const broad = { queryKey: ["issues", "c1"], predicate: excludingQueryKeys(["issues", "c1", "mention-pool"]) };
    batcher.schedule(broad);
    batcher.schedule({ queryKey: ["issues", "c1", "search", "q"] });
    batcher.schedule({ queryKey: ["issues", "c1", "mention-pool"] });
    vi.advanceTimersByTime(300);
    expect(calls).toEqual([broad, { queryKey: ["issues", "c1", "mention-pool"] }]);
  });

  it("skips excluded queries when matching", () => {
    const predicate = excludingQueryKeys(["issues", "c1", "mention-pool"]);
    expect(predicate({ queryKey: ["issues", "c1", "mention-pool"] })).toBe(false);
    expect(predicate({ queryKey: ["issues", "c1", "search"] })).toBe(true);
  });
});
