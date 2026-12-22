// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { Inbox } from "./Inbox";
import type { IssueRowArchiveAction } from "@/components/IssueRow";
import { defaultIssueFilterState } from "@/lib/issue-filters";
import { CoordinatorTasks } from "./CoordinatorTasks";
import { Issues } from "./Issues";
import { BlockedInboxView } from "@/components/BlockedInboxView";
import { TaskListPagination } from "@/components/TaskListPagination";

const api = vi.hoisted(() => ({ compact: vi.fn(), inboxMine: vi.fn(), list: vi.fn(), taskIndex: vi.fn(), agents: vi.fn(), projects: vi.fn(), directory: vi.fn(), labels: vi.fn(), heartbeatsList: vi.fn() }));
const archive = vi.hoisted(() => ({ mutate: vi.fn(), pushToast: vi.fn() }));
const route = vi.hoisted(() => ({ params: new URLSearchParams("view=all"), navigate: vi.fn(), setParams: vi.fn(), setBreadcrumbs: vi.fn(), autoScroll: false, streamlined: false, pathname: "/issues" }));
vi.mock("@/api/issues", () => ({ issuesApi: { listCompact: api.compact, inboxMine: api.inboxMine, list: api.list, listLabels: api.labels, archiveFromInbox: archive.mutate } }));
vi.mock("@/api/attention", () => ({ attentionApi: { taskIndex: api.taskIndex } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.agents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: api.projects } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { list: api.heartbeatsList, liveRunsForCompany: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: archive.pushToast }),
  useOptionalToastActions: () => ({ pushToast: archive.pushToast }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/usePreloadTaskChats", async importOriginal => ({ ...await importOriginal<typeof import("@/hooks/usePreloadTaskChats")>(), usePreloadTaskChats: () => {} }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: route.setBreadcrumbs }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "user-1", loaded: true }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: route.streamlined }) }));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({ useCombinedInboxTasksEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/context/DesignSandboxContext", () => ({ useDesignSandbox: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useTaskCancellation", () => ({ useTaskCancellation: () => vi.fn(), TaskCancellationDismissedError: class extends Error {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/hooks/useSharedPolling", () => ({ useSharedPollingQuery: () => ({ enabled: false }), usePublishSharedQueryData: () => {} }));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => [route.params, route.setParams], useNavigate: () => route.navigate,
  useLocation: () => ({ pathname: route.pathname, search: `?${route.params}`, hash: "" }),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/TaskList", async importOriginal => ({ ...await importOriginal<typeof import("@/components/TaskList")>(), TaskList: ({ items, getArchiveAction }: {
  items: { issue: Issue }[];
  getArchiveAction?: (issue: Issue) => IssueRowArchiveAction | undefined;
}) => <>{items.map(({ issue }) => <ArchiveTestRow key={issue.id} issue={issue} onArchive={getArchiveAction?.(issue)?.onClick} />)}</> }));
vi.mock("@/components/TaskListToolbar", () => ({ TaskListToolbar: () => null }));
vi.mock("@/components/IssuesList", () => ({ IssuesList: ({ issues, pagedIssuesProvided, hasMoreIssues, isLoadingMoreIssues, onLoadMoreIssues, loadMoreIssuesError, onRetryLoadMoreIssues }: {
  issues: Issue[]; pagedIssuesProvided: boolean; hasMoreIssues?: boolean; isLoadingMoreIssues?: boolean; onLoadMoreIssues?: () => void;
  loadMoreIssuesError?: unknown; onRetryLoadMoreIssues?: () => void;
}) => {
  useEffect(() => {
    if (route.autoScroll && hasMoreIssues && !isLoadingMoreIssues) onLoadMoreIssues?.();
  }, [hasMoreIssues, isLoadingMoreIssues, onLoadMoreIssues]);
  return <div data-paged={pagedIssuesProvided}>{issues.map(issue => <span data-task key={issue.id}>{issue.title}</span>)}
    <TaskListPagination hasMore={!!hasMoreIssues} isLoadingMore={!!isLoadingMoreIssues} error={loadMoreIssuesError}
      loadMore={() => (onRetryLoadMoreIssues ?? onLoadMoreIssues)?.()} autoLoad={false} />
  </div>;
} }));
vi.mock("@/components/KanbanBoard", () => ({ KanbanBoard: () => null }));
vi.mock("@/components/TruncatedText", () => ({ TruncatedTextMarqueeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/ui/flyout", () => ({ FlyoutAppearanceProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/IssueRow", () => ({ IssueRow: ArchiveTestRow }));
vi.mock("@/components/QueryView", () => ({ useQueryView: (query: { data?: unknown; error?: unknown; refetch: unknown }) => ({
  kind: query.error ? "error" : query.data ? "ready" : "loading", error: query.error, retry: query.refetch,
}) }));

function ArchiveTestRow({ issue, onArchive }: { issue: Issue; onArchive?: () => void }) {
  return <span data-task>{issue.title}{onArchive && <button onClick={onArchive}>Archive</button>}</span>;
}

let client: QueryClient;
let root: Root;
let container: HTMLDivElement;
let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;
const rows = () => container.querySelectorAll("[data-task]");
const more = () => [...container.querySelectorAll("button")].find(button => /Load more tasks|Retry loading tasks/.test(button.textContent ?? ""));
const render = (children: ReactNode) => act(async () => root.render(<QueryClientProvider client={client}>{children}</QueryClientProvider>));

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData"));
  route.params = new URLSearchParams("view=all");
  route.autoScroll = false;
  route.streamlined = false;
  route.pathname = "/issues";
  api.agents.mockResolvedValue([]); api.projects.mockResolvedValue([]); api.directory.mockResolvedValue({ users: [] }); api.labels.mockResolvedValue([]); api.heartbeatsList.mockResolvedValue([]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); vi.unstubAllGlobals(); });

