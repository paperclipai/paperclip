import type { QueryCacheNotifyEvent, QueryClient } from "@tanstack/react-query";

export function isQueryStateEvent(event: QueryCacheNotifyEvent): boolean {
  return event.type === "added" || event.type === "removed" || event.type === "updated";
}

export function subscribeToQueryState(
  queryClient: QueryClient,
  listener: (event: QueryCacheNotifyEvent) => void,
): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    if (isQueryStateEvent(event)) listener(event);
  });
}
