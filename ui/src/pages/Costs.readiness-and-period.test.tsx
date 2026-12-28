// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetOverview, SubscriptionCostReport } from "@paperclipai/shared";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { ApiError } from "../api/api-error";
import * as CostsModule from "./Costs";
import { AuditHub } from "./audit/AuditHub";

const mockNavigate = vi.hoisted(() => vi.fn());
const mockState = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

const mockSubscriptionsReport = vi.hoisted(() => vi.fn());
const mockSubscriptionsRefresh = vi.hoisted(() => vi.fn());
const mockBudgetsOverview = vi.hoisted(() => vi.fn());
const mockEfficiency = vi.hoisted(() => vi.fn());
const mockCostsSummary = vi.hoisted(() => vi.fn());
const mockCostsByAgent = vi.hoisted(() => vi.fn());
const mockCostsByProject = vi.hoisted(() => vi.fn());
const mockCostsByAgentModel = vi.hoisted(() => vi.fn());
const mockCostsByUser = vi.hoisted(() => vi.fn());
const mockFinanceSummary = vi.hoisted(() => vi.fn());
const mockDecisionHistory = vi.hoisted(() => vi.fn());
const mockFastResponseHistory = vi.hoisted(() => vi.fn());

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Example Org", issuePrefix: "TST", status: "active", pauseReason: null },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: false }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set() }),
}));

vi.mock("@/hooks/useFastResponsesEnabled", () => ({
  useFastResponsesEnabled: () => ({ enabled: true }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useNavigate: () => mockNavigate,
  useSearchParams: () => [
    mockState.searchParams,
    (updater: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams)) => {
      mockState.searchParams = typeof updater === "function" ? updater(mockState.searchParams) : new URLSearchParams(updater);
    },
  ],
}));

vi.mock("../api/subscriptions", () => ({
  subscriptionsApi: {
    report: (...args: unknown[]) => mockSubscriptionsReport(...args),
    refresh: (...args: unknown[]) => mockSubscriptionsRefresh(...args),
    update: vi.fn(),
    link: vi.fn(),
  },
}));

vi.mock("../api/budgets", () => ({
  budgetsApi: {
    overview: (...args: unknown[]) => mockBudgetsOverview(...args),
    upsertPolicy: vi.fn(),
    resolveIncident: vi.fn(),
  },
}));

vi.mock("../api/costs", () => ({
  costsApi: {
    efficiency: (...args: unknown[]) => mockEfficiency(...args),
    summary: (...args: unknown[]) => mockCostsSummary(...args),
    byAgent: (...args: unknown[]) => mockCostsByAgent(...args),
    byProject: (...args: unknown[]) => mockCostsByProject(...args),
    byAgentModel: (...args: unknown[]) => mockCostsByAgentModel(...args),
    byUser: (...args: unknown[]) => mockCostsByUser(...args),
    financeSummary: (...args: unknown[]) => mockFinanceSummary(...args),
    financeByBiller: vi.fn().mockResolvedValue([]),
    financeByKind: vi.fn().mockResolvedValue([]),
    financeEvents: vi.fn().mockResolvedValue([]),
    byProvider: vi.fn().mockResolvedValue([]),
    byBiller: vi.fn().mockResolvedValue([]),
    windowSpend: vi.fn().mockResolvedValue([]),
    quotaWindows: vi.fn().mockResolvedValue([]),
    dataQuality: vi.fn(),
    retryAccounting: vi.fn(),
  },
}));

vi.mock("@/api/decision-models", () => ({
  decisionModelsApi: {
    history: (...args: unknown[]) => mockDecisionHistory(...args),
  },
}));

vi.mock("@/api/fast-responses", () => ({
  fastResponsesApi: {
    history: (...args: unknown[]) => mockFastResponseHistory(...args),
  },
}));

const emptyUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  costCents: "0.0000000",
  eventCount: 0,
  estimatedEventCount: 0,
  unpricedEventCount: 0,
};

