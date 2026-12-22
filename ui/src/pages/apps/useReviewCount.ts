import { useEffect, useMemo } from "react";
import { focusManager, queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { humanizeConnectionDisplayName } from "@paperclipai/shared";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { toolsApi } from "@/api/tools";

const PENDING_TOOL_ACTION_REQUESTS_POLL_MS = 20_000;

type PendingActionRequestsPoller = {
  count: number;
  timerId: ReturnType<typeof setInterval>;
};

const pendingActionRequestsPollers = new WeakMap<QueryClient, Map<string, PendingActionRequestsPoller>>();

function registerPendingActionRequestsPoller(queryClient: QueryClient, companyId: string): () => void {
  let byCompany = pendingActionRequestsPollers.get(queryClient);
  if (!byCompany) {
    byCompany = new Map();
    pendingActionRequestsPollers.set(queryClient, byCompany);
  }
  const existing = byCompany.get(companyId);
  if (existing) {
    existing.count += 1;
  } else {
    const queryKey = queryKeys.tools.actionRequests(companyId, "pending");
    const timerId = setInterval(() => {
      if ((typeof document !== "undefined" && document.visibilityState === "hidden") || !focusManager.isFocused()) return;
      void queryClient.refetchQueries({ queryKey, type: "active" }, { cancelRefetch: false });
    }, PENDING_TOOL_ACTION_REQUESTS_POLL_MS);
    byCompany.set(companyId, { count: 1, timerId });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = byCompany.get(companyId);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      clearInterval(current.timerId);
      byCompany.delete(companyId);
      if (byCompany.size === 0) {
        pendingActionRequestsPollers.delete(queryClient);
      }
    }
  };
}

export function pendingToolActionRequestsQueryOptions(companyId: string | null | undefined) {
  return queryOptions({
    queryKey: queryKeys.tools.actionRequests(companyId ?? "__none__", "pending"),
    queryFn: () => toolsApi.listActionRequests(companyId!, "pending"),
    enabled: Boolean(companyId),
    staleTime: PENDING_TOOL_ACTION_REQUESTS_POLL_MS,
    refetchInterval: false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  });
}

export function usePendingToolActionRequestsQuery(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!companyId) return;
    return registerPendingActionRequestsPoller(queryClient, companyId);
  }, [queryClient, companyId]);
  return useQuery(pendingToolActionRequestsQueryOptions(companyId));
}

/**
 * Live count of Ask-first requests waiting for the user's OK (PAP-12371,
 * Finding B). This is the "decisions waiting on you" signal — deliberately
 * separate from the health "Needs attention" count so an approval is never
 * hidden behind an error-triage label. Backs the sidebar "Review" badge and
 * the persistent review affordance on /apps.
 */
export function useReviewCount(): number {
  const { selectedCompanyId } = useCompany();
  const query = usePendingToolActionRequestsQuery(selectedCompanyId);
  return query.data?.actionRequests.length ?? 0;
}

/** The same queue, with the plugins the waiting requests come from, newest request first and each plugin once. */
export function useReviewQueue(): { count: number; loaded: boolean; apps: string[] } {
  const { selectedCompanyId } = useCompany();
  const query = usePendingToolActionRequestsQuery(selectedCompanyId);
  const requests = query.data?.actionRequests;
  const apps = useMemo(() => {
    const names = new Set<string>();
    for (const item of requests ?? []) if (item.applicationName) names.add(humanizeConnectionDisplayName(item.applicationName));
    return [...names];
  }, [requests]);
  return { count: requests?.length ?? 0, loaded: requests !== undefined, apps };
}
