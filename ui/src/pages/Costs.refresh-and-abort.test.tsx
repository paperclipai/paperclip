// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetOverview, SubscriptionCostReport } from "@paperclipai/shared";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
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
    resetPageContentGatesForTest();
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

  it("defers finance breakdown and per-agent model breakdown queries on Costs Overview mount until Finance tab or agent expansion", async () => {
    mockCostsByAgent.mockResolvedValue([
      {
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
      },
    ]);
    mockCostsByAgentModel.mockResolvedValue([
      {
        agentId: "agent-1",
        agentName: "Builder",
        agentAppearance: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        costCents: 250,
        costCentsExact: "250.0000000",
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        eventCount: 2,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
    ]);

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
      expect(mockCostsSummary).toHaveBeenCalledTimes(1);
      expect(mockCostsByAgent).toHaveBeenCalledTimes(1);
      expect(mockCostsByProject).toHaveBeenCalledTimes(1);
      expect(mockCostsByUser).toHaveBeenCalledTimes(1);
      expect(mockFinanceSummary).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[aria-label="Builder costs"] > div')).not.toBeNull();
    });

    // Overview mount must not fire Finance-tab-only queries or unexpanded per-agent model breakdown
    expect(mockCostsByAgentModel).toHaveBeenCalledTimes(0);
    expect(mockFinanceByBiller).toHaveBeenCalledTimes(0);
    expect(mockFinanceByKind).toHaveBeenCalledTimes(0);
    expect(mockFinanceEvents).toHaveBeenCalledTimes(0);

    // Expanding the agent row loads per-agent model breakdown on demand with AbortSignal
    const agentGroup = container.querySelector('[aria-label="Builder costs"] > div');
    expect(agentGroup).not.toBeNull();
    await act(async () => {
      agentGroup!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(mockCostsByAgentModel).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("gpt-5");
    });
    expect(mockCostsByAgentModel.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Navigating to Finance tab loads finance breakdown queries with AbortSignal
    mockState.searchParams = new URLSearchParams("tab=finance");
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CostsModule.Costs />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(mockFinanceByBiller).toHaveBeenCalledTimes(1);
      expect(mockFinanceByKind).toHaveBeenCalledTimes(1);
      expect(mockFinanceEvents).toHaveBeenCalledTimes(1);
    });
    expect(mockFinanceByBiller.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      root.unmount();
    });
  });

  it("surfaces per-agent model breakdown failures both on initial expand and on background refresh", async () => {
    mockCostsByAgent.mockResolvedValue([
      {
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
      },
    ]);
    mockCostsByAgentModel.mockRejectedValueOnce(new Error("Model endpoint failed"));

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
      expect(container.querySelector('[aria-label="Builder costs"] > div')).not.toBeNull();
    });

    const agentGroup = container.querySelector('[aria-label="Builder costs"] > div')!;
    await act(async () => {
      agentGroup.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Model breakdown could not be loaded. Please try again shortly.");
    });

    // Next refetch succeeds, then a later refresh fails while retaining loaded rows with a stale warning
    mockCostsByAgentModel
      .mockResolvedValueOnce([
        {
          agentId: "agent-1",
          agentName: "Builder",
          agentAppearance: null,
          provider: "openai",
          biller: "openai",
          billingType: "metered_api",
          model: "gpt-5",
          costCents: 250,
          costCentsExact: "250.0000000",
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 300,
          eventCount: 2,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
        },
      ])
      .mockRejectedValueOnce(new Error("Refresh failed"));

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["costs", "company-1"] });
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("gpt-5");
    });

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["costs", "company-1"] });
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("gpt-5");
      expect(container.textContent).toContain("Model breakdown could not be refreshed. Showing the last loaded data.");
    });

    // Collapse all rows, then let a newly active agent appear in byAgent while by-agent-model is disabled;
    // the new agent must still be expandable and fetch fresh model breakdown rows when clicked.
    await act(async () => {
      agentGroup.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    mockCostsByAgent.mockResolvedValue([
      {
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
      },
      {
        agentId: "agent-2",
        agentName: "Reviewer",
        agentAppearance: null,
        agentStatus: "active",
        costCents: 120,
        costCentsExact: "120.0000000",
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 150,
        apiRunCount: 1,
        subscriptionRunCount: 0,
        subscriptionCachedInputTokens: 0,
        subscriptionInputTokens: 0,
        subscriptionOutputTokens: 0,
        eventCount: 1,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
    ]);
    mockCostsByAgentModel.mockResolvedValue([
      {
        agentId: "agent-1",
        agentName: "Builder",
        agentAppearance: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        costCents: 250,
        costCentsExact: "250.0000000",
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        eventCount: 2,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
      {
        agentId: "agent-2",
        agentName: "Reviewer",
        agentAppearance: null,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4",
        costCents: 120,
        costCentsExact: "120.0000000",
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 150,
        eventCount: 1,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
    ]);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["costs", "company-1"] });
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Reviewer costs"] > div')).not.toBeNull();
    });

    const reviewerGroup = container.querySelector('[aria-label="Reviewer costs"] > div')!;
    expect(reviewerGroup.className).toContain("cursor-pointer");
    await act(async () => {
      reviewerGroup.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("claude-sonnet-4");
    });

    // If overview event totals advance while a row is expanded and the triggered model refresh fails,
    // previously loaded model totals remain visible alongside the stale warning instead of disappearing.
    mockCostsByAgent.mockResolvedValue([
      {
        agentId: "agent-1",
        agentName: "Builder",
        agentAppearance: null,
        agentStatus: "active",
        costCents: 300,
        costCentsExact: "300.0000000",
        inputTokens: 1200,
        cachedInputTokens: 200,
        outputTokens: 350,
        apiRunCount: 3,
        subscriptionRunCount: 0,
        subscriptionCachedInputTokens: 0,
        subscriptionInputTokens: 0,
        subscriptionOutputTokens: 0,
        eventCount: 3,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
      {
        agentId: "agent-2",
        agentName: "Reviewer",
        agentAppearance: null,
        agentStatus: "active",
        costCents: 120,
        costCentsExact: "120.0000000",
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 150,
        apiRunCount: 1,
        subscriptionRunCount: 0,
        subscriptionCachedInputTokens: 0,
        subscriptionInputTokens: 0,
        subscriptionOutputTokens: 0,
        eventCount: 1,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
      },
    ]);
    mockCostsByAgentModel.mockRejectedValueOnce(new Error("Transient model refresh failure"));

    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["costs", "company-1"],
        predicate: (query) => query.queryKey.includes("overview"),
      });
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("claude-sonnet-4");
      expect(container.textContent).toContain("Model breakdown could not be refreshed. Showing the last loaded data.");
    });

    await act(async () => {
      root.unmount();
    });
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

  it("keeps previous period data visible without flashing a loading skeleton when switching 7d, 30d, and All Time presets", async () => {
    mockCostsByAgent.mockResolvedValueOnce([
      {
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
      },
    ]);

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

    const pendingSummary = new Promise<never>(() => {});
    const pendingByAgent = new Promise<never>(() => {});
    const pendingByProject = new Promise<never>(() => {});
    mockCostsSummary.mockReturnValue(pendingSummary);
    mockCostsByAgent.mockReturnValue(pendingByAgent);
    mockCostsByProject.mockReturnValue(pendingByProject);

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
    }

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
});
