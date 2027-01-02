import { secretsApi } from "../api/secrets";
import { queryKeys } from "./queryKeys";

export const COMPANY_SECRETS_STALE_TIME_MS = 60_000;

export const SECRETS_READ_QUERY_OPTIONS = {
  staleTime: 30_000,
  refetchOnWindowFocus: false,
} as const;

export function companySecretsQueryOptions(
  companyId: string | null | undefined,
  options?: { includeOrphaned?: boolean },
) {
  const includeOrphaned = options?.includeOrphaned === true;
  return {
    queryKey: companyId
      ? includeOrphaned
        ? ([...queryKeys.secrets.list(companyId), "include-orphaned"] as const)
        : queryKeys.secrets.list(companyId)
      : (["secrets", "__disabled__"] as const),
    queryFn: () =>
      includeOrphaned
        ? secretsApi.list(companyId!, { includeOrphaned: true })
        : secretsApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: COMPANY_SECRETS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function userSecretDefinitionsWithCoverageQueryOptions(
  companyId: string | null | undefined,
) {
  return {
    queryKey: companyId
      ? ([...queryKeys.secrets.userDefinitions(companyId), "with-coverage"] as const)
      : (["user-secret-definitions", "__disabled__"] as const),
    queryFn: () => secretsApi.listUserSecretDefinitions(companyId!, { includeCoverage: true }),
    enabled: Boolean(companyId),
    ...SECRETS_READ_QUERY_OPTIONS,
  };
}
