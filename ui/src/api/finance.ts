import type { CreditScoreSummary, FinanceAccount, FinanceConnectionStatus, FinanceProvider } from "@paperclipai/shared";
import { api } from "./client";

/** Finance is read-only: these calls connect, sync and read. Nothing here can move money. */
export const financeApi = {
  connections: (companyId: string) =>
    api.get<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/connections`),
  /** The token is sent once; the server never returns it or the Access URL. */
  connectSimplefin: (companyId: string, setupToken: string) =>
    api.put<{ connection: FinanceConnectionStatus }>(`/companies/${companyId}/finance/simplefin`, { setupToken }),
  connectMercury: (companyId: string, apiKey: string) =>
    api.put<{ connection: FinanceConnectionStatus }>(`/companies/${companyId}/finance/mercury`, { apiKey }),
  disconnect: (companyId: string, provider: FinanceProvider) =>
    api.delete<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/${provider}`),
  sync: (companyId: string, provider?: FinanceProvider) =>
    api.post<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/sync`, provider ? { provider } : {}),
  accounts: (companyId: string) =>
    api.get<{ accounts: FinanceAccount[] }>(`/companies/${companyId}/finance/accounts`),
  creditScores: (companyId: string) =>
    api.get<CreditScoreSummary>(`/companies/${companyId}/finance/credit-scores`),
};
