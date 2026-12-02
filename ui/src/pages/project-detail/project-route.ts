import type { QueryClient } from "@tanstack/react-query";
import type { NavigateFunction } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { projectRouteRef } from "@/lib/utils";

type RoutableProject = { id: string; urlKey?: string | null; name?: string | null };

/**
 * Project detail URLs use a name-derived key, so a rename can invalidate the
 * reference currently in the URL. Refetching the old reference would 404 with
 * "Project not found". Instead, seed the cache under the new reference, drop
 * the stale queries, and replace the URL with the new canonical reference,
 * keeping the current tab path and query string. UUID routes keep resolving
 * after a rename, so they are left alone. Returns true when a redirect happened.
 */
export function syncProjectRouteAfterRename<T extends RoutableProject>(
  queryClient: QueryClient,
  navigate: NavigateFunction,
  options: {
    routeProjectRef: string;
    lookupCompanyId: string | null | undefined;
    pathname: string;
    search: string;
    updated: T;
  },
): boolean {
  const { routeProjectRef, lookupCompanyId, pathname, search, updated } = options;
  const nextRef = projectRouteRef(updated);
  if (!routeProjectRef || routeProjectRef === updated.id || routeProjectRef === nextRef) return false;

  const segments = pathname.split("/").filter(Boolean);
  const projectsIdx = segments.indexOf("projects");
  const tail = projectsIdx !== -1 && segments[projectsIdx + 1] === routeProjectRef
    ? segments.slice(projectsIdx + 2)
    : [];

  queryClient.setQueryData([...queryKeys.projects.detail(nextRef), lookupCompanyId ?? null], updated);
  queryClient.removeQueries({ queryKey: queryKeys.projects.detail(routeProjectRef) });
  const tailPath = tail.length > 0 ? `/${tail.join("/")}` : "";
  navigate(`/projects/${nextRef}${tailPath}${search}`, { replace: true });
  return true;
}

/**
 * Orders every save issued from one project detail page (title, configuration
 * fields, archive toggle). Responses can arrive out of order; only the newest
 * save may move the URL or seed the cache, or an older rename would send the
 * user back to a URL key the server no longer resolves.
 */
export function createProjectSaveSequence() {
  let latest = 0;
  return {
    begin: () => ++latest,
    isLatest: (saveId: number) => saveId === latest,
  };
}
