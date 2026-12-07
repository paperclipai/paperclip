// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { taskCollectionPreferencesStorageKey } from "@/lib/task-collection-preferences";
import { IssuesList } from "./IssuesList";

const api = vi.hoisted(() => ({ listCompact: vi.fn(), listLabels: vi.fn() }));
const settings = vi.hoisted(() => ({ streamlined: false, showAgentCreated: false, navigate: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: settings.streamlined }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => settings.showAgentCreated }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/lib/router", () => ({ useNavigate: () => settings.navigate, Link: ({ children }: { children: ReactNode }) => <a>{children}</a> }));
vi.mock("./IssueRow", async importOriginal => ({ ...await importOriginal<typeof import("./IssueRow")>(),
  IssueRow: ({ issue }: { issue: Issue }) => <span data-task-row>{issue.title}</span>,
}));
// Stand-ins expose the two toolbar paths that save preferences: column reset
// and the filter popover's "Clear filters" (which sends the default state).
vi.mock("./IssueColumns", async importOriginal => ({ ...await importOriginal<typeof import("./IssueColumns")>(),
  IssueColumnPicker: ({ onResetColumns }: { onResetColumns: () => void }) => <button onClick={onResetColumns}>Reset columns</button>,
}));
vi.mock("./IssueFiltersPopover", async () => {
  const { defaultIssueFilterState } = await vi.importActual<typeof import("@/lib/issue-filters")>("@/lib/issue-filters");
  return { IssueFiltersPopover: ({ onChange }: { onChange: (patch: object) => void }) =>
    <button onClick={() => onChange(defaultIssueFilterState)}>Clear filters</button> };
});
vi.mock("./KanbanBoard", async importOriginal => ({ ...await importOriginal<typeof import("./KanbanBoard")>(),
  KanbanBoard: ({ issues }: { issues: Issue[] }) => <div data-board>{issues.map(issue => <span key={issue.id} data-task-row>{issue.title}</span>)}</div>,
}));

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;
let tasks: Issue[];
let listProps: Partial<ComponentProps<typeof IssuesList>>;
const titles = () => [...container.querySelectorAll("[data-task-row]")].map(row => row.textContent);
const render = (issues: Issue[], initialSearch = "", searchWithinLoadedIssues = false) => act(async () => root.render(
  <QueryClientProvider client={client}><IssuesList issues={issues} agents={[]} projects={[]} viewStateKey="provided-pages"
    onUpdateIssue={() => {}} pagedIssuesProvided initialSearch={initialSearch} searchWithinLoadedIssues={searchWithinLoadedIssues} {...listProps} /></QueryClientProvider>,
));

beforeEach(async () => {
  vi.clearAllMocks();
  settings.showAgentCreated = false;
  listProps = {};
  localStorage.clear();
  const { createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData");
  tasks = ["First supplied task", "Second supplied task", "Later supplied task"].map((title, index) => createIssue({
    id: `provided-${index}`, companyId: "company-1", title, parentId: null,
  }));
  api.listCompact.mockResolvedValue([createIssue({ id: "capped-query", companyId: "company-1", title: "Capped query result" })]);
  api.listLabels.mockResolvedValue([]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
  client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: false, enableExternalObjects: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); });

it.each([
  { streamlined: false, viewMode: "list" }, { streamlined: true, viewMode: "list" },
  { streamlined: false, viewMode: "board" }, { streamlined: true, viewMode: "board" },
])("owns one paging control and an explicit retry in %j", async ({ streamlined, viewMode }) => {
  settings.streamlined = streamlined;
  localStorage.setItem("provided-pages:company-1", JSON.stringify({ viewMode, groupBy: "none", nestingEnabled: false }));
  const loadMore = vi.fn();
  const retry = vi.fn();
  listProps = { hasMoreIssues: true, onLoadMoreIssues: loadMore };
  await render(tasks);
  const buttons = () => [...container.querySelectorAll("button")].filter(button => /Load more tasks|Retry loading tasks/.test(button.textContent ?? ""));
  expect(buttons()).toHaveLength(1);
  await act(async () => buttons()[0]!.click());
  expect(loadMore).toHaveBeenCalledTimes(1);
  listProps = { hasMoreIssues: false, loadMoreIssuesError: new Error("later page failed"), onRetryLoadMoreIssues: retry };
  await render(tasks);
  expect(titles()).toHaveLength(3);
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0]?.textContent).toBe("Retry loading tasks");
  await act(async () => buttons()[0]!.click());
  expect(retry).toHaveBeenCalledTimes(1);
});

