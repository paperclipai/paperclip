import { useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";

/** Default-off setup gate for AWS Bedrock & AgentCore UI surfaces. */
export function useAwsAgentcoreEnabled() {
  const query = useQuery(experimentalSettingsQueryOptions);
  return {
    enabled: query.data?.enableAwsAgentcore === true,
    loaded: query.isFetched,
  };
}
