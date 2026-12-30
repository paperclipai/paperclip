import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Globe, Lock, ShieldAlert } from "lucide-react";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import { Link } from "@/lib/router";
import { principalTeamsQueryOptions } from "@/lib/teams-query";
import { TeamMembershipList, type TeamMembershipItem } from "./TeamMembershipList";
import type { TeamSummary } from "./types";

function toMembershipItems(teams: TeamSummary[]): TeamMembershipItem[] {
  return teams.map((team) => ({
    id: team.id,
    name: team.name,
    slug: team.slug,
    role: team.subjectRole ?? "member",
    defaultVisibility: team.defaultVisibility,
    isLowTrustPod: team.isLowTrustPod,
    href: `/teams/${encodeURIComponent(team.id)}`,
  }));
}

export function AgentOverviewTeamsRow({
  companyId,
  agentId,
  isLowTrust = false,
}: {
  companyId: string;
  agentId: string;
  isLowTrust?: boolean;
}) {
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const teamsQuery = useQuery({
    ...principalTeamsQueryOptions(companyId, "agent", agentId),
    enabled: Boolean(teamsEnabled && companyId && agentId),
  });
  const teamsView = useQueryView(teamsQuery);

  const items = useMemo(
    () => toMembershipItems(teamsView.data?.teams ?? []),
    [teamsView.data?.teams],
  );

  if (!teamsEnabled) return null;

  return (
    <div
      className="flex flex-col gap-1.5 px-(--agent-detail-module-inset) py-1.5 text-sm"
      data-testid="agent-profile-teams"
    >
      <span className="text-muted-foreground">Teams:</span>
      {teamsView.kind === "loading" || teamsView.kind === "reconnecting" ? (
        <span className="text-xs text-muted-foreground">Loading teams…</span>
      ) : teamsView.kind === "error" ? (
        <QueryErrorState
          error={teamsView.error}
          size="inline"
          action="load team memberships"
          onRetry={teamsView.retry}
        />
      ) : (
        <TeamMembershipList
          teams={items}
          singleTeamOnly={isLowTrust}
          manageHref="/company/settings/teams"
        />
      )}
    </div>
  );
}

export function AgentPermissionsTeamsSection({
  companyId,
  agentId,
  agentName,
  isLowTrust = false,
}: {
  companyId: string;
  agentId: string;
  agentName: string;
  isLowTrust?: boolean;
}) {
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const teamsQuery = useQuery({
    ...principalTeamsQueryOptions(companyId, "agent", agentId),
    enabled: Boolean(teamsEnabled && companyId && agentId),
  });
  const teamsView = useQueryView(teamsQuery);

  if (!teamsEnabled) return null;

  const teams = teamsView.data?.teams ?? [];

  return (
    <section
      aria-label="Teams and access scope"
      className="rounded-lg border border-border bg-card p-5"
      data-testid="agent-permissions-teams"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-border pb-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Teams &amp; access scope</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Membership determines which private team resources {agentName} can read or edit.
          </p>
        </div>
        <span className="count-badge text-xs text-muted-foreground tabular-nums">
          {teams.length}
        </span>
      </div>

      {teamsView.kind === "loading" || teamsView.kind === "reconnecting" ? (
        <p className="py-4 text-xs text-muted-foreground">Loading teams…</p>
      ) : teamsView.kind === "error" ? (
        <div className="py-4">
          <QueryErrorState
            error={teamsView.error}
            size="inline"
            action="load team memberships"
            onRetry={teamsView.retry}
          />
        </div>
      ) : teams.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 py-4 text-xs text-muted-foreground">
          <span>Not assigned to any teams yet.</span>
          <Link
            to="/company/settings/teams"
            className="text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
          >
            Manage teams
          </Link>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {teams.map((team) => (
            <li
              key={team.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to={`/teams/${encodeURIComponent(team.id)}`}
                    className="text-sm font-medium text-foreground no-underline hover:underline"
                  >
                    {team.name}
                  </Link>
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    {team.defaultVisibility === "team_private" ? (
                      <>
                        <Lock className="size-3" aria-hidden="true" />
                        Private
                      </>
                    ) : (
                      <>
                        <Globe className="size-3" aria-hidden="true" />
                        Open
                      </>
                    )}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {team.humanCount} {team.humanCount === 1 ? "person" : "people"} ·{" "}
                  {team.agentCount} {team.agentCount === 1 ? "agent" : "agents"}
                </p>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {team.subjectRole === "lead" ? "Lead" : "Member"}
              </span>
            </li>
          ))}
        </ul>
      )}

      {isLowTrust && teams.length > 0 ? (
        <div className="mt-3 flex items-center gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground">
          <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            Low-trust agents can only belong to one team. Remove {agentName} from{" "}
            <span className="font-medium">{teams[0]?.name}</span> before moving it.
          </span>
        </div>
      ) : null}
    </section>
  );
}

export function UserProfileTeamsRow({
  companyId,
  userId,
}: {
  companyId: string;
  userId: string;
}) {
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const teamsQuery = useQuery({
    ...principalTeamsQueryOptions(companyId, "user", userId),
    enabled: Boolean(teamsEnabled && companyId && userId),
  });
  const teamsView = useQueryView(teamsQuery);

  const items = useMemo(
    () => toMembershipItems(teamsView.data?.teams ?? []),
    [teamsView.data?.teams],
  );

  if (!teamsEnabled) return null;
  if (teamsView.kind === "loading" || teamsView.kind === "reconnecting") return null;

  if (teamsView.kind === "error") {
    return (
      <div className="mt-3" data-testid="human-profile-teams">
        <QueryErrorState
          error={teamsView.error}
          size="inline"
          action="load team memberships"
          onRetry={teamsView.retry}
        />
      </div>
    );
  }

  return (
    <div className="mt-3" data-testid="human-profile-teams">
      <TeamMembershipList
        teams={items}
        emptyLabel="Not on any teams"
        manageHref="/company/settings/teams"
      />
    </div>
  );
}