it.each([false, true])("renders provided board pages without per-status requests with streamlined=%s", async streamlined => {
  settings.streamlined = streamlined;
  localStorage.setItem("provided-pages:company-1", JSON.stringify({ viewMode: "board", groupBy: "none", nestingEnabled: false }));
  await render(tasks.slice(0, 2));
  expect(container.querySelector("[data-board]")).not.toBeNull();
  expect(titles()).toEqual(expect.arrayContaining(tasks.slice(0, 2).map(task => task.title)));
  await render(tasks);
  expect(titles()).toHaveLength(3);
  expect(titles()).toContain("Later supplied task");
  expect(api.listCompact).not.toHaveBeenCalled();
});

// "Created by me" only exists on the Streamlined Tasks page.
it("shows a routine the user ran by hand when the caller scoped by creator", async () => {
  settings.streamlined = true;
  localStorage.setItem("provided-pages:company-1", JSON.stringify({ viewMode: "list", groupBy: "none", nestingEnabled: false }));
  const { createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData");
  const createdByMe = [
    createIssue({ id: "mine-board", companyId: "company-1", title: "Task I wrote", parentId: null, scope: "board",
      createdByUserId: "user-1", createdByAgentId: null, originKind: "manual" }),
    createIssue({ id: "mine-routine", companyId: "company-1", title: "Routine I ran", parentId: null, scope: "agent",
      createdByUserId: "user-1", createdByAgentId: null, originKind: "routine_execution" }),
  ];
  // The saved "Show agent-created tasks" toggle is off (mocked hook), so a
  // plain list hides the routine row.
  listProps = { enableAgentCreatedVisibilityFilter: true };
  await render(createdByMe);
  expect(titles()).toEqual(["Task I wrote"]);
  listProps = { enableAgentCreatedVisibilityFilter: true, agentCreatedTasksAlwaysShown: true };
  await render(createdByMe);
  expect(titles()).toEqual(expect.arrayContaining(["Task I wrote", "Routine I ran"]));
  expect(titles()).toHaveLength(2);
});

it.each([false, true])("keeps the forced Created by me toggle out of saved preferences (saved=%s)", async saved => {
  settings.streamlined = true;
  settings.showAgentCreated = saved;
  localStorage.setItem("provided-pages:company-1", JSON.stringify({ viewMode: "list", groupBy: "none", showAgentCreatedTasks: saved }));
  listProps = { enableAgentCreatedVisibilityFilter: true, agentCreatedTasksAlwaysShown: true };
  await render(tasks);
  const savedToggle = () => JSON.parse(localStorage.getItem(
    taskCollectionPreferencesStorageKey({ companyId: "company-1", collectionKey: "provided-pages" }),
  ) ?? "{}").viewState?.showAgentCreatedTasks === true;
  const click = (label: string) => act(async () =>
    [...container.querySelectorAll("button")].find(button => button.textContent === label)!.click());
  await click("Reset columns");
  expect(savedToggle()).toBe(saved);
  await click("Clear filters");
  expect(savedToggle()).toBe(saved);
});

it.each([
  { streamlined: false, local: false }, { streamlined: true, local: false },
  { streamlined: false, local: true }, { streamlined: true, local: true },
])("uses provided search pages without replacement or local filtering (%j)", async ({ streamlined, local }) => {
  settings.streamlined = streamlined;
  localStorage.setItem("provided-pages:company-1", JSON.stringify({ viewMode: "list", groupBy: "none", nestingEnabled: false }));
  await render(tasks.slice(0, 2), "match-in-a-comment", local);
  expect(titles()).toHaveLength(2);
  await render(tasks, "match-in-a-comment", local);
  expect(titles()).toHaveLength(3);
  expect(titles()).toContain("Later supplied task");
  expect(api.listCompact).not.toHaveBeenCalled();
});
