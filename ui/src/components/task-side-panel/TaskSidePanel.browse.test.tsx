// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/context/ThemeContext";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { resetTaskPanelBrowseForTests } from "@/lib/task-panel-browse";
import {
  carryTaskPanelStateTo,
  readCarriedTaskPanelState,
  readTaskSidePanelState,
  resetCarriedTaskPanelStateForTests,
  taskPanelAttachmentTab,
  taskPanelPropertiesTab,
  taskPanelSubtasksTab,
  taskPanelTaskTab,
  writeTaskSidePanelState,
} from "@/lib/task-side-panel-state";
import { TaskSidePanel, type TaskSidePanelProps } from "./TaskSidePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, disableIssueQuicklook: _quicklook, issuePrefetch: _prefetch, state: _state, ...props }: ComponentProps<"a"> & {
    to: string; children?: ReactNode; disableIssueQuicklook?: boolean; issuePrefetch?: unknown; state?: unknown;
  }) => <a href={to} {...props}>{children}</a>,
}));
vi.mock("@/plugins/slots", () => ({ PluginSlotMount: () => null }));
const selectedCompany = vi.hoisted(() => ({ current: null as { selectedCompanyId: string } | null }));
vi.mock("@/context/CompanyContext", async (importActual) => ({
  ...(await importActual<typeof import("@/context/CompanyContext")>()),
  useOptionalCompany: () => selectedCompany.current,
}));
const coordinatorFlag = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => coordinatorFlag }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => coordinatorFlag }));
vi.mock("@/components/coordinator/CoordinatorConversationTasksPanel", () => ({
  CoordinatorConversationTasksPanel: () => <div data-testid="chat-task-list"><PeekProbe /></div>,
}));
vi.mock("@/hooks/useTaskBrowsers", () => ({ useTaskBrowsers: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssueDocuments", () => ({ useIssueDocuments: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));
vi.mock("@/components/IssueProperties", () => ({ IssueProperties: () => <div data-testid="properties" /> }));
vi.mock("./RightTaskPanel", () => ({
  RightTaskPanel: ({ taskRef, parentCrumb }: { taskRef: string; parentCrumb?: { label: string; onSelect: () => void } }) => (
    <div data-testid="right-task-panel-stub">
      RightTaskPanel:{taskRef}{parentCrumb ? <button type="button" onClick={parentCrumb.onSelect}>{`Back to ${parentCrumb.label}`}</button> : null}
    </div>
  ),
}));

const issue = { id: "task", companyId: "company", identifier: "TASK-1", title: "Task", status: "todo", priority: "medium" } as Issue;
const other = {
  id: "other", companyId: "company", identifier: "TASK-2", title: "Other task", status: "in_progress", priority: "medium",
  description: "Write the launch post.", parentId: null, assigneeAgentId: null, assigneeUserId: null,
  createdAt: new Date("2026-12-01T10:00:00Z"), updatedAt: new Date("2026-12-02T10:00:00Z"),
} as Issue;
let root: Root, container: HTMLDivElement, client: QueryClient;

function PeekProbe() {
  const peek = useTaskPanelPeek();
  return (
    <button
      type="button"
      data-opens-on-click={peek?.opensOnClick ? "true" : "false"}
      onClick={() => peek?.open({ taskRef: "TASK-2", title: "Other task" })}
    >
      {peek ? "probe" : "no peek"}
    </button>
  );
}

async function render(props: Partial<TaskSidePanelProps> = {}) {
  await act(async () => root.render(<QueryClientProvider client={client}><ThemeProvider><TooltipProvider>
    <TaskSidePanel
      issue={issue}
      accountScope="account"
      fileTabsEnabled={false}
      streamlinedTabs
      showSubtasksTab
      taskPeekEnabled
      tasksTab={{ count: 1, content: <div data-testid="tasks-index"><PeekProbe /><a href="/issues/TASK-3" onClick={(event) => event.preventDefault()}>row</a></div> }}
      onUpdate={() => undefined}
      {...props}
    />
  </TooltipProvider></ThemeProvider></QueryClientProvider>));
  for (let pass = 0; pass < 3; pass += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}
function tabs() {
  return [...container.querySelectorAll('[role="tab"]')].map((tab) => `${tab.textContent}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`);
}
function seed(tabsToSeed = [taskPanelPropertiesTab()]) {
  writeTaskSidePanelState("account", issue.companyId, issue.id, {
    state: { tabs: tabsToSeed, activeTabId: tabsToSeed[0]?.id ?? null }, launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: Date.now(),
  });
}

beforeEach(() => {
  window.localStorage.clear();
  coordinatorFlag.enabled = false;
  resetTaskPanelBrowseForTests();
  resetCarriedTaskPanelStateForTests();
  selectedCompany.current = null;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.startsWith("/issues/TASK-2/comments") || path.startsWith("/issues/other/comments")) {
      return [{ id: "c1", companyId: "company", issueId: "other", authorAgentId: null, authorUserId: null, body: "Draft is ready for review.", createdAt: new Date("2026-12-02T09:00:00Z") }];
    }
    if (path.startsWith("/issues/TASK-2")) return other;
    if (path.includes("/user-directory")) return { users: [] };
    return [];
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("opens a requested task in its own tab", async () => {
  seed();
  const onTaskOpened = vi.fn();
  await render({ tasksTab: { count: 0, content: <div data-testid="tasks-index" /> }, openTask: { taskRef: "TASK-2", title: "Other task", requestId: 1 }, onTaskOpened });
  expect(tabs()).toEqual(["Properties", "TASK-2*"]);
  expect(onTaskOpened).toHaveBeenCalledTimes(1);
  expect(readTaskSidePanelState("account", "company", "task", false)?.state.activeTabId).toBe("task:TASK-2");
});

it("lets the panel's own task lists open a task beside them, once per task", async () => {
  seed();
  await render();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Properties")!.click());
  expect(tabs()).toEqual(["Properties*", "Tasks"]);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close Tasks"]')!.click());
  expect(tabs()).toEqual(["Properties*"]);
  await act(async () => { await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-side-panel-tab-target")).toBe("properties")); });
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.getAttribute("aria-label") === "Open a new tab")!.click());
  const launcherItems = [...document.querySelectorAll('[cmdk-item], [role="option"]')];
  const launcherTasks = launcherItems.find((item) => item.textContent?.includes("1 related task"));
  expect(launcherTasks).toBeTruthy();
  expect(document.body.textContent).not.toContain("Recently updated tasks");
  await act(async () => (launcherTasks as HTMLElement).click());
  expect(tabs()).toEqual(["Properties", "Tasks*"]);
  const probe = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent === "probe")!;
  expect(probe().getAttribute("data-opens-on-click")).toBe("true");
  await act(async () => probe().click());
  expect(tabs()).toEqual(["Properties", "Tasks", "TASK-2*"]);
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Tasks")!.click());
  await act(async () => probe().click());
  expect(tabs()).toEqual(["Properties", "Tasks", "TASK-2*"]);
});

it("hides Tasks and omits Recently updated tasks in the launcher when a task has 0 related tasks", async () => {
  seed();
  await render({ tasksTab: { count: 0, content: <div data-testid="tasks-index" /> } });
  expect(tabs()).toEqual(["Properties*"]);
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.getAttribute("aria-label") === "Open a new tab")!.click());
  const launcherItems = [...document.querySelectorAll('[cmdk-item], [role="option"]')];
  expect(launcherItems.some((item) => item.textContent?.includes("Tasks"))).toBe(false);
  expect(document.body.textContent).not.toContain("Recently updated tasks");
});

it("keeps a saved Tasks tab while related tasks are loading and closes it only after confirming 0 related tasks", async () => {
  coordinatorFlag.enabled = true;
  seed([taskPanelSubtasksTab(), taskPanelPropertiesTab()]);
  await render({ tasksTab: { count: 0, isLoading: true, content: <div data-testid="tasks-index" /> } });
  expect(tabs()).toEqual(["Tasks*", "Properties"]);

  // Once related tasks arrive, the active Tasks tab remains intact.
  await render({ tasksTab: { count: 2, isLoading: false, content: <div data-testid="tasks-index" /> } });
  expect(tabs()).toEqual(["Tasks*", "Properties"]);

  // If loading finishes with 0 related tasks, the empty Tasks tab is removed.
  await render({ tasksTab: { count: 0, isLoading: false, content: <div data-testid="tasks-index" /> } });
  expect(tabs()).toEqual(["Properties*"]);
});

it("hands its open tabs to a task opened on the page from inside the panel", async () => {
  seed([taskPanelPropertiesTab(), taskPanelSubtasksTab(), taskPanelTaskTab("TASK-2", "Other task"), taskPanelAttachmentTab("file-1", "notes.txt")]);
  await render();
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === "Tasks")!.click());
  const row = container.querySelector<HTMLAnchorElement>('a[href="/issues/TASK-3"]')!;
  const altClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, altKey: true });
  await act(async () => { row.dispatchEvent(altClick); });
  expect(readCarriedTaskPanelState({ id: "third", identifier: "TASK-3" })).toBeNull();
  await act(async () => row.click());
  expect(readCarriedTaskPanelState({ id: "third", identifier: "TASK-3" })).toMatchObject({
    tabs: [{ id: "properties" }, { id: "subtasks" }, { id: "task:TASK-2" }],
    activeTabId: "subtasks",
  });
  expect(readCarriedTaskPanelState({ id: "fourth", identifier: "TASK-4" })).toBeNull();
});

