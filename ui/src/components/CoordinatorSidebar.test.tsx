// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionFeed, AttentionItem } from "@paperclipai/shared";
import { CoordinatorSidebar } from "./CoordinatorSidebar";
import { TooltipProvider } from "./ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ attention: vi.fn(), summary: vi.fn(), openNewIssue: vi.fn(), pathname: "/COO/issues", search: "", userId: "reviewer" as string | null, chats: [] as Array<{ id?: string; conversationAgentId?: string; updatedAt?: string; isUnreadForMe: boolean }>,
  recentTasks: [] as Array<Record<string, unknown>>, taskSummaries: [] as Array<Record<string, unknown>>, projects: [] as Array<Record<string, unknown>>, projectTasks: vi.fn(), enableCases: false, enableResponsibilities: false, agents: [] as Agent[] }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: fixture.userId }) }));
vi.mock("@/hooks/useAgentChatNavigation", () => ({ useAgentChatNavigation: () => ({
  companyId: "company", userId: fixture.userId, agents: { data: fixture.agents }, chats: { data: fixture.chats }, session: { isSuccess: true },
}) }));
vi.mock("@/hooks/useRecentTasks", () => ({ useRecentTasks: ({ pinnedTaskIds }: { pinnedTaskIds: string[] }) => ({
  entries: fixture.recentTasks, pinnedTasks: fixture.taskSummaries.filter(task => pinnedTaskIds.includes(String(task.id))),
}) }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: fixture.projectTasks } }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: fixture.openNewIssue }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("@/api/attention", () => ({ attentionApi: { list: fixture.attention, summary: fixture.summary } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: async () => ({ enableCases: fixture.enableCases, enableResponsibilities: fixture.enableResponsibilities }) } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => fixture.projects } }));
vi.mock("./SidebarCompanyMenu", () => ({ SidebarCompanyMenu: () => null }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: fixture.pathname, search: fixture.search }),
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => <a href={to} {...props}>{children}</a>,
  NavLink: ({ to, children, className, state: _state, end: _end, ...props }: {
    to: string; children: ReactNode; className?: string | ((state: { isActive: boolean }) => string); state?: unknown; end?: boolean;
  }) => <a href={to} className={typeof className === "function" ? className({ isActive: false }) : className} {...props}>{children}</a>,
}));

const pending = (id: string) => ({ id, sourceKind: "issue_thread_interaction", subject: { id, kind: "interaction", status: "pending" },
  createdAt: "2026-10-20T12:00:00Z", activityAt: "2026-10-20T12:00:00Z" }) as AttentionItem;
function feed(items: AttentionItem[], mineCount = items.length): AttentionFeed {
  return { companyId: "company", generatedAt: "2026-10-27T12:00:00Z", totalCount: items.length, deskBadgeCount: mineCount,
    viewCounts: { mine: mineCount, unassigned: 0, company: 0, archived: 0, all: items.length }, nextCursor: null, countsBySourceKind: {} as AttentionFeed["countsBySourceKind"], items };
}

function summary(items: AttentionItem[], mineCount = items.length) {
  const { items: _items, nextCursor: _cursor, ...counts } = feed(items, mineCount);
  return counts;
}

