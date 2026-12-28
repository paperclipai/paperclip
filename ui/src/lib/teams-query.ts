import { queryOptions } from "@tanstack/react-query";
import type { CurrentBoardAccess } from "@/api/access";
import { ApiError } from "@/api/client";
import { teamsApi } from "@/api/teams";
import type { TeamSummary } from "@/components/teams/types";
import { queryKeys } from "@/lib/queryKeys";

export const TEAMS_STALE_TIME_MS = 30_000;

/**
 * Shared company teams list query used across CompanyTeams and the resource
 * sharing dialogs so all readers share one cache policy and forward AbortSignal.
 */
export function teamsListQueryOptions(
  companyId: string,
  opts?: { includeArchived?: boolean; breakGlass?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.teams.list(companyId, opts),
    queryFn: ({ signal }) => teamsApi.list(companyId, { ...opts, signal }),
    staleTime: TEAMS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

/**
 * Shared team detail query with AbortSignal forwarding and non-retryable 403/404 handling.
 */
export function teamDetailQueryOptions(
  companyId: string,
  teamId: string,
  opts?: { breakGlass?: boolean },
) {
  return queryOptions({
    queryKey: queryKeys.teams.detail(companyId, teamId, opts),
    queryFn: ({ signal }) => teamsApi.get(companyId, teamId, { ...opts, signal }),
    staleTime: TEAMS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        return false;
      }
      return failureCount < 2;
    },
  });
}

export function principalTeamsQueryOptions(
  companyId: string,
  subjectType: "user" | "agent",
  subjectId: string,
) {
  return queryOptions({
    queryKey: queryKeys.teams.forPrincipal(companyId, subjectType, subjectId),
    queryFn: ({ signal }) =>
      teamsApi.list(companyId, { subjectType, subjectId, signal }),
    staleTime: TEAMS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

/** Whether the board user has company owner/admin authority (mirrors server `isCompanyAdmin`). */
export function isCompanyAdminAccess(
  access: CurrentBoardAccess | undefined,
  companyId: string,
): boolean {
  if (!access || !companyId) return false;
  if (access.source === "local_implicit" || access.isInstanceAdmin) return true;
  return (
    access.memberships?.some(
      (membership) =>
        membership.companyId === companyId &&
        membership.status === "active" &&
        (membership.membershipRole === "owner" || membership.membershipRole === "admin"),
    ) ?? false
  );
}

/**
 * Mirrors server `assertTeamGrantAllowed`: sharing a resource with a team
 * requires company admin authority or the `lead` role on that team.
 */
export function canShareWithTeam(
  team: Pick<TeamSummary, "currentActorRole">,
  isCompanyAdmin: boolean,
): boolean {
  return isCompanyAdmin || team.currentActorRole === "lead";
}
