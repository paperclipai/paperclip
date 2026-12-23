// @vitest-environment jsdom

import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { JoinRequestQueue } from "./JoinRequestQueue";
import { StatusCards } from "./StatusCards/index";
import { PluginManager } from "./PluginManager";
import { PluginSettings } from "./PluginSettings";
import { SkillSources } from "./SkillSources";
import { SkillStudio } from "./SkillStudio";
import { ProjectWorkspaceDetail } from "./ProjectWorkspaceDetail";
import { RecordDatabaseDetail } from "./RecordDatabaseDetail";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  companiesLoading: false,
  params: {} as Record<string, string | undefined>,
  location: { pathname: "/", search: "", state: null as unknown },
  searchParams: new URLSearchParams(),
  hideHostPaths: true,
  pluginSlots: [] as Array<{
    id: string;
    pluginId: string;
    pluginKey: string;
    displayName: string;
    order?: number;
  }>,
  pluginSlotsLoading: false,
  pluginSlotsDiscoveryLoading: false,
  pluginSlotsLoadingIds: new Set<string>(),
  pluginSlotsError: null as string | null,
  pluginSlotsErrorObj: null as Error | null,
  listJoinRequests: vi.fn(),
  listStatusCards: vi.fn(),
  getStatusCard: vi.fn(),
  listPlugins: vi.fn(),
  listBundledPlugins: vi.fn(),
  getPlugin: vi.fn(),
  getPluginHealth: vi.fn(),
  getPluginDashboard: vi.fn(),
  getPluginLogs: vi.fn(),
  getPluginConfig: vi.fn(),
  listPluginLocalFolders: vi.fn(),
  listSkillSources: vi.fn(),
  listSkillSourceProjects: vi.fn(),
  listSkillSourceRepos: vi.fn(),
  listCompanySkills: vi.fn(),
  detailCompanySkill: vi.fn(),
  fileCompanySkill: vi.fn(),
  testInputsCompanySkill: vi.fn(),
  getProject: vi.fn(),
  getRecordDatabase: vi.fn(),
  listRecordDatabases: vi.fn(),
  queryRecords: vi.fn(),
  listAgents: vi.fn(),
  listMembers: vi.fn(),
}));

const mockCompany = vi.hoisted(() => ({
  id: "company-1",
  name: "Acme Co",
  issuePrefix: "ACM",
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  Navigate: ({ to }: { to: string }) => <div data-testid="navigate" data-to={to} />,
  useNavigate: () => vi.fn(),
  useParams: () => state.params,
  useLocation: () => state.location,
  useSearchParams: () => [state.searchParams, vi.fn()] as const,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: state.selectedCompanyId ? [mockCompany] : [],
    selectedCompanyId: state.selectedCompanyId,
    selectedCompany: state.selectedCompanyId ? mockCompany : null,
    setSelectedCompanyId: vi.fn(),
    loading: state.companiesLoading,
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn(), toggleSidebar: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/useManagedSandboxOnly", () => ({
  useManagedSandboxOnly: () => ({ hideHostPaths: state.hideHostPaths }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: (filters: { pluginRef?: string | null }) => {
    const filteredSlots = filters?.pluginRef
      ? state.pluginSlots.filter(
          (slot) => slot.pluginId === filters.pluginRef || slot.pluginKey === filters.pluginRef,
        )
      : state.pluginSlots;
    const isDiscoveryLoading = state.pluginSlotsDiscoveryLoading;
    const isSlotLoading = (pluginIdOrKey?: string | null) => {
      if (isDiscoveryLoading) return true;
      if (!pluginIdOrKey) return false;
      return state.pluginSlotsLoadingIds.has(pluginIdOrKey);
    };
    const anyFilteredLoading = filteredSlots.some(
      (slot) => state.pluginSlotsLoadingIds.has(slot.pluginId) || state.pluginSlotsLoadingIds.has(slot.pluginKey),
    );
    return {
      slots: filteredSlots,
      isLoading: state.pluginSlotsLoading || isDiscoveryLoading || anyFilteredLoading,
      isDiscoveryLoading,
      isSlotLoading,
      errorMessage: state.pluginSlotsError,
      error: state.pluginSlotsErrorObj,
      retry: vi.fn(),
    };
  },
  PluginSlotMount: () => <div data-testid="plugin-slot-mount" />,
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listJoinRequests: (...args: unknown[]) => state.listJoinRequests(...args),
    approveJoinRequest: vi.fn(),
    rejectJoinRequest: vi.fn(),
    listUserDirectory: (...args: unknown[]) => state.listMembers(...args),
  },
}));

