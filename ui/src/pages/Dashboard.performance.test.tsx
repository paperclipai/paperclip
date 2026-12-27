// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompactIssue, IssueSummary } from "@paperclipai/shared";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { queryKeys } from "@/lib/queryKeys";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { ActiveAgentsPanel } from "@/components/ActiveAgentsPanel";
import { Dashboard } from "./Dashboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ISSUE_1 = "11111111-1111-4111-8111-111111111111";
const ISSUE_2 = "22222222-2222-4222-8222-222222222222";
const ISSUE_3 = "33333333-3333-4333-8333-333333333333";
const ISSUE_4 = "44444444-4444-4444-8444-444444444444";

const api = vi.hoisted(() => ({
  dashboardSummary: vi.fn(),
  liveRuns: vi.fn(),
  getIssue: vi.fn(),
  issueSummaries: vi.fn(),
  listCompactIssues: vi.fn(),
  listAgents: vi.fn(),
  listActivity: vi.fn(),
  listProjects: vi.fn(),
  listUserDirectory: vi.fn(),
  attentionSummary: vi.fn(),
}));

vi.mock("@/api/dashboard", () => ({ dashboardApi: { summary: api.dashboardSummary } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: api.liveRuns } }));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    get: api.getIssue,
    summaries: api.issueSummaries,
    listCompact: api.listCompactIssues,
  },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.listAgents, resume: vi.fn() } }));
