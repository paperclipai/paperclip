import { useEffect, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { Button } from "@/components/ui/button";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { SETTINGS_AI_ACCOUNTS_HREF } from "@/components/settings/SettingsNav";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { quotaUnavailableMessage, retainQuotaWindows } from "@/lib/quota-refresh";
import { Link } from "@/lib/router";
import {
  USAGE_HOT_PERCENT,
  describeWeekUsage,
  formatResetShort,
  hottestQuotaWindow,
  quotaAccountTitle,
  summarizeUsageByProvider,
  type ProviderWeekUsage,
} from "@/lib/settings-usage";
import { cn, formatCents, providerDisplayName, relativeTime } from "@/lib/utils";

const NO_COMPANY = "__none__";

function currentWeekRange(): { from: string; to: string } {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon, 0, 0, 0, 0);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6, 23, 59, 59, 999);
  return { from: mon.toISOString(), to: sun.toISOString() };
}

function currentMonthStart(): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
}

function Meter({ window }: { window: QuotaWindow }) {
  const reset = formatResetShort(window.resetsAt);
  if (window.usedPercent == null) {
    return (
      <div className="grid grid-cols-[minmax(4rem,8rem)_1fr_auto] items-center gap-3 text-(length:--text-compact)">
        <span className="truncate text-muted-foreground">{window.label}</span>
        <span className="text-foreground">{window.valueLabel ?? "Usage not reported"}</span>
        <span className="text-right text-muted-foreground">{reset ?? ""}</span>
      </div>
    );
  }
  const pct = Math.min(100, Math.max(0, Math.round(window.usedPercent)));
  const hot = pct >= USAGE_HOT_PERCENT;
  return (
    <div className="grid grid-cols-[minmax(4rem,8rem)_1fr_3rem_6rem] items-center gap-3 text-(length:--text-compact)">
      <span className="truncate text-muted-foreground">{window.label}</span>
      <span className="h-1.5 overflow-hidden rounded-full bg-border">
        <span
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${window.label}: ${pct}% used`}
          data-hot={hot}
          className="block h-full rounded-full bg-muted-foreground transition-[width] duration-500 data-[hot=true]:bg-(--rf-held)"
          style={{ width: `${pct}%` }}
        />
      </span>
      <span className="text-right tabular-nums text-foreground">{pct}%</span>
      <span className="whitespace-nowrap text-right text-muted-foreground" title={window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : undefined}>
        {reset ?? ""}
      </span>
    </div>
  );
}

function AccountCard({
  title,
  subtitle,
  week,
  children,
}: {
  title: string;
  subtitle?: string;
  week: ProviderWeekUsage | undefined;
  children?: ReactNode;
}) {
  return (
    <div data-slot="usage-account" className="flex flex-col gap-3 rounded-xl border border-border p-5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={cn("text-sm font-medium text-foreground", ANALYTICS_MASK_CLASS)}>{title}</span>
        {subtitle ? <span className="text-(length:--text-compact) text-muted-foreground">{subtitle}</span> : null}
        <span className="ml-auto text-(length:--text-compact) text-muted-foreground">{describeWeekUsage(week)}</span>
      </div>
      {children}
    </div>
  );
}

function QuotaAccount({ account, week }: { account: ProviderQuotaResult; week: ProviderWeekUsage | undefined }) {
  const title = quotaAccountTitle(account);
  const providerName = providerDisplayName(account.provider);
  return (
    <AccountCard title={title} subtitle={providerName !== title ? providerName : undefined} week={week}>
      {!account.ok ? (
        <p className="text-(length:--text-compact) leading-normal text-muted-foreground">
          {account.errorFamily === "credentials_unavailable" ? (
            <>
              Sign in again to see this account's limits.{" "}
              <Link to={SETTINGS_AI_ACCOUNTS_HREF} className="text-foreground underline underline-offset-2">
                Open AI accounts
              </Link>
            </>
          ) : (
            quotaUnavailableMessage(account.windows.length > 0)
          )}
        </p>
      ) : null}
      {account.windows.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          {account.windows.map((window, index) => (
            <Meter key={`${window.label}:${index}`} window={window} />
          ))}
        </div>
      ) : account.ok ? (
        <p className="text-(length:--text-compact) text-muted-foreground">This provider doesn't report limits.</p>
      ) : null}
    </AccountCard>
  );
}

export function SettingsUsage() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const companyId = selectedCompanyId ?? NO_COMPANY;
  const weekRange = useMemo(() => currentWeekRange(), []);
  const monthStart = useMemo(() => currentMonthStart(), []);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Usage" },
    ]);
  }, [setBreadcrumbs]);

  const quota = useQuery({
    queryKey: queryKeys.usageQuotaWindows(companyId),
    queryFn: () => costsApi.quotaWindows(companyId),
    structuralSharing: (previous, incoming) => retainQuotaWindows(
      previous as ProviderQuotaResult[] | undefined,
      incoming as ProviderQuotaResult[],
    ),
    enabled: !!selectedCompanyId,
    refetchInterval: 300_000,
    staleTime: 60_000,
  });
  const week = useQuery({
    queryKey: queryKeys.usageByProvider(companyId, weekRange.from, weekRange.to),
    queryFn: () => costsApi.byProvider(companyId, weekRange.from, weekRange.to),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
  const month = useQuery({
    queryKey: [...queryKeys.costs(companyId, monthStart, undefined), "summary"],
    queryFn: () => costsApi.summary(companyId, monthStart),
    enabled: !!selectedCompanyId,
    refetchInterval: 60_000,
    staleTime: 10_000,
  });

  const weekByProvider = useMemo(() => summarizeUsageByProvider(week.data), [week.data]);
  const accounts = quota.data ?? [];
  const hottest = hottestQuotaWindow(accounts);
  const providersWithQuota = new Set(accounts.map((account) => account.provider));
  const usageOnlyProviders = Array.from(weekByProvider.keys()).filter((provider) => !providersWithQuota.has(provider));
  const weekTotals = Array.from(weekByProvider.values()).reduce(
    (sum, usage) => ({ runs: sum.runs + usage.runs, tokens: sum.tokens + usage.tokens, costCents: sum.costCents + usage.costCents }),
    { runs: 0, tokens: 0, costCents: 0 },
  );
  const checkedAt = accounts
    .map((account) => account.capturedAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const checkedLabel = quota.isFetching
    ? "Checking…"
    : checkedAt
      ? `Checked ${relativeTime(checkedAt)}`
      : quota.dataUpdatedAt
        ? `Checked ${relativeTime(new Date(quota.dataUpdatedAt))}`
        : null;
  const summary = month.data;

  return (
    <SettingsPage>
      <SettingsPageHeader
        title="Usage"
        description="How much of each AI account's limits your agents have used, and what this company has spent. Limits come from each provider; runs and tokens are counted from Paperclip's own runs."
      />

      {hottest ? (
        <div
          role="status"
          data-testid="usage-hot-banner"
          className="flex items-center gap-4 rounded-xl border border-(--rf-held) bg-(--rf-held-bg) px-5 py-4"
        >
          <span className="flex flex-1 flex-col gap-1">
            <span className="text-sm text-foreground">
              {quotaAccountTitle(hottest.account)} is at {Math.round(hottest.usedPercent)}% of its {hottest.label} limit
            </span>
            <span className="text-(length:--text-compact) text-muted-foreground">
              {hottest.resetsAt
                ? `It resets ${formatResetShort(hottest.resetsAt)}. Runs on this account may wait until then.`
                : "Runs on this account may wait until the limit resets."}
            </span>
          </span>
          <Button asChild variant="outline" size="sm">
            <Link to={SETTINGS_AI_ACCOUNTS_HREF}>AI accounts</Link>
          </Button>
        </div>
      ) : null}

      <section data-slot="settings-group" className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <h2 className="flex-1 text-sm font-medium text-foreground">Accounts</h2>
          {checkedLabel ? <span className="text-(length:--text-compact) text-muted-foreground">{checkedLabel}</span> : null}
          <Button
            variant="outline"
            size="sm"
            disabled={!selectedCompanyId || quota.isFetching}
            onClick={() => void quota.refetch()}
          >
            Refresh
          </Button>
        </div>
        {quota.isLoading ? (
          <div className="rounded-xl border border-border p-5 text-sm text-muted-foreground">Loading limits…</div>
        ) : null}
        {quota.isError && accounts.length === 0 ? (
          <div className="rounded-xl border border-border p-5 text-sm text-muted-foreground">
            {quotaUnavailableMessage(false)}
          </div>
        ) : null}
        {accounts.map((account) => (
          <QuotaAccount
            key={`${account.provider}:${account.accountKey ?? ""}`}
            account={account}
            week={weekByProvider.get(account.provider)}
          />
        ))}
        {usageOnlyProviders.map((provider) => (
          <AccountCard key={provider} title={providerDisplayName(provider)} subtitle="No limits reported" week={weekByProvider.get(provider)} />
        ))}
        {!quota.isLoading && accounts.length === 0 && usageOnlyProviders.length === 0 && !quota.isError ? (
          <div className="flex items-center gap-4 rounded-xl border border-dashed border-border px-5 py-4">
            <span className="flex flex-1 flex-col gap-1">
              <span className="text-sm text-foreground">No AI accounts with limits yet</span>
              <span className="text-(length:--text-compact) text-muted-foreground">
                Connect a Claude or ChatGPT subscription and its weekly and five-hour limits show here.
              </span>
            </span>
            <Button asChild variant="outline" size="sm">
              <Link to={SETTINGS_AI_ACCOUNTS_HREF}>Add account</Link>
            </Button>
          </div>
        ) : null}
      </section>

      <SettingsGroup title="Spend" testId="usage-spend">
        <SettingsRow
          label="This week"
          description={
            weekTotals.runs > 0 || weekTotals.costCents > 0
              ? `${formatCents(weekTotals.costCents)} across ${weekTotals.runs} ${weekTotals.runs === 1 ? "run" : "runs"}.`
              : "No runs yet this week."
          }
        />
        <SettingsRow
          label="This month"
          description={
            summary
              ? summary.budgetCents > 0
                ? `${formatCents(summary.spendCents)} of a ${formatCents(summary.budgetCents)} budget (${Math.round(summary.utilizationPercent)}%).`
                : `${formatCents(summary.spendCents)} so far. No monthly budget is set.`
              : month.isError
                ? "Spend is unavailable right now."
                : "Loading…"
          }
        >
          <Button asChild variant="outline" size="sm">
            <Link to="/costs">Open costs</Link>
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
