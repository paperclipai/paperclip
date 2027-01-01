import type { QueryClient } from "@tanstack/react-query";
import { subscribeToQueryState } from "./query-cache-events";

const IDLE_TIMEOUT_MS = 2_000;

/**
 * Run `start` once the page has painted, the tab is visible, no query is
 * fetching (the page's own reads have finished) and the browser is idle.
 * Returns a cancel function.
 */
export function whenPageSettles(queryClient: QueryClient, start: () => void) {
  const cleanups = new Set<() => void>();
  const add = (cleanup: () => void) => cleanups.add(cleanup);
  let done = false;
  const clearCleanups = () => {
    for (const cleanup of cleanups) cleanup();
    cleanups.clear();
  };
  const cancel = () => {
    done = true;
    clearCleanups();
  };
  const afterTwoFrames = (next: () => void) => {
    if (done) return;
    clearCleanups();
    let second: number | undefined;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(next);
    });
    add(() => {
      window.cancelAnimationFrame(first);
      if (second !== undefined) window.cancelAnimationFrame(second);
    });
  };
  const step = () => {
    if (done) return;
    clearCleanups();
    if (document.visibilityState !== "visible") {
      const onVisible = () => {
        if (document.visibilityState === "visible") afterTwoFrames(step);
      };
      document.addEventListener("visibilitychange", onVisible);
      add(() => document.removeEventListener("visibilitychange", onVisible));
      return;
    }
    if (queryClient.isFetching() > 0) {
      add(subscribeToQueryState(queryClient, () => {
        // Wait two frames after queries drain so React can commit and paint
        // newly loaded page sections (and register their warmup sources) before
        // idle work fires.
        if (queryClient.isFetching() === 0) afterTwoFrames(step);
      }));
      return;
    }
    const run = () => {
      if (done) return;
      // Something started while waiting for idle time: wait for it as well.
      if (document.visibilityState !== "visible" || queryClient.isFetching() > 0) {
        step();
        return;
      }
      done = true;
      cleanups.clear();
      start();
    };
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
      add(() => window.cancelIdleCallback(handle));
    } else {
      const handle = window.setTimeout(run, 200);
      add(() => window.clearTimeout(handle));
    }
  };
  // Two frames: the page's primary content has painted.
  afterTwoFrames(step);
  return cancel;
}

