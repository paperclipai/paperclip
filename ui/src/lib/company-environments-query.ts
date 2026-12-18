import { queryOptions } from "@tanstack/react-query";
import { environmentsApi } from "@/api/environments";
import { queryKeys } from "@/lib/queryKeys";

export const COMPANY_ENVIRONMENTS_STALE_TIME_MS = 60_000;

export function companyEnvironmentsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.environments.list(companyId),
    queryFn: () => environmentsApi.list(companyId),
    staleTime: COMPANY_ENVIRONMENTS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
