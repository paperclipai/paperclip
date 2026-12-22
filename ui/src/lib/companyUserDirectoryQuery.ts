import { queryOptions } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";

export const COMPANY_USER_DIRECTORY_STALE_TIME_MS = 2 * 60_000;

export function companyUserDirectoryQueryOptions(
  companyId: string | null | undefined,
  options?: { enabled?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.access.companyUserDirectory(companyId ?? ""),
    queryFn: ({ signal }) => {
      if (!companyId) {
        throw new Error("companyId is required to load company user directory");
      }
      return accessApi.listUserDirectory(companyId, { signal });
    },
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: COMPANY_USER_DIRECTORY_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
