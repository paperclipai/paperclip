// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Goal } from "@paperclipai/shared";
import type { OrgNode } from "../api/agents";
import type { CompanyArtifactsResponse } from "../api/artifacts";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { Agents } from "./Agents";
import { Agents as ProductionAgents } from "./Agents.production";
import { Artifacts } from "./Artifacts";
import { GoalDetail } from "./GoalDetail";
import { OrgChart } from "./OrgChart";
import { OrgChart as ProductionOrgChart } from "./OrgChart.production";
import { AgentChats } from "./AgentChats";

type QueryStub<T> = {
  data: T | undefined;
  error: Error | null;
  status: "pending" | "success" | "error";
  fetchStatus: "fetching" | "paused" | "idle";
  isPending: boolean;
  isLoading: boolean;
  isFetching: boolean;
  isFetched: boolean;
  isSuccess: boolean;
  isError: boolean;
  refetch: ReturnType<typeof vi.fn>;
};

function makeQueryStub<T>(overrides: Partial<QueryStub<T>> = {}): QueryStub<T> {
  return {
    data: undefined,
    error: null,
    status: "pending",
    fetchStatus: "fetching",
    isPending: true,
    isLoading: true,
    isFetching: true,
    isFetched: false,
    isSuccess: false,
    isError: false,
    refetch: vi.fn(),
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  pathname: "/agents/all",
  goalId: "goal-1" as string | undefined,
  navigate: vi.fn(),
  listAgents: vi.fn(),
  getOrg: vi.fn(),
  getExperimental: vi.fn(),
  listArtifacts: vi.fn(),
  getGoal: vi.fn(),
  listGoals: vi.fn(),
  listProjects: vi.fn(),
  chatUserId: "user-1" as string | null,
  chatEnabled: true,
  chatLoaded: true,
  chatAgents: null as unknown as QueryStub<Agent[]>,
  chatHistory: null as unknown as QueryStub<unknown[]>,
  chatSession: null as unknown as QueryStub<{ user?: { id: string } }>,
  chatRecentIds: [] as string[],
  primary: null as { primaryAgentId: string | null; loading?: boolean } | null,
}));

vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    Link: router.Link,
    useSearchParams: router.useSearchParams,
    useNavigate: () => state.navigate,
    useLocation: () => ({ pathname: state.pathname, search: "", hash: "", state: null, key: "test" }),
    useParams: () => ({ goalId: state.goalId }),
  };
});

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: state.listAgents,
    org: state.getOrg,
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: state.listAgents,
    org: state.getOrg,
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: state.getExperimental,
    get: vi.fn(),
  },
}));

vi.mock("../api/builtInAgents", () => ({
  builtInAgentsApi: {
    list: vi.fn().mockReturnValue(new Promise(() => {})),
  },
}));

vi.mock("../api/environments", () => ({
  environmentsApi: {
    list: vi.fn().mockReturnValue(new Promise(() => {})),
    capabilities: vi.fn().mockReturnValue(new Promise(() => {})),
  },
}));

vi.mock("../api/artifacts", () => ({
  artifactsApi: {
    list: state.listArtifacts,
  },
}));

vi.mock("../api/goals", () => ({
  goalsApi: {
    get: state.getGoal,
    list: state.listGoals,
    update: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: state.listProjects,
  },
}));

vi.mock("../api/assets", () => ({
  assetsApi: {
    uploadImage: vi.fn(),
  },
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: vi.fn().mockReturnValue(new Promise(() => {})),
  },
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    summaries: vi.fn().mockReturnValue(new Promise(() => {})),
  },
}));

vi.mock("../hooks/useCompanyLiveRunsQuery", () => ({
  useCompanyLiveRunsQuery: () => ({ data: undefined }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: state.selectedCompanyId,
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewAgent: vi.fn(), openNewGoal: vi.fn() }),
}));

vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: vi.fn(),
    closePanel: vi.fn(),
    panelVisible: false,
    setPanelVisible: vi.fn(),
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));

vi.mock("../hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => false,
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set<string>() }),
}));

vi.mock("@/hooks/useResourceMemberships", () => ({
  useResourceMemberships: () => ({ data: { starredAgentIds: [] } }),
  useResourceMembershipMutation: () => ({ mutate: vi.fn() }),
}));