vi.mock("@/api/activity", () => ({ activityApi: { list: api.listActivity } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: api.listProjects } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.listUserDirectory } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: vi.fn(async () => ({ user: { id: "user-1" } })) } }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    companies: [{ id: COMPANY_ID, name: "Acme", issuePrefix: "ACME" }],
  }),
}));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openOnboarding: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/DesignSandboxContext", () => ({ useDesignSandbox: () => false }));
vi.mock("@/hooks/useAgentlessOnboardingAutoOpen", () => ({ useAgentlessOnboardingAutoOpen: () => {} }));
vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: ({ enabled = true }: { enabled?: boolean }) => ({
    isLeader: true,
    enabled,
    refetchInterval: false,
    publish: () => {},
  }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("@/plugins/slots", () => ({ PluginSlotOutlet: () => null }));
vi.mock("@/components/ActivityCharts", () => ({
  ChartCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  RunActivityChart: () => null,
  PriorityChart: () => null,
  IssueStatusChart: () => null,
  SuccessRateChart: () => null,
}));
vi.mock("@/components/PageSkeleton", () => ({
  PageSkeleton: ({ variant }: { variant?: string }) => <div data-page-skeleton={variant ?? "default"} />,
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

function makeRun(id: string, issueId: string, index: number): LiveRunForIssue {
  return {
    id,
    status: index === 0 ? "running" : "succeeded",
    invocationSource: "assignment",
    triggerDetail: null,
    startedAt: "2026-04-02T10:00:00.000Z",
    finishedAt: index === 0 ? null : "2026-04-02T10:05:00.000Z",
    createdAt: "2026-04-02T09:59:00.000Z",
    agentId: `agent-${index}`,
    agentName: `Agent ${index}`,
    adapterType: "codex_local",
    issueId,
  };
}

function makeDashboardSummary() {
  return {
    companyId: COMPANY_ID,
    agents: { active: 2, running: 1, paused: 0, error: 0 },
    tasks: { open: 5, inProgress: 2, blocked: 0, done: 10 },
    costs: {
      monthSpendCents: 1200,
      monthBudgetCents: 10000,
      monthUtilizationPercent: 12,
    },
    pendingApprovals: 0,
    budgets: {
      activeIncidents: 0,
      pausedAgents: 0,
      pausedProjects: 0,
      pendingApprovals: 0,
    },
    runActivity: [],
    priorityBreakdown: [],
    issueStatusBreakdown: [],
    agentSuccessRates: [],
  };
}

function PendingAttentionQuery() {
  useQuery({
    queryKey: [...queryKeys.attention(COMPANY_ID), "user-1", "summary"],
    queryFn: api.attentionSummary,
  });
  return null;
}

describe("Dashboard and ActiveAgentsPanel waterfall elimination", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetPageContentGatesForTest();
    const never = () => new Promise<never>(() => {});
    api.getIssue.mockRejectedValue(new Error("issuesApi.get N+1 must not be called"));
    api.dashboardSummary.mockImplementation(never);
    api.liveRuns.mockImplementation(never);
    api.issueSummaries.mockImplementation(never);
    api.listCompactIssues.mockImplementation(never);
    api.listAgents.mockImplementation(never);
    api.listActivity.mockImplementation(never);
    api.listProjects.mockImplementation(never);
    api.listUserDirectory.mockImplementation(never);
    api.attentionSummary.mockImplementation(never);

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    resetPageContentGatesForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("batches ActiveAgentsPanel task reads into one issuesApi.summaries call (zero issuesApi.get calls) and uses cached list rows without 'Loading task…' flash", async () => {
    const runs = [
      makeRun("run-1", ISSUE_1, 0),
      makeRun("run-2", ISSUE_2, 1),
      makeRun("run-3", ISSUE_3, 2),
      makeRun("run-4", ISSUE_4, 3),
    ];
    api.liveRuns.mockResolvedValue(runs);

    // Seed compact listIndex cache so titles/identifiers are already known before summaries resolve.
    client.setQueryData(queryKeys.issues.listIndex(COMPANY_ID), [
      { id: ISSUE_1, identifier: "ACME-101", title: "Cached first task", status: "in_progress", updatedAt: "2026-04-02T10:00:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Cached second task", status: "done", updatedAt: "2026-04-02T10:00:00.000Z" },
      { id: ISSUE_3, identifier: "ACME-103", title: "Cached third task", status: "in_review", updatedAt: "2026-04-02T10:00:00.000Z" },
      { id: ISSUE_4, identifier: "ACME-104", title: "Cached fourth task", status: "todo", updatedAt: "2026-04-02T10:00:00.000Z" },
    ] as unknown as CompactIssue[]);

    let resolveSummaries!: (rows: IssueSummary[]) => void;
    api.issueSummaries.mockImplementation(
      () =>
        new Promise<IssueSummary[]>((resolve) => {
          resolveSummaries = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActiveAgentsPanel companyId={COMPANY_ID} dedupeLinkedTasks />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    });

    // Zero N+1 issuesApi.get calls!
    expect(api.getIssue).not.toHaveBeenCalled();
    expect(api.issueSummaries).toHaveBeenCalledWith(
      COMPANY_ID,
      [ISSUE_1, ISSUE_2, ISSUE_3, ISSUE_4],
      expect.anything(),
    );

    // Titles & identifiers render immediately from cache even while summaries request is pending!
    expect(container.textContent).not.toContain("Loading task…");
    expect(container.textContent).toContain("Cached first task");
    expect(container.textContent).toContain("ACME-101");
    expect(container.textContent).toContain("Cached fourth task");

    await act(async () => {
      resolveSummaries([
        { id: ISSUE_1, companyId: COMPANY_ID, identifier: "ACME-101", title: "Fresh first task", status: "in_progress", updatedAt: new Date(), externalConversationState: null },
        { id: ISSUE_2, companyId: COMPANY_ID, identifier: "ACME-102", title: "Cached second task", status: "done", updatedAt: new Date(), externalConversationState: null },
        { id: ISSUE_3, companyId: COMPANY_ID, identifier: "ACME-103", title: "Cached third task", status: "in_review", updatedAt: new Date(), externalConversationState: "waiting" },
        { id: ISSUE_4, companyId: COMPANY_ID, identifier: "ACME-104", title: "Cached fourth task", status: "todo", updatedAt: new Date(), externalConversationState: null },
      ]);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Fresh first task");
    });
  });

  it("starts live-runs in Wave 1 alongside dashboardApi.summary and marks content gates ready", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let resolveDashboard!: (summary: ReturnType<typeof makeDashboardSummary>) => void;
    api.dashboardSummary.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDashboard = resolve;
        }),
    );
    api.liveRuns.mockResolvedValue([makeRun("run-1", ISSUE_1, 0)]);
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Parallel warmed task",
        status: "in_progress",
        updatedAt: new Date(),
        externalConversationState: null,
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PendingAttentionQuery />
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector("[data-page-skeleton='dashboard']")).not.toBeNull();
    expect(api.dashboardSummary).toHaveBeenCalledTimes(1);
    expect(api.liveRuns).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDashboard(makeDashboardSummary());
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-page-skeleton='dashboard']")).toBeNull();
      expect(container.textContent).toContain("Parallel warmed task");
    });

    expect(api.liveRuns).toHaveBeenCalledTimes(1);
    expect(api.getIssue).not.toHaveBeenCalled();

    now = 360;
    while (rafQueue.length > 0) {
      const due = rafQueue.splice(0);
      for (const cb of due) cb(now);
    }

    const gates = readPageContentGates();
    expect(gates.blockingCount).toBe(0);
    expect(gates.contentCount).toBeGreaterThan(0);
    expect(gates.pendingContentCount).toBe(0);
    expect(gates.lastContentReadyAt).not.toBeNull();
  });

  it("holds content readiness until live-runs and visible agent task summaries settle while leaving background queries out", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const flushPaintFrames = () => {
      while (rafQueue.length > 0) {
        const due = rafQueue.splice(0);
        for (const cb of due) cb(now);
      }
    };

    let resolveDashboard!: (summary: ReturnType<typeof makeDashboardSummary>) => void;
    let resolveLiveRuns!: (runs: LiveRunForIssue[]) => void;
    let resolveSummaries!: (rows: IssueSummary[]) => void;
    api.dashboardSummary.mockImplementation(() => new Promise((resolve) => { resolveDashboard = resolve; }));
    api.liveRuns.mockImplementation(() => new Promise((resolve) => { resolveLiveRuns = resolve; }));
    api.issueSummaries.mockImplementation(() => new Promise((resolve) => { resolveSummaries = resolve; }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PendingAttentionQuery />
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      resolveDashboard(makeDashboardSummary());
    });
    now = 220;
    flushPaintFrames();
    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);

    await act(async () => {
      resolveLiveRuns([makeRun("run-1", ISSUE_1, 0)]);
    });
    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    });
    now = 310;
    flushPaintFrames();
    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);

    await act(async () => {
      resolveSummaries([
        {
          id: ISSUE_1,
          companyId: COMPANY_ID,
          identifier: "ACME-101",
          title: "Settled agent task",
          status: "in_progress",
          updatedAt: new Date(),
          externalConversationState: null,
        },
      ]);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Settled agent task");
    });
    now = 420;
    flushPaintFrames();

    const gates = readPageContentGates();
    expect(gates.blockingCount).toBe(0);
    expect(gates.contentCount).toBeGreaterThan(0);
    expect(gates.pendingContentCount).toBe(0);
    expect(gates.lastContentReadyAt).not.toBeNull();
  });

  it("renders 'Task unavailable' and drops stale cached rows when a completed summaries response omits a revoked or hidden task", async () => {
    api.liveRuns.mockResolvedValue([
      makeRun("run-visible", ISSUE_1, 0),
      makeRun("run-revoked", ISSUE_2, 1),
    ]);
    // Seed stale cached rows in both detail and listIndex caches for ISSUE_2 before summaries resolve.
    client.setQueryData(queryKeys.issues.detail(ISSUE_2), {
      id: ISSUE_2,
      companyId: COMPANY_ID,
      identifier: "ACME-SECRET",
      title: "Revoked secret task",
      status: "in_progress",
      externalConversationState: null,
    });
    client.setQueryData(queryKeys.issues.listIndex(COMPANY_ID), [
      { id: ISSUE_1, identifier: "ACME-101", title: "Visible task", status: "in_progress", updatedAt: "2026-04-02T10:00:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-SECRET", title: "Revoked secret task", status: "in_progress", updatedAt: "2026-04-02T10:00:00.000Z" },
    ] as unknown as CompactIssue[]);

    // Authoritative server summaries response omits ISSUE_2 because viewer lost read permission.
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Visible task",
        status: "in_progress",
        updatedAt: new Date(),
        externalConversationState: null,
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActiveAgentsPanel companyId={COMPANY_ID} dedupeLinkedTasks />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Visible task");
      expect(container.textContent).toContain("Task unavailable");
    });
    expect(container.textContent).not.toContain("Revoked secret task");
    expect(container.textContent).not.toContain("ACME-SECRET");
    expect(container.textContent).not.toContain("Loading task…");
  });

  it("bounds cache scans across hundreds of tasks in multiple cached lists and summary batches and performs zero extra scans on unchanged rerenders", async () => {
    const { createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    );

    const TOTAL_CACHED_ROWS = 600;
    const MAX_ID_READ_BUDGET = TOTAL_CACHED_ROWS + 20;
    let idReads = 0;

    function countedRow<T extends { id: string }>(entry: T): T {
      return new Proxy(entry, {
        get(target, prop, receiver) {
          if (prop === "id") {
            idReads += 1;
            if (idReads > MAX_ID_READ_BUDGET) {
              throw new Error(`ActiveAgentsPanel cache scan exceeded id read budget (${idReads} > ${MAX_ID_READ_BUDGET})`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    // Seed two summary batches (60 rows total) covering ISSUE_1 and ISSUE_2.
    const summaryBatchA: IssueSummary[] = Array.from({ length: 30 }, (_, i) =>
      countedRow({
        id: i === 29 ? ISSUE_1 : `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
        companyId: COMPANY_ID,
        identifier: `ACME-S${i}`,
        title: i === 29 ? "Batch A target task" : `Summary A ${i}`,
        status: "in_progress",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: null,
      }),
    );
    const summaryBatchB: IssueSummary[] = Array.from({ length: 30 }, (_, i) =>
      countedRow({
        id: i === 29 ? ISSUE_2 : `00000000-0000-4000-8001-0000000000${String(i).padStart(2, "0")}`,
        companyId: COMPANY_ID,
        identifier: `ACME-SB${i}`,
        title: i === 29 ? "Batch B target task" : `Summary B ${i}`,
        status: "in_review",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: "waiting",
      }),
    );
    client.setQueryData(
      queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", ["batch-a"]),
      summaryBatchA,
    );
    client.setQueryData(
      queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", ["batch-b"]),
      summaryBatchB,
    );

    // Seed three task collection caches (540 rows total) covering ISSUE_3 and ISSUE_4 across list shapes.
    const indexList = Array.from({ length: 220 }, (_, i) =>
      countedRow(
        createIssue({
          id: i === 219 ? ISSUE_3 : `55555555-5555-4555-8555-${String(i).padStart(12, "0")}`,
          companyId: COMPANY_ID,
          identifier: `ACME-I${i}`,
          title: i === 219 ? "Index list target task" : `Index task ${i}`,
        }),
      ),
    );
    const projectList = Array.from({ length: 180 }, (_, i) =>
      countedRow(
        createIssue({
          id: `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`,
          companyId: COMPANY_ID,
          identifier: `ACME-P${i}`,
          title: `Project task ${i}`,
        }),
      ),
    );
    const inboxMineSnapshot = {
      issues: Array.from({ length: 140 }, (_, i) =>
        countedRow(
          createIssue({
            id: i === 10 ? ISSUE_4 : `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`,
            companyId: COMPANY_ID,
            identifier: `ACME-M${i}`,
            title: i === 10 ? "Mine snapshot target task" : `Mine task ${i}`,
          }),
        ),
      ),
    };
    client.setQueryData(queryKeys.issues.listIndex(COMPANY_ID), indexList);
    client.setQueryData(queryKeys.issues.listByProject(COMPANY_ID, "project-1"), projectList);
    client.setQueryData([...queryKeys.issues.list(COMPANY_ID), "inbox-mine"], inboxMineSnapshot);

    const initialRuns = [
      makeRun("run-1", ISSUE_1, 0),
      makeRun("run-2", ISSUE_2, 1),
      makeRun("run-3", ISSUE_3, 2),
      makeRun("run-4", ISSUE_4, 3),
    ];
    api.liveRuns.mockResolvedValue(initialRuns);
    // Keep batched summaries in flight so cards render from the multi-cache fallback scan.
    api.issueSummaries.mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActiveAgentsPanel companyId={COMPANY_ID} dedupeLinkedTasks title="Agents" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Batch A target task");
      expect(container.textContent).toContain("Batch B target task");
      expect(container.textContent).toContain("Index list target task");
      expect(container.textContent).toContain("Mine snapshot target task");
    });

    expect(idReads).toBeGreaterThan(0);
    expect(idReads).toBeLessThanOrEqual(MAX_ID_READ_BUDGET);
    // Early exit stopped once ISSUE_4 was found inside inboxMineSnapshot (saving the remaining ~129 rows).
    expect(idReads).toBeLessThan(TOTAL_CACHED_ROWS);

    const readsAfterInitialRender = idReads;

    // Rerender with unchanged task IDs (including new parent props and refreshed run timestamps on the same tasks).
    client.setQueryData(
      [...queryKeys.liveRuns(COMPANY_ID), "dashboard", { minRunCount: 4, fetchLimit: undefined, dedupeLinkedTasks: true }],
      initialRuns.map((run) => ({ ...run, startedAt: "2026-04-02T10:02:00.000Z" })),
    );
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActiveAgentsPanel companyId={COMPANY_ID} dedupeLinkedTasks title="Agents (rerendered)" />
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("Agents (rerendered)");
    expect(idReads).toBe(readsAfterInitialRender);
  });

  it("does not duplicate dashboard summary or activity fetches across remount while fresh or window focus once stale", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const controlFetch = vi.fn().mockResolvedValue("ok");
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.listActivity.mockResolvedValue([]);
    api.liveRuns.mockResolvedValue([]);

    function FocusControlQuery() {
      useQuery({
        queryKey: ["dashboard-focus-control"],
        queryFn: controlFetch,
        staleTime: 30_000,
      });
      return null;
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <Dashboard />
            <FocusControlQuery />
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => {
        expect(client.getQueryData(queryKeys.dashboard(COMPANY_ID))).toBeDefined();
        expect(client.getQueryData([...queryKeys.activity(COMPANY_ID), { limit: 10 }])).toBeDefined();
        expect(client.getQueryData(["dashboard-focus-control"])).toBe("ok");
      });
      expect(api.dashboardSummary).toHaveBeenCalledTimes(1);
      expect(api.listActivity).toHaveBeenCalledTimes(1);
      expect(controlFetch).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>);
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <Dashboard />
            <FocusControlQuery />
          </QueryClientProvider>,
        );
      });
      expect(api.dashboardSummary).toHaveBeenCalledTimes(1);
      expect(api.listActivity).toHaveBeenCalledTimes(1);

      now += 31_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });

      await vi.waitFor(() => {
        expect(controlFetch).toHaveBeenCalledTimes(2);
      });
      expect(api.dashboardSummary).toHaveBeenCalledTimes(1);
      expect(api.listActivity).toHaveBeenCalledTimes(1);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("reserves the Recent Activity column while activity is loading so Recent Tasks does not shift horizontally", async () => {
    let resolveActivity!: (value: unknown[]) => void;
    api.dashboardSummary.mockResolvedValue({
      agents: { active: 1, running: 0, paused: 0, error: 0 },
      tasks: { open: 1, inProgress: 0, blocked: 0, done: 0 },
      costs: { monthSpendCents: 0, monthBudgetCents: 0, monthUtilizationPercent: 0 },
      pendingApprovals: 0,
      budgets: { activeIncidents: 0, pausedAgents: 0, pausedProjects: 0, pendingApprovals: 0 },
      runActivity: [],
    });
    api.liveRuns.mockResolvedValue([]);
    api.listAgents.mockResolvedValue([{ id: "agent-1", name: "Alpha", status: "idle", pauseReason: null }]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-1", title: "First task", status: "todo", updatedAt: "2026-11-01T00:00:00.000Z" },
    ]);
    api.issueSummaries.mockResolvedValue([]);
    api.listProjects.mockResolvedValue([]);
    api.listUserDirectory.mockResolvedValue([]);
    api.listActivity.mockReturnValue(new Promise((resolve) => { resolveActivity = resolve; }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Recent Tasks");
    });
    // While activity is still pending, Recent Activity column must reserve column 1 with a skeleton.
    expect(container.querySelector('[data-testid="dashboard-recent-activity-skeleton"]')).not.toBeNull();
    expect(container.textContent).toContain("Recent Activity");

    // Once activity resolves empty, the reserved column settles to an empty state instead of disappearing.
    await act(async () => {
      resolveActivity([]);
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="dashboard-recent-activity-skeleton"]')).toBeNull();
      expect(container.textContent).toContain("No recent activity yet.");
    });
  });

  it("replaces the Recent Activity skeleton with a retryable error state when activity fails to load", async () => {
    api.dashboardSummary.mockResolvedValue({
      agents: { active: 1, running: 0, paused: 0, error: 0, setupPaused: 0 },
      tasks: { open: 1, inProgress: 0, blocked: 0, done: 0 },
      costs: { monthSpendCents: 0, monthBudgetCents: 0, monthUtilizationPercent: 0 },
      pendingApprovals: 0,
      budgets: { activeIncidents: 0, pausedAgents: 0, pausedProjects: 0, pendingApprovals: 0 },
      runActivity: [],
    });
    api.liveRuns.mockResolvedValue([]);
    api.listAgents.mockResolvedValue([{ id: "agent-1", name: "Alpha", status: "idle", pauseReason: null }]);
    api.listCompactIssues.mockResolvedValue([]);
    api.issueSummaries.mockResolvedValue([]);
    api.listProjects.mockResolvedValue([]);
    api.listUserDirectory.mockResolvedValue([]);
    api.listActivity.mockRejectedValue(new Error("activity unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="dashboard-recent-activity-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
    });
  });

  it("renders skeleton cards in ActiveAgentsPanel while liveRuns is loading instead of flashing the empty state", async () => {
    let resolveRuns!: (value: LiveRunForIssue[]) => void;
    api.liveRuns.mockReturnValue(new Promise<LiveRunForIssue[]>((resolve) => { resolveRuns = resolve; }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActiveAgentsPanel companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="active-agents-loading-skeleton"]')).not.toBeNull();
    expect(container.textContent).not.toContain("No recent agent runs.");

    await act(async () => {
      resolveRuns([]);
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="active-agents-loading-skeleton"]')).toBeNull();
      expect(container.textContent).toContain("No recent agent runs.");
    });
  });
});
