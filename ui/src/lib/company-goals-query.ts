import { queryOptions } from "@tanstack/react-query";
import { goalsApi } from "@/api/goals";
import { queryKeys } from "@/lib/queryKeys";

export const COMPANY_GOALS_STALE_TIME_MS = 60_000;

export function companyGoalsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.goals.list(companyId),
    queryFn: () => goalsApi.list(companyId),
    staleTime: COMPANY_GOALS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
