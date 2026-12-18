import type { QueryClient } from "@tanstack/react-query";
import { secretsApi } from "../api/secrets";
import { queryKeys } from "./queryKeys";

export const COMPANY_SECRETS_STALE_TIME_MS = 60_000;

export const SECRETS_READ_QUERY_OPTIONS = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
} as const;

export function companySecretsQueryOptions(companyId: string | null | undefined) {
  return {
    queryKey: companyId ? queryKeys.secrets.list(companyId) : (["secrets", "__disabled__"] as const),
    queryFn: () => secretsApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: COMPANY_SECRETS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function userSecretDefinitionsWithCoverageQueryOptions(
  companyId: string | null | undefined,
  queryClient: QueryClient,
) {
  return {
    queryKey: companyId
      ? queryKeys.secrets.userDefinitions(companyId)
      : (["user-secret-definitions", "__disabled__"] as const),
    queryFn: async () => {
      const definitions = await secretsApi.listUserSecretDefinitions(companyId!, { includeCoverage: true });
      for (const definition of definitions) {
        if (definition.coverage) {
          queryClient.setQueryData(
            queryKeys.secrets.userDefinitionCoverage(companyId!, definition.id),
            definition.coverage,
          );
        }
      }
      return definitions;
    },
    enabled: Boolean(companyId),
    ...SECRETS_READ_QUERY_OPTIONS,
  };
}
