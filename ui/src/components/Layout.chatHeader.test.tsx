// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Layout } from "./Layout";
import { queryKeys } from "@/lib/queryKeys";

const mockSidebarState = {
  sidebarOpen: true,
  setSidebarOpen: vi.fn(),
  toggleSidebar: vi.fn(),
  isMobile: false,
};

let mockExperimentalDecChatLayout = true;
let mockExperimentalProjectBasedChats = false;

vi.mock("../api/health", () => ({
  healthApi: {
    get: vi.fn().mockResolvedValue({ status: "ok", deploymentMode: "local_trusted" }),
  },
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => mockSidebarState,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", name: "Paperclip", issuePrefix: "PAP", status: "active" }],
    loading: false,
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP", status: "active" },
    selectedCompanyId: "company-1",
    selectionSource: "manual",
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openOnboarding: vi.fn() }),
}));

vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({
    panelContent: <div data-testid="mock-panel-body">Panel Body</div>,
    panelVisible: true,
    panelShowsArtifact: false,
    togglePanelVisible: vi.fn(),
    setPanelVisible: vi.fn(),
  }),
}));

vi.mock("../context/ToastContext", () => ({
  useOptionalToastActions: () => null,
}));

vi.mock("@/context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, userId: "user-1" }),
}));

vi.mock("@/hooks/useBrowserTimeZoneSync", () => ({
  useBrowserTimeZoneSync: () => {},
}));

vi.mock("@/hooks/useReportPresence", () => ({
  useReportPresence: () => {},
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));

vi.mock("../hooks/useCompanyPageMemory", () => ({
  useCompanyPageMemory: () => {},
}));

vi.mock("../hooks/useKeyboardShortcuts", () => ({
  useKeyboardShortcuts: () => {},
}));

vi.mock("../hooks/useMobileNavVisibility", () => ({
  useMobileNavVisibility: () => true,
}));

vi.mock("../hooks/useMobileVisualViewport", () => ({
  useMobileVisualViewport: () => ({ current: null }),
}));

vi.mock("../hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: true }),
}));

vi.mock("@/lib/experimental-dec-chat-layout", () => ({
  useExperimentalDecChatLayout: () => mockExperimentalDecChatLayout,
}));

vi.mock("@/lib/experimental-project-based-chats", () => ({
  useExperimentalProjectBasedChats: () => mockExperimentalProjectBasedChats,
}));

vi.mock("../plugins/slots", () => ({
  PluginSlotMount: () => null,
  resolveRouteSidebarSlot: () => null,
  usePluginSlots: () => ({ slots: [] }),
}));

vi.mock("./Sidebar", () => ({
  Sidebar: ({ children }: { children?: ReactNode }) => <nav data-testid="global-workspace-sidebar">{children}</nav>,
}));

vi.mock("./AgentConversationsSidebar", () => ({
  AgentConversationsSidebar: ({
    mobileSwitcher,
    topNavSwitcher,
    topNavActions,
    compact,
  }: {
    mobileSwitcher?: boolean;
    topNavSwitcher?: boolean;
    topNavActions?: boolean;
    compact?: boolean;
  }) => (
    <div
      data-testid={
        mobileSwitcher
          ? "agent-chat-mobile-switcher"
          : topNavSwitcher
            ? "agent-chat-top-nav-switcher"
            : topNavActions
              ? "agent-chat-top-nav-actions"
              : compact
                ? "agent-chat-compact-switcher"
                : "agent-chat-sidebar"
      }
    />
  ),
}));

vi.mock("./BreadcrumbBar", () => ({
  BreadcrumbBar: ({
    taskDetailLayout = false,
    showPropertiesToggle = taskDetailLayout,
    titleAddon,
    toolbarAction,
  }: {
    taskDetailLayout?: boolean;
    showPropertiesToggle?: boolean;
    titleAddon?: ReactNode;
    toolbarAction?: ReactNode;
  }) => (
    <header
      data-testid="breadcrumb-bar"
      data-task-detail-layout={String(taskDetailLayout)}
      data-show-properties-toggle={String(showPropertiesToggle)}
    >
      {titleAddon}
      {toolbarAction}
    </header>
  ),
}));

