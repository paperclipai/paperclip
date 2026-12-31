// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentInstructionsBundle, AgentInstructionsFileDetail } from "@paperclipai/shared";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { agentDetailQueryKey } from "@/lib/agent-detail-query";
import { createConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { AgentDetail } from "@/pages/AgentDetail";
import { AgentHistoryDialog } from "@/pages/agent-detail/AgentHistoryDialog";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  runtimeState: vi.fn(),
  skills: vi.fn(),
  activitySummary: vi.fn(),
  instructionsBundle: vi.fn(),
  instructionsFile: vi.fn(),
  instructionCandidates: vi.fn(),
  renameInstructionsFile: vi.fn(),
  listConfigRevisions: vi.fn(),
  rawInstructionsFile: vi.fn(() => "/api/agents/raw"),
  downloadInstructionsFile: vi.fn(() => "/api/agents/download"),
}));

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockHeartbeatsApi = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  providerTraceMetadata: vi.fn(async () => []),
}));

const mockIssuesApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

const mockBuiltInAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockResourceMembershipsApi = vi.hoisted(() => ({
  listMine: vi.fn(),
}));

const mockCompanyState = vi.hoisted(() => ({
  selectedCompanyId: "00000000-0000-4000-8000-000000000099" as string | null,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/adapters", () => ({
  adaptersApi: mockAdaptersApi,
}));

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: mockHeartbeatsApi,
}));

vi.mock("@/api/activity", () => ({
  activityApi: { issuesForRun: async () => [] },
}));

vi.mock("@/components/run-log/LogViewer", () => ({ LogViewer: () => null }));

vi.mock("@/api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("@/api/builtInAgents", () => ({
  builtInAgentsApi: mockBuiltInAgentsApi,
}));

vi.mock("@/api/resourceMemberships", () => ({
  resourceMembershipsApi: mockResourceMembershipsApi,
}));

vi.mock("@/features/connections/ConnectionInstructions", () => ({
  AgentConnectionInstructions: () => null,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [],
    selectedCompany: null,
    selectedCompanyId: mockCompanyState.selectedCompanyId,
    setSelectedCompanyId: vi.fn(),
  }),
  useOptionalCompany: () => ({
    companies: [],
    selectedCompany: null,
    selectedCompanyId: mockCompanyState.selectedCompanyId,
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({ closePanel: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: vi.fn() }),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "00000000-0000-4000-8000-000000000099";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "00000000-0000-4000-8000-0000000000a1",
    companyId: COMPANY_ID,
    name: "Fry",
    urlKey: "fry",
    role: "engineer",
    title: "Engineer",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  } as Agent;
}

function makeBundle(overrides: Partial<AgentInstructionsBundle> = {}): AgentInstructionsBundle {
  return {
    mode: "managed",
    rootPath: "/managed/fry",
    managedRootPath: "/managed/fry",
    entryFile: "AGENTS.md",
    resolvedEntryPath: "/managed/fry/AGENTS.md",
    editable: true,
    warnings: [],
    legacyPromptTemplateActive: false,
    legacyBootstrapPromptTemplateActive: false,
    files: [
      {
        path: "AGENTS.md",
        size: 18,
        language: "markdown",
        markdown: true,
        isEntryFile: true,
        editable: true,
        deprecated: false,
        virtual: false,
        contentHash: "hash-agents",
      },
    ],
    ...overrides,
  } as AgentInstructionsBundle;
}

function makeFileDetail(path: string, content: string): AgentInstructionsFileDetail {
  return {
    path,
    size: content.length,
    language: "markdown",
    markdown: true,
    isEntryFile: true,
    editable: true,
    deprecated: false,
    virtual: false,
    content,
    contentHash: `hash-${path}`,
  } as AgentInstructionsFileDetail;
}

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function flushAnimationFrames() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
  }
}

