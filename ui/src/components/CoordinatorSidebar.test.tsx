// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue, IssueSummary, Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { resetCoordinatorProjectVisitsForTests } from "@/lib/coordinator-recents";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { SIDEBAR_SHORTCUT_HINT_DELAY_MS } from "@/hooks/useSidebarNumberShortcuts";
import { CoordinatorSidebar } from "./CoordinatorSidebar";
import * as AgentChatPinModule from "./AgentChatPin";
import { PIN_PICKER_PAGE_SIZE } from "./SidebarPinnedAgentGrid";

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
  {
    id: "agent-mayer",
    companyId: COMPANY_ID,
    name: "Mayer",
    urlKey: "mayer",
    role: "general",
    title: "Chief of Staff",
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
  {
    id: "agent-speko",
    companyId: COMPANY_ID,
    name: "Speko",
    urlKey: "speko",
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
  { id: "chat-mayer", conversationAgentId: "agent-mayer", updatedAt: new Date(4_000), isUnreadForMe: false },
  { id: "chat-speko", conversationAgentId: "agent-speko", updatedAt: new Date(3_000), isUnreadForMe: false },
] as unknown as Issue[];

const TASK_PINNED_ID = "11111111-1111-4111-8111-111111111111";
const TASK_UNPINNED_ID = "22222222-2222-4222-8222-222222222222";

const mockRecentTasks: RecentTaskEntry[] = [
  {
    id: TASK_PINNED_ID,
    companyId: COMPANY_ID,
    title: "Set up hourly pull request follow-ups",
    identifier: "PAP-101",
    status: "in_progress",
    recordedAt: 6_000,
  },
  {
    id: TASK_UNPINNED_ID,
    companyId: COMPANY_ID,
    title: "Investigate and fix failed tests",
    identifier: "PAP-102",
    status: "done",
    recordedAt: 2_000,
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

const mockProjects: Project[] = [
  {
    id: "proj-alpha",
    companyId: COMPANY_ID,
    urlKey: "alpha",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Alpha Project",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "var(--chart-1)",
    icon: "rocket",
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "",
      effectiveLocalFolder: "",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date(1_000),
    updatedAt: new Date(4_500),
  },
  {
    id: "proj-beta",
    companyId: COMPANY_ID,
    urlKey: "beta",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Beta Project",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: null,
    icon: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "",
      effectiveLocalFolder: "",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date(1_000),
    updatedAt: new Date(4_000),
  },
];

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

const mockUpdatePinnedNavigation = vi.fn((_companyId: string, data: { pins: string[] }) =>
  Promise.resolve({ pins: data.pins, updatedAt: null }));
vi.mock("@/api/sidebarPreferences", () => ({
  sidebarPreferencesApi: {
    getPinnedNavigation: () => Promise.resolve({ pins: seededPins, updatedAt: null }),
    updatePinnedNavigation: (companyId: string, data: { pins: string[] }) => mockUpdatePinnedNavigation(companyId, data),
  },
}));

const mockOpenNewIssue = vi.fn();
const mockOpenNewProject = vi.fn();

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: mockOpenNewIssue, openNewProject: mockOpenNewProject }),
}));

let mockIsMobile = false;
let mockSidebarOpen = true;
const mockSetSidebarOpen = vi.fn();

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: mockIsMobile,
    sidebarOpen: mockSidebarOpen,
    setSidebarOpen: mockSetSidebarOpen,
  }),
}));

let mockSessionIsSuccess = true;
let mockHasMoreRecents = false;
let mockActiveAgentsOverride: Agent[] | undefined = undefined;
let mockChatsOverride: Issue[] | undefined = undefined;
const mockLoadMoreRecents = vi.fn();
const mockUseRecentTasksCalls: Array<{ companyId: string | null | undefined; userId: string | null | undefined }> = [];

vi.mock("@/hooks/useAgentChatNavigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAgentChatNavigation")>();
  return {
    ...actual,
    useAgentChatNavigation: () => ({
      companyId: COMPANY_ID,
      userId: mockSessionIsSuccess ? USER_ID : null,
      agents: { data: mockActiveAgentsOverride ?? mockAgents },
      chats: { data: mockChatsOverride ?? mockChats },
      session: { isSuccess: mockSessionIsSuccess },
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
  useRecentTasks: ({
    companyId,
    userId,
    pinnedTaskIds = [],
  }: {
    companyId: string | null | undefined;
    userId: string | null | undefined;
    pinnedTaskIds?: readonly string[];
  }) => {
    mockUseRecentTasksCalls.push({ companyId, userId });
    return {
      entries: mockRecentTasks,
      hasMore: mockHasMoreRecents,
      loadMore: mockLoadMoreRecents,
      pinnedTasks: mockTaskSummaries.filter((task) => pinnedTaskIds.includes(task.id)),
      storageKey: `recent:${COMPANY_ID}:${USER_ID}`,
    };
  },
}));

vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({
  useRecentTaskOpenWarmup: () => {},
}));

vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({
  useIssueNavigationPrefetch: () => ({}),
}));

vi.mock("./SidebarCompanyMenu", () => ({
  SidebarCompanyMenu: () => <div data-testid="company-menu">Paperclip</div>,
}));

let currentPath = "";
function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}

describe("CoordinatorSidebar pinned and recents deduplication", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    // Pins live in the query cache; render cache writes inside each synchronous act().
    notifyManager.setScheduler((callback) => callback());
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    seededPins = null;
    mockHasMoreRecents = false;
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    document.body.innerHTML = "";
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    vi.clearAllMocks();
    notifyManager.setScheduler(defaultScheduler);
  });

  function renderSidebar(
    initialPath = "/PAP/issues",
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), mockProjects);
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: USER_ID } });
    queryClient.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY_ID, USER_ID), { pins: seededPins, updatedAt: null });
    root = createRoot(container);
    const renderTree = () => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[initialPath]}>
            <Routes>
              <Route path="/:companyPrefix/*" element={<CoordinatorSidebar />} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>
    );
    act(() => {
      root!.render(renderTree());
    });
    return {
      rerender: () => {
        act(() => {
          root!.render(renderTree());
        });
      },
    };
  }

  function recentsText() {
    return container.querySelector('[role="region"][aria-label="Recents"]')?.textContent ?? "";
  }

  it("scrolls pinned shortcuts and Recents together, keeps primary destinations and the pinned agent grid outside the viewport, and paginates at its end", () => {
    mockHasMoreRecents = true;
    seedPins([`agent-chat:${COMPANY_ID}:agent-codie`, "/routines"]);
    renderSidebar("/PAP/decisions");

    const scroll = container.querySelector<HTMLDivElement>('[role="region"][aria-label="Sidebar shortcuts and recents"]')!;
    expect(scroll).toBeTruthy();
    const boundary = scroll.parentElement!;
    const primaryLinks = ["/PAP/chats", "/PAP/issues", "/PAP/decisions"];
    for (const href of primaryLinks) {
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

  it("omits pinned agents, tasks, and projects from Recents and updates when pinning or unpinning", () => {
    seedPins([
        `agent-chat:${COMPANY_ID}:agent-codie`,
        `agent-chat:${COMPANY_ID}:agent-mayer`,
        `task:${COMPANY_ID}:${TASK_PINNED_ID}`,
        `project:${COMPANY_ID}:proj-alpha`,
      ],
    );

    renderSidebar("/PAP/projects/alpha");

    const grid = container.querySelector('[data-slot="pinned-agent-grid"]');
    expect(grid?.querySelector('a[href="/PAP/chats/codie"]')).toBeTruthy();
    expect(grid?.querySelector('a[href="/PAP/chats/mayer"]')).toBeTruthy();
    expect(
      container.querySelector('button[aria-label="Unpin Set up hourly pull request follow-ups"]'),
    ).toBeTruthy();
    expect(container.querySelector('button[aria-label="Unpin Alpha Project"]')).toBeTruthy();

    const recentsBefore = recentsText();
    expect(recentsBefore).not.toContain("Codie");
    expect(recentsBefore).not.toContain("Mayer");
    expect(recentsBefore).not.toContain("Set up hourly pull request follow-ups");
    expect(recentsBefore).not.toContain("Alpha Project");
    expect(recentsBefore).toContain("Speko");
    expect(recentsBefore).toContain("Investigate and fix failed tests");

    const unpinAlpha = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Alpha Project"]')!;
    act(() => {
      unpinAlpha.click();
    });
    expect(recentsText()).toContain("Alpha Project");

    const pinSpeko = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Speko"]')!;
    act(() => {
      pinSpeko.click();
    });
    expect(container.querySelector('[data-slot="pinned-agent-grid"] a[href="/PAP/chats/speko"]')).toBeTruthy();
    expect(recentsText()).not.toContain("Speko");
  });

  it("hides the Recents section when every recent item is pinned", () => {
    seedPins([
        `agent-chat:${COMPANY_ID}:agent-codie`,
        `agent-chat:${COMPANY_ID}:agent-mayer`,
        `agent-chat:${COMPANY_ID}:agent-speko`,
        `task:${COMPANY_ID}:${TASK_PINNED_ID}`,
        `task:${COMPANY_ID}:${TASK_UNPINNED_ID}`,
      ],
    );

    renderSidebar("/PAP/issues");

    expect(container.querySelector('[role="region"][aria-label="Recents"]')).toBeNull();
  });

  it("shows Databases under More by default and allows pinning", () => {
    renderSidebar("/PAP/issues");

    expect(container.querySelector('a[href="/PAP/records"]')).toBeNull();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More workspace pages"]')!;
    act(() => {
      moreButton.click();
    });

    const moreDatabasesLink = document.body.querySelector<HTMLAnchorElement>('a[href="/PAP/records"]');
    expect(moreDatabasesLink?.textContent).toContain("Databases");

    const pinDatabases = document.body.querySelector<HTMLButtonElement>('button[aria-label="Pin Databases"]')!;
    act(() => {
      pinDatabases.click();
    });

    expect(container.querySelector('a[href="/PAP/records"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="Unpin Databases"]')).toBeTruthy();
    const moreContent = document.body.querySelector<HTMLElement>('[aria-label="More workspace pages"][tabindex="-1"]');
    expect(moreContent?.querySelector('a[href="/PAP/records"]')).toBeNull();
    expect(document.activeElement).toBe(moreContent?.querySelector('a[href="/PAP/agents/all"]'));
  });

  it("omits pinned destinations from More, collapses empty separator groups, and restores items when unpinned", () => {
    seedPins(["/routines", "/artifacts", "/agents/all", "/skills", "/apps"],
    );

    renderSidebar("/PAP/issues");

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More workspace pages"]')!;
    act(() => {
      moreButton.click();
    });

    const moreContent = () =>
      document.body.querySelector<HTMLElement>('[aria-label="More workspace pages"][tabindex="-1"]')!;

    expect(moreContent().querySelector('a[href="/PAP/routines"]')).toBeNull();
    expect(moreContent().querySelector('a[href="/PAP/artifacts"]')).toBeNull();
    expect(moreContent().querySelector('a[href="/PAP/agents/all"]')).toBeNull();
    expect(moreContent().querySelector('a[href="/PAP/skills"]')).toBeNull();
    expect(moreContent().querySelector('a[href="/PAP/apps"]')).toBeNull();

    expect(moreContent().querySelector('a[href="/PAP/search"]')).toBeTruthy();
    expect(moreContent().querySelector('a[href="/PAP/dashboard"]')).toBeTruthy();
    expect(moreContent().querySelector('a[href="/PAP/projects"]')).toBeTruthy();
    expect(moreContent().querySelector('a[href="/PAP/records"]')).toBeTruthy();
    expect(moreContent().querySelector('a[href="/PAP/activity"]')).toBeTruthy();
    expect(moreContent().querySelector('a[href="/PAP/settings"]')).toBeTruthy();

    expect(moreContent().querySelectorAll('[role="separator"]')).toHaveLength(1);

    const unpinSkills = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Skills"]')!;
    act(() => {
      unpinSkills.click();
    });

    expect(container.querySelector('a[href="/PAP/skills"]')).toBeNull();
    expect(moreContent().querySelector('a[href="/PAP/skills"]')).toBeTruthy();
    expect(moreContent().querySelectorAll('[role="separator"]')).toHaveLength(2);
  });

  it("closes and hides More when pinning the last destination from an open menu, moves focus to the pinned link, and restores More closed on unpin", () => {
    seedPins([
        "/search",
        "/dashboard",
        "/projects",
        "/routines",
        "/artifacts",
        "/records",
        "/agents/all",
        "/skills",
        "/apps",
        "/activity",
      ],
    );

    renderSidebar("/PAP/issues");

    const initialMoreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More workspace pages"]')!;
    act(() => {
      initialMoreButton.click();
    });

    const pinSettings = document.body.querySelector<HTMLButtonElement>('button[aria-label="Pin Settings"]')!;
    act(() => {
      pinSettings.focus();
      pinSettings.click();
    });

    expect(container.querySelector('button[aria-label="More workspace pages"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('a[href="/PAP/settings"]'));

    const unpinSettings = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Settings"]')!;
    act(() => {
      unpinSettings.click();
    });

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More workspace pages"]');
    expect(moreButton).toBeTruthy();
    expect(document.body.querySelector('[aria-label="More workspace pages"][tabindex="-1"]')).toBeNull();

    act(() => {
      moreButton!.click();
    });

    const moreContent = document.body.querySelector<HTMLElement>('[aria-label="More workspace pages"][tabindex="-1"]')!;
    expect(moreContent.querySelectorAll("a")).toHaveLength(1);
    expect(moreContent.querySelector('a[href="/PAP/settings"]')).toBeTruthy();
    expect(moreContent.querySelectorAll('[role="separator"]')).toHaveLength(0);
  });

  it("renders pinned and recent projects as direct links to their tasks page with a backgroundless project-colored icon", () => {
    seedPins([
      `project:${COMPANY_ID}:proj-alpha`,
      `project:${COMPANY_ID}:proj-beta`,
    ]);

    renderSidebar("/PAP/issues");

    const alphaLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]');
    expect(alphaLink).toBeTruthy();
    expect(alphaLink?.textContent).toContain("Alpha Project");
    expect(
      Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Alpha Project") || button.textContent?.includes("Beta Project"),
      ),
    ).toBeUndefined();

    const alphaIconSlot = alphaLink!.querySelector<HTMLElement>('[data-slot="sidebar-nav-icon"]');
    const alphaSvg = alphaIconSlot?.querySelector<SVGSVGElement>("svg.lucide-rocket");
    expect(alphaSvg).toBeTruthy();
    expect(alphaSvg?.parentElement).toBe(alphaIconSlot);
    expect(alphaSvg?.style.color).toBe("var(--chart-1)");
    expect(alphaSvg?.style.backgroundColor).toBe("");
    expect(alphaIconSlot?.style.backgroundColor).toBe("");

    const betaLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/beta/issues"]');
    expect(betaLink).toBeTruthy();
    expect(betaLink?.textContent).toContain("Beta Project");
    const betaSvg = betaLink!.querySelector<SVGSVGElement>('[data-slot="sidebar-nav-icon"] > svg.lucide-folder');
    expect(betaSvg).toBeTruthy();
    expect(betaSvg?.style.color).toBe("");
    expect(betaSvg?.style.backgroundColor).toBe("");
  });

  it("renders unpinned recent projects as direct links to their tasks page without expanding tasks in the sidebar", () => {
    renderSidebar("/PAP/projects/alpha");

    const recentsRegion = container.querySelector('[role="region"][aria-label="Recents"]')!;
    const recentProjectLink = recentsRegion.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]');
    expect(recentProjectLink).toBeTruthy();
    expect(recentProjectLink?.textContent).toContain("Alpha Project");
    expect(recentsRegion.querySelector('button[aria-expanded]')).toBeNull();

    const recentSvg = recentProjectLink!.querySelector<SVGSVGElement>('[data-slot="sidebar-nav-icon"] > svg.lucide-rocket');
    expect(recentSvg).toBeTruthy();
    expect(recentSvg?.style.color).toBe("var(--chart-1)");
    expect(recentSvg?.style.backgroundColor).toBe("");
  });

  it("shows a visited project in Recents, lets the user pin it directly from Recents, and persists the visit across reloads", () => {
    seedPins([]);
    renderSidebar("/PAP/projects/alpha/issues");

    const recentsRegion = () => container.querySelector('[role="region"][aria-label="Recents"]')!;
    expect(recentsRegion().querySelector('a[href="/PAP/projects/alpha/issues"]')).toBeTruthy();
    const firstRecentLink = recentsRegion().querySelector<HTMLAnchorElement>("a");
    expect(firstRecentLink?.getAttribute("href")).toBe("/PAP/projects/alpha/issues");

    const pinAlpha = recentsRegion().querySelector<HTMLButtonElement>('button[aria-label="Pin Alpha Project"]')!;
    expect(pinAlpha).toBeTruthy();
    act(() => {
      pinAlpha.click();
    });

    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/projects/alpha/issues"]')).toBeTruthy();
    expect(recentsRegion().querySelector('a[href="/PAP/projects/alpha/issues"]')).toBeNull();

    const unpinAlpha = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Alpha Project"]')!;
    act(() => {
      unpinAlpha.click();
    });
    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/projects/alpha/issues"]')).toBeNull();
    expect(recentsRegion().querySelector('a[href="/PAP/projects/alpha/issues"]')).toBeTruthy();

    act(() => {
      root?.unmount();
    });
    root = null;
    resetCoordinatorProjectVisitsForTests();
    renderSidebar("/PAP/issues");
    expect(recentsRegion().querySelector('a[href="/PAP/projects/alpha/issues"]')).toBeTruthy();
  });

  it("shows a New project plus button on a pinned Projects destination that opens the new project dialog", () => {
    seedPins(["/projects", "/routines", `project:${COMPANY_ID}:proj-alpha`]);

    renderSidebar("/PAP/issues");

    const projectsLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]');
    expect(projectsLink).toBeTruthy();

    const projectsRow = projectsLink!.closest(".design-sidebar-pinned-row");
    expect(projectsRow).toBeTruthy();
    expect(projectsRow?.getAttribute("data-has-quick-action")).toBe("true");

    const newProjectButton = projectsRow!.querySelector<HTMLButtonElement>('button[aria-label="New project"]');
    expect(newProjectButton).toBeTruthy();
    expect(newProjectButton?.querySelector("svg.lucide-plus")).toBeTruthy();

    act(() => {
      newProjectButton!.click();
    });
    expect(mockOpenNewProject).toHaveBeenCalledTimes(1);

    const routinesRow = container.querySelector<HTMLAnchorElement>('a[href="/PAP/routines"]')?.closest(".design-sidebar-pinned-row");
    expect(routinesRow?.querySelector('button[aria-label="New project"]')).toBeNull();
    expect(routinesRow?.getAttribute("data-has-quick-action")).toBeNull();

    const alphaProjectRow = container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/alpha/issues"]')?.closest(".design-sidebar-pinned-row");
    expect(alphaProjectRow?.querySelector('button[aria-label="New project"]')).toBeNull();
  });

  it("defers useRecentTasks until session settles to avoid duplicate __local_board__ fetches", () => {
    mockUseRecentTasksCalls.length = 0;
    mockSessionIsSuccess = false;
    try {
      renderSidebar("/PAP/issues");
      expect(mockUseRecentTasksCalls.at(-1)).toEqual({ companyId: null, userId: null });

      act(() => {
        root?.unmount();
      });
      root = null;
      mockSessionIsSuccess = true;
      renderSidebar("/PAP/issues");
      expect(mockUseRecentTasksCalls.at(-1)).toEqual({ companyId: COMPANY_ID, userId: USER_ID });
    } finally {
      mockSessionIsSuccess = true;
    }
  });

  it("excludes unread chats for terminated or removed agents from the Chat sidebar badge", () => {
    const terminatedAgent: Agent = {
      ...mockAgents[0]!,
      id: "agent-terminated",
      name: "Terminated Test",
      urlKey: "terminated-test",
      status: "terminated",
    };
    mockActiveAgentsOverride = [...mockAgents, terminatedAgent];
    mockChatsOverride = [
      { id: "chat-codie", conversationAgentId: "agent-codie", updatedAt: new Date(5_000), isUnreadForMe: true },
      { id: "chat-terminated", conversationAgentId: "agent-terminated", updatedAt: new Date(4_000), isUnreadForMe: true },
      { id: "chat-removed", conversationAgentId: "agent-missing", updatedAt: new Date(3_000), isUnreadForMe: true },
    ] as unknown as Issue[];
    try {
      renderSidebar("/PAP/chats/codie");
      const chatLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/chats"]');
      expect(chatLink).toBeTruthy();
      expect(chatLink?.querySelector('[aria-label*="unread chats"]')?.textContent).toBe("1");
    } finally {
      mockActiveAgentsOverride = undefined;
      mockChatsOverride = undefined;
    }
  });

  describe("Cmd+number", () => {
    const agentPin = (id: string) => `agent-chat:${COMPANY_ID}:${id}`;
    const projectPin = (id: string) => `project:${COMPANY_ID}:${id}`;
    const taskPin = `task:${COMPANY_ID}:${TASK_PINNED_ID}`;

    function keydown(init: KeyboardEventInit) {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, metaKey: true, ...init });
      act(() => void document.body.dispatchEvent(event));
      return event;
    }
    const pressNumber = (n: number) => keydown({ key: String(n), code: `Digit${n}` });

    /** Every numbered link in the sidebar, in DOM order. */
    const numberedLinks = () =>
      Array.from(container.querySelectorAll("[aria-keyshortcuts]")).map((link) => [
        link.getAttribute("aria-keyshortcuts"),
        link.getAttribute("href"),
      ]);

    beforeEach(() => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("numbers pinned agents, then pinned projects and tasks, and skips built-in pages and Recents", () => {
      // Pins interleave built-in pages with content, as a person can order them.
      seedPins(["/routines", projectPin("proj-alpha"), agentPin("agent-codie"), "/projects", taskPin, agentPin("agent-mayer")]);
      renderSidebar();
      expect(recentsText()).toContain("Investigate and fix failed tests");

      expect(numberedLinks()).toEqual([
        ["Meta+1", "/PAP/chats/codie"],
        ["Meta+2", "/PAP/chats/mayer"],
        ["Meta+3", "/PAP/projects/alpha/issues"],
        ["Meta+4", "/PAP/issues/PAP-101"],
      ]);

      expect(pressNumber(3).defaultPrevented).toBe(true);
      expect(currentPath).toBe("/PAP/projects/alpha/issues");
      pressNumber(4);
      expect(currentPath).toBe("/PAP/issues/PAP-101");
      pressNumber(1);
      expect(currentPath).toBe("/PAP/chats/codie");
      // Nothing is fifth, so the browser keeps the key.
      expect(pressNumber(5).defaultPrevented).toBe(false);
      expect(currentPath).toBe("/PAP/chats/codie");
    });

    it("shows the numbers on every included row while Cmd is held", () => {
      seedPins([agentPin("agent-codie"), "/routines", projectPin("proj-beta"), taskPin]);
      renderSidebar();
      const hints = () =>
        Array.from(container.querySelectorAll('[data-slot="sidebar-shortcut-hint"]')).map((hint) => hint.textContent);
      vi.useFakeTimers();
      keydown({ key: "Meta" });
      expect(hints()).toEqual([]);
      act(() => void vi.advanceTimersByTime(SIDEBAR_SHORTCUT_HINT_DELAY_MS));
      expect(hints()).toEqual(["1", "2", "3"]);
      expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/routines"] kbd')).toBeNull();
      act(() => void document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true })));
      expect(hints()).toEqual([]);
    });

    it("follows the new order after an unpin", () => {
      seedPins([agentPin("agent-codie"), projectPin("proj-alpha"), projectPin("proj-beta")]);
      renderSidebar();
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Alpha Project"]')!.click());
      expect(numberedLinks()).toEqual([
        ["Meta+1", "/PAP/chats/codie"],
        ["Meta+2", "/PAP/projects/beta/issues"],
      ]);
    });

    it("stops at nine across both sections", () => {
      mockActiveAgentsOverride = Array.from({ length: 8 }, (_, index) => ({
        ...mockAgents[0]!, id: `agent-${index + 1}`, name: `Agent ${index + 1}`, urlKey: `agent-${index + 1}`,
      }));
      try {
        seedPins([...mockActiveAgentsOverride.map((agent) => agentPin(agent.id)), projectPin("proj-alpha"), projectPin("proj-beta")]);
        renderSidebar();
        const links = numberedLinks();
        expect(links).toHaveLength(9);
        expect(links[8]).toEqual(["Meta+9", "/PAP/projects/alpha/issues"]);
      } finally {
        mockActiveAgentsOverride = undefined;
      }
    });
  });

  it("renders pinned agents in a top grid above New task and omits them from the lower pinned list by default", () => {
    seedPins([
      `agent-chat:${COMPANY_ID}:agent-codie`,
      "/routines",
      `agent-chat:${COMPANY_ID}:agent-mayer`,
    ]);

    renderSidebar("/PAP/chats/codie");

    const grid = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]');
    const newTaskButton = container.querySelector<HTMLButtonElement>('button[aria-label="New task"]');
    expect(grid).not.toBeNull();
    expect(newTaskButton).not.toBeNull();
    expect(Boolean(grid!.compareDocumentPosition(newTaskButton!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    const gridLinks = Array.from(grid!.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'));
    expect(gridLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/PAP/chats/codie",
      "/PAP/chats/mayer",
    ]);

    // Non-agent pins remain in the lower pinned list, while agent pins are not duplicated there.
    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/routines"]')).not.toBeNull();
    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/chats/codie"]')).toBeNull();
    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/chats/mayer"]')).toBeNull();
    expect(grid!.querySelector('[data-slot="sidebar-group-label"]')).toBeNull();
  });

  it("auto-surfaces unread agents without forcing a default agent when no agents are pinned", () => {
    mockChatsOverride = [
      { id: "chat-codie", conversationAgentId: "agent-codie", updatedAt: new Date(5_000), isUnreadForMe: false },
      { id: "chat-mayer", conversationAgentId: "agent-mayer", updatedAt: new Date(4_000), isUnreadForMe: false },
      { id: "chat-speko", conversationAgentId: "agent-speko", updatedAt: new Date(9_000), isUnreadForMe: true, unreadMessageCount: 2 },
    ] as unknown as Issue[];
    try {
      seedPins([]);
      renderSidebar("/PAP/issues");

      const grid = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]');
      expect(grid).not.toBeNull();
      const gridLinks = Array.from(grid!.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'));
      expect(gridLinks.map((link) => link.getAttribute("href"))).toEqual([
        "/PAP/chats/speko",
      ]);
      expect(grid!.querySelector('[data-slot="pin-agent-tile"]')).not.toBeNull();
    } finally {
      mockChatsOverride = undefined;
    }
  });

  it("shows the empty-state pin trigger instead of forcing a default agent when no agents are pinned or unread", () => {
    mockChatsOverride = [
      { id: "chat-codie", conversationAgentId: "agent-codie", updatedAt: new Date(5_000), isUnreadForMe: false },
      { id: "chat-mayer", conversationAgentId: "agent-mayer", updatedAt: new Date(4_000), isUnreadForMe: false },
    ] as unknown as Issue[];
    try {
      seedPins([]);
      renderSidebar("/PAP/issues");

      expect(container.querySelector('[data-slot="pinned-agent-grid"]')).toBeNull();
      expect(container.querySelector('[data-slot="pinned-agent-grid-empty"]')?.textContent).toContain("Pin agents to top");
    } finally {
      mockChatsOverride = undefined;
    }
  });

  it("keeps an unpinned agent visible with a Pin button while viewing its chat route after unread clears", () => {
    mockChatsOverride = [
      { id: "chat-codie", conversationAgentId: "agent-codie", updatedAt: new Date(5_000), isUnreadForMe: false },
      { id: "chat-speko", conversationAgentId: "agent-speko", updatedAt: new Date(9_000), isUnreadForMe: false, unreadMessageCount: 0 },
    ] as unknown as Issue[];
    try {
      seedPins([`agent-chat:${COMPANY_ID}:agent-codie`]);
      renderSidebar("/PAP/chats/speko");

      const grid = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]');
      expect(grid).not.toBeNull();
      const gridLinks = Array.from(grid!.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'));
      expect(gridLinks.map((link) => link.getAttribute("href"))).toEqual([
        "/PAP/chats/codie",
        "/PAP/chats/speko",
      ]);
      expect(gridLinks[1]?.getAttribute("aria-current")).toBe("page");
      expect(grid!.querySelector('button[aria-label="Pin Speko"]')).not.toBeNull();
      expect(grid!.querySelector('button[aria-label="Unpin Speko"]')).toBeNull();
    } finally {
      mockChatsOverride = undefined;
    }
  });

  it("renders the pinned agent grid and paginated picker within a deterministic linear work budget for a large roster", () => {
    const totalAgents = 250;
    const pinnedCount = 11;
    const largeRoster: Agent[] = Array.from({ length: totalAgents }, (_, index) => ({
      ...mockAgents[0]!,
      id: `agent-large-${String(index).padStart(3, "0")}`,
      name: `Roster Agent ${String(index).padStart(3, "0")}`,
      urlKey: `roster-agent-${String(index).padStart(3, "0")}`,
      title: `Engineer ${index}`,
    }));
    const largeChats = largeRoster.map((agent, index) => ({
      id: `chat-large-${index}`,
      conversationAgentId: agent.id,
      updatedAt: new Date(10_000 - index),
      isUnreadForMe: false,
    })) as unknown as Issue[];

    const maxPinKeyCalls = totalAgents * 8;
    let pinKeyCalls = 0;
    const realPinKey = AgentChatPinModule.agentChatPinKey;
    const pinKeySpy = vi.spyOn(AgentChatPinModule, "agentChatPinKey").mockImplementation((companyId, agentId) => {
      pinKeyCalls += 1;
      if (pinKeyCalls > maxPinKeyCalls) {
        throw new Error(`Exceeded deterministic work limit (${maxPinKeyCalls} agentChatPinKey calls)`);
      }
      return realPinKey(companyId, agentId);
    });

    mockActiveAgentsOverride = largeRoster;
    mockChatsOverride = largeChats;
    try {
      seedPins(largeRoster.slice(0, pinnedCount).map((agent) => realPinKey(COMPANY_ID, agent.id)));

      renderSidebar("/PAP/issues");

      const grid = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]');
      expect(grid).not.toBeNull();
      expect(grid!.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(pinnedCount);

      const openPicker = grid!.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!;
      act(() => {
        openPicker.click();
      });

      expect(document.body.querySelectorAll('[data-slot="pin-agent-option"]')).toHaveLength(PIN_PICKER_PAGE_SIZE);
      expect(document.body.querySelector('[data-slot="pin-agent-show-more"]')).not.toBeNull();
      expect(pinKeyCalls).toBeGreaterThan(0);
      expect(pinKeyCalls).toBeLessThanOrEqual(maxPinKeyCalls);
    } finally {
      pinKeySpy.mockRestore();
      mockActiveAgentsOverride = undefined;
      mockChatsOverride = undefined;
    }
  });

  it("hides unpin and drag controls by default on mobile/touch, reveals them via Edit/Done or long-press, and resets Edit mode when the drawer closes", () => {
    vi.useFakeTimers();
    mockIsMobile = true;
    mockSidebarOpen = true;
    try {
      seedPins(["/projects", "/routines"]);
      const { rerender } = renderSidebar("/PAP/issues");

      const aside = container.querySelector<HTMLElement>("aside.coordinator-sidebar")!;
      expect(aside.getAttribute("data-touch-sidebar")).toBe("true");
      expect(aside.getAttribute("data-sidebar-edit")).toBeNull();

      const editToggle = container.querySelector<HTMLButtonElement>('[data-slot="sidebar-edit-toggle"]')!;
      expect(editToggle).not.toBeNull();
      expect(editToggle.textContent).toBe("Edit");
      expect(editToggle.getAttribute("aria-pressed")).toBe("false");

      // By default on mobile/touch, drag handles are disabled/absent and unpin buttons are hidden,
      // while the + quick-add on Projects stays visible at the trailing edge.
      expect(container.querySelector('[data-sortable-handle-id="/projects"]')).toBeNull();
      expect(container.querySelector('[data-sortable-handle-id="/routines"]')).toBeNull();
      const unpinProjects = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Projects"]')!;
      expect(unpinProjects.className).toContain("opacity-0");
      expect(unpinProjects.className).toContain("pointer-events-none");
      const newProjectButton = container.querySelector<HTMLButtonElement>('button[aria-label="New project"]')!;
      expect(newProjectButton.className).toContain("opacity-100");
      expect(newProjectButton.className).toContain("right-3");

      // Tapping Edit enters Edit mode, revealing drag handles and unpin buttons.
      act(() => {
        editToggle.click();
      });
      expect(aside.getAttribute("data-sidebar-edit")).toBe("true");
      expect(editToggle.textContent).toBe("Done");
      expect(editToggle.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector('[data-sortable-handle-id="/projects"]')).not.toBeNull();
      expect(container.querySelector('[data-sortable-handle-id="/routines"]')).not.toBeNull();
      expect(container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Projects"]')?.className).toContain("opacity-100");
      expect(container.querySelector<HTMLButtonElement>('button[aria-label="New project"]')?.className).toContain("right-17");

      // Tapping Done exits Edit mode.
      act(() => {
        editToggle.click();
      });
      expect(aside.getAttribute("data-sidebar-edit")).toBeNull();
      expect(editToggle.textContent).toBe("Edit");
      expect(container.querySelector('[data-sortable-handle-id="/projects"]')).toBeNull();

      // Normal tap navigates and closes the mobile drawer (also proves mockSetSidebarOpen is wired).
      const projectsLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')!;
      mockSetSidebarOpen.mockClear();
      act(() => {
        projectsLink.click();
      });
      expect(mockSetSidebarOpen).toHaveBeenCalledWith(false);

      // Long-pressing a pinned nav row past 850ms enters Edit mode and suppresses release click navigation/drawer close.
      const createTouchPointerEvent = (type: string, pointerId: number, clientX: number, clientY: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
        Object.defineProperties(event, {
          pointerType: { value: "touch", configurable: true },
          pointerId: { value: pointerId, configurable: true },
          isPrimary: { value: true, configurable: true },
        });
        return event;
      };
      mockSetSidebarOpen.mockClear();
      const routinesLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/routines"]')!;
      const routinesRow = routinesLink.closest(".design-sidebar-pinned-row")!;
      act(() => {
        routinesRow.dispatchEvent(createTouchPointerEvent("pointerdown", 1, 16, 16));
        vi.advanceTimersByTime(1000);
        routinesRow.dispatchEvent(createTouchPointerEvent("pointerup", 1, 16, 16));
        routinesLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(aside.getAttribute("data-sidebar-edit")).toBe("true");
      expect(editToggle.textContent).toBe("Done");
      expect(mockSetSidebarOpen).not.toHaveBeenCalled();
      expect(routinesLink.getAttribute("aria-current")).toBeNull();

      // Closing the mobile drawer resets Edit mode cleanly.
      mockSidebarOpen = false;
      rerender();
      expect(container.querySelector<HTMLElement>("aside.coordinator-sidebar")?.getAttribute("data-sidebar-edit")).toBeNull();
    } finally {
      vi.useRealTimers();
      mockIsMobile = false;
      mockSidebarOpen = true;
    }
  });

  it("omits the Edit toggle on desktop and preserves hover-based pinned nav controls", () => {
    mockIsMobile = false;
    mockSidebarOpen = true;
    seedPins(["/projects", "/routines"]);
    renderSidebar("/PAP/issues");

    expect(container.querySelector('[data-slot="sidebar-edit-toggle"]')).toBeNull();
    expect(container.querySelector('[data-sortable-handle-id="/projects"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Unpin Projects"]')).not.toBeNull();
  });
});
