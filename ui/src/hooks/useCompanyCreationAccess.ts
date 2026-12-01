import { useQuery } from "@tanstack/react-query";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";

export function canCreateCompany(access: CurrentBoardAccess | undefined): boolean {
  return Boolean(access && (access.source === "local_implicit" || access.isInstanceAdmin));
}

export function useCompanyCreationAccess(enabled = true) {
  const access = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled,
    staleTime: 30_000,
  });
  return {
    canCreateCompany: enabled && access.isSuccess && canCreateCompany(access.data),
    isPending: access.isPending,
    error: access.error,
    isFetching: access.isFetching,
    refetch: access.refetch,
  };
}
