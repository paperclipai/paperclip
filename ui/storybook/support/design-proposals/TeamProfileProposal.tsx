import { useMemo, useState } from "react";
import {
  Activity as ActivityIcon,
  ArrowLeft,
  ArrowUpRight,
  Gauge,
  Globe,
  Lock,
  MessageSquare,
  Paperclip,
  PlayCircle,
  ReceiptText,
  ShieldAlert,
  ShieldCheck,
  UserRoundPen,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { agentIdentityChipClass } from "@/components/agents/AgentIdentityChip";
import { DesignPageShell } from "@/components/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { IssueStatusBadge } from "@/components/StatusBadge";
import {
  TeamDetailPanel,
  TeamMembershipList,
  TeamProfileView,
} from "@/components/teams";
import type { TeamMember } from "@/components/teams/types";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  addablePrincipalsFixture,
  peopleOpsBreakGlassFixture,
} from "../../fixtures/teams";
import {
  AGENTS_BY_ID,
  HUMANS_BY_ID,
  resolveTeamId,
  TEAM_DESCRIPTIONS,
  TEAM_TASKS,
  TEAMS_BY_ID,
  type TeamProfileProposalAgentId,
  type TeamProfileProposalHumanId,
  type TeamProfileProposalTeamId,
} from "../../fixtures/teamProfileProposal";
import { DesignProposalAccess } from "./DesignProposalAccess";
import { recentTasks } from "./task-page-data";

export type {
  TeamProfileProposalAgentId,
  TeamProfileProposalHumanId,
  TeamProfileProposalTeamId,
};

export type TeamProfileProposalSurface =
  | "team-profile"
  | "team-settings"
  | "agent-config"
  | "human-profile";

export interface TeamProfileProposalProps {
  initialSurface?: TeamProfileProposalSurface;
  initialTeamId?: TeamProfileProposalTeamId;
  initialAgentId?: TeamProfileProposalAgentId;
  initialAgentTab?: "overview" | "permissions";
  initialHumanId?: TeamProfileProposalHumanId;
  canManageSettings?: boolean;
  showBreakGlass?: boolean;
  mobile?: boolean;
}

function AgentMetricCard({
  icon: Icon,
  value,
  label,
  description,
}: {
  icon: typeof ActivityIcon;
  value: string;
  label: string;
  description: string;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
      <div className="flex items-center justify-between text-muted-foreground">
        <span className="text-xs font-medium">{label}</span>
        <Icon className="size-4" aria-hidden="true" />
      </div>
      <div className="text-2xl font-semibold tabular-nums text-foreground">{value}</div>
      <div className="text-xs text-muted-foreground">{description}</div>
    </div>
  );
}

