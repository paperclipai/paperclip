import { useQuery } from "@tanstack/react-query";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";

export function useWorkloadGrantEnabled() {
  const query = useQuery(experimentalSettingsQueryOptions);
  return query.data?.enableWorkloadAuthorizationGrant === true;
}
