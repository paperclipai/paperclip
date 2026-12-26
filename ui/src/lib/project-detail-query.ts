import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { isUuidLike, type Project } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { queryKeys } from "@/lib/queryKeys";
import { projectRouteRef } from "@/lib/utils";

function matchesProjectRef(
  project: Project,
  lookupCompanyId: string | undefined,
  routeProjectRef: string,
): boolean {
  if (!routeProjectRef || (lookupCompanyId && project.companyId !== lookupCompanyId)) return false;
  if (!lookupCompanyId && !isUuidLike(routeProjectRef)) return false;
  return project.id === routeProjectRef || projectRouteRef(project) === routeProjectRef;
}

function findCachedProjectPlaceholder(
  queryClient: QueryClient,
  previous: Project | undefined,
  lookupCompanyId: string | undefined,
  routeProjectRef: string,
): Project | undefined {
  const normalize = (p: Project) => (Array.isArray(p.workspaces) ? p : { ...p, workspaces: [] });
  if (previous && previous.id === routeProjectRef && matchesProjectRef(previous, lookupCompanyId, routeProjectRef)) {
    return previous;
  }
  if (!lookupCompanyId) return undefined;
  const slugMatches = new Map<string, Project>();
  if (previous && matchesProjectRef(previous, lookupCompanyId, routeProjectRef)) {
    slugMatches.set(previous.id, previous);
  }
  for (const includeArchived of [true, false]) {
    for (const item of queryClient.getQueryData<Project[]>(queryKeys.projects.list(lookupCompanyId, { includeArchived })) ?? []) {
      if (!matchesProjectRef(item, lookupCompanyId, routeProjectRef)) continue;
      if (item.id === routeProjectRef) return normalize(item);
      if (!slugMatches.has(item.id)) slugMatches.set(item.id, item);
      if (slugMatches.size > 1) return undefined;
    }
  }
  return slugMatches.size === 1 ? normalize([...slugMatches.values()][0]!) : undefined;
}

export function canFetchProjectDetail(
  projectRef: string,
  lookupCompanyId: string | undefined,
): boolean {
  return projectRef.length > 0 && (isUuidLike(projectRef) || Boolean(lookupCompanyId));
}

export function projectDetailQueryOptions(
  queryClient: QueryClient,
  projectRef: string,
  lookupCompanyId: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  return queryOptions({
    queryKey: [...queryKeys.projects.detail(projectRef), lookupCompanyId ?? null],
    queryFn: () => projectsApi.get(projectRef, lookupCompanyId),
    enabled: (opts.enabled ?? true) && canFetchProjectDetail(projectRef, lookupCompanyId),
    // Seed from projects.list cache on navigation from /projects or sidebar, and
    // preserve current project across URL canonicalization without crossing companies.
    placeholderData: (previous) =>
      findCachedProjectPlaceholder(queryClient, previous, lookupCompanyId, projectRef),
  });
}
