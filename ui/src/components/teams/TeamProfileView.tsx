import { useEffect, useMemo, useState, type MouseEvent } from "react";
import {
  ArrowRight,
  CalendarClock,
  Cpu,
  Database,
  DollarSign,
  FolderKanban,
  Globe,
  Hash,
  KeyRound,
  Lock,
  Plug,
  Plus,
  Settings,
  ShieldAlert,
} from "lucide-react";
import type { AgentAppearance } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials } from "@/components/Identity";
import { QueryErrorState } from "@/components/QueryView";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { userProfilePath } from "@/lib/userProfileLinks";
import { cn, formatCents } from "@/lib/utils";
import { TeamBadge } from "./TeamBadge";
import { TeamBreakGlassBanner } from "./TeamBreakGlassDialog";
import type {
  ResourceAccessLevel,
  TeamBreakGlassContext,
  TeamDetail,
  TeamMember,
  TeamResourceKind,
  TeamSharedResource,
} from "./types";

export interface TeamProfileTask {
  id: string;
  identifier: string;
  title: string;
  status: string;
  updatedLabel: string;
  assignee?: {
    type: "user" | "agent";
    id: string;
    name: string;
    avatarUrl?: string | null;
    avatarInitials?: string;
    appearance?: AgentAppearance | null;
  } | null;
}

export interface TeamProfileViewProps {
  team: TeamDetail;
  description?: string | null;
  tasks?: TeamProfileTask[] | null;
  sharedResourcesAvailable?: boolean;
  canManageSettings?: boolean;
  breakGlassContext?: TeamBreakGlassContext | null;
  settingsHref?: string;
  onOpenSettings?: () => void;
  onNewTask?: () => void;
  onSelectMember?: (member: TeamMember) => void;
  onSelectTask?: (task: TeamProfileTask) => void;
  onSelectResource?: (resource: TeamSharedResource) => void;
  onExitBreakGlass?: () => void;
  peopleError?: unknown;
  onRetryPeople?: () => void;
  agentsError?: unknown;
  onRetryAgents?: () => void;
  memberHref?: (member: TeamMember) => string;
  className?: string;
}

const INITIAL_VISIBLE_ROWS = 25;

function isPlainLeftClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

const RESOURCE_META: Record<TeamResourceKind, { label: string; Icon: typeof FolderKanban }> = {
  project: { label: "Project", Icon: FolderKanban },
  connector: { label: "Connector", Icon: Plug },
  secret: { label: "Secret", Icon: KeyRound },
  record_database: { label: "Database", Icon: Database },
  routine: { label: "Routine", Icon: CalendarClock },
  environment: { label: "Environment", Icon: Cpu },
  budget: { label: "Budget", Icon: DollarSign },
  channel: { label: "Channel", Icon: Hash },
  task: { label: "Task", Icon: FolderKanban },
};

const ACCESS_LEVEL_LABELS: Record<ResourceAccessLevel, string> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Can manage",
  use: "Can use",
};

