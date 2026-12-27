import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createChunkLoadRecovery,
  isChunkLoadError,
  RELOAD_ABANDONED_MS,
  RELOAD_DELAYS_MS,
  RELOAD_NAVIGATION_MAX_MS,
} from "./chunk-load-recovery";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const cssPreloadError = new Error(
  "Unable to preload CSS for https://paperclip.example/assets/issue-detail-CIbQo9zW.css",
);

function preloadErrorEvent(payload: unknown) {
  return Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload });
}

describe("isChunkLoadError", () => {
  it("matches Vite CSS preload and browser dynamic import failures", () => {
    expect(isChunkLoadError(cssPreloadError)).toBe(true);
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://paperclip.example/assets/a.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("error loading dynamically imported module: https://paperclip.example/assets/a.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
  });

  it("ignores ordinary render errors and non-errors", () => {
    expect(isChunkLoadError(new Error("Maximum update depth exceeded"))).toBe(false);
    expect(isChunkLoadError(new Error("Request failed: Unable to preload CSS for x"))).toBe(false);
    expect(isChunkLoadError("Unable to preload CSS for x")).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});

describe("reloadForChunkLoadError", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reloads once and treats later failures in the same document as that reload", () => {
    const reload = vi.fn();
    const { reloadForChunkLoadError } = createChunkLoadRecovery({ storage: () => memoryStorage(), reload });

    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload while offline and prevents default on vite:preloadError", () => {
    const reload = vi.fn();
    const recovery = createChunkLoadRecovery({
      storage: () => memoryStorage(),
      reload,
      isOnline: () => false,
    });
    const target = new EventTarget();
    const stop = recovery.startChunkLoadRecovery(target);
    const error = new TypeError("Failed to fetch dynamically imported module: https://paperclip.example/assets/panel.js");
    const event = preloadErrorEvent(error);

    target.dispatchEvent(event);
    stop();

    expect(reload).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("offline");
  });

  it("retries a fresh page that fails again, waiting longer each time for the deploy to settle", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    createChunkLoadRecovery({ storage: () => storage, reload, now: () => now }).reloadForChunkLoadError(cssPreloadError);
    expect(reload).toHaveBeenCalledTimes(1);

    for (const delayMs of RELOAD_DELAYS_MS.slice(1)) {
      now += 10_000;
      const freshPage = createChunkLoadRecovery({ storage: () => storage, reload, now: () => now });
      const reloadsBefore = reload.mock.calls.length;
      expect(freshPage.reloadForChunkLoadError(cssPreloadError)).toBe(true);
      vi.advanceTimersByTime(delayMs - 1);
      expect(reload).toHaveBeenCalledTimes(reloadsBefore);
      vi.advanceTimersByTime(1);
      expect(reload).toHaveBeenCalledTimes(reloadsBefore + 1);
    }
  });

  it("defers to the error UI once the retries in the guard window are used up", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    for (let attempt = 0; attempt < RELOAD_DELAYS_MS.length; attempt += 1) {
      expect(createChunkLoadRecovery({ storage: () => storage, reload, now: () => now }).reloadForChunkLoadError(cssPreloadError)).toBe(true);
      now += 10_000;
    }

    const exhaustedPage = createChunkLoadRecovery({ storage: () => storage, reload, now: () => now });
    expect(exhaustedPage.reloadForChunkLoadError(cssPreloadError)).toBe(false);
  });

  it("counts a reload recorded by an older build as the first retry", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage({ "paperclip:chunk-load-reload-at": "1000000" });
    const { reloadForChunkLoadError } = createChunkLoadRecovery({ storage: () => storage, reload, now: () => 1_010_000 });

    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RELOAD_DELAYS_MS[1]!);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keeps the stored reload time readable by builds without retries", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    createChunkLoadRecovery({ storage: () => storage, reload, now: () => now }).reloadForChunkLoadError(cssPreloadError);
    now += 10_000;
    createChunkLoadRecovery({ storage: () => storage, reload, now: () => now }).reloadForChunkLoadError(cssPreloadError);

    // An older build reads this key with Number() and keeps its one-reload guard.
    expect(Number(storage.getItem("paperclip:chunk-load-reload-at"))).toBe(1_000_000);
  });

  it("ignores a retry count left from another guard window", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage({
      "paperclip:chunk-load-reload-at": "2000000",
      "paperclip:chunk-load-reload-attempts": `1000000:${RELOAD_DELAYS_MS.length}`,
    });
    const { reloadForChunkLoadError } = createChunkLoadRecovery({ storage: () => storage, reload, now: () => 2_010_000 });

    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
    vi.advanceTimersByTime(RELOAD_DELAYS_MS[1]!);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("cancels a delayed retry that has not started", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const storage = memoryStorage({ "paperclip:chunk-load-reload-at": "1000000" });
    const recovery = createChunkLoadRecovery({ storage: () => storage, reload, now: () => 1_010_000 });
    expect(recovery.reloadForChunkLoadError(cssPreloadError)).toBe(true);
    const abandoned = vi.fn();
    recovery.onChunkLoadReloadAbandoned(abandoned);

    expect(recovery.cancelPendingChunkLoadReload()).toBe(true);
    vi.advanceTimersByTime(RELOAD_DELAYS_MS[1]! + RELOAD_ABANDONED_MS);
    expect(reload).not.toHaveBeenCalled();
    expect(abandoned).not.toHaveBeenCalled();
    expect(recovery.cancelPendingChunkLoadReload()).toBe(false);
  });

  it("cannot cancel a reload that already started", () => {
    const reload = vi.fn();
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), reload });
    expect(recovery.reloadForChunkLoadError(cssPreloadError)).toBe(true);
    expect(recovery.cancelPendingChunkLoadReload()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("notifies waiting callers and stops claiming the failure when the reload is cancelled", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const reload = vi.fn();
    const { reloadForChunkLoadError, onChunkLoadReloadAbandoned } = createChunkLoadRecovery({
      storage: () => storage,
      reload,
    });
    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
    const abandoned = vi.fn();
    const stopped = vi.fn();
    onChunkLoadReloadAbandoned(abandoned);
    onChunkLoadReloadAbandoned(stopped)();

    vi.advanceTimersByTime(RELOAD_ABANDONED_MS - 1);
    expect(abandoned).not.toHaveBeenCalled();
    expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
    expect(reloadForChunkLoadError(cssPreloadError)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    const late = vi.fn();
    onChunkLoadReloadAbandoned(late);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("recovers again after the guard window, such as after a later deploy", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    createChunkLoadRecovery({ storage: () => storage, reload, now: () => now }).reloadForChunkLoadError(cssPreloadError);

    now += 5 * 60 * 1000;
    const laterPage = createChunkLoadRecovery({ storage: () => storage, reload, now: () => now });
    expect(laterPage.reloadForChunkLoadError(cssPreloadError)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("ignores an unreadable stored marker", () => {
    for (const marker of ["not-a-time", "{\"windowStartedAt\":\"soon\"}", "null"]) {
      const reload = vi.fn();
      const storage = memoryStorage({ "paperclip:chunk-load-reload-at": marker });
      const { reloadForChunkLoadError } = createChunkLoadRecovery({ storage: () => storage, reload, now: () => 1_000 });
      expect(reloadForChunkLoadError(cssPreloadError)).toBe(true);
      expect(reload).toHaveBeenCalledTimes(1);
    }
  });

  it("never reloads for other errors", () => {
    const reload = vi.fn();
    const { reloadForChunkLoadError } = createChunkLoadRecovery({ storage: () => memoryStorage(), reload });
    expect(reloadForChunkLoadError(new Error("boom"))).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("never reloads without a working loop guard", () => {
    const reload = vi.fn();
    expect(createChunkLoadRecovery({ storage: () => null, reload }).reloadForChunkLoadError(cssPreloadError)).toBe(false);
    const throwing = {
      getItem: () => { throw new Error("SecurityError"); },
      setItem: () => { throw new Error("SecurityError"); },
    };
    expect(createChunkLoadRecovery({ storage: () => throwing, reload }).reloadForChunkLoadError(cssPreloadError)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("readChunkLoadRecoveryOutcome", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const moduleScriptError = () => new TypeError("Importing a module script failed.");

  it("records a reload that the page abandoned, for each error waiting on it", () => {
    vi.useFakeTimers();
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), reload: vi.fn() });
    const first = moduleScriptError();
    const second = moduleScriptError();
    recovery.reloadForChunkLoadError(first);
    recovery.reloadForChunkLoadError(second);
    expect(recovery.readChunkLoadRecoveryOutcome(first)).toBe("reload_pending");
    expect(recovery.readChunkLoadRecoveryOutcome(second)).toBe("reload_pending");

    let reportedOutcome: string | undefined;
    recovery.onChunkLoadReloadAbandoned(() => {
      reportedOutcome = recovery.readChunkLoadRecoveryOutcome(first);
    });
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(reportedOutcome).toBe("reload_abandoned");
    expect(recovery.readChunkLoadRecoveryOutcome(second)).toBe("reload_abandoned");

    const later = moduleScriptError();
    recovery.reloadForChunkLoadError(later);
    expect(recovery.readChunkLoadRecoveryOutcome(later)).toBe("disabled_after_abandon");
  });

  it("recovers again in the same document once the guard window has passed since it gave up", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    const recovery = createChunkLoadRecovery({ storage: () => storage, reload, now: () => now });
    const first = moduleScriptError();
    recovery.reloadForChunkLoadError(first);
    now += RELOAD_ABANDONED_MS;
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(first)).toBe("reload_abandoned");

    now += 5 * 60 * 1000 - 1;
    const soon = moduleScriptError();
    expect(recovery.reloadForChunkLoadError(soon)).toBe(false);
    expect(recovery.readChunkLoadRecoveryOutcome(soon)).toBe("disabled_after_abandon");
    expect(reload).toHaveBeenCalledTimes(1);

    now += 1;
    const afterLaterDeploy = moduleScriptError();
    expect(recovery.reloadForChunkLoadError(afterLaterDeploy)).toBe(true);
    expect(recovery.readChunkLoadRecoveryOutcome(afterLaterDeploy)).toBe("reload_pending");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("records which earlier reload disabled recovery", () => {
    vi.useFakeTimers();
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), reload: vi.fn() });
    recovery.reloadForChunkLoadError(moduleScriptError());
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);

    const later = moduleScriptError();
    recovery.reloadForChunkLoadError(later);
    expect(recovery.readChunkLoadRecoveryOutcome(later)).toBe("disabled_after_abandon");
    expect(recovery.readChunkLoadRecoveryPriorOutcome(later)).toBe("reload_abandoned");
    expect(recovery.readChunkLoadRecoveryPriorOutcome(moduleScriptError())).toBeUndefined();
  });

  it("drops the earlier reload's outcome when the same error is retried after the guard window", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    let now = 1_000_000;
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), reload, now: () => now });
    recovery.reloadForChunkLoadError(moduleScriptError());
    now += RELOAD_ABANDONED_MS;
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);

    const cachedLazyError = moduleScriptError();
    expect(recovery.reloadForChunkLoadError(cachedLazyError)).toBe(false);
    expect(recovery.readChunkLoadRecoveryPriorOutcome(cachedLazyError)).toBe("reload_abandoned");

    now += 5 * 60 * 1000;
    expect(recovery.reloadForChunkLoadError(cachedLazyError)).toBe(true);
    expect(recovery.readChunkLoadRecoveryOutcome(cachedLazyError)).toBe("reload_pending");
    expect(recovery.readChunkLoadRecoveryPriorOutcome(cachedLazyError)).toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("records why the error surfaced without a reload", () => {
    const storage = memoryStorage();
    let now = 1_000_000;
    for (let attempt = 0; attempt < RELOAD_DELAYS_MS.length; attempt += 1) {
      createChunkLoadRecovery({ storage: () => storage, reload: vi.fn(), now: () => now }).reloadForChunkLoadError(cssPreloadError);
      now += 10_000;
    }
    const exhausted = createChunkLoadRecovery({ storage: () => storage, reload: vi.fn(), now: () => now });
    const error = moduleScriptError();
    exhausted.reloadForChunkLoadError(error);
    expect(exhausted.readChunkLoadRecoveryOutcome(error)).toBe("retries_exhausted");

    const noStorage = createChunkLoadRecovery({ storage: () => null, reload: vi.fn() });
    const unguarded = moduleScriptError();
    noStorage.reloadForChunkLoadError(unguarded);
    expect(noStorage.readChunkLoadRecoveryOutcome(unguarded)).toBe("storage_unavailable");

    const throwing = createChunkLoadRecovery({
      storage: () => ({
        getItem: () => { throw new Error("SecurityError"); },
        setItem: () => { throw new Error("SecurityError"); },
      }),
      reload: vi.fn(),
    });
    const blocked = moduleScriptError();
    throwing.reloadForChunkLoadError(blocked);
    expect(throwing.readChunkLoadRecoveryOutcome(blocked)).toBe("storage_unavailable");
  });

  it("records a cancelled delayed retry and ignores errors it never handled", () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ "paperclip:chunk-load-reload-at": "1000000" });
    const recovery = createChunkLoadRecovery({ storage: () => storage, reload: vi.fn(), now: () => 1_010_000 });
    const error = moduleScriptError();
    recovery.reloadForChunkLoadError(error);
    recovery.cancelPendingChunkLoadReload();
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_cancelled");

    const renderError = new Error("boom");
    recovery.reloadForChunkLoadError(renderError);
    expect(recovery.readChunkLoadRecoveryOutcome(renderError)).toBeUndefined();
    expect(recovery.readChunkLoadRecoveryOutcome(moduleScriptError())).toBeUndefined();
    expect(recovery.readChunkLoadRecoveryOutcome("Importing a module script failed.")).toBeUndefined();
  });
});

