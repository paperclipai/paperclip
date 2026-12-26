import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import { accessApi } from "@/api/access";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { teamsApi } from "@/api/teams";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import {
  CreateEditTeamDialog,
  TeamBreakGlassDialog,
  TeamDetailPanel,
  TeamsSettingsPage,
  type AddablePrincipal,
  type AddTeamMemberInput,
  type CreateTeamInput,
  type TeamBreakGlassContext,
  type TeamDetail,
  type TeamMember,
  type TeamMemberRole,
  type TeamSummary,
  type UpdateTeamInput,
} from "@/components/teams";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { currentBoardAccessQueryOptions } from "@/lib/issuePrivacy";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate, useParams } from "@/lib/router";
import {
  isCompanyAdminAccess,
  teamDetailQueryOptions,
  teamsListQueryOptions,
} from "@/lib/teams-query";
import { getTrustPreset } from "@/lib/trust-policy-ui";

function BackToTeamsLink() {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-2 text-muted-foreground">
      <Link to="/company/settings/teams">
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Teams
      </Link>
    </Button>
  );
}

export function CompanyTeams() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { teamId } = useParams<{ teamId?: string }>();

  const companyId = selectedCompanyId ?? "";
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [breakGlassDialogOpen, setBreakGlassDialogOpen] = useState(false);
  const [breakGlassTeamId, setBreakGlassTeamId] = useState<string | null>(null);
  const [breakGlassReason, setBreakGlassReason] = useState<string | undefined>(undefined);

  const isBreakGlassActive = Boolean(teamId && breakGlassTeamId === teamId);

  const boardAccessQuery = useQuery(
    currentBoardAccessQueryOptions({ enabled: Boolean(companyId) }),
  );
  const teamsQuery = useQuery({
    ...teamsListQueryOptions(companyId),
    enabled: Boolean(companyId),
  });
  const selectedTeamQuery = useQuery({
    ...teamDetailQueryOptions(companyId, teamId ?? "", {
      breakGlass: isBreakGlassActive,
    }),
    enabled: Boolean(companyId && teamId),
  });
  const directoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId || "__none__"),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(companyId && teamId),
  });
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId || "__none__"),
    enabled: Boolean(companyId && teamId),
  });

  const teamsView = useQueryView(teamsQuery);
  const selectedTeamView = useQueryView(selectedTeamQuery);
  const directoryView = useQueryView(directoryQuery);
  const agentsView = useQueryView(agentsQuery);
  usePageContentReady(
    !companyId ||
      (teamId ? isQueryViewSettled(selectedTeamView.kind) : isQueryViewSettled(teamsView.kind)),
  );

  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );

  const canCreateTeam = useMemo(() => {
    const access = boardAccessQuery.data;
    if (!access) return true;
    if (access.source === "local_implicit" || access.isInstanceAdmin) return true;
    const membership = access.memberships?.find(
      (m) => m.companyId === companyId && m.status === "active",
    );
    return membership ? membership.membershipRole !== "viewer" : true;
  }, [boardAccessQuery.data, companyId]);

  const usersById = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; email: string | null; image: string | null }
    >();
    for (const entry of directoryQuery.data?.users ?? []) {
      if (!entry.user) continue;
      map.set(entry.user.id, {
        id: entry.user.id,
        name: entry.user.name ?? entry.user.email ?? "Unknown user",
        email: entry.user.email ?? null,
        image: entry.user.image ?? null,
      });
    }
    return map;
  }, [directoryQuery.data?.users]);

  const agentsById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof agentsQuery.data>[number]>();
    for (const agent of agentsQuery.data ?? []) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agentsQuery.data]);

  const enrichedTeamDetail = useMemo<TeamDetail | null>(() => {
    const raw = selectedTeamQuery.data;
    if (!raw) return null;
    const members: TeamMember[] = raw.members.map((member) => {
      if (member.principalType === "user") {
        const user = usersById.get(member.principalId);
        return {
          ...member,
          displayName:
            user?.name ??
            (member.displayName !== member.principalId ? member.displayName : "Unknown person"),
          email: user?.email ?? member.email ?? null,
          avatarUrl: user?.image ?? member.avatarUrl ?? null,
        };
      }
      const agent = agentsById.get(member.principalId);
      const trustPreset = agent ? getTrustPreset(agent.permissions) : member.trustLevel;
      const trustLevel = trustPreset === "low_trust_review" ? "low_trust_review" : "standard";
      return {
        ...member,
        displayName:
          agent?.name ??
          (member.displayName !== member.principalId ? member.displayName : "Unknown agent"),
        appearance: agent?.appearance ?? member.appearance ?? null,
        trustLevel,
        singleTeamOnly: trustLevel === "low_trust_review",
      };
    });
    const humanCount = members.filter((m) => m.principalType === "user").length;
    const agentCount = members.filter((m) => m.principalType === "agent").length;
    const lowTrustAgentCount = members.filter(
      (m) => m.principalType === "agent" && m.trustLevel === "low_trust_review",
    ).length;
    const standardTrustAgentCount = agentCount - lowTrustAgentCount;
    const agentTrustPosture =
      standardTrustAgentCount === 0 && lowTrustAgentCount === 0
        ? "empty"
        : standardTrustAgentCount > 0 && lowTrustAgentCount > 0
          ? "mixed"
          : lowTrustAgentCount > 0
            ? "low_trust"
            : "standard";
    return {
      ...raw,
      humanCount,
      agentCount,
      standardTrustAgentCount,
      lowTrustAgentCount,
      agentTrustPosture,
      isLowTrustPod: lowTrustAgentCount > 0,
      members,
    };
  }, [selectedTeamQuery.data, usersById, agentsById]);

  const addableCandidates = useMemo<AddablePrincipal[]>(() => {
    const people: AddablePrincipal[] = (directoryQuery.data?.users ?? [])
      .filter((entry) => Boolean(entry.user))
      .map((entry) => ({
        principalType: "user",
        principalId: entry.user!.id,
        displayName: entry.user!.name ?? entry.user!.email ?? "Unknown user",
        email: entry.user!.email ?? null,
        avatarUrl: entry.user!.image ?? null,
        trustLevel: "standard",
        singleTeamOnly: false,
        existingTeamNames: [],
      }));
    const agents: AddablePrincipal[] = (agentsQuery.data ?? [])
      .filter((agent) => agent.status !== "terminated")
      .map((agent) => {
        const trustPreset = getTrustPreset(agent.permissions);
        const isLowTrust = trustPreset === "low_trust_review";
        return {
          principalType: "agent",
          principalId: agent.id,
          displayName: agent.name,
          appearance: agent.appearance ?? null,
          trustLevel: isLowTrust ? "low_trust_review" : "standard",
          singleTeamOnly: isLowTrust,
          existingTeamNames: [],
        };
      });
    return [...people, ...agents];
  }, [directoryQuery.data?.users, agentsQuery.data]);

  useEffect(() => {
    if (enrichedTeamDetail) {
      setBreadcrumbs([
        { label: selectedCompany?.name ?? "Settings", href: "/company/settings" },
        { label: "Teams", href: "/company/settings/teams" },
        { label: enrichedTeamDetail.name },
      ]);
    } else {
      setBreadcrumbs([
        { label: selectedCompany?.name ?? "Settings", href: "/company/settings" },
        { label: "Teams" },
      ]);
    }
  }, [setBreadcrumbs, selectedCompany?.name, enrichedTeamDetail]);

  const createMutation = useMutation({
    mutationFn: (input: CreateTeamInput) => teamsApi.create(companyId, input),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      setCreateOpen(false);
      pushToast({ title: `Created ${created.name}`, tone: "success" });
      navigate(`/company/settings/teams/${created.id}`);
    },
    onError: (err) => {
      pushToast({
        title: "Couldn't create team",
        body: describeError(err).body,
        tone: "error",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: UpdateTeamInput) => teamsApi.update(companyId, teamId!, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      pushToast({ title: "Team updated", tone: "success" });
    },
    onError: (err) => {
      pushToast({
        title: "Couldn't update team",
        body: describeError(err).body,
        tone: "error",
      });
    },
  });

  const archiveMutation = useMutation({
    mutationFn: () => teamsApi.archive(companyId, teamId!),
    onSuccess: async (archived) => {
      setArchiveConfirmOpen(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      pushToast({ title: `Archived ${archived.name}`, tone: "success" });
      navigate("/company/settings/teams");
    },
    onError: (err) => {
      pushToast({
        title: "Couldn't archive team",
        body: describeError(err).body,
        tone: "error",
      });
    },
  });

  const addMemberMutation = useMutation({
    mutationFn: (input: AddTeamMemberInput) => teamsApi.addMember(companyId, teamId!, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      pushToast({ title: "Member added", tone: "success" });
    },
  });

  const updateMemberMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: TeamMemberRole }) =>
      teamsApi.updateMember(companyId, teamId!, memberId, { role }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      pushToast({ title: "Role updated", tone: "success" });
    },
  });

  const removeMemberMutation = useMutation({
    mutationFn: (memberId: string) => teamsApi.removeMember(companyId, teamId!, memberId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.teams.all(companyId) });
      pushToast({ title: "Member removed", tone: "success" });
    },
  });

  if (!companyId) {
    return (
      <div className="py-12 text-center text-sm text-muted-foreground">
        Select a company to manage teams.
      </div>
    );
  }

  if (teamId) {
    const isForbidden =
      selectedTeamQuery.error instanceof ApiError && selectedTeamQuery.error.status === 403;

    if (selectedTeamView.kind === "loading") {
      return (
        <div className="min-w-0 max-w-6xl space-y-4 py-4">
          <BackToTeamsLink />
          <p className="text-sm text-muted-foreground">Loading team…</p>
        </div>
      );
    }

    if (isForbidden && isCompanyAdmin && !isBreakGlassActive) {
      return (
        <div className="min-w-0 max-w-6xl space-y-4 py-4">
          <BackToTeamsLink />
          <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-card p-5">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <ShieldAlert className="size-4 text-warning" aria-hidden="true" />
                Private team
              </div>
              <p className="text-xs text-muted-foreground">
                You are not a member of this team. As a company admin, you can inspect it with
                audited break-glass access.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setBreakGlassDialogOpen(true)}
            >
              Inspect with break-glass
            </Button>
          </div>
          <TeamBreakGlassDialog
            open={breakGlassDialogOpen}
            onOpenChange={setBreakGlassDialogOpen}
            context={{
              resourceKind: "Team",
              resourceName: "Private team",
              ownerTeamName: "Private team",
              teamLeadsNotified: [],
            }}
            onConfirm={(reason) => {
              setBreakGlassReason(reason);
              setBreakGlassTeamId(teamId);
              setBreakGlassDialogOpen(false);
            }}
          />
        </div>
      );
    }

    if (selectedTeamView.kind === "error" || !enrichedTeamDetail) {
      return (
        <div className="min-w-0 max-w-6xl space-y-4 py-4">
          <BackToTeamsLink />
          <QueryErrorState
            size="page"
            error={selectedTeamQuery.error}
            action="load team"
            onRetry={selectedTeamView.retry}
            retrying={selectedTeamView.isFetching}
          />
        </div>
      );
    }

    const directoryFailed = directoryView.kind === "error";
    const agentsFailed = agentsView.kind === "error";
    const hasDirectoryError = directoryFailed || agentsFailed;
    const directoryErrorMessage =
      directoryFailed && agentsFailed
        ? "Couldn't load the people and agent directories. Some names or addable members may be missing."
        : directoryFailed
          ? "Couldn't load the people directory. Some names or addable people may be missing."
          : "Couldn't load the agent directory. Some names or addable agents may be missing.";

    const canManageTeam = isCompanyAdmin || enrichedTeamDetail.currentActorRole === "lead";
    const breakGlassContext: TeamBreakGlassContext | null = isBreakGlassActive
      ? {
          resourceKind: "Team",
          resourceName: enrichedTeamDetail.name,
          ownerTeamName: enrichedTeamDetail.name,
          teamLeadsNotified: enrichedTeamDetail.members
            .filter((m) => m.principalType === "user" && m.role === "lead")
            .map((m) => m.displayName),
          reason: breakGlassReason,
        }
      : null;

    return (
      <div className="min-w-0 max-w-6xl space-y-4">
        <div>
          <BackToTeamsLink />
        </div>

        {hasDirectoryError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
          >
            <span>{directoryErrorMessage}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={directoryView.isFetching || agentsView.isFetching}
              onClick={() => {
                if (directoryFailed) directoryView.retry();
                if (agentsFailed) agentsView.retry();
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}

        <TeamDetailPanel
          key={enrichedTeamDetail.id}
          team={enrichedTeamDetail}
          addableCandidates={addableCandidates}
          canManageMembers={canManageTeam}
          canEditSettings={canManageTeam}
          canArchiveTeam={isCompanyAdmin}
          showResourcesTab={false}
          breakGlassContext={breakGlassContext}
          onAddMember={(input) => addMemberMutation.mutateAsync(input)}
          onChangeMemberRole={async (memberId, role) => {
            await updateMemberMutation.mutateAsync({ memberId, role });
          }}
          onRemoveMember={async (memberId) => {
            await removeMemberMutation.mutateAsync(memberId);
          }}
          onSaveSettings={async (input) => {
            await updateMutation.mutateAsync(input);
          }}
          onArchiveTeam={isCompanyAdmin ? () => setArchiveConfirmOpen(true) : undefined}
          onExitBreakGlass={
            isBreakGlassActive
              ? () => {
                  setBreakGlassTeamId(null);
                  setBreakGlassReason(undefined);
                  navigate("/company/settings/teams");
                }
              : undefined
          }
        />

        <AlertDialog open={archiveConfirmOpen} onOpenChange={setArchiveConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Archive {enrichedTeamDetail.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                This hides the team from pickers while preserving audit history and existing
                security boundaries.
                {enrichedTeamDetail.lowTrustAgentCount > 0
                  ? " Archiving pauses team-scoped access for low-trust agents on this team until they are moved to another active team or given an explicit boundary."
                  : ""}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="sm:justify-between">
              <AlertDialogCancel disabled={archiveMutation.isPending}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                disabled={archiveMutation.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  archiveMutation.mutate();
                }}
              >
                {archiveMutation.isPending ? "Archiving…" : "Archive team"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }

  if (teamsView.kind === "loading") {
    return (
      <div className="min-w-0 max-w-6xl py-6 text-sm text-muted-foreground">
        Loading teams…
      </div>
    );
  }

  if (teamsView.kind === "error") {
    return (
      <div className="min-w-0 max-w-6xl py-6">
        <QueryErrorState
          size="page"
          error={teamsQuery.error}
          action="load teams"
          onRetry={teamsView.retry}
          retrying={teamsView.isFetching}
        />
      </div>
    );
  }

  const teams: TeamSummary[] = teamsQuery.data?.teams ?? [];

  return (
    <>
      <TeamsSettingsPage
        teams={teams}
        canCreateTeam={canCreateTeam}
        planEnforcement={teamsQuery.data?.planEnforcement}
        getTeamHref={(team) => `/company/settings/teams/${team.id}`}
        onCreateTeam={() => setCreateOpen(true)}
      />

      <CreateEditTeamDialog
        mode="create"
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSubmit={async (input) => {
          await createMutation.mutateAsync(input);
        }}
      />
    </>
  );
}