vi.mock("./PropertiesPanel", () => ({
  PropertiesPanel: ({ taskDetailLayout = false }: { taskDetailLayout?: boolean }) => (
    <aside data-testid="properties-panel" data-task-detail-layout={String(taskDetailLayout)} />
  ),
}));

vi.mock("./MobileBottomNav", () => ({ MobileBottomNav: () => null }));
vi.mock("./DeferredCommandPalette", () => ({ DeferredCommandPalette: () => null }));
vi.mock("./ToastViewport", () => ({ ToastViewport: () => null }));
vi.mock("./AnnouncementWell", () => ({ AnnouncementWell: () => null }));
vi.mock("./PluginAppShellOverlays", () => ({ PluginAppShellOverlays: () => null }));
vi.mock("./WorktreeBanner", () => ({ WorktreeBanner: () => null }));
vi.mock("./DevRestartBanner", () => ({ DevRestartBanner: () => null }));
vi.mock("./StandaloneBrowserControls", () => ({ StandaloneBrowserControls: () => null }));
vi.mock("./SidebarAccountMenu", () => ({ SidebarAccountMenu: () => null }));
vi.mock("./SidebarConnectApps", () => ({ SidebarConnectApps: () => null }));
vi.mock("./BoardDialogs", () => ({ BoardDialogs: () => null }));
vi.mock("./CloudTrialGate", () => ({ CloudTrialGate: () => null }));
vi.mock("./ai-connections/AiProviderConnectHostDialog", () => ({ AiProviderConnectHostDialog: () => null }));

