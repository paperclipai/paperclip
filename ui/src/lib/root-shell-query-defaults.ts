import type { Query, QueryClient } from "@tanstack/react-query";
import type { HealthStatus } from "../api/health";
import { queryKeys } from "./queryKeys";

/** Root-shell navigation reads (session, company list, project list) stay fresh for 2 minutes. */
export const ROOT_SHELL_STALE_TIME_MS = 2 * 60_000;

/** Health metadata stays fresh for 5 minutes when local dev-server restart polling is disabled. */
export const ROOT_SHELL_HEALTH_STALE_TIME_MS = 5 * 60_000;

/** Local dev-server polling cadence when `health.devServer.enabled` is true. */
export const DEV_SERVER_HEALTH_POLL_INTERVAL_MS = 2_000;

const DEFAULT_FALLBACK_STALE_TIME_MS = 30_000;

function readHealthData(
  query: Pick<Query<unknown, Error, unknown, readonly unknown[]>, "state">,
): HealthStatus | undefined {
  return query.state.data as HealthStatus | undefined;
}

export function healthQueryStaleTime(
  query: Pick<Query<unknown, Error, unknown, readonly unknown[]>, "state">,
): number {
  return readHealthData(query)?.devServer?.enabled ? 0 : ROOT_SHELL_HEALTH_STALE_TIME_MS;
}

export function healthQueryRefetchInterval(
  query: Pick<Query<unknown, Error, unknown, readonly unknown[]>, "state">,
): number | false {
  return readHealthData(query)?.devServer?.enabled ? DEV_SERVER_HEALTH_POLL_INTERVAL_MS : false;
}

function isCompanyProjectsListKey(queryKey: readonly unknown[]): boolean {
  return queryKey.length === 3 && typeof queryKey[2] === "object" && queryKey[2] !== null;
}

/**
 * Gives root-shell reads (`health`, `auth.session`, `companies.list`, and
 * `projects.list`) key-wide multi-minute stale times so raw observers across
 * layouts, sidebars, and pages do not trigger a 30-second refetch wave on
 * route transitions.
 *
 * Unlike `LIVE_EVENT_FREE_QUERY_KEYS`, these keys remain live-reconciled and
 * refresh immediately on explicit mutations, auth transitions, and socket
 * reconnects.
 */
export function applyRootShellQueryDefaults(client: QueryClient): void {
  client.setQueryDefaults(queryKeys.health, {
    staleTime: healthQueryStaleTime,
  });
  client.setQueryDefaults(queryKeys.auth.session, {
    staleTime: ROOT_SHELL_STALE_TIME_MS,
  });
  client.setQueryDefaults(["companies", "list"], {
    staleTime: ROOT_SHELL_STALE_TIME_MS,
  });
  client.setQueryDefaults(["projects"], {
    staleTime: (query) =>
      isCompanyProjectsListKey(query.queryKey)
        ? ROOT_SHELL_STALE_TIME_MS
        : DEFAULT_FALLBACK_STALE_TIME_MS,
  });
}
