import { useQuery } from "@tanstack/react-query";
import type { ProviderQuotaResult } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { Panel } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";
import { quotaUnavailableMessage, retainQuotaWindows } from "@/lib/quota-refresh";
import { formatResetShort, quotaAccountTitle, USAGE_HOT_PERCENT } from "@/lib/settings-usage";

const retainWindows = (previous: unknown, incoming: unknown) =>
  retainQuotaWindows(previous as ProviderQuotaResult[] | undefined, incoming as ProviderQuotaResult[]);

export function AccountsPanel({ companyId }: { companyId: string }) {
  const quota = useQuery({
    queryKey: queryKeys.usageQuotaWindows(companyId),
    queryFn: () => costsApi.quotaWindows(companyId),
    structuralSharing: retainWindows,
    refetchInterval: 300_000,
    staleTime: 60_000,
  });

  return (
    <Panel title="Accounts" className="bg-card" bodyClassName="border-t border-border"
      right={<span className="text-right text-xs text-muted-foreground">What is left before each reset</span>}>
      <QueryView query={quota} action="load provider quota windows">
        {(accounts) => accounts.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">No provider quota windows are available.</p>
        ) : (
          <div className="divide-y divide-border">
            {accounts.map((account, index) => (
              <div key={account.accountKey ?? `${account.provider}:${index}`} className="divide-y divide-border">
                {account.windows.map((window, windowIndex) => {
                  const title = `${quotaAccountTitle(account)} · ${window.label}`;
                  const pct = window.usedPercent == null ? null : Math.min(100, Math.max(0, Math.round(window.usedPercent)));
                  const reset = formatResetShort(window.resetsAt);
                  const usage = pct === null ? window.valueLabel ?? "Usage not reported" : `${pct}% used`;
                  return (
                    <div key={`${window.label}:${windowIndex}`} className="flex flex-col gap-2 px-4 py-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <span className="min-w-0 break-words text-sm font-medium">{title}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {usage}{reset && ` · resets ${reset}`}
                        </span>
                      </div>
                      {pct !== null && (
                        <div role="progressbar" aria-label={title} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}
                          className="h-1.5 overflow-hidden rounded-full bg-border">
                          <div data-hot={pct >= USAGE_HOT_PERCENT} className="h-full rounded-full bg-muted-foreground data-[hot=true]:bg-(--rf-held)"
                            style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </div>
                  );
                })}
                {(!account.ok || account.windows.length === 0) && (
                  <p className="px-4 py-3 text-xs text-muted-foreground">
                    {quotaAccountTitle(account)} · {account.ok ? "No quota reported." : quotaUnavailableMessage(account.windows.length > 0)}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </QueryView>
    </Panel>
  );
}
