import { useEffect, useMemo } from "react";
import { focusManager, queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  humanizeConnectionDisplayName,
  type ToolActionRequestListItem,
  type ToolActionRequestsResponse,
} from "@paperclipai/shared";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { toolsApi } from "@/api/tools";

const PENDING_TOOL_ACTION_REQUESTS_POLL_MS = 20_000;

type PendingActionRequestsPoller = {
  count: number;
  timerId: ReturnType<typeof setInterval>;
};

const pendingActionRequestsPollers = new WeakMap<QueryClient, Map<string, PendingActionRequestsPoller>>();
const inFlightOptimisticActionRequests = new WeakMap<QueryClient, Map<string, Set<string>>>();

function getInFlightActionRequestSet(
  queryClient: QueryClient,
  companyId: string,
  create = false,
): Set<string> | undefined {
  let byCompany = inFlightOptimisticActionRequests.get(queryClient);
  if (!byCompany) {
    if (!create) return undefined;
    byCompany = new Map();
    inFlightOptimisticActionRequests.set(queryClient, byCompany);
  }
  let ids = byCompany.get(companyId);
  if (!ids && create) {
    ids = new Set();
    byCompany.set(companyId, ids);
  }
  return ids;
}

function itemCreatedAtMs(item: ToolActionRequestListItem): number {
  const ms = new Date(item.request.createdAt).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Optimistically remove a pending tool action request from the shared cache
 * and track it as in-flight so concurrent refetches or rapid clicks cannot
 * flicker it back while the mutation is settling.
 */
export function beginOptimisticToolActionDecision(
  queryClient: QueryClient,
  companyId: string,
  actionRequestId: string,
): boolean {
  const ids = getInFlightActionRequestSet(queryClient, companyId, true)!;
  if (ids.has(actionRequestId)) return false;
  ids.add(actionRequestId);
  const queryKey = queryKeys.tools.actionRequests(companyId, "pending");
  void queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<ToolActionRequestsResponse>(queryKey, (current) => {
    if (!current) return current;
    if (!current.actionRequests.some((entry) => entry.request.id === actionRequestId)) {
      return current;
    }
    return {
      ...current,
      actionRequests: current.actionRequests.filter((entry) => entry.request.id !== actionRequestId),
    };
  });
  return true;
}

/**
 * Settle an optimistic tool action decision. On failure, restores only the
 * failed item (without clobbering other concurrent optimistic decisions).
 */
export function finishOptimisticToolActionDecision(
  queryClient: QueryClient,
  companyId: string,
  item: ToolActionRequestListItem,
  outcome: "success" | "error",
): { remainingInFlight: number } {
  const byCompany = inFlightOptimisticActionRequests.get(queryClient);
  const ids = byCompany?.get(companyId);
  if (ids) {
    ids.delete(item.request.id);
    if (ids.size === 0) {
      byCompany?.delete(companyId);
      if (byCompany?.size === 0) {
        inFlightOptimisticActionRequests.delete(queryClient);
      }
    }
  }
  if (outcome === "error") {
    const queryKey = queryKeys.tools.actionRequests(companyId, "pending");
    queryClient.setQueryData<ToolActionRequestsResponse>(queryKey, (current) => {
      const existing = current?.actionRequests ?? [];
      if (existing.some((entry) => entry.request.id === item.request.id)) {
        return current ?? { actionRequests: existing };
      }
      const next = [...existing, item].sort((a, b) => itemCreatedAtMs(b) - itemCreatedAtMs(a));
      return {
        ...(current ?? {}),
        actionRequests: next,
      };
    });
  }
  return { remainingInFlight: ids?.size ?? 0 };
}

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
      if ((getInFlightActionRequestSet(queryClient, companyId)?.size ?? 0) > 0) return;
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
  return useQuery({
    ...pendingToolActionRequestsQueryOptions(companyId),
    select: (data) => {
      if (!companyId) return data;
      const inFlight = getInFlightActionRequestSet(queryClient, companyId);
      if (!inFlight || inFlight.size === 0) return data;
      const filtered = data.actionRequests.filter((entry) => !inFlight.has(entry.request.id));
      return filtered.length === data.actionRequests.length
        ? data
        : { ...data, actionRequests: filtered };
    },
  });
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
