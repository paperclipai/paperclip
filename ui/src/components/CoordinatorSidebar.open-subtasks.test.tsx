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
    parent, signedIn: true, pathname: "/TEST/issues/TEST-1", task, review,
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

it("puts an unseen review under its parent before nine completed children, including after Show less", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new QueryClient();
  const descendants = queryKeys.issues.listByDescendantRoot("company", "parent");
  const siblings = queryKeys.issues.listByParent("company", "parent");
  const finished = Array.from({ length: 21 }, (_, i) => fixture.task(`done-${i}`, "done", 30 - i));
  const rows = [...finished, fixture.review];
  const initial = fixture.entries;
  // Even a finished sibling with its own, newer history row belongs under the parent.
  fixture.entries = [finished[0], finished[20], fixture.parent];
  client.setQueryData(descendants, rows);
  client.setQueryData(siblings, rows);
  const load = vi.fn(async () => rows);
  const watch = (queryKey: readonly string[]) =>
    new QueryObserver(client, { queryKey, queryFn: load, staleTime: Infinity }).subscribe(() => {});
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={client}><CoordinatorSidebar /></QueryClientProvider>);
  });
  const links = (el: Element) => Array.from(el.querySelectorAll("a"), a => a.textContent);
  const group = () => container.querySelector('[aria-label="Subtasks of parent"]')!;
  const more = () => group().querySelector("button")!;
  const preview = ["review", ...finished.slice(0, 9).map(t => t.id)];
  let stop: (() => void) | undefined;
  try {
    await render();
    expect(links(container)).toEqual(["done-0", "done-20", "parent"]);
    await act(async () => { stop = watch(descendants); });
    expect(links(container)).toEqual(["parent", ...preview]);
    expect(links(group())).toEqual(preview);
    expect(group().querySelector("a")?.getAttribute("data-unread")).toBe("true");
    expect(more().textContent).toBe("Show more (12)");
    await act(async () => { more().click(); });
    expect(links(group())).toEqual(["review", ...finished.map(t => t.id)]);
    expect(more().textContent).toBe("Show less");
    fixture.pathname = "/TEST/issues/review";
    fixture.entries = [fixture.review, ...fixture.entries];
    await act(async () => { stop?.(); stop = watch(siblings); });
    await render();
    expect(links(group())).toHaveLength(22);
    await act(async () => { more().click(); });
    expect(links(container)).toEqual(["parent", ...preview]);
    const blocker = { ...fixture.task("blocker", "in_progress"), displayStatus: "blocked" };
    const tasks = Array.from({ length: 10 }, (_, i) => fixture.task(`work-${i}`, "todo"));
    await act(async () => { client.setQueryData(siblings, [
      ...finished, ...tasks, blocker, fixture.review, { ...fixture.task("archived", "blocked"), isArchivedForMe: true },
    ]); });
    expect(links(group())).toEqual(["review", "blocker", ...tasks.slice(0, 8).map(t => t.id)]);
    expect(more().textContent).toBe("Show more (23)");
    await act(async () => { client.setQueryData(siblings, [
      ...finished, { ...fixture.review, status: "done" }, { ...blocker, isUnreadForMe: true },
    ]); });
    expect(links(group())[0]).toBe("blocker");
    expect(links(group())).toContain("review");
    expect(links(group())).toHaveLength(10);
    fixture.pathname = "/TEST/issues/parent";
    await act(async () => { stop?.(); stop = watch(descendants); });
    await render();
    const next = [...finished, { ...fixture.review, status: "done" }];
    await act(async () => { client.setQueryData(descendants, next); });
    expect(more().textContent).toBe("Show more (12) · 1 unread");
    await act(async () => { client.setQueryData(descendants, rows); });
    expect(links(group())).toEqual(preview);
    const fold = () => container.querySelector<HTMLButtonElement>("button[aria-controls]")!;
    await act(async () => { fold().click(); });
    expect(links(container)).toEqual(["parent"]);
    await act(async () => { fold().click(); });
    expect(links(group())).toEqual(preview);
    await act(async () => { stop?.(); });
    expect(links(container)).toEqual(["done-0", "done-20", "review", "parent"]);
    fixture.pathname = "/TEST/issues";
    await render();
    expect(links(container)).toEqual(["done-0", "done-20", "review", "parent"]);
    fixture.signedIn = false;
    await render();
    expect(links(container)).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
    stop?.();
    client.clear();
    fixture.entries = initial;
    fixture.pathname = "/TEST/issues/TEST-1";
    fixture.signedIn = true;
    vi.unstubAllGlobals();
  }
});
