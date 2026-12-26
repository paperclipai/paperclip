// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Environment, InstanceSettings } from "@paperclipai/shared";
import { experimentalSettingsQueryOptions, liveRunsQueryOptions } from "../api/companies-query";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { queryKeys } from "../lib/queryKeys";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { Agents, resolveAgentEnvironment } from "./Agents";
import {
  Agents as ProductionAgents,
  resolveAgentEnvironment as resolveProductionAgentEnvironment,
} from "./Agents.production";
import { useAgentsPageQueries, type InstanceDefaultEnvironmentStatus } from "./agents-page-queries";

const mockAgentsList = vi.hoisted(() => vi.fn());
const mockAgentsOrg = vi.hoisted(() => vi.fn());
const mockBuiltInAgentsList = vi.hoisted(() => vi.fn());
const mockEnvironmentsList = vi.hoisted(() => vi.fn());
const mockEnvironmentsCapabilities = vi.hoisted(() => vi.fn());
const mockLiveRunsForCompany = vi.hoisted(() => vi.fn());
const mockInstanceSettingsGet = vi.hoisted(() => vi.fn());
const mockInstanceSettingsGetExperimental = vi.hoisted(() => vi.fn());
const mockSharedPollingQuery = vi.hoisted(() => vi.fn());
const mockSharedPollingLeader = vi.hoisted(() => ({ isLeader: true }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
    companies: [{ id: "company-1", name: "Acme", issuePrefix: "ACM" }],
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewAgent: vi.fn() }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("../hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/useSharedPolling", () => ({
  useSharedPollingQuery: (options: {
    companyId: string | null | undefined;
    resourceKey: string;
    queryKey: readonly unknown[];
    enabled?: boolean;
    refetchInterval?: number | false;
    leaderOnly?: boolean;
  }) => {
    mockSharedPollingQuery(options);
    const isLeader = !options.leaderOnly || mockSharedPollingLeader.isLeader;
    return {
      isLeader,
      enabled: (options.enabled ?? true) && isLeader,
      refetchInterval: isLeader ? (options.refetchInterval ?? false) : false,
      publish: vi.fn(),
    };
  },
  usePublishSharedQueryData: () => {},
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/agents/all", search: "" }),
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    org: (...args: unknown[]) => mockAgentsOrg(...args),
  },
}));

vi.mock("../api/builtInAgents", () => ({
  builtInAgentsApi: {
    list: (...args: unknown[]) => mockBuiltInAgentsList(...args),
  },
}));

vi.mock("../api/environments", () => ({
  environmentsApi: {
    list: (...args: unknown[]) => mockEnvironmentsList(...args),
    capabilities: (...args: unknown[]) => mockEnvironmentsCapabilities(...args),
  },
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: (...args: unknown[]) => mockLiveRunsForCompany(...args),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: (...args: unknown[]) => mockInstanceSettingsGet(...args),
    getExperimental: (...args: unknown[]) => mockInstanceSettingsGetExperimental(...args),
  },
}));

vi.mock("@/components/primary-agent/PrimaryAgentPresentation", () => ({
  PrimaryAgentIndicator: () => null,
}));

vi.mock("@/components/AgentChatPin", () => ({
  AgentChatPin: () => null,
  useAgentChatPins: () => ({ isPinned: () => false, toggle: vi.fn() }),
}));

vi.mock("@/components/AgentAvatar", () => ({
  AgentAvatar: () => <span data-testid="agent-avatar" />,
}));

vi.mock("../components/LiveRunIndicator", () => ({
  LiveRunIndicator: ({ runId, liveCount }: { runId: string; liveCount?: number }) => (
    <span data-testid="live-run-indicator" data-run-id={runId} data-live-count={liveCount ?? 1}>
      live
    </span>
  ),
}));

