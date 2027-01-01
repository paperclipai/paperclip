import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";
import { isFreshOnlyToolQueryKey } from "./tools-queries";

/**
 * Instance- and person-level reads that no company live event updates.
 *
 * `LiveUpdatesProvider` closes its socket while the tab is hidden, and events
 * are not replayed, so it invalidates every active query when the socket opens
 * and when the tab returns. That reconcile recovers missed events. These reads
 * have no events to miss: they change only through this person's own
 * mutations, which invalidate them directly, or through an instance setting.
 * Reconciling them only adds requests to every tab return.
 *
 * Session, health, board access and the company list are not here. They
 * detect sign-out, reconnects and company changes, and keep the reconcile.
 */
export const LIVE_EVENT_FREE_QUERY_KEYS: readonly QueryKey[] = [
  queryKeys.instance.settings,
  queryKeys.instance.generalSettings,
  queryKeys.instance.experimentalSettings,
  queryKeys.plugins.uiContributions,
  queryKeys.cloud.stacks,
  ["workspace-preferences"],
  // Company and project order. Pins are not here: another client's pin change
  // sends a live event, so a reconnect must recover a missed one.
  ["sidebar-preferences", "company-order"],
  ["sidebar-preferences", "project-order"],
  // A setup checklist's prompt token and URLs: created once per setup, never changed by an event
  // (the checklist's progress has its own key and does reconcile).
  ["agent-setup-progress-handoff"],
];

/** How long the reads above stay fresh. A window-focus refetch runs at most this often. */
export const LIVE_EVENT_FREE_STALE_TIME_MS = 5 * 60_000;

export function startsWithQueryKey(key: QueryKey, prefix: QueryKey) {
  return prefix.length <= key.length && prefix.every((part, index) =>
    Object.is(part, key[index]) || JSON.stringify(part) === JSON.stringify(key[index]),
  );
}

function isFreshOnlyVisibilityQueryKey(key: QueryKey): boolean {
  return isFreshOnlyToolQueryKey(key);
}

/** Whether a socket reconcile should refresh this query. */
export function isLiveReconciledQuery(query: Pick<Query, "queryKey">) {
  return !LIVE_EVENT_FREE_QUERY_KEYS.some((prefix) => startsWithQueryKey(query.queryKey, prefix));
}

function isQueryStaleNow(query: Pick<Query, "isStale"> & Partial<Pick<Query, "isStaleByTime" | "observers">>): boolean {
  if (query.isStale()) return true;
  if (typeof query.isStaleByTime !== "function" || !Array.isArray(query.observers)) return false;
  return query.observers.some((observer) => {
    const staleTime = observer.options?.staleTime;
    return typeof staleTime === "number" ? query.isStaleByTime!(staleTime) : false;
  });
}

export function isVisibilityReconciledQuery(
  query: Pick<Query, "queryKey" | "isStale"> & Partial<Pick<Query, "isStaleByTime" | "observers">>,
) {
  if (!isLiveReconciledQuery(query)) return false;
  if (isFreshOnlyVisibilityQueryKey(query.queryKey)) return isQueryStaleNow(query);
  return true;
}

/** Gives the event-free reads a longer stale time, so tab focus does not refetch them each time. */
export function applyLiveEventFreeQueryDefaults(client: QueryClient) {
  for (const queryKey of LIVE_EVENT_FREE_QUERY_KEYS) {
    client.setQueryDefaults(queryKey, { staleTime: LIVE_EVENT_FREE_STALE_TIME_MS });
  }
}
