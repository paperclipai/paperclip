import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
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
// Tombstones for successfully settled request IDs, mapped to the sequence
// number when they settled. Any pending-list fetch that started *before* a
// tombstone's sequence number cannot resurrect the settled card; once a fetch
// started *after* settlement completes, the tombstone is pruned.
const settledOptimisticActionRequests = new WeakMap<QueryClient, Map<string, Map<string, number>>>();
type OptimisticVersionChannel = {
  version: number;
  listeners: Set<() => void>;
};
const optimisticActionRequestVersions = new WeakMap<QueryClient, Map<string, OptimisticVersionChannel>>();
let pendingActionRequestSeq = 0;

function getOptimisticVersionChannel(
  queryClient: QueryClient,
  companyId: string,
  create = false,
): OptimisticVersionChannel | undefined {
  let byCompany = optimisticActionRequestVersions.get(queryClient);
  if (!byCompany) {
    if (!create) return undefined;
    byCompany = new Map();
    optimisticActionRequestVersions.set(queryClient, byCompany);
  }
  let channel = byCompany.get(companyId);
  if (!channel && create) {
    channel = { version: 0, listeners: new Set() };
    byCompany.set(companyId, channel);
  }
  return channel;
}

function bumpOptimisticActionRequestVersion(queryClient: QueryClient, companyId: string): void {
  const channel = getOptimisticVersionChannel(queryClient, companyId, false);
  if (!channel) return;
  channel.version += 1;
  for (const listener of channel.listeners) {
    listener();
  }
}

function subscribeOptimisticActionRequestVersion(
  queryClient: QueryClient,
  companyId: string,
  listener: () => void,
): () => void {
  const channel = getOptimisticVersionChannel(queryClient, companyId, true)!;
  channel.listeners.add(listener);
  return () => {
    channel.listeners.delete(listener);
    if (channel.listeners.size === 0) {
      const byCompany = optimisticActionRequestVersions.get(queryClient);
      byCompany?.delete(companyId);
      if (byCompany?.size === 0) {
        optimisticActionRequestVersions.delete(queryClient);
      }
    }
  };
}

function getOptimisticActionRequestVersionSnapshot(
  queryClient: QueryClient,
  companyId: string | null | undefined,
): number {
  if (!companyId) return 0;
  return getOptimisticVersionChannel(queryClient, companyId, false)?.version ?? 0;
}

function nextPendingActionRequestSeq(): number {
  pendingActionRequestSeq += 1;
  return pendingActionRequestSeq;
}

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

function getSettledActionRequestMap(
  queryClient: QueryClient,
  companyId: string,
  create = false,
): Map<string, number> | undefined {
  let byCompany = settledOptimisticActionRequests.get(queryClient);
  if (!byCompany) {
    if (!create) return undefined;
    byCompany = new Map();
    settledOptimisticActionRequests.set(queryClient, byCompany);
  }
  let map = byCompany.get(companyId);
  if (!map && create) {
    map = new Map();
    byCompany.set(companyId, map);
  }
  return map;
}

function pruneSettledActionRequestTombstones(
  queryClient: QueryClient,
  companyId: string,
  fetchStartedSeq: number,
): void {
  const byCompany = settledOptimisticActionRequests.get(queryClient);
  const tombstones = byCompany?.get(companyId);
  if (!tombstones) return;
  let pruned = false;
  for (const [id, settledSeq] of tombstones) {
    if (settledSeq < fetchStartedSeq) {
      tombstones.delete(id);
      pruned = true;
    }
  }
  if (tombstones.size === 0) {
    byCompany?.delete(companyId);
    if (byCompany?.size === 0) {
      settledOptimisticActionRequests.delete(queryClient);
    }
  }
  if (pruned) {
    bumpOptimisticActionRequestVersion(queryClient, companyId);
  }
}

