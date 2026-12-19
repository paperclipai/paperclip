export type RouteChunkPreloaders = {
  loadInbox: () => Promise<unknown>;
  loadIssues: () => Promise<unknown>;
  loadAgentChat: () => Promise<unknown>;
};

/**
 * Download the requested route chunk while access/company checks run so
 * `<RouteErrorBoundary>` does not suspend on a spinner inside `<main>` once
 * the shell opens.
 */
export function preloadRouteChunkForPathname(
  pathname: string,
  loaders: RouteChunkPreloaders,
): void {
  if (/^\/[^/]+\/inbox(?:\/|$)/.test(pathname)) {
    void loaders.loadInbox().catch(() => undefined);
  } else if (/^\/[^/]+\/(issues|tasks)\/?$/.test(pathname)) {
    void loaders.loadIssues().catch(() => undefined);
  } else if (/^\/[^/]+\/chats\/[^/]+(?:\/|$)/.test(pathname)) {
    void loaders.loadAgentChat().catch(() => undefined);
  }
}
