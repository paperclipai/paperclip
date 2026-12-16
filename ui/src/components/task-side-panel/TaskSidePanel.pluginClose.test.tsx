// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { api } from "@/api/client";
import { taskPluginPanelId, type TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import { taskPanelPluginTab, writeTaskSidePanelState } from "@/lib/task-side-panel-state";
import type { ResolvedPluginSlot } from "@/plugins/slots";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskSidePanel } from "./TaskSidePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }), useNavigate: () => vi.fn() }));
let slots: ResolvedPluginSlot[] = [];
vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots, isLoading: false }),
  PluginSlotMount: ({ slot, context }: { slot: ResolvedPluginSlot; context: { entityType: string } }) =>
    <div data-testid="plugin-view" data-entity={context.entityType}>{slot.displayName}</div>,
}));
vi.mock("@/components/IssueProperties", () => ({ IssueProperties: () => <div /> }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useTaskBrowsers", () => ({ useTaskBrowsers: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssueDocuments", () => ({ useIssueDocuments: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));

const issue = { id: "task", companyId: "company", identifier: "TASK-1", title: "Task" } as Issue;
function panel(pluginId: string, displayName: string, closePath?: string, runId: string | null = "run"): TaskPluginPanel {
  const slot = { type: "detailTab", id: "screen", displayName, exportName: "View", entityTypes: ["agent"], pluginId, pluginKey: `example.${pluginId}`, pluginDisplayName: displayName, pluginVersion: "1.0.0",
    taskSidePanel: { availabilityPath: "/agents/:entityId/view/availability", ...(closePath ? { closePath } : {}) } } as ResolvedPluginSlot;
  return { entityId: "agent", ...(runId ? { runId } : {}), autoOpen: false, slot };
}
const live = panel("live-view", "Live view", "/agents/:entityId/view/close");
const other = panel("other-view", "Other view", "/views/:entityId/release");
let root: Root, container: HTMLDivElement, client: QueryClient, post: MockInstance<typeof api.post>;

function seed(panels: TaskPluginPanel[], activeTabId: string) {
  writeTaskSidePanelState("account", issue.companyId, issue.id, { state: { tabs: panels.map(taskPanelPluginTab), activeTabId }, launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: Date.now() });
}
async function render(pluginPanels: TaskPluginPanel[]) {
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>
    <TaskSidePanel issue={issue} accountScope="account" pluginPanels={pluginPanels} fileTabsEnabled={false} streamlinedTabs onUpdate={() => undefined} />
  </TooltipProvider></QueryClientProvider>));
}
function button(label: string) {
  const element = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing ${label}`);
  return element;
}
async function click(label: string) {
  await act(async () => button(label).click());
}

beforeEach(() => {
  slots = [];
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockResolvedValue([]);
  post = vi.spyOn(api, "post").mockResolvedValue({});
});
afterEach(async () => {
  await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("tells the plugin once when the person closes the active panel tab", async () => {
  seed([live, other], "plugin:example.live-view:screen:agent");
  await render([live, other]);
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Live view");
  await click("Close Live view");
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("/plugins/live-view/api/agents/agent/view/close?runId=run&issueId=task", {});
});

it("tells the plugin when the person closes a background panel tab that is not mounted", async () => {
  seed([live, other], "plugin:example.live-view:screen:agent");
  await render([live, other]);
  expect(container.textContent).not.toContain("Other view</div>");
  await click("Close Other view");
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("/plugins/other-view/api/views/agent/release?runId=run&issueId=task", {});
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Live view");
});

it("sends nothing when the person switches tabs or leaves the task", async () => {
  seed([live, other], "plugin:example.live-view:screen:agent");
  await render([live, other]);
  await click("Other view");
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Other view");
  await click("Live view");
  await act(async () => root.unmount());
  root = createRoot(container);
  expect(post).not.toHaveBeenCalled();
});

it("sends nothing when Core removes a panel that stopped being available", async () => {
  seed([live, other], "plugin:example.live-view:screen:agent");
  await render([live, other]);
  await render([other]);
  expect(container.textContent).not.toContain("Live view");
  expect(post).not.toHaveBeenCalled();
});

it("sends nothing for a panel without a close route", async () => {
  const plain = panel("plain-view", "Plain view");
  seed([plain], "plugin:example.plain-view:screen:agent");
  await render([plain]);
  await click("Close Plain view");
  expect(post).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();
});

it("omits the run for an idle task and closes the tab even when the request fails", async () => {
  const idle = panel("live-view", "Live view", "/agents/:entityId/view/close", null);
  seed([idle], "plugin:example.live-view:screen:agent");
  post.mockRejectedValue(new Error("offline"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await render([idle]);
  await click("Close Live view");
  await act(async () => undefined);
  expect(post).toHaveBeenCalledExactlyOnceWith("/plugins/live-view/api/agents/agent/view/close?issueId=task", {});
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
});

it("only offers an available issue view and mounts it when selected", async () => {
  const taskSlot = {
    ...live.slot, entityTypes: ["issue"],
    taskSidePanel: { availabilityPath: "/issues/:entityId/view", launcherLabel: "Open issue view" },
  } satisfies ResolvedPluginSlot;
  slots = [taskSlot];
  const get = vi.mocked(api.get).mockImplementation(async path =>
    String(path).endsWith("/issues/task/view") ? { available: true } : []);
  await render([]);
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith("/plugins/live-view/api/issues/task/view", expect.anything()));
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();
  await click("Open a new tab");
  await vi.waitFor(() => {
    const entry = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes("Open issue view"));
    expect(entry).toBeDefined();
  });
  const entry = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes("Open issue view"))!;
  await act(async () => entry.click());
  expect(container.querySelector("[data-testid=plugin-view]")?.getAttribute("data-entity")).toBe("issue");
  expect(post).not.toHaveBeenCalled();
});

it("keeps an open issue view when an availability refresh fails and closes it only when the plugin says it is gone", async () => {
  const taskSlot = {
    ...live.slot, entityTypes: ["issue"],
    taskSidePanel: { availabilityPath: "/issues/:entityId/view" },
  } satisfies ResolvedPluginSlot;
  slots = [taskSlot];
  const issueView: TaskPluginPanel = { slot: taskSlot, entityId: issue.id, entityType: "issue", autoOpen: false };
  seed([issueView], taskPluginPanelId(issueView));
  let answer: () => Promise<unknown> = async () => ({ available: true });
  const get = vi.mocked(api.get).mockImplementation(async path =>
    String(path).endsWith("/issues/task/view") ? answer() : []);
  await render([]);
  await vi.waitFor(() => expect(container.querySelector("[data-testid=plugin-view]")?.getAttribute("data-entity")).toBe("issue"));

  answer = async () => { throw new Error("offline"); };
  await act(async () => client.refetchQueries({ queryKey: ["task-plugin-availability"] }));
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
  expect(get.mock.calls.filter(([path]) => String(path).endsWith("/issues/task/view"))).toHaveLength(2);
  expect(client.getQueryCache().findAll({ queryKey: ["task-plugin-availability"] }).map(query => query.state.status)).toEqual(["error"]);
  expect(container.querySelector("[data-testid=plugin-view]")?.getAttribute("data-entity")).toBe("issue");

  answer = async () => ({ available: false });
  await act(async () => client.refetchQueries({ queryKey: ["task-plugin-availability"] }));
  await vi.waitFor(() => expect(container.querySelector("[data-testid=plugin-view]")).toBeNull());
  expect(post).not.toHaveBeenCalled();
});

it("shows a failed first availability check as a retryable launcher entry", async () => {
  const taskSlot = {
    ...live.slot, entityTypes: ["issue"],
    taskSidePanel: { availabilityPath: "/issues/:entityId/view", launcherLabel: "Open issue view" },
  } satisfies ResolvedPluginSlot;
  slots = [taskSlot];
  let answer: () => Promise<unknown> = async () => { throw new Error("offline"); };
  vi.mocked(api.get).mockImplementation(async path => String(path).endsWith("/issues/task/view") ? answer() : []);
  const option = (text: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes(text));
  await render([]);
  await click("Open a new tab");
  await vi.waitFor(() => expect(option("Select to retry")?.textContent).toContain("Open issue view"));
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();

  answer = async () => ({ available: true });
  await act(async () => option("Select to retry")!.click());
  expect(option("Select to retry")).toBeUndefined();
  await click("Open a new tab");
  await vi.waitFor(() => {
    expect(option("Open issue view")).toBeDefined();
    expect(option("Select to retry")).toBeUndefined();
  });
  await act(async () => option("Open issue view")!.click());
  expect(container.querySelector("[data-testid=plugin-view]")?.getAttribute("data-entity")).toBe("issue");
});

it("keeps a restored issue view tab when its first availability check fails and mounts it after a retry", async () => {
  const taskSlot = {
    ...live.slot, entityTypes: ["issue"],
    taskSidePanel: { availabilityPath: "/issues/:entityId/view" },
  } satisfies ResolvedPluginSlot;
  slots = [taskSlot];
  const issueView: TaskPluginPanel = { slot: taskSlot, entityId: issue.id, entityType: "issue", autoOpen: false };
  seed([issueView], taskPluginPanelId(issueView));
  let answer: () => Promise<unknown> = async () => { throw new Error("offline"); };
  vi.mocked(api.get).mockImplementation(async path => String(path).endsWith("/issues/task/view") ? answer() : []);
  const retry = () => [...container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(el => el.textContent?.includes("Retry"));
  await render([]);
  await vi.waitFor(() => expect(retry()).toBeDefined());
  expect(button("Close Live view")).toBeDefined();
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();

  answer = async () => ({ available: true });
  await act(async () => retry()!.click());
  await vi.waitFor(() => expect(container.querySelector("[data-testid=plugin-view]")?.getAttribute("data-entity")).toBe("issue"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it("unmounts plugin views and clears active ownership when hidden, and handles repeated dock/return requests without calling closePath", async () => {
  seed([other], "plugin:example.other-view:screen:agent");
  const onActive = vi.fn();
  const onOpenHandled = vi.fn();
  const onCloseHandled = vi.fn();
  const panelId = "plugin:example.live-view:screen:agent";

  async function renderWith(props: {
    visible?: boolean;
    openPluginPanelRequest?: { panelId: string; requestId: number } | null;
    closePluginPanelRequest?: { panelId: string; requestId: number } | null;
  }) {
    await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>
      <TaskSidePanel
        issue={issue}
        accountScope="account"
        pluginPanels={[live, other]}
        fileTabsEnabled={false}
        streamlinedTabs
        onUpdate={() => undefined}
        onActivePluginPanelChange={onActive}
        onPluginPanelRequestHandled={onOpenHandled}
        onClosePluginPanelRequestHandled={onCloseHandled}
        {...props}
      />
    </TooltipProvider></QueryClientProvider>));
  }

  // Dock #1
  await renderWith({ visible: true, openPluginPanelRequest: { panelId, requestId: 1 } });
  expect(onOpenHandled).toHaveBeenCalledWith(1);
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Live view");
  expect(onActive).toHaveBeenLastCalledWith(panelId);

  // Hiding the side panel unmounts the live plugin view and relinquishes ownership.
  await renderWith({ visible: false, openPluginPanelRequest: null });
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();
  expect(onActive).toHaveBeenLastCalledWith(null);

  // Re-showing and returning to chat closes the Live view tab locally without calling closePath.
  await renderWith({ visible: true, closePluginPanelRequest: { panelId, requestId: 1 } });
  expect(onCloseHandled).toHaveBeenCalledWith(1);
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Other view");
  expect(post).not.toHaveBeenCalled();

  // Dock #2 with monotonic requestId succeeds again.
  await renderWith({ visible: true, openPluginPanelRequest: { panelId, requestId: 2 } });
  expect(onOpenHandled).toHaveBeenCalledWith(2);
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Live view");

  // Docking an unavailable panelId (e.g. earlier agent) acknowledges the request once panels are loaded.
  await renderWith({ visible: true, openPluginPanelRequest: { panelId: "plugin:example.live-view:screen:other-agent", requestId: 3 } });
  expect(onOpenHandled).toHaveBeenCalledWith(3);
});