vi.mock("@/api/statusCards", () => ({
  statusCardsApi: {
    list: (...args: unknown[]) => state.listStatusCards(...args),
    get: (...args: unknown[]) => state.getStatusCard(...args),
    refresh: vi.fn(),
    recompile: vi.fn(),
    patch: vi.fn(),
  },
}));

vi.mock("./StatusCards/StatusCardDetailDrawer", () => ({
  StatusCardDetailDrawer: () => null,
}));

vi.mock("./StatusCards/CreateStatusCardDialog", () => ({
  CreateStatusCardDialog: () => null,
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    list: () => state.listPlugins(),
    listBundled: () => state.listBundledPlugins(),
    get: (id: string) => state.getPlugin(id),
    health: (id: string) => state.getPluginHealth(id),
    dashboard: (id: string) => state.getPluginDashboard(id),
    logs: (id: string, opts?: unknown) => state.getPluginLogs(id, opts),
    getConfig: (id: string, companyId: string) => state.getPluginConfig(id, companyId),
    listLocalFolders: (id: string, companyId: string) => state.listPluginLocalFolders(id, companyId),
    install: vi.fn(),
    uninstall: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
  },
}));

vi.mock("@/api/skillSources", () => ({
  skillSourcesApi: {
    list: (companyId: string) => state.listSkillSources(companyId),
    projectRepositories: (companyId: string) => state.listSkillSourceProjects(companyId),
    repositories: (companyId: string) => state.listSkillSourceRepos(companyId),
    refresh: vi.fn(),
    adoptProject: vi.fn(),
    settings: vi.fn(),
    disconnect: vi.fn(),
  },
}));

vi.mock("@/lib/analytics/skills-analytics", () => ({
  trackSkillsSurfaceViewed: vi.fn(),
}));

vi.mock("@/components/skill-studio/SkillsNavigationTabs", () => ({
  SkillsPageNavigation: () => <div data-testid="skills-nav" />,
}));

vi.mock("@/components/skill-studio/ForkSkillDialog", () => ({
  ForkSkillDialog: () => null,
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    list: (...args: unknown[]) => state.listCompanySkills(...args),
    detail: (...args: unknown[]) => state.detailCompanySkill(...args),
    file: (...args: unknown[]) => state.fileCompanySkill(...args),
    testInputs: (...args: unknown[]) => state.testInputsCompanySkill(...args),
    listTestRuns: vi.fn().mockResolvedValue([]),
    listTestRunTemplates: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => state.listAgents(...args),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    get: (...args: unknown[]) => state.getProject(...args),
    updateWorkspace: vi.fn(),
    controlWorkspaceCommands: vi.fn(),
  },
}));

vi.mock("@/api/records", () => ({
  recordsApi: {
    getDatabase: (...args: unknown[]) => state.getRecordDatabase(...args),
    listDatabases: (...args: unknown[]) => state.listRecordDatabases(...args),
    queryRecords: (...args: unknown[]) => state.queryRecords(...args),
  },
}));

vi.mock("@/components/records/DatabaseShareDialog", () => ({
  DatabaseShareDialog: () => null,
}));

vi.mock("@/components/records/RecordBoardView", () => ({
  RecordBoardView: () => <div data-testid="record-board-view" />,
}));

