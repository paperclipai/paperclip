import { queryOptions } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const COMPANY_LABELS_STALE_TIME_MS = 60_000;

export function companyLabelsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.issues.labels(companyId),
    queryFn: () => issuesApi.listLabels(companyId),
    staleTime: COMPANY_LABELS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
