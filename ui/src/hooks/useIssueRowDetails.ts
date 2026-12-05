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

export function useIssueRowDetails(
  companyId: string | null | undefined,
  root: RefObject<HTMLElement | null>,
  rowIdentity: string,
  enabled: boolean,
  issues: readonly Issue[],
) {
  const queryClient = useQueryClient();
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const [saved, setSaved] = useState<{ companyId: string; rows: Map<string, Issue> } | null>(null);
  const savedRef = useRef<{ companyId: string; rows: Map<string, Issue> } | null>(null);
  const attemptedRef = useRef<{ companyId: string; versions: Map<string, number> }>({
    companyId: "",
    versions: new Map(),
  });
  const activeCompanyIdRef = useRef<string | null | undefined>(companyId);
  activeCompanyIdRef.current = companyId;
  const forceFullRef = useRef(false);
  const lastTriggeredStaleKeyRef = useRef("");
  const syncRowsRef = useRef<(() => void) | null>(null);

  if (companyId && attemptedRef.current.companyId !== companyId) {
    attemptedRef.current = { companyId, versions: new Map() };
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
      const currentSaved = savedRef.current?.companyId === targetCompanyId ? savedRef.current.rows : undefined;
      const currentAttempted = attemptedRef.current.companyId === targetCompanyId ? attemptedRef.current.versions : undefined;
      const forceFull = forceFullRef.current || queryClient.getQueryState(activeKey)?.isInvalidated === true;
      forceFullRef.current = false;

      const idsToFetch = forceFull
        ? [...targetVisibleIds]
        : selectStaleIssueRowDetailIds(targetVisibleIds, currentVersions, currentSaved, currentAttempted);

      if (idsToFetch.length === 0) {
        return targetVisibleIds
          .map((id) => currentSaved?.get(id))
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
        if (attemptedRef.current.companyId !== targetCompanyId) {
          attemptedRef.current = { companyId: targetCompanyId, versions: new Map() };
        }
        for (const [id, version] of requestedVersions) {
          const previousAttempt = attemptedRef.current.versions.get(id);
          attemptedRef.current.versions.set(id, Math.max(previousAttempt ?? -Infinity, version));
        }
      }

      const nextRows = new Map(currentSaved ?? []);
      for (const issue of fetched as Issue[]) {
        const previousRow = nextRows.get(issue.id);
        if (!previousRow || forceFull || new Date(issue.updatedAt).getTime() >= new Date(previousRow.updatedAt).getTime()) {
          nextRows.set(issue.id, issue);
        }
      }
      if (activeCompanyIdRef.current === targetCompanyId) {
        savedRef.current = { companyId: targetCompanyId, rows: nextRows };
      }

      const visibleRows: Issue[] = [];
      for (const id of targetVisibleIds) {
        const row = nextRows.get(id);
        if (row) visibleRows.push(row);
      }
      return visibleRows;
    },
    enabled: enabled && !!companyId && visibleIds.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!companyId || !data) return;
    const rows = new Map(savedRef.current?.companyId === companyId ? savedRef.current.rows : []);
    for (const issue of data) {
      const previousRow = rows.get(issue.id);
      if (!previousRow || new Date(issue.updatedAt).getTime() >= new Date(previousRow.updatedAt).getTime()) {
        rows.set(issue.id, issue as Issue);
      }
    }
    const next = { companyId, rows };
    savedRef.current = next;
    setSaved(next);
  }, [companyId, data]);

  const effectiveSavedRows = useMemo(() => {
    const base = saved && saved.companyId === companyId ? saved.rows : undefined;
    if (!companyId || !data?.length) return base;
    if (base && data.every((issue) => {
      const existing = base.get(issue.id);
      return existing && new Date(existing.updatedAt).getTime() >= new Date(issue.updatedAt).getTime();
    })) {
      return base;
    }
    const merged = new Map(base ?? []);
    for (const issue of data) {
      const existing = merged.get(issue.id);
      if (!existing || new Date(issue.updatedAt).getTime() >= new Date(existing.updatedAt).getTime()) {
        merged.set(issue.id, issue as Issue);
      }
    }
    return merged;
  }, [companyId, data, saved]);

  const attemptedVersionsForCompany = attemptedRef.current.companyId === companyId
    ? attemptedRef.current.versions
    : undefined;
  const staleIds = useMemo(
    () => selectStaleIssueRowDetailIds(visibleIds, versions, effectiveSavedRows, attemptedVersionsForCompany),
    [visibleIds, versions, effectiveSavedRows, attemptedVersionsForCompany],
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
    if (companyId && attemptedRef.current.companyId === companyId) {
      attemptedRef.current.versions.clear();
    }
    return refetch();
  }, [companyId, refetch]);

  const enrichIssueRow = useMemo(() => (issue: Issue) => mergeIssueRowDetails(
    issue, effectiveSavedRows?.get(issue.id),
  ), [effectiveSavedRows]);
  return { enrichIssueRow, error, retry };
}
