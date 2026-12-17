import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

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

export function useIssueRowDetails(
  companyId: string | null | undefined,
  root: RefObject<HTMLElement | null>,
  rowIdentity: string,
  enabled: boolean,
  issues: readonly Issue[],
) {
  const queryClient = useQueryClient();
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const [storeRevision, setStoreRevision] = useState(0);
  const storeRef = useRef<{ companyId: string; rows: Map<string, Issue>; attempted: Map<string, number> }>({
    companyId: "",
    rows: new Map(),
    attempted: new Map(),
  });
  const activeCompanyIdRef = useRef<string | null | undefined>(companyId);
  activeCompanyIdRef.current = companyId;
  const forceFullRef = useRef(false);
  const lastTriggeredStaleKeyRef = useRef("");
  const syncRowsRef = useRef<(() => void) | null>(null);

  if (companyId && storeRef.current.companyId !== companyId) {
    storeRef.current = { companyId, rows: new Map(), attempted: new Map() };
    lastTriggeredStaleKeyRef.current = "";
  }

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
    const flushPublish = () => {
      publishFrame = null;
      const next = [...new Set([...visible].map((node) => node.dataset.issueRowDetails!))].sort().slice(0, 50);
      setVisibleIds((previous) => (previous.join(",") === next.join(",") ? previous : next));
    };
    const schedulePublish = () => {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        if (publishFrame !== null) return;
        publishFrame = window.requestAnimationFrame(flushPublish);
      } else {
        flushPublish();
      }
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
      observer?.disconnect();
      mutations.disconnect();
    };
  }, [companyId, root, enabled]);

  // Re-scan row markers when list identity changes without tearing down
  // IntersectionObserver or clearing currently intersecting rows.
  useEffect(() => {
    syncRowsRef.current?.();
  }, [rowIdentity]);

  const versions = useMemo(() => {
    const map = new Map<string, number>();
    for (const issue of issues) {
      map.set(issue.id, Math.max(map.get(issue.id) ?? 0, new Date(issue.updatedAt).getTime()));
    }
    return map;
  }, [issues]);

  const versionsRef = useRef(versions);
  versionsRef.current = versions;

  const queryKey = useMemo(
    () => [...queryKeys.issues.list(companyId ?? "__disabled__"), "visible-row-details", visibleIds] as const,
    [companyId, visibleIds],
  );

  const { data, error, isFetching, refetch } = useQuery({
    queryKey,
    queryFn: async ({ signal, queryKey: activeKey }) => {
      const targetCompanyId = companyId!;
      const targetVisibleIds = activeKey[3] as readonly string[];
      const currentVersions = versionsRef.current;
      const store = storeRef.current.companyId === targetCompanyId ? storeRef.current : undefined;
      const forceFull = forceFullRef.current || queryClient.getQueryState(activeKey)?.isInvalidated === true;
      forceFullRef.current = false;

      const idsToFetch = forceFull
        ? [...targetVisibleIds]
        : selectStaleIssueRowDetailIds(targetVisibleIds, currentVersions, store?.rows, store?.attempted);

      if (idsToFetch.length === 0) {
        return targetVisibleIds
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
        storeRef.current.rows = mergeRowsIntoStore(storeRef.current.rows, fetched as Issue[], forceFull);
      }

      const merged = activeCompanyIdRef.current === targetCompanyId
        ? storeRef.current.rows
        : new Map((fetched as Issue[]).map((issue) => [issue.id, issue]));
      return targetVisibleIds
        .map((id) => merged.get(id))
        .filter((row): row is Issue => row !== undefined);
    },
    enabled: enabled && !!companyId && visibleIds.length > 0,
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
    void storeRevision;
    const rows = storeRef.current.companyId === companyId ? storeRef.current.rows : undefined;
    if (rows?.size) return rows;
    if (companyId && data?.length) {
      return new Map((data as Issue[]).map((issue) => [issue.id, issue]));
    }
    return rows;
  }, [companyId, data, storeRevision]);

  const attemptedVersionsForCompany = storeRef.current.companyId === companyId
    ? storeRef.current.attempted
    : undefined;
  const staleIds = useMemo(
    () => selectStaleIssueRowDetailIds(visibleIds, versions, currentRows, attemptedVersionsForCompany),
    [visibleIds, versions, currentRows, attemptedVersionsForCompany],
  );
  const staleKey = useMemo(
    () => staleIds.map((id) => `${id}:${versions.get(id) ?? 0}`).join(","),
    [staleIds, versions],
  );

  useEffect(() => {
    if (!enabled || !companyId || visibleIds.length === 0 || !staleKey) {
      lastTriggeredStaleKeyRef.current = "";
      return;
    }
    if (isFetching) return;
    const state = queryClient.getQueryState(queryKey);
    if (!state || state.status === "pending" || state.fetchStatus === "fetching") return;
    if (lastTriggeredStaleKeyRef.current === staleKey) return;
    lastTriggeredStaleKeyRef.current = staleKey;
    void refetch();
  }, [companyId, enabled, isFetching, queryClient, queryKey, refetch, staleKey, visibleIds.length]);

  const retry = useCallback(() => {
    forceFullRef.current = true;
    lastTriggeredStaleKeyRef.current = "";
    if (companyId && storeRef.current.companyId === companyId) {
      storeRef.current.attempted.clear();
    }
    return refetch();
  }, [companyId, refetch]);

  const enrichIssueRow = useMemo(() => (issue: Issue) => mergeIssueRowDetails(
    issue, currentRows?.get(issue.id),
  ), [currentRows]);
  return { enrichIssueRow, error, retry };
}