vi.mock("@/components/AgentChatPin", () => ({
  AgentChatPin: () => null,
  useAgentChatPins: () => ({}),
}));

vi.mock("@/components/agents/AgentRosterFilters", () => ({
  AgentRosterFilters: () => null,
  useAgentRosterFilters: () => ({ matches: () => true, activeCount: 0 }),
}));

vi.mock("@/components/agents/AgentBulkRoster", () => ({
  AgentBulkRoster: ({ visibleAgents }: { visibleAgents: Agent[] }) => (
    <div data-testid="agent-roster">{visibleAgents.map((agent) => agent.name).join(",")}</div>
  ),
}));

vi.mock("../components/AgentsToolbar", () => ({
  AgentsToolbar: () => <div data-testid="agents-toolbar" />,
}));

vi.mock("@/components/primary-agent/PrimaryAgentPresentation", () => ({
  PrimaryAgentIndicator: () => null,
  usePrimaryAgentPresentation: () => state.primary,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/artifacts/ArtifactPreview", () => ({
  useArtifactPreview: () => ({ openTarget: () => ({}), modal: null }),
}));

vi.mock("@/components/artifacts/ArtifactsToolbar", () => ({
  ARTIFACT_KIND_FILTERS: [{ value: "all", label: "All" }],
  ARTIFACT_GROUP_OPTIONS: [],
  artifactGroupByLabel: () => "Task",
  ArtifactLayoutToggle: () => null,
  ArtifactsToolbar: () => <div data-testid="artifacts-toolbar" />,
}));

vi.mock("@/components/artifacts/v1/ArtifactEmptyGraphic", () => ({
  ArtifactEmptyGraphic: () => null,
}));

vi.mock("../components/GoalProperties", () => ({
  GoalProperties: () => null,
}));

vi.mock("../components/GoalTree", () => ({
  GoalTree: () => null,
}));

vi.mock("../components/InlineEditor", () => ({
  InlineEditor: ({ value }: { value: string }) => <div>{value}</div>,
}));

vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <>{children}</>,
  SheetContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SheetHeader: ({ children }: { children: ReactNode }) => <>{children}</>,
  SheetTitle: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/recent-agent-chats", () => ({
  useRecentAgentChats: () => state.chatRecentIds,
  recordedAgentChatIssueId: () => null,
}));

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({
    companyId: state.selectedCompanyId,
    userId: state.chatUserId,
    enabled: state.chatEnabled,
    loaded: state.chatLoaded,
    agents: state.chatAgents,
    chats: state.chatHistory,
    session: state.chatSession,
  }),
  useOpenAgentChat: () => vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agentFixture = {
  id: "agent-1",
  companyId: "company-1",
  name: "Builder",
  role: "engineer",
  title: "Staff Engineer",
  status: "idle",
  adapterType: "codex_local",
  adapterConfig: {},
  urlKey: "builder",
  lastHeartbeatAt: null,
} as unknown as Agent;

