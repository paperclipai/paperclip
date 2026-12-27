import { queryOptions } from "@tanstack/react-query";
import { adaptersApi } from "@/api/adapters";
import { queryKeys } from "@/lib/queryKeys";

export const ADAPTERS_LIST_STALE_TIME_MS = 5 * 60_000;

export function adapterCatalogQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.adapters.all,
    queryFn: () => adaptersApi.list(),
    staleTime: ADAPTERS_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function adapterAvailabilityQueryOptions(
  companyId: string | null | undefined,
  environmentId?: string | null,
) {
  const normalizedEnvironmentId = environmentId || null;
  return queryOptions({
    queryKey: queryKeys.adapters.availability(companyId ?? null, normalizedEnvironmentId),
    queryFn: ({ signal }) =>
      adaptersApi.list(
        {
          companyId: companyId!,
          environmentId: normalizedEnvironmentId,
        },
        { signal },
      ),
  });
}
