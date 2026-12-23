// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySecret, EnvBinding, RoutineDetail as RoutineDetailType } from "@paperclipai/shared";
import { EnvironmentVariablesEditor } from "@/components/environment-variables-editor";
import { RoutineDetail } from "./RoutineDetail";
import { Routines } from "./Routines";
import { AgentCommentary } from "./audit/AgentCommentary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ROUTINE_ID = "routine-1";

const mocks = vi.hoisted(() => ({
  getRoutine: vi.fn(),
  listRoutines: vi.fn(),
  listRuns: vi.fn(),
  activity: vi.fn(),
  listFolders: vi.fn(),
  listIssues: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  listUserDirectory: vi.fn(),
  listSecrets: vi.fn(),
  listCommentary: vi.fn(),
  getCommentary: vi.fn(),
  pageContentReadyCalls: [] as Array<{ ready: boolean; enabled: boolean | undefined }>,
}));

vi.mock("@/api/routines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/routines")>();
  return {
    ...actual,
    routinesApi: {
      ...actual.routinesApi,
      get: mocks.getRoutine,
      list: mocks.listRoutines,
      listRuns: mocks.listRuns,
      activity: mocks.activity,
    },
  };
});

vi.mock("@/api/folders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/folders")>();
  return {
    ...actual,
    foldersApi: {
      ...actual.foldersApi,
      list: mocks.listFolders,
    },
  };
});

vi.mock("@/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/issues")>();
  return {
    ...actual,
    issuesApi: {
      ...actual.issuesApi,
      list: mocks.listIssues,
    },
  };
});

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, _paintedAt?: number | null, options?: { enabled?: boolean }) => {
    mocks.pageContentReadyCalls.push({ ready, enabled: options?.enabled });
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: mocks.listAgents,
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: mocks.listProjects,
  },
}));

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      ...actual.accessApi,
      listUserDirectory: mocks.listUserDirectory,
    },
  };
});

vi.mock("@/api/secrets", () => ({
  secretsApi: {
    list: mocks.listSecrets,
    create: vi.fn(),
  },
}));

vi.mock("@/api/agentCommentary", () => ({
  agentCommentaryApi: {
    list: mocks.listCommentary,
    get: mocks.getCommentary,
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: vi.fn(),
    setBreadcrumbToolbar: vi.fn(),
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false, loaded: true, error: null, retry: vi.fn() }),
}));

vi.mock("@/hooks/useResolvedViewerId", () => ({
  useResolvedViewerId: () => ({ userId: "user-1" }),
}));

vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({
  useRecordRoutineRunInRecents: () => vi.fn(),
}));

vi.mock("@/components/RoutineHistoryTab", () => ({
  RoutineHistoryTab: () => <div data-testid="routine-history-tab" />,
}));

vi.mock("@/pages/audit/RoutineAuditActivity", () => ({
  RoutineAuditActivity: () => <div data-testid="routine-audit-activity" />,
}));

vi.mock("@/components/RoutineRunVariablesDialog", () => ({
  RoutineRunVariablesDialog: () => null,
}));

vi.mock("@/components/routine-page/RoutineEditDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/routine-page/RoutineEditDialog")>();
  return {
    ...actual,
    RoutineEditDialog: ({
      open,
      initial,
      secrets,
      secretsLoading,
    }: {
      open: boolean;
      initial: { env?: Record<string, unknown> | null };
      secrets: readonly CompanySecret[];
      secretsLoading?: boolean;
    }) =>
      open ? (
        <div data-testid="routine-edit-dialog">
          {initial.env && Object.keys(initial.env).length > 0 ? (
            <EnvironmentVariablesEditor
              value={initial.env as Record<string, EnvBinding>}
              secrets={secrets}
              secretsLoading={secretsLoading}
              onChange={() => {}}
              onCreateSecret={vi.fn()}
            />
          ) : null}
        </div>
      ) : null,
  };
});

vi.mock("@/components/routine-page/RoutineWebhookDialog", () => ({
  RoutineWebhookDialog: () => null,
}));

vi.mock("@/components/routine-page/RoutinePage", () => ({
  RoutinePage: ({ onEdit }: { onEdit: () => void }) => (
    <div data-testid="routine-page">
      <button type="button" onClick={onEdit}>
        Edit routine
      </button>
    </div>
  ),
  RoutinePageActions: () => null,
  RoutineSubpage: ({ children }: { children: ReactNode }) => <div data-testid="routine-subpage">{children}</div>,
}));