it.each(["all", "active", "backlog", "done", "archived"])("keeps the %s organization view paginated", async view => {
  route.params = new URLSearchParams(`view=${view}`);
  const status = view === "backlog" ? "backlog" : view === "done" || view === "archived" ? "done" : "todo";
  const tasks = Array.from({ length: 203 }, (_, index) => createIssue({ id: `task-${index}`, companyId: "company-1", title: `Task ${index}`, status }));
  api.compact.mockImplementation(async (_company, filters) => tasks.slice(filters.offset, filters.offset + filters.limit));
  await render(<CoordinatorTasks />);
  await vi.waitFor(() => expect(rows()).toHaveLength(200));
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(203));
  expect(more()).toBeUndefined();
  expect(api.compact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 200]);
});

it("loads Needs attention in bounded ID pages without hiding readable rows", async () => {
  route.params = new URLSearchParams("view=needs_attention");
  const tasks = Array.from({ length: 215 }, (_, index) => createIssue({ id: `task-${index}`, companyId: "company-1", title: `Task ${index}` }));
  const byId = new Map(tasks.map(task => [task.id, task]));
  api.taskIndex.mockResolvedValue({ taskIds: [...byId.keys()] });
  let finishPage!: (issues: Issue[]) => void;
  let failLastPage = true;
  let requestedIds = 0;
  api.compact.mockImplementation(async (_company, filters) => {
    requestedIds += filters.ids.length;
    if (filters.ids.length > 100 || requestedIds > tasks.length + 15) throw new Error("Attention task paging exceeded its ID work limit");
    if (filters.ids[0] === "task-100") return new Promise<Issue[]>(resolve => { finishPage = resolve; });
    if (filters.ids[0] === "task-200" && failLastPage) { failLastPage = false; throw new Error("last page failed"); }
    return filters.ids.map((id: string) => byId.get(id));
  });
  await render(<CoordinatorTasks />);
  await vi.waitFor(() => expect(rows()).toHaveLength(100));
  expect(api.compact).toHaveBeenCalledTimes(1);
  await act(async () => more()!.click());
  expect(rows()).toHaveLength(100);
  await act(async () => finishPage(tasks.slice(100, 200)));
  await vi.waitFor(() => expect(rows()).toHaveLength(200));
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(more()?.textContent).toBe("Retry loading tasks"));
  expect(rows()).toHaveLength(200);
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(215));
  expect(api.compact.mock.calls.map(([, filters]) => filters.ids.length)).toEqual([100, 100, 15, 15]);
  expect(more()).toBeUndefined();
});

