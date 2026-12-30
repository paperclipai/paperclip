import { queryOptions } from "@tanstack/react-query";
import { awsAgentCoreApi } from "@/api/aws-agentcore";

export const AWS_AGENTCORE_CONNECTIONS_STALE_TIME_MS = 30_000;

export function awsAgentCoreConnectionsQueryKey(companyId: string) {
  return ["aws-agentcore", "connections", companyId] as const;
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
