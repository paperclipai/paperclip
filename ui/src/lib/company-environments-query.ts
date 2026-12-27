import { queryOptions } from "@tanstack/react-query";
import { environmentsApi } from "@/api/environments";
import { queryKeys } from "@/lib/queryKeys";

export const COMPANY_ENVIRONMENTS_STALE_TIME_MS = 60_000;

export type CompanyEnvironmentsQueryOptions = {
  enabled?: boolean;
  refetchOnWindowFocus?: boolean;
};

export function companyEnvironmentsQuery(
  companyId: string | null | undefined,
  options?: CompanyEnvironmentsQueryOptions,
) {
  return queryOptions({
    queryKey: queryKeys.environments.list(companyId ?? "__none__"),
    queryFn: () => environmentsApi.list(companyId!),
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: COMPANY_ENVIRONMENTS_STALE_TIME_MS,
    refetchOnWindowFocus: options?.refetchOnWindowFocus ?? false,
  });
}
