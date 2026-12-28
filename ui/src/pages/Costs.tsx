import { FastResponseHistory } from "../components/fast-responses/FastResponseHistory";
import { DecisionHistory } from "../components/decision-models/DecisionHistory";
import { SubscriptionCostCard, SubscriptionTokenUsage } from "../components/SubscriptionCostCard";
import { subscriptionsApi } from "../api/subscriptions";
import { useSearchParams } from "@/lib/router";
import { CostEstimateLabel } from "../components/CostEstimateLabel";
import { ApiError } from "../api/api-error";
import { RunEfficiency } from "../components/RunEfficiency";
import { CostAmount } from "../components/CostAmount";
import { CostByUserTable } from "../components/CostByUserTable";
import { CostDataQualityNotice } from "../components/CostDataQualityNotice";
import { AgentIdentity } from "@/components/AgentIdentity";
import { useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  hidesCompanySection,
  type BudgetPolicySummary,
  type CostByAgentModel,
  type CostByBiller,
  type CostByProviderModel,
  type CostWindowSpendRow,
  type FinanceEvent,
  type QuotaWindow,
  type ProviderQuotaResult,
} from "@paperclipai/shared";
import { ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, Coins, DollarSign, ReceiptText } from "lucide-react";
import { budgetsApi } from "../api/budgets";
import { costsApi } from "../api/costs";
import { agentsApi } from "../api/agents";
import { BillerSpendCard } from "../components/BillerSpendCard";
import { BudgetIncidentCard } from "../components/BudgetIncidentCard";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { EmptyState } from "../components/EmptyState";
import { FinanceBillerCard } from "../components/FinanceBillerCard";
import { FinanceKindCard } from "../components/FinanceKindCard";
import { FinanceTimelineCard } from "../components/FinanceTimelineCard";
import { Identity } from "../components/Identity";
import { PageSkeleton } from "../components/PageSkeleton";
import { PageTabBar } from "../components/PageTabBar";
import { ProviderQuotaCard } from "../components/ProviderQuotaCard";
import { StatusBadge } from "../components/StatusBadge";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useDateRange, PRESET_KEYS, PRESET_LABELS } from "../hooks/useDateRange";
import { useHiddenSettings } from "../hooks/useHiddenSettings";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { costsByAgentModelQueryOptions, costsByAgentQueryOptions, runEfficiencyQueryOptions } from "../lib/costs-queries";
import { retainQuotaWindows } from "../lib/quota-refresh";
import { costReportQueryCompanyId, queryKeys } from "../lib/queryKeys";
import { billingTypeDisplayName, cn, formatCents, formatTokens, providerDisplayName } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const NO_COMPANY = "__none__";
const SUBSCRIPTION_REFRESH_COOLDOWN_MS = 5 * 60_000;
const SUBSCRIPTION_RECHECK_DELAY_MS = 1_500;
const subscriptionRefreshCooldownByCompany = new Map<string, number>();

export function resetSubscriptionRefreshCooldownForTests(): void {
  subscriptionRefreshCooldownByCompany.clear();
}

function keepPreviousPeriodData(companyId: string) {
  return <T,>(
    previousData: T | undefined,
    previousQuery: { queryKey: readonly unknown[] } | undefined,
  ): T | undefined =>
    previousQuery && costReportQueryCompanyId(previousQuery.queryKey) === companyId
      ? previousData
      : undefined;
}

export type CostsMainTab = "overview" | "efficiency" | "budgets" | "providers" | "billers" | "finance" | "decisions" | "fast-responses";

export function resolveCostsMainTab(input: {
  tab: string | null;
  initialTab: CostsMainTab;
  lockTab: boolean;
  hideFastResponsesTab: boolean;
}): CostsMainTab {
  const allowedTabs: CostsMainTab[] = input.hideFastResponsesTab
    ? ["overview", "efficiency", "providers", "billers", "finance", "budgets", "decisions"]
    : ["overview", "efficiency", "providers", "billers", "finance", "budgets", "decisions", "fast-responses"];
  const fallbackTab: CostsMainTab =
    input.hideFastResponsesTab && input.initialTab === "fast-responses"
      ? "overview"
      : input.initialTab;
  return !input.lockTab && input.tab && allowedTabs.includes(input.tab as CostsMainTab)
    ? (input.tab as CostsMainTab)
    : fallbackTab;
}

export interface CostsProps {
  /** Render inside Audit without a second page-level title or breadcrumb. */
  embedded?: boolean;
  initialTab?: CostsMainTab;
  /** Pin the surface to one tab (used by Audit > Budgets). */
  lockTab?: boolean;
  /** Budgets is a peer Audit section, so omit it from the Costs sub-navigation. */
  hideBudgetsTab?: boolean;
}

function currentWeekRange(): { from: string; to: string } {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon, 0, 0, 0, 0);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6, 23, 59, 59, 999);
  return { from: mon.toISOString(), to: sun.toISOString() };
}

function ProviderTabLabel({ provider, rows }: { provider: string; rows: CostByProviderModel[] }) {
  const totalTokens = rows.reduce((sum, row) => sum + row.inputTokens + row.cachedInputTokens + row.outputTokens, 0);
  const totalCost = rows.reduce((sum, row) => sum + row.costCents, 0);
  return (
    <span className="flex items-center gap-1.5">
      <span>{providerDisplayName(provider)}</span>
      <span className="font-mono text-xs text-muted-foreground">{formatTokens(totalTokens)}</span>
      <span className="text-xs text-muted-foreground">{formatCents(totalCost)}</span>
    </span>
  );
}

function BillerTabLabel({ biller, rows }: { biller: string; rows: CostByBiller[] }) {
  const totalTokens = rows.reduce((sum, row) => sum + row.inputTokens + row.cachedInputTokens + row.outputTokens, 0);
  const totalCost = rows.reduce((sum, row) => sum + row.costCents, 0);
  return (
    <span className="flex items-center gap-1.5">
      <span>{providerDisplayName(biller)}</span>
      <span className="font-mono text-xs text-muted-foreground">{formatTokens(totalTokens)}</span>
      <span className="text-xs text-muted-foreground">{formatCents(totalCost)}</span>
    </span>
  );
}

function MetricTile({
  label,
  value,
  subtitle,
  icon: Icon,
}: {
  label: string;
  value: string;
  subtitle: ReactNode;
  icon: ComponentType<{ className?: string }>;
}) {
  return (
    <Card className="block p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-(length:--text-micro) uppercase tracking-(--tracking-eyebrow) text-muted-foreground">{label}</div>
          <div className="mt-2 text-2xl font-semibold tabular-nums">{value}</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">{subtitle}</div>
        </div>
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border">
          <Icon className="h-4 w-4 text-muted-foreground" />
        </div>
      </div>
    </Card>
  );
}

function FinanceSummaryCard({
  debitCents,
  creditCents,
  netCents,
  estimatedDebitCents,
  eventCount,
}: {
  debitCents: number;
  creditCents: number;
  netCents: number;
  estimatedDebitCents: number;
  eventCount: number;
}) {
  return (
    <Card>
      <CardHeader className="px-5 pt-5 pb-2">
        <CardTitle className="text-base">Finance ledger</CardTitle>
        <CardDescription>
          Account-level charges that do not map to a single inference request.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-5 pb-5 pt-2 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile
          label="Debits"
          value={formatCents(debitCents)}
          subtitle={`${eventCount} total event${eventCount === 1 ? "" : "s"} in range`}
          icon={ArrowUpRight}
        />
        <MetricTile
          label="Credits"
          value={formatCents(creditCents)}
          subtitle="Refunds, offsets, and credit returns"
          icon={ArrowDownLeft}
        />
        <MetricTile
          label="Net"
          value={formatCents(netCents)}
          subtitle="Debit minus credit for the selected period"
          icon={ReceiptText}
        />
        <MetricTile
          label="Estimated"
          value={formatCents(estimatedDebitCents)}
          subtitle="Estimated debits that are not yet invoice-authoritative"
          icon={Coins}
        />
      </CardContent>
    </Card>
  );
}

