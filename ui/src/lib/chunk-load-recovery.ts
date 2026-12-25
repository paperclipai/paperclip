import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
// Holds the bare start time of the guard window. Builds without retries read
// this key too, so it keeps their single-reload guard working during a deploy.
const RELOAD_AT_KEY = DEVICE_STORAGE_KEYS.chunkLoadReloadAt;
// Holds "<window start>:<attempts>"; it only counts for the matching window.
const RELOAD_ATTEMPTS_KEY = DEVICE_STORAGE_KEYS.chunkLoadReloadAttempts;
const RELOAD_GUARD_MS = 5 * 60 * 1000;
export const RELOAD_ABANDONED_MS = 10_000;
export const RELOAD_NAVIGATION_MAX_MS = 60_000;
// During a deploy, old and new servers can both answer for a few seconds, so a
// freshly reloaded page can still miss a chunk. Each retry in the guard window
// waits longer for the rollout to settle; after the last one the error shows.
export const RELOAD_DELAYS_MS = [0, 2_000, 5_000];

const CHUNK_LOAD_ERROR_PATTERNS = [
  /^Unable to preload CSS for /,
  /^Failed to fetch dynamically imported module/,
  /^error loading dynamically imported module/,
  /^Importing a module script failed/,
];

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(error.message));
}

type ReloadStorage = Pick<Storage, "getItem" | "setItem">;
type ReloadEventSource = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * Why a chunk-load error did or did not lead to a page reload. Error reports
 * carry it so a report can tell which recovery step gave up.
 */
export type ChunkLoadRecoveryOutcome =
  | "reload_pending"
  | "reload_abandoned"
  | "reload_blocked"
  | "reload_stalled"
  | "reload_stopped"
  | "reload_cancelled"
  | "retries_exhausted"
  | "storage_unavailable"
  | "disabled_after_abandon"
  | "offline";