const goalFixture: Goal = {
  id: "goal-1",
  companyId: "company-1",
  title: "Reduce navigation latency",
  description: "Cut stall time on core routes.",
  level: "company",
  status: "active",
  parentId: null,
  ownerAgentId: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const orgFixture: OrgNode[] = [
  { id: "agent-1", name: "Lead", role: "ceo", status: "idle", reports: [] },
];

describe("Core pages content readiness gates", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  const renderPage = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  beforeEach(() => {
    onlineManager.setOnline(true);
    resetPageContentGatesForTest();
    state.selectedCompanyId = "company-1";
    state.pathname = "/agents/all";
    state.goalId = "goal-1";
    state.chatUserId = "user-1";
    state.chatEnabled = true;
    state.chatLoaded = true;
    state.chatRecentIds = [];
    state.primary = null;
    state.chatAgents = makeQueryStub<Agent[]>();
    state.chatHistory = makeQueryStub<unknown[]>();
    state.chatSession = makeQueryStub<{ user?: { id: string } }>();
    state.navigate.mockReset();
    state.listAgents.mockReset().mockReturnValue(new Promise(() => {}));
    state.getOrg.mockReset().mockReturnValue(new Promise(() => {}));
    state.getExperimental.mockReset().mockReturnValue(new Promise(() => {}));
    state.listArtifacts.mockReset().mockReturnValue(new Promise(() => {}));
    state.getGoal.mockReset().mockReturnValue(new Promise(() => {}));
    state.listGoals.mockReset().mockReturnValue(new Promise(() => {}));
    state.listProjects.mockReset().mockReturnValue(new Promise(() => {}));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    resetPageContentGatesForTest();
    vi.restoreAllMocks();
  });

  it("Agents keeps gate pending until agents settle, marks ready on data/error, and disables without company or on tab redirect", async () => {
    const req = createDeferred<Agent[]>();
    state.listAgents.mockReturnValue(req.promise);

    await renderPage(<Agents />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      req.resolve([agentFixture]);
      await req.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Builder");
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.selectedCompanyId = null;
    await renderPage(<Agents />);
    expect(readPageContentGates().contentCount).toBe(0);

    state.selectedCompanyId = "company-1";
    state.pathname = "/agents/paused";
    await renderPage(<Agents />);
    expect(readPageContentGates().contentCount).toBe(0);

    queryClient.clear();
    state.pathname = "/agents/all";
    state.listAgents.mockRejectedValue(new Error("agents unavailable"));
    await renderPage(<Agents />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("Agents and Agents.production in org view wait for orgTree after agents settle", async () => {
    const agentsReq = createDeferred<Agent[]>();
    const orgReq = createDeferred<OrgNode[]>();
    state.listAgents.mockReturnValue(agentsReq.promise);
    state.getOrg.mockReturnValue(orgReq.promise);

    await renderPage(<Agents initialView="org" />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      agentsReq.resolve([agentFixture]);
      await agentsReq.promise;
    });
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      orgReq.resolve(orgFixture);
      await orgReq.promise;
    });
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    queryClient.clear();
    const prodAgentsReq = createDeferred<Agent[]>();
    const prodOrgReq = createDeferred<OrgNode[]>();
    state.listAgents.mockReturnValue(prodAgentsReq.promise);
    state.getOrg.mockReturnValue(prodOrgReq.promise);

    await renderPage(<ProductionAgents />);
    await act(async () => {
      prodAgentsReq.resolve([agentFixture]);
      await prodAgentsReq.promise;
    });
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      prodOrgReq.resolve(orgFixture);
      await prodOrgReq.promise;
    });
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("Agents and Agents.production render a retryable error and settle when orgTree fails in org view", async () => {
    state.listAgents.mockResolvedValue([agentFixture]);
    state.getOrg.mockRejectedValue(new Error("org unavailable"));

    await renderPage(<Agents initialView="org" />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    queryClient.clear();
    await renderPage(<ProductionAgents />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("Artifacts keeps gate pending until the first page settles, marks ready on empty/error, and disables without company", async () => {
    const req = createDeferred<CompanyArtifactsResponse>();
    state.listArtifacts.mockReturnValue(req.promise);

    await renderPage(<Artifacts />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      req.resolve({ artifacts: [], groups: [], nextCursor: null });
      await req.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("No artifact stacks yet.");
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.selectedCompanyId = null;
    await renderPage(<Artifacts />);
    expect(readPageContentGates().contentCount).toBe(0);

    queryClient.clear();
    state.selectedCompanyId = "company-1";
    state.listArtifacts.mockRejectedValue(new Error("artifacts unavailable"));
    await renderPage(<Artifacts />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("GoalDetail marks ready as soon as goal detail settles even while secondary queries remain pending, and disables without goalId", async () => {
    const req = createDeferred<Goal>();
    state.getGoal.mockReturnValue(req.promise);

    await renderPage(<GoalDetail />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      req.resolve(goalFixture);
      await req.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Reduce navigation latency");
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.goalId = undefined;
    await renderPage(<GoalDetail />);
    expect(readPageContentGates().contentCount).toBe(0);

    queryClient.clear();
    state.goalId = "goal-2";
    state.getGoal.mockRejectedValue(new Error("goal unavailable"));
    await renderPage(<GoalDetail />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("OrgChart gates standalone readiness, disables when embedded or without company, and reuses companyAgentsQuery across a 45s window", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const orgReq = createDeferred<OrgNode[]>();
    state.getOrg.mockReturnValue(orgReq.promise);
    state.listAgents.mockResolvedValue([agentFixture]);

    await renderPage(<OrgChart />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      orgReq.resolve(orgFixture);
      await orgReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="org-chart-viewport"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
    expect(state.listAgents).toHaveBeenCalledTimes(1);
    expect(state.listAgents).toHaveBeenCalledWith("company-1", expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await act(async () => root.unmount());
    root = createRoot(container);
    now += 45_000;
    await renderPage(<OrgChart />);
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
    expect(state.listAgents).toHaveBeenCalledTimes(1);

    await renderPage(<OrgChart embedded orgTree={orgFixture} agents={[]} />);
    expect(readPageContentGates().contentCount).toBe(0);

    state.selectedCompanyId = null;
    await renderPage(<OrgChart />);
    expect(readPageContentGates().contentCount).toBe(0);

    queryClient.clear();
    state.selectedCompanyId = "company-1";
    state.getOrg.mockRejectedValue(new Error("org unavailable"));
    await renderPage(<OrgChart />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
  });

  it("OrgChart.production gates standalone readiness and reuses companyAgentsQuery across a 45s window", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const orgReq = createDeferred<OrgNode[]>();
    state.getOrg.mockReturnValue(orgReq.promise);
    state.listAgents.mockResolvedValue([agentFixture]);

    await renderPage(<ProductionOrgChart />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => {
      orgReq.resolve(orgFixture);
      await orgReq.promise;
    });
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
    expect(state.listAgents).toHaveBeenCalledTimes(1);
    expect(state.listAgents).toHaveBeenCalledWith("company-1", expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await act(async () => root.unmount());
    root = createRoot(container);
    now += 45_000;
    await renderPage(<ProductionOrgChart />);
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });
    expect(state.listAgents).toHaveBeenCalledTimes(1);

    state.selectedCompanyId = null;
    await renderPage(<ProductionOrgChart />);
    expect(readPageContentGates().contentCount).toBe(0);
  });

  it("AgentChats gates readiness across loading, settled data, terminal error, disabled chat, and missing company", async () => {
    state.chatLoaded = false;
    await renderPage(<AgentChats />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    state.chatLoaded = true;
    await renderPage(<AgentChats />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    state.chatAgents = makeQueryStub<Agent[]>({
      data: [agentFixture],
      status: "success",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
    });
    state.chatSession = makeQueryStub({
      data: { user: { id: "user-1" } },
      status: "success",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
    });
    await renderPage(<AgentChats />);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Builder");
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.chatAgents = makeQueryStub<Agent[]>({
      error: new Error("agents unavailable"),
      status: "error",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isError: true,
    });
    await renderPage(<AgentChats />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.chatEnabled = false;
    await renderPage(<AgentChats />);
    await vi.waitFor(() => {
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.chatEnabled = true;
    state.selectedCompanyId = null;
    await renderPage(<AgentChats />);
    expect(readPageContentGates().contentCount).toBe(0);
  });

  it("AgentChats keeps gate pending across reconnecting, primary.loading, resolvingRecent, and entryPath redirect", async () => {
    const settledAgents = makeQueryStub<Agent[]>({
      data: [agentFixture],
      status: "success",
      fetchStatus: "idle",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
    });
    const settledSession = makeQueryStub({
      data: { user: { id: "user-1" } },
      status: "success",
      fetchStatus: "idle",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
    });

    state.chatAgents = makeQueryStub<Agent[]>({ fetchStatus: "paused" });
    state.chatSession = settledSession;
    await renderPage(<AgentChats />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    state.chatAgents = settledAgents;
    state.primary = { primaryAgentId: null, loading: true };
    await renderPage(<AgentChats />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    state.primary = { primaryAgentId: null, loading: false };
    state.chatRecentIds = ["agent-missing"];
    state.chatHistory = makeQueryStub<unknown[]>();
    await renderPage(<AgentChats />);
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    state.chatHistory = makeQueryStub<unknown[]>({
      data: [],
      status: "success",
      fetchStatus: "idle",
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
    });
    await renderPage(<AgentChats />);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Builder");
      expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    });

    state.chatRecentIds = ["agent-1"];
    await renderPage(<AgentChats />);
    expect(state.navigate).toHaveBeenCalledWith("/chats/builder", { replace: true });
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    await act(async () => root.unmount());
    root = createRoot(container);
    expect(readPageContentGates().contentCount).toBe(0);
  });
});
