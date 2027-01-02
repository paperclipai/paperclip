// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import type { AgentDetail as AgentDetailRecord } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { AgentAllowedConnectors } from "./agent-detail/AgentAllowedConnectors";
import { AgentToolsTab } from "./AgentToolsTab";

const mockToolsApi = vi.hoisted(() => ({
  getEffectiveProfilesForAgent: vi.fn(),
  getEffectiveProfileConnectionsForAgent: vi.fn(),
  listConnections: vi.fn(),
  listApplications: vi.fn(),
  listPolicies: vi.fn(),
  listConnectionGrants: vi.fn(),
  listCatalog: vi.fn(),
  putConnectionInstalls: vi.fn(),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: mockToolsApi,
}));

vi.mock("../api/tools", () => ({
  toolsApi: mockToolsApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "ACME" },
    companies: [{ id: "company-1", issuePrefix: "ACME" }],
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeAgent(id = "agent-1"): AgentDetailRecord {
  return {
    id,
    companyId: "company-1",
    name: "Builder",
    role: "engineer",
    status: "idle",
  } as AgentDetailRecord;
}

describe("AgentToolsTab & AgentAllowedConnectors cache reuse and AbortSignal", () => {
  const roots: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = "";
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  function setupDefaultMocks(companyId = "company-1", agentId = "agent-1") {
    const connectionId = "conn-github";
    const applicationId = "app-github";

    mockToolsApi.getEffectiveProfileConnectionsForAgent.mockResolvedValue({
      agentId,
      profileIds: ["profile-1"],
      allowedConnectionIds: [connectionId],
      installedConnections: [],
    });
    mockToolsApi.getEffectiveProfilesForAgent.mockResolvedValue({
      agentId,
      profiles: [],
      entries: [{ id: "entry-1", effect: "include", connectionId }],
      bindings: [],
      allowedTools: [],
      allowedToolNames: [],
      installedConnections: [],
    });
    mockToolsApi.listConnections.mockResolvedValue({
      connections: [
        {
          id: connectionId,
          companyId,
          applicationId,
          name: "GitHub",
          status: "active",
          enabled: true,
          credentialPolicy: "shared",
          config: { sourceTemplateKey: "github" },
          installs: [{ targetType: "agent", targetId: agentId }],
        },
      ],
    });
    mockToolsApi.listApplications.mockResolvedValue({
      applications: [{ id: applicationId, name: "GitHub", applicationKey: "github" }],
    });
    mockToolsApi.listPolicies.mockResolvedValue({ policies: [] });
    mockToolsApi.listConnectionGrants.mockResolvedValue({
      grants: [],
      currentUserId: "user-1",
      dedicatedAgentIds: [],
    });
    mockToolsApi.listCatalog.mockResolvedValue({ catalog: [] });
    mockToolsApi.putConnectionInstalls.mockResolvedValue({
      connectionId,
      installs: [],
    });
  }

  it("reuses connections and permissions queries across Overview <-> Permissions tab switches and window focus within 60s", async () => {
    const companyId = "company-1";
    const agent = makeAgent("agent-1");
    setupDefaultMocks(companyId, agent.id);

    // Default staleTime: 0 mirrors production QueryClient defaults.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. Mount Overview (AgentAllowedConnectors)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agent.id} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledTimes(1);

    // 2. Switch to Permissions (AgentToolsTab)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // listConnections MUST be reused from cache (still 1x, not 2x).
    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledWith(companyId, {
      agentId: agent.id,
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listConnectionGrants).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listCatalog).toHaveBeenCalledTimes(1);

    // 3. Window focus must not trigger refetches.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnectionGrants).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listCatalog).toHaveBeenCalledTimes(1);

    // 4. Switch back to Overview, then back to Permissions within 60s.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agent.id} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnectionGrants).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listCatalog).toHaveBeenCalledTimes(1);
  });

  it("does not refetch on window focus even after queries become stale past 60s", async () => {
    vi.useFakeTimers();
    const companyId = "company-1";
    const agent = makeAgent("agent-1");
    setupDefaultMocks(companyId, agent.id);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // Mount both AgentAllowedConnectors and AgentToolsTab so all queries are active observers.
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agent.id} />
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnectionGrants).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listCatalog).toHaveBeenCalledTimes(1);

    // Advance past the 60s staleTime so every query is now stale.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    // Trigger window focus — with refetchOnWindowFocus: false, zero reads should re-run.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listApplications).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfileConnectionsForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnectionGrants).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listCatalog).toHaveBeenCalledTimes(1);
  });

  it("refreshes connections and effective profiles immediately after install mutation invalidation", async () => {
    const companyId = "company-1";
    const agent = makeAgent("agent-1");
    setupDefaultMocks(companyId, agent.id);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(1);

    const checkbox = container.querySelector<HTMLButtonElement>('button[role="checkbox"]');
    expect(checkbox).not.toBeNull();

    await act(async () => {
      checkbox!.click();
    });

    // Wait past the 250ms autosave debounce.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    await flushReact();

    expect(mockToolsApi.putConnectionInstalls).toHaveBeenCalledTimes(1);
    expect(mockToolsApi.listConnections).toHaveBeenCalledTimes(2);
    expect(mockToolsApi.getEffectiveProfilesForAgent).toHaveBeenCalledTimes(2);
  });

  it("forwards AbortSignal and cancels in-flight requests when AgentAllowedConnectors unmounts", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";
    const signals: Array<AbortSignal | undefined> = [];

    mockToolsApi.getEffectiveProfileConnectionsForAgent.mockImplementation(
      (_c: string, _a: string, options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        return new Promise(() => {});
      },
    );
    mockToolsApi.listConnections.mockImplementation((_c: string, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal);
      return new Promise(() => {});
    });
    mockToolsApi.listApplications.mockImplementation((_c: string, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal);
      return new Promise(() => {});
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentAllowedConnectors companyId={companyId} agentId={agentId} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact(2);

    expect(signals).toHaveLength(3);
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
    }

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    for (const signal of signals) {
      expect(signal!.aborted).toBe(true);
    }
  });

  it("forwards AbortSignal and cancels in-flight requests when AgentToolsTab unmounts", async () => {
    const companyId = "company-1";
    const agent = makeAgent("agent-1");
    const primarySignals: Array<AbortSignal | undefined> = [];
    const secondarySignals: Array<AbortSignal | undefined> = [];

    mockToolsApi.listConnections.mockResolvedValue({
      connections: [
        {
          id: "conn-github",
          companyId,
          applicationId: "app-github",
          name: "GitHub",
          status: "active",
          enabled: true,
          credentialPolicy: "shared",
          config: { sourceTemplateKey: "github" },
          installs: [{ targetType: "agent", targetId: agent.id }],
        },
      ],
    });
    mockToolsApi.getEffectiveProfilesForAgent.mockImplementation(
      (_c: string, _a: string, options?: { signal?: AbortSignal }) => {
        primarySignals.push(options?.signal);
        return new Promise(() => {});
      },
    );
    mockToolsApi.listPolicies.mockImplementation((_c: string, options?: { signal?: AbortSignal }) => {
      primarySignals.push(options?.signal);
      return new Promise(() => {});
    });
    mockToolsApi.listConnectionGrants.mockImplementation((_id: string, options?: { signal?: AbortSignal }) => {
      secondarySignals.push(options?.signal);
      return new Promise(() => {});
    });
    mockToolsApi.listCatalog.mockImplementation((_id: string, options?: { signal?: AbortSignal }) => {
      secondarySignals.push(options?.signal);
      return new Promise(() => {});
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockToolsApi.listConnections).toHaveBeenCalledWith(companyId, {
      view: "permissions",
      signal: expect.any(AbortSignal),
    });
    expect(mockToolsApi.listPolicies).toHaveBeenCalledWith(companyId, {
      agentId: agent.id,
      signal: expect.any(AbortSignal),
    });
    expect(primarySignals).toHaveLength(2);
    expect(secondarySignals).toHaveLength(2);
    for (const signal of [...primarySignals, ...secondarySignals]) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
    }

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    for (const signal of [...primarySignals, ...secondarySignals]) {
      expect(signal!.aborted).toBe(true);
    }
  });

  it("isolates permissions connections cache from full /apps cache, preserves server policy order, and responds to prefix invalidation", async () => {
    const companyId = "company-1";
    const agent = makeAgent("agent-1");
    setupDefaultMocks(companyId, agent.id);
    mockToolsApi.listPolicies.mockResolvedValue({
      policies: [
        {
          id: "policy-3",
          companyId,
          name: "Allow GitHub reads",
          description: "Scoped rule",
          policyType: "allow",
          priority: 300,
          enabled: true,
          selectors: { agentId: agent.id },
          order: 3,
        },
      ],
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Pre-seed the full /apps connections cache to verify the permissions sub-key never overwrites it.
    const fullSentinel = {
      connections: [{ id: "full-conn", name: "Full Apps Entry", agentInstructions: { enabled: true, text: "keep" } }],
    };
    queryClient.setQueryData(queryKeys.tools.connections(companyId), fullSentinel);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentToolsTab companyId={companyId} agent={agent} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // Full /apps cache entry is untouched by the slim permissions query.
    expect(queryClient.getQueryData(queryKeys.tools.connections(companyId))).toBe(fullSentinel);
    // Server-supplied 1-based company order (#3) is preserved.
    expect(container.textContent).toContain("#3 Allow GitHub reads");

    // Prefix invalidation of policies refreshes the agent-scoped sub-key automatically.
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(1);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.tools.policies(companyId) });
    });
    await flushReact();
    expect(mockToolsApi.listPolicies).toHaveBeenCalledTimes(2);
  });
});
