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
 * Orders save responses from one project detail page (title, configuration
 * fields, archive toggle) by the server's `updatedAt`. Responses can arrive out
 * of order, and a later save can fail; only a response at least as new as the
 * last one applied may move the URL or seed the cache, or an older rename would
 * send the user back to a URL key the server no longer resolves.
 */
export function createProjectResponseOrder() {
  let lastAppliedAt = Number.NEGATIVE_INFINITY;
  return {
    accept(updatedAt: Date | string | null | undefined): boolean {
      const time = updatedAt == null ? Number.NaN : new Date(updatedAt).getTime();
      if (Number.isNaN(time)) return true;
      if (time < lastAppliedAt) return false;
      lastAppliedAt = time;
      return true;
    },
  };
}
