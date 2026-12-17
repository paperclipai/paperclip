import { useQueryView } from "../components/QueryView";
import { loadIssueHierarchyChildren } from "../lib/issue-hierarchy-context";
import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

export function useIssueHierarchyContext(companyId: string | null, matches: Issue[], collapsedParents: string[], enabled: boolean, rowBudget: number) {
  const parents = [...new Set(matches.map((issue) => issue.parentId).filter((id): id is string => Boolean(id)))].sort();
  const matchIds = [...new Set(matches.map((issue) => issue.id))].sort();
  const collapsedParentIds = [...new Set(collapsedParents)].sort();
  const ancestors = useQuery<Issue[]>({
    queryKey: [...queryKeys.issues.list(companyId ?? "__unscoped__"), "hierarchy-index-ancestors", parents],
    enabled: enabled && Boolean(companyId) && parents.length > 0,
    staleTime: 30_000,
    placeholderData: (previous) => previous?.filter((issue) => issue.companyId === companyId),
    queryFn: async ({ signal }) => {
      const rows: Issue[] = [];
      const visited = new Set<string>();
      let frontier = parents;
      while (frontier.length > 0) {
        if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
        const next: string[] = [];
        for (let offset = 0; offset < frontier.length; offset += 100) {
          if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
          const ids = frontier.slice(offset, offset + 100);
          ids.forEach((id) => visited.add(id));
          const batch = await issuesApi.listCompact(companyId!, { ids, projection: "index", limit: 100, includeRoutineExecutions: true }, { signal });
          if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
          for (const issue of batch) {
            if (issue.companyId !== companyId) continue;
            rows.push(issue as Issue);
            if (issue.parentId && !visited.has(issue.parentId)) next.push(issue.parentId);
          }
        }
        frontier = [...new Set(next)].filter((id) => !visited.has(id));
      }
      return rows;
    },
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
      }, { signal: options?.signal ?? signal }) as Issue[],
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
