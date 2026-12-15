import { useCallback, useMemo, useSyncExternalStore } from "react";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { openSubtasks } from "@/lib/open-subtasks";
import { queryKeys } from "@/lib/queryKeys";

const empty: readonly Issue[] = [];

// Only mirror the mounted task page. Do not start reads for every recent parent,
// change the page's query options, or show results from an inactive detail page.
export function useOpenSubtasks(parent: Pick<Issue, "companyId" | "id"> | undefined) {
  const cache = useQueryClient().getQueryCache();
  const hash = parent ? hashKey(queryKeys.issues.listByDescendantRoot(parent.companyId, parent.id)) : null;
  const subscribe = useCallback((notify: () => void) => {
    if (!hash) return () => {};
    return cache.subscribe(event => {
      if (event.query.queryHash === hash) notify();
    });
  }, [cache, hash]);
  const rows = useSyncExternalStore(subscribe, () => {
    const query = hash ? cache.get<Issue[]>(hash) : undefined;
    return query?.isActive() && query.state.status === "success" ? query.state.data : undefined;
  }, () => undefined);
  return useMemo(() => parent && rows ? openSubtasks(parent, rows) : empty, [parent, rows]);
}
