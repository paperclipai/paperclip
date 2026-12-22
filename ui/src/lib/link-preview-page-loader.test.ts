import { QueryClient } from "@tanstack/react-query";
import { recognizeLinkPreview, type LinkPreviewResult, type LinkPreviewTarget } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLinkPreviewPageLoader,
  MAX_PAGE_LINK_PREVIEWS,
  observeLinkPreviewNearViewport,
  resolveLinkPreviewDisplayState,
  type LinkPreviewPageEnvironment,
} from "./link-preview-page-loader";
import { linkPreviewQueryOptions } from "./link-preview-query";

const target = recognizeLinkPreview("https://github.com/acme/web/pull/42")!;
const result: LinkPreviewResult = { preview: { target, title: "Saved status", state: "merged", author: null, updatedAt: null }, maxAgeMs: 60_000 };
const disposers: Array<() => void> = [];
function fixture() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let loaded = false;
  let onLoad = () => {};
  const idle = new Set<() => void>();
  const environment: LinkPreviewPageEnvironment = {
    loaded: () => loaded, onLoad: cb => { onLoad = cb; return () => { onLoad = () => {}; }; },
    idle: cb => { idle.add(cb); return () => { idle.delete(cb); }; },
  };
  const context = { companyId: "company-a", userId: "alice", load: vi.fn(async () => result), readCached: vi.fn(async (_targets: LinkPreviewTarget[]) => ({ results: {} as Record<string, LinkPreviewResult> })) };
  const loader = createLinkPreviewPageLoader(client, context, environment);
  disposers.push(() => { loader.dispose(); client.clear(); });
  return { client, context, loader, idle,
    loaded() { loaded = true; onLoad(); },
    runIdle() { const callbacks = [...idle]; idle.clear(); callbacks.forEach(cb => cb()); },
  };
}
async function settle() { await vi.advanceTimersByTimeAsync(1); }

