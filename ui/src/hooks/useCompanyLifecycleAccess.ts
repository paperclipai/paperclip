import { useQuery } from "@tanstack/react-query";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Client mirror of the server's `company:archive` and `company:delete` checks.
 * The server is authoritative; this only avoids offering an action that would
 * end in a permission error. Both are false while the snapshot is unknown.
 */
export function companyLifecycleAccess(
  companyId: string | null | undefined,
  boardAccess: CurrentBoardAccess | undefined,
): { canArchive: boolean; canDelete: boolean } {
  if (!companyId || !boardAccess) return { canArchive: false, canDelete: false };
  if (boardAccess.source === "local_implicit" || boardAccess.isInstanceAdmin) {
    return { canArchive: true, canDelete: true };
  }
  const role = boardAccess.memberships?.find(
    (item) => item.companyId === companyId && item.status === "active",
  )?.membershipRole;
  return { canArchive: role === "owner" || role === "admin", canDelete: role === "owner" };
}

/** `accessFor` takes the company, because the organizations list shows many at once. */
export function useCompanyLifecycleAccess() {
  const { data, isSuccess } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    staleTime: 30_000,
  });
  return {
    isKnown: isSuccess,
    accessFor: (companyId: string | null | undefined) => companyLifecycleAccess(companyId, data),
  };
}
