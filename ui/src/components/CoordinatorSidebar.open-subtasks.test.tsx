// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { CoordinatorSidebar } from "./CoordinatorSidebar";

const fixture = vi.hoisted(() => {
  const task = (id: string, status: string, recordedAt = 0) => ({
    companyId: "company", parentId: "parent", id, identifier: null, title: id, status, recordedAt,
  });
  const parent = { ...task("parent", "blocked", 1), parentId: null, identifier: "TEST-1" };
  const review = { ...task("review", "in_progress", 2), displayStatus: "in_review", isUnreadForMe: true };
  return {
    signedIn: true, pathname: "/TEST/issues/TEST-1", task, review,
    entries: [task("finished", "done", 3), review, parent],
    wrap: ({ children }: { children: ReactNode }) => children,
    hide: () => null,
  };
});

vi.mock("@/hooks/useAgentChatNavigation", () => ({ useAgentChatNavigation: () => ({
  companyId: "company", userId: "viewer", agents: {}, chats: {}, session: { isSuccess: fixture.signedIn },
}) }));
vi.mock("@/hooks/useRecentTasks", () => ({ useRecentTasks: () => ({ entries: fixture.entries, pinnedTasks: [] }) }));
vi.mock("@/hooks/usePinnedNavigation", () => ({ usePinnedNavigation: () => ({ pins: [], canPin: false }), projectPinKey: fixture.hide }));
vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({ useRecentTaskOpenWarmup: fixture.hide }));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({ useResponsibilitiesEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useInboxMineIssues", () => ({ useInboxMinePrefetchHandlers: () => ({}) }));
vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({ useCoordinatorAttentionCount: () => 0 }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({}) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({}) }));
vi.mock("@/lib/company-projects-query", () => ({ companyProjectsQuery: () => ({ queryKey: ["projects"], queryFn: async () => [] }) }));
vi.mock("@/lib/router", () => ({ Link: fixture.hide, useLocation: () => ({ pathname: fixture.pathname }) }));
vi.mock("@/lib/utils", () => ({ agentRouteRef: fixture.hide, projectRouteRef: fixture.hide }));
vi.mock("@/lib/recent-tasks", () => ({ parseRecentActivityTimestamp: fixture.hide }));
vi.mock("./SidebarCompanyMenu", () => ({ SidebarCompanyMenu: fixture.hide }));
vi.mock("./SidebarNavItem", () => ({ SidebarNavItem: fixture.hide }));
vi.mock("./RecentTaskNavItem", () => ({
  recentTaskPathRef: fixture.hide,
  RecentTaskNavItem: ({ task }: { task: { id: string; isUnreadForMe?: boolean } }) =>
    <a data-unread={task.isUnreadForMe}>{task.id}</a>,
}));
vi.mock("./StatusIcon", () => ({ StatusIcon: fixture.hide }));
vi.mock("./SidebarSection", () => ({ SidebarSection: fixture.wrap }));
vi.mock("./TruncatedText", () => ({ TruncatedTextMarqueeProvider: fixture.wrap }));
vi.mock("./side-panel/use-scrollbar-while-scrolling", () => ({ useScrollbarWhileScrolling: () => fixture.hide }));
vi.mock("./ui/flyout", () => ({ Flyout: fixture.hide, FlyoutContent: fixture.hide, FlyoutTrigger: fixture.hide, FlyoutAppearanceProvider: fixture.wrap }));
vi.mock("./ui/button", () => ({ Button: fixture.hide }));
vi.mock("./ui/tooltip", () => ({ Tooltip: fixture.hide, TooltipContent: fixture.hide, TooltipTrigger: fixture.hide }));
vi.mock("./AgentAvatar", () => ({ AgentAvatar: fixture.hide }));
vi.mock("./AgentChatPin", () => ({ agentChatPinKey: fixture.hide }));
vi.mock("./PinnedNavigationList", () => ({ PinnedNavigationList: fixture.hide }));
vi.mock("./NavigationPinButton", () => ({ NavigationPinButton: fixture.hide }));
vi.mock("./SidebarProjectTasks", () => ({ SidebarProjectTasks: fixture.hide }));

it("mirrors only the active parent, expands open children once and restores history on navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient();
  const key = queryKeys.issues.listByDescendantRoot("company", "parent");
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => fixture.task(`work-${i}`, "todo")),
    { ...fixture.task("archived", "blocked"), isArchivedForMe: true },
    { ...fixture.task("blocker", "in_progress"), displayStatus: "blocked" },
    fixture.review,
  ];
  client.setQueryData(key, rows);
  const load = vi.fn(async () => rows);
  const detail = new QueryObserver(client, { queryKey: key, queryFn: load, staleTime: Infinity });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={client}><CoordinatorSidebar /></QueryClientProvider>);
  });
  const links = () => Array.from(container.querySelectorAll("a"), a => a.textContent);
  const toggle = () => container.querySelector<HTMLButtonElement>('[role="group"] button')!;
  const history = ["finished", "review", "parent"];
  let stop: (() => void) | undefined;
  try {
    await render();
    expect(links()).toEqual(history);
    await act(async () => { stop = detail.subscribe(() => {}); });
    expect(links().slice(0, 2)).toEqual(["review", "blocker"]);
    expect(links().filter(id => id === "review")).toHaveLength(1);
    expect(container.querySelector("a")?.getAttribute("data-unread")).toBe("true");
    expect(links()).not.toContain("archived");
    expect(toggle().textContent).toContain("2 more");
    await act(async () => { toggle().click(); });
    expect(links()).toContain("work-9");
    await act(async () => { toggle().click(); });
    expect(links()).not.toContain("work-9");
    await act(async () => { client.setQueryData(key, [fixture.task("new", "blocked")]); });
    expect(links()).toEqual(["new", ...history]);
    fixture.pathname = "/TEST/issues";
    await render();
    expect(links()).toEqual(history);
    fixture.pathname = "/TEST/issues/parent";
    await render();
    expect(links()[0]).toBe("new");
    await act(async () => { stop?.(); });
    expect(links()).toEqual(history);
    fixture.signedIn = false;
    await render();
    expect(links()).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
    stop?.();
    client.clear();
    vi.unstubAllGlobals();
  }
});