it.each(["", "Task 204"])("paginates Blocked while filtering by %j", async searchQuery => {
  const tasks = Array.from({ length: 205 }, (_, index) => createIssue({ id: `task-${index}`, companyId: "company-1", title: `Task ${index}`,
    blockedInboxAttention: { kind: "blocked", state: "needs_attention", reason: "blocked_chain_stalled", severity: "medium",
      stoppedSinceAt: "2026-11-01T00:00:00Z", owner: { type: "agent", agentId: null, userId: null, label: "QA" },
      action: { label: "Resolve task", detail: null }, sourceIssue: null, leafIssue: null, recoveryIssue: null,
      approvalId: null, interactionId: null, sampleIssueIdentifier: null,
      redaction: { externalDetailsRedacted: false, secretFieldsOmitted: true } },
  }));
  api.list.mockImplementation(async (_company, filters) => tasks.slice(filters.offset, filters.offset + filters.limit));
  await render(<BlockedInboxView companyId="company-1" searchQuery={searchQuery} agentNameById={new Map()}
    issueLinkState={undefined} groupBy="none" sortBy="most_recent" issueFilters={defaultIssueFilterState}
    currentUserId="user-1" liveIssueIds={new Set()} subtreeLiveCounts={new Map()} workspaceFilterContext={{}}
    showStatusColumn showIdentifierColumn showUpdatedColumn />);
  await vi.waitFor(() => expect(more()).toBeDefined());
  expect(rows()).toHaveLength(searchQuery ? 0 : 200);
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(searchQuery ? 1 : 205));
  expect(more()).toBeUndefined();
  expect(api.list.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 200]);
});

it("keeps the classic Tasks view and server search paginated", async () => {
  route.params = new URLSearchParams("view=all&q=comment-only-match");
  const tasks = Array.from({ length: 105 }, (_, index) => createIssue({ id: `task-${index}`, companyId: "company-1", title: `Task ${index}` }));
  api.compact.mockImplementation(async (_company, filters) => tasks.slice(filters.offset, filters.offset + filters.limit));
  await render(<Issues />);
  await vi.waitFor(() => expect(rows()).toHaveLength(100));
  expect(container.querySelector('[data-paged="true"]')).not.toBeNull();
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(105));
  expect(api.compact.mock.calls.map(([, filters]) => [filters.offset, filters.q])).toEqual([[0, "comment-only-match"], [100, "comment-only-match"]]);
  expect(more()).toBeUndefined();
});

it.each([false, true])("waits for manual retry after automatic paging fails with streamlined=%s", async streamlined => {
  route.streamlined = streamlined;
  route.autoScroll = true;
  const tasks = Array.from({ length: 105 }, (_, index) => createIssue({ id: `task-${index}`, companyId: "company-1", title: `Task ${index}` }));
  let laterPageAttempts = 0;
  api.compact.mockImplementation(async (_company, filters) => {
    if (filters.offset === 100 && ++laterPageAttempts === 1) throw new Error("page failed");
    return tasks.slice(filters.offset, filters.offset + filters.limit);
  });
  await render(<Issues />);
  await vi.waitFor(() => expect(more()?.textContent).toBe("Retry loading tasks"));
  expect(rows()).toHaveLength(100);
  expect(api.compact).toHaveBeenCalledTimes(2);
  await render(<Issues />);
  expect(api.compact).toHaveBeenCalledTimes(2);
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(105));
  expect(api.compact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 100, 100]);
  expect(more()).toBeUndefined();
});


function seedInboxQueries(streamlined: boolean) {
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: false, enableExternalObjects: false });
  for (const key of [queryKeys.agents.list("company-1"), queryKeys.projects.list("company-1", { includeArchived: true }),
    queryKeys.issues.labels("company-1"), queryKeys.approvals.list("company-1"), queryKeys.access.joinRequests("company-1"),
    queryKeys.inboxDismissals("company-1"), queryKeys.liveRuns("company-1"),
    [...queryKeys.heartbeats("company-1"), streamlined ? "inbox-failures" : "limit", 200],
  ]) client.setQueryData(key, []);
  client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
  client.setQueryData(queryKeys.dashboard("company-1"), { agents: { error: 0 }, costs: { monthBudgetCents: 0, monthUtilizationPercent: 0 } });
}