function makeSubscriptionReport(lastCheckedAt: string | null): SubscriptionCostReport {
  return {
    canRefresh: true,
    asOf: new Date().toISOString(),
    accounts: [
      {
        id: "sub-1",
        provider: "openai",
        name: "OpenAI subscription",
        ownerUserId: "user-1",
        ownerName: "Alice",
        shared: false,
        identityVerified: true,
        detectedPlan: "plus",
        observedAt: lastCheckedAt,
        lastCheckedAt,
        refreshStatus: "ok",
        canEdit: true,
        price: {
          revision: 1,
          plan: "Plus",
          amountCents: "2000.0000000",
          monthlyCents: "2000.0000000",
          currency: "USD",
          cadence: "month",
          status: "active",
          source: "catalog",
          sourceUrl: null,
          effectiveAt: new Date().toISOString(),
        },
        usage: emptyUsage,
        agents: [],
      },
    ],
    monthlyTotals: [{ currency: "USD", amountCents: "2000.0000000", estimatedCount: 1 }],
    activeCount: 1,
    unknownPriceCount: 0,
    unidentifiedAccountCount: 0,
    api: emptyUsage,
    subscription: emptyUsage,
    unknown: emptyUsage,
    unattributedSubscription: emptyUsage,
  };
}

const emptyOverview: BudgetOverview = {
  companyId: "company-1",
  policies: [],
  activeIncidents: [],
  pausedAgentCount: 0,
  pausedProjectCount: 0,
  pendingApprovalCount: 0,
};

const defaultSummary = {
  companyId: "company-1",
  eventCount: 0,
  unpricedEventCount: 0,
  unknownBillingEventCount: 0,
  estimatedEventCount: 0,
  pendingRunCount: 0,
  pricingComplete: true,
  spendCents: 0,
  spendCentsExact: "0.0000000",
  budgetCents: 0,
  utilizationPercent: 0,
};

