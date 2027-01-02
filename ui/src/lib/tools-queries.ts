import { queryOptions, type QueryKey } from "@tanstack/react-query";
import { routinesApi } from "@/api/routines";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";

export const TOOL_PROFILES_STALE_TIME_MS = 30_000;
export const TOOL_APPLICATIONS_STALE_TIME_MS = 60_000;
export const TOOL_CONNECTIONS_STALE_TIME_MS = 30_000;
export const TOOL_CATALOG_STALE_TIME_MS = 60_000;
export const EFFECTIVE_AGENT_CONNECTIONS_STALE_TIME_MS = 60_000;
export const COMPANY_ROUTINES_STALE_TIME_MS = 30_000;

function matchesExactKey(key: QueryKey, expected: QueryKey): boolean {
  return key.length === expected.length && expected.every((part, index) => Object.is(part, key[index]));
}

export function isFreshOnlyToolQueryKey(key: QueryKey): boolean {
  if (typeof key[2] === "string" && matchesExactKey(key, queryKeys.tools.catalog(key[2]))) {
    return true;
  }
  if (typeof key[1] !== "string") return false;
  return (
    matchesExactKey(key, queryKeys.tools.profiles(key[1])) ||
    matchesExactKey(key, [...queryKeys.tools.profiles(key[1]), "summary"]) ||
    matchesExactKey(key, queryKeys.tools.applications(key[1])) ||
    matchesExactKey(key, queryKeys.tools.connections(key[1]))
  );
}

export function toolProfilesQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.tools.profiles(companyId),
    queryFn: ({ signal }) => toolsApi.listProfiles(companyId, { signal }),
    staleTime: TOOL_PROFILES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function toolProfileSummariesQuery(companyId: string) {
  return queryOptions({
    queryKey: [...queryKeys.tools.profiles(companyId), "summary"] as const,
    queryFn: ({ signal }) => toolsApi.listProfileSummaries(companyId, { signal }),
    staleTime: TOOL_PROFILES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function toolApplicationsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.tools.applications(companyId),
    queryFn: ({ signal }) => toolsApi.listApplications(companyId, { signal }),
    staleTime: TOOL_APPLICATIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function toolConnectionsQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.tools.connections(companyId),
    queryFn: ({ signal }) => toolsApi.listConnections(companyId, { signal }),
    staleTime: TOOL_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function toolCatalogQuery(connectionId: string) {
  return queryOptions({
    queryKey: queryKeys.tools.catalog(connectionId),
    queryFn: ({ signal }) => toolsApi.listCatalog(connectionId, { signal }),
    staleTime: TOOL_CATALOG_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function effectiveAgentConnectionsQuery(companyId: string, agentId: string) {
  return queryOptions({
    queryKey: [...queryKeys.tools.effectiveProfilesForAgent(companyId, agentId), "connections"] as const,
    queryFn: ({ signal }) => toolsApi.getEffectiveProfileConnectionsForAgent(companyId, agentId, { signal }),
    staleTime: EFFECTIVE_AGENT_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function companyRoutinesQuery(companyId: string) {
  return queryOptions({
    queryKey: queryKeys.routines.list(companyId),
    queryFn: () => routinesApi.list(companyId),
    staleTime: COMPANY_ROUTINES_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
