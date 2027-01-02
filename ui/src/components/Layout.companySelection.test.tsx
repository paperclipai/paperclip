// @vitest-environment jsdom

import { act, createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";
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

vi.mock("../api/health", () => ({
  healthApi: {
    get: vi.fn().mockResolvedValue({ status: "ok", deploymentMode: "local_trusted" }),
  },
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => mockSidebarState,
}));

const companies = [
  { id: "company-pap", name: "Paperclip", issuePrefix: "PAP", status: "active" },
  { id: "company-ret", name: "Retail", issuePrefix: "RET", status: "active" },
];

const CompanyState = createContext<ReturnType<typeof useCompanyState> | null>(null);

function useCompanyState() {
  const [selection, setSelection] = useState({ id: "company-pap", source: "route_sync" });
  const setSelectedCompanyId = useCallback(
    (id: string, options?: { source?: string }) => setSelection({ id, source: options?.source ?? "manual" }),
    [],
  );
  return {
    companies,
    loading: false,
    selectedCompany: companies.find((company) => company.id === selection.id) ?? null,
    selectedCompanyId: selection.id,
    selectionSource: selection.source,
    setSelectedCompanyId,
  };
}

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => useContext(CompanyState)!,
}));

vi.mock("../hooks/useCompanyHomePath", () => ({
  useCompanyHomePath: () => ({ path: "/dashboard", loaded: true, error: null, retry: () => {} }),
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

vi.mock("@/lib/experimental-project-based-chats", () => ({
  useExperimentalProjectBasedChats: () => false,
}));

vi.mock("../plugins/slots", () => ({
  PluginSlotMount: () => null,
  resolveRouteSidebarSlot: () => null,
  usePluginSlots: () => ({ slots: [] }),
}));

vi.mock("./Sidebar", () => ({
  Sidebar: ({ children }: { children?: ReactNode }) => <nav data-testid="global-workspace-sidebar">{children}</nav>,
}));

vi.mock("./AgentConversationsSidebar", () => ({ AgentConversationsSidebar: () => null }));
vi.mock("./BreadcrumbBar", () => ({ BreadcrumbBar: () => null }));
vi.mock("./PropertiesPanel", () => ({ PropertiesPanel: () => null }));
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

describe("Layout company selection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let company: ReturnType<typeof useCompanyState>;
  let navigate: NavigateFunction;
  let pathname: string;

  function CompanyHarness({ children }: { children: ReactNode }) {
    company = useCompanyState();
    navigate = useNavigate();
    pathname = useLocation().pathname;
    return <CompanyState.Provider value={company}>{children}</CompanyState.Provider>;
  }

  beforeEach(async () => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "local_trusted" });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/dashboard"]}>
            <CompanyHarness>
              <Routes>
                <Route path="/:companyPrefix" element={<Layout />}>
                  <Route path="*" element={<div />} />
                </Route>
              </Routes>
            </CompanyHarness>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it("follows the URL to another company after a manual switch", async () => {
    await act(async () => company.setSelectedCompanyId("company-ret"));
    expect(pathname).toBe("/RET/dashboard");
    expect(company.selectedCompanyId).toBe("company-ret");

    await act(async () => navigate("/PAP/issues/PAP-1"));
    expect(pathname).toBe("/PAP/issues/PAP-1");
    expect(company.selectedCompanyId).toBe("company-pap");
  });
});
