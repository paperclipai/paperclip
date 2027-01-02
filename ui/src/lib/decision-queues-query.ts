import { decisionQueuesApi } from "../api/decisionQueues";
import { queryKeys } from "./queryKeys";

export const DECISION_QUEUES_LIST_STALE_TIME_MS = 30_000;

export function decisionQueuesListQueryOptions(companyId: string | null | undefined) {
  return {
    queryKey: queryKeys.decisionQueues.list(companyId ?? "__none__"),
    queryFn: () => decisionQueuesApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: DECISION_QUEUES_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  } as const;
}