function isPositiveTime(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function readAttempts(raw: string | null, windowStartedAt: number): number {
  const [startedAt, attempts] = (raw ?? "").split(":").map(Number);
  // A window started by an older build has no count yet; its reload was the first.
  if (startedAt !== windowStartedAt || !Number.isInteger(attempts) || attempts! < 1) return 1;
  return attempts!;
}

type ChunkLoadRecoveryOptions = {
  storage?: () => ReloadStorage | null;
  reload?: () => void;
  now?: () => number;
  isOnline?: () => boolean;
  navigationEvents?: ReloadEventSource | null;
  unloadEvents?: ReloadEventSource | null;
};

type ReloadNavigation = "unknown" | "started" | "blocked";

function browserNavigation(): ReloadEventSource | null {
  try {
    const navigation = (globalThis as { navigation?: unknown }).navigation;
    return navigation instanceof EventTarget ? navigation : null;
  } catch {
    return null;
  }
}

function browserSessionStorage(): ReloadStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function createChunkLoadRecovery(options: ChunkLoadRecoveryOptions = {}) {
  const readStorage = options.storage ?? browserSessionStorage;
  const reload = options.reload ?? (() => window.location.reload());
  const now = options.now ?? Date.now;
  const isOnline = options.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const navigationEvents = options.navigationEvents !== undefined ? options.navigationEvents : browserNavigation();
  const unloadEvents = options.unloadEvents !== undefined
    ? options.unloadEvents
    : typeof window === "undefined" ? null : window;
  let reloading = false;
  // A reload that never left this document (cancelled, blocked or stalled)
  // is not retried from the same document within the guard window.
  let abandoned: { at: number; outcome: ChunkLoadRecoveryOutcome } | null = null;
  let pendingReloadTimer: ReturnType<typeof setTimeout> | null = null;
  let abandonTimer: ReturnType<typeof setTimeout> | null = null;
  let navigation: ReloadNavigation = "unknown";
  let stopWatchingNavigation: (() => void) | null = null;
  const abandonedListeners = new Set<() => void>();
  const outcomes = new WeakMap<Error, ChunkLoadRecoveryOutcome>();
  const priorOutcomes = new WeakMap<Error, ChunkLoadRecoveryOutcome>();
  const waitingErrors = new Set<Error>();

  function settleWaitingErrors(outcome: ChunkLoadRecoveryOutcome) {
    for (const error of waitingErrors) outcomes.set(error, outcome);
    waitingErrors.clear();
  }

  function giveUp(error: Error, outcome: ChunkLoadRecoveryOutcome): false {
    outcomes.set(error, outcome);
    return false;
  }

  function waitForReload(error: Error): true {
    outcomes.set(error, "reload_pending");
    waitingErrors.add(error);
    return true;
  }

  function watchNavigation() {
    stopWatchingNavigation?.();
    navigation = "unknown";
    const stops: Array<() => void> = [];
    const listen = (source: ReloadEventSource | null, type: string, listener: (event: Event) => void) => {
      if (!source) return;
      try {
        source.addEventListener(type, listener);
        stops.push(() => source.removeEventListener(type, listener));
      } catch {
        return;
      }
    };
    const onStopped = () => {
      if (reloading) abandonReload("reload_stopped");
    };
    const onNavigate = (event: Event) => {
      if ((event as Event & { navigationType?: unknown }).navigationType !== "reload") return;
      if (event.defaultPrevented) {
        navigation = "blocked";
        return;
      }
      if (navigation === "unknown") navigation = "started";
      const signal: unknown = (event as Event & { signal?: unknown }).signal;
      if (signal instanceof EventTarget) listen(signal, "abort", onStopped);
    };
    const onBeforeUnload = () => {
      if (navigation === "unknown") navigation = "started";
    };
    listen(navigationEvents, "navigate", onNavigate);
    listen(unloadEvents, "beforeunload", onBeforeUnload);
    stopWatchingNavigation = () => {
      stopWatchingNavigation = null;
      for (const stop of stops) stop();
    };
  }

  function startReload() {
    watchNavigation();
    reload();
  }

  function checkReload() {
    if (navigation === "started") {
      abandonTimer = globalThis.setTimeout(
        () => abandonReload("reload_stalled"),
        RELOAD_NAVIGATION_MAX_MS - RELOAD_ABANDONED_MS,
      );
      return;
    }
    abandonReload(navigation === "blocked" ? "reload_blocked" : "reload_abandoned");
  }

  function abandonReload(outcome: ChunkLoadRecoveryOutcome) {
    if (abandonTimer !== null) globalThis.clearTimeout(abandonTimer);
    abandonTimer = null;
    stopWatchingNavigation?.();
    reloading = false;
    abandoned = { at: now(), outcome };
    settleWaitingErrors(outcome);
    const listeners = [...abandonedListeners];
    abandonedListeners.clear();
    for (const listener of listeners) listener();
  }

  function reloadForChunkLoadError(error: unknown): boolean {
    if (!isChunkLoadError(error)) return false;
    // isChunkLoadError accepts Error instances only.
    const chunkError = error as Error;
    priorOutcomes.delete(chunkError);
    if (!isOnline()) return giveUp(chunkError, "offline");
    if (reloading) return waitForReload(chunkError);
    const at = now();
    if (abandoned && at - abandoned.at < RELOAD_GUARD_MS) {
      priorOutcomes.set(chunkError, abandoned.outcome);
      return giveUp(chunkError, "disabled_after_abandon");
    }
    abandoned = null;
    const storage = readStorage();
    if (!storage) return giveUp(chunkError, "storage_unavailable");
    let delayMs: number;
    try {
      const startedAt = Number(storage.getItem(RELOAD_AT_KEY));
      const inWindow = isPositiveTime(startedAt) && at - startedAt < RELOAD_GUARD_MS;
      const attempt = inWindow ? readAttempts(storage.getItem(RELOAD_ATTEMPTS_KEY), startedAt) : 0;
      if (attempt >= RELOAD_DELAYS_MS.length) return giveUp(chunkError, "retries_exhausted");
      delayMs = RELOAD_DELAYS_MS[attempt]!;
      const windowStartedAt = inWindow ? startedAt : at;
      if (!inWindow) storage.setItem(RELOAD_AT_KEY, String(windowStartedAt));
      storage.setItem(RELOAD_ATTEMPTS_KEY, `${windowStartedAt}:${attempt + 1}`);
    } catch {
      return giveUp(chunkError, "storage_unavailable");
    }
    reloading = true;
    waitForReload(chunkError);
    abandonTimer = globalThis.setTimeout(checkReload, delayMs + RELOAD_ABANDONED_MS);
    if (delayMs > 0) {
      pendingReloadTimer = globalThis.setTimeout(() => {
        pendingReloadTimer = null;
        startReload();
      }, delayMs);
    } else {
      startReload();
    }
    return true;
  }

  // Stops a delayed retry that has not started yet, for example when the user
  // navigates away from the failed route. A started reload cannot be stopped.
  function cancelPendingChunkLoadReload(): boolean {
    if (pendingReloadTimer === null) return false;
    globalThis.clearTimeout(pendingReloadTimer);
    pendingReloadTimer = null;
    if (abandonTimer !== null) globalThis.clearTimeout(abandonTimer);
    abandonTimer = null;
    reloading = false;
    abandonedListeners.clear();
    settleWaitingErrors("reload_cancelled");
    return true;
  }

  /** The recovery decision recorded for this exact error, if it was a chunk-load error. */
  function readChunkLoadRecoveryOutcome(error: unknown): ChunkLoadRecoveryOutcome | undefined {
    return error instanceof Error ? outcomes.get(error) : undefined;
  }

  function readChunkLoadRecoveryPriorOutcome(error: unknown): ChunkLoadRecoveryOutcome | undefined {
    return error instanceof Error ? priorOutcomes.get(error) : undefined;
  }

  function onChunkLoadReloadAbandoned(listener: () => void): () => void {
    if (!reloading) {
      listener();
      return () => {};
    }
    abandonedListeners.add(listener);
    return () => {
      abandonedListeners.delete(listener);
    };
  }

  function startChunkLoadRecovery(target: Pick<Window, "addEventListener" | "removeEventListener"> = window) {
    const onPreloadError = (event: Event) => {
      const payload = (event as Event & { payload?: unknown }).payload;
      if (!isOnline()) {
        reloadForChunkLoadError(payload);
        event.preventDefault();
        return;
      }
      reloadForChunkLoadError(payload);
    };
    target.addEventListener("vite:preloadError", onPreloadError);
    return () => target.removeEventListener("vite:preloadError", onPreloadError);
  }

  return {
    reloadForChunkLoadError,
    cancelPendingChunkLoadReload,
    onChunkLoadReloadAbandoned,
    readChunkLoadRecoveryOutcome,
    readChunkLoadRecoveryPriorOutcome,
    startChunkLoadRecovery,
  };
}

const browserRecovery = createChunkLoadRecovery();

export const reloadForChunkLoadError = browserRecovery.reloadForChunkLoadError;
export const cancelPendingChunkLoadReload = browserRecovery.cancelPendingChunkLoadReload;
export const onChunkLoadReloadAbandoned = browserRecovery.onChunkLoadReloadAbandoned;
export const readChunkLoadRecoveryOutcome = browserRecovery.readChunkLoadRecoveryOutcome;
export const readChunkLoadRecoveryPriorOutcome = browserRecovery.readChunkLoadRecoveryPriorOutcome;
export const startChunkLoadRecovery = browserRecovery.startChunkLoadRecovery;
