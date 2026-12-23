import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  ChevronRight,
  Database,
  Globe,
  KeyRound,
  Lock,
  Plug,
  Plus,
  Search,
  ShieldAlert,
  User,
  Users,
} from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { TeamBadge } from "./TeamBadge";
import type { TeamPlanEnforcement, TeamSummary } from "./types";

export type TeamsFilterKind = "all" | "team_private" | "company_open" | "low_trust_pod";

export interface TeamsSettingsPageProps {
  teams: TeamSummary[];
  canCreateTeam: boolean;
  planEnforcement?: TeamPlanEnforcement;
  selectedTeamId?: string | null;
  onSelectTeam?: (team: TeamSummary) => void;
  onCreateTeam?: () => void;
  onUpgradePlan?: () => void;
  className?: string;
}

function countTotalResources(team: TeamSummary): number {
  const r = team.resourceCounts;
  return (
    r.projects +
    r.connectors +
    r.secrets +
    r.recordDatabases +
    r.routines +
    r.environments +
    r.budgets
  );
}

export function TeamsSettingsPage({
  teams,
  canCreateTeam,
  planEnforcement = { status: "active" },
  selectedTeamId = null,
  onSelectTeam,
  onCreateTeam,
  onUpgradePlan,
  className,
}: TeamsSettingsPageProps) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<TeamsFilterKind>("all");

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";
  const createDisabled = !canCreateTeam || isReadOnlyDowngraded;

  const filteredTeams = useMemo(() => {
    const query = search.trim().toLowerCase();
    return teams.filter((team) => {
      if (filter === "team_private" && team.defaultVisibility !== "team_private") return false;
      if (filter === "company_open" && team.defaultVisibility !== "company_open") return false;
      if (filter === "low_trust_pod" && !team.isLowTrustPod) return false;
      if (!query) return true;
      return (
        team.name.toLowerCase().includes(query) ||
        team.slug.toLowerCase().includes(query) ||
        (team.description?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [teams, search, filter]);

  const filterButtons: Array<{ id: TeamsFilterKind; label: string; count: number }> = [
    { id: "all", label: "All teams", count: teams.length },
    {
      id: "team_private",
      label: "Team-private",
      count: teams.filter((t) => t.defaultVisibility === "team_private").length,
    },
    {
      id: "company_open",
      label: "Company-open",
      count: teams.filter((t) => t.defaultVisibility === "company_open").length,
    },
    {
      id: "low_trust_pod",
      label: "Low-trust pods",
      count: teams.filter((t) => t.isLowTrustPod).length,
    },
  ];

  return (
    <div className={cn("mx-auto flex w-full max-w-5xl flex-col gap-6", className)}>
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-section font-semibold tracking-title text-foreground">Teams</h1>
            <Badge variant="secondary">{teams.length}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Group humans and agents around shared connectors, secrets, record databases, and private workspaces.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="cta"
            size="sm"
            disabled={createDisabled}
            onClick={onCreateTeam}
            title={
              isReadOnlyDowngraded
                ? "Creating teams is paused while this workspace is on a downgraded plan."
                : !canCreateTeam
                  ? "Only company admins can create teams."
                  : undefined
            }
          >
            <Plus className="size-4" />
            New team
          </Button>
        </div>
      </div>

      {/* Plan downgrade read-only enforcement banner */}
      {isReadOnlyDowngraded && (
        <div
          role="status"
          className="flex flex-col gap-3 rounded-lg border border-warning/30 bg-warning-surface px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="space-y-0.5">
              <p className="font-medium text-foreground">
                Teams are in read-only enforcement mode
              </p>
              <p className="text-xs text-muted-foreground">
                {planEnforcement.reason ??
                  "Your workspace plan no longer includes Teams management. Existing team privacy boundaries and low-trust isolation remain strictly enforced, but creating or editing teams and memberships is paused."}
              </p>
            </div>
          </div>
          {onUpgradePlan && (
            <Button variant="outline" size="sm" className="shrink-0 bg-background" onClick={onUpgradePlan}>
              Upgrade plan
            </Button>
          )}
        </div>
      )}

      {/* Viewer notice when member lacks create permission (and not downgraded) */}
      {!canCreateTeam && !isReadOnlyDowngraded && (
        <div className="flex items-center gap-2.5 rounded-md border border-border bg-muted/50 px-3.5 py-2.5 text-xs text-muted-foreground">
          <Lock className="size-3.5 shrink-0" />
          <span>
            You can view teams you belong to and company-open teams. Ask a company admin to create new teams or change workspace-level team policies.
          </span>
        </div>
      )}

      {/* Empty state when no teams exist */}
      {teams.length === 0 ? (
        <Card className="py-10">
          <EmptyState
            icon={Users}
            title="No teams yet"
            message={
              canCreateTeam && !isReadOnlyDowngraded
                ? "Create a team to isolate sensitive projects, share team connectors, or quarantine low-trust intake agents."
                : "No teams have been created in this company yet. A company admin can set up teams here."
            }
            action={canCreateTeam && !isReadOnlyDowngraded ? "Create your first team" : undefined}
            onAction={canCreateTeam && !isReadOnlyDowngraded ? onCreateTeam : undefined}
          />
        </Card>
      ) : (
        <>
          {/* Canonical toolbar: search + filters */}
          <div
            data-canonical-toolbar=""
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="relative flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search teams by name or slug..."
                aria-label="Search teams"
                className="pl-9"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter teams">
              {filterButtons.map((item) => {
                const active = filter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFilter(item.id)}
                    aria-pressed={active}
                    className={cn(
                      "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
                      active
                        ? "border-border bg-selected text-foreground"
                        : "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <span>{item.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{item.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Team list */}
          {filteredTeams.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-6 py-10 text-center">
              <p className="text-sm font-medium text-foreground">No matching teams</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Try clearing your search or switching the visibility filter.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-4"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                }}
              >
                Reset filters
              </Button>
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border bg-card">
              <div className="divide-y divide-border">
                {filteredTeams.map((team) => {
                  const totalResources = countTotalResources(team);
                  const isSelected = selectedTeamId === team.id;

                  return (
                    <button
                      key={team.id}
                      type="button"
                      onClick={() => onSelectTeam?.(team)}
                      className={cn(
                        "flex w-full flex-col gap-3 px-4 py-3.5 text-left transition-colors sm:flex-row sm:items-center sm:justify-between",
                        isSelected ? "bg-selected" : "hover:bg-muted/60",
                      )}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <TeamBadge icon={team.icon} color={team.color} size="md" className="mt-0.5" />
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {team.name}
                            </span>
                            <span className="font-mono text-xs text-muted-foreground">
                              {team.slug}
                            </span>
                            {team.defaultVisibility === "team_private" ? (
                              <Badge variant="outline" className="gap-1 text-muted-foreground">
                                <Lock className="size-3" />
                                Team-private
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="gap-1 text-muted-foreground">
                                <Globe className="size-3" />
                                Company-open
                              </Badge>
                            )}
                            {team.isLowTrustPod && (
                              <Badge className="gap-1 border-warning/30 bg-warning-surface text-warning">
                                <ShieldAlert className="size-3" />
                                Low-trust pod
                              </Badge>
                            )}
                          </div>
                          {team.description && (
                            <p className="line-clamp-1 text-xs text-muted-foreground">
                              {team.description}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-4 pl-11 sm:pl-0">
                        {/* Split member counts: humans + agents */}
                        <div className="flex items-center gap-3 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1" title="Human members">
                            <User className="size-3.5" />
                            <span className="font-medium text-foreground">{team.humanCount}</span>
                            <span>{team.humanCount === 1 ? "human" : "humans"}</span>
                          </span>
                          <span className="inline-flex items-center gap-1" title="Agent members">
                            <Bot className="size-3.5" />
                            <span className="font-medium text-foreground">{team.agentCount}</span>
                            <span>{team.agentCount === 1 ? "agent" : "agents"}</span>
                          </span>
                        </div>

                        {/* Resource counts summary */}
                        <div
                          className="hidden items-center gap-2 border-l border-border pl-4 text-xs text-muted-foreground md:flex"
                          title="Shared team resources"
                        >
                          {team.resourceCounts.connectors > 0 && (
                            <span className="inline-flex items-center gap-1">
                              <Plug className="size-3" />
                              {team.resourceCounts.connectors}
                            </span>
                          )}
                          {team.resourceCounts.secrets > 0 && (
                            <span className="inline-flex items-center gap-1">
                              <KeyRound className="size-3" />
                              {team.resourceCounts.secrets}
                            </span>
                          )}
                          {team.resourceCounts.recordDatabases > 0 && (
                            <span className="inline-flex items-center gap-1">
                              <Database className="size-3" />
                              {team.resourceCounts.recordDatabases}
                            </span>
                          )}
                          <span>
                            {totalResources} {totalResources === 1 ? "resource" : "resources"}
                          </span>
                        </div>

                        <ChevronRight className="size-4 text-muted-foreground" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
