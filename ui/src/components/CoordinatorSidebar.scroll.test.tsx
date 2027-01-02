// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue, IssueSummary, Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { CoordinatorSidebar } from "./CoordinatorSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
let seededPins: string[] | null = null;
function seedPins(pins: string[]) { seededPins = pins; }

const mockAgents: Agent[] = [
  {
    id: "agent-codie",
    companyId: COMPANY_ID,
    name: "Codie",
    urlKey: "codie",
    role: "engineer",
    title: "Engineer",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "claude_local",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(1_000),
    updatedAt: new Date(1_000),
  },
];

const mockChats = [
  { id: "chat-codie", conversationAgentId: "agent-codie", updatedAt: new Date(5_000), isUnreadForMe: false },
] as unknown as Issue[];

const TASK_ID = "11111111-1111-4111-8111-111111111111";

const mockRecentTasks: RecentTaskEntry[] = [
  {
    id: TASK_ID,
    companyId: COMPANY_ID,
    title: "Set up hourly pull request follow-ups",
    identifier: "PAP-101",
    status: "in_progress",
    recordedAt: 6_000,
  },
];

const mockTaskSummaries: IssueSummary[] = mockRecentTasks.map((task) => ({
  id: task.id,
  companyId: task.companyId,
  identifier: task.identifier,
  title: task.title,
  status: task.status,
  priority: "medium",
  projectId: null,
  assigneeAgentId: null,
  assigneeUserId: null,
  updatedAt: new Date(task.recordedAt),
  isUnreadForMe: false,
  isParticipantForMe: true,
  isRecentEligibleForMe: true,
  isArchivedForMe: false,
})) as unknown as IssueSummary[];

const mockProjects: Project[] = [];

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/api/sidebarPreferences", () => ({
  sidebarPreferencesApi: {
    getPinnedNavigation: () => Promise.resolve({ pins: seededPins, updatedAt: null }),
    updatePinnedNavigation: (_companyId: string, data: { pins: string[] }) =>
      Promise.resolve({ pins: data.pins, updatedAt: null }),
  },
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewProject: vi.fn() }),
}));

let mockIsMobile = false;

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: mockIsMobile,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
  }),
}));

let mockHasMoreRecents = false;
const mockLoadMoreRecents = vi.fn();

vi.mock("@/hooks/useAgentChatNavigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAgentChatNavigation")>();
  return {
    ...actual,
    useAgentChatNavigation: () => ({
      companyId: COMPANY_ID,
      userId: USER_ID,
      agents: { data: mockAgents },
      chats: { data: mockChats },
      session: { isSuccess: true },
    }),
  };
});

vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({
  useCoordinatorAttentionCount: () => 0,
}));

vi.mock("@/hooks/useInboxMineIssues", () => ({
  useInboxMinePrefetchHandlers: () => ({}),
}));

vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useRecentTasks", () => ({
  useRecentTasks: ({ pinnedTaskIds = [] }: { pinnedTaskIds?: readonly string[] }) => ({
    entries: mockRecentTasks,
    hasMore: mockHasMoreRecents,
    loadMore: mockLoadMoreRecents,
    pinnedTasks: mockTaskSummaries.filter((task) => pinnedTaskIds.includes(task.id)),
    storageKey: `recent:${COMPANY_ID}:${USER_ID}`,
  }),
}));

vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({
  useRecentTaskOpenWarmup: () => {},
}));

vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({
  useIssueNavigationPrefetch: () => ({}),
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
}));

vi.mock("./SidebarCompanyMenu", () => ({
  SidebarCompanyMenu: () => <div data-testid="company-menu">Paperclip</div>,
}));