describe("Costs readiness, period switches, and skipped subscription refresh", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.searchParams = new URLSearchParams();
    CostsModule.resetSubscriptionRefreshCooldownForTests();
    container = document.createElement("div");
    document.body.appendChild(container);

    mockSubscriptionsReport.mockResolvedValue(makeSubscriptionReport(new Date().toISOString()));
    mockSubscriptionsRefresh.mockResolvedValue({ status: "accepted" });
    mockBudgetsOverview.mockResolvedValue(emptyOverview);
    mockCostsSummary.mockResolvedValue(defaultSummary);
    mockCostsByAgent.mockResolvedValue([]);
    mockCostsByProject.mockResolvedValue([]);
    mockCostsByAgentModel.mockResolvedValue([]);
    mockCostsByUser.mockResolvedValue({ activeUserCount: 1, rows: [] });
    mockFinanceSummary.mockResolvedValue({
      debitCents: 0,
      creditCents: 0,
      netCents: 0,
      estimatedDebitCents: 0,
      eventCount: 0,
    });
    mockDecisionHistory.mockResolvedValue([]);
    mockFastResponseHistory.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPageContentGatesForTest();
    container.remove();
  });

  it("loads efficiency on demand and links repeat costs to individual runs", async () => {
    mockState.searchParams = new URLSearchParams("tab=efficiency");
    mockEfficiency.mockResolvedValue([{
      reason: "retry", runCount: 3, repeatedRuns: 1, repeatedMeteredCents: 80,
      inputTokens: 300, cachedInputTokens: 90, outputTokens: 10, costCents: 112,
      priorSessionRuns: 1, sessionKnownRuns: 2, unpricedEventCount: 1, estimatedEventCount: 1,
      runs: [{ agentName: "Builder", agentId: "a1", runId: "r1", tokens: 50, status: "failed",
        createdAt: "2026-04-01T00:00:00Z", repeated: true, costCents: 0, unpricedEventCount: 1 }],
    }]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<QueryClientProvider client={client}><CostsModule.Costs /></QueryClientProvider>);
      });
      await vi.waitFor(() => expect(container.textContent).toContain("400 tokens"));
      expect(mockEfficiency).toHaveBeenCalledTimes(1);
      expect(mockEfficiency.mock.calls[0][0]).toBe("company-1");
      expect(mockEfficiency.mock.calls[0][3].signal).toBeDefined();
      expect(mockCostsByAgent).not.toHaveBeenCalled();
      expect(container.textContent).toContain("$1.12 + unpriced");
      expect(container.textContent).toContain("1 of 2 with session data");
      expect(container.textContent).toContain("1 potential repeat");
      const summary = container.querySelector<HTMLElement>("details summary")!;
      await act(async () => summary.click());
      expect(summary.closest("details")?.open).toBe(true);
      expect(container.querySelector('a[href="/agents/a1/runs/r1"]')?.textContent).toContain("Builder");
      expect(container.textContent).toContain("50 tokens · Unpriced");
      expect(container.textContent).toContain("$0.20 potential savings");
      const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "50");
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.textContent).toContain("$0.40 potential savings");
      expect(mockEfficiency).toHaveBeenCalledTimes(1);
      const refresh = () => client.refetchQueries({ predicate: query => query.queryKey.at(-1) === "efficiency" });
      mockEfficiency.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { await refresh(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Showing the last loaded report"));
      expect(container.textContent).toContain("$0.40 potential savings");
      mockEfficiency.mockRejectedValueOnce(new ApiError("denied", 403, {}));
      await act(async () => { await refresh(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Could not load run efficiency"));
      expect(container.textContent).not.toContain("Builder");
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  });

  it("keeps the last efficiency report visible until the selected period loads", async () => {
    mockState.searchParams = new URLSearchParams("tab=efficiency");
    const row = { reason: "timer", runCount: 2, repeatedRuns: 0, repeatedMeteredCents: 0,
      inputTokens: 700, cachedInputTokens: 0, outputTokens: 0, costCents: 42, estimatedEventCount: 0,
      unpricedEventCount: 0, priorSessionRuns: 0, sessionKnownRuns: 0, runs: [] };
    let finish!: (value: typeof row[]) => void;
    mockEfficiency.mockResolvedValueOnce([row]).mockImplementationOnce(() =>
      new Promise<typeof row[]>(resolve => { finish = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<QueryClientProvider client={client}><CostsModule.Costs /></QueryClientProvider>);
      });
      await vi.waitFor(() => expect(container.textContent).toContain("700 tokens"));
      const week = Array.from(container.querySelectorAll("button")).find(button => button.textContent?.trim() === "7 Days")!;
      await act(async () => week.click());
      await vi.waitFor(() => expect(mockEfficiency).toHaveBeenCalledTimes(2));
      expect(container.textContent).toContain("Updating figures for the selected period");
      expect(container.textContent).toContain("700 tokens");
      await act(async () => finish([{ ...row, inputTokens: 345 }]));
      await vi.waitFor(() => expect(container.textContent).toContain("345 tokens"));
      expect(container.textContent).not.toContain("Updating figures for the selected period");
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  });

  it("retries an efficiency error and distinguishes an empty period from zero spending", async () => {
    mockState.searchParams = new URLSearchParams("tab=efficiency");
    mockEfficiency.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue([]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<QueryClientProvider client={client}><CostsModule.Costs /></QueryClientProvider>);
      });
      await vi.waitFor(() => expect(container.textContent).toContain("Could not load run efficiency"));
      await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("No visible agent runs"));
      expect(container.querySelector('input[type="range"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  });

  it("marks page content ready once primary cost summary and overview settle even while secondary queries remain pending", async () => {
    const never = new Promise<never>(() => {});
    mockSubscriptionsReport.mockReturnValue(never);
    mockCostsByUser.mockReturnValue(never);
    mockFinanceSummary.mockReturnValue(never);
    mockBudgetsOverview.mockReturnValue(never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditHub section="costs" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(mockEfficiency).not.toHaveBeenCalled();
      expect(mockCostsSummary).toHaveBeenCalledTimes(1);
      expect(mockCostsByAgent).toHaveBeenCalledTimes(1);
      expect(mockCostsByProject).toHaveBeenCalledTimes(1);
      expect(readPageContentGates()).toMatchObject({
        contentCount: 1,
        pendingContentCount: 0,
      });
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("disables the Costs content gate on decisions and fast-responses tabs while child history queries are pending", async () => {
    const never = new Promise<never>(() => {});
    mockDecisionHistory.mockReturnValue(never);
    mockFastResponseHistory.mockReturnValue(never);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    mockState.searchParams = new URLSearchParams("tab=decisions");
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(mockDecisionHistory).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Loading decision requests…");
    });
    expect(readPageContentGates()).toMatchObject({
      contentCount: 0,
      pendingContentCount: 0,
    });

    mockState.searchParams = new URLSearchParams("tab=fast-responses");
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(mockFastResponseHistory).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Loading fast responses…");
    });
    expect(readPageContentGates()).toMatchObject({
      contentCount: 0,
      pendingContentCount: 0,
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("keeps previous period data visible with an updating status indicator and no skeleton flash across 7d, 30d, and All Time switches", async () => {
    const builderRow = {
      agentId: "agent-1",
      agentName: "Builder",
      agentAppearance: null,
      agentStatus: "active",
      costCents: 250,
      costCentsExact: "250.0000000",
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 300,
      apiRunCount: 2,
      subscriptionRunCount: 0,
      subscriptionCachedInputTokens: 0,
      subscriptionInputTokens: 0,
      subscriptionOutputTokens: 0,
      eventCount: 2,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
    };
    mockCostsByAgent.mockResolvedValueOnce([builderRow]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditHub section="costs" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Builder costs"]')).not.toBeNull();
    });
    expect(container.textContent).not.toContain("Updating figures for the selected period");

    let resolveSummary!: (value: typeof defaultSummary) => void;
    let resolveByAgent!: (value: typeof builderRow[]) => void;
    let resolveByProject!: (value: unknown[]) => void;
    mockCostsSummary.mockImplementation(() => new Promise((resolve) => { resolveSummary = resolve; }));
    mockCostsByAgent.mockImplementation(() => new Promise((resolve) => { resolveByAgent = resolve; }));
    mockCostsByProject.mockImplementation(() => new Promise((resolve) => { resolveByProject = resolve; }));

    for (const label of ["7 Days", "30 Days", "All Time"]) {
      const button = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === label,
      );
      expect(button).toBeDefined();
      await act(async () => {
        button!.click();
      });
      expect(container.querySelector('[aria-label="Builder costs"]')).not.toBeNull();
      expect(container.querySelectorAll(".animate-pulse")).toHaveLength(0);
      expect(container.textContent).toContain("Updating figures for the selected period — showing previous period while loading…");
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    }

    await act(async () => {
      resolveSummary(defaultSummary);
      resolveByAgent([{ ...builderRow, costCents: 500, costCentsExact: "500.0000000" }]);
      resolveByProject([]);
    });

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain("Updating figures for the selected period");
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("skips delayed subscription report refetch when POST /costs/subscriptions/refresh returns skipped", async () => {
    vi.useFakeTimers();
    mockSubscriptionsReport.mockResolvedValue(makeSubscriptionReport(null));
    mockSubscriptionsRefresh.mockResolvedValue({ status: "skipped" });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      await Promise.resolve();
    });

    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it("does not trigger a duplicate 1500ms subscription report refetch after automatic mount refresh accepts on stale accounts", async () => {
    vi.useFakeTimers();
    mockSubscriptionsReport.mockResolvedValue(makeSubscriptionReport(null));
    mockSubscriptionsRefresh.mockResolvedValue({ status: "accepted" });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(1);
    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      await Promise.resolve();
    });

    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });
});