function itemCreatedAtMs(item: ToolActionRequestListItem): number {
  const ms = new Date(item.request.createdAt).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Find other pending review items in the queue that are covered by the trust
 * rule created when choosing "Always allow" on `source` (same agent,
 * connection, tool, and project when `source` belongs to a project; never
 * formal-approval items).
 */
export function findMatchingCascadeReviewItems(
  source: ToolActionRequestListItem,
  pendingItems: readonly ToolActionRequestListItem[],
): ToolActionRequestListItem[] {
  if (!source.requestedByAgentId || !source.connectionId || !source.toolName || source.request.approvalId) {
    return [];
  }
  const sourceProjectId = source.task?.projectId ?? null;
  return pendingItems.filter((candidate) => {
    if (candidate.request.id === source.request.id) return false;
    if (candidate.request.approvalId) return false;
    if (candidate.requestedByAgentId !== source.requestedByAgentId) return false;
    if (candidate.connectionId !== source.connectionId) return false;
    if (candidate.toolName !== source.toolName) return false;
    if (sourceProjectId !== null && (candidate.task?.projectId ?? null) !== sourceProjectId) {
      return false;
    }
    return true;
  });
}

/**
 * Optimistically remove one or more pending tool action requests from the
 * shared cache and track them as in-flight so concurrent refetches or rapid
 * clicks cannot flicker them back while the mutation is settling.
 *
 * Returns the claimed items (primary plus any non-in-flight cascade items), or
 * `null` if the primary item is already in-flight.
 */
export function beginOptimisticToolActionDecisions(
  queryClient: QueryClient,
  companyId: string,
  primaryItem: ToolActionRequestListItem,
  cascadeItems: readonly ToolActionRequestListItem[] = [],
): ToolActionRequestListItem[] | null {
  const ids = getInFlightActionRequestSet(queryClient, companyId, true)!;
  if (ids.has(primaryItem.request.id)) return null;
  const claimed: ToolActionRequestListItem[] = [primaryItem];
  const claimedIds = new Set<string>([primaryItem.request.id]);
  for (const candidate of cascadeItems) {
    const candidateId = candidate.request.id;
    if (claimedIds.has(candidateId) || ids.has(candidateId)) continue;
    claimed.push(candidate);
    claimedIds.add(candidateId);
  }
  for (const id of claimedIds) ids.add(id);
  bumpOptimisticActionRequestVersion(queryClient, companyId);
  const queryKey = queryKeys.tools.actionRequests(companyId, "pending");
  void queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<ToolActionRequestsResponse>(queryKey, (current) => {
    if (!current) return current;
    const filtered = current.actionRequests.filter((entry) => !claimedIds.has(entry.request.id));
    if (filtered.length === current.actionRequests.length) {
      return current;
    }
    return {
      ...current,
      actionRequests: filtered,
    };
  });
  return claimed;
}

/**
 * Settle an optimistic tool action decision (including any cascade-matched
 * items). On success, removes settled items from the pending cache and records
 * a tombstone until a post-settlement refetch completes; any `restoreItems`
 * (e.g. cascade siblings skipped by the server) are restored immediately.
 * On failure, restores only the failed items (without clobbering other
 * concurrent optimistic decisions).
 */
export function finishOptimisticToolActionDecisions(
  queryClient: QueryClient,
  companyId: string,
  items: readonly ToolActionRequestListItem[],
  outcome: "success" | "error",
  options?: { restoreItems?: readonly ToolActionRequestListItem[] },
): { remainingInFlight: number } {
  const byCompany = inFlightOptimisticActionRequests.get(queryClient);
  const ids = byCompany?.get(companyId);
  if (ids) {
    for (const item of items) {
      ids.delete(item.request.id);
    }
    if (ids.size === 0) {
      byCompany?.delete(companyId);
      if (byCompany?.size === 0) {
        inFlightOptimisticActionRequests.delete(queryClient);
      }
    }
  }
  const queryKey = queryKeys.tools.actionRequests(companyId, "pending");
  if (outcome === "success") {
    const restoreItems = options?.restoreItems ?? [];
    const restoreIds = new Set(restoreItems.map((item) => item.request.id));
    const settledIds = new Set<string>();
    const settledSeq = nextPendingActionRequestSeq();
    const tombstones = getSettledActionRequestMap(queryClient, companyId, true)!;
    for (const item of items) {
      if (restoreIds.has(item.request.id)) {
        tombstones.delete(item.request.id);
      } else {
        settledIds.add(item.request.id);
        tombstones.set(item.request.id, settledSeq);
      }
    }
    if (tombstones.size === 0) {
      settledOptimisticActionRequests.get(queryClient)?.delete(companyId);
    }
    if (settledIds.size > 0 || restoreItems.length > 0) {
      queryClient.setQueryData<ToolActionRequestsResponse>(queryKey, (current) => {
        if (!current && restoreItems.length === 0) return current;
        const existing = current?.actionRequests ?? [];
        const withoutSettled =
          settledIds.size > 0
            ? existing.filter((entry) => !settledIds.has(entry.request.id))
            : existing;
        if (restoreItems.length === 0) {
          if (withoutSettled.length === existing.length) return current;
          return {
            ...(current ?? {}),
            actionRequests: withoutSettled,
          };
        }
        const existingIds = new Set(withoutSettled.map((entry) => entry.request.id));
        const toRestore = restoreItems.filter((item) => !existingIds.has(item.request.id));
        if (toRestore.length === 0 && withoutSettled.length === existing.length) {
          return current ?? { actionRequests: withoutSettled };
        }
        const next = [...withoutSettled, ...toRestore].sort((a, b) => itemCreatedAtMs(b) - itemCreatedAtMs(a));
        return {
          ...(current ?? {}),
          actionRequests: next,
        };
      });
    }
  } else if (items.length > 0) {
    queryClient.setQueryData<ToolActionRequestsResponse>(queryKey, (current) => {
      const existing = current?.actionRequests ?? [];
      const existingIds = new Set(existing.map((entry) => entry.request.id));
      const toRestore = items.filter((item) => !existingIds.has(item.request.id));
      if (toRestore.length === 0) {
        return current ?? { actionRequests: existing };
      }
      const next = [...existing, ...toRestore].sort((a, b) => itemCreatedAtMs(b) - itemCreatedAtMs(a));
      return {
        ...(current ?? {}),
        actionRequests: next,
      };
    });
  }
  bumpOptimisticActionRequestVersion(queryClient, companyId);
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

export function pendingToolActionRequestsQueryOptions(
  companyId: string | null | undefined,
  queryClient?: QueryClient,
) {
  return queryOptions({
    queryKey: queryKeys.tools.actionRequests(companyId ?? "__none__", "pending"),
    queryFn: async ({ signal }) => {
      const fetchStartedSeq = nextPendingActionRequestSeq();
      const response = await toolsApi.listActionRequests(companyId!, "pending", { signal });
      if (queryClient && companyId) {
        pruneSettledActionRequestTombstones(queryClient, companyId, fetchStartedSeq);
      }
      return response;
    },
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
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!companyId) return () => {};
      return subscribeOptimisticActionRequestVersion(queryClient, companyId, onStoreChange);
    },
    [queryClient, companyId],
  );
  const getSnapshot = useCallback(
    () => getOptimisticActionRequestVersionSnapshot(queryClient, companyId),
    [queryClient, companyId],
  );
  const optimisticVersion = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const select = useCallback(
    (data: ToolActionRequestsResponse) => {
      void optimisticVersion;
      if (!companyId) return data;
      const inFlight = getInFlightActionRequestSet(queryClient, companyId);
      const tombstones = getSettledActionRequestMap(queryClient, companyId);
      const hasInFlight = Boolean(inFlight && inFlight.size > 0);
      const hasTombstones = Boolean(tombstones && tombstones.size > 0);
      if (!hasInFlight && !hasTombstones) return data;
      const filtered = data.actionRequests.filter(
        (entry) =>
          !(hasInFlight && inFlight!.has(entry.request.id)) &&
          !(hasTombstones && tombstones!.has(entry.request.id)),
      );
      return filtered.length === data.actionRequests.length
        ? data
        : { ...data, actionRequests: filtered };
    },
    [queryClient, companyId, optimisticVersion],
  );
  return useQuery({
    ...pendingToolActionRequestsQueryOptions(companyId, queryClient),
    select,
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