describe("CoordinatorSidebar scrolling layout", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    notifyManager.setScheduler((callback) => callback());
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
    seededPins = null;
    mockHasMoreRecents = false;
    mockIsMobile = false;
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    document.body.innerHTML = "";
    localStorage.clear();
    vi.clearAllMocks();
    notifyManager.setScheduler(defaultScheduler);
  });

  function renderSidebar(initialPath = "/PAP/decisions") {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), mockProjects);
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: USER_ID } });
    queryClient.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY_ID, USER_ID), { pins: seededPins, updatedAt: null });
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/:companyPrefix/*" element={<CoordinatorSidebar />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  it("scrolls pinned shortcuts and Recents together on desktop, keeps primary destinations and the pinned agent grid outside the viewport, and paginates at its end", () => {
    mockHasMoreRecents = true;
    seedPins([`agent-chat:${COMPANY_ID}:agent-codie`, "/routines"]);
    renderSidebar("/PAP/decisions");

    const scroll = container.querySelector<HTMLDivElement>('[role="region"][aria-label="Sidebar shortcuts and recents"]')!;
    expect(scroll).toBeTruthy();
    const boundary = scroll.parentElement!;
    for (const href of ["/PAP/chats", "/PAP/issues", "/PAP/decisions"]) {
      const link = container.querySelector(`a[href="${href}"]`)!;
      expect(link).toBeTruthy();
      expect(scroll.contains(link)).toBe(false);
    }
    const grid = container.querySelector('[data-slot="pinned-agent-grid"]');
    expect(grid).toBeTruthy();
    expect(scroll.contains(grid)).toBe(false);
    expect(scroll.contains(container.querySelector('button[aria-label="Unpin Routines"]'))).toBe(true);
    expect(scroll.contains(container.querySelector('button[aria-label="More workspace pages"]'))).toBe(true);
    expect(scroll.contains(container.querySelector('[role="region"][aria-label="Recents"]'))).toBe(true);
    expect(boundary.dataset.overflowTop).toBe("false");

    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 900 },
    });
    act(() => { scroll.scrollTop = 200; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(boundary.dataset.overflowTop).toBe("true");
    expect(mockLoadMoreRecents).not.toHaveBeenCalled();

    act(() => { scroll.scrollTop = 670; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(mockLoadMoreRecents).toHaveBeenCalledTimes(1);
    act(() => { scroll.scrollTop = 0; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(boundary.dataset.overflowTop).toBe("false");

    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Collapse Recents"]')!.click(); });
    mockLoadMoreRecents.mockClear();
    act(() => { scroll.scrollTop = 680; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(mockLoadMoreRecents).not.toHaveBeenCalled();
  });

  it("removes the fixed top section and top separator on mobile so the full sidebar scrolls as one unified container", () => {
    mockIsMobile = true;
    mockHasMoreRecents = true;
    seedPins([`agent-chat:${COMPANY_ID}:agent-codie`, "/projects", "/routines"]);
    renderSidebar("/PAP/decisions");

    expect(container.querySelector(".design-sidebar-fixed-primary")).toBeNull();
    expect(container.querySelector('[role="region"][aria-label="Sidebar shortcuts and recents"]')).toBeNull();

    const scroll = container.querySelector<HTMLDivElement>('[role="region"][aria-label="Sidebar navigation"]')!;
    expect(scroll).toBeTruthy();
    const boundary = scroll.parentElement!;
    expect(boundary.dataset.unified).toBe("true");
    expect(boundary.dataset.overflowTop).toBe("false");

    const grid = container.querySelector('[data-slot="pinned-agent-grid"]');
    const newTaskButton = container.querySelector('button[aria-label="New task"]');
    expect(grid).toBeTruthy();
    expect(newTaskButton).toBeTruthy();
    expect(scroll.contains(grid)).toBe(true);
    expect(scroll.contains(newTaskButton)).toBe(true);

    for (const href of ["/PAP/chats", "/PAP/issues", "/PAP/decisions", "/PAP/projects", "/PAP/routines"]) {
      const link = container.querySelector(`a[href="${href}"]`)!;
      expect(link).toBeTruthy();
      expect(scroll.contains(link)).toBe(true);
    }
    expect(scroll.contains(container.querySelector('button[aria-label="More workspace pages"]'))).toBe(true);
    expect(scroll.contains(container.querySelector('[role="region"][aria-label="Recents"]'))).toBe(true);

    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 900 },
    });
    act(() => { scroll.scrollTop = 200; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(boundary.dataset.overflowTop).toBe("false");
    expect(mockLoadMoreRecents).not.toHaveBeenCalled();

    act(() => { scroll.scrollTop = 670; scroll.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(boundary.dataset.overflowTop).toBe("false");
    expect(mockLoadMoreRecents).toHaveBeenCalledTimes(1);
  });
});