const sampleRoutine: RoutineDetailType = {
  id: ROUTINE_ID,
  companyId: COMPANY_ID,
  projectId: null,
  goalId: null,
  parentIssueId: null,
  title: "Daily digest",
  description: "Summarize updates",
  assigneeAgentId: "agent-1",
  responsibleUserId: null,
  priority: "medium",
  status: "active",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  activityGatePolicy: "always",
  activityGateScope: "company",
  variables: [],
  createdByAgentId: null,
  createdByUserId: "user-1",
  updatedByAgentId: null,
  updatedByUserId: "user-1",
  lastTriggeredAt: null,
  lastEnqueuedAt: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  triggers: [],
  recentRuns: [],
  activeIssue: null,
  parentIssue: null,
  latestRevisionId: "rev-1",
  latestRevisionNumber: 1,
  assignee: { id: "agent-1", name: "Writer", urlKey: "writer", role: "engineer", title: null },
  project: null,
  descriptionDocument: null,
};

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("RoutineDetail and AgentCommentary performance", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.getRoutine.mockResolvedValue(sampleRoutine);
    mocks.listRoutines.mockResolvedValue([]);
    mocks.listRuns.mockResolvedValue([]);
    mocks.activity.mockResolvedValue([]);
    mocks.listFolders.mockResolvedValue({ folders: [], unfiledCount: 0, totalCount: 0 });
    mocks.listIssues.mockResolvedValue([]);
    mocks.pageContentReadyCalls.length = 0;
    mocks.listAgents.mockResolvedValue([]);
    mocks.listProjects.mockResolvedValue([]);
    mocks.listUserDirectory.mockResolvedValue({ users: [] });
    mocks.listSecrets.mockResolvedValue([]);
    mocks.listCommentary.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 });
    mocks.getCommentary.mockResolvedValue(null);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderRoutineAt(initialEntry: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/routines/:routineId/:section?" element={<RoutineDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return queryClient;
  }

  it("defers secrets fetch on read-only RoutineDetail and forwards AbortSignal on read queries", async () => {
    renderRoutineAt(`/routines/${ROUTINE_ID}`);
    await flushMicrotasks();

    // Read-only view must NOT fetch secrets
    expect(mocks.listSecrets).not.toHaveBeenCalled();

    // Read queries must forward AbortSignal
    expect(mocks.getRoutine).toHaveBeenCalledWith(
      ROUTINE_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.listIssues).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ originKind: "routine_execution", originId: ROUTINE_ID }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.listAgents).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.listUserDirectory).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Opening the edit dialog enables secrets fetch with AbortSignal
    const editButton = container.querySelector("button");
    expect(editButton).not.toBeNull();
    await act(async () => {
      editButton!.click();
    });
    await flushMicrotasks();

    expect(mocks.listSecrets).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("fetches secrets on the routine version history view", async () => {
    renderRoutineAt(`/routines/${ROUTINE_ID}/history`);
    await flushMicrotasks();

    expect(mocks.listSecrets).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("does not abort or duplicate routine detail and history under StrictMode, caches routine detail, and reports page readiness", async () => {
    const routineSignals: AbortSignal[] = [];
    const historySignals: AbortSignal[] = [];
    let resolveRoutine!: (value: RoutineDetailType) => void;
    const routinePromise = new Promise<RoutineDetailType>((resolve) => {
      resolveRoutine = resolve;
    });
    const historyPromise = new Promise<unknown[]>(() => {});

    mocks.getRoutine.mockImplementation((_id: string, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) routineSignals.push(opts.signal);
      return routinePromise;
    });
    mocks.listIssues.mockImplementation((_companyId: string, _filters: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) historySignals.push(opts.signal);
      return historyPromise;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[`/routines/${ROUTINE_ID}`]}>
              <Routes>
                <Route path="/routines/:routineId/:section?" element={<RoutineDetail />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );
    });
    await flushMicrotasks();

    expect(mocks.getRoutine).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(routineSignals[0]?.aborted).toBe(false);
    expect(historySignals[0]?.aborted).toBe(false);
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveRoutine(sampleRoutine);
    });
    await flushMicrotasks();

    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
    expect(mocks.getRoutine).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    await flushMicrotasks();
    expect(routineSignals[0]?.aborted).toBe(true);
    expect(historySignals[0]?.aborted).toBe(true);

    root = createRoot(container);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/routines/${ROUTINE_ID}`]}>
            <Routes>
              <Route path="/routines/:routineId/:section?" element={<RoutineDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(mocks.getRoutine).toHaveBeenCalledTimes(1);
  });

  it("defers page readiness to subpage tabs once routine loads on /history and /activity", async () => {
    let resolveRoutine!: (value: RoutineDetailType) => void;
    mocks.getRoutine.mockReturnValueOnce(
      new Promise<RoutineDetailType>((resolve) => {
        resolveRoutine = resolve;
      }),
    );

    renderRoutineAt(`/routines/${ROUTINE_ID}/history`);
    await flushMicrotasks();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveRoutine(sampleRoutine);
    });
    await flushMicrotasks();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: false });

    mocks.pageContentReadyCalls.length = 0;
    renderRoutineAt(`/routines/${ROUTINE_ID}/activity`);
    await flushMicrotasks();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: false });

    const { RoutineAuditActivity: RealRoutineAuditActivity } = await vi.importActual<typeof import("@/pages/audit/RoutineAuditActivity")>(
      "@/pages/audit/RoutineAuditActivity",
    );
    let resolveActivity!: (value: unknown[]) => void;
    mocks.activity.mockReturnValueOnce(
      new Promise<unknown[]>((resolve) => {
        resolveActivity = resolve;
      }),
    );
    mocks.pageContentReadyCalls.length = 0;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RealRoutineAuditActivity companyId={COMPANY_ID} routineId={ROUTINE_ID} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: false, enabled: true });

    await act(async () => {
      resolveActivity([]);
    });
    await flushMicrotasks();
    expect(mocks.pageContentReadyCalls.at(-1)).toEqual({ ready: true, enabled: true });
  });

  it("does not fetch secrets on the routine audit activity view", async () => {
    renderRoutineAt(`/routines/${ROUTINE_ID}/activity`);
    await flushMicrotasks();

    expect(mocks.listSecrets).not.toHaveBeenCalled();
  });

  it("forwards AbortSignal and caches AgentCommentary queries with staleTime", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const mount = () =>
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={["/activity/commentary"]}>
              <AgentCommentary companyId={COMPANY_ID} />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

    mount();
    await flushMicrotasks();

    expect(mocks.listCommentary).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ limit: 50, offset: 0 }),
      expect.any(AbortSignal),
    );
    expect(mocks.listAgents).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Remounting with the same QueryClient within staleTime should not refetch
    act(() => {
      root.render(null);
    });
    mount();
    await flushMicrotasks();

    expect(mocks.listCommentary).toHaveBeenCalledTimes(1);
    expect(mocks.listAgents).toHaveBeenCalledTimes(1);
  });

  it("does not report saved secret bindings as missing while lazy secrets are loading", async () => {
    let resolveSecrets!: (secrets: CompanySecret[]) => void;
    mocks.listSecrets.mockImplementation(
      () => new Promise<CompanySecret[]>((resolve) => { resolveSecrets = resolve; }),
    );
    mocks.getRoutine.mockResolvedValue({
      ...sampleRoutine,
      env: {
        API_KEY: { type: "secret_ref", secretId: "sec-1", version: "latest" },
      },
    });

    renderRoutineAt(`/routines/${ROUTINE_ID}`);
    await flushMicrotasks();

    // Still lazy on read-only view
    expect(mocks.listSecrets).not.toHaveBeenCalled();

    // Open Edit while secrets response is delayed
    const editButton = container.querySelector("button");
    expect(editButton).not.toBeNull();
    await act(async () => {
      editButton!.click();
    });
    await flushMicrotasks();

    expect(mocks.listSecrets).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="routine-edit-dialog"]')).not.toBeNull();
    expect(container.textContent).not.toContain("This secret no longer exists");

    // Resolve with the bound secret present -> still healthy
    await act(async () => {
      resolveSecrets([
        {
          id: "sec-1",
          companyId: COMPANY_ID,
          name: "API_KEY",
          key: "API_KEY",
          provider: "local_encrypted",
          externalRef: null,
          latestVersion: 1,
          description: null,
          status: "active",
          managedMode: "managed",
          providerConfigId: null,
          providerMetadata: null,
          createdByAgentId: null,
          createdByUserId: "user-1",
          createdAt: new Date("2026-01-01T00:00:00Z"),
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        } as unknown as CompanySecret,
      ]);
    });
    await flushMicrotasks();

    expect(container.textContent).not.toContain("This secret no longer exists");
  });

  it("reports a saved secret binding as missing once secrets finish loading without it", async () => {
    mocks.listSecrets.mockResolvedValue([]);
    mocks.getRoutine.mockResolvedValue({
      ...sampleRoutine,
      env: {
        API_KEY: { type: "secret_ref", secretId: "sec-deleted", version: "latest" },
      },
    });

    renderRoutineAt(`/routines/${ROUTINE_ID}`);
    await flushMicrotasks();

    const editButton = container.querySelector("button");
    await act(async () => {
      editButton!.click();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain("This secret no longer exists");
  });

  it("reuses cached routine folders, agents, and user directory across Routines remounts", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const mountRoutines = () =>
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={["/routines"]}>
              <Routines />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

    mountRoutines();
    await flushMicrotasks();

    expect(mocks.listFolders).toHaveBeenCalledTimes(1);
    expect(mocks.listFolders).toHaveBeenCalledWith(
      COMPANY_ID,
      "routine",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.listAgents).toHaveBeenCalledTimes(1);
    expect(mocks.listUserDirectory).toHaveBeenCalledTimes(1);

    // Remounting Routines within staleTime should reuse cached folders, agents, and user directory
    act(() => {
      root.render(null);
    });
    mountRoutines();
    await flushMicrotasks();

    expect(mocks.listFolders).toHaveBeenCalledTimes(1);
    expect(mocks.listAgents).toHaveBeenCalledTimes(1);
    expect(mocks.listUserDirectory).toHaveBeenCalledTimes(1);
  });
});
