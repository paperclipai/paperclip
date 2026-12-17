// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Environment, InstanceSettings } from "@paperclipai/shared";
import { experimentalSettingsQueryOptions, liveRunsQueryOptions } from "../api/companies-query";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { queryKeys } from "../lib/queryKeys";
import { Agents } from "./Agents";
import { Agents as ProductionAgents } from "./Agents.production";

const mockAgentsList = vi.hoisted(() => vi.fn());
const mockAgentsOrg = vi.hoisted(() => vi.fn());
const mockBuiltInAgentsList = vi.hoisted(() => vi.fn());
const mockEnvironmentsList = vi.hoisted(() => vi.fn());
const mockEnvironmentsCapabilities = vi.hoisted(() => vi.fn());
const mockLiveRunsForCompany = vi.hoisted(() => vi.fn());
const mockInstanceSettingsGet = vi.hoisted(() => vi.fn());
const mockInstanceSettingsGetExperimental = vi.hoisted(() => vi.fn());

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
  useSharedPollingQuery: ({ enabled, refetchInterval }: { enabled?: boolean; refetchInterval?: number | false }) => ({
    isLeader: true,
    enabled: enabled ?? true,
    refetchInterval: refetchInterval ?? false,
    publish: vi.fn(),
  }),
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
    expect(container.querySelector('[data-testid="live-run-indicator"]')?.getAttribute("data-run-id")).toBe("run-1");
  });

  it("skips /api/instance/settings completely when experimental flags are disabled", async () => {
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

    expect(mockInstanceSettingsGet).toHaveBeenCalledTimes(0);
    expect(mockInstanceSettingsGetExperimental).toHaveBeenCalledTimes(0);
    expect(mockBuiltInAgentsList).toHaveBeenCalledTimes(0);
    expect(mockEnvironmentsList).toHaveBeenCalledTimes(0);
    expect(mockEnvironmentsCapabilities).toHaveBeenCalledTimes(0);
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
});
