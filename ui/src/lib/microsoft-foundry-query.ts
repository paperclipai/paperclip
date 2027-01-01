import { queryOptions } from "@tanstack/react-query";
import { microsoftFoundryApi } from "@/api/microsoft-foundry";

export const MICROSOFT_FOUNDRY_CONNECTIONS_STALE_TIME_MS = 30_000;

export function microsoftFoundryConnectionsQueryKey(companyId: string) {
  return ["microsoft-foundry", "connections", companyId] as const;
}

export function microsoftFoundryConnectionsQuery(companyId: string) {
  return queryOptions({
    queryKey: microsoftFoundryConnectionsQueryKey(companyId),
    queryFn: ({ signal }) =>
      microsoftFoundryApi.listConnections(companyId, { signal }),
    staleTime: MICROSOFT_FOUNDRY_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