export function Costs({
  embedded = false,
  initialTab = "overview",
  lockTab = false,
  hideBudgetsTab = false,
}: CostsProps = {}) {
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const hideFastResponsesTab = hidesCompanySection(
    hiddenSettings,
    "company.connections.fastResponses",
  );

  const [searchParams, setSearchParams] = useSearchParams();
  const scopedAgentId = searchParams.get("agentId");
  const { data: scopedAgent, error: scopedAgentError } = useQuery({
    queryKey: [...queryKeys.agents.detail(scopedAgentId ?? NO_COMPANY), selectedCompanyId],
    queryFn: () => agentsApi.get(scopedAgentId!, selectedCompanyId!),
    enabled: Boolean(selectedCompanyId && scopedAgentId),
  });
  const museUsageUnavailable = scopedAgent?.adapterType === "paperclip_runner" && scopedAgent.adapterConfig.provider === "muse";
  const [mainTab, setMainTab] = useState<CostsMainTab>(() =>
    resolveCostsMainTab({
      tab: searchParams.get("tab"),
      initialTab,
      lockTab,
      hideFastResponsesTab,
    }),
  );
  const [activeProvider, setActiveProvider] = useState("all");
  const [activeBiller, setActiveBiller] = useState("all");
  const activeMainTab = lockTab
    ? resolveCostsMainTab({
        tab: null,
        initialTab,
        lockTab: true,
        hideFastResponsesTab,
      })
    : mainTab;
  const showSummaryChrome = !(embedded && lockTab && initialTab === "budgets");

  const {
    preset,
    setPreset,
    customFrom,
    setCustomFrom,
    customTo,
    setCustomTo,
    from,
    to,
    customReady,
  } = useDateRange();

  useEffect(() => {
    if (!embedded) setBreadcrumbs([{ label: "Costs" }]);
  }, [embedded, setBreadcrumbs]);

  useEffect(() => {
    setMainTab(
      resolveCostsMainTab({
        tab: searchParams.get("tab"),
        initialTab,
        lockTab,
        hideFastResponsesTab,
      }),
    );
  }, [hideFastResponsesTab, initialTab, lockTab, searchParams]);

  const [today, setToday] = useState(() => new Date().toDateString());
  const todayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const schedule = () => {
      const now = new Date();
      const ms = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
      todayTimerRef.current = setTimeout(() => {
        setToday(new Date().toDateString());
        schedule();
      }, ms);
    };
    schedule();
    return () => {
      if (todayTimerRef.current != null) clearTimeout(todayTimerRef.current);
    };
  }, []);

  const weekRange = useMemo(() => currentWeekRange(), [today]);
  const companyId = selectedCompanyId ?? NO_COMPANY;
  // The clock advances the request bounds, not the identity of the report.
  // Keep successful data visible during polling; a different company or selected
  // period still gets its own cache entry and initial loading state.
  // Month/year-to-date become a different reporting period at their UTC
  // boundary. Rolling windows retain identity as their lower bound advances.
  const reportQueryFrom = ["custom", "mtd", "ytd"].includes(preset) ? from || undefined : undefined;
  const reportQueryTo = preset === "custom" ? to || undefined : preset;

  const subscriptionKey = queryKeys.costSubscriptions(companyId, reportQueryFrom, reportQueryTo);
  const { data: subscriptions, error: subscriptionError, isPlaceholderData: subscriptionsPlaceholder } = useQuery({
    queryKey: subscriptionKey,
    queryFn: ({ signal }) => subscriptionsApi.report(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && showSummaryChrome,
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
  const invalidateSubscriptions = () => { void queryClient.invalidateQueries({ queryKey: ["cost-subscriptions", companyId] }); };
  const subscriptionRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (subscriptionRecheckTimerRef.current != null) {
        clearTimeout(subscriptionRecheckTimerRef.current);
      }
    };
  }, []);
  const discoverSubscriptions = useMutation({
    mutationFn: ({ id, manual }: { id: string; manual?: boolean }) =>
      subscriptionsApi.refresh(id, manual ? { manual: true } : undefined),
    onSuccess: (data, { id, manual }) => {
      if (data?.status === "skipped" || !manual) return;
      if (subscriptionRecheckTimerRef.current != null) {
        clearTimeout(subscriptionRecheckTimerRef.current);
      }
      subscriptionRecheckTimerRef.current = setTimeout(() => {
        subscriptionRecheckTimerRef.current = null;
        void queryClient.invalidateQueries({ queryKey: ["cost-subscriptions", id] });
      }, SUBSCRIPTION_RECHECK_DELAY_MS);
    },
  });
  useEffect(() => {
    if (!selectedCompanyId || !showSummaryChrome || !subscriptions?.canRefresh) return;
    const now = Date.now();
    const lastAttemptAt = subscriptionRefreshCooldownByCompany.get(selectedCompanyId);
    if (lastAttemptAt !== undefined && now - lastAttemptAt < SUBSCRIPTION_REFRESH_COOLDOWN_MS) return;
    subscriptionRefreshCooldownByCompany.set(selectedCompanyId, now);
    discoverSubscriptions.mutate({ id: selectedCompanyId });
  }, [selectedCompanyId, showSummaryChrome, subscriptions, discoverSubscriptions.mutate]);

  const { data: budgetData, isLoading: budgetLoading, error: budgetError } = useQuery({
    queryKey: queryKeys.budgets.overview(companyId),
    queryFn: ({ signal }) => budgetsApi.overview(companyId, { signal }),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
    staleTime: 5_000,
  });

  const invalidateBudgetViews = () => {
    if (!selectedCompanyId) return;
    queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(selectedCompanyId) });
  };

  const policyMutation = useMutation({
    mutationFn: ({ summary, changes }: {
      summary: BudgetPolicySummary;
      changes: Partial<Pick<BudgetPolicySummary, "amount" | "windowKind" | "reservationCents" | "unpricedUsagePolicy">>;
    }) => budgetsApi.upsertPolicy(companyId, {
      scopeType: summary.scopeType,
      scopeId: summary.scopeId,
      metric: summary.metric,
      windowKind: summary.windowKind,
      ...changes,
    }),
    onSuccess: invalidateBudgetViews,
  });

  const incidentMutation = useMutation({
    mutationFn: (input: { incidentId: string; action: "keep_paused" | "raise_budget_and_resume"; amount?: number }) =>
      budgetsApi.resolveIncident(companyId, input.incidentId, input),
    onSuccess: invalidateBudgetViews,
  });

  const [expandedAgents, setExpandedAgents] = useState<Set<string | null>>(new Set());
  useEffect(() => {
    setExpandedAgents(new Set());
  }, [companyId, preset, customFrom, customTo]);

  function toggleAgent(agentId: string | null) {
    setExpandedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }

  const {
    data: costSummary,
    isLoading: costSummaryLoading,
    isPlaceholderData: costSummaryPlaceholder,
    error: costSummaryError,
  } = useQuery({
    queryKey: [...queryKeys.costs(companyId, reportQueryFrom, reportQueryTo), "summary"],
    queryFn: ({ signal }) => costsApi.summary(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && showSummaryChrome,
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const efficiency = useQuery({
    ...runEfficiencyQueryOptions(companyId, reportQueryFrom, reportQueryTo, from || undefined, to || undefined),
    enabled: !!selectedCompanyId && customReady && activeMainTab === "efficiency",
    placeholderData: keepPreviousPeriodData(companyId),
  });

  const efficiencyData = efficiency.error instanceof ApiError && [401, 403, 404].includes(efficiency.error.status)
    ? undefined
    : efficiency.data;

  const overviewEnabled = !!selectedCompanyId && customReady && showSummaryChrome && activeMainTab === "overview";
  const byAgentQuery = useQuery({
    ...costsByAgentQueryOptions(companyId, reportQueryFrom, reportQueryTo, from || undefined, to || undefined),
    enabled: overviewEnabled,
    placeholderData: keepPreviousPeriodData(companyId),
  });
  const byProjectQuery = useQuery({
    queryKey: [...queryKeys.costs(companyId, reportQueryFrom, reportQueryTo), "overview"],
    queryFn: ({ signal }) => costsApi.byProject(companyId, from || undefined, to || undefined, { signal }),
    enabled: overviewEnabled,
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
  const costOverview = useMemo(() => (byAgentQuery.data && byProjectQuery.data ? { byAgent: byAgentQuery.data, byProject: byProjectQuery.data } : undefined), [byAgentQuery.data, byProjectQuery.data]);
  const costOverviewLoading = byAgentQuery.isLoading || byProjectQuery.isLoading;
  const costOverviewPlaceholder = byAgentQuery.isPlaceholderData || byProjectQuery.isPlaceholderData;
  const costOverviewError = byAgentQuery.error ?? byProjectQuery.error;

  const overviewEventTotal = useMemo(
    () => (costOverview?.byAgent ?? []).reduce((sum, row) => sum + row.eventCount, 0),
    [costOverview?.byAgent],
  );

  const {
    data: agentModelList,
    isLoading: agentModelLoading,
    isFetching: agentModelFetching,
    isPlaceholderData: agentModelPlaceholder,
    error: agentModelError,
    refetch: refetchAgentModels,
  } = useQuery({
    ...costsByAgentModelQueryOptions(companyId, reportQueryFrom, reportQueryTo, from || undefined, to || undefined),
    enabled: !!selectedCompanyId && customReady && showSummaryChrome && activeMainTab === "overview" && expandedAgents.size > 0,
    placeholderData: keepPreviousPeriodData(companyId),
  });

  const modelEventTotal = useMemo(
    () => (agentModelList ?? []).reduce((sum, row) => sum + row.eventCount, 0),
    [agentModelList],
  );
  const lastRefetchedOverviewTotalRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !selectedCompanyId ||
      !customReady ||
      !showSummaryChrome ||
      activeMainTab !== "overview" ||
      expandedAgents.size === 0 ||
      !agentModelList ||
      agentModelFetching
    ) {
      return;
    }
    if (overviewEventTotal === modelEventTotal) {
      lastRefetchedOverviewTotalRef.current = `${companyId}:${reportQueryFrom ?? ""}:${reportQueryTo ?? ""}:${overviewEventTotal}`;
      return;
    }
    const token = `${companyId}:${reportQueryFrom ?? ""}:${reportQueryTo ?? ""}:${overviewEventTotal}`;
    if (lastRefetchedOverviewTotalRef.current === token) return;
    lastRefetchedOverviewTotalRef.current = token;
    void refetchAgentModels();
  }, [
    activeMainTab,
    agentModelFetching,
    agentModelList,
    companyId,
    customReady,
    expandedAgents.size,
    modelEventTotal,
    overviewEventTotal,
    refetchAgentModels,
    reportQueryFrom,
    reportQueryTo,
    selectedCompanyId,
    showSummaryChrome,
  ]);

  const { data: userSpendData, isPlaceholderData: userSpendPlaceholder, error: userSpendError } = useQuery({
    queryKey: [...queryKeys.costs(companyId, reportQueryFrom, reportQueryTo), "by-user"],
    queryFn: ({ signal }) => costsApi.byUser(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && showSummaryChrome && activeMainTab === "overview",
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const {
    data: financeSummary,
    isLoading: financeSummaryLoading,
    isPlaceholderData: financeSummaryPlaceholder,
    error: financeSummaryError,
  } = useQuery({
    queryKey: queryKeys.financeSummary(companyId, reportQueryFrom, reportQueryTo),
    queryFn: ({ signal }) => costsApi.financeSummary(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && showSummaryChrome,
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const {
    data: financeBreakdown,
    isLoading: financeBreakdownLoading,
    isPlaceholderData: financeBreakdownPlaceholder,
    error: financeBreakdownError,
  } = useQuery({
    queryKey: queryKeys.financeBreakdown(companyId, reportQueryFrom, reportQueryTo, 18),
    queryFn: async ({ signal }) => {
      const [byBiller, byKind, events] = await Promise.all([
        costsApi.financeByBiller(companyId, from || undefined, to || undefined, { signal }),
        costsApi.financeByKind(companyId, from || undefined, to || undefined, { signal }),
        costsApi.financeEvents(companyId, from || undefined, to || undefined, 18, { signal }),
      ]);
      return { byBiller, byKind, events };
    },
    enabled: !!selectedCompanyId && customReady && activeMainTab === "finance",
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const agentModelRows = useMemo(() => {
    const map = new Map<string | null, CostByAgentModel[]>();
    for (const row of agentModelList ?? []) {
      const rows = map.get(row.agentId) ?? [];
      rows.push(row);
      map.set(row.agentId, rows);
    }
    for (const [agentId, rows] of map) {
      map.set(agentId, rows.slice().sort((a, b) => b.costCents - a.costCents));
    }
    return map;
  }, [agentModelList]);

  const {
    data: providerData,
    isLoading: providerLoading,
    isPlaceholderData: providerPlaceholder,
    error: providerError,
  } = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, reportQueryFrom, reportQueryTo),
    queryFn: ({ signal }) => costsApi.byProvider(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && (activeMainTab === "providers" || activeMainTab === "billers"),
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const {
    data: billerData,
    isLoading: billerLoading,
    isPlaceholderData: billerPlaceholder,
    error: billerError,
  } = useQuery({
    queryKey: queryKeys.usageByBiller(companyId, reportQueryFrom, reportQueryTo),
    queryFn: ({ signal }) => costsApi.byBiller(companyId, from || undefined, to || undefined, { signal }),
    enabled: !!selectedCompanyId && customReady && activeMainTab === "billers",
    placeholderData: keepPreviousPeriodData(companyId),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: weekData, error: weekError } = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, weekRange.from, weekRange.to),
    queryFn: ({ signal }) => costsApi.byProvider(companyId, weekRange.from, weekRange.to, { signal }),
    enabled: !!selectedCompanyId && (activeMainTab === "providers" || activeMainTab === "billers"),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: weekBillerData, error: weekBillerError } = useQuery({
    queryKey: queryKeys.usageByBiller(companyId, weekRange.from, weekRange.to),
    queryFn: ({ signal }) => costsApi.byBiller(companyId, weekRange.from, weekRange.to, { signal }),
    enabled: !!selectedCompanyId && activeMainTab === "billers",
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: windowData, error: windowError } = useQuery({
    queryKey: queryKeys.usageWindowSpend(companyId),
    queryFn: ({ signal }) => costsApi.windowSpend(companyId, { signal }),
    enabled: !!selectedCompanyId && activeMainTab === "providers",
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const { data: quotaData, isLoading: quotaLoading, error: quotaFetchError } = useQuery({
    queryKey: queryKeys.usageQuotaWindows(companyId),
    queryFn: ({ signal }) => costsApi.quotaWindows(companyId, { signal }),
    structuralSharing: (previous, incoming) => retainQuotaWindows(
      previous as ProviderQuotaResult[] | undefined,
      incoming as ProviderQuotaResult[],
    ),
    enabled: !!selectedCompanyId && activeMainTab === "providers",
    refetchInterval: 300_000,
    staleTime: 60_000,
  });

  const byProvider = useMemo(() => {
    const map = new Map<string, CostByProviderModel[]>();
    for (const row of providerData ?? []) {
      const rows = map.get(row.provider) ?? [];
      rows.push(row);
      map.set(row.provider, rows);
    }
    return map;
  }, [providerData]);

  const byBiller = useMemo(() => {
    const map = new Map<string, CostByBiller[]>();
    for (const row of billerData ?? []) {
      const rows = map.get(row.biller) ?? [];
      rows.push(row);
      map.set(row.biller, rows);
    }
    return map;
  }, [billerData]);

  const weekSpendByProvider = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of weekData ?? []) {
      map.set(row.provider, (map.get(row.provider) ?? 0) + row.costCents);
    }
    return map;
  }, [weekData]);

  const weekSpendByBiller = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of weekBillerData ?? []) {
      map.set(row.biller, (map.get(row.biller) ?? 0) + row.costCents);
    }
    return map;
  }, [weekBillerData]);

  const windowSpendByProvider = useMemo(() => {
    const map = new Map<string, CostWindowSpendRow[]>();
    for (const row of windowData ?? []) {
      const rows = map.get(row.provider) ?? [];
      rows.push(row);
      map.set(row.provider, rows);
    }
    return map;
  }, [windowData]);

  const quotaWindowsByProvider = useMemo(() => {
    const map = new Map<string, QuotaWindow[]>();
    for (const result of quotaData ?? []) {
      if (result.windows.length > 0) {
        map.set(result.provider, result.windows);
      }
    }
    return map;
  }, [quotaData]);

  const quotaErrorsByProvider = useMemo(() => {
    const map = new Map<string, string>();
    for (const result of quotaData ?? []) {
      if (!result.ok) map.set(result.provider, "unavailable");
    }
    if (quotaFetchError) {
      map.set("anthropic", "unavailable");
      map.set("openai", "unavailable");
    }
    return map;
  }, [quotaData, quotaFetchError]);

  const quotaSourcesByProvider = useMemo(() => {
    const map = new Map<string, string>();
    for (const result of quotaData ?? []) {
      if (typeof result.source === "string" && result.source.length > 0) {
        map.set(result.provider, result.source);
      }
    }
    return map;
  }, [quotaData]);

  const deficitNotchByProvider = useMemo(() => {
    const map = new Map<string, boolean>();
    if (preset !== "mtd") return map;
    const budget = costSummary?.budgetCents ?? 0;
    if (budget <= 0) return map;
    const now = new Date();
    const daysElapsed = now.getUTCDate();
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    for (const [providerKey, rows] of byProvider) {
      const providerCostCents = rows.reduce((sum, row) => sum + row.costCents, 0);
      const burnRate = providerCostCents / Math.max(daysElapsed, 1);
      map.set(providerKey, providerCostCents + burnRate * (daysInMonth - daysElapsed) > budget);
    }
    return map;
  }, [preset, costSummary?.budgetCents, byProvider]);

  const providers = useMemo(() => Array.from(byProvider.keys()), [byProvider]);
  const billers = useMemo(() => Array.from(byBiller.keys()), [byBiller]);

  const effectiveProvider =
    activeProvider === "all" || providers.includes(activeProvider) ? activeProvider : "all";
  useEffect(() => {
    if (effectiveProvider !== activeProvider) setActiveProvider("all");
  }, [effectiveProvider, activeProvider]);

  const effectiveBiller =
    activeBiller === "all" || billers.includes(activeBiller) ? activeBiller : "all";
  useEffect(() => {
    if (effectiveBiller !== activeBiller) setActiveBiller("all");
  }, [effectiveBiller, activeBiller]);

  const providerTabItems = useMemo(() => {
    const providerKeys = Array.from(byProvider.keys());
    const allTokens = providerKeys.reduce(
      (sum, provider) => sum + (byProvider.get(provider)?.reduce((acc, row) => acc + row.inputTokens + row.cachedInputTokens + row.outputTokens, 0) ?? 0),
      0,
    );
    const allCents = providerKeys.reduce(
      (sum, provider) => sum + (byProvider.get(provider)?.reduce((acc, row) => acc + row.costCents, 0) ?? 0),
      0,
    );
    return [
      {
        value: "all",
        label: (
          <span className="flex items-center gap-1.5">
            <span>All providers</span>
            {providerKeys.length > 0 ? (
              <>
                <span className="font-mono text-xs text-muted-foreground">{formatTokens(allTokens)}</span>
                <span className="text-xs text-muted-foreground">{formatCents(allCents)}</span>
              </>
            ) : null}
          </span>
        ),
      },
      ...providerKeys.map((provider) => ({
        value: provider,
        label: <ProviderTabLabel provider={provider} rows={byProvider.get(provider) ?? []} />,
      })),
    ];
  }, [byProvider]);

  const billerTabItems = useMemo(() => {
    const billerKeys = Array.from(byBiller.keys());
    const allTokens = billerKeys.reduce(
      (sum, biller) => sum + (byBiller.get(biller)?.reduce((acc, row) => acc + row.inputTokens + row.cachedInputTokens + row.outputTokens, 0) ?? 0),
      0,
    );
    const allCents = billerKeys.reduce(
      (sum, biller) => sum + (byBiller.get(biller)?.reduce((acc, row) => acc + row.costCents, 0) ?? 0),
      0,
    );
    return [
      {
        value: "all",
        label: (
          <span className="flex items-center gap-1.5">
            <span>All billers</span>
            {billerKeys.length > 0 ? (
              <>
                <span className="font-mono text-xs text-muted-foreground">{formatTokens(allTokens)}</span>
                <span className="text-xs text-muted-foreground">{formatCents(allCents)}</span>
              </>
            ) : null}
          </span>
        ),
      },
      ...billerKeys.map((biller) => ({
        value: biller,
        label: <BillerTabLabel biller={biller} rows={byBiller.get(biller) ?? []} />,
      })),
    ];
  }, [byBiller]);

  const topFinanceEvents = (financeBreakdown?.events ?? []) as FinanceEvent[];
  const budgetPolicies = budgetData?.policies ?? [];
  const activeBudgetIncidents = budgetData?.activeIncidents ?? [];
  const budgetPoliciesByScope = useMemo(() => ({
    company: budgetPolicies.filter((policy) => policy.scopeType === "company"),
    agent: budgetPolicies.filter((policy) => policy.scopeType === "agent"),
    project: budgetPolicies.filter((policy) => policy.scopeType === "project"),
  }), [budgetPolicies]);
  const budgetPolicyById = useMemo(
    () => new Map(budgetPolicies.map((policy) => [policy.policyId, policy])),
    [budgetPolicies],
  );

  const showCustomPrompt = preset === "custom" && !customReady;
  const pageContentGateEnabled =
    !selectedCompanyId ||
    (activeMainTab !== "decisions" && activeMainTab !== "fast-responses");
  const pageContentReady =
    !selectedCompanyId ||
    (activeMainTab === "budgets"
      ? !budgetLoading
      : activeMainTab === "overview"
        ? showCustomPrompt || (!costSummaryLoading && !costOverviewLoading)
        : activeMainTab === "efficiency"
          ? showCustomPrompt || !efficiency.isLoading
        : activeMainTab === "finance"
          ? showCustomPrompt || (!financeSummaryLoading && !financeBreakdownLoading)
          : activeMainTab === "providers"
            ? showCustomPrompt || (!costSummaryLoading && !providerLoading)
            : activeMainTab === "billers"
              ? showCustomPrompt || (!costSummaryLoading && !billerLoading)
              : false);
  usePageContentReady(pageContentReady, null, { enabled: pageContentGateEnabled });

  const isUpdatingPeriod =
    showSummaryChrome &&
    customReady &&
    (subscriptionsPlaceholder ||
      costSummaryPlaceholder ||
      financeSummaryPlaceholder ||
      (activeMainTab === "overview" &&
        (costOverviewPlaceholder || userSpendPlaceholder || (expandedAgents.size > 0 && agentModelPlaceholder))) ||
      (activeMainTab === "efficiency" && efficiency.isPlaceholderData) ||
      (activeMainTab === "finance" && financeBreakdownPlaceholder) ||
      (activeMainTab === "providers" && providerPlaceholder) ||
      (activeMainTab === "billers" && (providerPlaceholder || billerPlaceholder)));

  if (!selectedCompanyId) {
    return <EmptyState icon={DollarSign} message="Select an organization to view costs." />;
  }

  const showOverviewLoading = (costSummaryLoading || costOverviewLoading) && customReady;
  const overviewError = Boolean((!costSummary && costSummaryError) || (!costOverview && costOverviewError));
  const hasStaleSpendError = Boolean(
    (costSummary && costSummaryError) ||
    (activeMainTab === "overview" && costOverview && costOverviewError) ||
    (activeMainTab === "overview" && expandedAgents.size > 0 && agentModelList && agentModelError),
  );
  const hasStaleFinanceError = Boolean(
    (financeSummary && financeSummaryError) ||
    (activeMainTab === "finance" && financeBreakdown && financeBreakdownError),
  );
  return (
    <div className="min-w-0 max-w-full space-y-6">
      {scopedAgentError && (
        <p role="alert" className="text-sm text-destructive">Could not load agent details. Totals below show recorded organization costs.</p>
      )}
      {museUsageUnavailable && (
        <p role="status" className="text-sm text-muted-foreground">
          {scopedAgent.name}'s Muse activity has no reported usage or cost. Totals below show recorded organization charges only. Paperclip cannot enforce a Muse spend ceiling.
        </p>
      )}
      {showSummaryChrome ? (
        <div className="space-y-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div>
              {embedded ? (
                <h2 className="text-lg font-semibold text-foreground">Costs</h2>
              ) : (
                <h1 className="text-3xl font-semibold tracking-tight">Costs</h1>
              )}
            </div>

            <div data-canonical-toolbar="cost-range" role="toolbar" aria-label="Cost date range" className="flex flex-wrap items-center gap-2">
              {PRESET_KEYS.map((key) => (
                <Button
                  key={key}
                  variant={preset === key ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() => setPreset(key)}
                  aria-pressed={preset === key}
                >
                  {PRESET_LABELS[key]}
                </Button>
              ))}
            </div>
          </div>

          {preset === "custom" ? (
            <div data-canonical-toolbar="cost-dates" className="flex flex-wrap items-center gap-2 border border-border p-3">
              <input
                type="date"
                value={customFrom}
                onChange={(event) => setCustomFrom(event.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
              />
              <span className="text-sm text-muted-foreground">to</span>
              <input
                type="date"
                value={customTo}
                onChange={(event) => setCustomTo(event.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
              />
            </div>
          ) : null}

          {financeSummary?.currencies?.some((row) => row.currency !== "USD") && (
            <p role="status" className="text-sm text-muted-foreground">
              Finance headline totals are USD only. Other currencies are listed separately; no exchange-rate conversion is applied.
            </p>
          )}
          {isUpdatingPeriod && (
            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
              Updating figures for the selected period — showing previous period while loading…
            </p>
          )}
          <div
            aria-busy={isUpdatingPeriod}
            className={cn("grid gap-3 sm:grid-cols-2 xl:grid-cols-5 transition-opacity", isUpdatingPeriod && "opacity-70")}
          >
            <MetricTile
              label="API spend"
              value={subscriptions ? subscriptions.api.unpricedEventCount === subscriptions.api.eventCount && subscriptions.api.eventCount > 0 ? "—" : formatCents(Number(subscriptions.api.costCents)) : "—"}
              subtitle={subscriptions ? <div className="space-y-1">
                <CostEstimateLabel eventCount={subscriptions.api.eventCount} estimatedEventCount={subscriptions.api.estimatedEventCount} />
                <div><SubscriptionTokenUsage usage={subscriptions.api} /></div>
              </div> : subscriptionError ? "API usage is unavailable" : "API usage is loading"}
              icon={DollarSign}
            />
            <SubscriptionCostCard key={companyId} companyId={companyId} report={subscriptions} error={subscriptionError} onChanged={invalidateSubscriptions} />
            <MetricTile
              label="Budget"
              value={activeBudgetIncidents.length > 0 ? String(activeBudgetIncidents.length) : (
                costSummary?.budgetCents && costSummary.budgetCents > 0
                  ? preset === "mtd" ? `${costSummary.utilizationPercent}%` : formatCents(costSummary.budgetCents)
                  : "Open"
              )}
              subtitle={
                activeBudgetIncidents.length > 0
                  ? `${budgetData?.pausedAgentCount ?? 0} agents paused · ${budgetData?.pausedProjectCount ?? 0} projects paused`
                  : costSummary?.budgetCents && costSummary.budgetCents > 0
                    ? preset === "mtd" ? `${formatCents(costSummary.spendCents)} of ${formatCents(costSummary.budgetCents)} this month` : "Monthly limit"
                    : "No monthly cap configured"
              }
              icon={Coins}
            />
            <MetricTile
              label="Recorded charges"
              value={financeSummary ? formatCents(financeSummary.netCents) : "—"}
              subtitle={financeSummary ? (
                <>
                  <span className="block whitespace-nowrap">{formatCents(financeSummary.debitCents)} debits</span>
                  <span className="block whitespace-nowrap">{formatCents(financeSummary.creditCents)} credits</span>
                </>
              ) : "Financial data unavailable"}
              icon={ReceiptText}
            />
            <MetricTile
              label="Finance events"
              value={financeSummary ? String(financeSummary.eventCount) : "—"}
              subtitle={financeSummary ? `${formatCents(financeSummary.estimatedDebitCents)} estimated in range` : "Financial data unavailable"}
              icon={ArrowUpRight}
            />
          </div>
          {subscriptions && Number(subscriptions.subscription.costCents) > 0 && <p className="text-sm text-muted-foreground">Subscription accounts also have {formatCents(Number(subscriptions.subscription.costCents))} in recorded usage charges for this period, separate from monthly fees.</p>}
          {subscriptions && subscriptions.unknown.eventCount > 0 && <p className="text-sm text-muted-foreground">Other billing usage: {formatTokens(subscriptions.unknown.inputTokens + subscriptions.unknown.cachedInputTokens + subscriptions.unknown.outputTokens)} tokens{Number(subscriptions.unknown.costCents) > 0 ? ` · ${formatCents(Number(subscriptions.unknown.costCents))} in recorded charges` : ""}, included in the inference ledger.</p>}
          {subscriptionError && subscriptions && <p role="status" className="text-sm text-muted-foreground">Showing the last loaded API and subscription usage. Updates will resume automatically.</p>}
          {discoverSubscriptions.error && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <p>Connected accounts could not be checked. Existing subscription estimates are still shown.</p>
            {subscriptions?.canRefresh && <Button variant="outline" size="sm" disabled={discoverSubscriptions.isPending}
              onClick={() => {
                subscriptionRefreshCooldownByCompany.set(companyId, Date.now());
                discoverSubscriptions.mutate({ id: companyId, manual: true });
              }}>Retry account check</Button>}
          </div>}
          {activeMainTab === "overview" && costSummary && (costSummary.unpricedEventCount > 0 || costSummary.pendingRunCount > 0 || (costSummary.unknownBillingEventCount ?? 0) > 0) && (
            <CostDataQualityNotice key={`${companyId}:${reportQueryFrom}:${reportQueryTo}`} companyId={companyId}
              from={from || undefined} to={to || undefined} reportKey={queryKeys.costs(companyId, reportQueryFrom, reportQueryTo)}
              unpricedCount={costSummary.unpricedEventCount} pendingCount={costSummary.pendingRunCount}
              unknownBillingCount={costSummary.unknownBillingEventCount ?? 0} />
          )}
        </div>
      ) : null}

      {budgetError && !budgetData ? (
        <p role="status" className="text-sm text-muted-foreground">
          Budget data could not be loaded. Please try again shortly.
        </p>
      ) : null}
      {(hasStaleSpendError || hasStaleFinanceError || (budgetData && budgetError) || providerError || billerError || weekError || weekBillerError || windowError) ? (
        <p role="status" className="text-sm text-muted-foreground">
          Showing the last loaded data. Updates will resume automatically.
        </p>
      ) : null}

      {incidentMutation.error && <p role="alert" className="text-sm text-destructive">Could not update the budget. Check any pending runs or unpriced usage shown on this page, then try again.</p>}
      <Tabs className="min-w-0 max-w-full" value={activeMainTab} onValueChange={(value) => { setMainTab(value as typeof mainTab); setSearchParams(current => { const next = new URLSearchParams(current); next.set("tab", value); return next; }, { replace: true }); }}>
        {!lockTab ? (
          <div className="max-w-full overflow-x-auto pb-2">
            <TabsList variant="line" className="justify-start">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="efficiency">Efficiency</TabsTrigger>
              {!hideBudgetsTab ? <TabsTrigger value="budgets">Budgets</TabsTrigger> : null}
              <TabsTrigger value="providers">Providers</TabsTrigger>
              <TabsTrigger value="billers">Billers</TabsTrigger>
              <TabsTrigger value="finance">Finance</TabsTrigger>
              <TabsTrigger value="decisions">Decisions</TabsTrigger>
              {!hideFastResponsesTab ? <TabsTrigger value="fast-responses">Fast responses</TabsTrigger> : null}
            </TabsList>
          </div>
        ) : null}

        {!hideFastResponsesTab ? <TabsContent value="fast-responses" className="mt-4 min-w-0 max-w-full">{showCustomPrompt ? <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p> : <FastResponseHistory companyId={companyId} from={from} to={to} />}</TabsContent> : null}
        <TabsContent value="decisions" className="mt-4 min-w-0 max-w-full">{showCustomPrompt ? <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p> : <DecisionHistory companyId={companyId} from={from} to={to} />}</TabsContent>
        <TabsContent value="efficiency" aria-busy={efficiency.isFetching} className="mt-4 min-w-0 max-w-full">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : efficiency.isLoading ? (
            <PageSkeleton variant="costs" />
          ) : (
            <div className="space-y-3">
              {efficiency.error && (
                <p role="alert" className="text-sm text-destructive">
                  {efficiencyData ? "Refresh failed. Showing the last loaded report." : "Could not load run efficiency."}{" "}
                  <button type="button" className="underline" onClick={() => void efficiency.refetch()}>Try again</button>
                </p>
              )}
              {efficiencyData && (
                <RunEfficiency key={JSON.stringify([companyId, reportQueryFrom, reportQueryTo])} groups={efficiencyData} />
              )}
            </div>
          )}
        </TabsContent>
        <TabsContent value="overview" className="mt-4 min-w-0 max-w-full space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : showOverviewLoading ? (
            <PageSkeleton variant="costs" />
          ) : overviewError ? (
            <p className="text-sm text-destructive">Cost data could not be loaded. Please try again shortly.</p>
          ) : (
            <>
              <div className="grid min-w-0 gap-4 xl:grid-cols-(--gtc-32)">
                <div className="min-w-0 max-w-full space-y-4">
                  <Card className="gap-3 py-4">
                    <CardHeader className="gap-0 px-5">
                      <CardTitle className="text-base">By agent</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 px-5">
                      {(costOverview?.byAgent.length ?? 0) === 0 ? (
                        <p className="text-sm text-muted-foreground">No cost events yet.</p>
                      ) : (
                        costOverview?.byAgent.map((row) => {
                          const modelRows = agentModelRows.get(row.agentId) ?? [];
                          const isExpanded = expandedAgents.has(row.agentId);
                          const hasBreakdown = row.eventCount > 0 || modelRows.length > 0;
                          return (
                            <div key={row.agentId ?? "services"} role="group" aria-label={`${row.agentName ?? row.agentId ?? "Paperclip services"} costs`} className="border border-border px-4 py-3">
                              <div
                                className={cn("flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", hasBreakdown ? "cursor-pointer select-none" : "")}
                                onClick={() => hasBreakdown && toggleAgent(row.agentId)}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  {hasBreakdown ? (
                                    isExpanded
                                      ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                                      : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                                  ) : (
                                    <span className="h-3 w-3 shrink-0" />
                                  )}
                                  {row.agentId ? <AgentIdentity agent={{ id: row.agentId, name: row.agentName ?? row.agentId, appearance: row.agentAppearance }} size="sm" /> : <span className="font-medium">Paperclip services</span>}
                                  {row.agentStatus === "terminated" ? <StatusBadge status="terminated" /> : null}
                                </div>
                                <div className="text-right text-sm tabular-nums">
                                  <CostAmount costCents={row.costCents} eventCount={row.eventCount} estimatedEventCount={row.estimatedEventCount} />
                                  <div className="text-xs text-muted-foreground">
                                    in {formatTokens(row.inputTokens + row.cachedInputTokens)} ({formatTokens(row.cachedInputTokens)} cached) · out {formatTokens(row.outputTokens)}
                                  </div>
                                  {(row.apiRunCount > 0 || row.subscriptionRunCount > 0) ? (
                                    <div className="text-xs text-muted-foreground">
                                      {"runs: "}
                                      {row.apiRunCount > 0 ? `${row.apiRunCount} api` : "0 api"}
                                      {" · "}
                                      {row.subscriptionRunCount > 0
                                        ? `${row.subscriptionRunCount} sub`
                                        : "0 sub"}
                                    </div>
                                  ) : null}
                                </div>
                              </div>

                              {isExpanded && modelRows.length > 0 ? (
                                <div className="mt-3 space-y-2 border-l border-border pl-4">
                                  {agentModelError ? (
                                    <p role="status" className="text-xs text-muted-foreground">
                                      Model breakdown could not be refreshed. Showing the last loaded data.
                                    </p>
                                  ) : null}
                                  {modelRows.map((modelRow) => {
                                    const sharePct = row.costCents > 0 ? Math.round((modelRow.costCents / row.costCents) * 100) : 0;
                                    return (
                                      <div
                                        key={`${modelRow.provider}:${modelRow.model}:${modelRow.billingType}`}
                                        className="flex flex-col gap-2 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                                      >
                                        <div className="min-w-0">
                                          <div className="truncate font-medium text-foreground">
                                            {providerDisplayName(modelRow.provider)}
                                            <span className="mx-1 text-border">/</span>
                                            <span className="font-mono">{modelRow.model}</span>
                                          </div>
                                          <div className="truncate text-muted-foreground">
                                            {providerDisplayName(modelRow.biller)} · {billingTypeDisplayName(modelRow.billingType)}
                                          </div>
                                        </div>
                                        <div className="text-right tabular-nums">
                                          <CostAmount
                                            costCents={modelRow.costCents}
                                            eventCount={modelRow.eventCount}
                                            estimatedEventCount={modelRow.estimatedEventCount}
                                            suffix={<span className="ml-1 font-normal text-muted-foreground">({sharePct}%)</span>}
                                          />
                                          <div className="text-muted-foreground">
                                            {formatTokens(modelRow.inputTokens + modelRow.cachedInputTokens + modelRow.outputTokens)} tok
                                          </div>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : isExpanded && (agentModelLoading || agentModelFetching) ? (
                                <div className="mt-3 border-l border-border pl-4 text-xs text-muted-foreground">
                                  Loading model breakdown…
                                </div>
                              ) : isExpanded && agentModelError ? (
                                <p role="alert" className="mt-3 border-l border-border pl-4 text-xs text-destructive">
                                  Model breakdown could not be loaded. Please try again shortly.
                                </p>
                              ) : null}
                            </div>
                          );
                        })
                      )}
                    </CardContent>
                  </Card>
                  {userSpendError && (
                    <p role="status" className="text-sm text-muted-foreground">
                      {userSpendData ? "User costs could not be refreshed. Showing the last loaded data." : "User costs could not be loaded. Please try again shortly."}
                    </p>
                  )}
                  {userSpendData && <CostByUserTable report={userSpendData} />}
                </div>

                <div className="min-w-0 max-w-full space-y-4">
                  <Card className="gap-3 py-4">
                    <CardHeader className="gap-0 px-5">
                      <CardTitle className="text-base">By project</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 px-5">
                      {(costOverview?.byProject.length ?? 0) === 0 ? (
                        <p className="text-sm text-muted-foreground">No project-attributed run costs yet.</p>
                      ) : (
                        costOverview?.byProject.map((row, index) => (
                          <div
                            key={row.projectId ?? `unattributed-${index}`}
                            className="flex items-center justify-between gap-3 border border-border px-3 py-2 text-sm"
                          >
                            <span className="truncate">{row.projectName ?? row.projectId ?? "Unattributed"}</span>
                            <CostAmount costCents={row.costCents} eventCount={row.eventCount} estimatedEventCount={row.estimatedEventCount} />
                          </div>
                        ))
                      )}
                    </CardContent>
                  </Card>

                </div>
              </div>

              {activeBudgetIncidents.length > 0 ? (
                <div className="space-y-3">
                  {policyMutation.error && (
                    <p role="alert" className="text-sm text-destructive">
                      Could not update the budget policy. Review your settings and try again.
                    </p>
                  )}
                  <div className="grid gap-4 xl:grid-cols-2">
                  {activeBudgetIncidents.slice(0, 2).map((incident) => {
                    const matchedPolicy = budgetPolicyById.get(incident.policyId) ?? null;
                    return (
                    <BudgetIncidentCard
                      key={incident.id}
                      incident={incident}
                      policy={matchedPolicy}
                      isMutating={incidentMutation.isPending || policyMutation.isPending}
                      onAllowUnpricedUsage={matchedPolicy ? () =>
                        policyMutation.mutate({
                          summary: matchedPolicy,
                          changes: { unpricedUsagePolicy: "allow" },
                        }) : undefined}
                      onKeepPaused={() => incidentMutation.mutate({ incidentId: incident.id, action: "keep_paused" })}
                      onRaiseAndResume={(amount) =>
                        incidentMutation.mutate({
                          incidentId: incident.id,
                          action: "raise_budget_and_resume",
                          amount,
                        })}
                    />
                    );
                  })}
                  </div>
                </div>
              ) : null}

              {financeSummary ? (
                <FinanceSummaryCard
                  debitCents={financeSummary.debitCents}
                  creditCents={financeSummary.creditCents}
                  netCents={financeSummary.netCents}
                  estimatedDebitCents={financeSummary.estimatedDebitCents}
                  eventCount={financeSummary.eventCount}
                />
              ) : (
                <p role="status" className="text-sm text-muted-foreground">
                  {financeSummaryLoading ? "Loading financial events…" : "Financial events could not be loaded. Please try again shortly."}
                </p>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="budgets" className="mt-4 min-w-0 max-w-full space-y-4">
          {policyMutation.error && <p role="alert" className="text-sm text-destructive">Could not update the budget policy. Review your settings and try again.</p>}
          {budgetLoading ? (
            <PageSkeleton variant="costs" />
          ) : budgetError && !budgetData ? null : (
            <>
              <Card className="border-border/70 bg-(image:--gradient-extract-2)">
                <CardHeader className="px-5 pt-5 pb-3">
                  <CardTitle className="text-base">Budget control plane</CardTitle>
                  <CardDescription>
                    Hard-stop spend limits for agents and projects. Provider subscription quota stays separate and appears under Providers.
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3 px-5 pb-5 pt-0 md:grid-cols-4">
                  <MetricTile
                    label="Active incidents"
                    value={String(activeBudgetIncidents.length)}
                    subtitle="Open soft or hard threshold crossings"
                    icon={ReceiptText}
                  />
                  <MetricTile
                    label="Pending approvals"
                    value={String(budgetData?.pendingApprovalCount ?? 0)}
                    subtitle="Budget overrides awaiting review"
                    icon={ArrowUpRight}
                  />
                  <MetricTile
                    label="Paused agents"
                    value={String(budgetData?.pausedAgentCount ?? 0)}
                    subtitle="Agent heartbeats blocked by budget"
                    icon={Coins}
                  />
                  <MetricTile
                    label="Paused projects"
                    value={String(budgetData?.pausedProjectCount ?? 0)}
                    subtitle="Project execution blocked by budget"
                    icon={DollarSign}
                  />
                </CardContent>
              </Card>

              {activeBudgetIncidents.length > 0 ? (
                <div className="space-y-3">
                  <div>
                    <h2 className="text-lg font-semibold">Active incidents</h2>
                    <p className="text-sm text-muted-foreground">
                      Raise the budget or keep a hard stop paused. Dismiss a warning when no action is needed.
                    </p>
                  </div>
                  <div className="grid gap-4 xl:grid-cols-2">
                    {activeBudgetIncidents.map((incident) => {
                      const matchedPolicy = budgetPolicyById.get(incident.policyId) ?? null;
                      return (
                      <BudgetIncidentCard
                        key={incident.id}
                        incident={incident}
                        policy={matchedPolicy}
                        isMutating={incidentMutation.isPending || policyMutation.isPending}
                        onAllowUnpricedUsage={matchedPolicy ? () =>
                          policyMutation.mutate({
                            summary: matchedPolicy,
                            changes: { unpricedUsagePolicy: "allow" },
                          }) : undefined}
                        onKeepPaused={() => incidentMutation.mutate({ incidentId: incident.id, action: "keep_paused" })}
                        onRaiseAndResume={(amount) =>
                          incidentMutation.mutate({
                            incidentId: incident.id,
                            action: "raise_budget_and_resume",
                            amount,
                          })}
                      />
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="space-y-5">
                {(["company", "agent", "project"] as const).map((scopeType) => {
                  const savedRows = budgetPoliciesByScope[scopeType];
                  const hasCompanyRunCap =
                    scopeType === "company" && savedRows.some((p) => p.metric === "attempted_runs");
                  const unsavedCompanyRunCap: BudgetPolicySummary[] =
                    scopeType === "company" && !hasCompanyRunCap && companyId
                      ? [
                          {
                            policyId: `unsaved-attempted-runs-${companyId}`,
                            companyId,
                            scopeType: "company",
                            scopeId: companyId,
                            scopeName: selectedCompany?.name ?? "Organization",
                            metric: "attempted_runs",
                            windowKind: "rolling_72h",
                            amount: 0,
                            observedAmount: 0,
                            observedAmountExact: "0.0000000",
                            unpricedEventCount: 0,
                            pendingRunCount: 0,
                            remainingAmount: 0,
                            utilizationPercent: 0,
                            warnPercent: 80,
                            hardStopEnabled: true,
                            unpricedUsagePolicy: "block",
                            notifyEnabled: true,
                            isActive: false,
                            status: "ok",
                            paused: selectedCompany?.status === "paused",
                            pauseReason: selectedCompany?.pauseReason ?? null,
                            windowStart: new Date(Date.now() - 72 * 60 * 60 * 1000),
                            windowEnd: new Date(),
                          },
                        ]
                      : [];
                  const rows = [...savedRows, ...unsavedCompanyRunCap];
                  if (rows.length === 0) return null;
                  return (
                    <section key={scopeType} className="space-y-3">
                      <div>
                        <h2 className="text-lg font-semibold capitalize">{scopeType === "company" ? "organization" : scopeType} budgets</h2>
                        <p className="text-sm text-muted-foreground">
                          {scopeType === "company"
                            ? "Organization-wide spend and pre-lease attempted-run cap policies."
                            : scopeType === "agent"
                              ? "Recurring monthly spend policies for individual agents."
                              : "Lifetime spend policies for execution-bound projects."}
                        </p>
                      </div>
                      <div className="grid gap-4 xl:grid-cols-2">
                        {rows.map((summary) => (
                          <BudgetPolicyCard
                            key={summary.policyId}
                            summary={summary}
                            onWindowKindChange={
                              summary.metric === "attempted_runs"
                                ? (windowKind) => policyMutation.mutate({ summary, changes: { amount: summary.amount, windowKind } })
                                : undefined
                            }
                            onReservationChange={(reservationCents) => policyMutation.mutate({ summary, changes: { reservationCents } })}
                            onUnpricedUsagePolicyChange={(unpricedUsagePolicy) => policyMutation.mutate({ summary, changes: { unpricedUsagePolicy } })}
                            isSaving={policyMutation.isPending}
                            onSave={(amount) =>
                              policyMutation.mutate({ summary, changes: { amount } })}
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}

                {budgetPolicies.length === 0 ? (
                  <Card>
                    <CardContent className="px-5 py-8 text-sm text-muted-foreground">
                      No budget policies yet. Set agent and project budgets from their detail pages, or use the existing organization monthly budget control.
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="providers" className="mt-4 min-w-0 max-w-full space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : (
            <>
              <Tabs className="min-w-0 max-w-full" value={effectiveProvider} onValueChange={setActiveProvider}>
                <PageTabBar items={providerTabItems} value={effectiveProvider} onValueChange={setActiveProvider} />

                <TabsContent value="all" className="mt-4">
                  {providers.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No cost events in this period.</p>
                  ) : (
                    <div className="grid gap-4 md:grid-cols-2">
                      {providers.map((provider) => (
                        <ProviderQuotaCard
                          key={provider}
                          provider={provider}
                          rows={byProvider.get(provider) ?? []}
                          budgetMonthlyCents={costSummary?.budgetCents ?? 0}
                          showBudgetUtilization={preset === "mtd"}
                          totalCompanySpendCents={costSummary?.spendCents ?? 0}
                          weekSpendCents={weekSpendByProvider.get(provider) ?? 0}
                          windowRows={windowSpendByProvider.get(provider) ?? []}
                          showDeficitNotch={deficitNotchByProvider.get(provider) ?? false}
                          quotaAccounts={quotaData?.filter(account => account.provider === provider)}
                      quotaRequestFailed={Boolean(quotaFetchError)}
                      quotaWindows={quotaWindowsByProvider.get(provider) ?? []}
                          quotaError={quotaErrorsByProvider.get(provider) ?? null}
                          quotaSource={quotaSourcesByProvider.get(provider) ?? null}
                          quotaLoading={quotaLoading}
                        />
                      ))}
                    </div>
                  )}
                </TabsContent>

                {providers.map((provider) => (
                  <TabsContent key={provider} value={provider} className="mt-4">
                    <ProviderQuotaCard
                      provider={provider}
                      rows={byProvider.get(provider) ?? []}
                      budgetMonthlyCents={costSummary?.budgetCents ?? 0}
                          showBudgetUtilization={preset === "mtd"}
                      totalCompanySpendCents={costSummary?.spendCents ?? 0}
                      weekSpendCents={weekSpendByProvider.get(provider) ?? 0}
                      windowRows={windowSpendByProvider.get(provider) ?? []}
                      showDeficitNotch={deficitNotchByProvider.get(provider) ?? false}
                      quotaAccounts={quotaData?.filter(account => account.provider === provider)}
                      quotaRequestFailed={Boolean(quotaFetchError)}
                      quotaWindows={quotaWindowsByProvider.get(provider) ?? []}
                      quotaError={quotaErrorsByProvider.get(provider) ?? null}
                      quotaSource={quotaSourcesByProvider.get(provider) ?? null}
                      quotaLoading={quotaLoading}
                    />
                  </TabsContent>
                ))}
              </Tabs>
            </>
          )}
        </TabsContent>

        <TabsContent value="billers" className="mt-4 min-w-0 max-w-full space-y-4">
          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : (
            <>
              <Tabs className="min-w-0 max-w-full" value={effectiveBiller} onValueChange={setActiveBiller}>
                <PageTabBar items={billerTabItems} value={effectiveBiller} onValueChange={setActiveBiller} />

                <TabsContent value="all" className="mt-4">
                  {billers.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No billable events in this period.</p>
                  ) : (
                    <div className="grid gap-4 md:grid-cols-2">
                      {billers.map((biller) => {
                        const row = (byBiller.get(biller) ?? [])[0];
                        if (!row) return null;
                        const providerRows = (providerData ?? []).filter((entry) => entry.biller === biller);
                        return (
                          <BillerSpendCard
                            key={biller}
                            row={row}
                            weekSpendCents={weekSpendByBiller.get(biller) ?? 0}
                            budgetMonthlyCents={costSummary?.budgetCents ?? 0}
                          showBudgetUtilization={preset === "mtd"}
                            totalCompanySpendCents={costSummary?.spendCents ?? 0}
                            providerRows={providerRows}
                          />
                        );
                      })}
                    </div>
                  )}
                </TabsContent>

                {billers.map((biller) => {
                  const row = (byBiller.get(biller) ?? [])[0];
                  if (!row) return null;
                  const providerRows = (providerData ?? []).filter((entry) => entry.biller === biller);
                  return (
                    <TabsContent key={biller} value={biller} className="mt-4">
                      <BillerSpendCard
                        row={row}
                        weekSpendCents={weekSpendByBiller.get(biller) ?? 0}
                        budgetMonthlyCents={costSummary?.budgetCents ?? 0}
                          showBudgetUtilization={preset === "mtd"}
                        totalCompanySpendCents={costSummary?.spendCents ?? 0}
                        providerRows={providerRows}
                      />
                    </TabsContent>
                  );
                })}
              </Tabs>
            </>
          )}
        </TabsContent>

        <TabsContent value="finance" className="mt-4 min-w-0 max-w-full space-y-4">
          {financeSummary?.providerReportedCentsExact !== undefined && <p className="text-sm text-muted-foreground">Provider API cost reports: {formatCents(financeSummary.providerReportedCents ?? 0)}. Report totals overlap invoices and run estimates and are shown separately from recorded charges.</p>}

          {showCustomPrompt ? (
            <p className="text-sm text-muted-foreground">Select a start and end date to load data.</p>
          ) : (financeSummaryLoading || financeBreakdownLoading) && (!financeSummary || !financeBreakdown) ? (
            <PageSkeleton variant="costs" />
          ) : (!financeSummary && financeSummaryError) || (!financeBreakdown && financeBreakdownError) ? (
            <p className="text-sm text-destructive">Financial events could not be loaded. Please try again shortly.</p>
          ) : (
            <>
              <FinanceSummaryCard
                debitCents={financeSummary?.debitCents ?? 0}
                creditCents={financeSummary?.creditCents ?? 0}
                netCents={financeSummary?.netCents ?? 0}
                estimatedDebitCents={financeSummary?.estimatedDebitCents ?? 0}
                eventCount={financeSummary?.eventCount ?? 0}
              />

              <div className="grid min-w-0 gap-4 xl:grid-cols-(--gtc-33)">
                <div className="min-w-0 space-y-4">
                  <Card>
                    <CardHeader className="px-5 pt-5 pb-2">
                      <CardTitle className="text-base">By biller</CardTitle>
                      <CardDescription>Account-level financial events grouped by who charged or credited them.</CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-4 px-5 pb-5 pt-2 md:grid-cols-2">
                      {(financeBreakdown?.byBiller.length ?? 0) === 0 ? (
                        <p className="text-sm text-muted-foreground">No finance events yet.</p>
                      ) : (
                        financeBreakdown?.byBiller.map((row) => <FinanceBillerCard key={`${row.biller}:${row.currency}`} row={row} />)
                      )}
                    </CardContent>
                  </Card>
                  <FinanceTimelineCard rows={topFinanceEvents} />
                </div>

                <FinanceKindCard rows={financeBreakdown?.byKind ?? []} />
              </div>
            </>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
