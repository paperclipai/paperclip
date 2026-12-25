import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { authApi } from "@/api/auth";
import { queryKeys } from "@/lib/queryKeys";
import { usePluginSlots } from "@/plugins/slots";
import { initBrowserErrorMonitoring, teardownBrowserErrorMonitoring } from "@/lib/sentry";

/**
 * Opens the browser Sentry gate for an authorized board actor. Reads the
 * signed-in session and starts browser error monitoring only when the
 * session carries a Sentry DSN. Renders nothing.
 *
 * Sets no `enabled` option on the session query, so this also runs in
 * `local_trusted` mode — the actor middleware fabricates a board actor
 * there, so `/api/auth/get-session` still answers 200 with a session.
 *
 * Sign-out clears the session query (`useSignOut`), so `dsn` goes back to
 * falsy on the same render pass that drops the session. That change tears
 * down monitoring through the effect cleanup below, closing the running
 * client, so a signed-out browser sends Sentry no more events.
 */
export function SentryGate() {
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const overlaySlotsResult = usePluginSlots({
    slotTypes: ["appShellOverlay"],
  });
  const hasDiscoveryError = Boolean(
    overlaySlotsResult?.errorMessage || overlaySlotsResult?.hasDiscoveryFailure,
  );
  const slotsPending =
    !hasDiscoveryError &&
    (overlaySlotsResult?.isDiscoveryLoading ?? overlaySlotsResult?.isLoading) === true;
  const handledByPlugin =
    !hasDiscoveryError &&
    (overlaySlotsResult?.slots ?? []).some((slot) => slot.id === "cloud-observability");

  const dsn = slotsPending || handledByPlugin ? null : session?.sentryDsn;
  const environment = session?.sentryEnvironment ?? undefined;

  useEffect(() => {
    if (!dsn) return;
    void initBrowserErrorMonitoring(dsn, environment);
    return () => {
      void teardownBrowserErrorMonitoring();
    };
  }, [dsn, environment]);

  return null;
}
