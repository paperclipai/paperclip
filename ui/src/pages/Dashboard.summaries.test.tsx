// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompactIssue, IssueSummary } from "@paperclipai/shared";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { queryKeys } from "@/lib/queryKeys";
import { resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { Dashboard } from "./Dashboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ISSUE_1 = "11111111-1111-4111-8111-111111111111";
const ISSUE_2 = "22222222-2222-4222-8222-222222222222";
const ISSUE_3 = "33333333-3333-4333-8333-333333333333";
const ISSUE_4 = "44444444-4444-4444-8444-444444444444";

const sharedPollingState = vi.hoisted(() => ({
  leaderOnlyEnabled: true,
}));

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
  useSharedPollingQuery: ({ enabled = true, leaderOnly = false }: { enabled?: boolean; leaderOnly?: boolean }) => ({
    isLeader: !leaderOnly || sharedPollingState.leaderOnlyEnabled,
    enabled: enabled && (!leaderOnly || sharedPollingState.leaderOnlyEnabled),
    refetchInterval: false,
    publish: () => {},
  }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("@/plugins/slots", () => ({ PluginSlotOutlet: () => null }));
vi.mock("@/components/SmokeLabDashboardCard", () => ({ SmokeLabDashboardCard: () => null }));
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

describe("Dashboard summary batch deduplication and freshness", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    sharedPollingState.leaderOnlyEnabled = true;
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

  it("avoids duplicate issuesApi.summaries calls when recent tasks are a subset of visible agent tasks", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([
      makeRun("run-1", ISSUE_1, 0),
      makeRun("run-2", ISSUE_2, 1),
      makeRun("run-3", ISSUE_3, 2),
    ]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Active task 1", status: "in_progress", updatedAt: "2026-04-02T10:02:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Active task 2", status: "in_review", updatedAt: "2026-04-02T10:01:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Active task 1",
        status: "in_progress",
        displayStatus: "in_progress",
        updatedAt: new Date("2026-04-02T10:02:00.000Z"),
        externalConversationState: null,
      },
      {
        id: ISSUE_2,
        companyId: COMPANY_ID,
        identifier: "ACME-102",
        title: "Active task 2",
        status: "in_review",
        displayStatus: "in_review",
        updatedAt: new Date("2026-04-02T10:01:00.000Z"),
        externalConversationState: "waiting",
      },
      {
        id: ISSUE_3,
        companyId: COMPANY_ID,
        identifier: "ACME-103",
        title: "Active task 3",
        status: "todo",
        displayStatus: "todo",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: null,
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Active task 1");
      expect(container.textContent).toContain("Active task 2");
    });

    expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    expect(api.issueSummaries).toHaveBeenCalledWith(
      COMPANY_ID,
      [ISSUE_1, ISSUE_2, ISSUE_3],
      expect.anything(),
    );
  });

  it("fetches only uncovered recent task IDs when recent tasks partially overlap with visible agent tasks", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([
      makeRun("run-1", ISSUE_1, 0),
      makeRun("run-2", ISSUE_2, 1),
    ]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Recent task 1", status: "in_progress", updatedAt: "2026-04-02T10:04:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Recent task 2", status: "in_review", updatedAt: "2026-04-02T10:03:00.000Z" },
      { id: ISSUE_3, identifier: "ACME-103", title: "Recent task 3", status: "todo", updatedAt: "2026-04-02T10:02:00.000Z" },
      { id: ISSUE_4, identifier: "ACME-104", title: "Recent task 4", status: "done", updatedAt: "2026-04-02T10:01:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.map((id) => ({
        id,
        companyId: COMPANY_ID,
        identifier: `ACME-${id.slice(0, 3)}`,
        title: `Summary ${id}`,
        status: "in_progress",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: null,
      })),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(2);
    });

    const requestedBatches = api.issueSummaries.mock.calls.map((call) => call[1]);
    expect(requestedBatches).toContainEqual([ISSUE_1, ISSUE_2]);
    expect(requestedBatches).toContainEqual([ISSUE_3, ISSUE_4]);
  });

  it("waits for live-runs before requesting recent summaries so fast index responses still avoid duplicate batches", async () => {
    let resolveLiveRuns!: (runs: LiveRunForIssue[]) => void;
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockImplementation(
      () => new Promise<LiveRunForIssue[]>((resolve) => { resolveLiveRuns = resolve; }),
    );
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Fast index task", status: "in_progress", updatedAt: "2026-04-02T10:02:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Fast index task",
        status: "in_progress",
        updatedAt: new Date("2026-04-02T10:02:00.000Z"),
        externalConversationState: null,
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    expect(api.issueSummaries).not.toHaveBeenCalled();

    await act(async () => {
      resolveLiveRuns([makeRun("run-1", ISSUE_1, 0)]);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Fast index task");
      expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    });
    expect(api.issueSummaries).toHaveBeenCalledWith(COMPANY_ID, [ISSUE_1], expect.anything());
  });

  it("retains recent summaries without refetching the recent batch when live-runs changes the visible agent task set", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([
      makeRun("run-1", ISSUE_1, 0),
      makeRun("run-2", ISSUE_2, 1),
    ]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Recent task 1", status: "in_progress", updatedAt: "2026-04-02T10:04:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Recent task 2", status: "in_review", updatedAt: "2026-04-02T10:03:00.000Z" },
      { id: ISSUE_3, identifier: "ACME-103", title: "Recent task 3", status: "todo", updatedAt: "2026-04-02T10:02:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.map((id) => ({
        id,
        companyId: COMPANY_ID,
        identifier: `ACME-${id.slice(0, 3)}`,
        title: `Summary ${id}`,
        status: "in_progress",
        displayStatus: "in_progress",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: null,
      })),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        client.getQueryData(queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1, ISSUE_2, ISSUE_3])),
      ).toHaveLength(3);
    });
    expect(api.issueSummaries).toHaveBeenCalledTimes(2);

    api.issueSummaries.mockImplementation(() => new Promise<never>(() => {}));
    await act(async () => {
      client.setQueryData(
        [...queryKeys.liveRuns(COMPANY_ID), "dashboard", { minRunCount: 4, fetchLimit: undefined, dedupeLinkedTasks: true }],
        [makeRun("run-2", ISSUE_2, 0), makeRun("run-3", ISSUE_3, 1)],
      );
    });

    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(3);
    });
    const cachedRecent = client.getQueryData<IssueSummary[]>(
      queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1, ISSUE_2, ISSUE_3]),
    );
    expect(cachedRecent?.map((s) => s.id).sort()).toEqual([ISSUE_1, ISSUE_2, ISSUE_3]);
    expect(api.issueSummaries.mock.calls[2]?.[1]).toEqual([ISSUE_2, ISSUE_3]);
  });

  it("waits for shared live-runs data on follower tabs before requesting recent summaries", async () => {
    sharedPollingState.leaderOnlyEnabled = false;
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Follower task 1", status: "in_progress", updatedAt: "2026-04-02T10:02:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Follower task 2", status: "in_review", updatedAt: "2026-04-02T10:01:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Follower task 1",
        status: "in_progress",
        updatedAt: new Date("2026-04-02T10:02:00.000Z"),
        externalConversationState: null,
      },
      {
        id: ISSUE_2,
        companyId: COMPANY_ID,
        identifier: "ACME-102",
        title: "Follower task 2",
        status: "in_review",
        updatedAt: new Date("2026-04-02T10:01:00.000Z"),
        externalConversationState: null,
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    expect(api.issueSummaries).not.toHaveBeenCalled();

    await act(async () => {
      client.setQueryData(
        [...queryKeys.liveRuns(COMPANY_ID), "dashboard", { minRunCount: 4, fetchLimit: undefined, dedupeLinkedTasks: true }],
        [makeRun("run-1", ISSUE_1, 0), makeRun("run-2", ISSUE_2, 1)],
      );
    });

    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    });
    expect(api.issueSummaries).toHaveBeenCalledWith(COMPANY_ID, [ISSUE_1, ISSUE_2], expect.anything());
  });

  it("falls back to fetching overlapping recent summaries when the visible agent summaries request rejects", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([makeRun("run-1", ISSUE_1, 0)]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Overlapping task", status: "in_progress", updatedAt: "2026-04-02T10:04:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Other recent task", status: "todo", updatedAt: "2026-04-02T10:03:00.000Z" },
    ] as unknown as CompactIssue[]);
    let visibleRejectCount = 0;
    api.issueSummaries.mockImplementation(async (_companyId: string, ids: string[]) => {
      if (ids.length === 1 && ids[0] === ISSUE_1 && visibleRejectCount === 0) {
        visibleRejectCount += 1;
        throw new Error("visible batch failed");
      }
      return ids.map((id) => ({
        id,
        companyId: COMPANY_ID,
        identifier: `ACME-${id.slice(0, 3)}`,
        title: `Recovered ${id}`,
        status: "in_progress",
        displayStatus: "in_progress",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: null,
      }));
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      const recentData = client.getQueryData<IssueSummary[]>(
        queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1, ISSUE_2]),
      );
      expect(recentData?.map((s) => s.id).sort()).toEqual([ISSUE_1, ISSUE_2]);
    });
  });

  it("refreshes overlapping recent task summaries with fresh visible summaries after invalidation", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([makeRun("run-1", ISSUE_1, 0)]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Overlapping task", status: "in_progress", updatedAt: "2026-04-02T10:04:00.000Z" },
      { id: ISSUE_2, identifier: "ACME-102", title: "Other recent task", status: "todo", updatedAt: "2026-04-02T10:03:00.000Z" },
    ] as unknown as CompactIssue[]);
    let phase = 1;
    api.issueSummaries.mockImplementation(async (_companyId: string, ids: string[]) =>
      ids.map((id) => ({
        id,
        companyId: COMPANY_ID,
        identifier: id === ISSUE_1 ? "ACME-101" : "ACME-102",
        title: id === ISSUE_1 ? "Overlapping task" : "Other recent task",
        status: "in_progress",
        displayStatus: phase === 1 ? "in_progress" : "in_review",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: phase === 1 ? null : "waiting",
      })),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      const initialRecent = client.getQueryData<IssueSummary[]>(
        queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1, ISSUE_2]),
      );
      expect(initialRecent?.find((s) => s.id === ISSUE_1)?.displayStatus).toBe("in_progress");
    });

    phase = 2;
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.issues.summaries(COMPANY_ID) });
    });

    await vi.waitFor(() => {
      const refreshedRecent = client.getQueryData<IssueSummary[]>(
        queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1, ISSUE_2]),
      );
      expect(refreshedRecent?.find((s) => s.id === ISSUE_1)?.displayStatus).toBe("in_review");
      expect(refreshedRecent?.find((s) => s.id === ISSUE_1)?.externalConversationState).toBe("waiting");
    });
  });

  it("loads recent summaries after the bounded fallback when a follower tab receives no shared live-runs broadcast", async () => {
    sharedPollingState.leaderOnlyEnabled = false;
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Follower fallback task", status: "in_progress", updatedAt: "2026-04-02T10:02:00.000Z" },
    ] as unknown as CompactIssue[]);
    api.issueSummaries.mockResolvedValue([
      {
        id: ISSUE_1,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Follower fallback task",
        status: "in_progress",
        displayStatus: "in_review",
        updatedAt: new Date("2026-04-02T10:02:00.000Z"),
        externalConversationState: "waiting",
      },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    expect(api.issueSummaries).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(api.issueSummaries).toHaveBeenCalledTimes(1);
    });
    expect(api.issueSummaries).toHaveBeenCalledWith(COMPANY_ID, [ISSUE_1], expect.anything());
  });

  it("falls back to fetching recent summaries when recentIds exactly matches a rejected visible summaries batch", async () => {
    api.dashboardSummary.mockResolvedValue(makeDashboardSummary());
    api.liveRuns.mockResolvedValue([makeRun("run-1", ISSUE_1, 0)]);
    api.listCompactIssues.mockResolvedValue([
      { id: ISSUE_1, identifier: "ACME-101", title: "Exact match task", status: "in_progress", updatedAt: "2026-04-02T10:04:00.000Z" },
    ] as unknown as CompactIssue[]);
    let callCount = 0;
    api.issueSummaries.mockImplementation(async (_companyId: string, ids: string[]) => {
      callCount += 1;
      if (callCount === 1) throw new Error("visible exact-match batch failed");
      return ids.map((id) => ({
        id,
        companyId: COMPANY_ID,
        identifier: "ACME-101",
        title: "Exact match task",
        status: "in_progress",
        displayStatus: "in_review",
        updatedAt: new Date("2026-04-02T10:00:00.000Z"),
        externalConversationState: "waiting",
      }));
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Dashboard />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      const fallbackData = client.getQueryData<IssueSummary[]>([
        ...queryKeys.issues.summaryBatch(COMPANY_ID, "user-1", [ISSUE_1]),
        "fallback",
      ]);
      expect(fallbackData?.[0]?.displayStatus).toBe("in_review");
      expect(fallbackData?.[0]?.externalConversationState).toBe("waiting");
    });
  });
});