describe("Layout desktop Chat and Task detail top header alignment", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockSidebarState.isMobile = false;
    mockSidebarState.sidebarOpen = true;
    mockExperimentalDecChatLayout = true;
    mockExperimentalProjectBasedChats = false;
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
    vi.clearAllMocks();
  });

  function renderAt(path: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    if (!root) root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/:companyPrefix" element={<Layout />}>
                <Route path="chats" element={<div>Chats Landing</div>} />
                <Route path="chats/:agentRef" element={<div>Agent Chat</div>} />
                <Route path="issues/:issueId" element={<div>Task Detail</div>} />
                <Route path="projects/:projectId" element={<div>Project Detail</div>} />
                <Route path="projects/:projectId/issues" element={<div>Project Issues</div>} />
                <Route path="projects/:projectId/configuration" element={<div>Project Configuration</div>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("places the desktop Dec chat header inside the left column beside PropertiesPanel so right-pane tabs align at the top", async () => {
    mockExperimentalDecChatLayout = true;
    mockExperimentalProjectBasedChats = false;
    await act(async () => {
      renderAt("/PAP/chats/mayer");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const panel = container.querySelector('[data-testid="properties-panel"]') as HTMLElement | null;
    const main = container.querySelector("#main-content") as HTMLElement | null;

    expect(contentRow).not.toBeNull();
    expect(breadcrumbs).toHaveLength(1);
    expect(panel).not.toBeNull();
    expect(main).not.toBeNull();

    const header = breadcrumbs[0]!;
    // Header is inside the left column of .app-content-row, not spanning above .app-content-row
    expect(contentRow!.contains(header)).toBe(true);
    expect(panel!.parentElement).toBe(contentRow);
    expect(panel!.getAttribute("data-task-detail-layout")).toBe("true");
    // Left column wraps both the header and main, and sits beside PropertiesPanel
    const leftColumn = contentRow!.firstElementChild as HTMLElement;
    expect(leftColumn).not.toBe(panel);
    expect(leftColumn.contains(header)).toBe(true);
    expect(leftColumn.contains(main)).toBe(true);
    expect(leftColumn.classList.contains("flex-col")).toBe(true);
    expect(main!.closest("[data-composer-drop-pane]")).toBe(main!.parentElement);

    // Chat header keeps top-nav switcher, kebab actions, and right-pane toggle in the left column
    expect(header.getAttribute("data-task-detail-layout")).toBe("false");
    expect(header.getAttribute("data-show-properties-toggle")).toBe("true");
    expect(header.querySelectorAll('[data-testid="agent-chat-top-nav-switcher"]')).toHaveLength(1);
    expect(header.querySelectorAll('[data-testid="agent-chat-top-nav-actions"]')).toHaveLength(1);
  });

  it("places the desktop sidebar chat header inside the left column above the agent list and conversation, beside PropertiesPanel", async () => {
    mockExperimentalDecChatLayout = false;
    await act(async () => {
      renderAt("/PAP/chats/mayer");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const panel = container.querySelector('[data-testid="properties-panel"]') as HTMLElement | null;
    const sidebar = container.querySelector('[data-testid="agent-chat-sidebar"]') as HTMLElement | null;
    const main = container.querySelector("#main-content") as HTMLElement | null;

    expect(contentRow).not.toBeNull();
    expect(breadcrumbs).toHaveLength(1);
    expect(panel).not.toBeNull();
    expect(sidebar).not.toBeNull();
    expect(main).not.toBeNull();

    const header = breadcrumbs[0]!;
    const leftColumn = contentRow!.firstElementChild as HTMLElement;
    expect(contentRow!.contains(header)).toBe(true);
    expect(panel!.parentElement).toBe(contentRow);
    expect(leftColumn.contains(header)).toBe(true);
    expect(leftColumn.contains(sidebar)).toBe(true);
    expect(leftColumn.contains(main)).toBe(true);
    expect(header.getAttribute("data-task-detail-layout")).toBe("false");
    expect(header.getAttribute("data-show-properties-toggle")).toBe("true");
  });

  it("renders a single inset header on desktop Task detail pages beside PropertiesPanel", async () => {
    await act(async () => {
      renderAt("/PAP/issues/PAP-15581");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const panel = container.querySelector('[data-testid="properties-panel"]') as HTMLElement | null;

    expect(contentRow).not.toBeNull();
    expect(breadcrumbs).toHaveLength(1);
    expect(contentRow!.contains(breadcrumbs[0]!)).toBe(true);
    expect(breadcrumbs[0]!.getAttribute("data-task-detail-layout")).toBe("true");
    expect(breadcrumbs[0]!.getAttribute("data-show-properties-toggle")).toBe("true");
    expect(panel!.parentElement).toBe(contentRow);
    expect(panel!.getAttribute("data-task-detail-layout")).toBe("true");
  });

  it("keeps the sticky top breadcrumb bar above content on mobile Chat pages", async () => {
    mockSidebarState.isMobile = true;
    await act(async () => {
      renderAt("/PAP/chats/mayer");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const mobileSwitcher = container.querySelector('[data-testid="agent-chat-mobile-switcher"]');
    const panel = container.querySelector('[data-testid="properties-panel"]');

    expect(contentRow).not.toBeNull();
    expect(breadcrumbs).toHaveLength(1);
    expect(contentRow!.contains(breadcrumbs[0]!)).toBe(false);
    expect(mobileSwitcher).not.toBeNull();
    expect(panel?.getAttribute("data-task-detail-layout")).toBe("false");
  });

  it("places the desktop Project chat header inside the left column beside PropertiesPanel when Project-based chats is enabled", async () => {
    mockExperimentalProjectBasedChats = true;
    await act(async () => {
      renderAt("/PAP/projects/paperclip-core/issues");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const panel = container.querySelector('[data-testid="properties-panel"]') as HTMLElement | null;

    expect(contentRow).not.toBeNull();
    expect(breadcrumbs).toHaveLength(1);
    expect(contentRow!.contains(breadcrumbs[0]!)).toBe(true);
    expect(breadcrumbs[0]!.getAttribute("data-task-detail-layout")).toBe("false");
    expect(breadcrumbs[0]!.getAttribute("data-show-properties-toggle")).toBe("true");
    expect(panel!.getAttribute("data-task-detail-layout")).toBe("true");
  });

  it("keeps the standard full-width header on project configuration pages even when Project-based chats is enabled", async () => {
    mockExperimentalProjectBasedChats = true;
    await act(async () => {
      renderAt("/PAP/projects/paperclip-core/configuration");
    });

    const contentRow = container.querySelector(".app-content-row") as HTMLDivElement | null;
    const breadcrumbs = container.querySelectorAll('[data-testid="breadcrumb-bar"]');
    const panel = container.querySelector('[data-testid="properties-panel"]') as HTMLElement | null;

    expect(breadcrumbs).toHaveLength(1);
    expect(contentRow!.contains(breadcrumbs[0]!)).toBe(false);
    expect(panel!.getAttribute("data-task-detail-layout")).toBe("false");
  });
});