function StatCell({
  label,
  value,
  hint,
  barPercent,
}: {
  label: string;
  value: string;
  hint?: string;
  barPercent?: number | null;
}) {
  return (
    <div className="min-w-0">
      <div className="text-2xl font-semibold tabular-nums text-foreground">{value}</div>
      <div className="mt-1 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      {hint ? <div className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</div> : null}
      {barPercent !== undefined && barPercent !== null ? (
        <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full transition-all",
              barPercent >= 90 ? "bg-destructive" : barPercent >= 75 ? "bg-warning" : "bg-foreground/75",
            )}
            style={{ width: `${Math.min(100, Math.max(0, barPercent))}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

function defaultMemberHref(member: TeamMember): string {
  if (member.principalType === "agent") {
    return `/agents/${encodeURIComponent(member.principalId)}/overview`;
  }
  return userProfilePath({ id: member.principalId });
}

export function TeamProfileView({
  team,
  description,
  tasks,
  sharedResourcesAvailable = true,
  canManageSettings = true,
  breakGlassContext = null,
  settingsHref,
  onOpenSettings,
  onNewTask,
  onSelectMember,
  onSelectTask,
  onSelectResource,
  onExitBreakGlass,
  peopleError = null,
  onRetryPeople,
  agentsError = null,
  onRetryAgents,
  memberHref = defaultMemberHref,
  className,
}: TeamProfileViewProps) {
  const [visibleTaskCount, setVisibleTaskCount] = useState(INITIAL_VISIBLE_ROWS);
  const [visibleResourceCount, setVisibleResourceCount] = useState(INITIAL_VISIBLE_ROWS);
  const [visiblePeopleCount, setVisiblePeopleCount] = useState(INITIAL_VISIBLE_ROWS);
  const [visibleAgentCount, setVisibleAgentCount] = useState(INITIAL_VISIBLE_ROWS);

  useEffect(() => {
    setVisibleTaskCount(INITIAL_VISIBLE_ROWS);
    setVisibleResourceCount(INITIAL_VISIBLE_ROWS);
    setVisiblePeopleCount(INITIAL_VISIBLE_ROWS);
    setVisibleAgentCount(INITIAL_VISIBLE_ROWS);
  }, [team.id]);

  const tasksAvailable = Array.isArray(tasks);
  const taskList = tasksAvailable ? tasks : [];

  const people = useMemo(
    () =>
      [...team.members]
        .filter((m) => m.principalType === "user")
        .sort((a, b) => (a.role === b.role ? a.displayName.localeCompare(b.displayName) : a.role === "lead" ? -1 : 1)),
    [team.members],
  );

  const agents = useMemo(
    () =>
      [...team.members]
        .filter((m) => m.principalType === "agent")
        .sort((a, b) => (a.role === b.role ? a.displayName.localeCompare(b.displayName) : a.role === "lead" ? -1 : 1)),
    [team.members],
  );

  const activeTaskStats = useMemo(() => {
    if (!tasksAvailable) return "Unavailable";
    const blocked = taskList.filter((t) => t.status === "blocked").length;
    const inReview = taskList.filter((t) => t.status === "in_review").length;
    const inProgress = taskList.filter((t) => t.status === "in_progress").length;
    const parts: string[] = [];
    if (blocked > 0) parts.push(`${blocked} blocked`);
    if (inReview > 0) parts.push(`${inReview} in review`);
    if (parts.length === 0 && inProgress > 0) parts.push(`${inProgress} in progress`);
    return parts.join(" · ") || (taskList.length === 0 ? "No active tasks" : "On track");
  }, [tasksAvailable, taskList]);

  const resourceSummary = useMemo(() => {
    if (!sharedResourcesAvailable) return "Unavailable";
    if (team.sharedResources.length === 0) return "Nothing shared yet";
    const counts = new Map<string, number>();
    for (const res of team.sharedResources) {
      const label = RESOURCE_META[res.kind]?.label.toLowerCase() ?? res.kind;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()]
      .slice(0, 3)
      .map(([kind, count]) => `${count} ${count === 1 ? kind : `${kind}s`}`)
      .join(" · ");
  }, [sharedResourcesAvailable, team.sharedResources]);

  const spendAvailable =
    (team.spentMonthlyCents !== undefined && team.spentMonthlyCents !== null) ||
    (team.monthlyBudgetCents !== undefined && team.monthlyBudgetCents !== null);

  const budgetPercent =
    team.monthlyBudgetCents && team.monthlyBudgetCents > 0
      ? Math.round(((team.spentMonthlyCents ?? 0) / team.monthlyBudgetCents) * 100)
      : null;

  const resolvedSettingsHref = settingsHref ?? `/company/settings/teams/${encodeURIComponent(team.id)}`;
  const totalMembers = people.length + agents.length;

  const visibleTasks = taskList.slice(0, visibleTaskCount);
  const remainingTasks = Math.max(0, taskList.length - visibleTasks.length);
  const visibleResources = team.sharedResources.slice(0, visibleResourceCount);
  const remainingResources = Math.max(0, team.sharedResources.length - visibleResources.length);
  const visiblePeople = people.slice(0, visiblePeopleCount);
  const remainingPeople = Math.max(0, people.length - visiblePeople.length);
  const visibleAgents = agents.slice(0, visibleAgentCount);
  const remainingAgents = Math.max(0, agents.length - visibleAgents.length);

  return (
    <div className={cn("mx-auto flex w-full max-w-5xl flex-col gap-8 pb-10", className)}>
      {breakGlassContext ? (
        <TeamBreakGlassBanner context={breakGlassContext} onExit={onExitBreakGlass} />
      ) : null}

      <section className="flex flex-col gap-6 border-b border-border pb-7">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <TeamBadge size="md" className="mt-0.5 size-11 rounded-lg [&>svg]:size-5" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <h1 className="truncate text-2xl font-semibold tracking-title text-foreground">
                  {team.name}
                </h1>
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground">
                  {team.defaultVisibility === "team_private" ? (
                    <>
                      <Lock className="size-3" aria-hidden="true" />
                      Private
                    </>
                  ) : (
                    <>
                      <Globe className="size-3" aria-hidden="true" />
                      Open to company
                    </>
                  )}
                </span>
                {team.isLowTrustPod ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-warning/30 bg-warning-surface px-2 py-0.5 text-xs font-medium text-warning">
                    <ShieldAlert className="size-3" aria-hidden="true" />
                    Low-trust pod
                  </span>
                ) : null}
              </div>
              {description ? (
                <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">{description}</p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {canManageSettings ? (
              <Button asChild variant="outline" size="sm">
                <Link
                  to={resolvedSettingsHref}
                  onClick={
                    onOpenSettings
                      ? (event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          onOpenSettings();
                        }
                      : undefined
                  }
                >
                  <Settings className="size-3.5" aria-hidden="true" />
                  Team settings
                </Link>
              </Button>
            ) : null}
            {onNewTask ? (
              <Button type="button" size="sm" onClick={onNewTask}>
                <Plus className="size-3.5" aria-hidden="true" />
                New task
              </Button>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-6 lg:grid-cols-4">
          <StatCell
            label="Members"
            value={String(totalMembers)}
            hint={`${people.length} ${people.length === 1 ? "person" : "people"}${agents.length > 0 ? ` · ${agents.length} ${agents.length === 1 ? "agent" : "agents"}` : ""}`}
          />
          <StatCell
            label="Active tasks"
            value={tasksAvailable ? String(taskList.length) : "—"}
            hint={activeTaskStats}
          />
          <StatCell
            label="Shared resources"
            value={sharedResourcesAvailable ? String(team.sharedResources.length) : "—"}
            hint={resourceSummary}
          />
          <StatCell
            label="Monthly spend"
            value={
              spendAvailable
                ? formatCents(team.spentMonthlyCents ?? 0)
                : "—"
            }
            hint={
              !spendAvailable
                ? "Unavailable"
                : team.monthlyBudgetCents
                  ? `${budgetPercent ?? 0}% of ${formatCents(team.monthlyBudgetCents)} cap`
                  : "No monthly cap"
            }
            barPercent={spendAvailable ? budgetPercent : null}
          />
        </div>
      </section>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-3">
        <div className="space-y-9 lg:col-span-2">
          <section aria-label="Active tasks">
            <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
              <h2 className="text-sm font-semibold text-foreground">Active tasks</h2>
              <span className="count-badge text-xs text-muted-foreground tabular-nums">
                {tasksAvailable ? taskList.length : "—"}
              </span>
            </div>

            {!tasksAvailable ? (
              <div className="flex flex-wrap items-center justify-between gap-3 py-6 text-sm text-muted-foreground">
                <span>Active team tasks are not available on this profile yet.</span>
                {onNewTask ? (
                  <Button type="button" variant="outline" size="sm" onClick={onNewTask}>
                    <Plus className="size-3.5" aria-hidden="true" />
                    New task
                  </Button>
                ) : null}
              </div>
            ) : taskList.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 py-6 text-sm text-muted-foreground">
                <span>No active tasks for {team.name} yet.</span>
                {onNewTask ? (
                  <Button type="button" variant="outline" size="sm" onClick={onNewTask}>
                    <Plus className="size-3.5" aria-hidden="true" />
                    Create first task
                  </Button>
                ) : null}
              </div>
            ) : (
              <>
                <ul className="divide-y divide-border">
                  {visibleTasks.map((task) => {
                  const rowContent = (
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-3">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">
                          {task.identifier}
                        </span>
                        <span className="truncate text-sm font-medium text-foreground">
                          {task.title}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        {task.assignee ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                            {task.assignee.type === "agent" ? (
                              <AgentAvatar
                                agent={{
                                  id: task.assignee.id,
                                  name: task.assignee.name,
                                  appearance: task.assignee.appearance,
                                }}
                                size={20}
                              />
                            ) : (
                              <Avatar size="xs" aria-hidden="true">
                                {task.assignee.avatarUrl ? (
                                  <AvatarImage src={task.assignee.avatarUrl} alt="" />
                                ) : null}
                                <AvatarFallback>
                                  {task.assignee.avatarInitials ?? deriveInitials(task.assignee.name)}
                                </AvatarFallback>
                              </Avatar>
                            )}
                            <span className="hidden max-w-28 truncate sm:inline">
                              {task.assignee.name}
                            </span>
                          </span>
                        ) : null}
                        <IssueStatusBadge status={task.status} />
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {task.updatedLabel}
                        </span>
                      </div>
                    </div>
                  );

                  return (
                    <li key={task.id}>
                      {onSelectTask ? (
                        <button
                          type="button"
                          onClick={() => onSelectTask(task)}
                          className="w-full text-left transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {rowContent}
                        </button>
                      ) : (
                        rowContent
                      )}
                    </li>
                  );
                })}
                </ul>
                {remainingTasks > 0 ? (
                  <div className="pt-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setVisibleTaskCount((count) => count + INITIAL_VISIBLE_ROWS)}
                    >
                      Show more tasks ({remainingTasks} remaining)
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          <section aria-label="Shared resources">
            <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
              <h2 className="text-sm font-semibold text-foreground">Shared resources</h2>
              <span className="count-badge text-xs text-muted-foreground tabular-nums">
                {sharedResourcesAvailable ? team.sharedResources.length : "—"}
              </span>
            </div>

            {!sharedResourcesAvailable ? (
              <p className="py-6 text-sm text-muted-foreground">
                Shared resources for {team.name} are not available on this profile yet.
              </p>
            ) : team.sharedResources.length === 0 ? (
              <p className="py-6 text-sm text-muted-foreground">
                No projects, connectors, or databases are shared with {team.name} yet.
              </p>
            ) : (
              <>
                <ul className="divide-y divide-border">
                  {visibleResources.map((resource) => {
                  const meta = RESOURCE_META[resource.kind];
                  const Icon = meta.Icon;
                  const row = (
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted/40 text-muted-foreground">
                          <Icon className="size-3.5" aria-hidden="true" />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-foreground">
                            {resource.name}
                          </div>
                          <div className="text-xs text-muted-foreground">{meta.label}</div>
                        </div>
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {ACCESS_LEVEL_LABELS[resource.accessLevel]}
                      </span>
                    </div>
                  );

                  return (
                    <li key={resource.id}>
                      {onSelectResource ? (
                        <button
                          type="button"
                          onClick={() => onSelectResource(resource)}
                          className="w-full text-left transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {row}
                        </button>
                      ) : (
                        row
                      )}
                    </li>
                  );
                })}
                </ul>
                {remainingResources > 0 ? (
                  <div className="pt-3">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setVisibleResourceCount((count) => count + INITIAL_VISIBLE_ROWS)
                      }
                    >
                      Show more resources ({remainingResources} remaining)
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>

        <aside className="space-y-7 lg:col-span-1" aria-label="Team roster">
          <section aria-label="People">
            <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
              <h2 className="text-sm font-semibold text-foreground">People</h2>
              <span className="count-badge text-xs text-muted-foreground tabular-nums">
                {people.length}
              </span>
            </div>

            {peopleError ? (
              <div className="pt-3">
                <QueryErrorState
                  error={peopleError}
                  size="inline"
                  action="load people details"
                  onRetry={onRetryPeople}
                />
              </div>
            ) : null}

            {people.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">No people in this team yet.</p>
            ) : (
              <>
                <ul className="divide-y divide-border/70">
                  {visiblePeople.map((person) => {
                    const href = memberHref(person);
                    const content = (
                      <div className="flex items-center justify-between gap-2.5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Avatar size="sm" aria-hidden="true">
                            {person.avatarUrl ? <AvatarImage src={person.avatarUrl} alt="" /> : null}
                            <AvatarFallback>
                              {person.avatarInitials ?? deriveInitials(person.displayName)}
                            </AvatarFallback>
                          </Avatar>
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">
                              {person.displayName}
                            </div>
                            {person.email ? (
                              <div className="truncate text-xs text-muted-foreground">
                                {person.email}
                              </div>
                            ) : null}
                          </div>
                        </div>
                        {person.role === "lead" ? (
                          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-(length:--text-nano) font-medium text-muted-foreground">
                            Lead
                          </span>
                        ) : null}
                      </div>
                    );

                    return (
                      <li key={person.id}>
                        <Link
                          to={href}
                          onClick={
                            onSelectMember
                              ? (event) => {
                                  if (!isPlainLeftClick(event)) return;
                                  event.preventDefault();
                                  onSelectMember(person);
                                }
                              : undefined
                          }
                          className="block rounded-md px-1.5 -mx-1.5 no-underline transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {content}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
                {remainingPeople > 0 ? (
                  <div className="pt-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setVisiblePeopleCount((count) => count + INITIAL_VISIBLE_ROWS)}
                    >
                      Show more people ({remainingPeople} remaining)
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          <section aria-label="Agents">
            <div className="flex items-baseline justify-between gap-3 border-b border-border pb-3">
              <h2 className="text-sm font-semibold text-foreground">Agents</h2>
              <span className="count-badge text-xs text-muted-foreground tabular-nums">
                {agents.length}
              </span>
            </div>

            {agentsError ? (
              <div className="pt-3">
                <QueryErrorState
                  error={agentsError}
                  size="inline"
                  action="load agent details"
                  onRetry={onRetryAgents}
                />
              </div>
            ) : null}

            {agents.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">No agents assigned to this team.</p>
            ) : (
              <>
                <ul className="divide-y divide-border/70">
                  {visibleAgents.map((agent) => {
                    const href = memberHref(agent);
                    const isLowTrust = agent.trustLevel === "low_trust_review";
                    const content = (
                      <div className="flex items-center justify-between gap-2.5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <AgentAvatar
                            agent={{
                              id: agent.principalId,
                              name: agent.displayName,
                              appearance: agent.appearance,
                            }}
                            size={24}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">
                              {agent.displayName}
                            </div>
                            {isLowTrust ? (
                              <div className="flex items-center gap-1 text-xs text-warning">
                                <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
                                <span>Low-trust · Single team</span>
                              </div>
                            ) : null}
                          </div>
                        </div>
                        {agent.role === "lead" ? (
                          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-(length:--text-nano) font-medium text-muted-foreground">
                            Lead
                          </span>
                        ) : null}
                      </div>
                    );

                    return (
                      <li key={agent.id}>
                        <Link
                          to={href}
                          onClick={
                            onSelectMember
                              ? (event) => {
                                  if (!isPlainLeftClick(event)) return;
                                  event.preventDefault();
                                  onSelectMember(agent);
                                }
                              : undefined
                          }
                          className="block rounded-md px-1.5 -mx-1.5 no-underline transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {content}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
                {remainingAgents > 0 ? (
                  <div className="pt-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setVisibleAgentCount((count) => count + INITIAL_VISIBLE_ROWS)}
                    >
                      Show more agents ({remainingAgents} remaining)
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          {canManageSettings ? (
            <div className="pt-1">
              <Link
                to={resolvedSettingsHref}
                onClick={
                  onOpenSettings
                    ? (event) => {
                        if (!isPlainLeftClick(event)) return;
                        event.preventDefault();
                        onOpenSettings();
                      }
                    : undefined
                }
                className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Manage members &amp; settings
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
