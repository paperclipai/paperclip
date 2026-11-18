import type {
  CostSummary,
  CostDataQualityReport,
  CostByAgent,
  CostByUserReport,
  CostByProviderModel,
  CostByBiller,
  CostByAgentModel,
  CostByProject,
  CostWindowSpendRow,
  FinanceSummary,
  FinanceByBiller,
  FinanceByKind,
  FinanceEvent,
  ProviderQuotaResult,
  RunAccountingSettlementPreview,
  SettleRunAccounting,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

function dateParams(from?: string, to?: string): string {
  const params = new URLSearchParams();
  if (!from && !to) params.set("period", "all");
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export const costsApi = {
  runSettlement: (companyId: string, runId: string) =>
    api.get<RunAccountingSettlementPreview>(`/companies/${companyId}/costs/runs/${runId}/settlement`),
  settleRun: (companyId: string, runId: string, input: SettleRunAccounting) =>
    api.post<{ accounted: boolean; settledBy: "owner_estimate" | "recovered_receipt" }>(
      `/companies/${companyId}/costs/runs/${runId}/settlement`, input),
  dataQuality: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostDataQualityReport>(`/companies/${companyId}/costs/data-quality${dateParams(from, to)}`, options),
  retryAccounting: (companyId: string, runId: string) =>
    api.post<{ accounted: boolean }>(`/companies/${companyId}/costs/retry-accounting`, { runId }),
  summary: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostSummary>(`/companies/${companyId}/costs/summary${dateParams(from, to)}`, options),
  byUser: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByUserReport>(`/companies/${companyId}/costs/by-user${dateParams(from, to)}`, options),
  byAgent: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByAgent[]>(`/companies/${companyId}/costs/by-agent${dateParams(from, to)}`, options),
  byAgentModel: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByAgentModel[]>(`/companies/${companyId}/costs/by-agent-model${dateParams(from, to)}`, options),
  byProject: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByProject[]>(`/companies/${companyId}/costs/by-project${dateParams(from, to)}`, options),
  byProvider: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByProviderModel[]>(`/companies/${companyId}/costs/by-provider${dateParams(from, to)}`, options),
  byBiller: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<CostByBiller[]>(`/companies/${companyId}/costs/by-biller${dateParams(from, to)}`, options),
  financeSummary: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<FinanceSummary>(`/companies/${companyId}/costs/finance-summary${dateParams(from, to)}`, options),
  financeByBiller: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<FinanceByBiller[]>(`/companies/${companyId}/costs/finance-by-biller${dateParams(from, to)}`, options),
  financeByKind: (companyId: string, from?: string, to?: string, options?: RequestOptions) =>
    api.get<FinanceByKind[]>(`/companies/${companyId}/costs/finance-by-kind${dateParams(from, to)}`, options),
  financeEvents: (companyId: string, from?: string, to?: string, limit: number = 100, options?: RequestOptions) =>
    api.get<FinanceEvent[]>(`/companies/${companyId}/costs/finance-events${dateParamsWithLimit(from, to, limit)}`, options),
  windowSpend: (companyId: string, options?: RequestOptions) =>
    api.get<CostWindowSpendRow[]>(`/companies/${companyId}/costs/window-spend`, options),
  quotaWindows: (companyId: string, options?: RequestOptions) =>
    api.get<ProviderQuotaResult[]>(`/companies/${companyId}/costs/quota-windows`, options),
};

function dateParamsWithLimit(from?: string, to?: string, limit?: number): string {
  const params = new URLSearchParams();
  if (!from && !to) params.set("period", "all");
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (limit) params.set("limit", String(limit));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}
