import { Navigate, Outlet } from "@/lib/router";
import { QueryErrorState } from "@/components/QueryView";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";

/**
 * Layout route guard for live Teams settings surfaces.
 *
 * When `enableTeams` is off (and local dev opt-in is not set), redirects back
 * to Company Settings. Waits while the experimental settings query is in flight
 * so an enabled user is never bounced away early.
 */
export function TeamsGate() {
  const { enabled, loaded, error, retry } = useTeamsEnabled();
  if (error) {
    return (
      <QueryErrorState
        error={error}
        size="page"
        action="load your settings"
        onRetry={retry}
      />
    );
  }
  if (!loaded) return null;
  if (!enabled) return <Navigate to="/company/settings" replace />;
  return <Outlet />;
}
