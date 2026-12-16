// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { api } from "@/api/client";
import type { TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import { taskPanelPluginTab, writeTaskSidePanelState } from "@/lib/task-side-panel-state";
import type { ResolvedPluginSlot } from "@/plugins/slots";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskSidePanel } from "./TaskSidePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/components/IssueProperties", () => ({ IssueProperties: () => <div>Task properties</div> }));
vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }), useNavigate: () => vi.fn() }));
vi.mock("@/plugins/slots", () => ({ PluginSlotMount: ({ slot }: { slot: ResolvedPluginSlot }) => <div data-testid="plugin-view">{slot.displayName}</div> }));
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
async function render(pluginPanels: TaskPluginPanel[], taskCount?: number) {
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>
    <TaskSidePanel issue={issue} accountScope="account" pluginPanels={pluginPanels} fileTabsEnabled={false}
      showSubtasksTab={taskCount !== undefined}
      tasksTab={taskCount === undefined ? undefined : { count: taskCount, content: <div>Child task content</div> }}
      streamlinedTabs onUpdate={() => undefined} />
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

it("does not reopen a dismissed panel when the same run arrives after remount", async () => {
  const automatic = { ...live, autoOpen: true };
  await render([automatic]);
  await click("Close Live view");
  await act(async () => root.unmount());
  root = createRoot(container);
  await render([]);
  await render([automatic]);
  expect(container.querySelector("[data-testid=plugin-view]")).toBeNull();
  await render([{ ...automatic, runId: "new-run" }]);
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Live view");
  expect(post).toHaveBeenCalledTimes(1);
});

it("keeps Tasks dismissed across an empty remount until reopened from the launcher", async () => {
  await render([], 1);
  await click("Close Tasks");
  expect(container.querySelector('button[aria-label="Close Tasks"]')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(container);
  await render([], 0);
  await render([], 1);
  expect(container.querySelector('button[aria-label="Close Tasks"]')).toBeNull();
  await click("Open a new tab");
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
    .find(item => item.textContent?.includes("Tasks"));
  expect(option).toBeDefined();
  await act(async () => option!.click());
  expect(button("Close Tasks")).toBeDefined();
  expect(container.textContent).toContain("Child task content");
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
