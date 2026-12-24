import { useState } from "react";
import { Lock, ShieldAlert, Users } from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { TeamDefaultVisibility, TeamMemberRole } from "./types";

export interface TeamMembershipItem {
  id: string;
  name: string;
  slug: string;
  role: TeamMemberRole;
  defaultVisibility: TeamDefaultVisibility;
  isLowTrustPod?: boolean;
  href?: string;
}

export interface TeamMembershipChipProps {
  team: TeamMembershipItem;
  onSelectTeam?: (team: TeamMembershipItem) => void;
  className?: string;
}

export function TeamMembershipChip({
  team,
  onSelectTeam,
  className,
}: TeamMembershipChipProps) {
  const href = team.href ?? `/teams/${encodeURIComponent(team.slug || team.id)}`;
  const chipClass = cn(
    "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs text-foreground no-underline transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    className,
  );

  const content = (
    <>
      {team.isLowTrustPod ? (
        <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
      ) : team.defaultVisibility === "team_private" ? (
        <Lock className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : (
        <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span className="truncate font-medium">{team.name}</span>
      {team.role === "lead" ? (
        <span className="shrink-0 rounded bg-background/80 px-1 py-0.5 text-(length:--text-nano) font-medium text-muted-foreground">
          Lead
        </span>
      ) : null}
    </>
  );

  if (onSelectTeam) {
    return (
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault();
          onSelectTeam(team);
        }}
        className={chipClass}
      >
        {content}
      </a>
    );
  }

  return (
    <Link to={href} className={chipClass}>
      {content}
    </Link>
  );
}

export interface TeamMembershipListProps {
  teams: TeamMembershipItem[];
  maxVisible?: number;
  emptyLabel?: string;
  singleTeamOnly?: boolean;
  manageHref?: string;
  manageLabel?: string;
  onSelectTeam?: (team: TeamMembershipItem) => void;
  onManageTeams?: () => void;
  className?: string;
}

export function TeamMembershipList({
  teams,
  maxVisible = 5,
  emptyLabel = "No teams",
  singleTeamOnly = false,
  manageHref,
  manageLabel = "Manage teams",
  onSelectTeam,
  onManageTeams,
  className,
}: TeamMembershipListProps) {
  const [expanded, setExpanded] = useState(false);

  const hasOverflow = !expanded && teams.length > maxVisible;
  const visibleTeams = hasOverflow ? teams.slice(0, maxVisible) : teams;
  const hiddenCount = Math.max(0, teams.length - visibleTeams.length);

  return (
    <div className={cn("space-y-1.5", className)}>
      {teams.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{emptyLabel}</span>
          {manageHref || onManageTeams ? (
            onManageTeams ? (
              <a
                href={manageHref ?? "/company/settings/teams"}
                onClick={(event) => {
                  event.preventDefault();
                  onManageTeams();
                }}
                className="text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
              >
                {manageLabel}
              </a>
            ) : (
              <Link
                to={manageHref ?? "/company/settings/teams"}
                className="text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
              >
                {manageLabel}
              </Link>
            )
          ) : null}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {visibleTeams.map((team) => (
            <TeamMembershipChip
              key={team.id}
              team={team}
              onSelectTeam={onSelectTeam}
            />
          ))}
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              +{hiddenCount} more
            </button>
          ) : null}
          {expanded && teams.length > maxVisible ? (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Show less
            </button>
          ) : null}
        </div>
      )}

      {singleTeamOnly ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>Low-trust agents can only belong to one team.</span>
        </p>
      ) : null}
    </div>
  );
}
