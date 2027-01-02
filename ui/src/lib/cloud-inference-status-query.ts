import { queryOptions } from "@tanstack/react-query";
import { cloudInferenceApi } from "@/api/cloud-inference";
import { queryKeys } from "@/lib/queryKeys";

export const CLOUD_INFERENCE_STATUS_STALE_TIME_MS = 30_000;

export function cloudInferenceStatusQueryOptions(
  companyId: string,
  options?: { staleTime?: number },
) {
  return queryOptions({
    queryKey: queryKeys.cloudInference.status(companyId),
    queryFn: () => cloudInferenceApi.getStatus(companyId),
    staleTime: options?.staleTime ?? CLOUD_INFERENCE_STATUS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