vi.mock("./OrgChart", () => ({
  OrgChart: () => <div data-testid="org-chart" />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

function makeAgent(id = "agent-1", name = "Ada"): Agent {
  return {
    id,
    companyId: COMPANY_ID,
    name,
    urlKey: name.toLowerCase(),
    role: "engineer",
    title: "Staff Engineer",
    icon: null,
    status: "active",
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
    defaultEnvironmentId: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function makeEnvironment(id: string, name: string): Environment {
  return {
    id,
    name,
    description: null,
    driver: "local",
    config: {},
    envVars: {},
    metadata: null,
    status: "active",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe.each([
  { label: "Agents", renderPage: () => <Agents initialView="list" /> },
  { label: "Agents.production", renderPage: () => <ProductionAgents /> },
])("$label cache reuse and experimental gate", ({ label, renderPage }) => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    mockAgentsList.mockReset().mockResolvedValue([makeAgent()]);
    mockAgentsOrg.mockReset().mockResolvedValue([
      { id: "agent-1", name: "Ada", role: "engineer", status: "active", reports: [] },
    ]);
    mockBuiltInAgentsList.mockReset().mockResolvedValue([]);
    mockEnvironmentsList.mockReset().mockResolvedValue([
      makeEnvironment("env-1", "Primary Host"),
      makeEnvironment("env-2", "Secondary Host"),
    ]);
    mockEnvironmentsCapabilities.mockReset().mockResolvedValue({});
    mockLiveRunsForCompany.mockReset().mockResolvedValue([]);
    mockInstanceSettingsGet.mockReset().mockResolvedValue({
      defaultEnvironmentId: "env-1",
      experimental: { enableBuiltInAgents: true, enableEnvironments: true },
    });
    mockInstanceSettingsGetExperimental.mockReset().mockResolvedValue({
      enableBuiltInAgents: true,
      enableEnvironments: true,
    });
    mockSharedPollingQuery.mockReset();
    mockSharedPollingLeader.isLeader = true;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    queryClient.clear();
  });

  it("starts builtInAgents and environments in wave 1 from warm experimentalSettings without waiting on /api/instance/settings or duplicating /agents or /live-runs", async () => {
    const now = Date.now();
    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: true, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(
      companyAgentsQuery(COMPANY_ID).queryKey,
      [makeAgent()],
      { updatedAt: now },
    );
    queryClient.setQueryData(
      liveRunsQueryOptions(COMPANY_ID).queryKey,
      [{ id: "run-1", agentId: "agent-1", status: "running" }],
      { updatedAt: now },
    );

    // Hold /api/instance/settings open indefinitely to prove wave-1 queries do not wait on it.
    mockInstanceSettingsGet.mockReturnValue(new Promise(() => {}));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGetExperimental).toHaveBeenCalledTimes(0);
    expect(mockAgentsList).toHaveBeenCalledTimes(0);
    expect(mockLiveRunsForCompany).toHaveBeenCalledTimes(0);
    if (label === "Agents.production") {
      expect(container.querySelector('[data-testid="live-run-indicator"]')?.getAttribute("data-run-id")).toBe("run-1");
    } else {
      // Status column is hidden by default in List view; enabling it renders the cached live run.
      expect(container.querySelector('[data-testid="live-run-indicator"]')).toBeNull();
    }
  });

  it("skips builtInAgents when enableBuiltInAgents is disabled while loading environments in wave 1", async () => {
    const now = Date.now();
    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: false, enableEnvironments: false },
      { updatedAt: now },
    );
    queryClient.setQueryData(companyAgentsQuery(COMPANY_ID).queryKey, [makeAgent()], { updatedAt: now });
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGetExperimental).toHaveBeenCalledTimes(0);
    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(0);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
    expect(mockAgentsList).toHaveBeenCalledTimes(0);
    expect(mockLiveRunsForCompany).toHaveBeenCalledTimes(0);
  });

  it("reuses cached metadata queries across remounts and reacts to shared liveRuns cache updates", async () => {
    const now = Date.now();
    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: true, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(companyAgentsQuery(COMPANY_ID).queryKey, [makeAgent()], { updatedAt: now });
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });

    container.classList.add("paperclip-app-shell");
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {label === "Agents" ? <Agents initialView="org" /> : renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    if (label === "Agents") expect(container.hasAttribute("data-layout-org")).toBe(true);
    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
    expect(mockAgentsOrg).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="live-run-indicator"]')).toBeNull();

    // Update shared liveRuns cache (as LiveUpdatesProvider does) and verify badge updates.
    await act(async () => {
      queryClient.setQueryData(
        queryKeys.liveRuns(COMPANY_ID),
        [{ id: "run-live-2", agentId: "agent-1", status: "running" }],
        { updatedAt: Date.now() },
      );
    });
    await flush();
    if (label === "Agents.production") {
      expect(container.querySelector('[data-testid="live-run-indicator"]')?.getAttribute("data-run-id")).toBe("run-live-2");
    }

    // Remount and confirm 0 redundant fetches while staleTime is fresh.
    await act(async () => {
      root!.unmount();
    });
    expect(container.hasAttribute("data-layout-org")).toBe(false);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {label === "Agents" ? <Agents initialView="org" /> : renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
    expect(mockAgentsOrg).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(mockAgentsList).toHaveBeenCalledTimes(0);
    expect(mockLiveRunsForCompany).toHaveBeenCalledTimes(0);
  });

  it("falls back to seeded queryKeys.instance.settings when experimentalSettings is not separately seeded", async () => {
    const now = Date.now();
    queryClient.setQueryData(
      queryKeys.instance.settings,
      {
        defaultEnvironmentId: "env-1",
        experimental: { enableBuiltInAgents: true, enableEnvironments: true },
      } as Partial<InstanceSettings>,
      { updatedAt: now },
    );
    queryClient.setQueryData(companyAgentsQuery(COMPANY_ID).queryKey, [makeAgent()], { updatedAt: now });
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });
    mockInstanceSettingsGetExperimental.mockReturnValue(new Promise(() => {}));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(0);
  });

  it("keeps inherited environments in Loading state when environments resolve before /api/instance/settings, then resolves the remote default", async () => {
    const now = Date.now();
    const inheritedAgent = makeAgent("agent-inherited", "Ada");
    const explicitAgent = { ...makeAgent("agent-explicit", "Grace"), defaultEnvironmentId: "env-2" };

    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: false, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(
      companyAgentsQuery(COMPANY_ID).queryKey,
      [inheritedAgent, explicitAgent],
      { updatedAt: now },
    );
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });
    mockAgentsOrg.mockResolvedValue([
      { id: inheritedAgent.id, name: inheritedAgent.name, role: "engineer", status: "active", reports: [] },
      { id: explicitAgent.id, name: explicitAgent.name, role: "engineer", status: "active", reports: [] },
    ]);
    mockEnvironmentsList.mockResolvedValue([
      { ...makeEnvironment("env-1", "Remote Sandbox"), driver: "sandbox", config: { provider: "daytona" } },
      makeEnvironment("env-2", "Secondary Host"),
    ]);

    let resolveSettings!: (value: { defaultEnvironmentId: string | null; experimental: Record<string, boolean> }) => void;
    mockInstanceSettingsGet.mockReturnValue(
      new Promise<{ defaultEnvironmentId: string | null; experimental: Record<string, boolean> }>((resolve) => {
        resolveSettings = resolve;
      }),
    );

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    // Environments have resolved, but instanceSettings is still pending:
    // inherited agent must stay in Loading environment (never flash Local).
    expect(container.textContent).toContain("Loading environment");
    expect(container.textContent).toContain("Secondary Host");
    expect(container.querySelector('[title="Local - Paperclip host"]')).toBeNull();

    // Once instanceSettings arrives with defaultEnvironmentId: "env-1", inherited agent resolves to Remote Sandbox.
    await act(async () => {
      resolveSettings({
        defaultEnvironmentId: "env-1",
        experimental: { enableBuiltInAgents: false, enableEnvironments: true },
      });
    });
    await flush();

    expect(container.textContent).toContain("Remote Sandbox");
    expect(container.textContent).not.toContain("Loading environment");
    expect(container.querySelector('[title="Local - Paperclip host"]')).toBeNull();
  });

  it("shows Environment unavailable instead of Local for inherited environments when /api/instance/settings fails", async () => {
    const now = Date.now();
    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: false, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(companyAgentsQuery(COMPANY_ID).queryKey, [makeAgent()], { updatedAt: now });
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });
    mockInstanceSettingsGet.mockRejectedValue(new Error("settings unavailable"));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("Environment unavailable");
    expect(container.querySelector('[title="Local - Paperclip host"]')).toBeNull();
  });

  it("starts environments in wave 1 while holding builtInAgents until cold experimentalSettings resolves, and shares the live-runs polling channel across leader and follower tabs", async () => {
    let resolveExperimental!: (value: { enableBuiltInAgents: boolean; enableEnvironments: boolean }) => void;
    mockInstanceSettingsGetExperimental.mockReturnValue(
      new Promise<{ enableBuiltInAgents: boolean; enableEnvironments: boolean }>((resolve) => {
        resolveExperimental = resolve;
      }),
    );
    mockInstanceSettingsGet.mockReturnValue(new Promise(() => {}));

    // Follower tab must subscribe to the canonical live-runs channel without issuing /live-runs.
    mockSharedPollingLeader.isLeader = false;

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(mockSharedPollingQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: COMPANY_ID,
        resourceKey: "live-runs",
        queryKey: queryKeys.liveRuns(COMPANY_ID),
        refetchInterval: false,
        leaderOnly: true,
      }),
    );
    expect(mockLiveRunsForCompany).toHaveBeenCalledTimes(0);
    expect(mockInstanceSettingsGetExperimental).toHaveBeenCalledTimes(1);
    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(0);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveExperimental({ enableBuiltInAgents: true, enableEnvironments: true });
    });
    await flush();

    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(1);
  });

  it("never flashes Local when /agents resolves before /api/instance/settings", async () => {
    mockEnvironmentsList.mockResolvedValue([
      { ...makeEnvironment("env-1", "Remote Sandbox"), driver: "sandbox", config: { provider: "daytona" } },
      makeEnvironment("env-2", "Secondary Host"),
    ]);
    let resolveSettings!: (value: { defaultEnvironmentId: string | null; experimental: Record<string, boolean> }) => void;
    mockInstanceSettingsGet.mockReturnValue(
      new Promise<{ defaultEnvironmentId: string | null; experimental: Record<string, boolean> }>((resolve) => {
        resolveSettings = resolve;
      }),
    );

    const observedStatuses: InstanceDefaultEnvironmentStatus[] = [];
    function StatusProbe() {
      const { instanceDefaultEnvironmentStatus } = useAgentsPageQueries(COMPANY_ID, "list");
      observedStatuses.push(instanceDefaultEnvironmentStatus);
      return null;
    }

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <StatusProbe />
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    // /agents and /environments resolved while /api/instance/settings is still in flight:
    // status must stay "loading" (never prematurely "resolved") and never show Local.
    expect(observedStatuses.at(-1)).toBe("loading");
    expect(container.textContent).toContain("Loading environment");
    expect(container.querySelector('[title="Local - Paperclip host"]')).toBeNull();

    await act(async () => {
      resolveSettings({
        defaultEnvironmentId: "env-1",
        experimental: { enableBuiltInAgents: false, enableEnvironments: true },
      });
    });
    await flush();

    expect(observedStatuses.at(-1)).toBe("resolved");
    expect(container.textContent).toContain("Remote Sandbox");
  });

  it("reports error status for inherited environments when /api/instance/settings fails", async () => {
    mockInstanceSettingsGet.mockRejectedValue(new Error("instance settings failed"));

    let lastStatus: InstanceDefaultEnvironmentStatus | undefined;
    function StatusProbe() {
      const { instanceDefaultEnvironmentStatus } = useAgentsPageQueries(COMPANY_ID, "list");
      lastStatus = instanceDefaultEnvironmentStatus;
      return null;
    }

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <StatusProbe />
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(lastStatus).toBe("error");
    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(1);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[title="Local - Paperclip host"]')).toBeNull();
  });

  it("holds the list skeleton and readiness gate until environments settle so neither single-env nor multi-env rows shift height", async () => {
    resetPageContentGatesForTest();
    let resolveEnvironments!: (value: unknown[]) => void;
    mockEnvironmentsList.mockReturnValue(new Promise((resolve) => { resolveEnvironments = resolve; }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    // While /environments is pending, rows must not render prematurely and page readiness must remain pending.
    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);
    expect(container.textContent).not.toContain("Loading environment");
    expect(container.textContent).not.toContain("Ada");

    // Once a delayed multi-environment response arrives, rows paint once with their environment details and readiness clears.
    await act(async () => {
      resolveEnvironments([
        { id: "env-1", name: "Remote Sandbox", driver: "daytona" },
        { id: "env-2", name: "Secondary Host", driver: "ssh" },
      ]);
    });
    await flush();

    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });
    expect(container.textContent).toContain("Ada");
    expect(container.textContent).toContain("Remote Sandbox");
  });

  it("renders Microsoft Foundry and Cursor Cloud as Provider-hosted instead of falling back to instanceDefaultEnvironmentId (e.g. Paperclip Sandbox (Legacy))", async () => {
    const now = Date.now();
    const inheritedLocalAgent = makeAgent("agent-local", "Ada");
    const foundryAgent: Agent = {
      ...makeAgent("agent-foundry", "Foundry Triage"),
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "azure_foundry", foundryAgentName: "triage-bot" },
      defaultEnvironmentId: null,
    };
    const cursorCloudAgent: Agent = {
      ...makeAgent("agent-cursor", "Cursor Cloud Bot"),
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", model: "gpt-5" },
      defaultEnvironmentId: null,
    };
    const legacySandbox: Environment = {
      ...makeEnvironment("env-legacy", "Paperclip Sandbox (Legacy)"),
      driver: "sandbox",
      metadata: { managedByPaperclip: true },
    };
    const environmentsById = new Map<string, Environment>([
      [legacySandbox.id, legacySandbox],
      ["env-2", makeEnvironment("env-2", "Secondary Host")],
    ]);

    for (const resolver of [resolveAgentEnvironment, resolveProductionAgentEnvironment]) {
      for (const status of ["resolved", "loading", "error"] as const) {
        expect(resolver(foundryAgent, environmentsById, "env-legacy", status)).toEqual({
          label: "Microsoft Foundry",
          detail: "Provider-hosted",
          title: "Microsoft Foundry - Provider-hosted",
        });
        expect(resolver(cursorCloudAgent, environmentsById, "env-legacy", status)).toEqual({
          label: "Cursor Cloud",
          detail: "Provider-hosted",
          title: "Cursor Cloud - Provider-hosted",
        });
      }
      expect(
        resolver(
          { ...foundryAgent, defaultEnvironmentId: "env-legacy" },
          environmentsById,
          "env-legacy",
          "resolved",
        ),
      ).toEqual({
        label: "Microsoft Foundry",
        detail: "Provider-hosted",
        title: "Microsoft Foundry - Provider-hosted",
      });
    }

    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: false, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(
      companyAgentsQuery(COMPANY_ID).queryKey,
      [inheritedLocalAgent, foundryAgent, cursorCloudAgent],
      { updatedAt: now },
    );
    queryClient.setQueryData(liveRunsQueryOptions(COMPANY_ID).queryKey, [], { updatedAt: now });
    mockAgentsOrg.mockResolvedValue([
      { id: inheritedLocalAgent.id, name: inheritedLocalAgent.name, role: "engineer", status: "active", reports: [] },
      { id: foundryAgent.id, name: foundryAgent.name, role: "engineer", status: "active", reports: [] },
      { id: cursorCloudAgent.id, name: cursorCloudAgent.name, role: "engineer", status: "active", reports: [] },
    ]);
    mockEnvironmentsList.mockResolvedValue([
      legacySandbox,
      makeEnvironment("env-2", "Secondary Host"),
    ]);
    mockInstanceSettingsGet.mockResolvedValue({
      defaultEnvironmentId: "env-legacy",
      experimental: { enableBuiltInAgents: false, enableEnvironments: true },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.querySelector('[title="Microsoft Foundry - Provider-hosted"]')).not.toBeNull();
    expect(container.querySelector('[title="Cursor Cloud - Provider-hosted"]')).not.toBeNull();
    expect(container.querySelectorAll('[title="Paperclip Sandbox (Legacy)"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("Managed by Paperclip");
  });

  it("shows only Live (not both Live and Running) for a running agent while preserving paused status alongside queued live runs", async () => {
    localStorage.clear();
    const now = Date.now();
    const runningAgent: Agent = {
      ...makeAgent("agent-running", "Runner"),
      status: "running",
      lastHeartbeatAt: new Date(now - 120_000),
    };
    const pausedAgent: Agent = {
      ...makeAgent("agent-paused", "Paused Bot"),
      status: "paused",
      lastHeartbeatAt: null,
    };
    const idleAgent: Agent = {
      ...makeAgent("agent-idle", "Idle Bot"),
      status: "idle",
      lastHeartbeatAt: null,
    };

    queryClient.setQueryData(
      experimentalSettingsQueryOptions.queryKey,
      { enableBuiltInAgents: false, enableEnvironments: true },
      { updatedAt: now },
    );
    queryClient.setQueryData(
      companyAgentsQuery(COMPANY_ID).queryKey,
      [runningAgent, pausedAgent, idleAgent],
      { updatedAt: now },
    );
    queryClient.setQueryData(
      liveRunsQueryOptions(COMPANY_ID).queryKey,
      [
        { id: "run-1", agentId: runningAgent.id, status: "running" },
        { id: "run-2", agentId: pausedAgent.id, status: "queued" },
      ],
      { updatedAt: now },
    );
    mockEnvironmentsList.mockResolvedValue([makeEnvironment("env-1", "Paperclip Sandbox (Legacy)")]);
    mockInstanceSettingsGet.mockResolvedValue({
      defaultEnvironmentId: "env-1",
      experimental: { enableBuiltInAgents: false, enableEnvironments: true },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          {renderPage()}
        </QueryClientProvider>,
      );
    });
    await flush();

    const listViewButton = container.querySelector<HTMLButtonElement>("button[aria-label='List view']");
    if (listViewButton && listViewButton.getAttribute("aria-pressed") !== "true") {
      await act(async () => {
        listViewButton.click();
      });
      await flush();
    }

    // Status and Last run are hidden by default.
    const defaultHeaders = [...container.querySelectorAll("thead th[scope='col']")].map((th) => th.textContent?.trim());
    expect(defaultHeaders).not.toContain("Status");
    expect(defaultHeaders).not.toContain("Last run");
    expect(defaultHeaders).toContain("Environment");

    // Enable Status and Last run via the Columns picker.
    const columnsTrigger = container.querySelector<HTMLButtonElement>("button[aria-label='Columns']")!;
    expect(columnsTrigger).not.toBeNull();
    await act(async () => {
      columnsTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      columnsTrigger.click();
    });
    const menuItems = [...document.body.querySelectorAll<HTMLElement>("[role='menuitemcheckbox']")];
    const statusItem = menuItems.find((el) => el.textContent?.trim() === "Status")!;
    const lastRunItem = menuItems.find((el) => el.textContent?.trim() === "Last run")!;
    await act(async () => {
      statusItem.click();
    });
    await act(async () => {
      lastRunItem.click();
    });

    const rows = [...container.querySelectorAll("tbody tr")];
    const runnerRow = rows.find((row) => row.textContent?.includes("Runner"))!;
    expect(runnerRow.textContent).toContain("live");
    expect(runnerRow.textContent).not.toContain("running");
    expect(runnerRow.textContent).toContain("2m ago");
    const pausedRow = rows.find((row) => row.textContent?.includes("Paused Bot"))!;
    expect(pausedRow.textContent).toContain("live");
    expect(pausedRow.textContent).toContain("paused");
    localStorage.clear();
  });
});
