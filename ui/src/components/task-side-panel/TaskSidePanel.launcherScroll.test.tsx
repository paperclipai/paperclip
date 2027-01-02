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
vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/task", search: "", hash: "", state: null }), useNavigate: () => vi.fn() }));
vi.mock("@/plugins/slots", () => ({ PluginSlotMount: ({ slot }: { slot: ResolvedPluginSlot }) => <div data-testid="plugin-view">{slot.displayName}</div> }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useTaskBrowsers", () => ({ useTaskBrowsers: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssueDocuments", () => ({ useIssueDocuments: () => ({ data: [] }) }));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));

const issue = { id: "task", companyId: "company", identifier: "TASK-1", title: "Task" } as Issue;
function panel(pluginId: string, displayName: string): TaskPluginPanel {
  const slot = { type: "detailTab", id: "screen", displayName, exportName: "View", entityTypes: ["agent"], pluginId, pluginKey: `example.${pluginId}`, pluginDisplayName: displayName, pluginVersion: "1.0.0",
    taskSidePanel: { availabilityPath: "/agents/:entityId/view/availability" } } as ResolvedPluginSlot;
  return { entityId: "agent", runId: "run", autoOpen: false, slot };
}
const long = panel("long-view", "Long view");
const short = panel("short-view", "Short view");
const added = panel("added-view", "Added view");
let root: Root, container: HTMLDivElement, client: QueryClient, scrollTo: MockInstance<(options?: ScrollToOptions) => void>;

async function render() {
  writeTaskSidePanelState("account", issue.companyId, issue.id, { state: { tabs: [long, short].map(taskPanelPluginTab), activeTabId: taskPanelPluginTab(long).id }, launcherOpen: false, userInteracted: true, autoPlanHandled: true, updatedAt: Date.now() });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>
    <TaskSidePanel issue={issue} accountScope="account" pluginPanels={[long, short, added]} fileTabsEnabled={false} streamlinedTabs onUpdate={() => undefined} />
  </TooltipProvider></QueryClientProvider>));
}
function scrollBody(top: number) {
  const body = container.querySelector<HTMLElement>('[role="tabpanel"]');
  if (!body) throw new Error("Missing tab body");
  Object.defineProperty(body, "scrollTop", { configurable: true, value: top });
}
async function click(element: Element | null | undefined) {
  if (!element) throw new Error("Missing element");
  await act(async () => (element as HTMLElement).click());
  await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
}
const tab = (label: string) => [...container.querySelectorAll('[role="tab"]')].find((element) => element.textContent?.includes(label));
const launcherItem = (label: string) => [...document.querySelectorAll("[cmdk-item]")].find((element) => element.textContent?.includes(label));
const lastScrollTop = () => scrollTo.mock.calls.at(-1)?.[0]?.top;

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
  scrollTo = vi.spyOn(Element.prototype, "scrollTo") as unknown as MockInstance<(options?: ScrollToOptions) => void>;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockResolvedValue([]);
  vi.spyOn(api, "post").mockResolvedValue({});
});
afterEach(async () => {
  await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("keeps the scroll position of the tab left through the new-tab launcher", async () => {
  await render();
  scrollBody(2200);
  await click(container.querySelector('button[aria-label="Open a new tab"]'));
  await click(launcherItem("Added view"));
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Added view");
  await click(tab("Long view"));
  expect(container.querySelector("[data-testid=plugin-view]")?.textContent).toBe("Long view");
  expect(lastScrollTop()).toBe(2200);
});

it("still keeps the scroll position of a tab left through the tab strip", async () => {
  await render();
  scrollBody(1500);
  await click(tab("Short view"));
  scrollBody(0);
  await click(tab("Long view"));
  expect(lastScrollTop()).toBe(1500);
});
