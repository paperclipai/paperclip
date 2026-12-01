import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigationType } from "react-router-dom";
import { authApi } from "@/api/auth";
import { queryKeys } from "@/lib/queryKeys";
import {
  startBrowserTracingController,
  type BrowserTracingController,
} from "@/lib/browser-tracing/controller";
import { routeTemplateForElements } from "@/lib/browser-tracing/route-template";
import { captureSlowPageLoad } from "@/lib/sentry";

/**
 * Measures hard loads and client navigations for enabled performance reporters.
 *
 * It reads the signed-in session, like `SentryGate`. The server sends a
 * `browserTracing` config only for a cloud-managed instance with an operator
 * endpoint. A Sentry DSN also enables measurement for slow page warnings.
 * Sign-out clears the session and stops measurement.
 *
 * `routes` is the same `<Route>` tree that `App` renders, so every page is
 * measured under its route pattern without per-page code.
 */
export function PageLoadTracker({ routes }: { routes: ReactNode }) {
  const queryClient = useQueryClient();
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const config = session?.browserTracing ?? null;
  const sentryConfigured = Boolean(session?.sentryDsn);
  const configKey = config ? JSON.stringify(config) : null;
  const location = useLocation();
  const navigationType = useNavigationType();
  const routesRef = useRef(routes);
  routesRef.current = routes;
  const controllerRef = useRef<BrowserTracingController | null>(null);

  useEffect(() => {
    if (!config && !sentryConfigured) return;
    const pathname = window.location.pathname;
    const controller = startBrowserTracingController(config, {
      queryClient,
      initialPathname: pathname,
      initialRouteTemplate: routeTemplateForElements(routesRef.current, pathname),
      onMeasurement: sentryConfigured ? captureSlowPageLoad : undefined,
    });
    controllerRef.current = controller;
    return () => {
      controller?.stop();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
    // Keyed by value: the config object identity changes on every session refetch.
  }, [configKey, queryClient, sentryConfigured]);

  useLayoutEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.onLocationCommitted(
      location.pathname,
      navigationType,
      routeTemplateForElements(routesRef.current, location.pathname),
    );
  }, [location.pathname, navigationType]);

  return null;
}
