import type { CreditScoreSummary, FinanceAccount, FinanceConnectionStatus, FinanceProvider, MercuryKind } from "@paperclipai/shared";
import { api } from "./client";

/** What the Mercury card's "Link from Infisical" picker shows. */
export interface FinanceInfisicalOptions {
  configured: boolean;
  setupSteps: string[];
  secrets: Array<{ externalRef: string; name: string; path: string }>;
}

/** Finance is read-only: these calls connect, sync and read. Nothing here can move money. */
export const financeApi = {
  connections: (companyId: string) =>
    api.get<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/connections`),
  /** The token is sent once; the server never returns it or the Access URL. */
  connectSimplefin: (companyId: string, setupToken: string) =>
    api.put<{ connection: FinanceConnectionStatus }>(`/companies/${companyId}/finance/simplefin`, { setupToken }),
  /** which: "work" (the default) or "personal". */
  connectMercury: (companyId: string, apiKey: string, which: MercuryKind = "work") =>
    api.put<{ connection: FinanceConnectionStatus }>(`/companies/${companyId}/finance/mercury`, { apiKey, which }),
  /** Names and paths of secrets in the instance's Infisical project. Never values. */
  mercuryInfisicalOptions: (companyId: string) =>
    api.get<FinanceInfisicalOptions>(`/companies/${companyId}/finance/mercury/infisical`),
  /** Links Mercury to a token kept in Infisical; Paperclip stores only the reference. */
  linkMercuryFromInfisical: (companyId: string, externalRef: string, which: MercuryKind = "work") =>
    api.put<{ connection: FinanceConnectionStatus }>(`/companies/${companyId}/finance/mercury/infisical`, { externalRef, which }),
  disconnect: (companyId: string, provider: FinanceProvider) =>
    api.delete<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/${provider}`),
  sync: (companyId: string, provider?: FinanceProvider) =>
    api.post<{ connections: FinanceConnectionStatus[] }>(`/companies/${companyId}/finance/sync`, provider ? { provider } : {}),
  accounts: (companyId: string) =>
    api.get<{ accounts: FinanceAccount[] }>(`/companies/${companyId}/finance/accounts`),
  creditScores: (companyId: string) =>
    api.get<CreditScoreSummary>(`/companies/${companyId}/finance/credit-scores`),
};
