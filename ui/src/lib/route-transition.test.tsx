// @vitest-environment jsdom

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NavLink as RouterNavLink, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserRouter,
  ROUTE_TRANSITION_INDICATOR_DELAY_MS,
  ROUTE_TRANSITION_RELOAD_GUARD_MS,
  pathnameMatchesNavTarget,
  reloadForStalledRouteTransition,
  useRouteTransition,
} from "./route-transition";
import {
  readPageContentGates,
  registerPageContentGate,
  resetPageContentGatesForTest,
  unregisterPageContentGate,
} from "./browser-tracing/page-content-gates";
import { PaperclipLoading } from "../components/AnimatedPaperclipIcon";
import { useBlockingPageGate } from "../hooks/usePageContentReady";
import { trackPendingWrite } from "./reload-safety";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("pathnameMatchesNavTarget", () => {
  it("matches like NavLink", () => {
    expect(pathnameMatchesNavTarget("/PAP/issues", "/PAP/issues")).toBe(true);
    expect(pathnameMatchesNavTarget("/PAP/issues/PAP-1", "/PAP/issues")).toBe(true);
    expect(pathnameMatchesNavTarget("/PAP/issues-archive", "/PAP/issues")).toBe(false);
    expect(pathnameMatchesNavTarget("/PAP/issues/PAP-1", "/PAP/issues", { end: true })).toBe(false);
    expect(pathnameMatchesNavTarget("/pap/Issues", "/PAP/issues")).toBe(true);
    expect(pathnameMatchesNavTarget("/pap/Issues", "/PAP/issues", { caseSensitive: true })).toBe(false);
    expect(pathnameMatchesNavTarget("/PAP/inbox", "/PAP/issues/")).toBe(false);
  });
});

