import type {
  AgentUnpricedUsage,
  BudgetIncident,
  BudgetIncidentResolutionInput,
  BudgetOverview,
  BudgetPolicySummary,
  BudgetPolicyUpsertInput,
  BudgetScopeType,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export interface BudgetOverviewOptions extends RequestOptions {
  scopeType?: BudgetScopeType;
  scopeId?: string;
}

function overviewParams(options?: BudgetOverviewOptions): string {
  if (!options?.scopeType && !options?.scopeId) return "";
  const params = new URLSearchParams();
  if (options.scopeType) params.set("scopeType", options.scopeType);
  if (options.scopeId) params.set("scopeId", options.scopeId);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export const budgetsApi = {
  overview: (companyId: string, options?: BudgetOverviewOptions) =>
    api.get<BudgetOverview>(`/companies/${companyId}/budgets/overview${overviewParams(options)}`, options),
  agentUnpricedUsage: (companyId: string, agentId: string, options?: RequestOptions) =>
    api.get<AgentUnpricedUsage>(`/companies/${companyId}/budgets/agents/${encodeURIComponent(agentId)}/unpriced-usage`, options),
  upsertPolicy: (companyId: string, data: BudgetPolicyUpsertInput) =>
    api.post<BudgetPolicySummary>(`/companies/${companyId}/budgets/policies`, data),
  resolveIncident: (companyId: string, incidentId: string, data: BudgetIncidentResolutionInput) =>
    api.post<BudgetIncident>(
      `/companies/${companyId}/budget-incidents/${encodeURIComponent(incidentId)}/resolve`,
      data,
    ),
};
