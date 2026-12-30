import { queryOptions } from "@tanstack/react-query";
import { awsAgentCoreApi } from "@/api/aws-agentcore";
import { queryKeys } from "@/lib/queryKeys";

export const AWS_AGENTCORE_CONNECTIONS_STALE_TIME_MS = 30_000;

export function awsAgentCoreConnectionsQueryKey(companyId: string) {
  return [
    ...queryKeys.aiConnections.all(companyId),
    "aws-agentcore",
    "connections",
  ] as const;
}

export function awsAgentCoreRuntimesQueryKey(
  companyId: string,
  connectionId: string,
) {
  return [
    ...queryKeys.aiConnections.all(companyId),
    "aws-agentcore",
    "runtimes",
    connectionId,
  ] as const;
}

export function awsAgentCoreConnectionsQuery(companyId: string) {
  return queryOptions({
    queryKey: awsAgentCoreConnectionsQueryKey(companyId),
    queryFn: ({ signal }) =>
      awsAgentCoreApi.listConnections(companyId, { signal }),
    staleTime: AWS_AGENTCORE_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