describe("AgentDetail Identity readiness, parallel entry fetch, and agents dedup", () => {
  const roots: Root[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = "";
    resetPageContentGatesForTest();
    vi.clearAllMocks();
  });

  function setupCommonMocks(agent: Agent) {
    mockCompanyState.selectedCompanyId = COMPANY_ID;
    mockAgentsApi.get.mockResolvedValue(agent);
    mockAgentsApi.list.mockResolvedValue([agent]);
    mockAgentsApi.runtimeState.mockResolvedValue({ sessionId: null });
    mockAgentsApi.activitySummary.mockResolvedValue({ count: 0, capped: false });
    mockAgentsApi.skills.mockResolvedValue({
      adapterType: agent.adapterType,
      supported: true,
      mode: "ephemeral",
      desiredSkills: [],
      entries: [],
      warnings: [],
    });
    mockAdaptersApi.list.mockResolvedValue([]);
    mockHeartbeatsApi.list.mockResolvedValue([]);
    mockIssuesApi.list.mockResolvedValue([]);
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true });
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableBuiltInAgents: false });
    mockBuiltInAgentsApi.list.mockResolvedValue([]);
    mockResourceMembershipsApi.listMine.mockResolvedValue({
      projectMemberships: {},
      agentMemberships: {},
      starredProjectIds: [],
      starredAgentIds: [],
      starredDocumentIds: [],
    });
  }

  function RunPage() {
    const { pathname } = useLocation();
    return (
      <>
        <output>{pathname}</output>
        <AgentDetail />
      </>
    );
  }

  function renderAt(path: string, queryClient: QueryClient) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path=":companyPrefix/agents/:agentId/runs/:runId" element={<RunPage />} />
                <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it.each(["terminated", "idle"] as const)("keeps the %s agent's run reachable across a cold reload", async status => {
    const agent = makeAgent({ status });
    const slugOwner = status === "terminated" ? makeAgent({ id: "00000000-0000-4000-8000-0000000000b2" }) : agent;
    const runId = "00000000-0000-4000-8000-0000000000c3";
    const path = (ref: string) => `/PAP/agents/${ref}/runs/${runId}`;
    setupCommonMocks(agent);
    mockAgentsApi.get.mockImplementation(async (ref: string, companyId: string) => {
      if (companyId === COMPANY_ID && ref === agent.id) return agent;
      if (companyId === COMPANY_ID && ref === slugOwner.urlKey) return slugOwner;
      throw new Error("Unexpected agent lookup");
    });
    mockAgentsApi.list.mockResolvedValue([slugOwner]);
    mockHeartbeatsApi.get.mockResolvedValue({
      id: runId,
      companyId: COMPANY_ID,
      agentId: agent.id,
      status: "succeeded",
      invocationSource: "on_demand",
      createdAt: "2026-01-01T00:00:00Z",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:00:01Z",
    });
    const mount = async (url: string) => {
      const connectivity = createConnectivityStore({ browserOnline: true });
      const client = createAppQueryClient({ connectivity });
      const container = renderAt(url, client);
      try {
        await flushReact();
        return {
          pathname: container.querySelector("output")?.textContent,
          body: container.textContent,
          slugOwner: client.getQueryData<Agent>(agentDetailQueryKey(agent.urlKey, COMPANY_ID))?.id,
        };
      } finally {
        act(() => roots.pop()!.unmount());
        container.remove();
        client.clear();
        connectivity.dispose();
      }
    };
    const first = await mount(path(agent.id));
    expect(first.body).toContain("succeeded");
    const reload = await mount(first.pathname!);
    expect(first.pathname).toBe(path(status === "terminated" ? agent.id : agent.urlKey));
    expect(first.slugOwner).toBe(status === "terminated" ? undefined : agent.id);
    expect(reload.body).toContain("succeeded");
    expect(reload.pathname).toBe(first.pathname);
  });

  it("wires usePageContentReady on Identity without waiting for secondary queries and fires bundle + AGENTS.md in parallel with zero /agents refetch", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);

    let resolveBundle!: (value: AgentInstructionsBundle) => void;
    let resolveFile!: (value: AgentInstructionsFileDetail) => void;
    mockAgentsApi.instructionsBundle.mockImplementation(
      () => new Promise<AgentInstructionsBundle>((resolve) => { resolveBundle = resolve; }),
    );
    mockAgentsApi.instructionsFile.mockImplementation(
      () => new Promise<AgentInstructionsFileDetail>((resolve) => { resolveFile = resolve; }),
    );
    mockAgentsApi.instructionCandidates.mockImplementation(
      () => new Promise(() => {}),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [fry]);

    renderAt("/agents/fry/identity", queryClient);
    await flushReact();

    expect(mockAgentsApi.instructionsBundle).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledWith(
      fry.id,
      "AGENTS.md",
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockAgentsApi.list).toHaveBeenCalledTimes(0);

    const pendingGates = readPageContentGates();
    expect(pendingGates.contentCount).toBeGreaterThanOrEqual(1);
    expect(pendingGates.pendingContentCount).toBeGreaterThanOrEqual(1);

    await act(async () => {
      resolveBundle(makeBundle());
      resolveFile(makeFileDetail("AGENTS.md", "# Fry"));
    });
    await flushReact();
    await flushAnimationFrames();

    const settledGates = readPageContentGates();
    expect(settledGates.contentCount).toBeGreaterThanOrEqual(1);
    expect(settledGates.pendingContentCount).toBe(0);
    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.list).toHaveBeenCalledTimes(0);
  });

  it("falls back to bundle.entryFile when bundle resolves with a different entryFile and resolves page readiness on settled bundle error", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);

    mockAgentsApi.instructionsBundle.mockRejectedValueOnce(new Error("bundle offline"));
    mockAgentsApi.instructionsFile.mockRejectedValueOnce(new Error("file offline"));

    const errorClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/identity", errorClient);
    await flushReact();
    await flushAnimationFrames();

    const errorGates = readPageContentGates();
    expect(errorGates.contentCount).toBeGreaterThanOrEqual(1);
    expect(errorGates.pendingContentCount).toBe(0);

    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    resetPageContentGatesForTest();
    vi.clearAllMocks();
    setupCommonMocks(fry);

    mockAgentsApi.instructionsBundle.mockResolvedValue(
      makeBundle({
        entryFile: "CLAUDE.md",
        files: [
          {
            path: "CLAUDE.md",
            size: 16,
            language: "markdown",
            markdown: true,
            isEntryFile: true,
            editable: true,
            deprecated: false,
            virtual: false,
            contentHash: "hash-claude",
          },
        ],
      }),
    );
    mockAgentsApi.instructionsFile.mockImplementation((_agentId: string, path: string) => {
      if (path === "CLAUDE.md") return Promise.resolve(makeFileDetail("CLAUDE.md", "# Claude entry"));
      return Promise.reject(new Error("not found"));
    });
    mockAgentsApi.instructionCandidates.mockResolvedValue([]);

    const fallbackClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/identity", fallbackClient);
    await flushReact();
    await flushAnimationFrames();

    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledWith(
      fry.id,
      "AGENTS.md",
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledWith(
      fry.id,
      "CLAUDE.md",
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("resolves usePageContentReady when agent query settles in error", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);
    mockAgentsApi.get.mockRejectedValue(new Error("Agent failed to load"));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/overview", queryClient);
    await flushReact();
    await flushAnimationFrames();

    const gates = readPageContentGates();
    expect(gates.contentCount).toBe(1);
    expect(gates.pendingContentCount).toBe(0);
  });

  it("reuses cached company agents when switching from Overview to Identity without duplicate /agents fetches", async () => {
    const fry = makeAgent({ adapterConfig: { instructionsEntryFile: "CUSTOM.md" } });
    setupCommonMocks(fry);
    mockAgentsApi.instructionsBundle.mockResolvedValue(
      makeBundle({
        entryFile: "CUSTOM.md",
        files: [
          {
            path: "CUSTOM.md",
            size: 12,
            language: "markdown",
            markdown: true,
            isEntryFile: true,
            editable: true,
            deprecated: false,
            virtual: false,
            contentHash: "hash-custom",
          },
        ],
      }),
    );
    mockAgentsApi.instructionsFile.mockResolvedValue(makeFileDetail("CUSTOM.md", "# Custom"));
    mockAgentsApi.instructionCandidates.mockResolvedValue([]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    let nav!: ReturnType<typeof useNavigate>;
    function NavCapture() {
      nav = useNavigate();
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/agents/fry/overview"]}>
              <NavCapture />
              <Routes>
                <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(mockAgentsApi.list).toHaveBeenCalledTimes(1);
    expect(mockAccessApi.listUserDirectory).toHaveBeenCalledTimes(0);

    act(() => {
      nav("/agents/fry/identity");
    });
    await flushReact();
    await flushAnimationFrames();

    expect(mockAgentsApi.list).toHaveBeenCalledTimes(1);
    expect(mockAccessApi.listUserDirectory).toHaveBeenCalledTimes(0);
    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledWith(
      fry.id,
      "CUSTOM.md",
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("handles empty bundle files without hanging page readiness", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);
    mockAgentsApi.instructionsBundle.mockResolvedValue(
      makeBundle({
        entryFile: "AGENTS.md",
        files: [],
      }),
    );
    mockAgentsApi.instructionsFile.mockRejectedValue(new Error("missing"));
    mockAgentsApi.instructionCandidates.mockResolvedValue([]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/identity", queryClient);
    await flushReact();
    await flushAnimationFrames();

    const gates = readPageContentGates();
    expect(gates.contentCount).toBeGreaterThanOrEqual(1);
    expect(gates.pendingContentCount).toBe(0);
  });

  it("reconciles optimistic basename guess to nested bundle.entryFile even when root supporting file exists", async () => {
    const fry = makeAgent({
      adapterConfig: { instructionsFilePath: "/managed/fry/sub/CLAUDE.md" },
    });
    setupCommonMocks(fry);
    mockAgentsApi.instructionsBundle.mockResolvedValue(
      makeBundle({
        entryFile: "sub/CLAUDE.md",
        files: [
          {
            path: "CLAUDE.md",
            size: 16,
            language: "markdown",
            markdown: true,
            isEntryFile: false,
            editable: true,
            deprecated: false,
            virtual: false,
            contentHash: "hash-root-claude",
          },
          {
            path: "sub/CLAUDE.md",
            size: 20,
            language: "markdown",
            markdown: true,
            isEntryFile: true,
            editable: true,
            deprecated: false,
            virtual: false,
            contentHash: "hash-nested-claude",
          },
        ],
      }),
    );
    mockAgentsApi.instructionsFile.mockImplementation((_agentId: string, path: string) =>
      Promise.resolve(makeFileDetail(path, `# ${path}`)),
    );
    mockAgentsApi.instructionCandidates.mockResolvedValue([]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/identity", queryClient);
    await flushReact();
    await flushAnimationFrames();

    expect(mockAgentsApi.instructionsFile).toHaveBeenCalledWith(
      fry.id,
      "sub/CLAUDE.md",
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("leaves uncovered AgentDetail tabs on default query-idle readiness instead of marking them ready early", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderAt("/agents/fry/runtime", queryClient);
    await flushReact();
    await flushAnimationFrames();

    expect(readPageContentGates()).toMatchObject({ contentCount: 0, pendingContentCount: 0 });
  });

  it("preserves an in-progress filename rename when bundle.entryFile changes on refresh", async () => {
    const fry = makeAgent();
    setupCommonMocks(fry);
    const initialBundle = makeBundle({
      entryFile: "AGENTS.md",
      files: [
        {
          path: "AGENTS.md",
          size: 18,
          language: "markdown",
          markdown: true,
          isEntryFile: true,
          editable: true,
          deprecated: false,
          virtual: false,
          contentHash: "hash-agents",
        },
        {
          path: "OTHER.md",
          size: 16,
          language: "markdown",
          markdown: true,
          isEntryFile: false,
          editable: true,
          deprecated: false,
          virtual: false,
          contentHash: "hash-other",
        },
      ],
    });
    const refreshedBundle = makeBundle({
      entryFile: "OTHER.md",
      files: [
        {
          path: "AGENTS.md",
          size: 18,
          language: "markdown",
          markdown: true,
          isEntryFile: false,
          editable: true,
          deprecated: false,
          virtual: false,
          contentHash: "hash-agents",
        },
        {
          path: "OTHER.md",
          size: 16,
          language: "markdown",
          markdown: true,
          isEntryFile: true,
          editable: true,
          deprecated: false,
          virtual: false,
          contentHash: "hash-other",
        },
      ],
    });
    mockAgentsApi.instructionsBundle
      .mockResolvedValueOnce(initialBundle)
      .mockResolvedValue(refreshedBundle);
    mockAgentsApi.instructionsFile.mockImplementation((_agentId: string, path: string) =>
      Promise.resolve(makeFileDetail(path, `# ${path}`)),
    );
    mockAgentsApi.instructionCandidates.mockResolvedValue([]);
    mockAgentsApi.renameInstructionsFile.mockResolvedValue(makeFileDetail("RENAMED.md", "# AGENTS.md"));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const container = renderAt("/agents/fry/identity", queryClient);
    await flushReact();

    const renameButton = container.querySelector('button[aria-label="Rename AGENTS.md"]') as HTMLButtonElement | null;
    expect(renameButton).not.toBeNull();
    act(() => {
      renameButton!.click();
    });
    await flushReact();

    const input = container.querySelector('input[aria-label="Markdown file name"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      nativeInputValueSetter?.call(input, "RENAMED");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushReact();

    await act(async () => {
      queryClient.setQueryData(queryKeys.agents.instructionsBundle(fry.id), refreshedBundle);
    });
    await flushReact();

    const saveButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save changes",
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();
    await act(async () => {
      saveButton!.click();
    });
    await flushReact();

    expect(mockAgentsApi.renameInstructionsFile).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.renameInstructionsFile).toHaveBeenCalledWith(
      fry.id,
      expect.objectContaining({ path: "AGENTS.md", renameTo: "RENAMED.md" }),
      COMPANY_ID,
    );
  });

  it("shows Loading in AgentHistoryDialog while user directory and agents queries are pending instead of Former member", async () => {
    const fry = makeAgent();
    const bender = makeAgent({ id: "00000000-0000-4000-8000-0000000000a2", name: "Bender", urlKey: "bender" });
    setupCommonMocks(fry);

    let resolveAgents!: (value: Agent[]) => void;
    let resolveDirectory!: (value: { users: Array<{ principalId: string; user: { name: string; email: string } }> }) => void;
    mockAgentsApi.list.mockImplementation(
      () => new Promise<Agent[]>((resolve) => { resolveAgents = resolve; }),
    );
    mockAccessApi.listUserDirectory.mockImplementation(
      () => new Promise((resolve) => { resolveDirectory = resolve; }),
    );
    mockAgentsApi.listConfigRevisions.mockResolvedValue([
      {
        id: "rev-1",
        companyId: COMPANY_ID,
        agentId: fry.id,
        createdByUserId: "user-alice",
        createdByAgentId: null,
        source: "ui",
        rolledBackFromRevisionId: null,
        changedKeys: ["title"],
        createdAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "rev-2",
        companyId: COMPANY_ID,
        agentId: fry.id,
        createdByUserId: null,
        createdByAgentId: bender.id,
        source: "api",
        rolledBackFromRevisionId: null,
        changedKeys: ["name"],
        createdAt: "2026-01-03T00:00:00.000Z",
      },
    ]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <AgentHistoryDialog agent={fry as never} companyId={COMPANY_ID} open onOpenChange={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(document.body.textContent).toContain("Loading…");
    expect(document.body.textContent).not.toContain("Former member");
    expect(document.body.textContent).not.toContain("An agent");

    await act(async () => {
      resolveDirectory({
        users: [{ principalId: "user-alice", user: { name: "Alice", email: "alice@example.com" } }],
      });
      resolveAgents([fry, bender]);
    });
    await flushReact();

    expect(document.body.textContent).toContain("Alice");
    expect(document.body.textContent).toContain("Bender");
    expect(document.body.textContent).not.toContain("Loading…");
  });
});
