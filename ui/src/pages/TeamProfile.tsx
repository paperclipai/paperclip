import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { ApiError } from "@/api/client";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import {
  TeamBreakGlassDialog,
  TeamProfileView,
  type TeamBreakGlassContext,
  type TeamDetail,
  type TeamMember,
} from "@/components/teams";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { currentBoardAccessQueryOptions } from "@/lib/issuePrivacy";
import { useParams } from "@/lib/router";
import { isCompanyAdminAccess, teamDetailQueryOptions } from "@/lib/teams-query";
import { getTrustPreset } from "@/lib/trust-policy-ui";

export function TeamProfile() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openNewIssue } = useDialogActions();
  const { teamId = "" } = useParams<{ teamId?: string }>();

  const companyId = selectedCompanyId ?? "";
  const [breakGlassDialogOpen, setBreakGlassDialogOpen] = useState(false);
  const [breakGlassTeamId, setBreakGlassTeamId] = useState<string | null>(null);
  const [breakGlassReason, setBreakGlassReason] = useState<string | undefined>(undefined);

  const isBreakGlassActive = Boolean(teamId && breakGlassTeamId === teamId);

  const boardAccessQuery = useQuery(
    currentBoardAccessQueryOptions({ enabled: Boolean(companyId) }),
  );
  const teamQuery = useQuery({
    ...teamDetailQueryOptions(companyId, teamId, {
      breakGlass: isBreakGlassActive,
    }),
    enabled: Boolean(companyId && teamId),
  });
  const directoryQuery = useQuery(
    companyUserDirectoryQueryOptions(companyId || undefined, {
      enabled: Boolean(companyId && teamId),
    }),
  );
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId || "__none__"),
    enabled: Boolean(companyId && teamId),
  });

  const teamView = useQueryView(teamQuery);
  const directoryView = useQueryView(directoryQuery);
  const agentsView = useQueryView(agentsQuery);
  usePageContentReady(!companyId || isQueryViewSettled(teamView.kind));

  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );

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

  const enrichedTeam = useMemo<TeamDetail | null>(() => {
    const raw = teamQuery.data;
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
      const isLowTrust = agent
        ? getTrustPreset(agent.permissions) === "low_trust_review"
        : member.trustLevel === "low_trust_review";
      return {
        ...member,
        displayName:
          agent?.name ??
          (member.displayName !== member.principalId ? member.displayName : "Unknown agent"),
        appearance: agent?.appearance ?? member.appearance ?? null,
        trustLevel: isLowTrust ? "low_trust_review" : "standard",
        singleTeamOnly: isLowTrust || member.singleTeamOnly,
      };
    });
    const lowTrustAgentCount = members.filter(
      (m) => m.principalType === "agent" && m.trustLevel === "low_trust_review",
    ).length;
    return {
      ...raw,
      members,
      lowTrustAgentCount,
      isLowTrustPod: lowTrustAgentCount > 0,
    };
  }, [teamQuery.data, usersById, agentsById]);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Teams", href: "/company/settings/teams" },
      { label: enrichedTeam?.name ?? "Team" },
    ]);
  }, [enrichedTeam?.name, setBreadcrumbs]);

  const canManageSettings = Boolean(
    isCompanyAdmin || enrichedTeam?.currentActorRole === "lead",
  );

  const pendingBreakGlassContext: TeamBreakGlassContext = {
    resourceKind: "team",
    resourceName: enrichedTeam?.name ?? "this team",
    ownerTeamName: enrichedTeam?.name ?? "this team",
    teamLeadsNotified: [],
    actorName: "Company admin",
    reason: breakGlassReason,
  };

  const breakGlassContext: TeamBreakGlassContext | null = isBreakGlassActive
    ? pendingBreakGlassContext
    : null;

  if (!companyId) {
    return (
      <div className="mx-auto max-w-4xl py-8 text-sm text-muted-foreground">
        Select a company to view team profiles.
      </div>
    );
  }

  if (teamView.kind === "loading") {
    return (
      <div className="mx-auto max-w-5xl py-10 text-sm text-muted-foreground">
        Loading team profile…
      </div>
    );
  }

  const isPrivateTeamForbidden =
    teamQuery.error instanceof ApiError && teamQuery.error.status === 403;

  if (isPrivateTeamForbidden && isCompanyAdmin && !isBreakGlassActive) {
    return (
      <div className="mx-auto max-w-xl py-12">
        <div className="space-y-4 rounded-lg border border-border bg-card p-6">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden="true" />
            <div className="space-y-1">
              <h1 className="text-base font-semibold text-foreground">Private team</h1>
              <p className="text-sm text-muted-foreground">
                You are not a member of this team. As a company admin, you can open it with an
                audited break-glass read.
              </p>
            </div>
          </div>
          <div className="flex justify-end">
            <Button type="button" size="sm" onClick={() => setBreakGlassDialogOpen(true)}>
              Inspect with break-glass
            </Button>
          </div>
        </div>
        <TeamBreakGlassDialog
          open={breakGlassDialogOpen}
          onOpenChange={setBreakGlassDialogOpen}
          context={pendingBreakGlassContext}
          onConfirm={(reason) => {
            setBreakGlassReason(reason);
            setBreakGlassTeamId(teamId);
            setBreakGlassDialogOpen(false);
          }}
        />
      </div>
    );
  }

  if (teamView.kind === "error" || !enrichedTeam) {
    return (
      <QueryErrorState
        error={teamQuery.error}
        size="page"
        action="load this team profile"
        onRetry={() => void teamQuery.refetch()}
      />
    );
  }

  return (
    <TeamProfileView
      team={enrichedTeam}
      description={enrichedTeam.description}
      sharedResourcesAvailable={false}
      canManageSettings={canManageSettings}
      breakGlassContext={breakGlassContext}
      settingsHref={`/company/settings/teams/${encodeURIComponent(enrichedTeam.id)}`}
      peopleError={directoryView.kind === "error" ? directoryView.error : null}
      onRetryPeople={directoryView.retry}
      agentsError={agentsView.kind === "error" ? agentsView.error : null}
      onRetryAgents={agentsView.retry}
      onNewTask={() => openNewIssue({})}
      onExitBreakGlass={() => {
        setBreakGlassTeamId(null);
        setBreakGlassReason(undefined);
      }}
    />
  );
}
