// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Agent } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentDetailQueryKey,
  agentLifecycleQueryKey,
  fetchAgentDetailWithAliases,
} from "@/lib/agent-detail-query";
import {
  agentLifecycleRefetchInterval,
  useAgentLifecycleStatus,
} from "@/components/AgentLifecycleStatus";
import { AgentContextualSidebar } from "@/components/AgentContextualSidebar";
import { AgentDetailPage } from "@/pages/AgentDetailPage";
import { useAgentEnvironmentSlots } from "@/plugins/useAgentEnvironmentSlots";
import type { ResolvedPluginSlot } from "@/plugins/slots";

const COMPANY_ID = "00000000-0000-4000-8000-000000000099";
const COMPANY_B_ID = "00000000-0000-4000-8000-000000000088";
const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const AGENT_B_ID = "00000000-0000-4000-8000-000000000002";

const mockCompanyState = vi.hoisted(() => ({
  selectedCompanyId: "00000000-0000-4000-8000-000000000099",
}));

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
}));

const mockEnvironmentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

const pluginSlot: ResolvedPluginSlot = {
  pluginKey: "example.env",
  id: "console",
  displayName: "Console",
  agentEnvironmentDriver: "tasks",
} as ResolvedPluginSlot;

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/environments", () => ({
  environmentsApi: mockEnvironmentsApi,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: [pluginSlot],
    isLoading: false,
    errorMessage: null,
  }),
  PluginSlotMount: () => <div data-testid="plugin-slot-mount" />,
}));

vi.mock("@/pages/AgentDetail", () => ({
  AgentDetail: () => <div data-testid="agent-detail-stub" />,
}));

vi.mock("@/components/ContextualSidebarFrame", () => ({
  ContextualSidebarFrame: ({ children }: { children: React.ReactNode }) => (
    <aside data-testid="contextual-sidebar">{children}</aside>
  ),
}));

vi.mock("@/components/SidebarNavItem", () => ({
  SidebarNavItem: ({ label }: { label: string }) => <div>{label}</div>,
}));

