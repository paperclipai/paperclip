import * as React from "react";
import { Router, UNSAFE_createBrowserHistory as createBrowserHistory, type Location } from "react-router-dom";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { readPageContentGates, subscribePageContentGates } from "./browser-tracing/page-content-gates";
import { connectivity } from "./connectivity";
import { hasPendingWrites, subscribePendingWrites } from "./reload-safety";

export const ROUTE_TRANSITION_STALL_MS = 10_000;
export const ROUTE_TRANSITION_RELOAD_GUARD_MS = 60_000;
export const ROUTE_TRANSITION_INDICATOR_DELAY_MS = 120;

const STALL_RELOAD_AT_KEY = "paperclip:route-transition-stall-reload-at";

export type RouteTransitionState = {
  pendingLocation: Location | null;
};

const RouteTransitionContext = React.createContext<RouteTransitionState>({ pendingLocation: null });

export function useRouteTransition(): RouteTransitionState {
  return React.useContext(RouteTransitionContext);
}

type StallRecoveryOptions = {
  now?: () => number;
  storage?: () => Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
};

export function reloadForStalledRouteTransition(options: StallRecoveryOptions = {}): boolean {
  const now = options.now ?? Date.now;
  const reload = options.reload ?? (() => window.location.reload());
  let storage: Pick<Storage, "getItem" | "setItem"> | null = null;
  try {
    storage = options.storage ? options.storage() : window.sessionStorage;
  } catch {
    storage = null;
  }
  const at = now();
  try {
    const last = Number(storage?.getItem(STALL_RELOAD_AT_KEY));
    if (Number.isFinite(last) && last > 0 && at - last < ROUTE_TRANSITION_RELOAD_GUARD_MS) return false;
    storage?.setItem(STALL_RELOAD_AT_KEY, String(at));
  } catch {
    storage = null;
  }
  reload();
  return true;
}

export function pathnameMatchesNavTarget(
  locationPathname: string,
  toPathname: string,
  { end = false, caseSensitive = false }: { end?: boolean; caseSensitive?: boolean } = {},
): boolean {
  let location = locationPathname;
  let target = toPathname;
  if (!caseSensitive) {
    location = location.toLowerCase();
    target = target.toLowerCase();
  }
  if (target.length > 1 && target.endsWith("/")) target = target.slice(0, -1);
  if (location === target) return true;
  if (end) return false;
  return location.startsWith(target) && (target === "/" || location.charAt(target.length) === "/");
}

type BrowserRouterProps = {
  basename?: string;
  children?: React.ReactNode;
  window?: Window;
  stallTimeoutMs?: number;
  onStalled?: () => void;
  /**
   * Whether a reload would lose nothing. A stalled navigation waits for this
   * before it reloads. Defaults to the service-worker update's rule: online,
   * no queued or running write, no running mutation.
   */
  canReload?: () => boolean;
  /** Calls the listener whenever the answer of `canReload` may have changed. */
  subscribeReloadSafety?: (listener: () => void) => () => void;
};

function defaultCanReload(queryClient: QueryClient | undefined): boolean {
  const snapshot = connectivity.getSnapshot();
  return snapshot.status === "online"
    && snapshot.pendingWrites === 0
    && (queryClient?.isMutating() ?? 0) === 0
    && !hasPendingWrites();
}

function defaultSubscribeReloadSafety(queryClient: QueryClient | undefined, listener: () => void): () => void {
  const cleanups = [connectivity.subscribe(listener), subscribePendingWrites(listener)];
  if (queryClient) cleanups.push(queryClient.getMutationCache().subscribe(listener));
  return () => { for (const cleanup of cleanups) cleanup(); };
}

/**
 * True while the page the user asked for is not on screen yet: React still
 * shows the previous page, or a full-page loading state is mounted (a route
 * Suspense fallback or `PaperclipLoading`, which register a blocking gate).
 * The second case covers a Suspense boundary that mounts with the new route:
 * React commits its fallback, so the transition ends but the page never comes.
 */
function navigationIncomplete(pending: boolean): boolean {
  return pending || readPageContentGates().blockingCount > 0;
}

