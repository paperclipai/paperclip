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

export const PROJECT_DETAIL_STALE_TIME_MS = 30_000;

function normalizeProject(project: Project): Project {
  return Array.isArray(project.workspaces) ? project : { ...project, workspaces: [] };
}

function findCachedProjectFromList(
  queryClient: QueryClient,
  lookupCompanyId: string | undefined,
  routeProjectRef: string,
): { project: Project; dataUpdatedAt: number | undefined } | undefined {
  if (!lookupCompanyId || !routeProjectRef) return undefined;
  const slugMatches = new Map<string, { project: Project; dataUpdatedAt: number | undefined }>();
  for (const includeArchived of [true, false]) {
    const listKey = queryKeys.projects.list(lookupCompanyId, { includeArchived });
    const state = queryClient.getQueryState<Project[]>(listKey);
    const items = state?.data ?? [];
    for (const item of items) {
      if (!matchesProjectRef(item, lookupCompanyId, routeProjectRef)) continue;
      if (state?.isInvalidated) return undefined;
      if (item.id === routeProjectRef) {
        return { project: normalizeProject(item), dataUpdatedAt: state?.dataUpdatedAt };
      }
      if (!slugMatches.has(item.id)) {
        slugMatches.set(item.id, { project: normalizeProject(item), dataUpdatedAt: state?.dataUpdatedAt });
      }
      if (slugMatches.size > 1) return undefined;
    }
  }
  return slugMatches.size === 1 ? [...slugMatches.values()][0] : undefined;
}

function findCachedProjectPlaceholder(
  queryClient: QueryClient,
  previous: Project | undefined,
  lookupCompanyId: string | undefined,
  routeProjectRef: string,
): Project | undefined {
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
      if (item.id === routeProjectRef) return normalizeProject(item);
      if (!slugMatches.has(item.id)) slugMatches.set(item.id, item);
      if (slugMatches.size > 1) return undefined;
    }
  }
  return slugMatches.size === 1 ? normalizeProject([...slugMatches.values()][0]!) : undefined;
}

export function canFetchProjectDetail(
  projectRef: string,
  lookupCompanyId: string | undefined,
): boolean {
  return projectRef.length > 0 && (isUuidLike(projectRef) || Boolean(lookupCompanyId));
}

export function seedCreatedProjectCache(
  queryClient: QueryClient,
  companyId: string,
  project: Project,
): void {
  const normalized = normalizeProject(project);
  const routeRef = projectRouteRef(normalized);
  queryClient.setQueryData([...queryKeys.projects.detail(routeRef), companyId], normalized);
  if (routeRef !== normalized.id) {
    queryClient.setQueryData([...queryKeys.projects.detail(normalized.id), companyId], normalized);
  }
  for (const includeArchived of [true, false]) {
    queryClient.setQueryData<Project[]>(
      queryKeys.projects.list(companyId, { includeArchived }),
      (existing) => {
        if (!existing) return existing;
        const index = existing.findIndex((item) => item.id === normalized.id);
        if (index === -1) return [...existing, normalized];
        const next = existing.slice();
        next[index] = normalized;
        return next;
      },
    );
  }
}

export function projectDetailQueryOptions(
  queryClient: QueryClient,
  projectRef: string,
  lookupCompanyId: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const cachedFromList = findCachedProjectFromList(queryClient, lookupCompanyId, projectRef);
  return queryOptions({
    queryKey: [...queryKeys.projects.detail(projectRef), lookupCompanyId ?? null],
    queryFn: () => projectsApi.get(projectRef, lookupCompanyId),
    enabled: (opts.enabled ?? true) && canFetchProjectDetail(projectRef, lookupCompanyId),
    staleTime: PROJECT_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    ...(cachedFromList
      ? {
          initialData: cachedFromList.project,
          initialDataUpdatedAt: cachedFromList.dataUpdatedAt,
        }
      : {}),
    // Seed from projects.list cache when it resolves mid-flight on cold loads,
    // and preserve current project across URL canonicalization without crossing companies.
    placeholderData: (previous) =>
      findCachedProjectPlaceholder(queryClient, previous, lookupCompanyId, projectRef),
  });
}