vi.mock("@/components/MobileContextualNav", () => ({
  MobileContextualNav: () => null,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => {
    const companies = [
      { id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" },
      { id: COMPANY_B_ID, issuePrefix: "BETA", name: "Beta" },
    ];
    const selectedCompany =
      companies.find((company) => company.id === mockCompanyState.selectedCompanyId) ?? companies[0]!;
    return {
      companies,
      selectedCompany,
      selectedCompanyId: mockCompanyState.selectedCompanyId,
      setSelectedCompanyId: vi.fn(),
    };
  },
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    companyId: COMPANY_ID,
    name: "Codie",
    urlKey: "codie",
    status: "idle",
    pauseReason: null,
    pausedAt: null,
    lifecycleState: "ready",
    lifecycleVersion: 1,
    lifecycleError: null,
    defaultEnvironmentId: "env-1",
    ...overrides,
  } as Agent;
}

describe("Agent detail R33 deduplication and lifecycle polling", () => {
  const roots: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = "";
    mockCompanyState.selectedCompanyId = COMPANY_ID;
    vi.clearAllMocks();
  });

  it("coalesces concurrent mounts of AgentDetailPage, AgentContextualSidebar, useAgentEnvironmentSlots, and useAgentLifecycleStatus into 1 GET /api/agents/:id", async () => {
    const agent = makeAgent();
    let resolveAgent!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementation(
      () => new Promise<Agent>((resolve) => { resolveAgent = resolve; }),
    );
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        driver: "plugin",
        config: {},
        pluginDriver: { pluginKey: "example.env", driverKey: "tasks" },
      },
    ]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function CombinedHarness() {
      // Mount all 4 consumers concurrently for the same agent
      const slots = useAgentEnvironmentSlots([pluginSlot], AGENT_ID, COMPANY_ID);
      const lifecycle = useAgentLifecycleStatus(agent);
      return (
        <div
          data-slots-count={slots.slots.length}
          data-lifecycle-state={lifecycle.data?.lifecycleState ?? ""}
        >
          <AgentContextualSidebar agentRef={AGENT_ID} />
          <Routes>
            <Route path="/:companyPrefix/agents/:agentId/:tab" element={<AgentDetailPage />} />
          </Routes>
        </div>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/ACME/agents/${AGENT_ID}/plugin:example.env:console`]}>
          <QueryClientProvider client={queryClient}>
            <CombinedHarness />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAgent(agent);
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-lifecycle-state]")?.getAttribute("data-lifecycle-state")).toBe("ready");

    // Window focus while stale must not trigger refetches in any of the 4 consumers
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail"], refetchType: "none" });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
  });

  it("coalesces warm stale revisit across detail query and useAgentLifecycleStatus into 1 network call", async () => {
    const agent = makeAgent();
    let resolveWarmFetch!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(agent)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveWarmFetch = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function WarmRevisitHarness() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(agent.id, COMPANY_ID),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID),
        staleTime: AGENT_DETAIL_STALE_TIME_MS,
        refetchOnWindowFocus: false,
      });
      const lifecycle = useAgentLifecycleStatus(detail.data);
      return <div data-state={lifecycle.data?.lifecycleState ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // Initial visit
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <WarmRevisitHarness />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // Unmount and mark both detail and lifecycle stale (>30s warm revisit)
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <div />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail"], refetchType: "none" });
    });

    // Remount -> must fire only 1 fetch (coalescing lifecycle onto detail fetch)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <WarmRevisitHarness />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveWarmFetch({ ...agent, lifecycleVersion: 2 });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
  });

  it("disables background polling for settled lifecycle states while keeping 2s polling for active transitions", () => {
    // Settled/idle states must return false (no 30s background polling)
    expect(agentLifecycleRefetchInterval("ready")).toBe(false);
    expect(agentLifecycleRefetchInterval("paused")).toBe(false);
    expect(agentLifecycleRefetchInterval("terminated")).toBe(false);
    expect(agentLifecycleRefetchInterval("rejected")).toBe(false);
    expect(agentLifecycleRefetchInterval("pending_approval")).toBe(false);
    expect(agentLifecycleRefetchInterval(undefined)).toBe(false);

    // Active/transitioning phases must still poll at 2s
    expect(agentLifecycleRefetchInterval("preparing")).toBe(2_000);
    expect(agentLifecycleRefetchInterval("verifying")).toBe(2_000);
    expect(agentLifecycleRefetchInterval("pausing")).toBe(2_000);
    expect(agentLifecycleRefetchInterval("resuming")).toBe(2_000);
    expect(agentLifecycleRefetchInterval("terminating")).toBe(2_000);
    expect(agentLifecycleRefetchInterval("cleaning_up")).toBe(2_000);
  });

  it("refreshes slug-keyed AgentDetailPage plugin views by UUID when a live event invalidates only the UUID detail key (even if the rename changed urlKey)", async () => {
    const initial = makeAgent({ name: "Codie", urlKey: "codie" });
    const renamed = makeAgent({ name: "Codie Renamed", urlKey: "codie-renamed" });
    mockAgentsApi.get
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(renamed);
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        driver: "plugin",
        config: {},
        pluginDriver: { pluginKey: "example.env", driverKey: "tasks" },
      },
    ]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Populate roster so useAgentEnvironmentSlots disables its UUID detail query
    queryClient.setQueryData(["agents", COMPANY_ID], [initial]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/ACME/agents/codie/plugin:example.env:console"]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route path="/:companyPrefix/agents/:agentId/:tab" element={<AgentDetailPage />} />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Codie");

    // Live event invalidates only the UUID detail key -> refreshes by UUID (not stale slug)
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(mockAgentsApi.get).toHaveBeenLastCalledWith(AGENT_ID, COMPANY_ID);
    expect(container.textContent).toContain("Codie Renamed");
  });

  it("coalesces slug detail and useAgentLifecycleStatus into 1 fetch on a live UUID invalidation", async () => {
    const initial = makeAgent({ name: "Codie", urlKey: "codie", lifecycleVersion: 1 });
    const updated = makeAgent({ name: "Codie Live", urlKey: "codie", lifecycleVersion: 2 });
    let resolveLive!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveLive = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function SlugDetailAndLifecycleHarness() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(initial.urlKey, COMPANY_ID),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, initial.urlKey, COMPANY_ID),
        staleTime: AGENT_DETAIL_STALE_TIME_MS,
        refetchOnWindowFocus: false,
      });
      const lifecycle = useAgentLifecycleStatus(detail.data, {
        initialDataUpdatedAt: detail.dataUpdatedAt,
      });
      return (
        <div
          data-name={detail.data?.name ?? ""}
          data-version={lifecycle.data?.lifecycleVersion ?? ""}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlugDetailAndLifecycleHarness />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // Live event invalidates only the UUID detail key -> lifecycle + slug detail coalesce into 1 fetch
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveLive(updated);
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-name]")?.getAttribute("data-name")).toBe("Codie Live");
    expect(container.querySelector("[data-version]")?.getAttribute("data-version")).toBe("2");
  });

  it("refreshes a slug-keyed view when a live UUID invalidation arrives while a slower initial fetch is in flight", async () => {
    const initial = makeAgent({ name: "Codie Initial", urlKey: "codie" });
    const slowStale = makeAgent({ name: "Codie Stale", urlKey: "codie" });
    const freshLive = makeAgent({ name: "Codie Fresh", urlKey: "codie" });
    let resolveSlow!: (value: Agent) => void;
    let resolveFresh!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveSlow = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveFresh = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function SlugObserver() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(initial.urlKey, COMPANY_ID),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, initial.urlKey, COMPANY_ID),
        staleTime: AGENT_DETAIL_STALE_TIME_MS,
        refetchOnWindowFocus: false,
      });
      return <div data-name={detail.data?.name ?? ""} />;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlugObserver />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // Start a slow slug refetch, then fire a live UUID invalidation while it is still in flight
    await act(async () => {
      void queryClient.refetchQueries({ queryKey: agentDetailQueryKey(initial.urlKey, COMPANY_ID) });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveFresh(freshLive);
      resolveSlow(slowStale);
    });
    await flushReact();
    expect(container.querySelector("[data-name]")?.getAttribute("data-name")).toBe("Codie Fresh");
  });

  it("does not overwrite a new agent reusing an old slug when the previous owner is invalidated, and surfaces refresh errors", async () => {
    const agentA = makeAgent({ id: AGENT_ID, name: "Codie A", urlKey: "codie" });
    const agentBId = "00000000-0000-4000-8000-000000000002";
    const agentB = makeAgent({ id: agentBId, name: "Codie B", urlKey: "codie" });

    mockAgentsApi.get
      .mockResolvedValueOnce(agentA)
      .mockResolvedValueOnce(agentB)
      .mockRejectedValueOnce(new Error("Upstream failure"));
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        driver: "plugin",
        config: {},
        pluginDriver: { pluginKey: "example.env", driverKey: "tasks" },
      },
    ]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Load agent A by slug first so alias map learns A -> "codie"
    await fetchAgentDetailWithAliases(queryClient, "codie", COMPANY_ID);
    queryClient.removeQueries({ queryKey: ["agents", "detail", "codie"] });

    // 2. Agent B now owns "codie" and user opens B's plugin page
    queryClient.setQueryData(["agents", COMPANY_ID], [agentB]);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/ACME/agents/codie/plugin:example.env:console"]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route path="/:companyPrefix/agents/:agentId/:tab" element={<AgentDetailPage />} />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Codie B");

    // 3. A live event invalidates agent A's UUID -> must NOT refetch or overwrite B's page
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Codie B");

    // 4. A live event invalidates agent B's UUID and the refresh fails -> error surfaces on the page
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail", agentBId] });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("Agent unavailable");
  });

  it("preserves the canonical UUID target across React Query retries after a transient refresh failure", async () => {
    const initial = makeAgent({ name: "Codie", urlKey: "codie" });
    const renamed = makeAgent({ name: "Codie Retried", urlKey: "codie-retried" });
    mockAgentsApi.get
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error("Transient 503"))
      .mockResolvedValueOnce(renamed);
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        driver: "plugin",
        config: {},
        pluginDriver: { pluginKey: "example.env", driverKey: "tasks" },
      },
    ]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    queryClient.setQueryData(["agents", COMPANY_ID], [initial]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/ACME/agents/codie/plugin:example.env:console"]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route path="/:companyPrefix/agents/:agentId/:tab" element={<AgentDetailPage />} />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);
    expect(mockAgentsApi.get).toHaveBeenNthCalledWith(2, AGENT_ID, COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenNthCalledWith(3, AGENT_ID, COMPANY_ID);
    expect(container.textContent).toContain("Codie Retried");
  });

  it("does not coalesce a post-invalidation lifecycle refetch onto a slow pre-invalidation slug fetch", async () => {
    const initial = makeAgent({ name: "Codie", urlKey: "codie", lifecycleVersion: 1 });
    const slowStale = makeAgent({ name: "Codie Stale", urlKey: "codie", lifecycleVersion: 1 });
    const freshLive = makeAgent({ name: "Codie Fresh", urlKey: "codie", lifecycleVersion: 3 });
    let resolveSlow!: (value: Agent) => void;
    let resolveFresh!: (value: Agent) => void;
    mockAgentsApi.get
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveSlow = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveFresh = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function SlugAndLifecycleHarness() {
      const detail = useQuery({
        queryKey: agentDetailQueryKey(initial.urlKey, COMPANY_ID),
        queryFn: () => fetchAgentDetailWithAliases(queryClient, initial.urlKey, COMPANY_ID),
        staleTime: AGENT_DETAIL_STALE_TIME_MS,
        refetchOnWindowFocus: false,
      });
      const lifecycle = useAgentLifecycleStatus(detail.data, {
        initialDataUpdatedAt: detail.dataUpdatedAt,
      });
      return (
        <div
          data-name={detail.data?.name ?? ""}
          data-version={lifecycle.data?.lifecycleVersion ?? ""}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlugAndLifecycleHarness />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    // Start slow pre-invalidation slug refetch
    await act(async () => {
      void queryClient.refetchQueries({ queryKey: agentDetailQueryKey(initial.urlKey, COMPANY_ID) });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    // Fire UUID invalidation while slow slug refetch is still in flight ->
    // lifecycle must NOT coalesce onto slowStale; lifecycle + slug share 1 fresh fetch (call #3)
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ["agents", "detail", AGENT_ID] });
    });
    await flushReact();
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(3);

    // Resolve fresh first and slow last -> both detail and lifecycle keep fresh data
    await act(async () => {
      resolveFresh(freshLive);
    });
    await flushReact();
    await act(async () => {
      resolveSlow(slowStale);
    });
    await flushReact();

    expect(container.querySelector("[data-name]")?.getAttribute("data-name")).toBe("Codie Fresh");
    expect(container.querySelector("[data-version]")?.getAttribute("data-version")).toBe("3");
  });

  it("coalesces concurrent slug and UUID fetches via cached company roster and seeds both alias keys with true updatedAt", async () => {
    const agent = makeAgent();
    let resolveAgent!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementation(
      () => new Promise<Agent>((resolve) => { resolveAgent = resolve; }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [agent]);

    const slugPromise = fetchAgentDetailWithAliases(queryClient, agent.urlKey, COMPANY_ID);
    const uuidPromise = fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID);
    const lifecycleA = fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: agent.urlKey,
    });
    const lifecycleB = fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: agent.urlKey,
    });

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    const beforeResolve = Date.now();
    resolveAgent(agent);
    const [a, b, c, d] = await Promise.all([slugPromise, uuidPromise, lifecycleA, lifecycleB]);
    expect(a.id).toBe(AGENT_ID);
    expect(b.id).toBe(AGENT_ID);
    expect(c.id).toBe(AGENT_ID);
    expect(d.id).toBe(AGENT_ID);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    const uuidState = queryClient.getQueryState(agentDetailQueryKey(agent.id, COMPANY_ID));
    const lifecycleState = queryClient.getQueryState(agentLifecycleQueryKey(agent.id, COMPANY_ID));
    expect(uuidState?.dataUpdatedAt).toBeGreaterThanOrEqual(beforeResolve);
    expect(lifecycleState?.dataUpdatedAt).toBeGreaterThanOrEqual(beforeResolve);
  });

  it("coalesces concurrent lifecycle-first and detail fetches and isolates sessions", async () => {
    const agent = makeAgent();
    let resolveFirst!: (value: Agent) => void;
    let resolveSecond!: (value: Agent) => void;
    mockAgentsApi.get
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<Agent>((resolve) => { resolveSecond = resolve; }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-a" } });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [agent]);

    const lcFirst = fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: agent.urlKey,
    });
    const lcSecond = fetchAgentDetailWithAliases(queryClient, agent.id, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: agent.urlKey,
    });
    const detailSecond = fetchAgentDetailWithAliases(queryClient, agent.urlKey, COMPANY_ID);

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-b" } });
    const otherSessionFetch = fetchAgentDetailWithAliases(queryClient, agent.urlKey, COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);

    resolveFirst(agent);
    resolveSecond({ ...agent, name: "Codie Session B" });
    const [r1, r2, r3, r4] = await Promise.all([lcFirst, lcSecond, detailSecond, otherSessionFetch]);
    expect(r1.id).toBe(AGENT_ID);
    expect(r2.id).toBe(AGENT_ID);
    expect(r3.id).toBe(AGENT_ID);
    expect(r4.name).toBe("Codie Session B");
    expect((queryClient.getQueryData(agentDetailQueryKey(agent.id, COMPANY_ID)) as Agent | undefined)?.name).toBe("Codie Session B");
  });

  it("does not return the wrong agent when a stale roster maps a reassigned slug to a renamed agent", async () => {
    const renamedAgentA = makeAgent({ id: AGENT_ID, name: "Renamed A", urlKey: "codie-old" });
    const newOwnerB = makeAgent({ id: AGENT_B_ID, name: "New Owner B", urlKey: "codie" });
    const staleRosterAgentA = makeAgent({ id: AGENT_ID, name: "Stale A", urlKey: "codie" });

    let resolveA!: (value: Agent) => void;
    let resolveB!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementation((ref: string) => {
      if (ref === AGENT_ID) {
        return new Promise<Agent>((resolve) => { resolveA = resolve; });
      }
      return new Promise<Agent>((resolve) => { resolveB = resolve; });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [staleRosterAgentA]);

    const fetchA = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID);
    const fetchB = fetchAgentDetailWithAliases(queryClient, "codie", COMPANY_ID);

    resolveA(renamedAgentA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveB(newOwnerB);

    const [resultA, resultB] = await Promise.all([fetchA, fetchB]);
    expect(resultA.id).toBe(AGENT_ID);
    expect(resultA.urlKey).toBe("codie-old");
    expect(resultB.id).toBe(AGENT_B_ID);
    expect(resultB.name).toBe("New Owner B");
    expect(mockAgentsApi.get).toHaveBeenCalledWith(AGENT_ID, COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenCalledWith("codie", COMPANY_ID);
  });

  it("resolves the route company prefix in AgentContextualSidebar when it differs from selectedCompanyId", async () => {
    mockCompanyState.selectedCompanyId = COMPANY_B_ID;
    const acmeAgent = makeAgent({ id: AGENT_ID, companyId: COMPANY_ID, name: "Acme Codie" });
    let resolveAgent!: (value: Agent) => void;
    mockAgentsApi.get.mockImplementation(
      () => new Promise<Agent>((resolve) => { resolveAgent = resolve; }),
    );
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        driver: "plugin",
        config: {},
        pluginDriver: { pluginKey: "example.env", driverKey: "tasks" },
      },
    ]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function MatchedRouteHarness() {
      return (
        <div>
          <AgentContextualSidebar agentRef={AGENT_ID} />
          <AgentDetailPage />
        </div>
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/ACME/agents/${AGENT_ID}/plugin:example.env:console`]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route path="/:companyPrefix/agents/:agentId/:tab" element={<MatchedRouteHarness />} />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(AGENT_ID, COMPANY_ID);

    await act(async () => {
      resolveAgent(acmeAgent);
    });
    await flushReact();

    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.get).not.toHaveBeenCalledWith(AGENT_ID, COMPANY_B_ID);
  });

  it("does not poison renamed-slug, UUID, or lifecycle fetches when an in-flight old-slug fetch rejects with 404", async () => {
    const oldAgent = makeAgent({ id: AGENT_ID, name: "YAML engineer", urlKey: "yaml-engineer" });
    const renamedAgent = makeAgent({
      id: AGENT_ID,
      name: "Renamed YAML engineer",
      urlKey: "renamed-yaml-engineer",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockAgentsApi.get.mockResolvedValueOnce(oldAgent);
    await fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID);
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [oldAgent]);
    queryClient.setQueryData(agentDetailQueryKey("renamed-yaml-engineer", COMPANY_ID), renamedAgent);

    let rejectOldSlug!: (error: Error) => void;
    mockAgentsApi.get.mockImplementation((ref: string) => {
      if (ref === "yaml-engineer") {
        return new Promise<Agent>((_resolve, reject) => { rejectOldSlug = reject; });
      }
      if (ref === "renamed-yaml-engineer" || ref === AGENT_ID) {
        return Promise.resolve(renamedAgent);
      }
      return Promise.reject(new Error(`Unexpected ref: ${ref}`));
    });

    const oldSlugFetch = fetchAgentDetailWithAliases(queryClient, "yaml-engineer", COMPANY_ID);
    const renamedSlugFetch = fetchAgentDetailWithAliases(queryClient, "renamed-yaml-engineer", COMPANY_ID);
    const uuidDetailFetch = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID);
    const lifecycleFetch = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      seedDetailCache: false,
      urlKey: "yaml-engineer",
    });

    rejectOldSlug(Object.assign(new Error("Agent not found"), { status: 404 }));

    await expect(oldSlugFetch).rejects.toThrow("Agent not found");
    const [renamedResult, uuidResult, lifecycleResult] = await Promise.all([
      renamedSlugFetch,
      uuidDetailFetch,
      lifecycleFetch,
    ]);
    expect(renamedResult.urlKey).toBe("renamed-yaml-engineer");
    expect(uuidResult.urlKey).toBe("renamed-yaml-engineer");
    expect(lifecycleResult.urlKey).toBe("renamed-yaml-engineer");
    expect(mockAgentsApi.get).toHaveBeenCalledWith("renamed-yaml-engineer", COMPANY_ID);
    expect(mockAgentsApi.get).toHaveBeenCalledWith(AGENT_ID, COMPANY_ID);
  });

  it("propagates genuine 404 errors for same-key fetches without double-fetching", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockAgentsApi.get.mockRejectedValueOnce(Object.assign(new Error("Agent not found"), { status: 404 }));
    await expect(fetchAgentDetailWithAliases(queryClient, "missing-slug", COMPANY_ID)).rejects.toThrow(
      "Agent not found",
    );
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(1);

    let rejectMissingId!: (error: Error) => void;
    mockAgentsApi.get.mockImplementationOnce(
      () => new Promise<Agent>((_resolve, reject) => { rejectMissingId = reject; }),
    );
    const detailFetch = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID);
    const lifecycleFetch = fetchAgentDetailWithAliases(queryClient, AGENT_ID, COMPANY_ID, {
      seedDetailCache: false,
    });
    rejectMissingId(Object.assign(new Error("Agent not found"), { status: 404 }));

    await expect(detailFetch).rejects.toThrow("Agent not found");
    await expect(lifecycleFetch).rejects.toThrow("Agent not found");
    expect(mockAgentsApi.get).toHaveBeenCalledTimes(2);
  });
});
