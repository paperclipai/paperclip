export type RouteChunkPreloaders = {
  loadInbox: () => Promise<unknown>;
  loadIssues: () => Promise<unknown>;
  loadAgentChat: () => Promise<unknown>;
};

let issueDetailLoad: Promise<{ default: typeof import("../pages/IssueDetail").IssueDetail }> | undefined;
export const loadIssueDetail = () =>
  (issueDetailLoad ??= import("../pages/IssueDetail").then((module) => ({ default: module.IssueDetail })));

let agentChatLoad: Promise<{ default: typeof import("../pages/AgentChat").AgentChat }> | undefined;
export const loadAgentChat = () =>
  (agentChatLoad ??= import("../pages/AgentChat").then((module) => ({ default: module.AgentChat })));

let issuesLoad: Promise<{ default: typeof import("../pages/Issues").Issues }> | undefined;
export const loadIssues = () =>
  (issuesLoad ??= import("../pages/Issues").then((module) => ({ default: module.Issues })));

let inboxLoad: Promise<{ default: typeof import("../pages/Inbox").Inbox }> | undefined;
export const loadInbox = () =>
  (inboxLoad ??= import("../pages/Inbox").then((module) => ({ default: module.Inbox })));

export const boardRouteChunkPreloaders: RouteChunkPreloaders = {
  loadInbox,
  loadIssues,
  loadAgentChat,
};

/**
 * Download the requested route chunk while access/company checks run so
 * `<RouteErrorBoundary>` does not suspend on a spinner inside `<main>` once
 * the shell opens.
 */
export function preloadRouteChunkForPathname(
  pathname: string,
  loaders: RouteChunkPreloaders = boardRouteChunkPreloaders,
): void {
  if (/^\/[^/]+\/inbox(?:\/|$)/.test(pathname)) {
    void loaders.loadInbox().catch(() => undefined);
  } else if (/^\/[^/]+\/(issues|tasks)\/?$/.test(pathname)) {
    void loaders.loadIssues().catch(() => undefined);
  } else if (/^\/[^/]+\/chats\/[^/]+(?:\/|$)/.test(pathname)) {
    void loaders.loadAgentChat().catch(() => undefined);
  }
}
