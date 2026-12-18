import { queryOptions, type QueryKey } from "@tanstack/react-query";
import { adaptersApi } from "@/api/adapters";
import * as CompanyContextModule from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";

export const ADAPTERS_LIST_STALE_TIME_MS = 5 * 60_000;

export function useOptionalSelectedCompanyId(): string | null {
  return typeof CompanyContextModule.useOptionalCompany === "function"
    ? (CompanyContextModule.useOptionalCompany()?.selectedCompanyId ?? null)
    : null;
}

export function adaptersListQueryOptions(context?: {
  companyId?: string | null;
  environmentId?: string | null;
}) {
  const companyId = context?.companyId ?? null;
  const environmentId = context?.environmentId || null;
  const queryKey: QueryKey = companyId
    ? queryKeys.adapters.availability(companyId, environmentId)
    : queryKeys.adapters.all;
  return queryOptions({
    queryKey,
    queryFn: () =>
      companyId
        ? adaptersApi.list({ companyId, environmentId })
        : adaptersApi.list(),
    staleTime: ADAPTERS_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
