// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
const PIN_STORAGE_KEY = `paperclip.coordinator.pinned-nav.v1:${encodeURIComponent(USER_ID)}`;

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
    updatedAt: new Date(4_500),
  },
];

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

let mockSessionIsSuccess = true;
const mockUseRecentTasksCalls: Array<{ companyId: string | null | undefined; userId: string | null | undefined }> = [];

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({
    companyId: COMPANY_ID,
    userId: mockSessionIsSuccess ? USER_ID : null,
    agents: { data: mockAgents },
    chats: { data: mockChats },
    session: { isSuccess: mockSessionIsSuccess },
  }),
}));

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

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: ({ slotTypes, context }: { slotTypes: string[]; context: { companyPrefix: string | null } }) =>
    <div data-testid="plugin-slot" data-slot-types={slotTypes.join(",")} data-company-prefix={context.companyPrefix ?? ""} />,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: ({ placementZones }: { placementZones: string[] }) =>
    <div data-testid="plugin-launcher" data-zones={placementZones.join(",")} />,
}));

describe("CoordinatorSidebar pinned and recents deduplication", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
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
  });

  function renderSidebar(
    initialPath = "/PAP/issues",
    experimentalSettings: Record<string, boolean> = { enableRecords: false },
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), mockProjects);
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, experimentalSettings);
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

  function recentsText() {
    return container.querySelector('[role="region"][aria-label="Recents"]')?.textContent ?? "";
  }

  it("omits pinned agents, tasks, and projects from Recents and updates when pinning or unpinning", () => {
    localStorage.setItem(
      PIN_STORAGE_KEY,
      JSON.stringify([
        `agent-chat:${COMPANY_ID}:agent-codie`,
        `agent-chat:${COMPANY_ID}:agent-mayer`,
        `task:${COMPANY_ID}:${TASK_PINNED_ID}`,
        `project:${COMPANY_ID}:proj-alpha`,
      ]),
    );

    renderSidebar("/PAP/projects/alpha");

    expect(container.querySelector('button[aria-label="Unpin Codie"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="Unpin Mayer"]')).toBeTruthy();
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

    const unpinCodie = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Codie"]')!;
    act(() => {
      unpinCodie.click();
    });
    expect(recentsText()).toContain("Codie");

    const pinSpeko = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Speko"]')!;
    act(() => {
      pinSpeko.click();
    });
    expect(container.querySelector('button[aria-label="Unpin Speko"]')).toBeTruthy();
    expect(recentsText()).not.toContain("Speko");
  });

  it("renders plugin sidebar slots and launchers in the primary navigation", () => {
    renderSidebar("/PAP/issues");
    const navigation = container.querySelector('nav[aria-label="Workspace navigation"]');
    const slot = navigation?.querySelector("[data-testid='plugin-slot']");
    expect(slot?.getAttribute("data-slot-types")).toBe("sidebar");
    expect(slot?.getAttribute("data-company-prefix")).toBe("PAP");
    expect(navigation?.querySelector("[data-testid='plugin-launcher']")?.getAttribute("data-zones")).toBe("sidebar");
  });

  it("hides the Recents section when every recent item is pinned", () => {
    localStorage.setItem(
      PIN_STORAGE_KEY,
      JSON.stringify([
        `agent-chat:${COMPANY_ID}:agent-codie`,
        `agent-chat:${COMPANY_ID}:agent-mayer`,
        `agent-chat:${COMPANY_ID}:agent-speko`,
        `task:${COMPANY_ID}:${TASK_PINNED_ID}`,
        `task:${COMPANY_ID}:${TASK_UNPINNED_ID}`,
      ]),
    );

    renderSidebar("/PAP/issues");

    expect(container.querySelector('[role="region"][aria-label="Recents"]')).toBeNull();
  });

  it("hides Databases from More and Pinned navigation when enableRecords is disabled", () => {
    localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify(["/records"]));

    renderSidebar("/PAP/issues", { enableRecords: false });

    expect(document.body.querySelector('a[href="/PAP/records"]')).toBeNull();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More workspace pages"]')!;
    act(() => {
      moreButton.click();
    });

    expect(document.body.querySelector('a[href="/PAP/records"]')).toBeNull();
  });

  it("shows Databases under More by default and allows pinning when enableRecords is enabled", () => {
    renderSidebar("/PAP/issues", { enableRecords: true });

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
    localStorage.setItem(
      PIN_STORAGE_KEY,
      JSON.stringify(["/routines", "/artifacts", "/agents/all", "/skills", "/apps"]),
    );

    renderSidebar("/PAP/issues", { enableRecords: true });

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
    localStorage.setItem(
      PIN_STORAGE_KEY,
      JSON.stringify([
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
      ]),
    );

    renderSidebar("/PAP/issues", { enableRecords: true });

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
});