beforeEach(() => vi.useFakeTimers());
afterEach(() => { disposers.splice(0).forEach(dispose => dispose()); vi.useRealTimers(); });
describe("page link enrichment", () => {
  it("hydrates duplicate links in one batch before load, then reuses fresh status without a provider request", async () => {
    const f = fixture();
    f.context.readCached.mockResolvedValue({ results: { [target.canonicalUrl]: result } });
    for (let i = 0; i < 500; i++) f.loader.register(target);
    expect(f.context.readCached).not.toHaveBeenCalled();
    await settle();
    expect(f.context.readCached).toHaveBeenCalledExactlyOnceWith([target]);
    expect(f.client.getQueryData(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(result);
    expect(f.idle.size).toBe(0);
    f.loaded(); f.runIdle(); await settle();
    expect(f.context.load).not.toHaveBeenCalled();
  });
  it("waits for core page queries and load, then resolves without hover and stays quiet", async () => {
    const f = fixture();
    let finish!: (value: number) => void;
    const core = f.client.fetchQuery({ queryKey: ["issues", "detail", "42"], queryFn: () => new Promise<number>(done => { finish = done; }) });
    f.loader.register(target); f.loaded(); await settle();
    expect(f.context.load).not.toHaveBeenCalled(); expect(f.idle.size).toBe(0);
    finish(1); await core; expect(f.idle.size).toBe(1);
    f.runIdle(); await settle(); expect(f.context.load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000); f.loaded(); f.runIdle(); await settle();
    expect(f.context.load).toHaveBeenCalledTimes(1);
  });
  it("shows stale saved status and coalesces an overlapping hover/idle lookup", async () => {
    const f = fixture();
    f.context.readCached.mockResolvedValue({ results: { [target.canonicalUrl]: { ...result, maxAgeMs: 0 } } });
    let finish!: (value: LinkPreviewResult) => void;
    f.context.load.mockImplementation(() => new Promise(done => { finish = done; }));
    f.loader.register(target); f.loaded(); await settle();
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)?.preview?.state).toBe("merged");
    const hover = f.client.fetchQuery(linkPreviewQueryOptions(f.context, target));
    f.runIdle(); await settle(); expect(f.context.load).toHaveBeenCalledTimes(1);
    finish(result); await hover; await settle(); expect(f.idle.size).toBe(0);
  });
  it("does not replace newer hover status with a slower cache read", async () => {
    const f = fixture();
    let finish!: (value: { results: Record<string, LinkPreviewResult> }) => void;
    f.context.readCached.mockImplementation(() => new Promise(done => { finish = done; }));
    f.loader.register(target); await settle();
    await f.client.fetchQuery(linkPreviewQueryOptions(f.context, target));
    finish({ results: { [target.canonicalUrl]: { ...result, preview: { ...result.preview!, state: "open" }, maxAgeMs: 0 } } });
    await settle();
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)?.preview?.state).toBe("merged");
  });
  it("bounds a large page, batches SQL cache reads, and limits provider concurrency", async () => {
    const f = fixture();
    f.context.load.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 1000; i++) f.loader.register(recognizeLinkPreview(target.canonicalUrl + i)!);
    await vi.advanceTimersByTimeAsync(10);
    expect(f.context.readCached.mock.calls.flatMap(([targets]) => targets)).toHaveLength(MAX_PAGE_LINK_PREVIEWS);
    expect(f.context.readCached.mock.calls.every(([targets]) => targets.length <= 50)).toBe(true);
    f.loaded(); f.runIdle(); await settle();
    expect(f.context.load).toHaveBeenCalledTimes(3);
    expect(f.idle.size).toBe(0);
  });
  it("removes departed links and ignores late hydration after navigation or account change", async () => {
    const f = fixture();
    const unregister = f.loader.register(target);
    unregister(); f.loaded(); await settle(); f.runIdle();
    expect(f.context.readCached).not.toHaveBeenCalled(); expect(f.context.load).not.toHaveBeenCalled();
    let finish!: (value: { results: Record<string, LinkPreviewResult> }) => void;
    f.context.readCached.mockImplementation(() => new Promise(done => { finish = done; }));
    f.loader.register(target); await settle(); f.loader.dispose();
    finish({ results: { [target.canonicalUrl]: result } }); await settle();
    expect(f.client.getQueryData(linkPreviewQueryOptions(f.context, target).queryKey)).toBeUndefined();
  });
  it("shares a pending database read when the same URL remounts", async () => {
    const f = fixture();
    let finish!: (value: { results: Record<string, LinkPreviewResult> }) => void;
    f.context.readCached.mockImplementation(() => new Promise(done => { finish = done; }));
    const unregister = f.loader.register(target); await settle();
    unregister(); f.loader.register(target); await settle();
    finish({ results: { [target.canonicalUrl]: result } }); await settle();
    expect(f.context.readCached).toHaveBeenCalledTimes(1);
    expect(f.client.getQueryData(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(result);
  });
  it("retains saved status when automatic refresh has a network error", async () => {
    const f = fixture();
    f.client.setQueryData(linkPreviewQueryOptions(f.context, target).queryKey, { ...result, maxAgeMs: 0 });
    f.context.load.mockRejectedValue(new Error("network unavailable"));
    f.loader.register(target); f.loaded(); await settle(); f.runIdle(); await settle();
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)?.preview).toEqual(result.preview);
    expect(f.context.readCached).not.toHaveBeenCalled();
  });
  it("performs one bounded cached follow-up read when SWR returns an expired preview", async () => {
    const f = fixture();
    const staleOpen: LinkPreviewResult = {
      preview: { target, title: "Open PR", state: "open", author: "alice", updatedAt: null },
      maxAgeMs: 0,
    };
    const refreshedMerged: LinkPreviewResult = {
      preview: { target, title: "Merged PR", state: "merged", author: "alice", updatedAt: null },
      maxAgeMs: 300_000,
    };
    f.context.readCached.mockResolvedValueOnce({ results: { [target.canonicalUrl]: staleOpen } });
    f.context.load.mockResolvedValueOnce(staleOpen);
    f.context.readCached.mockResolvedValueOnce({ results: { [target.canonicalUrl]: refreshedMerged } });

    f.loader.register(target);
    f.loaded();
    await settle();
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(staleOpen);

    // Idle refresh gets the immediate SWR stale response (maxAgeMs: 0)
    f.runIdle();
    await settle();
    expect(f.context.load).toHaveBeenCalledTimes(1);
    expect(f.context.readCached).toHaveBeenCalledTimes(1);

    // After the bounded follow-up delay, the page picks up the background-refreshed preview via readCached
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.context.readCached).toHaveBeenCalledTimes(2);
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(refreshedMerged);

    // Strictly bounded: no further follow-up reads or provider calls
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.context.readCached).toHaveBeenCalledTimes(2);
    expect(f.context.load).toHaveBeenCalledTimes(1);
  });
  it("bounds encoded batch URLs for long resource names", async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) f.loader.register(recognizeLinkPreview(`https://github.com/acme/${"a".repeat(1900)}/pull/${i + 1}`)!);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.context.readCached.mock.calls.flatMap(([targets]) => targets)).toHaveLength(100);
    expect(f.context.readCached.mock.calls.every(([targets]) => targets.reduce((n, target) => n + encodeURIComponent(target.canonicalUrl).length + 5, 0) <= 6_000)).toBe(true);
  });
  it("keeps failures quiet and lets hover work when cached hydration fails", async () => {
    const f = fixture();
    f.context.readCached.mockRejectedValue(new Error("cache unavailable"));
    f.loader.register(target); f.loaded(); await settle(); f.runIdle(); await settle();
    expect(f.context.load).toHaveBeenCalledTimes(1);
    expect(f.client.getQueryData(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(result);
  });
  it("retains cached query entries for 30 minutes to match terminal PR TTLs", () => {
    const f = fixture();
    expect(linkPreviewQueryOptions(f.context, target).gcTime).toBe(30 * 60_000);
  });
  it("hydrates cached data for terminal knownState links but skips background live fetches unless a non-terminal link also mounts", async () => {
    const f = fixture();
    const unregisterTerminal = f.loader.register({ ...target, knownState: "merged" });
    await settle();
    expect(f.context.readCached).toHaveBeenCalledExactlyOnceWith([target]);
    f.loaded();
    f.runIdle();
    await settle();
    expect(f.context.load).not.toHaveBeenCalled();

    // Mounting a second link to the same URL without terminal knownState enables background idle fetch.
    const unregisterUnknown = f.loader.register(target);
    await settle();
    f.runIdle();
    await settle();
    expect(f.context.load).toHaveBeenCalledTimes(1);
    unregisterUnknown();
    unregisterTerminal();
  });
  it("preserves terminal knownState over an expired open preview and refreshes the conflicting cached entry on idle", async () => {
    const f = fixture();
    const expiredOpen: LinkPreviewResult = {
      preview: { target, title: "Shipped PR", state: "open", author: "alice", updatedAt: null },
      maxAgeMs: 0,
    };
    const mergedResult: LinkPreviewResult = {
      preview: { target, title: "Shipped PR", state: "merged", author: "alice", updatedAt: null },
      maxAgeMs: 30 * 60_000,
    };
    f.context.readCached.mockResolvedValue({ results: { [target.canonicalUrl]: expiredOpen } });
    f.context.load.mockResolvedValue(mergedResult);

    // Display state immediately keeps terminal "merged" instead of reverting to stale "open".
    expect(resolveLinkPreviewDisplayState("merged", expiredOpen.preview?.state)).toBe("merged");
    expect(resolveLinkPreviewDisplayState("closed", "open")).toBe("closed");
    expect(resolveLinkPreviewDisplayState("open", "merged")).toBe("merged");

    const unregister = f.loader.register({ ...target, knownState: "merged" });
    await settle();
    expect(f.context.readCached).toHaveBeenCalledExactlyOnceWith([target]);

    // Because the expired cached state ("open") conflicts with knownState ("merged"), idle refresh reconciles it.
    f.loaded();
    f.runIdle();
    await settle();
    expect(f.context.load).toHaveBeenCalledExactlyOnceWith(target);
    expect(f.client.getQueryData<LinkPreviewResult>(linkPreviewQueryOptions(f.context, target).queryKey)).toEqual(mergedResult);
    unregister();
  });
  it("gates viewport registration behind a shared 200px IntersectionObserver and falls back immediately when unavailable", () => {
    const originalIO = globalThis.IntersectionObserver;
    try {
      // Fallback when IntersectionObserver is undefined (e.g. JSDOM).
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
      const fallbackUnregister = vi.fn();
      const fallbackRegister = vi.fn(() => fallbackUnregister);
      const cleanupFallback = observeLinkPreviewNearViewport({} as Element, fallbackRegister);
      expect(fallbackRegister).toHaveBeenCalledTimes(1);
      cleanupFallback();
      expect(fallbackUnregister).toHaveBeenCalledTimes(1);

      // Shared IntersectionObserver with 200px rootMargin in browser environments.
      const instances: Array<{
        callback: IntersectionObserverCallback;
        options?: IntersectionObserverInit;
        observed: Set<Element>;
        disconnected: boolean;
      }> = [];
      class MockIntersectionObserver {
        observed = new Set<Element>();
        disconnected = false;
        constructor(public callback: IntersectionObserverCallback, public options?: IntersectionObserverInit) {
          instances.push(this);
        }
        observe(el: Element) { this.observed.add(el); }
        unobserve(el: Element) { this.observed.delete(el); }
        disconnect() { this.disconnected = true; this.observed.clear(); }
      }
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockIntersectionObserver;

      const elA = { id: "a" } as unknown as Element;
      const elB = { id: "b" } as unknown as Element;
      const unregA = vi.fn();
      const regA = vi.fn(() => unregA);
      const regB = vi.fn(() => vi.fn());

      const stopA = observeLinkPreviewNearViewport(elA, regA);
      const stopB = observeLinkPreviewNearViewport(elB, regB);
      expect(instances).toHaveLength(1);
      expect(instances[0]?.options?.rootMargin).toBe("200px");
      expect(regA).not.toHaveBeenCalled();
      expect(regB).not.toHaveBeenCalled();

      // Unmounting off-screen before intersection never registers.
      stopB();
      expect(instances[0]?.observed.has(elB)).toBe(false);

      // Scrolling elA within 200px registers once and unobserves elA.
      instances[0]!.callback(
        [{ target: elA, isIntersecting: true, intersectionRatio: 0.1 } as IntersectionObserverEntry],
        instances[0] as unknown as IntersectionObserver,
      );
      expect(regA).toHaveBeenCalledTimes(1);
      expect(instances[0]?.disconnected).toBe(true);

      stopA();
      expect(unregA).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = originalIO;
    }
  });
});
