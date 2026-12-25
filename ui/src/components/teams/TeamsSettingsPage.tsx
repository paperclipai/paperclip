import { useMemo, useState } from "react";
import { AlertTriangle, ChevronRight, Lock, Plus, Users } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { TeamBadge } from "./TeamBadge";
import type { TeamPlanEnforcement, TeamSummary } from "./types";

export interface TeamsSettingsPageProps {
  teams: TeamSummary[];
  canCreateTeam: boolean;
  planEnforcement?: TeamPlanEnforcement;
  selectedTeamId?: string | null;
  getTeamHref?: (team: TeamSummary) => string;
  onSelectTeam?: (team: TeamSummary) => void;
  onCreateTeam?: () => void;
  onUpgradePlan?: () => void;
  className?: string;
}

function formatMemberSummary(humanCount: number, agentCount: number): string {
  const parts: string[] = [];
  if (humanCount > 0) {
    parts.push(`${humanCount} ${humanCount === 1 ? "person" : "people"}`);
  }
  if (agentCount > 0) {
    parts.push(`${agentCount} ${agentCount === 1 ? "agent" : "agents"}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No members";
}

const TEAMS_PAGE_SIZE = 25;

export function TeamsSettingsPage({
  teams,
  canCreateTeam,
  planEnforcement = { status: "active" },
  selectedTeamId = null,
  getTeamHref,
  onSelectTeam,
  onCreateTeam,
  onUpgradePlan,
  className,
}: TeamsSettingsPageProps) {
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(TEAMS_PAGE_SIZE);

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";

  const filteredTeams = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return teams;
    return teams.filter((team) => team.name.toLowerCase().includes(query));
  }, [teams, search]);

  const visibleTeams = useMemo(
    () => filteredTeams.slice(0, visibleCount),
    [filteredTeams, visibleCount],
  );
  const remainingCount = filteredTeams.length - visibleTeams.length;

  const handleSearchChange = (nextQuery: string) => {
    setSearch(nextQuery);
    setVisibleCount(TEAMS_PAGE_SIZE);
  };

  return (
    <div className={cn("mx-auto flex w-full max-w-3xl flex-col gap-5", className)}>
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-section font-semibold tracking-title text-foreground">Teams</h1>
        {canCreateTeam && !isReadOnlyDowngraded && (
          <Button size="sm" onClick={onCreateTeam}>
            <Plus className="size-4" aria-hidden="true" />
            New team
          </Button>
        )}
      </div>

      {isReadOnlyDowngraded && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning-surface px-3.5 py-2.5 text-xs"
        >
          <div className="flex items-center gap-2 text-foreground">
            <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>Teams are read-only on your current plan. Existing access rules stay enforced.</span>
          </div>
          {onUpgradePlan && (
            <Button
              variant="outline"
              size="xs"
              className="shrink-0 bg-background"
              onClick={onUpgradePlan}
            >
              Upgrade
            </Button>
          )}
        </div>
      )}

      {teams.length === 0 ? (
        <div className="rounded-lg border border-border py-10">
          <EmptyState
            icon={Users}
            title="No teams yet"
            message="Create a team to share access across people and agents."
            action={canCreateTeam && !isReadOnlyDowngraded ? "Create team" : undefined}
            onAction={canCreateTeam && !isReadOnlyDowngraded ? onCreateTeam : undefined}
          />
        </div>
      ) : (
        <>
          <div data-canonical-toolbar="" className="max-w-xs">
            <ToolbarSearch
              query={search}
              onQueryChange={handleSearchChange}
              label="Search teams"
              placeholder="Search teams"
            />
          </div>

          {filteredTeams.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No teams match &ldquo;{search.trim()}&rdquo;.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="divide-y divide-border/60 rounded-lg border border-border bg-card">
                {visibleTeams.map((team) => {
                  const isSelected = selectedTeamId === team.id;
                  const rowClassName = cn(
                    "flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors first:rounded-t-lg last:rounded-b-lg",
                    isSelected ? "bg-selected" : "hover:bg-muted/50",
                  );
                  const rowContent = (
                    <>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <TeamBadge size="sm" />
                        <span className="truncate text-sm font-medium text-foreground">
                          {team.name}
                        </span>
                        {team.defaultVisibility === "team_private" && (
                          <Lock
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-label="Private"
                          />
                        )}
                        {team.agentTrustPosture === "mixed" ? (
                          <Badge
                            variant="outline"
                            className="border-destructive/40 bg-destructive/10 text-[11px] text-destructive"
                          >
                            Mixed trust
                          </Badge>
                        ) : (team.agentTrustPosture === "low_trust" ||
                            (!team.agentTrustPosture && team.isLowTrustPod)) ? (
                          <Badge
                            variant="outline"
                            className="border-warning/30 bg-warning-surface text-[11px] text-warning"
                          >
                            Low-trust
                          </Badge>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
                        <span>{formatMemberSummary(team.humanCount, team.agentCount)}</span>
                        <ChevronRight className="size-4" aria-hidden="true" />
                      </div>
                    </>
                  );

                  const href = getTeamHref?.(team);
                  if (href) {
                    return (
                      <Link
                        key={team.id}
                        to={href}
                        onClick={() => onSelectTeam?.(team)}
                        className={rowClassName}
                      >
                        {rowContent}
                      </Link>
                    );
                  }

                  return (
                    <button
                      key={team.id}
                      type="button"
                      onClick={() => onSelectTeam?.(team)}
                      className={rowClassName}
                    >
                      {rowContent}
                    </button>
                  );
                })}
              </div>

              {remainingCount > 0 && (
                <div className="flex justify-center">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setVisibleCount((prev) => prev + TEAMS_PAGE_SIZE)}
                  >
                    Show more ({remainingCount} remaining)
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