vi.mock("@/components/records/RecordDatabaseDialogs", () => ({
  AddViewDialog: () => null,
  EditDatabaseDialog: () => null,
  RecordDatabaseViewTabs: () => <div data-testid="record-view-tabs" />,
}));

vi.mock("@/components/records/RecordDetailContent", () => ({
  RecordDetailDrawer: () => null,
}));

vi.mock("@/components/records/RecordPrimitives", () => ({
  RecordActiveFiltersRow: () => null,
  RecordDialogFooter: () => null,
  RecordViewToolbarActions: () => null,
}));

vi.mock("@/components/records/RecordTableView", () => ({
  RecordTableView: () => <div data-testid="record-table-view" />,
}));

vi.mock("@/components/records/RecordViewSettingsPopover", () => ({
  RecordViewSettingsPopover: () => null,
}));

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

vi.mock("react-resizable-panels", () => ({
  Group: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Separator: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePlugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "plugin-1",
    pluginKey: "acme.plugin",
    packageName: "@acme/plugin",
    version: "1.0.0",
    status: "ready",
    categories: [],
    manifestJson: {
      displayName: "Acme Plugin",
      description: "Test plugin",
      author: "Acme",
      version: "1.0.0",
      capabilities: [],
    },
    ...overrides,
  };
}

function makeProject() {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    urlKey: "acme-app",
    name: "Acme App",
    workspaces: [
      {
        id: "ws-1",
        name: "Main",
        sourceType: "git_repo",
        visibility: "default",
        isPrimary: true,
        cwd: null,
        repoUrl: "https://github.com/acme/app",
        repoRef: null,
        defaultRef: "main",
        setupCommand: null,
        cleanupCommand: null,
        remoteProvider: null,
        remoteWorkspaceRef: null,
        sharedWorkspaceKey: null,
        runtimeConfig: null,
        runtimeServices: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

function makeRecordDatabase() {
  return {
    id: "db-1",
    companyId: "company-1",
    path: "crm/leads",
    name: "Leads",
    description: null,
    singularName: "lead",
    accessMode: "open",
    effectivePermissions: { manage_schema: true, update: true },
    columns: [
      { id: "col-1", key: "title", name: "Title", kind: "text", position: 0, archivedAt: null },
    ],
    views: [],
  };
}

describe("Secondary pages content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  async function renderElement(element: ReactElement) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>{element}</TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  async function flushFrames() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    onlineManager.setOnline(true);
    resetPageContentGatesForTest();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    state.selectedCompanyId = "company-1";
    state.companiesLoading = false;
    state.params = {};
    state.location = { pathname: "/", search: "", state: null };
    state.searchParams = new URLSearchParams();
    state.hideHostPaths = true;
    state.pluginSlots = [];
    state.pluginSlotsLoading = false;
    state.pluginSlotsDiscoveryLoading = false;
    state.pluginSlotsLoadingIds = new Set<string>();
    state.pluginSlotsError = null;
    state.pluginSlotsErrorObj = null;
    state.listJoinRequests.mockReset().mockResolvedValue([]);
    state.listStatusCards.mockReset().mockResolvedValue([]);
    state.getStatusCard.mockReset().mockResolvedValue(null);
    state.listPlugins.mockReset().mockResolvedValue([]);
    state.listBundledPlugins.mockReset().mockResolvedValue([]);
    state.getPlugin.mockReset().mockResolvedValue(makePlugin());
    state.getPluginHealth.mockReset().mockResolvedValue({ healthy: true, status: "ok", checks: [] });
    state.getPluginDashboard.mockReset().mockResolvedValue({
      worker: null,
      recentJobRuns: [],
      recentWebhookDeliveries: [],
      checkedAt: "2026-01-01T00:00:00.000Z",
    });
    state.getPluginLogs.mockReset().mockResolvedValue([]);
    state.getPluginConfig.mockReset().mockResolvedValue({ configJson: {} });
    state.listPluginLocalFolders.mockReset().mockResolvedValue({ folders: [] });
    state.listSkillSources.mockReset().mockResolvedValue([]);
    state.listSkillSourceProjects.mockReset().mockResolvedValue([]);
    state.listSkillSourceRepos.mockReset().mockResolvedValue({ repositories: [] });
    state.listCompanySkills.mockReset().mockResolvedValue([]);
    state.detailCompanySkill.mockReset().mockResolvedValue({
      id: "skill-1",
      name: "Demo Skill",
      slug: "demo-skill",
      fileInventory: [{ path: "SKILL.md" }],
      usedByAgents: [],
      metadata: null,
    });
    state.fileCompanySkill.mockReset().mockResolvedValue({
      path: "SKILL.md",
      content: "# Demo",
      versionId: "v1",
      markdown: true,
      editable: true,
    });
    state.testInputsCompanySkill.mockReset().mockResolvedValue([]);
    state.getProject.mockReset().mockResolvedValue(makeProject());
    state.getRecordDatabase.mockReset().mockResolvedValue(makeRecordDatabase());
    state.listRecordDatabases.mockReset().mockResolvedValue({ databases: [], folders: [] });
    state.queryRecords.mockReset().mockResolvedValue({ records: [], nextCursor: null });
    state.listAgents.mockReset().mockReturnValue(new Promise(() => {}));
    state.listMembers.mockReset().mockReturnValue(new Promise(() => {}));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    resetPageContentGatesForTest();
    container.remove();
    queryClient.clear();
  });

  it("JoinRequestQueue waits for companiesLoading and requests query, and settles on error", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderElement(<JoinRequestQueue />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<JoinRequestQueue />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const req = deferred<unknown[]>();
    state.selectedCompanyId = "company-1";
    state.listJoinRequests.mockReturnValue(req.promise);
    await renderElement(<JoinRequestQueue />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    req.reject(new Error("boom"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
  });

  it("StatusCards waits for companiesLoading, active list, and deep-linked detail fallback", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderElement(<StatusCards />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<StatusCards />);
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.textContent).not.toContain("Loading cards");

    const activeReq = deferred<unknown[]>();
    const detailReq = deferred<unknown>();
    state.selectedCompanyId = "company-1";
    state.params = { cardId: "card-9" };
    state.listStatusCards.mockImplementation((_cid: string, archived: boolean) =>
      archived ? new Promise(() => {}) : activeReq.promise,
    );
    state.getStatusCard.mockReturnValue(detailReq.promise);
    await renderElement(<StatusCards />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    activeReq.resolve([]);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    detailReq.resolve({ id: "card-9", title: "Card 9" });
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("PluginManager waits for both installed and bundled plugins, and settles immediately on primary error", async () => {
    const installedReq = deferred<unknown[]>();
    const bundledReq = deferred<unknown[]>();
    state.listPlugins.mockReturnValue(installedReq.promise);
    state.listBundledPlugins.mockReturnValue(bundledReq.promise);
    await renderElement(<PluginManager />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    installedReq.resolve([]);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    bundledReq.reject(new Error("bundled failed"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();

    queryClient.clear();
    state.listPlugins.mockRejectedValue(new Error("plugins failed"));
    state.listBundledPlugins.mockReturnValue(new Promise(() => {}));
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderElement(<PluginManager />);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
  });

  it("PluginSettings waits for config on configuration tab, local folders, and health+dashboard on status tab", async () => {
    state.params = { pluginId: "plugin-1" };
    state.hideHostPaths = false;
    const pluginReq = deferred<ReturnType<typeof makePlugin>>();
    const configReq = deferred<{ configJson: Record<string, unknown> }>();
    const foldersReq = deferred<{ folders: unknown[] }>();
    const healthReq = deferred<{ healthy: boolean; status: string; checks: [] }>();
    const dashboardReq = deferred<{
      worker: null;
      recentJobRuns: [];
      recentWebhookDeliveries: [];
      checkedAt: string;
    }>();
    state.getPlugin.mockReturnValue(pluginReq.promise);
    state.getPluginConfig.mockReturnValue(configReq.promise);
    state.listPluginLocalFolders.mockReturnValue(foldersReq.promise);
    state.getPluginHealth.mockReturnValue(healthReq.promise);
    state.getPluginDashboard.mockReturnValue(dashboardReq.promise);

    await renderElement(<PluginSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    pluginReq.resolve(
      makePlugin({
        manifestJson: {
          displayName: "Acme Plugin",
          description: "Test plugin",
          author: "Acme",
          version: "1.0.0",
          capabilities: [],
          instanceConfigSchema: { type: "object", properties: { apiKey: { type: "string" } } },
          localFolders: [{ folderKey: "repo", label: "Repo" }],
        },
      }),
    );
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(2);

    configReq.reject(new Error("config failed"));
    await flushFrames();
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    foldersReq.resolve({ folders: [] });
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);

    state.pluginSlots = [
      { id: "other-settings", pluginId: "other-plugin", pluginKey: "other", displayName: "Other" },
    ];
    state.pluginSlotsLoadingIds = new Set(["other-plugin"]);
    await renderElement(<PluginSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    state.pluginSlots = [
      ...state.pluginSlots,
      { id: "self-settings", pluginId: "plugin-1", pluginKey: "acme.plugin", displayName: "Acme" },
    ];
    state.pluginSlotsLoadingIds = new Set(["other-plugin", "plugin-1"]);
    await renderElement(<PluginSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.pluginSlotsErrorObj = new Error("slots failed");
    await renderElement(<PluginSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();

    state.pluginSlots = [];
    state.pluginSlotsLoadingIds = new Set();
    state.pluginSlotsErrorObj = null;
    await renderElement(<PluginSettings />);

    const statusTab = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Status"),
    );
    expect(statusTab).toBeDefined();
    await act(async () => {
      statusTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      statusTab!.click();
    });
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    dashboardReq.reject(new Error("dash failed"));
    healthReq.reject(new Error("health failed"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelectorAll('[data-query-view="error"]').length).toBeGreaterThanOrEqual(2);
  });

  it("SkillSources waits for companiesLoading, primary sources query, and SourceDialog repositories on /new", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderElement(<SkillSources />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<SkillSources />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const listReq = deferred<unknown[]>();
    const reposReq = deferred<{ repositories: unknown[] }>();
    state.selectedCompanyId = "company-1";
    state.params = { sourceId: "new" };
    state.listSkillSources.mockReturnValue(listReq.promise);
    state.listSkillSourceProjects.mockReturnValue(new Promise(() => {}));
    state.listSkillSourceRepos.mockReturnValue(reposReq.promise);
    await renderElement(<SkillSources />);
    expect(readPageContentGates().pendingContentCount).toBe(2);

    listReq.resolve([]);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    reposReq.resolve({ repositories: [] });
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("SkillStudio delegates landing readiness, waits for detail and fork source, and honors companiesLoading", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderElement(<SkillStudio />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<SkillStudio />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const recentReq = deferred<unknown[]>();
    state.selectedCompanyId = "company-1";
    state.params = {};
    state.location = { pathname: "/skills/studio", search: "", state: null };
    state.listCompanySkills.mockImplementation((_cid: string, opts?: { sort?: string }) =>
      opts?.sort === "recent" ? recentReq.promise : Promise.resolve([]),
    );
    await renderElement(<SkillStudio />);
    expect(readPageContentGates().contentCount).toBe(1);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    recentReq.reject(new Error("recent failed"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();

    const forkReq = deferred<unknown>();
    state.location = { pathname: "/skills/studio/new", search: "?forkFrom=skill-9", state: null };
    state.searchParams = new URLSearchParams("forkFrom=skill-9");
    state.detailCompanySkill.mockReturnValue(forkReq.promise);
    await renderElement(<SkillStudio />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    forkReq.reject(new Error("fork missing"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const detailReq = deferred<unknown>();
    state.params = { skillId: "skill-1" };
    state.location = { pathname: "/skills/studio/skill-1", search: "", state: null };
    state.searchParams = new URLSearchParams();
    state.detailCompanySkill.mockReturnValue(detailReq.promise);
    await renderElement(<SkillStudio />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    detailReq.reject(new Error("detail failed"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();

    const fileReq = deferred<unknown>();
    queryClient.clear();
    state.params = { skillId: "skill-2" };
    state.location = { pathname: "/skills/studio/skill-2", search: "", state: null };
    state.detailCompanySkill.mockResolvedValue({
      id: "skill-2",
      name: "With File",
      slug: "with-file",
      fileInventory: [{ path: "SKILL.md" }],
      usedByAgents: [],
      metadata: null,
    });
    state.fileCompanySkill.mockReturnValue(fileReq.promise);
    await renderElement(<SkillStudio />);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    fileReq.resolve({ path: "SKILL.md", content: "# Hi", versionId: "v1", markdown: true, editable: true });
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);

    queryClient.clear();
    state.params = { skillId: "skill-empty" };
    state.location = { pathname: "/skills/studio/skill-empty", search: "", state: null };
    state.detailCompanySkill.mockResolvedValue({
      id: "skill-empty",
      name: "No Files",
      slug: "no-files",
      fileInventory: [],
      usedByAgents: [],
      metadata: null,
    });
    state.fileCompanySkill.mockReturnValue(new Promise(() => {}));
    await renderElement(<SkillStudio />);
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("ProjectWorkspaceDetail waits for companiesLoading on slug routes, project query, and plugin tab slots", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    state.params = { projectId: "acme-app", workspaceId: "ws-1" };
    await renderElement(<ProjectWorkspaceDetail />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<ProjectWorkspaceDetail />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const projectReq = deferred<ReturnType<typeof makeProject>>();
    state.selectedCompanyId = "company-1";
    state.location = { pathname: "/projects/acme-app/workspaces/ws-1", search: "?tab=plugin:acme:tab1", state: null };
    state.pluginSlots = [
      { id: "tab1", pluginId: "plugin-1", pluginKey: "acme", displayName: "Tab 1" },
      { id: "tab2", pluginId: "other-plugin", pluginKey: "other", displayName: "Other Tab" },
    ];
    state.pluginSlotsLoadingIds = new Set(["plugin-1", "other-plugin"]);
    state.getProject.mockReturnValue(projectReq.promise);
    await renderElement(<ProjectWorkspaceDetail />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    projectReq.resolve(makeProject());
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.pluginSlotsLoadingIds = new Set(["other-plugin"]);
    await renderElement(<ProjectWorkspaceDetail />);
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("RecordDatabaseDetail waits for companiesLoading, database, and records without waiting on directories", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderElement(<RecordDatabaseDetail databasePath="crm/leads" />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<RecordDatabaseDetail databasePath="crm/leads" />);
    expect(readPageContentGates().pendingContentCount).toBe(0);

    const dbReq = deferred<ReturnType<typeof makeRecordDatabase>>();
    const recordsReq = deferred<{ records: unknown[]; nextCursor: null }>();
    state.selectedCompanyId = "company-1";
    state.getRecordDatabase.mockReturnValue(dbReq.promise);
    state.queryRecords.mockReturnValue(recordsReq.promise);
    await renderElement(<RecordDatabaseDetail databasePath="crm/leads" />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    dbReq.resolve(makeRecordDatabase());
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(1);

    recordsReq.reject(new Error("records failed"));
    await flushFrames();
    expect(readPageContentGates().pendingContentCount).toBe(0);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
  });
});
