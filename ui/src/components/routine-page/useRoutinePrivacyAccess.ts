import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, RoutineDetail } from "@paperclipai/shared";
import { routinesApi } from "@/api/routines";
import { useQueryView } from "@/components/QueryView";
import type { RoutinePerson } from "@/components/routine-page/RoutinePage";
import type {
  ResourceAccessCandidate,
  ResourceAccessEntity,
  ResourceEntityType,
} from "@/components/teams/types";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import {
  agentVisibilityFromPermissions,
  canManageRoutinePrivacy,
  currentBoardAccessQueryOptions,
  isSharedAgentVisibility,
} from "@/lib/issuePrivacy";
import { queryKeys } from "@/lib/queryKeys";
import { canShareWithTeam, isCompanyAdminAccess, teamsListQueryOptions } from "@/lib/teams-query";

export interface RoutinePrivacyLoadError {
  action: string;
  error: unknown;
  retry: () => void;
  retrying: boolean;
}

export function useRoutinePrivacyAccess({
  companyId,
  routineId,
  routine,
  userId,
  shareOpen,
  allAgents,
  people,
  refreshRoutine,
  onVisibilityChanged,
  pushSuccessToast,
  toastError,
}: {
  companyId: string;
  routineId: string;
  routine: RoutineDetail | undefined;
  userId: string | null | undefined;
  shareOpen: boolean;
  allAgents: readonly Agent[];
  people: readonly RoutinePerson[];
  refreshRoutine: () => Promise<RoutineDetail>;
  onVisibilityChanged: () => void;
  pushSuccessToast: (title: string) => void;
  toastError: (title: string, error: unknown, action: string) => void;
}) {
  const queryClient = useQueryClient();
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const boardAccessQuery = useQuery(currentBoardAccessQueryOptions({ enabled: Boolean(userId) }));
  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );
  const isPrivateRoutine = routine?.visibility === "private";
  const accessMembersKey = queryKeys.routines.accessMembers(routineId);
  const accessMembersQuery = useQuery({
    queryKey: accessMembersKey,
    queryFn: ({ signal }) => routinesApi.listAccessMembers(routineId, { signal }),
    enabled: Boolean(isPrivateRoutine && typeof routinesApi.listAccessMembers === "function"),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const accessMembersView = useQueryView(accessMembersQuery);
  const teamsQueryEnabled = teamsEnabled && (shareOpen || Boolean(routine?.ownerTeamId));
  const teamsQuery = useQuery({
    ...teamsListQueryOptions(companyId),
    enabled: teamsQueryEnabled,
  });
  const teamsView = useQueryView(teamsQuery);
  const isOwnerTeamLead = useMemo(() => {
    if (!routine?.ownerTeamId) return false;
    const ownerTeam = teamsQuery.data?.teams.find((team) => team.id === routine.ownerTeamId);
    return ownerTeam?.currentActorRole === "lead";
  }, [routine?.ownerTeamId, teamsQuery.data?.teams]);
  const ownerTeamPermissionsLoading = Boolean(
    routine?.ownerTeamId &&
      teamsEnabled &&
      (teamsView.kind === "loading" || teamsView.kind === "reconnecting"),
  );
  const canManagePrivacy = useMemo(
    () => canManageRoutinePrivacy(routine, userId ?? null, boardAccessQuery.data, { isOwnerTeamLead }),
    [boardAccessQuery.data, isOwnerTeamLead, routine, userId],
  );

  const setVisibility = useMutation({
    mutationFn: (visibility: "open" | "private") => routinesApi.update(routineId, { visibility }),
    onSuccess: async (_saved, visibility) => {
      onVisibilityChanged();
      pushSuccessToast(visibility === "private" ? "Routine is now private" : "Routine is now public");
      await Promise.all([
        refreshRoutine(),
        queryClient.invalidateQueries({ queryKey: accessMembersKey }),
      ]);
    },
    onError: (error) => toastError("Couldn’t change visibility", error, "change routine visibility"),
  });

  const addAccessMember = useMutation({
    mutationFn: (payload: { subjectType: ResourceEntityType; subjectId: string }) =>
      routinesApi.addAccessMember(routineId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: accessMembersKey });
      pushSuccessToast("Access added");
    },
    onError: (error) => toastError("Couldn’t add access", error, "add routine access"),
  });

  const removeAccessMember = useMutation({
    mutationFn: (memberId: string) => routinesApi.removeAccessMember(routineId, memberId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: accessMembersKey });
      pushSuccessToast("Access removed");
    },
    onError: (error) => toastError("Couldn’t remove access", error, "remove routine access"),
  });

  const accessEntities = useMemo<ResourceAccessEntity[]>(() => {
    const items: ResourceAccessEntity[] = [];
    const seen = new Set<string>();
    const agentsById = new Map(allAgents.map((candidate) => [candidate.id, candidate]));
    const peopleById = new Map(people.map((person) => [person.id, person]));
    const teamsById = new Map((teamsQuery.data?.teams ?? []).map((team) => [team.id, team]));

    const addOwnerUser = (ownerId: string | null | undefined, ownerLabel: string) => {
      if (!ownerId || seen.has(`user:${ownerId}`)) return;
      seen.add(`user:${ownerId}`);
      const person = peopleById.get(ownerId);
      items.push({
        id: `owner:user:${ownerId}`,
        entityType: "user",
        entityId: ownerId,
        displayName: person?.name ?? "Routine owner",
        avatarUrl: person?.avatarUrl ?? null,
        isOwner: true,
        ownerLabel,
        accessLevel: "manage",
      });
    };

    const addInheritedAgent = (agentId: string | null | undefined, ownerLabel: string) => {
      if (!agentId || seen.has(`agent:${agentId}`)) return;
      seen.add(`agent:${agentId}`);
      const matchedAgent = agentsById.get(agentId);
      const fallbackName = routine?.assignee?.id === agentId ? routine.assignee.name : "Agent";
      items.push({
        id: `inherited:agent:${agentId}`,
        entityType: "agent",
        entityId: agentId,
        displayName: matchedAgent?.name ?? fallbackName,
        appearance: matchedAgent?.appearance ?? null,
        isOwner: true,
        ownerLabel,
        accessLevel: "edit",
      });
    };

    if (routine) {
      addOwnerUser(routine.responsibleUserId, "Owner");
      addOwnerUser(routine.createdByUserId, "Creator");
      if (routine.ownerTeamId && !seen.has(`team:${routine.ownerTeamId}`)) {
        seen.add(`team:${routine.ownerTeamId}`);
        const ownerTeam = teamsById.get(routine.ownerTeamId);
        items.push({
          id: `inherited:team:${routine.ownerTeamId}`,
          entityType: "team",
          entityId: routine.ownerTeamId,
          displayName: ownerTeam?.name ?? "Owner team",
          memberCount: ownerTeam ? ownerTeam.humanCount + ownerTeam.agentCount : undefined,
          isLowTrustPod: ownerTeam?.isLowTrustPod,
          isOwner: true,
          ownerLabel: "Owner team",
          accessLevel: "manage",
        });
      }
      addInheritedAgent(routine.assigneeAgentId, "Assigned agent");
      addInheritedAgent(routine.createdByAgentId, "Creator");
    }

    for (const member of accessMembersQuery.data ?? []) {
      const key = `${member.subjectType}:${member.subjectId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const matchedAgent = member.subjectType === "agent" ? agentsById.get(member.subjectId) : undefined;
      const matchedPerson = member.subjectType === "user" ? peopleById.get(member.subjectId) : undefined;
      items.push({
        id: member.id,
        entityType: member.subjectType,
        entityId: member.subjectId,
        displayName: member.displayName || matchedAgent?.name || matchedPerson?.name || "Unknown",
        avatarUrl: member.avatarUrl ?? matchedPerson?.avatarUrl ?? null,
        appearance: matchedAgent?.appearance ?? null,
        memberCount: member.memberCount ?? undefined,
        isLowTrustPod: member.isLowTrustPod,
        accessLevel: "edit",
      });
    }

    return items;
  }, [accessMembersQuery.data, allAgents, people, routine, teamsQuery.data?.teams]);

  const accessCandidates = useMemo<ResourceAccessCandidate[]>(() => {
    const peopleCandidates: ResourceAccessCandidate[] = people.map((person) => ({
      entityType: "user",
      entityId: person.id,
      displayName: person.name,
      avatarUrl: person.avatarUrl ?? null,
    }));
    const agentCandidates: ResourceAccessCandidate[] = allAgents
      .filter((candidate) => candidate.status !== "terminated")
      .map((candidate) => ({
        entityType: "agent",
        entityId: candidate.id,
        displayName: candidate.name,
        appearance: candidate.appearance ?? null,
        isSharedAgent: isSharedAgentVisibility(agentVisibilityFromPermissions(candidate.permissions)),
      }));
    const teamCandidates: ResourceAccessCandidate[] = teamsEnabled
      ? (teamsQuery.data?.teams ?? [])
          .filter((team) => canShareWithTeam(team, isCompanyAdmin))
          .map((team) => ({
            entityType: "team",
            entityId: team.id,
            displayName: team.name,
            memberCount: team.humanCount + team.agentCount,
            isLowTrustPod: team.isLowTrustPod,
          }))
      : [];
    return [...teamCandidates, ...peopleCandidates, ...agentCandidates];
  }, [allAgents, isCompanyAdmin, people, teamsEnabled, teamsQuery.data?.teams]);

  const loadErrors: RoutinePrivacyLoadError[] = [
    ...(isPrivateRoutine && accessMembersView.kind === "error"
      ? [{
          action: "load who has access to this routine",
          error: accessMembersView.error,
          retry: accessMembersView.retry,
          retrying: accessMembersView.isFetching,
        }]
      : []),
    ...(teamsQueryEnabled && teamsView.kind === "error"
      ? [{
          action: "load teams for routine permissions",
          error: teamsView.error,
          retry: teamsView.retry,
          retrying: teamsView.isFetching,
        }]
      : []),
  ];

  return {
    canManagePrivacy,
    privacyPending: setVisibility.isPending || ownerTeamPermissionsLoading,
    visibilityMutationPending: setVisibility.isPending,
    shareDialogDisabled:
      setVisibility.isPending ||
      addAccessMember.isPending ||
      removeAccessMember.isPending ||
      ownerTeamPermissionsLoading,
    accessLoading: accessMembersView.kind === "loading" || accessMembersView.kind === "reconnecting",
    accessError: isPrivateRoutine && accessMembersView.kind === "error",
    accessEntities,
    accessCandidates,
    loadErrors,
    setVisibility: (visibility: "open" | "private") => setVisibility.mutate(visibility),
    addAccessMember: (payload: { subjectType: ResourceEntityType; subjectId: string }) =>
      addAccessMember.mutate(payload),
    removeAccessMember: (memberId: string) => removeAccessMember.mutate(memberId),
  };
}
