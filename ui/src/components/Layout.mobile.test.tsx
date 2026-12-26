// @vitest-environment jsdom

import { act, useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Layout } from "./Layout";
import { PanelProvider, usePanel } from "../context/PanelContext";
import { Layout as ProductionLayout } from "./Layout.production";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  accountSessionQueryOptions,
  experimentalSettingsQueryOptions,
  liveRunsQueryOptions,
} from "@/api/companies-query";
import { authApi } from "@/api/auth";
import { heartbeatsApi } from "@/api/heartbeats";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

const mockSidebarState = {
  sidebarOpen: true,
  setSidebarOpen: vi.fn(),
  toggleSidebar: vi.fn(),
  isMobile: true,
};

const mockUsePluginSlots = vi.fn();
const mockHealthGet = vi.fn();
const mockSidebarMount = vi.fn();
const mockSidebarUnmount = vi.fn();

vi.mock("../api/health", () => ({
  healthApi: {
    get: (...args: unknown[]) => mockHealthGet(...args),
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

const panelMode = vi.hoisted(() => ({ real: false }));
vi.mock("../context/PanelContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/PanelContext")>();
  const stub = {
    panelContent: null,
    panelVisible: false,
    panelShowsArtifact: false,
    togglePanelVisible: vi.fn(),
    setPanelVisible: vi.fn(),
    restoreCoordinatorPanel: vi.fn(),
  };
  return { ...actual, usePanel: () => (panelMode.real ? actual.usePanel() : stub) };
});

vi.mock("../context/ToastContext", () => ({
  useOptionalToastActions: () => null,
}));

vi.mock("@/context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

const coordinatorPreference = vi.hoisted(() => ({ enabled: false, userId: "user-1" }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => coordinatorPreference,
}));

vi.mock("@/hooks/useBrowserTimeZoneSync", () => ({
  useBrowserTimeZoneSync: () => {},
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

vi.mock("../plugins/slots", () => ({
  PluginSlotMount: () => <div data-testid="plugin-sidebar-slot">Plugin Sidebar</div>,
  resolveRouteSidebarSlot: (slots: Array<{ id: string; displayName: string }>) => slots[0] ?? null,
  usePluginSlots: (...args: unknown[]) => mockUsePluginSlots(...args),
}));

vi.mock("./Sidebar", () => ({
  Sidebar: ({ children }: { children?: ReactNode }) => {
    useEffect(() => {
      mockSidebarMount();
      return () => {
        mockSidebarUnmount();
      };
    }, []);
    return (
      <nav data-testid="global-workspace-sidebar">
        <button type="button">Global Workspace Sidebar</button>
        {children}
      </nav>
    );
  },
}));

vi.mock("./Sidebar.production", () => ({
  Sidebar: () => (
    <nav data-testid="global-workspace-sidebar">
      <button type="button">Global Workspace Sidebar</button>
    </nav>
  ),
}));

vi.mock("./CompanySettingsSidebar.production", () => ({
  CompanySettingsSidebar: () => <div data-testid="settings-sidebar">Settings Sidebar</div>,
}));

vi.mock("./AppsSidebar.production", () => ({
  AppsSidebar: () => <div data-testid="apps-sidebar">Apps Sidebar</div>,
}));

vi.mock("./AppConnectionSidebar.production", () => ({
  AppDetailSidebar: () => <div data-testid="app-detail-sidebar">App Detail Sidebar</div>,
}));

vi.mock("./SidebarShell.production", () => ({
  SidebarShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("./SecondarySidebar.production", () => ({
  SecondarySidebar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("./SidebarAccountMenu.production", () => ({
  SidebarAccountMenu: () => <div data-testid="account-menu" />,
}));

vi.mock("./BreadcrumbBar.production", () => ({
  BreadcrumbBar: () => (
    <div data-testid="breadcrumb-bar">
      <button type="button" aria-label="Open sidebar">Open sidebar</button>
    </div>
  ),
}));

vi.mock("./AgentContextualSidebar", () => ({
  AgentContextualSidebar: ({ agentRef }: { agentRef: string }) => (
    <div data-testid="agent-contextual-sidebar">Agent Sidebar: {agentRef}</div>
  ),
  AgentContextualMobileNav: ({ agentRef }: { agentRef: string }) => (
    <nav data-testid="agent-contextual-mobile-nav">Agent Mobile Tabs: {agentRef}</nav>
  ),
}));

vi.mock("./CompanySettingsSidebar", () => ({
  CompanySettingsSidebar: () => <div data-testid="settings-sidebar">Settings Sidebar</div>,
}));

vi.mock("./access/CompanySettingsNav", () => ({
  CompanySettingsNav: () => <div data-testid="settings-mobile-nav">Settings Mobile Nav</div>,
}));

vi.mock("./AppsSidebar", () => ({
  AppsSidebar: () => <div data-testid="apps-sidebar">Apps Sidebar</div>,
  AppsMobileNav: () => <div data-testid="apps-mobile-nav">Apps Mobile Nav</div>,
  appsRouteHasMobileNav: (pathname: string, hasDeveloperTabs: boolean) => {
    if (pathname.replace(/\/+$/, "").endsWith("/apps/chat/connect")) return false;
    if (/\/apps\/chat\/([^/]+)(?:\/(?:settings|access|conversations|activity)|\/reviews(?:\/[^/]+)?)?\/?$/.test(pathname)) {
      return true;
    }
    return hasDeveloperTabs;
  },
  useAppsDeveloperTabs: () => [],
}));

vi.mock("./AppConnectionSidebar", () => ({
  AppDetailSidebar: () => <div data-testid="app-detail-sidebar">App Detail Sidebar</div>,
  AppDetailMobileNav: () => <div data-testid="app-detail-mobile-nav">App Detail Mobile Nav</div>,
}));

vi.mock("./AgentConversationsSidebar", () => ({
  AgentConversationsSidebar: ({ mobileSwitcher }: { mobileSwitcher?: boolean }) => (
    <div data-testid={mobileSwitcher ? "agent-chat-mobile-switcher" : "agent-chat-sidebar"}>
      {mobileSwitcher ? "Chat Switcher" : "Chat Sidebar"}
    </div>
  ),
}));

vi.mock("./MobileBottomNav", () => ({
  MobileBottomNav: ({ visible }: { visible: boolean }) => (
    <nav data-testid="mobile-bottom-nav" data-visible={String(visible)}>
      Bottom Nav
    </nav>
  ),
}));

vi.mock("./BreadcrumbBar", () => ({
  BreadcrumbBar: () => (
    <div data-testid="breadcrumb-bar">
      <button type="button" aria-label="Open sidebar">Open sidebar</button>
    </div>
  ),
}));

vi.mock("./PropertiesPanel", () => ({ PropertiesPanel: () => null }));
vi.mock("./CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("./KeyboardShortcutsCheatsheet", () => ({ KeyboardShortcutsCheatsheet: () => null }));
vi.mock("./ToastViewport", () => ({ ToastViewport: () => null }));
vi.mock("./AnnouncementWell", () => ({ AnnouncementWell: () => null }));
vi.mock("./PluginAppShellOverlays", () => ({ PluginAppShellOverlays: () => null }));
vi.mock("./WorktreeBanner", () => ({ WorktreeBanner: () => null }));
vi.mock("./DevRestartBanner", () => ({ DevRestartBanner: () => null }));
vi.mock("./StandaloneBrowserControls", () => ({ StandaloneBrowserControls: () => null }));
vi.mock("./SidebarAccountMenu", () => ({ SidebarAccountMenu: () => <div data-testid="account-menu" /> }));
vi.mock("./BoardDialogs", () => ({ BoardDialogs: () => null }));
vi.mock("./CloudTrialGate", () => ({ CloudTrialGate: () => null }));

describe("Layout mobile drawer & contextual navigation", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockSidebarState.sidebarOpen = true;
    mockSidebarState.isMobile = true;
    mockUsePluginSlots.mockReturnValue({ slots: [] });
    mockHealthGet.mockResolvedValue({ status: "ok", deploymentMode: "local_trusted" });
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
    panelMode.real = false;
    coordinatorPreference.enabled = false;
    coordinatorPreference.userId = "user-1";
    localStorage.clear();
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
                <Route path="agents/:agentId/:tab" element={<div>Agent Page</div>} />
                <Route path="apps/chat/connect" element={<div>Chat Connect Page</div>} />
                <Route path="custom-plugin" element={<div>Plugin Page</div>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("renders inline mobile tabs on Agent Detail, opens drawer to global Workspace nav, and layers drawer backdrop above hidden MobileBottomNav", async () => {
    await act(async () => {
      renderAt("/PAP/agents/codexcoder/overview");
    });

    expect(container.querySelector('[data-testid="agent-contextual-mobile-nav"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="global-workspace-sidebar"]')).not.toBeNull();

    const switcher = container.querySelector('[data-slot="mobile-drawer-switcher"]');
    expect(switcher).not.toBeNull();
    const buttons = Array.from(switcher!.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Workspace", "Agent"]);

    await act(async () => {
      buttons[1]!.click();
    });
    expect(container.querySelector('[data-testid="agent-contextual-sidebar"]')).not.toBeNull();

    flushSync(() => {
      buttons[0]!.click();
    });
    expect(container.querySelector('[data-testid="global-workspace-sidebar"]')).not.toBeNull();

    const bottomNav = container.querySelector('[data-testid="mobile-bottom-nav"]');
    const backdrop = container.querySelector('[data-slot="mobile-drawer-backdrop"]');
    const drawer = container.querySelector('[data-mobile-drawer="true"]');
    expect(bottomNav?.getAttribute("data-visible")).toBe("false");
    expect(backdrop).not.toBeNull();
    expect(drawer).not.toBeNull();
    expect(Boolean(bottomNav!.compareDocumentPosition(backdrop!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(backdrop!.compareDocumentPosition(drawer!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it("never traps mobile drawer on plugin routeSidebar routes without inline nav: provides Workspace escape button", () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [{ id: "custom-sidebar", displayName: "Wiki" }],
    });
    renderAt("/PAP/custom-plugin");

    expect(container.querySelector('[data-testid="plugin-sidebar-slot"]')).not.toBeNull();

    const workspaceBtn = Array.from(
      container.querySelectorAll('[data-slot="mobile-drawer-switcher"] button'),
    ).find((b) => b.textContent?.includes("Workspace")) as HTMLButtonElement;
    expect(workspaceBtn).toBeDefined();

    flushSync(() => {
      workspaceBtn.click();
    });
    expect(container.querySelector('[data-testid="global-workspace-sidebar"]')).not.toBeNull();
  });

  it("opens the mobile drawer to the contextual setup sidebar on /apps/chat/connect where no inline bar is rendered", async () => {
    await act(async () => {
      renderAt("/PAP/apps/chat/connect?provider=slack");
    });

    expect(container.querySelector('[data-testid="apps-mobile-nav"]')).toBeNull();
    expect(container.querySelector('[data-testid="apps-sidebar"]')).not.toBeNull();

    const workspaceBtn = Array.from(
      container.querySelectorAll('[data-slot="mobile-drawer-switcher"] button'),
    ).find((b) => b.textContent?.includes("Workspace")) as HTMLButtonElement;
    expect(workspaceBtn).toBeDefined();

    flushSync(() => {
      workspaceBtn.click();
    });
    expect(container.querySelector('[data-testid="global-workspace-sidebar"]')).not.toBeNull();
  });

  it("marks closed mobile drawer inert in ProductionLayout and returns focus to menu button when closed", () => {
    function renderProductionAt(path: string) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
      if (!root) root = createRoot(container);
      flushSync(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="/:companyPrefix" element={<ProductionLayout />}>
                  <Route path="tasks" element={<div>Tasks Page</div>} />
                </Route>
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    }

    mockSidebarState.sidebarOpen = false;
    renderProductionAt("/PAP/tasks");

    const closedDrawer = container.querySelector('[data-mobile-drawer="true"]') as HTMLDivElement | null;
    expect(closedDrawer).not.toBeNull();
    expect(closedDrawer?.hasAttribute("inert") || Boolean(closedDrawer?.inert)).toBe(true);

    mockSidebarState.setSidebarOpen.mockImplementation((next: boolean) => {
      mockSidebarState.sidebarOpen = next;
      renderProductionAt("/PAP/tasks");
    });

    const menuButton = container.querySelector('button[aria-label="Open sidebar"]') as HTMLButtonElement;
    expect(menuButton).not.toBeNull();

    mockSidebarState.sidebarOpen = true;
    renderProductionAt("/PAP/tasks");
    const openDrawer = container.querySelector('[data-mobile-drawer="true"]') as HTMLDivElement;
    expect(openDrawer.hasAttribute("inert")).toBe(false);

    const drawerButton = openDrawer.querySelector("button") as HTMLButtonElement;
    drawerButton.focus();
    expect(document.activeElement).toBe(drawerButton);

    const backdrop = container.querySelector('[data-slot="mobile-drawer-backdrop"]') as HTMLButtonElement;
    expect(backdrop).not.toBeNull();
    flushSync(() => {
      backdrop.click();
    });
    expect(document.activeElement).toBe(menuButton);
  });

  it("closes mobile drawer on Escape and restores focus to menu button in Layout", () => {
    mockSidebarState.setSidebarOpen.mockImplementation((next: boolean) => {
      mockSidebarState.sidebarOpen = next;
      renderAt("/PAP/agents/codexcoder/overview");
    });

    mockSidebarState.sidebarOpen = true;
    renderAt("/PAP/agents/codexcoder/overview");
    const menuButton = container.querySelector('button[aria-label="Open sidebar"]') as HTMLButtonElement;
    const openDrawer = container.querySelector('[data-mobile-drawer="true"]') as HTMLDivElement;
    const drawerButton = openDrawer.querySelector("button") as HTMLButtonElement;
    drawerButton.focus();
    expect(document.activeElement).toBe(drawerButton);

    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    expect(mockSidebarState.sidebarOpen).toBe(false);
    expect(document.activeElement).toBe(menuButton);
  });

  it.each([
    ["Layout", Layout],
    ["ProductionLayout", ProductionLayout],
  ] as const)(
    "does not open the mobile sidebar on a left-edge swipe right in %s, while preserving swipe-left to close",
    (_label, LayoutComponent) => {
      const dispatchTouch = (type: "touchstart" | "touchend" | "touchcancel", x: number, y: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
        const point = [{ clientX: x, clientY: y }];
        Object.defineProperty(event, "touches", { value: type === "touchstart" ? point : [] });
        Object.defineProperty(event, "changedTouches", { value: point });
        document.dispatchEvent(event);
      };

      const renderLayout = () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
        if (!root) root = createRoot(container);
        flushSync(() => {
          root!.render(
            <QueryClientProvider client={queryClient}>
              <MemoryRouter initialEntries={["/PAP/tasks"]}>
                <Routes>
                  <Route path="/:companyPrefix" element={<LayoutComponent />}>
                    <Route path="tasks" element={<div>Task Page</div>} />
                  </Route>
                </Routes>
              </MemoryRouter>
            </QueryClientProvider>,
          );
        });
      };

      // Closed sidebar: left-edge swipe right (browser back gesture) must NOT open the sidebar.
      mockSidebarState.sidebarOpen = false;
      mockSidebarState.isMobile = true;
      renderLayout();

      dispatchTouch("touchstart", 10, 200);
      dispatchTouch("touchend", 140, 205);
      expect(mockSidebarState.setSidebarOpen).not.toHaveBeenCalled();

      // Open sidebar: vertical swipe does not close it.
      mockSidebarState.sidebarOpen = true;
      renderLayout();

      dispatchTouch("touchstart", 200, 100);
      dispatchTouch("touchend", 120, 220);
      expect(mockSidebarState.setSidebarOpen).not.toHaveBeenCalled();

      // Open sidebar: cancelled touch does not close it.
      dispatchTouch("touchstart", 200, 200);
      dispatchTouch("touchcancel", 150, 200);
      dispatchTouch("touchend", 120, 205);
      expect(mockSidebarState.setSidebarOpen).not.toHaveBeenCalled();

      // Open sidebar: horizontal swipe left closes it.
      dispatchTouch("touchstart", 200, 200);
      dispatchTouch("touchend", 120, 205);
      expect(mockSidebarState.setSidebarOpen).toHaveBeenCalledWith(false);
    },
  );

  it.each([
    ["Layout", Layout, "/PAP/agents/codexcoder/overview", "agents/:agentId/:tab"],
    ["ProductionLayout", ProductionLayout, "/PAP/tasks", "tasks"],
  ] as const)(
    "keeps %s health query fresh for 5 minutes when devServer is disabled while preserving devServer polling and explicit invalidation",
    async (_label, LayoutComponent, initialPath, childPath) => {
      vi.useFakeTimers();
      try {
        mockHealthGet.mockReset();
        mockHealthGet.mockResolvedValue({
          status: "ok",
          deploymentMode: "authenticated",
          devServer: { enabled: false },
        });
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
        root = createRoot(container);

        const renderLayout = () => {
          flushSync(() => {
            root!.render(
              <QueryClientProvider client={queryClient}>
                <MemoryRouter initialEntries={[initialPath]}>
                  <Routes>
                    <Route path="/:companyPrefix" element={<LayoutComponent />}>
                      <Route path={childPath} element={<div>Child Page</div>} />
                    </Route>
                  </Routes>
                </MemoryRouter>
              </QueryClientProvider>,
            );
          });
        };

        renderLayout();
        await vi.advanceTimersByTimeAsync(0);
        expect(mockHealthGet).toHaveBeenCalledTimes(1);

        // Remount after 45s (past global 30s staleTime, within 5m health staleTime) -> 0 refetch.
        flushSync(() => root!.unmount());
        await vi.advanceTimersByTimeAsync(45_000);
        root = createRoot(container);
        renderLayout();
        await vi.advanceTimersByTimeAsync(0);
        expect(mockHealthGet).toHaveBeenCalledTimes(1);

        // Explicit invalidation still refreshes immediately.
        mockHealthGet.mockResolvedValue({
          status: "ok",
          deploymentMode: "local_trusted",
          devServer: { enabled: true },
        });
        await queryClient.invalidateQueries({ queryKey: queryKeys.health });
        expect(mockHealthGet).toHaveBeenCalledTimes(2);

        // When devServer.enabled becomes true, 2s polling remains active.
        await vi.advanceTimersByTimeAsync(2_100);
        expect(mockHealthGet).toHaveBeenCalledTimes(3);

        queryClient.clear();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps Sidebar mounted and hides it with hidden/inert/aria-hidden across mobile drawer pane and route transitions", async () => {
    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    function RouteHarness({ label }: { label: string }) {
      navigateFn = useNavigate();
      return <div>{label}</div>;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/agents/codexcoder/overview"]}>
            <Routes>
              <Route path="/:companyPrefix" element={<Layout />}>
                <Route path="tasks" element={<RouteHarness label="Tasks" />} />
                <Route path="agents/:agentId/:tab" element={<RouteHarness label="Agent" />} />
                <Route path="apps/chat/connect" element={<RouteHarness label="Chat Connect" />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const getSidebarWrapper = () =>
      container.querySelector('[data-testid="global-workspace-sidebar"]')?.parentElement as HTMLDivElement | null;

    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(false);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBeNull();
    expect(Boolean(getSidebarWrapper()?.hasAttribute("inert") || getSidebarWrapper()?.inert)).toBe(false);

    // Switch mobile drawer to contextual pane -> Sidebar stays mounted, hidden + inert + aria-hidden
    const buttons = Array.from(container.querySelectorAll('[data-slot="mobile-drawer-switcher"] button')) as HTMLButtonElement[];
    await act(async () => {
      buttons[1]!.click();
    });
    expect(container.querySelector('[data-testid="agent-contextual-sidebar"]')).not.toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(true);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBe("true");
    expect(Boolean(getSidebarWrapper()?.hasAttribute("inert") || getSidebarWrapper()?.inert)).toBe(true);

    // Switch back to Workspace pane -> Sidebar becomes visible without remounting
    flushSync(() => {
      buttons[0]!.click();
    });
    expect(container.querySelector('[data-testid="agent-contextual-sidebar"]')).toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(false);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBeNull();
    expect(Boolean(getSidebarWrapper()?.hasAttribute("inert") || getSidebarWrapper()?.inert)).toBe(false);

    // Navigate to a route whose default mobile drawer pane is contextual (/apps/chat/connect)
    await act(async () => {
      navigateFn!("/PAP/apps/chat/connect?provider=slack");
    });
    expect(container.querySelector('[data-testid="apps-sidebar"]')).not.toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(true);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBe("true");

    // Navigate to a primary route (/tasks) -> Sidebar returns visible with 0 unmounts
    await act(async () => {
      navigateFn!("/PAP/tasks");
    });
    expect(container.querySelector('[data-testid="apps-sidebar"]')).toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(false);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBeNull();
  });

  it("keeps Sidebar mounted and hides it with hidden/inert/aria-hidden when desktop contextual sidebar replaces primary sidebar", async () => {
    mockSidebarState.isMobile = false;
    mockSidebarState.sidebarOpen = true;

    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    function RouteHarness({ label }: { label: string }) {
      navigateFn = useNavigate();
      return <div>{label}</div>;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/tasks"]}>
            <Routes>
              <Route path="/:companyPrefix" element={<Layout />}>
                <Route path="tasks" element={<RouteHarness label="Tasks" />} />
                <Route path="company/settings" element={<RouteHarness label="Settings" />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const getSidebarWrapper = () =>
      container.querySelector('[data-testid="global-workspace-sidebar"]')?.parentElement as HTMLDivElement | null;

    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(false);
    expect(getSidebarWrapper()?.classList.contains("min-w-0")).toBe(true);
    expect(getSidebarWrapper()?.parentElement?.classList.contains("min-w-0")).toBe(true);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBeNull();

    // Navigate to Company Settings (replacesPrimarySidebar === true)
    await act(async () => {
      navigateFn!("/PAP/company/settings");
    });
    expect(container.querySelector('[data-testid="settings-sidebar"]')).not.toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(true);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBe("true");
    expect(Boolean(getSidebarWrapper()?.hasAttribute("inert") || getSidebarWrapper()?.inert)).toBe(true);

    // Navigate back to Tasks -> Sidebar visible again with 0 unmounts
    await act(async () => {
      navigateFn!("/PAP/tasks");
    });
    expect(container.querySelector('[data-testid="settings-sidebar"]')).toBeNull();
    expect(mockSidebarMount).toHaveBeenCalledTimes(1);
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);
    expect(getSidebarWrapper()?.classList.contains("hidden")).toBe(false);
    expect(getSidebarWrapper()?.classList.contains("min-w-0")).toBe(true);
    expect(getSidebarWrapper()?.parentElement?.classList.contains("min-w-0")).toBe(true);
    expect(getSidebarWrapper()?.getAttribute("aria-hidden")).toBeNull();
    expect(Boolean(getSidebarWrapper()?.hasAttribute("inert") || getSidebarWrapper()?.inert)).toBe(false);
  });

  it("closes sidebar-owned Radix Dialog portals when Sidebar is hidden on mobile contextual switch or desktop route replacement", async () => {
    function SidebarDialogProbe() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="open-sidebar-dialog" onClick={() => setOpen(true)}>
            Rename task
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent>
              <DialogTitle>Rename task</DialogTitle>
              <div data-testid="sidebar-dialog-body">Dialog body</div>
            </DialogContent>
          </Dialog>
        </>
      );
    }

    // 1) Mobile contextual pane switch closes the open sidebar Dialog and resets its state
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/agents/codexcoder/overview"]}>
            <Routes>
              <Route path="/:companyPrefix" element={<Layout sidebarSections={<SidebarDialogProbe />} />}>
                <Route path="agents/:agentId/:tab" element={<div>Agent</div>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const openBtn = container.querySelector('[data-testid="open-sidebar-dialog"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
    });
    expect(document.body.querySelector('[data-testid="sidebar-dialog-body"]')).not.toBeNull();

    const buttons = Array.from(container.querySelectorAll('[data-slot="mobile-drawer-switcher"] button')) as HTMLButtonElement[];
    await act(async () => {
      buttons[1]!.click();
    });
    expect(document.body.querySelector('[data-testid="sidebar-dialog-body"]')).toBeNull();
    expect(mockSidebarUnmount).toHaveBeenCalledTimes(0);

    // Switching back to Workspace keeps the dismissed dialog closed
    await act(async () => {
      buttons[0]!.click();
    });
    expect(document.body.querySelector('[data-testid="sidebar-dialog-body"]')).toBeNull();
  });

  it("suppresses window-focus refetches across shared shell query observers (experimentalSettings, auth.session, liveRuns)", async () => {
    vi.useFakeTimers();
    const getExperimentalSpy = vi
      .spyOn(instanceSettingsApi, "getExperimental")
      .mockResolvedValue({ enableStreamlinedUi: true } as Awaited<ReturnType<typeof instanceSettingsApi.getExperimental>>);
    const getSessionSpy = vi
      .spyOn(authApi, "getSession")
      .mockResolvedValue({ user: { id: "u1" }, session: { userId: "u1" } } as Awaited<ReturnType<typeof authApi.getSession>>);
    const liveRunsSpy = vi
      .spyOn(heartbeatsApi, "liveRunsForCompany")
      .mockResolvedValue([]);

    try {
      function DualObserverHarness() {
        // Two observers per shared query (mirroring Sidebar + SidebarAgents)
        useQuery(experimentalSettingsQueryOptions);
        useQuery({ ...experimentalSettingsQueryOptions, enabled: true });
        useQuery(accountSessionQueryOptions);
        useQuery(accountSessionQueryOptions);
        useQuery(liveRunsQueryOptions("company-1"));
        useQuery(liveRunsQueryOptions("company-1"));
        return null;
      }

      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      root = createRoot(container);
      flushSync(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <DualObserverHarness />
          </QueryClientProvider>,
        );
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(getExperimentalSpy).toHaveBeenCalledTimes(1);
      expect(getSessionSpy).toHaveBeenCalledTimes(1);
      expect(liveRunsSpy).toHaveBeenCalledTimes(1);

      // Advance past all staleTimes and trigger a window focus cycle -> 0 refetches
      await vi.advanceTimersByTimeAsync(180_000);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(getExperimentalSpy).toHaveBeenCalledTimes(1);
      expect(getSessionSpy).toHaveBeenCalledTimes(1);
      expect(liveRunsSpy).toHaveBeenCalledTimes(1);

      queryClient.clear();
    } finally {
      getExperimentalSpy.mockRestore();
      getSessionSpy.mockRestore();
      liveRunsSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("Coordinator reopens the task panel on the next task when it was left open, through a non-task page", async () => {
    panelMode.real = true;
    coordinatorPreference.enabled = true;
    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    let panel: ReturnType<typeof usePanel> | null = null;
    function RouteHarness({ label }: { label: string }) {
      navigateFn = useNavigate();
      panel = usePanel();
      return <div>{label}</div>;
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <PanelProvider>
            <MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}>
              <Routes>
                <Route path="/:companyPrefix" element={<Layout />}>
                  <Route path="tasks" element={<RouteHarness label="Tasks" />} />
                  <Route path="issues/:issueId" element={<RouteHarness label="Task" />} />
                </Route>
              </Routes>
            </MemoryRouter>
          </PanelProvider>
        </QueryClientProvider>,
      );
    });

    expect(panel!.panelVisible).toBe(false);
    flushSync(() => panel!.togglePanelVisible());
    expect(panel!.panelVisible).toBe(true);

    await act(async () => navigateFn!("/PAP/tasks"));
    expect(panel!.panelVisible).toBe(false);

    await act(async () => navigateFn!("/PAP/issues/PAP-2"));
    expect(panel!.panelVisible).toBe(true);

    flushSync(() => panel!.togglePanelVisible());
    await act(async () => navigateFn!("/PAP/issues/PAP-3"));
    expect(panel!.panelVisible).toBe(false);
  });

  it("Coordinator opens the task panel on first arrival when the saved choice is open, incl. after an identity change", async () => {
    panelMode.real = true;
    coordinatorPreference.enabled = true;
    localStorage.setItem("paperclip.coordinator.task-panel-visible", "true");
    let panel: ReturnType<typeof usePanel> | null = null;
    function RouteHarness() {
      panel = usePanel();
      return <div>Task</div>;
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    root = createRoot(container);
    const renderTree = () => flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <PanelProvider>
            <MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}>
              <Routes>
                <Route path="/:companyPrefix" element={<Layout />}>
                  <Route path="issues/:issueId" element={<RouteHarness />} />
                </Route>
              </Routes>
            </MemoryRouter>
          </PanelProvider>
        </QueryClientProvider>,
      );
    });

    renderTree();
    expect(panel!.panelVisible).toBe(true);

    coordinatorPreference.userId = "user-2";
    renderTree();
    expect(panel!.panelVisible).toBe(true);
  });

});
