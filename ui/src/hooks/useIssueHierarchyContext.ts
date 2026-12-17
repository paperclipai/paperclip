import { useMemo } from "react";
import { useQueryView } from "../components/QueryView";
import { loadIssueHierarchyAncestors, loadIssueHierarchyChildren } from "../lib/issue-hierarchy-context";
import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

export function useIssueHierarchyContext(companyId: string | null, matches: Issue[], collapsedParents: string[], enabled: boolean, rowBudget: number) {
  const { parents, matchIds } = useMemo(() => {
    const parentSet = new Set<string>();
    const idSet = new Set<string>();
    for (const issue of matches) {
      idSet.add(issue.id);
      if (issue.parentId) parentSet.add(issue.parentId);
    }
    return {
      parents: [...parentSet].sort(),
      matchIds: [...idSet].sort(),
    };
  }, [matches]);
  const collapsedParentIds = useMemo(
    () => [...new Set(collapsedParents)].sort(),
    [collapsedParents],
  );
  const ancestors = useQuery<Issue[]>({
    queryKey: [...queryKeys.issues.list(companyId ?? "__unscoped__"), "hierarchy-index-ancestors", parents],
    enabled: enabled && Boolean(companyId) && parents.length > 0,
    staleTime: 30_000,
    placeholderData: (previous) => previous?.filter((issue) => issue.companyId === companyId),
    queryFn: ({ signal }) => loadIssueHierarchyAncestors(
      companyId!,
      parents,
      async (ids, options) => await issuesApi.listCompact(companyId!, {
        ids, projection: "index", limit: 100, includeRoutineExecutions: true,
      }, options) as Issue[],
      { signal },
    ),
  });
  const children = useQuery<Awaited<ReturnType<typeof loadIssueHierarchyChildren>>>({
    queryKey: [...queryKeys.issues.list(companyId ?? "__unscoped__"), "hierarchy-index-children", matchIds, collapsedParentIds, rowBudget],
    enabled: enabled && Boolean(companyId) && matchIds.length > 0,
    staleTime: 30_000,
    placeholderData: (previous) => previous ? {
      ...previous, issues: previous.issues.filter((issue) => issue.companyId === companyId),
    } : undefined,
    queryFn: ({ signal }) => loadIssueHierarchyChildren(
      companyId!,
      matches,
      collapsedParentIds,
      rowBudget,
      async (parentIds, limit, offset, oneChildPerParent, options) => await issuesApi.listCompact(companyId!, {
        parentIds, oneChildPerParent, projection: "index", limit, offset, includeRoutineExecutions: true,
      }, options) as Issue[],
      { signal },
    ),
  });
  const ancestorsView = useQueryView(ancestors);
  const childrenView = useQueryView(children);
  return {
    issues: [...(ancestorsView.kind === "error" ? [] : ancestors.data ?? []), ...(childrenView.kind === "error" ? [] : children.data?.issues ?? [])],
    hasMore: children.data?.hasMore ?? false,
    isLoading: ancestors.isLoading || children.isLoading || ancestorsView.kind === "reconnecting" || childrenView.kind === "reconnecting",
    isFetching: ancestors.isFetching || children.isFetching,
    error: (ancestorsView.kind === "error" ? ancestors.error : null) ?? (childrenView.kind === "error" ? children.error : null),
    refetch: () => { ancestorsView.retry(); childrenView.retry(); },
  };
}
