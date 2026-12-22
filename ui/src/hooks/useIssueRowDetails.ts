import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import {
  isDispatchingVisibleRowDetailInvalidation,
  subscribeVisibleRowDetailInvalidations,
} from "../lib/visible-row-details-invalidation";

/** Enrich visible rows without replacing the index that owns membership and order. */
export function mergeIssueRowDetails(issue: Issue, details: Issue | undefined): Issue {
  if (!details || details.id !== issue.id || details.companyId !== issue.companyId
    || new Date(details.updatedAt).getTime() < new Date(issue.updatedAt).getTime()) return issue;
  return {
    ...issue,
    blockerAttention: details.blockerAttention,
    reviewAttention: details.reviewAttention,
    activeRecoveryAction: details.activeRecoveryAction,
    interruption: details.interruption,
    successfulRunHandoff: details.successfulRunHandoff,
    scheduledRetry: details.scheduledRetry,
  };
}

/** Return the subset of visible row ids missing fresh row details. */
export function selectStaleIssueRowDetailIds(
  visibleIds: readonly string[],
  issueVersions: ReadonlyMap<string, number>,
  savedRows: ReadonlyMap<string, Issue> | undefined,
  attemptedVersions: ReadonlyMap<string, number> | undefined,
): string[] {
  const stale: string[] = [];
  for (const id of visibleIds) {
    const savedRow = savedRows?.get(id);
    const issueVersion = issueVersions.get(id);
    const attemptedVersion = attemptedVersions?.get(id);
    if (!savedRow) {
      if (attemptedVersion === undefined || (issueVersion !== undefined && issueVersion > attemptedVersion)) {
        stale.push(id);
      }
      continue;
    }
    const savedVersion = new Date(savedRow.updatedAt).getTime();
    const watermark = Math.max(savedVersion, attemptedVersion ?? -Infinity);
    if (issueVersion !== undefined && issueVersion > watermark) {
      stale.push(id);
    }
  }
  return stale;
}

function mergeRowsIntoStore(
  rows: ReadonlyMap<string, Issue>,
  incoming: readonly Issue[],
  forceReplace: boolean,
): Map<string, Issue> {
  let next: Map<string, Issue> | null = null;
  for (const issue of incoming) {
    const previous = (next ?? rows).get(issue.id);
    if (previous === issue) continue;
    if (!previous || forceReplace || new Date(issue.updatedAt).getTime() >= new Date(previous.updatedAt).getTime()) {
      next ??= new Map(rows);
      next.set(issue.id, issue);
    }
  }
  return next ?? (rows as Map<string, Issue>);
}

const ROW_VISIBILITY_DEBOUNCE_MS = 65;