export function BrowserRouter({
  basename,
  children,
  window: windowProp,
  stallTimeoutMs = ROUTE_TRANSITION_STALL_MS,
  onStalled,
  canReload,
  subscribeReloadSafety,
}: BrowserRouterProps) {
  const historyRef = React.useRef<ReturnType<typeof createBrowserHistory> | null>(null);
  if (historyRef.current == null) {
    historyRef.current = createBrowserHistory({ window: windowProp, v5Compat: true });
  }
  const history = historyRef.current;
  const [state, setState] = React.useState({ action: history.action, location: history.location });
  const [requested, setRequested] = React.useState({ location: history.location, navigation: 0 });
  const requestedLocation = requested.location;

  React.useLayoutEffect(
    () =>
      history.listen((update) => {
        setRequested((current) => ({ location: update.location, navigation: current.navigation + 1 }));
        React.startTransition(() => setState(update));
      }),
    [history],
  );

  const pendingLocation = requestedLocation.key !== state.location.key ? requestedLocation : null;
  const pendingRef = React.useRef(false);
  React.useLayoutEffect(() => {
    pendingRef.current = pendingLocation !== null;
  });

  // Optional so the router still works outside a QueryClientProvider.
  const queryClient = React.useContext(QueryClientContext);
  const recovery = {
    onStalled,
    canReload: canReload ?? (() => defaultCanReload(queryClient)),
    subscribeReloadSafety: subscribeReloadSafety ?? ((listener: () => void) => defaultSubscribeReloadSafety(queryClient, listener)),
  };
  const recoveryRef = React.useRef(recovery);
  React.useLayoutEffect(() => {
    recoveryRef.current = recovery;
  });

  // Lets the stall check below see the moment the transition commits.
  const checkArrivalRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    checkArrivalRef.current?.();
  }, [pendingLocation]);

  // Every navigation gets one stall check. It ends as soon as the page has
  // arrived, so a loading state that appears later (a dialog, a refetch) can
  // never reload the page. The first page load is left to chunk-load recovery
  // and the app's own error handling.
  const navigation = requested.navigation;
  React.useEffect(() => {
    if (navigation === 0 || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeSafety: (() => void) | null = null;
    let unsubscribeGates: (() => void) | null = null;
    let arrivalCheckQueued = false;
    let finished = false;

    const stopWaitingForSafety = () => {
      unsubscribeSafety?.();
      unsubscribeSafety = null;
    };
    const finish = () => {
      finished = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      stopWaitingForSafety();
      unsubscribeGates?.();
      unsubscribeGates = null;
      if (checkArrivalRef.current === checkArrival) checkArrivalRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // Gates mount and unmount one by one inside a commit, so look once the
    // commit is over: an old page's spinner leaving before the new page's
    // spinner arrives must not count as arrival.
    function checkArrival() {
      if (finished || arrivalCheckQueued) return;
      arrivalCheckQueued = true;
      queueMicrotask(() => {
        arrivalCheckQueued = false;
        if (!finished && !navigationIncomplete(pendingRef.current)) finish();
      });
    }
    const tryRecover = () => {
      if (finished || timer !== null || document.visibilityState !== "visible") return;
      if (!navigationIncomplete(pendingRef.current)) {
        finish();
        return;
      }
      const { onStalled: stalledHandler, canReload: isSafe, subscribeReloadSafety: subscribe } = recoveryRef.current;
      if (!isSafe()) {
        // A save or queued write would be lost: wait for it, then check again.
        if (unsubscribeSafety === null) unsubscribeSafety = subscribe(tryRecover);
        return;
      }
      finish();
      if (stalledHandler) stalledHandler();
      else reloadForStalledRouteTransition();
    };
    const arm = () => {
      if (timer !== null) clearTimeout(timer);
      stopWaitingForSafety();
      timer = setTimeout(() => {
        timer = null;
        tryRecover();
      }, stallTimeoutMs);
    };
    function onVisibility() {
      if (document.visibilityState === "visible") arm();
    }

    arm();
    document.addEventListener("visibilitychange", onVisibility);
    checkArrivalRef.current = checkArrival;
    unsubscribeGates = subscribePageContentGates(checkArrival);
    checkArrival();
    return finish;
  }, [navigation, stallTimeoutMs]);

  const value = React.useMemo<RouteTransitionState>(() => ({ pendingLocation }), [pendingLocation]);

  return (
    <RouteTransitionContext.Provider value={value}>
      <Router basename={basename} location={state.location} navigationType={state.action} navigator={history}>
        {children}
      </Router>
      <RouteTransitionIndicator pending={pendingLocation !== null} />
    </RouteTransitionContext.Provider>
  );
}

function RouteTransitionIndicator({ pending }: { pending: boolean }) {
  const [visible, setVisible] = React.useState(false);
  React.useEffect(() => {
    if (!pending) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), ROUTE_TRANSITION_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  if (!pending || !visible) return null;
  return (
    <div
      role="progressbar"
      aria-label="Opening page"
      data-route-transition-indicator=""
      className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5 animate-pulse bg-primary"
    />
  );
}
