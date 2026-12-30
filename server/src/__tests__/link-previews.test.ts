import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkPreviewService, type LinkPreviewProvider } from "../services/link-previews.js";
import { createLinkPreviewStore, type StoredLinkPreview } from "../services/link-preview-store.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";
import { recognizeLinkPreview } from "@paperclipai/shared";

const scope = { companyId: "company-a", userId: "alice" };
const url = "https://github.com/acme/web/pull/42";
const unavailable = { preview: null, maxAgeMs: 60_000 };
const provider = (resolve = vi.fn(async () => unavailable)): LinkPreviewProvider => ({ key: "github", resolve });
afterEach(() => {
  stopTaskDrain();
  vi.useRealTimers();
});

describe("demand-driven link preview cache", () => {
  it.each(["failure", "success", "timeout", "write"])("keeps concurrent hydration newer than a pending provider %s", async (settlement) => {
    vi.useFakeTimers();
    let now = 1_000;
    const target = recognizeLinkPreview(url)!;
    const oldPreview = { target, title: "Old status", state: "open" as const, author: null, updatedAt: null };
    const newPreview = { ...oldPreview, title: "New status", state: "merged" as const };
    let stored: StoredLinkPreview = { result: { preview: oldPreview, maxAgeMs: 1_000 }, expiresAt: 2_000, checkedAt: now };
    let finish!: (value: typeof unavailable | { preview: typeof oldPreview; maxAgeMs: number }) => void;
    let finishWrite!: () => void;
    const write = vi.fn(async () => {
      if (settlement === "write") await new Promise<void>(done => { finishWrite = done; });
    });
    const resolve = vi.fn(() => new Promise<typeof unavailable | { preview: typeof oldPreview; maxAgeMs: number }>(done => { finish = done; }));
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now, timeoutMs: 20, staleWhileRevalidateMs: 0,
      store: { read: async () => new Map([[url, stored]]), write },
    });
    await service.cached(scope, [url]);
    now = 3_000;
    const pending = service.get(scope, url);
    await vi.advanceTimersByTimeAsync(0);
    if (settlement === "write") {
      finish({ preview: oldPreview, maxAgeMs: 60_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(1);
    }
    now = 4_000;
    stored = { result: { preview: newPreview, maxAgeMs: 30_000 }, expiresAt: 34_000, checkedAt: now };
    expect((await service.cached(scope, [url])).results[url].preview).toEqual(newPreview);
    if (settlement === "write") finishWrite();
    else if (settlement === "timeout") await vi.advanceTimersByTimeAsync(21);
    else finish(settlement === "failure" ? unavailable : { preview: oldPreview, maxAgeMs: 60_000 });
    expect(await pending).toEqual({ preview: newPreview, maxAgeMs: 30_000 });
    expect(await service.get(scope, url)).toEqual({ preview: newPreview, maxAgeMs: 30_000 });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(settlement === "write" ? 1 : 0);
    if (settlement === "timeout") { finish(unavailable); await vi.advanceTimersByTimeAsync(0); }
  });
  it("omits absent records on repeated batch reads", async () => {
    const service = createLinkPreviewService([provider()], {
      store: { read: async () => new Map(), write: async () => {} },
    });
    expect(await service.cached(scope, [url])).toEqual({ results: {} });
    expect(await service.cached(scope, [url])).toEqual({ results: {} });
  });
  it("does no work until requested and coalesces equivalent URLs", async () => {
    const resolve = vi.fn(async () => unavailable);
    const service = createLinkPreviewService([provider(resolve)]);
    expect(resolve).not.toHaveBeenCalled();
    await Promise.all([
      service.get(scope, url), service.get(scope, "https://www.github.com/ACME/Web/pull/42/files?x=1#review"),
      service.get(scope, url),
    ]);
    expect(resolve).toHaveBeenCalledTimes(1);
    await service.get(scope, url);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
  it("separates viewers, companies, and resources", async () => {
    const resolve = vi.fn(async () => unavailable);
    const service = createLinkPreviewService([provider(resolve)]);
    await service.get(scope, url);
    await service.get({ ...scope, userId: "bob" }, url);
    await service.get({ ...scope, companyId: "company-b" }, url);
    await service.get(scope, `${url}1`);
    expect(resolve).toHaveBeenCalledTimes(4);
  });
  it("caches failures, then refreshes only on a new request after expiry", async () => {
    let now = 0;
    const resolve = vi.fn(async () => { throw new Error("no access"); });
    const service = createLinkPreviewService([provider(resolve)], { now: () => now });
    expect(await service.get(scope, url)).toEqual(unavailable);
    now = 30_000;
    expect((await service.get(scope, url)).maxAgeMs).toBe(30_000);
    now = 61_000;
    expect(resolve).toHaveBeenCalledTimes(1);
    await service.get(scope, url);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it("bounds cached resources and does not resolve unsupported hosts", async () => {
    const resolve = vi.fn(async () => unavailable);
    const service = createLinkPreviewService([provider(resolve)], { maxEntries: 2 });
    await service.get(scope, "https://localhost/private");
    expect(resolve).not.toHaveBeenCalled();
    for (const suffix of ["", "1", "2", ""]) await service.get(scope, url + suffix);
    expect(resolve).toHaveBeenCalledTimes(4);
  });
  it("holds timed-out underlying work inside the concurrency limit", async () => {
    vi.useFakeTimers();
    let finish!: (value: typeof unavailable) => void;
    const resolve = vi.fn(() => new Promise<typeof unavailable>(done => { finish = done; }));
    const service = createLinkPreviewService([provider(resolve)], { timeoutMs: 20, maxConcurrent: 1 });
    const first = service.get(scope, url);
    await vi.advanceTimersByTimeAsync(21);
    expect(await first).toEqual(unavailable);
    await service.get(scope, url + "1");
    expect(resolve).toHaveBeenCalledTimes(1);
    finish(unavailable);
    await vi.advanceTimersByTimeAsync(1);
    const next = service.get(scope, url + "1");
    await vi.advanceTimersByTimeAsync(21);
    await next;
    expect(resolve).toHaveBeenCalledTimes(2);
    finish(unavailable);
  });
  it("refreshes an expired timeout while the earlier operation ignores cancellation", async () => {
    vi.useFakeTimers();
    let finish!: (value: typeof unavailable) => void;
    const resolve = vi.fn(async () => unavailable).mockImplementationOnce(
      () => new Promise<typeof unavailable>(done => { finish = done; }),
    );
    const service = createLinkPreviewService([provider(resolve)], { timeoutMs: 20, maxConcurrent: 2 });
    const first = service.get(scope, url);
    await vi.advanceTimersByTimeAsync(21);
    expect(await first).toEqual(unavailable);
    await service.get(scope, url);
    expect(resolve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_001);
    await service.get(scope, url);
    expect(resolve).toHaveBeenCalledTimes(2);
    finish(unavailable);
  });
  it("bounds a stalled database write and holds its concurrency slot until settlement", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const write = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
    const resolve = vi.fn(async (target: import("@paperclipai/shared").LinkPreviewTarget) => ({ preview: { target, title: "Known", state: "open" as const, author: null, updatedAt: null }, maxAgeMs: 60_000 }));
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      store: { read: async () => new Map(), write }, timeoutMs: 20, maxConcurrent: 1,
    });
    const first = service.get(scope, url);
    await vi.advanceTimersByTimeAsync(21);
    expect((await first).preview?.state).toBe("open");
    expect(await service.get(scope, url + "1")).toEqual(unavailable);
    expect(resolve).toHaveBeenCalledTimes(1);
    finish(); await vi.advanceTimersByTimeAsync(1);
    await service.get(scope, url + "1");
    expect(resolve).toHaveBeenCalledTimes(2);
  });
  it("keeps timeout persistence inside the concurrency budget after the provider aborts", async () => {
    vi.useFakeTimers();
    let finishWrite!: () => void;
    const write = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(done => { finishWrite = done; }));
    const resolve = vi.fn(async (_target: import("@paperclipai/shared").LinkPreviewTarget, _scope: import("../services/link-previews.js").LinkPreviewScope, signal: AbortSignal) => unavailable)
      .mockImplementationOnce((_target, _scope, signal) => new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")))));
    const service = createLinkPreviewService([{ key: "github", resolve }], { store: { read: async () => new Map(), write }, timeoutMs: 20, maxConcurrent: 1 });
    const first = service.get(scope, url);
    await vi.advanceTimersByTimeAsync(21); expect(await first).toEqual(unavailable);
    await service.get(scope, url + "1"); expect(resolve).toHaveBeenCalledTimes(1);
    finishWrite(); await vi.advanceTimersByTimeAsync(1);
    await service.get(scope, url + "1"); expect(resolve).toHaveBeenCalledTimes(2);
  });
  it("aborts a real stalled HTTP read while an unrelated lookup remains responsive", async () => {
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    let aborted = false;
    const service = createLinkPreviewService([{ key: "github", resolve: async (target, _scope, signal) => {
      if (target.canonicalUrl.endsWith("/421")) return unavailable;
      try {
        const response = await fetch(`http://127.0.0.1:${address.port}`, { signal });
        await response.json();
      } catch { aborted = signal.aborted; }
      return unavailable;
    } }], { timeoutMs: 100 });
    try {
      const slow = service.get(scope, url);
      expect(await service.get(scope, url + "1")).toEqual(unavailable);
      await slow;
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });
  it("performs lock-free single-statement upserts and throttles advisory-locked retention pruning", async () => {
    const insertCalls: unknown[] = [];
    const txExecuteCalls: unknown[] = [];
    const txDeleteCalls: unknown[] = [];
    let tryLockAcquired = true;

    const mockInsertChain = {
      values: (val: unknown) => {
        insertCalls.push(val);
        return { onConflictDoUpdate: vi.fn(async () => {}) };
      },
    };
    const mockTx = {
      execute: vi.fn(async (query: unknown) => {
        txExecuteCalls.push(query);
        return [{ acquired: tryLockAcquired }];
      }),
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ offset: () => ({}) }),
          }),
        }),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(async (cond: unknown) => {
          txDeleteCalls.push(cond);
        }),
      })),
    };
    const mockDb = {
      insert: vi.fn(() => mockInsertChain),
      transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<void>) => fn(mockTx)),
    };

    const store = createLinkPreviewStore(mockDb as unknown as import("@paperclipai/db").Db);
    const target = recognizeLinkPreview(url)!;
    const entry = {
      result: {
        preview: { target, title: "Merged PR", state: "merged" as const, author: "alice", updatedAt: null },
        maxAgeMs: 30 * 60_000,
      },
      expiresAt: 1_800_000,
    };

    for (let i = 0; i < 49; i++) {
      await store.write(scope, target, entry, 1_000 + i);
    }
    expect(insertCalls).toHaveLength(49);
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(txDeleteCalls).toHaveLength(0);

    // 50th write triggers non-blocking periodic prune.
    await store.write(scope, target, entry, 2_000);
    expect(insertCalls).toHaveLength(50);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(txDeleteCalls).toHaveLength(1);

    // If another concurrent writer holds the scope prune lock (or returns an unrecognized result shape),
    // skip deleting without resetting the counter so the very next write retries pruning.
    let lockResultShape: unknown = [{ acquired: false }];
    mockTx.execute.mockImplementation(async (query: unknown) => {
      txExecuteCalls.push(query);
      return lockResultShape as Array<{ acquired: boolean }>;
    });
    for (let i = 0; i < 50; i++) {
      await store.write(scope, target, entry, 3_000 + i);
    }
    expect(mockDb.transaction).toHaveBeenCalledTimes(2);
    expect(txDeleteCalls).toHaveLength(1);

    // Unrecognized driver result shapes also fail closed without pruning or resetting the counter.
    lockResultShape = {};
    await store.write(scope, target, entry, 4_000);
    expect(mockDb.transaction).toHaveBeenCalledTimes(3);
    expect(txDeleteCalls).toHaveLength(1);

    // Once the lock becomes available, the next write completes the deferred prune and resets the 50-write counter.
    lockResultShape = [{ acquired: true }];
    await store.write(scope, target, entry, 4_001);
    expect(mockDb.transaction).toHaveBeenCalledTimes(4);
    expect(txDeleteCalls).toHaveLength(2);

    await store.write(scope, target, entry, 4_002);
    expect(mockDb.transaction).toHaveBeenCalledTimes(4);
  });

  it("serves expired durable previews via SWR immediately and refreshes in the background without duplicating calls", async () => {
    let now = 10_000;
    const target = recognizeLinkPreview(url)!;
    const stalePreview = { target, title: "Old PR title", state: "open" as const, author: "alice", updatedAt: null };
    const freshPreview = { target, title: "Merged PR title", state: "merged" as const, author: "alice", updatedAt: "2026-01-01T00:00:00Z" };
    let stored: StoredLinkPreview = {
      result: { preview: stalePreview, maxAgeMs: 60_000 },
      expiresAt: 5_000,
      checkedAt: 1_000,
    };
    let finishProvider!: (value: { preview: typeof freshPreview; maxAgeMs: number }) => void;
    const resolve = vi.fn(
      () => new Promise<{ preview: typeof freshPreview; maxAgeMs: number }>(done => { finishProvider = done; }),
    );
    const write = vi.fn(async (_s, _t, entry, checkedAt) => {
      stored = { ...entry, checkedAt };
    });
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: { read: async () => new Map([[url, stored]]), write },
    });

    // Cold memory, expired durable row -> returns stale preview immediately without blocking on provider.resolve
    const first = await service.get(scope, url);
    expect(first).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    expect(resolve).toHaveBeenCalledTimes(1);

    // Concurrent/subsequent callers while background refresh is in flight also get stale preview and do not duplicate provider calls
    const second = await service.get(scope, url);
    expect(second).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    expect(resolve).toHaveBeenCalledTimes(1);

    // Background refresh completes and persists fresh preview
    finishProvider({ preview: freshPreview, maxAgeMs: 120_000 });
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));

    const third = await service.get(scope, url);
    expect(third).toEqual({ preview: freshPreview, maxAgeMs: 120_000 });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("keeps cold first-time misses and previews past the stale window synchronous", async () => {
    const eightDaysMs = 8 * 24 * 60 * 60_000;
    let now = eightDaysMs + 10_000;
    const target = recognizeLinkPreview(url)!;
    const veryOldPreview = { target, title: "Ancient", state: "open" as const, author: null, updatedAt: null };
    const freshPreview = { target, title: "Fresh", state: "merged" as const, author: null, updatedAt: null };
    const stored: StoredLinkPreview = {
      result: { preview: veryOldPreview, maxAgeMs: 60_000 },
      expiresAt: 1_000,
      checkedAt: 500,
    };
    const resolve = vi.fn(async () => ({ preview: freshPreview, maxAgeMs: 60_000 }));
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: { read: async () => new Map([[url, stored]]), write: async () => {} },
    });

    // Expired more than 7 days ago -> refreshes synchronously
    expect(await service.get(scope, url)).toEqual({ preview: freshPreview, maxAgeMs: 60_000 });
    expect(resolve).toHaveBeenCalledTimes(1);

    // Cold miss for another URL -> refreshes synchronously
    expect(await service.get(scope, `${url}9`)).toEqual({ preview: freshPreview, maxAgeMs: 60_000 });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("swallows background SWR refresh and write errors cleanly while preserving the stale preview", async () => {
    let now = 10_000;
    const target = recognizeLinkPreview(url)!;
    const stalePreview = { target, title: "Saved PR", state: "open" as const, author: null, updatedAt: null };
    const stored: StoredLinkPreview = {
      result: { preview: stalePreview, maxAgeMs: 60_000 },
      expiresAt: 5_000,
      checkedAt: 1_000,
    };
    const resolve = vi.fn(async () => { throw new Error("github 503"); });
    const write = vi.fn(async () => { throw new Error("db write failed"); });
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: { read: async () => new Map([[url, stored]]), write },
    });

    expect(await service.get(scope, url)).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));

    // Failure backoff preserves the last known preview for 60s without hammering the provider
    const afterFailure = await service.get(scope, url);
    expect(afterFailure).toEqual({ preview: stalePreview, maxAgeMs: 60_000 });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("keeps concurrent hydration newer than a pending background SWR refresh", async () => {
    let now = 1_000;
    const target = recognizeLinkPreview(url)!;
    const oldPreview = { target, title: "Old", state: "open" as const, author: null, updatedAt: null };
    const newPreview = { target, title: "New", state: "merged" as const, author: null, updatedAt: null };
    let stored: StoredLinkPreview = { result: { preview: oldPreview, maxAgeMs: 1_000 }, expiresAt: 2_000, checkedAt: 1_000 };
    let finishProvider!: (value: { preview: typeof oldPreview; maxAgeMs: number }) => void;
    const resolve = vi.fn(() => new Promise<{ preview: typeof oldPreview; maxAgeMs: number }>(done => { finishProvider = done; }));
    const write = vi.fn(async () => {});
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: { read: async () => new Map([[url, stored]]), write },
    });

    await service.cached(scope, [url]);
    now = 3_000;
    // Returns stale immediately via SWR and starts background refresh
    expect(await service.get(scope, url)).toEqual({ preview: oldPreview, maxAgeMs: 0 });
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));

    // Newer hydration arrives before background refresh settles
    now = 4_000;
    stored = { result: { preview: newPreview, maxAgeMs: 30_000 }, expiresAt: 34_000, checkedAt: 4_000 };
    expect((await service.cached(scope, [url])).results[url].preview).toEqual(newPreview);

    finishProvider({ preview: oldPreview, maxAgeMs: 60_000 });
    await new Promise(resolveTick => setTimeout(resolveTick, 10));

    expect(await service.get(scope, url)).toEqual({ preview: newPreview, maxAgeMs: 30_000 });
    expect(write).not.toHaveBeenCalled();
  });

  it("tracks background SWR refreshes with trackIdleWork and skips them during idle drain", async () => {
    let now = 10_000;
    const target = recognizeLinkPreview(url)!;
    const stalePreview = { target, title: "Stale PR", state: "open" as const, author: "alice", updatedAt: null };
    const freshPreview = { target, title: "Fresh PR", state: "merged" as const, author: "alice", updatedAt: null };
    const stored: StoredLinkPreview = {
      result: { preview: stalePreview, maxAgeMs: 60_000 },
      expiresAt: 5_000,
      checkedAt: 1_000,
    };
    let finishProvider!: (value: { preview: typeof freshPreview; maxAgeMs: number }) => void;
    const resolve = vi.fn(
      () => new Promise<{ preview: typeof freshPreview; maxAgeMs: number }>(done => { finishProvider = done; }),
    );
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: { read: async () => new Map([[url, stored]]), write: async () => {} },
    });

    startTaskDrain({ purpose: "idle" });
    expect(await service.get(scope, url)).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    expect(resolve).not.toHaveBeenCalled();

    expect(await service.get(scope, url)).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    expect(resolve).not.toHaveBeenCalled();

    stopTaskDrain();
    const beforeIdle = idleWorkSnapshot();
    expect(await service.get(scope, url)).toEqual({ preview: stalePreview, maxAgeMs: 0 });
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    expect(idleWorkSnapshot().active).toBe(beforeIdle.active + 1);

    finishProvider({ preview: freshPreview, maxAgeMs: 120_000 });
    await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(beforeIdle.active));
    expect(await service.get(scope, url)).toEqual({ preview: freshPreview, maxAgeMs: 120_000 });
  });

  it("never leaks stale SWR previews across users or companies", async () => {
    let now = 10_000;
    const target = recognizeLinkPreview(url)!;
    const alicePreview = { target, title: "Private Alice PR", state: "open" as const, author: "alice", updatedAt: null };
    const bobPreview = { target, title: "Public Bob PR", state: "merged" as const, author: "bob", updatedAt: null };
    const resolve = vi.fn(async (_target, reqScope) => ({
      preview: reqScope.userId === "bob" ? bobPreview : alicePreview,
      maxAgeMs: 60_000,
    }));
    const service = createLinkPreviewService([{ key: "github", resolve }], {
      now: () => now,
      store: {
        read: async (reqScope) =>
          reqScope.companyId === "company-a" && reqScope.userId === "alice"
            ? new Map([[url, { result: { preview: alicePreview, maxAgeMs: 60_000 }, expiresAt: 5_000, checkedAt: 1_000 }]])
            : new Map(),
        write: async () => {},
      },
    });

    expect(await service.get({ companyId: "company-a", userId: "alice" }, url)).toEqual({
      preview: alicePreview,
      maxAgeMs: 0,
    });
    expect(await service.get({ companyId: "company-a", userId: "bob" }, url)).toEqual({
      preview: bobPreview,
      maxAgeMs: 60_000,
    });
    expect(await service.get({ companyId: "company-b", userId: "alice" }, url)).toEqual({
      preview: alicePreview,
      maxAgeMs: 60_000,
    });
  });
});