describe("reloadForStalledRouteTransition", () => {
  function memoryStorage() {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  }

  it("reloads once per guard window", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    const opts = { storage: () => storage, reload, now: () => now };
    expect(reloadForStalledRouteTransition(opts)).toBe(true);
    now += ROUTE_TRANSITION_RELOAD_GUARD_MS - 1;
    expect(reloadForStalledRouteTransition(opts)).toBe(false);
    now += 2;
    expect(reloadForStalledRouteTransition(opts)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("still recovers when storage is unavailable", () => {
    const reload = vi.fn();
    expect(reloadForStalledRouteTransition({ storage: () => null, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("BrowserRouter route transitions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let navigate: ReturnType<typeof useNavigate> | null = null;
  let resolveSlowPage: (() => void) | null = null;
  let SlowPage: React.LazyExoticComponent<React.ComponentType>;
  let resolveNestedPage: (() => void) | null = null;
  let NestedPage: React.LazyExoticComponent<React.ComponentType>;

  // A full-page loading state, like PaperclipLoading.
  function BlockingFallback() {
    useBlockingPageGate();
    return <div>NESTED_LOADING</div>;
  }

  function NavigateProbe() {
    navigate = useNavigate();
    return null;
  }

  function PendingProbe() {
    const { pendingLocation } = useRouteTransition();
    return <span data-testid="pending">{pendingLocation?.pathname ?? ""}</span>;
  }

  function renderApp(
    onStalled: () => void,
    stallTimeoutMs = 10_000,
    safety: Pick<React.ComponentProps<typeof BrowserRouter>, "canReload" | "subscribeReloadSafety"> = {},
  ) {
    act(() => {
      root.render(
        <BrowserRouter stallTimeoutMs={stallTimeoutMs} onStalled={onStalled} {...safety}>
          <NavigateProbe />
          <PendingProbe />
          <React.Suspense fallback={<div>LOADING</div>}>
            <Routes>
              <Route path="/home" element={<div>HOME_PAGE</div>} />
              <Route path="/fast" element={<div>FAST_PAGE</div>} />
              <Route path="/slow" element={<SlowPage />} />
              <Route
                path="/nested"
                element={(
                  <React.Suspense fallback={<BlockingFallback />}>
                    <NestedPage />
                  </React.Suspense>
                )}
              />
            </Routes>
          </React.Suspense>
        </BrowserRouter>,
      );
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/home");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    navigate = null;
    resolveSlowPage = null;
    resolveNestedPage = null;
    resetPageContentGatesForTest();
    NestedPage = React.lazy(
      () =>
        new Promise<{ default: React.ComponentType }>((resolve) => {
          resolveNestedPage = () => resolve({ default: () => <div>NESTED_PAGE</div> });
        }),
    );
    SlowPage = React.lazy(
      () =>
        new Promise<{ default: React.ComponentType }>((resolve) => {
          resolveSlowPage = () => resolve({ default: () => <div>SLOW_PAGE</div> });
        }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const pending = () => container.querySelector('[data-testid="pending"]')!.textContent;
  const indicator = () => document.querySelector("[data-route-transition-indicator]");

  it("exposes the location being opened while the next page is still loading", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled);
    expect(container.textContent).toContain("HOME_PAGE");

    await act(async () => navigate!("/slow"));
    expect(window.location.pathname).toBe("/slow");
    expect(container.textContent).toContain("HOME_PAGE");
    expect(pending()).toBe("/slow");
    expect(indicator()).toBeNull();
    await act(async () => vi.advanceTimersByTime(ROUTE_TRANSITION_INDICATOR_DELAY_MS));
    expect(indicator()).not.toBeNull();

    await act(async () => {
      resolveSlowPage!();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.textContent).toContain("SLOW_PAGE");
    expect(pending()).toBe("");
    expect(indicator()).toBeNull();
    expect(onStalled).not.toHaveBeenCalled();
  });

  it("recovers a navigation that never finishes", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/slow"));
    expect(container.textContent).toContain("HOME_PAGE");
    await act(async () => vi.advanceTimersByTime(4_999));
    expect(onStalled).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onStalled).toHaveBeenCalledTimes(1);
  });

  it("does not flag a navigation that renders straight away", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/fast"));
    expect(container.textContent).toContain("FAST_PAGE");
    expect(pending()).toBe("");
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(onStalled).not.toHaveBeenCalled();
    expect(indicator()).toBeNull();
  });

  it("recovers a route whose own Suspense boundary never finishes loading", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/nested"));
    // React commits the new boundary's fallback, so the transition is over...
    expect(container.textContent).toContain("NESTED_LOADING");
    expect(pending()).toBe("");
    // ...but the page never arrives.
    await act(async () => vi.advanceTimersByTime(4_999));
    expect(onStalled).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onStalled).toHaveBeenCalledTimes(1);
  });

  it("does not flag a route whose own Suspense boundary finishes in time", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/nested"));
    expect(container.textContent).toContain("NESTED_LOADING");
    await act(async () => {
      resolveNestedPage!();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.textContent).toContain("NESTED_PAGE");
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(onStalled).not.toHaveBeenCalled();
  });

  it("stops watching once the page has arrived, so a later loading state never reloads", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/fast"));
    expect(container.textContent).toContain("FAST_PAGE");
    // Something on the page (a dialog, a refetch) shows a blocking spinner
    // shortly before the deadline and is still loading when it passes.
    await act(async () => vi.advanceTimersByTime(4_000));
    const gate = registerPageContentGate("blocking");
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(onStalled).not.toHaveBeenCalled();
    unregisterPageContentGate(gate);
  });

  it("stops watching once a route's own Suspense boundary has finished", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    await act(async () => navigate!("/nested"));
    await act(async () => {
      resolveNestedPage!();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.textContent).toContain("NESTED_PAGE");
    const gate = registerPageContentGate("blocking");
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(onStalled).not.toHaveBeenCalled();
    unregisterPageContentGate(gate);
  });

  it("waits for unfinished writes before recovering", async () => {
    const onStalled = vi.fn();
    let safe = false;
    const listeners = new Set<() => void>();
    renderApp(onStalled, 5_000, {
      canReload: () => safe,
      subscribeReloadSafety: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    await act(async () => navigate!("/slow"));
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(onStalled).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);

    // Another change that is still unsafe changes nothing.
    await act(async () => { for (const listener of [...listeners]) listener(); });
    expect(onStalled).not.toHaveBeenCalled();

    safe = true;
    await act(async () => { for (const listener of [...listeners]) listener(); });
    expect(onStalled).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("by default waits for a tracked write before recovering", async () => {
    const onStalled = vi.fn();
    renderApp(onStalled, 5_000);

    const done = trackPendingWrite();
    await act(async () => navigate!("/slow"));
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(onStalled).not.toHaveBeenCalled();

    await act(async () => done());
    expect(onStalled).toHaveBeenCalledTimes(1);
  });

  it("does not reload once the page arrives while a write is still running", async () => {
    const onStalled = vi.fn();
    let safe = false;
    const listeners = new Set<() => void>();
    renderApp(onStalled, 5_000, {
      canReload: () => safe,
      subscribeReloadSafety: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    await act(async () => navigate!("/slow"));
    await act(async () => vi.advanceTimersByTime(5_000));
    await act(async () => {
      resolveSlowPage!();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.textContent).toContain("SLOW_PAGE");

    safe = true;
    await act(async () => { for (const listener of [...listeners]) listener(); });
    expect(onStalled).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("keeps a plain react-router NavLink working inside it", async () => {
    act(() => {
      root.render(
        <BrowserRouter onStalled={() => {}}>
          <RouterNavLink to="/fast" className={({ isActive }) => (isActive ? "on" : "off")}>fast</RouterNavLink>
          <Routes>
            <Route path="/home" element={<div>HOME_PAGE</div>} />
            <Route path="/fast" element={<div>FAST_PAGE</div>} />
          </Routes>
        </BrowserRouter>,
      );
    });
    const link = container.querySelector("a")!;
    expect(link.className).toBe("off");
    await act(async () => link.click());
    expect(container.textContent).toContain("FAST_PAGE");
    expect(link.className).toBe("on");
  });
});

describe("PaperclipLoading page gate", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetPageContentGatesForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("counts a full-page spinner as page loading, but not a dialog's spinner", () => {
    act(() => root.render(<PaperclipLoading className="min-h-0" blocksPage={false} />));
    expect(readPageContentGates().blockingCount).toBe(0);
    act(() => root.render(<PaperclipLoading />));
    expect(readPageContentGates().blockingCount).toBe(1);
  });
});