export function useIssueRowDetails(
  companyId: string | null | undefined,
  root: RefObject<HTMLElement | null>,
  rowIdentity: string,
  enabled: boolean,
  issues: readonly Issue[],
) {
  const queryClient = useQueryClient();
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const [forcedRefreshIds, setForcedRefreshIds] = useState<string[]>([]);
  const [storeRevision, setStoreRevision] = useState(0);
  const storeRef = useRef<{ companyId: string; rows: Map<string, Issue>; attempted: Map<string, number> }>({
    companyId: "",
    rows: new Map(),
    attempted: new Map(),
  });
  const activeCompanyIdRef = useRef<string | null | undefined>(companyId);
  activeCompanyIdRef.current = companyId;
  const visibleIdsRef = useRef<string[]>(visibleIds);
  visibleIdsRef.current = visibleIds;
  const forcedRefreshIdsRef = useRef<ReadonlySet<string>>(new Set());
  forcedRefreshIdsRef.current = new Set(forcedRefreshIds);
  const forceFullRef = useRef(false);
  const lastTriggeredFetchKeyRef = useRef("");
  const syncRowsRef = useRef<(() => void) | null>(null);

  if (companyId && storeRef.current.companyId !== companyId) {
    storeRef.current = { companyId, rows: new Map(), attempted: new Map() };
    lastTriggeredFetchKeyRef.current = "";
  }

  useEffect(() => {
    setForcedRefreshIds([]);
  }, [companyId]);

  useEffect(() => {
    const element = root.current;
    if (!enabled || !element) {
      syncRowsRef.current = null;
      setVisibleIds([]);
      return;
    }
    const selector = "[data-issue-row-details]";
    const observed = new Set<HTMLElement>();
    const visible = new Set<HTMLElement>();
    let publishFrame: number | null = null;
    let publishTimer: ReturnType<typeof setTimeout> | null = null;
    let hasPublished = false;
    const flushPublish = () => {
      publishFrame = null;
      publishTimer = null;
      const next = [...new Set([...visible].map((node) => node.dataset.issueRowDetails!))].sort().slice(0, 50);
      if (next.length > 0) hasPublished = true;
      setVisibleIds((previous) => (previous.join(",") === next.join(",") ? previous : next));
    };
    const schedulePublish = () => {
      if (!hasPublished) {
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          if (publishFrame !== null) return;
          publishFrame = window.requestAnimationFrame(flushPublish);
        } else {
          flushPublish();
        }
        return;
      }
      if (publishFrame !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(publishFrame);
        publishFrame = null;
      }
      if (publishTimer !== null) clearTimeout(publishTimer);
      publishTimer = setTimeout(flushPublish, ROW_VISIBILITY_DEBOUNCE_MS);
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (!observed.has(node)) continue;
        if (entry.isIntersecting) visible.add(node);
        else visible.delete(node);
      }
      schedulePublish();
    });
    const syncRows = () => {
      const nodes = new Set(element.querySelectorAll<HTMLElement>(selector));
      let removedVisible = false;
      for (const node of observed) {
        if (!nodes.has(node)) {
          observer?.unobserve(node);
          observed.delete(node);
          if (visible.delete(node)) removedVisible = true;
        }
      }
      for (const node of nodes) {
        if (!observed.has(node)) {
          observed.add(node);
          observer?.observe(node);
        }
      }
      if (!observer) {
        visible.clear();
        for (const node of [...nodes].filter((node) => !node.closest("[hidden]")).slice(0, 50)) visible.add(node);
        schedulePublish();
      } else if (observed.size === 0 || removedVisible) {
        // Avoid flashing visibleIds to [] while waiting for IntersectionObserver
        // to deliver its initial callback for newly observed rows.
        schedulePublish();
      }
    };
    syncRowsRef.current = syncRows;
    syncRows();
    // Board pagination and collapsed lanes can mount rows without changing the
    // collection. Observe only added/removed row markers, not badge/text updates.
    const mutations = new MutationObserver((records) => {
      if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some((node) =>
        node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
      ))) syncRows();
    });
    mutations.observe(element, { childList: true, subtree: true });
    return () => {
      syncRowsRef.current = null;
      if (publishFrame !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(publishFrame);
        publishFrame = null;
      }
      if (publishTimer !== null) {
        clearTimeout(publishTimer);
        publishTimer = null;
      }
      observer?.disconnect();
      mutations.disconnect();
    };
  }, [companyId, root, enabled]);

  // Re-scan row markers when list identity changes without tearing down
  // IntersectionObserver or clearing currently intersecting rows.
  useEffect(() => {
    syncRowsRef.current?.();
  }, [rowIdentity]);

  // Listen for explicit invalidations (e.g. LiveUpdatesProvider diagnostic/recovery
  // events or reconnects) so already-cached visible rows still refresh even while
  // the fetch query is idle (`fetchIds.length === 0`) or after prior batch queries
  // have been garbage-collected past `gcTime`.
  useEffect(() => {
    if (!enabled || !companyId) return;
    const prefix = [...queryKeys.issues.list(companyId), "visible-row-details"] as const;
    const queueForcedRefresh = (affected: readonly string[]) => {
      if (affected.length === 0) return;
      setForcedRefreshIds((previous) => {
        const merged = new Set(previous);
        let changed = false;
        for (const id of affected) {
          if (!merged.has(id)) {
            merged.add(id);
            changed = true;
          }
        }
        return changed ? [...merged].sort() : previous;
      });
    };
    const unsubscribeDirect = subscribeVisibleRowDetailInvalidations(queryClient, (targetCompanyId, issueId) => {
      if (targetCompanyId !== companyId) return;
      const currentVisible = visibleIdsRef.current;
      if (currentVisible.length === 0) return;
      if (issueId) {
        if (currentVisible.includes(issueId)) queueForcedRefresh([issueId]);
        return;
      }
      queueForcedRefresh(currentVisible);
    });
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (isDispatchingVisibleRowDetailInvalidation()) return;
      if (event.type !== "updated" || event.action.type !== "invalidate") return;
      const key = event.query.queryKey;
      if (key.length < 4 || key[0] !== prefix[0] || key[1] !== prefix[1] || key[2] !== prefix[2]) return;
      const currentVisible = visibleIdsRef.current;
      if (currentVisible.length === 0) return;
      const keyIds = Array.isArray(key[3]) ? (key[3] as readonly string[]) : null;
      const affected = keyIds && keyIds.length > 0
        ? currentVisible.filter((id) => keyIds.includes(id))
        : currentVisible;
      queueForcedRefresh(affected);
    });
    return () => {
      unsubscribeDirect();
      unsubscribeCache();
    };
  }, [companyId, enabled, queryClient]);

  const versions = useMemo(() => {
    const map = new Map<string, number>();
    for (const issue of issues) {
      map.set(issue.id, Math.max(map.get(issue.id) ?? 0, new Date(issue.updatedAt).getTime()));
    }
    return map;
  }, [issues]);

  const versionsRef = useRef(versions);
  versionsRef.current = versions;

  const storeRowsForCompany = useMemo(() => {
    void storeRevision;
    return storeRef.current.companyId === companyId ? storeRef.current.rows : undefined;
  }, [companyId, storeRevision]);

  const attemptedVersionsForCompany = storeRef.current.companyId === companyId
    ? storeRef.current.attempted
    : undefined;

  const staleIds = useMemo(
    () => selectStaleIssueRowDetailIds(visibleIds, versions, storeRowsForCompany, attemptedVersionsForCompany),
    [visibleIds, versions, storeRowsForCompany, attemptedVersionsForCompany],
  );

  const fetchIds = useMemo(() => {
    if (forcedRefreshIds.length === 0) return staleIds;
    const visibleSet = new Set(visibleIds);
    const merged = new Set(staleIds);
    for (const id of forcedRefreshIds) {
      if (visibleSet.has(id)) merged.add(id);
    }
    return [...merged].sort();
  }, [forcedRefreshIds, staleIds, visibleIds]);

  const queryKey = useMemo(
    () => [...queryKeys.issues.list(companyId ?? "__disabled__"), "visible-row-details", fetchIds] as const,
    [companyId, fetchIds],
  );

  const { data, error, isFetching, refetch } = useQuery({
    queryKey,
    queryFn: async ({ signal, queryKey: activeKey }) => {
      const targetCompanyId = companyId!;
      const targetFetchIds = activeKey[3] as readonly string[];
      const currentVersions = versionsRef.current;
      const store = storeRef.current.companyId === targetCompanyId ? storeRef.current : undefined;
      const forcedSet = forcedRefreshIdsRef.current;
      const forceFull = forceFullRef.current
        || queryClient.getQueryState(activeKey)?.isInvalidated === true
        || targetFetchIds.some((id) => forcedSet.has(id));
      forceFullRef.current = false;

      const idsToFetch = forceFull
        ? [...targetFetchIds]
        : selectStaleIssueRowDetailIds(targetFetchIds, currentVersions, store?.rows, store?.attempted);

      if (idsToFetch.length === 0) {
        return targetFetchIds
          .map((id) => store?.rows.get(id))
          .filter((row): row is Issue => row !== undefined);
      }

      const requestedVersions = new Map<string, number>();
      for (const id of idsToFetch) {
        requestedVersions.set(id, currentVersions.get(id) ?? 0);
      }

      const fetched = await issuesApi.listCompact(targetCompanyId, {
        ids: idsToFetch, projection: "rows", includeRoutineExecutions: true, limit: 50,
      }, { signal });

      if (activeCompanyIdRef.current === targetCompanyId) {
        if (storeRef.current.companyId !== targetCompanyId) {
          storeRef.current = { companyId: targetCompanyId, rows: new Map(), attempted: new Map() };
        }
        for (const [id, version] of requestedVersions) {
          const previousAttempt = storeRef.current.attempted.get(id);
          storeRef.current.attempted.set(id, Math.max(previousAttempt ?? -Infinity, version));
        }
        const nextRows = mergeRowsIntoStore(storeRef.current.rows, fetched as Issue[], forceFull);
        storeRef.current.rows = nextRows;
        setStoreRevision((revision) => revision + 1);
        const fetchedIds = new Set(idsToFetch);
        setForcedRefreshIds((previous) => {
          if (previous.length === 0) return previous;
          const remaining = previous.filter((id) => !fetchedIds.has(id));
          return remaining.length === previous.length ? previous : remaining;
        });
      }

      const merged = activeCompanyIdRef.current === targetCompanyId
        ? storeRef.current.rows
        : new Map((fetched as Issue[]).map((issue) => [issue.id, issue]));
      return targetFetchIds
        .map((id) => merged.get(id))
        .filter((row): row is Issue => row !== undefined);
    },
    enabled: enabled && !!companyId && fetchIds.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Hydrate the single row store from cached query data (e.g. remount within staleTime).
  useEffect(() => {
    if (!companyId || !data?.length) return;
    if (storeRef.current.companyId !== companyId) {
      storeRef.current = { companyId, rows: new Map(), attempted: new Map() };
    }
    const nextRows = mergeRowsIntoStore(storeRef.current.rows, data as Issue[], false);
    if (nextRows !== storeRef.current.rows) {
      storeRef.current.rows = nextRows;
      setStoreRevision((revision) => revision + 1);
    }
  }, [companyId, data]);

  const currentRows = useMemo(() => {
    if (storeRowsForCompany?.size) return storeRowsForCompany;
    if (companyId && data?.length) {
      return new Map((data as Issue[]).map((issue) => [issue.id, issue]));
    }
    return storeRowsForCompany;
  }, [companyId, data, storeRowsForCompany]);

  const fetchKey = useMemo(() => {
    const forcedSet = new Set(forcedRefreshIds);
    return fetchIds.map((id) => `${id}:${versions.get(id) ?? 0}:${forcedSet.has(id) ? "f" : "s"}`).join(",");
  }, [fetchIds, forcedRefreshIds, versions]);

  useEffect(() => {
    if (!enabled || !companyId || fetchIds.length === 0 || !fetchKey) {
      lastTriggeredFetchKeyRef.current = "";
      return;
    }
    if (isFetching) return;
    const state = queryClient.getQueryState(queryKey);
    if (!state || state.status === "pending" || state.fetchStatus === "fetching") return;
    if (lastTriggeredFetchKeyRef.current === fetchKey) return;
    lastTriggeredFetchKeyRef.current = fetchKey;
    void refetch();
  }, [companyId, enabled, fetchIds.length, fetchKey, isFetching, queryClient, queryKey, refetch]);

  const retry = useCallback(() => {
    forceFullRef.current = true;
    lastTriggeredFetchKeyRef.current = "";
    if (companyId && storeRef.current.companyId === companyId) {
      storeRef.current.attempted.clear();
    }
    if (fetchIds.length === 0 && visibleIdsRef.current.length > 0) {
      setForcedRefreshIds([...visibleIdsRef.current]);
      return Promise.resolve();
    }
    return refetch();
  }, [companyId, fetchIds.length, refetch]);

  const enrichIssueRow = useMemo(() => (issue: Issue) => mergeIssueRowDetails(
    issue, currentRows?.get(issue.id),
  ), [currentRows]);
  return { enrichIssueRow, error, retry };
}