it.each([
  { streamlined: false, tab: "mine" }, { streamlined: true, tab: "mine" },
  { streamlined: false, tab: "recent" }, { streamlined: true, tab: "recent" },
  { streamlined: true, tab: "unread" },
] as const)("loads later task pages through the real Inbox (%j)", async ({ streamlined, tab }) => {
  route.streamlined = streamlined;
  route.pathname = `/inbox/${tab}`;
  const pageSize = streamlined ? 100 : 500;
  const tasks = Array.from({ length: pageSize + 3 }, (_, index) => createIssue({
    id: `task-${index}`, companyId: "company-1", title: `Task ${index}`, parentId: null,
  }));
  seedInboxQueries(streamlined);
  api.inboxMine.mockResolvedValue({ userId: "user-1", issues: tasks.slice(0, pageSize), contextIssues: [], failureRuns: [], failureIssueIds: [] });
  api.compact.mockImplementation(async (_company, filters) => filters.touchedByUserId
    ? tasks.slice(filters.offset ?? 0, (filters.offset ?? 0) + filters.limit) : []);
  await render(<Inbox />);
  await vi.waitFor(() => expect(rows()).toHaveLength(pageSize));
  await vi.waitFor(() => expect(more()).toBeDefined());
  await act(async () => more()!.click());
  await vi.waitFor(() => expect(rows()).toHaveLength(pageSize + 3));
  expect(more()).toBeUndefined();
  const laterPage = api.compact.mock.calls.find(([, filters]) => filters.offset === pageSize)?.[1];
  expect(laterPage).toMatchObject({ touchedByUserId: "me", offset: pageSize, limit: pageSize });
  expect(laterPage.inboxArchivedByUserId).toBe(tab === "mine" ? "me" : undefined);
  expect(laterPage.unreadForUserId).toBe(tab === "unread" ? "me" : undefined);
  if (!streamlined || tab !== "mine") {
    const firstPage = api.compact.mock.calls.find(([, filters]) => filters.touchedByUserId && filters.inboxArchivedByUserId === laterPage.inboxArchivedByUserId && (filters.offset ?? 0) === 0)?.[1];
    expect({ ...firstPage, offset: pageSize }).toEqual(laterPage);
  }
});

it.each(["Inbox", "Tasks", "All tasks"] as const)("archives a task without a toast in %s", async surface => {
  route.streamlined = true;
  route.pathname = "/inbox/mine";
  seedInboxQueries(true);
  const task = createIssue({ id: `task-to-archive-${surface}`, companyId: "company-1", isArchivedForMe: false });
  api.inboxMine.mockResolvedValue({ userId: "user-1", issues: [task], contextIssues: [], failureRuns: [], failureIssueIds: [] });
  api.compact.mockResolvedValue([task]);
  archive.mutate.mockResolvedValue(undefined);

  await render(surface === "All tasks" ? <CoordinatorTasks /> : <Inbox surfaceLabel={surface} />);
  const archiveButton = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Archive");
  await vi.waitFor(() => expect(archiveButton()).toBeDefined());
  await act(async () => archiveButton()!.click());
  expect(archive.mutate).toHaveBeenCalledExactlyOnceWith(task.id);
  await act(async () => vi.waitFor(() => expect(client.isMutating()).toBe(0)));
  expect(archive.pushToast).not.toHaveBeenCalled();
});

it("does not fetch heartbeat failure runs when viewing the Blocked tab", async () => {
  route.streamlined = true;
  route.pathname = "/issues";
  route.params = new URLSearchParams("view=blocked");
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: false, enableExternalObjects: false });
  for (const key of [queryKeys.agents.list("company-1"), queryKeys.projects.list("company-1", { includeArchived: true }),
    queryKeys.issues.labels("company-1"), queryKeys.approvals.list("company-1"), queryKeys.access.joinRequests("company-1"),
    queryKeys.inboxDismissals("company-1"), queryKeys.liveRuns("company-1"),
  ]) client.setQueryData(key, []);
  client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
  client.setQueryData(queryKeys.dashboard("company-1"), { agents: { error: 0 }, costs: { monthBudgetCents: 0, monthUtilizationPercent: 0 } });
  api.list.mockResolvedValue([]);

  await render(<Inbox surfaceLabel="Tasks" tab="blocked" />);
  await vi.waitFor(() => expect(api.list).toHaveBeenCalled());
  expect(api.heartbeatsList).not.toHaveBeenCalled();
});
