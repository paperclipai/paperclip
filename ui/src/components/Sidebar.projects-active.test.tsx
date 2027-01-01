// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { Sidebar } from "./Sidebar";
import { DesignSidebar } from "./DesignSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mockProjects: Project[] = [
  {
    id: "proj-marketing",
    companyId: COMPANY_ID,
    urlKey: "marketing",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Marketing",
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
    updatedAt: new Date(2_000),
  },
];

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));

vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  countVisibleUnreadChats: () => 0,
  useAgentChatNavigation: () => ({
    chats: { data: [] },
    agents: { data: [] },
  }),
}));

vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useChatInitialLoadSettled", () => ({
  useChatInitialLoadSettled: () => true,
}));

vi.mock("@/hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 0, failedRuns: 0 }),
}));

vi.mock("@/hooks/useInboxMineIssues", () => ({
  useInboxMinePrefetchHandlers: () => ({}),
}));

vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({ enabled: false, refetchInterval: false }),
  usePublishSharedQueryData: () => {},
}));

vi.mock("@/hooks/useResourceMemberships", () => ({
  isStarred: () => true,
  starredResourceIds: () => ["proj-marketing"],
  useResourceMemberships: () => ({ isSuccess: true, data: [] }),
  useResourceMembershipMutation: () => ({ isPending: false, variables: undefined, mutate: vi.fn() }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewProject: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn() }),
}));

vi.mock("./SidebarCompanyMenu", () => ({
  SidebarCompanyMenu: () => <div data-testid="company-menu">Paperclip</div>,
}));

vi.mock("./SidebarAgents", () => ({
  SidebarAgents: () => null,
}));

vi.mock("./SidebarRecentTasks", () => ({
  SidebarRecentTasks: () => null,
}));

vi.mock("./SidebarAccountMenu", () => ({
  SidebarAccountMenu: () => null,
}));

vi.mock("./SidebarConnectApps", () => ({
  SidebarConnectApps: () => null,
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
}));

describe("Sidebar Projects active highlighting", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    notifyManager.setScheduler((callback) => callback());
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    notifyManager.setScheduler(defaultScheduler);
  });

  function renderAt(initialEntry: string, element: React.ReactElement) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), mockProjects);
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, {
      enableIsolatedWorkspaces: false,
      enableGoalsSidebarLink: false,
    });
    root = createRoot(container);
    act(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[initialEntry]}>
              <Routes>
                <Route path="/:companyPrefix/*" element={element} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  it("highlights Projects on /projects but only the starred project on project sub-pages in ClassicSidebar", () => {
    renderAt("/PAP/projects", <Sidebar />);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/marketing/issues"]')?.className).not.toContain("bg-sidebar-accent text-sidebar-accent-foreground");

    for (const path of ["/PAP/projects/marketing", "/PAP/projects/marketing/issues", "/PAP/projects/marketing/overview"]) {
      act(() => {
        root?.unmount();
      });
      root = null;
      renderAt(path, <Sidebar />);
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current"), path).toBeNull();
      expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects/marketing/issues"]')?.className, path).toContain("bg-sidebar-accent text-sidebar-accent-foreground");
    }
  });

  it("highlights Projects on /projects but not on project sub-pages in DesignSidebar", () => {
    renderAt("/PAP/projects", <DesignSidebar onNewTask={() => {}} />);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current")).toBe("page");

    act(() => {
      root?.unmount();
    });
    root = null;
    renderAt("/PAP/projects/marketing/issues", <DesignSidebar onNewTask={() => {}} />);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/PAP/projects"]')?.getAttribute("aria-current")).toBeNull();
  });
});