let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); fixture.userId = "reviewer"; fixture.pathname = "/COO/issues"; fixture.search = "";
  fixture.chats = []; fixture.recentTasks = []; fixture.taskSummaries = []; fixture.projects = []; fixture.enableCases = false; fixture.enableResponsibilities = false; fixture.agents = [];
  fixture.summary.mockResolvedValue(summary([pending("question"), pending("review")]));
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe("Coordinator pinned pages", () => {
  const navigation = () => container.querySelector('nav[aria-label="Workspace navigation"]')!;
  const pinnedPage = (to: string) => navigation().querySelector(`a[href="${to}"]`);
  async function click(label: string) {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    await flush();
  }

  const pinStorageKey = "paperclip.coordinator.pinned-nav.v1:reviewer";
  const allPages = ["/search", "/dashboard", "/projects", "/routines", "/artifacts", "/agents/all", "/skills", "/apps", "/activity", "/settings"];
  const morePopover = () => document.querySelector('[data-slot="popover-content"]');
  const moreButton = () => navigation().querySelector('button[aria-label="More workspace pages"]');
  const moreRows = () => Array.from(morePopover()!.children).map(row =>
    `${row.querySelector('[role="separator"]') ? "| " : ""}${row.querySelector("a")!.getAttribute("href")}`);

  it("leaves pinned pages out of More", async () => {
    localStorage.setItem(pinStorageKey, JSON.stringify(["/projects", "/routines"]));
    await renderSidebar();
    await click("More workspace pages");
    expect(morePopover()!.querySelector('a[href="/projects"]')).toBeNull();
    expect(morePopover()!.querySelector('a[href="/routines"]')).toBeNull();
    expect(morePopover()!.querySelector('a[href="/artifacts"]')).not.toBeNull();
    expect(morePopover()!.querySelector('button[aria-label^="Unpin"]')).toBeNull();
  });

  it("hides More when every page is pinned and shows it again after an unpin", async () => {
    localStorage.setItem(pinStorageKey, JSON.stringify(allPages));
    await renderSidebar();
    expect(moreButton()).toBeNull();
    await click("Unpin Projects");
    expect(moreButton()).not.toBeNull();
    await click("More workspace pages");
    expect(moreRows()).toEqual(["/projects"]);
  });

  it("closes More and focuses the new pin when the last page is pinned from More", async () => {
    localStorage.setItem(pinStorageKey, JSON.stringify(allPages.filter(page => page !== "/settings")));
    await renderSidebar();
    await click("More workspace pages");
    await click("Pin Settings");
    expect(moreButton()).toBeNull();
    expect(morePopover()).toBeNull();
    expect(document.activeElement).toBe(pinnedPage("/settings"));
  });

  it("keeps More closed after another tab pins its last page and a page is unpinned later", async () => {
    localStorage.setItem(pinStorageKey, JSON.stringify(allPages.filter(page => page !== "/settings")));
    await renderSidebar();
    await click("More workspace pages");
    expect(morePopover()).not.toBeNull();
    // Another tab pins the last page while More is open here.
    await act(async () => {
      localStorage.setItem(pinStorageKey, JSON.stringify(allPages));
      window.dispatchEvent(new StorageEvent("storage", { key: pinStorageKey }));
    });
    await flush();
    expect(moreButton()).toBeNull();
    await click("Unpin Projects");
    expect(moreButton()).not.toBeNull();
    expect(morePopover()).toBeNull();
  });

  it("starts each group of pages in More after a divider, whichever pages are pinned", async () => {
    await renderSidebar();
    await click("More workspace pages");
    expect(moreRows()).toEqual(["/search", "/dashboard", "/projects", "/routines", "/artifacts", "/agents/all",
      "| /skills", "/apps", "/activity", "/settings"]);
    await act(async () => {
      localStorage.setItem(pinStorageKey, JSON.stringify(["/search", "/skills"]));
      window.dispatchEvent(new StorageEvent("storage", { key: pinStorageKey }));
    });
    expect(moreRows()).toEqual(["/dashboard", "/projects", "/routines", "/artifacts", "/agents/all",
      "| /apps", "/activity", "/settings"]);
  });

  it("keeps Cases in its own group after a divider", async () => {
    fixture.enableCases = true;
    localStorage.setItem(pinStorageKey, JSON.stringify(["/settings"]));
    await renderSidebar();
    await click("More workspace pages");
    expect(moreRows().slice(-2)).toEqual(["/activity", "| /cases"]);
  });
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); container.remove(); });
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function renderSidebar() {
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider><CoordinatorSidebar /></TooltipProvider></QueryClientProvider>));
  await flush();
}
