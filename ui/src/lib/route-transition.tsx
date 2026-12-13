import * as React from "react";
import { Router, UNSAFE_createBrowserHistory as createBrowserHistory, type Location } from "react-router-dom";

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
};

export function BrowserRouter({
  basename,
  children,
  window: windowProp,
  stallTimeoutMs = ROUTE_TRANSITION_STALL_MS,
  onStalled,
}: BrowserRouterProps) {
  const historyRef = React.useRef<ReturnType<typeof createBrowserHistory> | null>(null);
  if (historyRef.current == null) {
    historyRef.current = createBrowserHistory({ window: windowProp, v5Compat: true });
  }
  const history = historyRef.current;
  const [state, setState] = React.useState({ action: history.action, location: history.location });
  const [requestedLocation, setRequestedLocation] = React.useState<Location>(history.location);

  React.useLayoutEffect(
    () =>
      history.listen((update) => {
        setRequestedLocation(update.location);
        React.startTransition(() => setState(update));
      }),
    [history],
  );

  const pendingLocation = requestedLocation.key !== state.location.key ? requestedLocation : null;
  const pendingKey = pendingLocation?.key ?? null;

  React.useEffect(() => {
    if (pendingKey === null || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (document.visibilityState !== "visible") return;
        if (onStalled) onStalled();
        else reloadForStalledRouteTransition();
      }, stallTimeoutMs);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") arm();
    };
    arm();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pendingKey, stallTimeoutMs, onStalled]);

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
