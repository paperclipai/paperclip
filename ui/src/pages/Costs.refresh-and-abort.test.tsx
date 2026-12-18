// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetOverview, SubscriptionCostReport } from "@paperclipai/shared";
import * as CostsModule from "./Costs";
import { AuditHub } from "./audit/AuditHub";
import { AgentBudgetsPanel } from "./AgentBudgetsPanel";

const mockNavigate = vi.hoisted(() => vi.fn());
const mockState = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

const mockSubscriptionsReport = vi.hoisted(() => vi.fn());
const mockSubscriptionsRefresh = vi.hoisted(() => vi.fn());
const mockBudgetsOverview = vi.hoisted(() => vi.fn());
const mockCostsSummary = vi.hoisted(() => vi.fn());
const mockCostsByAgent = vi.hoisted(() => vi.fn());
const mockCostsByProject = vi.hoisted(() => vi.fn());
const mockCostsByAgentModel = vi.hoisted(() => vi.fn());
const mockCostsByUser = vi.hoisted(() => vi.fn());
const mockFinanceSummary = vi.hoisted(() => vi.fn());
const mockFinanceByBiller = vi.hoisted(() => vi.fn());
const mockFinanceByKind = vi.hoisted(() => vi.fn());
const mockFinanceEvents = vi.hoisted(() => vi.fn());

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
    summary: (...args: unknown[]) => mockCostsSummary(...args),
    byAgent: (...args: unknown[]) => mockCostsByAgent(...args),
    byProject: (...args: unknown[]) => mockCostsByProject(...args),
    byAgentModel: (...args: unknown[]) => mockCostsByAgentModel(...args),
    byUser: (...args: unknown[]) => mockCostsByUser(...args),
    financeSummary: (...args: unknown[]) => mockFinanceSummary(...args),
    financeByBiller: (...args: unknown[]) => mockFinanceByBiller(...args),
    financeByKind: (...args: unknown[]) => mockFinanceByKind(...args),
    financeEvents: (...args: unknown[]) => mockFinanceEvents(...args),
    byProvider: vi.fn().mockResolvedValue([]),
    byBiller: vi.fn().mockResolvedValue([]),
    windowSpend: vi.fn().mockResolvedValue([]),
    quotaWindows: vi.fn().mockResolvedValue([]),
    dataQuality: vi.fn(),
    retryAccounting: vi.fn(),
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

describe("Costs, AuditHub, and AgentBudgetsPanel network efficiency", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.searchParams = new URLSearchParams();
    (CostsModule as { resetSubscriptionRefreshCooldownForTests?: () => void }).resetSubscriptionRefreshCooldownForTests?.();
    container = document.createElement("div");
    document.body.appendChild(container);

    mockSubscriptionsReport.mockResolvedValue(makeSubscriptionReport(new Date().toISOString()));
    mockSubscriptionsRefresh.mockResolvedValue({ status: "accepted" });
    mockBudgetsOverview.mockResolvedValue(emptyOverview);
    mockCostsSummary.mockResolvedValue({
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
    });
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
    mockFinanceByBiller.mockResolvedValue([]);
    mockFinanceByKind.mockResolvedValue([]);
    mockFinanceEvents.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    container.remove();
  });

  it("deduplicates POST /costs/subscriptions/refresh across AuditHub tab switches and remounts, and skips immediate 0ms refetch when accounts were recently checked", async () => {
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
      expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);
      expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(1);
    });
    // Flush a macrotask turn to verify no immediate 0ms invalidation refetch fires after 202
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    // Switching AuditHub costs -> budgets -> costs must NOT fire a second refresh POST or 0ms report refetch
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditHub section="budgets" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditHub section="costs" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(1);
    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    // Even unmounting and remounting <Costs /> within the cooldown window must not re-POST refresh
    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container);
    await act(async () => {
      root2.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(1);

    // Verify AbortSignal was passed to costsApi and budgetsApi
    expect(mockCostsByProject.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockCostsByUser.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockBudgetsOverview.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      root2.unmount();
    });
  });

  it("requests agent-scoped budgets/overview with AbortSignal in AgentBudgetsPanel without polluting company-wide overview cache", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    const agent = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Atlas",
      status: "active" as const,
      pauseReason: null,
      budgetMonthlyCents: 5000,
      spentMonthlyCents: 1200,
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentBudgetsPanel agent={agent} companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockBudgetsOverview).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        scopeType: "agent",
        scopeId: agent.id,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(queryClient.getQueryData(["budgets", "overview", "company-1"])).toBeUndefined();
    expect(queryClient.getQueryData(["budgets", "overview", "company-1", "agent", agent.id])).toEqual(emptyOverview);

    await act(async () => {
      root.unmount();
    });
  });

  it("schedules a delayed recheck only for stale subscriptions and allows manual Retry account check to bypass cooldown", async () => {
    vi.useFakeTimers();
    mockSubscriptionsReport.mockResolvedValue(makeSubscriptionReport(null));
    mockSubscriptionsRefresh
      .mockRejectedValueOnce(new Error("Probe failed"))
      .mockResolvedValueOnce({ status: "accepted" });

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
    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry account check"),
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
      await vi.advanceTimersByTimeAsync(25);
    });

    // Manual retry bypassed cooldown immediately, and 0ms after 202 no extra report read fired yet
    expect(mockSubscriptionsRefresh).toHaveBeenCalledTimes(2);
    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      await Promise.resolve();
    });
    expect(mockSubscriptionsReport).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });

  it("keeps budgets/overview active on AuditHub Budgets even after leaving an incomplete Custom date range on Costs", async () => {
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
      expect(mockBudgetsOverview).toHaveBeenCalledTimes(1);
    });

    const customPresetButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Custom",
    );
    expect(customPresetButton).toBeDefined();

    await act(async () => {
      customPresetButton!.click();
    });
    expect(container.querySelector('[data-canonical-toolbar="cost-dates"]')).not.toBeNull();

    // Switch to Audit -> Budgets while Custom dates are still empty (`customReady === false`)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AuditHub section="budgets" />
        </QueryClientProvider>,
      );
    });

    mockBudgetsOverview.mockClear();
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["budgets", "overview", "company-1"] });
    });
    await vi.waitFor(() => {
      expect(mockBudgetsOverview).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      root.unmount();
    });
  });
});