describe("a reload that is slow to leave the page", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const moduleScriptError = () => new TypeError("Failed to fetch dynamically imported module: https://paperclip.example/assets/a.js");

  function navigateEvent(navigationType: string, signal: AbortSignal = new AbortController().signal) {
    return Object.assign(new Event("navigate", { cancelable: true }), { navigationType, signal });
  }

  function slowPage(signal: "navigate" | "beforeunload", pageHandler?: (event: Event) => void) {
    const navigationEvents = new EventTarget();
    const unloadEvents = new EventTarget();
    const navigationController = new AbortController();
    if (pageHandler) (signal === "navigate" ? navigationEvents : unloadEvents).addEventListener(signal, pageHandler);
    const reload = vi.fn(() => {
      if (signal === "navigate") navigationEvents.dispatchEvent(navigateEvent("reload", navigationController.signal));
      else unloadEvents.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    });
    return { navigationEvents, unloadEvents, reload, stopNavigation: () => navigationController.abort() };
  }

  for (const signal of ["navigate", "beforeunload"] as const) {
    it(`keeps waiting while a started reload waits for the new page, up to a limit (${signal})`, () => {
      vi.useFakeTimers();
      const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), ...slowPage(signal) });
      const error = moduleScriptError();
      expect(recovery.reloadForChunkLoadError(error)).toBe(true);
      const abandoned = vi.fn();
      recovery.onChunkLoadReloadAbandoned(abandoned);

      vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
      expect(abandoned).not.toHaveBeenCalled();
      expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_pending");

      vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS - RELOAD_ABANDONED_MS - 1);
      expect(abandoned).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stalled");
    });
  }

  it("gives up on time when a navigate handler cancels the reload", () => {
    vi.useFakeTimers();
    const recovery = createChunkLoadRecovery({
      storage: () => memoryStorage(),
      ...slowPage("navigate", (event) => event.preventDefault()),
    });
    const error = moduleScriptError();
    recovery.reloadForChunkLoadError(error);
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_blocked");
  });

  it("keeps waiting after a leave prompt, whose answer the page cannot see", () => {
    vi.useFakeTimers();
    const recovery = createChunkLoadRecovery({
      storage: () => memoryStorage(),
      ...slowPage("beforeunload", (event) => {
        event.preventDefault();
        Object.defineProperty(event, "returnValue", { value: "Unsaved changes" });
      }),
    });
    const error = moduleScriptError();
    const abandoned = vi.fn();
    recovery.reloadForChunkLoadError(error);
    recovery.onChunkLoadReloadAbandoned(abandoned);

    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(abandoned).not.toHaveBeenCalled();
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_pending");
    vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS - RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stalled");
  });

  for (const stopAfterMs of [1_000, RELOAD_ABANDONED_MS + 1_000]) {
    it(`gives up as soon as a started reload is stopped (after ${stopAfterMs} ms)`, () => {
      vi.useFakeTimers();
      const page = slowPage("navigate");
      const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), ...page });
      const error = moduleScriptError();
      const abandoned = vi.fn();
      recovery.reloadForChunkLoadError(error);
      recovery.onChunkLoadReloadAbandoned(abandoned);

      vi.advanceTimersByTime(stopAfterMs);
      expect(abandoned).not.toHaveBeenCalled();
      page.stopNavigation();
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stopped");

      vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS);
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stopped");
    });
  }

  it("reports a reload the browser stops before reload() returns, such as a declined leave prompt", () => {
    vi.useFakeTimers();
    const navigationEvents = new EventTarget();
    const recovery = createChunkLoadRecovery({
      storage: () => memoryStorage(),
      navigationEvents,
      unloadEvents: new EventTarget(),
      reload: () => {
        const controller = new AbortController();
        navigationEvents.dispatchEvent(navigateEvent("reload", controller.signal));
        controller.abort();
      },
    });
    const error = moduleScriptError();
    expect(recovery.reloadForChunkLoadError(error)).toBe(true);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stopped");
    const abandoned = vi.fn();
    recovery.onChunkLoadReloadAbandoned(abandoned);
    expect(abandoned).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS);
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stopped");
    const later = moduleScriptError();
    expect(recovery.reloadForChunkLoadError(later)).toBe(false);
    expect(recovery.readChunkLoadRecoveryOutcome(later)).toBe("disabled_after_abandon");
  });

  it("waits for a delayed retry's navigation the same way", () => {
    vi.useFakeTimers();
    const storage = memoryStorage({ "paperclip:chunk-load-reload-at": "1000000" });
    const recovery = createChunkLoadRecovery({ storage: () => storage, now: () => 1_010_000, ...slowPage("navigate") });
    const error = moduleScriptError();
    recovery.reloadForChunkLoadError(error);

    vi.advanceTimersByTime(RELOAD_DELAYS_MS[1]! + RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_pending");
    vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS - RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stalled");
  });

  it("gives up on time when the reload never starts leaving the page", () => {
    vi.useFakeTimers();
    const navigationEvents = new EventTarget();
    const recovery = createChunkLoadRecovery({
      storage: () => memoryStorage(),
      navigationEvents,
      unloadEvents: new EventTarget(),
      reload: () => { navigationEvents.dispatchEvent(navigateEvent("push")); },
    });
    const error = moduleScriptError();
    recovery.reloadForChunkLoadError(error);
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_abandoned");
  });

  it("stops listening for the reload once it gives up", () => {
    vi.useFakeTimers();
    const navigationEvents = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const unloadEvents = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), reload: vi.fn(), navigationEvents, unloadEvents });
    recovery.reloadForChunkLoadError(moduleScriptError());
    expect(navigationEvents.addEventListener).toHaveBeenCalledWith("navigate", expect.any(Function));
    expect(unloadEvents.addEventListener).toHaveBeenCalledWith("beforeunload", expect.any(Function));
    vi.advanceTimersByTime(RELOAD_ABANDONED_MS);
    expect(navigationEvents.removeEventListener).toHaveBeenCalledWith("navigate", navigationEvents.addEventListener.mock.calls[0]![1]);
    expect(unloadEvents.removeEventListener).toHaveBeenCalledWith("beforeunload", unloadEvents.addEventListener.mock.calls[0]![1]);
  });

  it("stops listening for the reload's cancellation once it gives up", () => {
    vi.useFakeTimers();
    const page = slowPage("navigate");
    const signals: AbortSignal[] = [];
    page.navigationEvents.addEventListener("navigate", (event) => { signals.push((event as Event & { signal: AbortSignal }).signal); });
    const recovery = createChunkLoadRecovery({ storage: () => memoryStorage(), ...page });
    const error = moduleScriptError();
    recovery.reloadForChunkLoadError(error);
    const removeEventListener = vi.spyOn(signals[0]!, "removeEventListener");
    vi.advanceTimersByTime(RELOAD_NAVIGATION_MAX_MS);
    expect(recovery.readChunkLoadRecoveryOutcome(error)).toBe("reload_stalled");
    expect(removeEventListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("startChunkLoadRecovery", () => {
  it("reloads for a Vite preload failure without cancelling the rejection", () => {
    const target = new EventTarget();
    const reload = vi.fn();
    const { startChunkLoadRecovery } = createChunkLoadRecovery({ storage: () => memoryStorage(), reload });
    const stop = startChunkLoadRecovery(target as unknown as Window);

    const event = preloadErrorEvent(cssPreloadError);
    target.dispatchEvent(event);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);

    stop();
    target.dispatchEvent(preloadErrorEvent(cssPreloadError));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("ignores preload events without a chunk load error", () => {
    const target = new EventTarget();
    const reload = vi.fn();
    const { startChunkLoadRecovery } = createChunkLoadRecovery({ storage: () => memoryStorage(), reload });
    startChunkLoadRecovery(target as unknown as Window);
    target.dispatchEvent(preloadErrorEvent(undefined));
    target.dispatchEvent(preloadErrorEvent(new Error("boom")));
    expect(reload).not.toHaveBeenCalled();
  });
});
