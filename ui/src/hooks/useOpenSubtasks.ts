import { useCallback, useMemo, useSyncExternalStore } from "react";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { orderSubtasks } from "@/lib/open-subtasks";
import { queryKeys } from "@/lib/queryKeys";

type Task = Pick<Issue, "companyId" | "id">;

// Mirror only reads owned by the mounted task page. An inactive cache entry
// must not start a sidebar group or trigger another request.
function useActiveRows(key: readonly string[] | undefined) {
  const cache = useQueryClient().getQueryCache();
  const hash = key && hashKey(key);
  const subscribe = useCallback((notify: () => void) => {
    if (!hash) return () => {};
    return cache.subscribe(event => {
      if (event.query.queryHash === hash) notify();
    });
  }, [cache, hash]);
  return useSyncExternalStore(subscribe, () => {
    const query = hash ? cache.get<Issue[]>(hash) : undefined;
    return query?.isActive() && query.state.status === "success" ? query.state.data : undefined;
  }, () => undefined);
}

export function useOpenSubtasks(active?: Task, parent?: Task) {
  const descendants = useActiveRows(active && queryKeys.issues.listByDescendantRoot(active.companyId, active.id));
  const siblings = useActiveRows(parent && queryKeys.issues.listByParent(parent.companyId, parent.id));
  return useMemo(() => {
    if (!active) return;
    if (descendants) {
      const rows = orderSubtasks(active, descendants);
      if (rows.length) return { parentId: active.id, rows };
    }
    // A leaf selection keeps its parent's group and Show less control in place.
    if (parent && siblings && parent.companyId === active.companyId) {
      const rows = orderSubtasks(parent, siblings);
      if (rows.some(row => row.id === active.id)) return { parentId: parent.id, rows, selectedId: active.id };
    }
  }, [active, parent, descendants, siblings]);
}