function ProposalContent({
  initialSurface = "team-profile",
  initialTeamId = "team-sales",
  initialAgentId = "agent-deal-desk",
  initialAgentTab = "overview",
  initialHumanId = "user-elena",
  canManageSettings = true,
  showBreakGlass = false,
  mobile = false,
}: TeamProfileProposalProps) {
  const [surface, setSurface] = useState<TeamProfileProposalSurface>(initialSurface);
  const [teamId, setTeamId] = useState<TeamProfileProposalTeamId>(initialTeamId);
  const [agentId, setAgentId] = useState<TeamProfileProposalAgentId>(initialAgentId);
  const [agentTab, setAgentTab] = useState<"overview" | "permissions">(initialAgentTab);
  const [humanId, setHumanId] = useState<TeamProfileProposalHumanId>(initialHumanId);
  const [breakGlassActive, setBreakGlassActive] = useState(showBreakGlass);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const team = TEAMS_BY_ID[teamId];
  const agent = AGENTS_BY_ID[agentId];
  const human = HUMANS_BY_ID[humanId];

  const openTeamProfile = (nextTeamId: string) => {
    setStatusNotice(null);
    setTeamId(resolveTeamId(nextTeamId));
    setSurface("team-profile");
  };

  const openMember = (member: TeamMember) => {
    setStatusNotice(null);
    if (member.principalType === "agent") {
      const nextAgent: TeamProfileProposalAgentId =
        member.principalId === "agent-pipeline-analyst"
          ? "agent-pipeline-analyst"
          : member.principalId === "agent-inbound-email" ||
              member.principalId === "agent-ticket-classifier" ||
              member.principalId === "agent-webhook-intake"
            ? "agent-inbound-email"
            : "agent-deal-desk";
      setAgentId(nextAgent);
      setAgentTab("overview");
      setSurface("agent-config");
      return;
    }
    const nextHuman: TeamProfileProposalHumanId =
      member.principalId === "user-priya"
        ? "user-priya"
        : member.principalId === "user-claire"
          ? "user-claire"
          : "user-elena";
    setHumanId(nextHuman);
    setSurface("human-profile");
  };

  const pageTitle = useMemo(() => {
    if (surface === "team-profile") return `Teams / ${team.name}`;
    if (surface === "team-settings") return `Settings / Teams / ${team.name}`;
    if (surface === "agent-config") return `Agents / ${agent.name}`;
    return `Users / ${human.name}`;
  }, [surface, team.name, agent.name, human.name]);

  const mainContent = (
    <>
      {statusNotice ? (
        <div
          role="status"
          className="mx-auto mb-4 flex w-full max-w-5xl items-center justify-between gap-3 rounded-md border border-border bg-muted/50 px-3.5 py-2 text-xs text-foreground"
        >
          <span>{statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-muted-foreground hover:text-foreground"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {surface === "team-profile" ? (
        <TeamProfileView
          team={team}
          description={TEAM_DESCRIPTIONS[teamId]}
          tasks={TEAM_TASKS[teamId]}
          canManageSettings={canManageSettings}
          breakGlassContext={
            breakGlassActive && teamId === "team-people-ops" ? peopleOpsBreakGlassFixture : null
          }
          onOpenSettings={() => {
            setStatusNotice(null);
            setSurface("team-settings");
          }}
          onNewTask={() => setStatusNotice(`Drafting a new task for ${team.name}.`)}
          onSelectMember={openMember}
          onSelectTask={(task) =>
            setStatusNotice(`Opened ${task.identifier} — ${task.title}.`)
          }
          onSelectResource={(resource) =>
            setStatusNotice(`Opened shared resource "${resource.name}".`)
          }
          onExitBreakGlass={() => setBreakGlassActive(false)}
        />
      ) : null}

      {surface === "team-settings" ? (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 pb-10">
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              onClick={() => openTeamProfile(team.id)}
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              Back to {team.name} profile
            </Button>
          </div>
          <TeamDetailPanel
            team={team}
            addableCandidates={addablePrincipalsFixture}
            canManageMembers={canManageSettings}
            canEditSettings={canManageSettings}
            breakGlassContext={
              breakGlassActive && teamId === "team-people-ops" ? peopleOpsBreakGlassFixture : null
            }
            onExitBreakGlass={() => setBreakGlassActive(false)}
          />
        </div>
      ) : null}

      {surface === "agent-config" ? (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-10">
          {/* Agent Header matching AgentDetail.tsx */}
          <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3.5">
              <AgentAvatar
                agent={{ id: agent.id, name: agent.name }}
                size={64}
                className="shrink-0"
              />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="truncate text-2xl font-semibold tracking-title text-foreground">
                    {agent.name}
                  </h1>
                  {agent.isLowTrust ? (
                    <span className="inline-flex items-center gap-1 rounded-md border border-warning/30 bg-warning-surface px-2 py-0.5 text-xs font-medium text-warning">
                      <ShieldAlert className="size-3" aria-hidden="true" />
                      Low-trust review
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <span>{agent.harness}</span>
                  <span aria-hidden="true">·</span>
                  <span>{agent.title}</span>
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setStatusNotice(`Started chat with ${agent.name}.`)}
              >
                <MessageSquare className="size-3.5" aria-hidden="true" />
                Chat
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => setStatusNotice(`Creating a new task for ${agent.name}.`)}
              >
                <Paperclip className="size-3.5" aria-hidden="true" />
                New task
              </Button>
            </div>
          </header>

          <Tabs
            value={agentTab}
            onValueChange={(value) => setAgentTab(value as "overview" | "permissions")}
            className="w-full gap-6"
          >
            <TabsList variant="line" className="w-full justify-start border-b border-border pb-0">
              <TabsTrigger value="overview" className="flex-none px-3">
                Overview
              </TabsTrigger>
              <TabsTrigger value="permissions" className="flex-none px-3">
                Permissions / Trust
              </TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-6">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <AgentMetricCard
                  icon={ActivityIcon}
                  value={agent.activityWeek}
                  label="Activity"
                  description="Events this week"
                />
                <AgentMetricCard
                  icon={PlayCircle}
                  value={agent.runsWeek}
                  label="Runs"
                  description={agent.failedRuns}
                />
                <AgentMetricCard
                  icon={ReceiptText}
                  value={agent.costsMtd}
                  label="Costs"
                  description="Month to date"
                />
                <AgentMetricCard
                  icon={Gauge}
                  value={agent.budgetUsed}
                  label="Budget used"
                  description={agent.budgetHint}
                />

                {/* Profile panel with Reports to + Teams */}
                <section
                  aria-label="Profile"
                  className="flex flex-col rounded-lg border border-border bg-card sm:col-span-2"
                >
                  <div className="flex items-baseline justify-between gap-3 px-4 pt-4 pb-2">
                    <h2 className="text-sm font-semibold text-foreground">Profile</h2>
                    <span className="text-xs text-muted-foreground">
                      Created by {agent.createdBy} · {agent.createdAt}
                    </span>
                  </div>
                  <div className="flex flex-col gap-3 px-4 pb-4 text-sm">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-muted-foreground">Reports to:</span>
                      <div>
                        <span className={cn(agentIdentityChipClass, "border border-border bg-muted/40")}>
                          <AgentAvatar agent={agent.reportsTo} size={20} />
                          <span className="truncate">{agent.reportsTo.name}</span>
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5" data-testid="agent-profile-teams">
                      <span className="text-muted-foreground">Teams:</span>
                      <TeamMembershipList
                        teams={agent.teams}
                        singleTeamOnly={agent.isLowTrust}
                        onSelectTeam={(selected) => openTeamProfile(selected.id)}
                        onManageTeams={() => {
                          setTeamId(resolveTeamId(agent.teams[0]?.id ?? "team-sales"));
                          setSurface("team-settings");
                        }}
                      />
                    </div>
                  </div>
                </section>

                {/* Skills panel */}
                <section
                  aria-label="Skills"
                  className="flex flex-col rounded-lg border border-border bg-card sm:col-span-2"
                >
                  <div className="flex items-baseline justify-between gap-3 px-4 pt-4 pb-2">
                    <h2 className="text-sm font-semibold text-foreground">Skills</h2>
                    <span className="text-xs text-muted-foreground">
                      {agent.skills.length} enabled
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 px-4 pt-1 pb-4">
                    {agent.skills.map((skill) => (
                      <span
                        key={skill}
                        className="inline-flex h-7 items-center rounded-md border border-border bg-muted/40 px-2 text-xs text-foreground"
                      >
                        {skill}
                      </span>
                    ))}
                    <span className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground">
                      Explore skills <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </span>
                  </div>
                </section>
              </div>
            </TabsContent>

            <TabsContent value="permissions" className="space-y-6">
              <section
                aria-label="Trust level"
                className="rounded-lg border border-border bg-card p-5"
              >
                <div className="flex items-start gap-3">
                  {agent.isLowTrust ? (
                    <ShieldAlert className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden="true" />
                  ) : (
                    <ShieldCheck className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <div className="space-y-1">
                    <h2 className="text-sm font-semibold text-foreground">
                      {agent.isLowTrust ? "Low-trust review" : "Standard trust"}
                    </h2>
                    <p className="text-sm text-muted-foreground">
                      {agent.isLowTrust
                        ? "Confined to a single team. External writes and sensitive tool calls require human review."
                        : "Can participate in multiple teams and inherit shared projects, connectors, and routines."}
                    </p>
                  </div>
                </div>
              </section>

              <section
                aria-label="Teams and access scope"
                className="rounded-lg border border-border bg-card p-5"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-border pb-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Teams &amp; access scope</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Membership determines which private team resources {agent.name} can read or edit.
                    </p>
                  </div>
                  <span className="count-badge text-xs text-muted-foreground tabular-nums">
                    {agent.teams.length}
                  </span>
                </div>

                <ul className="divide-y divide-border">
                  {agent.teams.map((membership) => {
                    const detail = TEAMS_BY_ID[resolveTeamId(membership.id)];
                    return (
                      <li
                        key={membership.id}
                        className="flex flex-wrap items-center justify-between gap-3 py-3"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={`/teams/${membership.slug}`}
                              onClick={(event) => {
                                event.preventDefault();
                                openTeamProfile(membership.id);
                              }}
                              className="text-sm font-medium text-foreground no-underline hover:underline"
                            >
                              {membership.name}
                            </a>
                            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                              {membership.defaultVisibility === "team_private" ? (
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
                            {detail.sharedResources.length} shared resources · {detail.humanCount}{" "}
                            {detail.humanCount === 1 ? "person" : "people"} · {detail.agentCount}{" "}
                            {detail.agentCount === 1 ? "agent" : "agents"}
                          </p>
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {membership.role === "lead" ? "Lead" : "Member"}
                        </span>
                      </li>
                    );
                  })}
                </ul>

                {agent.isLowTrust ? (
                  <div className="mt-3 flex items-center gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground">
                    <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>
                      Low-trust agents can only belong to one team. Remove {agent.name} from{" "}
                      <span className="font-medium">{agent.teams[0]?.name}</span> before moving it.
                    </span>
                  </div>
                ) : null}
              </section>
            </TabsContent>
          </Tabs>
        </div>
      ) : null}

      {surface === "human-profile" ? (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-10 pb-10">
          {/* Hero matching UserProfile.tsx + Teams row */}
          <section className="flex flex-col gap-7 border-b border-border pb-8">
            <div className="flex flex-wrap items-start gap-5">
              <Avatar className="size-16 border border-border" size="lg">
                <AvatarFallback className="text-lg font-semibold">{human.initials}</AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h1 className="truncate text-2xl font-semibold text-foreground">{human.name}</h1>
                  <span className="text-sm text-muted-foreground">@{human.slug}</span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="truncate">{human.email}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {human.membershipRole} · active · {human.joinedLabel}
                  </span>
                </div>
                <div className="mt-3" data-testid="human-profile-teams">
                  <TeamMembershipList
                    teams={human.teams}
                    emptyLabel="Not on any teams"
                    onSelectTeam={(selected) => openTeamProfile(selected.id)}
                  />
                </div>
              </div>
              {human.isSelf ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setStatusNotice("Opened profile settings.")}
                >
                  <UserRoundPen className="size-3.5" aria-hidden="true" />
                  Edit profile
                </Button>
              ) : null}
            </div>

            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
              <div className="min-w-0">
                <div className="text-2xl font-semibold tabular-nums sm:text-3xl">
                  {human.stats.allTimeTokens}
                </div>
                <div className="mt-1 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">
                  All-time tokens
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground/70">
                  {human.stats.allTimeSpend}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-2xl font-semibold tabular-nums sm:text-3xl">
                  {human.stats.completed}
                </div>
                <div className="mt-1 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">
                  Completed
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground/70">
                  {human.stats.completionRate}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-2xl font-semibold tabular-nums sm:text-3xl">
                  {human.stats.openAssigned}
                </div>
                <div className="mt-1 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">
                  Open assigned
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground/70">
                  {human.stats.created}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-2xl font-semibold tabular-nums sm:text-3xl">
                  {human.stats.actions7d}
                </div>
                <div className="mt-1 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">
                  7-day actions
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground/70">
                  {human.stats.comments7d}
                </div>
              </div>
            </div>
          </section>

          <div className="grid gap-10 xl:grid-cols-2">
            <section>
              <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
                <h2 className="text-sm font-semibold text-foreground">Recent tasks</h2>
                <span className="count-badge text-xs text-muted-foreground tabular-nums">
                  {human.recentTasks.length}
                </span>
              </div>
              <ul className="divide-y divide-border">
                {human.recentTasks.map((task) => (
                  <li
                    key={task.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground">
                        {task.identifier}
                      </span>
                      <span className="truncate text-sm text-foreground">{task.title}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <IssueStatusBadge status={task.status} />
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {task.updated}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            <section>
              <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
                <h2 className="text-sm font-semibold text-foreground">Recent activity</h2>
                <span className="count-badge text-xs text-muted-foreground tabular-nums">
                  {human.recentActivity.length}
                </span>
              </div>
              <ul className="divide-y divide-border">
                {human.recentActivity.map((event) => (
                  <li
                    key={event.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm text-foreground">{event.action}</div>
                      <div className="truncate text-xs text-muted-foreground">{event.target}</div>
                    </div>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {event.created}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      ) : null}
    </>
  );

  if (mobile) {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <header className="sticky top-0 z-10 flex h-12 items-center border-b border-border bg-background/95 px-4 backdrop-blur-sm">
          <span className="truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {pageTitle}
          </span>
        </header>
        <main className="px-4 py-5">{mainContent}</main>
      </div>
    );
  }

  return (
    <DesignPageShell
      title={pageTitle}
      sidebarStorageKey="paperclip.design-proposal.team-profile.width"
      sidebar={
        <DesignSidebar
          recentTasks={recentTasks.map((item) => item.issue)}
          onNewTask={() => setStatusNotice(`New task composer opened for ${team.name}.`)}
        />
      }
    >
      {mainContent}
    </DesignPageShell>
  );
}

export function TeamProfileProposal(props: TeamProfileProposalProps) {
  return (
    <DesignProposalAccess>
      <ProposalContent {...props} />
    </DesignProposalAccess>
  );
}