it("arrives with the tabs that were open, in place of the ones saved for the task", async () => {
  seed();
  carryTaskPanelStateTo("TASK-1", {
    tabs: [taskPanelSubtasksTab(), taskPanelTaskTab("TASK-2", "Other task"), taskPanelTaskTab("TASK-1", "Task")],
    activeTabId: "task:TASK-1",
  }, { id: "source" });
  await render();
  expect(tabs()).toEqual(["Tasks*", "TASK-2"]);
  expect(readTaskSidePanelState("account", "company", "task", false)?.state).toMatchObject({
    tabs: [{ id: "subtasks" }, { id: "task:TASK-2" }], activeTabId: "subtasks",
  });
  expect(readCarriedTaskPanelState(issue)).toBeNull();
});

it("uses a hand-off once, so later tab changes on that task are not replaced", async () => {
  seed();
  carryTaskPanelStateTo("TASK-1", { tabs: [taskPanelSubtasksTab(), taskPanelTaskTab("TASK-2", "Other task")], activeTabId: "subtasks" }, { id: "source" });
  await render();
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close TASK-2: Other task"], button[aria-label="Close TASK-2"]')!.click());
  expect(tabs()).toEqual(["Tasks*"]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(tabs()).toEqual(["Tasks*"]);
});

it("keeps today's tabs when the Tasks tab does not browse and nothing was carried", async () => {
  seed();
  await render({ tasksTab: { count: 0, content: <div data-testid="tasks-index" /> }, taskPeekEnabled: false });
  expect(tabs()).toEqual(["Properties*"]);
});

it("shows a task in the full task view, edge to edge", async () => {
  seed();
  await render({ tasksTab: { count: 0, content: <div data-testid="tasks-index" /> }, openTask: { taskRef: "TASK-2", title: "Other task", requestId: 1 } });
  expect(tabs()).toEqual(["Properties", "TASK-2*"]);
  expect(container.querySelector('[data-testid="right-task-panel-stub"]')?.textContent).toBe("RightTaskPanel:TASK-2");
  const viewport = container.querySelector('[data-side-panel-content-viewport="true"]');
  expect(viewport?.className).toContain("overflow-hidden");
  expect(viewport?.className).not.toContain("p-4");
});

it("opens a chat's tasks inside its Tasks tab and returns to the list", async () => {
  coordinatorFlag.enabled = true;
  const chat = { ...issue, conversationAgentId: "agent" } as Issue;
  const panel = () => container.querySelector('[data-testid="right-task-panel-stub"]');
  const list = () => container.querySelector('[data-testid="chat-task-list"]');
  await render({ issue: chat, openTask: { taskRef: "TASK-2", title: "Other task", requestId: 1 } });
  expect(tabs()).toEqual(["Tasks*"]);
  expect(panel()?.textContent).toContain("RightTaskPanel:TASK-2");
  expect(list()?.closest("[hidden]")).not.toBeNull();
  expect(readTaskSidePanelState("account", "company", "task", false)?.state.tabs[0]?.payload)
    .toEqual({ kind: "agent-tasks", taskRef: "TASK-2", taskTitle: "Other task" });

  await render({ issue: chat, openTask: null });
  await act(async () => panel()!.querySelector("button")!.click());
  expect(panel()).toBeNull();
  expect(list()?.closest("[hidden]")).toBeNull();
  await act(async () => list()!.querySelector("button")!.click());
  expect(tabs()).toEqual(["Tasks*"]);
  expect(panel()?.textContent).toContain("RightTaskPanel:TASK-2");
});

it("renders a bottom separator line on the standalone tab header when mounted without a header slot", async () => {
  seed();
  await render();
  const viewport = container.querySelector('[data-side-panel-content-viewport="true"]');
  const header = viewport?.previousElementSibling;
  expect(header).not.toBeNull();
  expect(header?.className).toContain("h-(--side-panel-header-height)");
  expect(header?.className).toContain("border-b");
  expect(header?.className).toContain("border-border");
});
