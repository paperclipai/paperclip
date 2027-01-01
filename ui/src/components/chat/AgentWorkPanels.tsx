import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpDown, File, FileText, Image, Search, Video } from "lucide-react";
import type { Agent, CompactIssue, CompanyArtifact, Issue } from "@paperclipai/shared";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { AgentAvatar, type AvatarAgent } from "@/components/AgentAvatar";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorProjectTasksPanel";
import { IssueFiltersPopover } from "@/components/IssueFiltersPopover";
import { StatusIcon } from "@/components/StatusIcon";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  countActiveIssueFilters,
  defaultIssueFilterState,
  issueStatusOrder,
  issueUpdatedTime,
  issueUpdatedTimeRange,
  type IssueFilterState,
} from "@/lib/issue-filters";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { cn, formatDate, relativeTime } from "@/lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { useIssueUpdatedFilterNow } from "@/hooks/useIssueUpdatedFilterNow";

type AgentPanelTask = CompactIssue | Issue;
const EMPTY_AGENT_TASKS: CompactIssue[] = [];

/**
 * The agent-scoped side panels shown beside an agent chat: every task the
 * agent has worked on, and every artifact it produced. Both are card stacks
 * so the chat's right column reads as "what this agent has been doing"
 * rather than the properties of the conversation issue itself.
 */

const AGENT_TASK_LIMIT = 200;
const ARTIFACT_PAGE_SIZE = 100;
const ARTIFACT_MAX_PAGES = 5;

export type AgentTaskSortField = "updated" | "created" | "status" | "title";

const SORT_OPTIONS: ReadonlyArray<[AgentTaskSortField, string]> = [
  ["updated", "Last updated"],
  ["created", "Created"],
  ["status", "Status"],
  ["title", "Title"],
];

const STATUS_ORDER_INDEX = new Map(issueStatusOrder.map((status, index) => [status, index]));

export function sortAgentTasks<T extends AgentPanelTask>(
  tasks: readonly T[],
  field: AgentTaskSortField,
  dir: "asc" | "desc",
): T[] {
  if (tasks.length <= 1) return [...tasks];
  const sign = dir === "asc" ? 1 : -1;
  if (field === "title") {
    return [...tasks].sort((a, b) => sign * a.title.localeCompare(b.title));
  }
  const keyed = tasks.map((task, index) => ({
    task,
    index,
    key:
      field === "status"
        ? (STATUS_ORDER_INDEX.get(task.status) ?? -1)
        : field === "created"
          ? new Date(task.createdAt).getTime()
          : new Date(task.updatedAt).getTime(),
  }));
  keyed.sort((a, b) => sign * (a.key - b.key) || a.index - b.index);
  return keyed.map((entry) => entry.task);
}

function PanelMessage({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "error" }) {
  return (
    <p className={cn("px-1 py-6 text-center text-sm", tone === "error" ? "text-destructive" : "text-muted-foreground")}>
      {children}
    </p>
  );
}

const cardClassName =
  "flex flex-col gap-1 rounded-lg border border-border bg-card p-3 transition-colors hover:border-foreground/20 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function filterCompactAgentTasks<T extends AgentPanelTask>(
  tasks: readonly T[],
  state: IssueFilterState,
  now?: Date,
): T[] {
  const updatedRange = issueUpdatedTimeRange(state, now);
  const statusSet = state.statuses.length > 0 ? new Set(state.statuses) : null;
  const prioritySet = state.priorities.length > 0 ? new Set(state.priorities) : null;
  const hasAssigneeFilter = state.assignees.length > 0;
  let includeUnassigned = false;
  let assigneeAgentIds: Set<string> | null = null;
  if (hasAssigneeFilter) {
    assigneeAgentIds = new Set<string>();
    for (const assignee of state.assignees) {
      if (assignee === "__unassigned") {
        includeUnassigned = true;
      } else {
        assigneeAgentIds.add(assignee);
      }
    }
  }
  const hasCreatorFilter = state.creators.length > 0;
  let creatorAgentIds: Set<string> | null = null;
  let creatorUserIds: Set<string> | null = null;
  if (hasCreatorFilter) {
    creatorAgentIds = new Set<string>();
    creatorUserIds = new Set<string>();
    for (const creator of state.creators) {
      if (creator.startsWith("agent:")) {
        creatorAgentIds.add(creator.slice("agent:".length));
      } else if (creator.startsWith("user:")) {
        creatorUserIds.add(creator.slice("user:".length));
      }
    }
  }
  const projectSet = state.projects.length > 0 ? new Set(state.projects) : null;

  return tasks.filter((task) => {
    if (updatedRange) {
      const time = new Date(
        issueUpdatedTime(
          task as Pick<Issue, "updatedAt" | "lastActivityAt" | "lastExternalCommentAt">,
        ),
      ).getTime();
      if (!Number.isFinite(time)) return false;
      if (updatedRange.start != null && time < updatedRange.start) return false;
      if (updatedRange.end != null && time >= updatedRange.end) return false;
    }
    if (state.liveOnly && !task.executionRunId && !task.checkoutRunId) return false;
    if (state.routineTasksOnly && task.originKind !== "routine_execution") return false;
    if (statusSet && !statusSet.has(task.displayStatus ?? task.status)) {
      return false;
    }
    if (prioritySet && !prioritySet.has(task.priority)) return false;
    if (hasAssigneeFilter) {
      const isUnassigned = !task.assigneeAgentId && !task.assigneeUserId;
      const matchesAssignee =
        (includeUnassigned && isUnassigned)
        || (task.assigneeAgentId != null && (assigneeAgentIds?.has(task.assigneeAgentId) ?? false));
      if (!matchesAssignee) return false;
    }
    if (hasCreatorFilter) {
      const matchesCreator =
        (task.createdByAgentId != null && (creatorAgentIds?.has(task.createdByAgentId) ?? false))
        || (task.createdByUserId != null && (creatorUserIds?.has(task.createdByUserId) ?? false));
      if (!matchesCreator) return false;
    }
    if (projectSet && (task.projectId == null || !projectSet.has(task.projectId))) {
      return false;
    }
    return true;
  });
}

export function AgentTaskCard({
  task,
  assigneeAgent,
}: {
  task: AgentPanelTask;
  assigneeAgent?: AvatarAgent | null;
}) {
  const assigneeLabel = assigneeAgent?.name?.trim() || "Agent";
  return (
    <Link
      // design-allow(card-pattern): navigation <Link> card; Card renders a div and would break anchor semantics
      to={`/issues/${task.identifier ?? task.id}`}
      disableIssueQuicklook
      target="_blank"
      rel="noreferrer"
      data-testid="agent-task-card"
      className={cardClassName}
    >
      <div className="flex min-w-0 items-start gap-2">
        <StatusIcon
          {...taskStatusIconProps(task)}
          className="mt-0.5 shrink-0"
        />
        <span className={cn("min-w-0 flex-1 line-clamp-2 text-sm font-medium text-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>
          {task.title}
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 pl-6 text-xs text-muted-foreground">
        {assigneeAgent ? (
          <>
            <span
              data-slot="task-assignee-indicator"
              title={`Assigned to ${assigneeLabel}`}
              className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
            >
              <AgentAvatar agent={assigneeAgent} size={16} label={`Assigned to ${assigneeLabel}`} />
              {assigneeAgent.name ? <span className="truncate">{assigneeAgent.name}</span> : null}
            </span>
            <span aria-hidden className="shrink-0">·</span>
          </>
        ) : null}
        <time className="shrink-0" dateTime={new Date(task.updatedAt).toISOString()} title={new Date(task.updatedAt).toLocaleString()}>
          {relativeTime(task.updatedAt)}
        </time>
      </div>
    </Link>
  );
}

export function AgentTasksPanel({
  companyId,
  agentId,
  projectId,
  excludeIssueId,
}: {
  companyId: string;
  agentId: string;
  projectId?: string | null;
  /** The conversation issue itself, which is not one of the agent's tasks. */
  excludeIssueId?: string;
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<IssueFilterState>(defaultIssueFilterState);
  const [sortField, setSortField] = useState<AgentTaskSortField>("updated");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const isProjectScoped = Boolean(projectId);

  const tasksQuery = useQuery({
    queryKey: isProjectScoped
      ? ([...queryKeys.issues.listByProject(companyId, projectId!), "agent-panel", "index"] as const)
      : ([...queryKeys.issues.listParticipatedByAgent(companyId, agentId), "index"] as const),
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        companyId,
        {
          ...(isProjectScoped ? { projectId: projectId! } : { participantAgentId: agentId }),
          projection: "index",
          sortField: "updated",
          sortDir: "desc",
          limit: AGENT_TASK_LIMIT,
        },
        { signal },
      ),
  });
  const tasksView = useQueryView(tasksQuery);
  const projectsQuery = useQuery({
    ...companyProjectsQuery(companyId),
    enabled: !isProjectScoped,
  });

  const agentTasks = tasksQuery.data ?? EMPTY_AGENT_TASKS;
  const hasAssignedAgents = useMemo(
    () => agentTasks.some((task) => Boolean(task.assigneeAgentId)),
    [agentTasks],
  );
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId),
    enabled: hasAssignedAgents,
  });
  const agentById = useMemo(
    () => new Map<string, Agent>((agentsQuery.data ?? []).map((agent) => [agent.id, agent])),
    [agentsQuery.data],
  );
  const updatedFilterNow = useIssueUpdatedFilterNow(agentTasks, filters.updatedWithin);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const scoped = agentTasks.filter((task) => {
      if (task.id === excludeIssueId) return false;
      if (!needle) return true;
      return task.title.toLowerCase().includes(needle)
        || (task.identifier ?? "").toLowerCase().includes(needle);
    });
    return sortAgentTasks(filterCompactAgentTasks(scoped, filters, updatedFilterNow), sortField, sortDir);
  }, [agentTasks, excludeIssueId, query, filters, sortField, sortDir, updatedFilterNow]);

  const activeFilterCount = countActiveIssueFilters(filters);
  const total = useMemo(() => {
    let count = 0;
    for (const task of agentTasks) {
      if (task.id !== excludeIssueId) count += 1;
    }
    return count;
  }, [agentTasks, excludeIssueId]);
  const projectOptions = useMemo(
    () => projectsQuery.data?.map((project) => ({ id: project.id, name: project.name })),
    [projectsQuery.data],
  );
  const handleFilterChange = useCallback(
    (patch: Partial<IssueFilterState>) => setFilters((current) => ({ ...current, ...patch })),
    [],
  );
  // Search and filters run on the most recently updated tasks only.
  const capped = agentTasks.length >= AGENT_TASK_LIMIT;

  return (
    <section className="flex flex-col gap-3" aria-label={isProjectScoped ? "Project tasks" : "Agent tasks"}>
      <div className="flex items-center gap-1">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
            className="h-8 pl-7 text-sm"
          />
        </div>
        <IssueFiltersPopover
          state={filters}
          onChange={handleFilterChange}
          activeFilterCount={activeFilterCount}
          projects={projectOptions}
          enableExternalObjectFilters={false}
          enableLiveRunsFilter={false}
          buttonVariant="outline"
          iconOnly
          presentation="streamlined"
        />
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="icon" className="h-8 w-8 shrink-0" title="Sort" aria-label="Sort tasks">
              <ArrowUpDown className="h-3.5 w-3.5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-48 p-0">
            <div className="space-y-0.5 p-2">
              {SORT_OPTIONS.map(([field, label]) => (
                <button
                  key={field}
                  type="button"
                  className={cn(
                    "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-sm",
                    sortField === field ? "bg-accent/50 text-foreground" : "text-muted-foreground hover:bg-accent/50",
                  )}
                  onClick={() => {
                    if (sortField === field) setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortField(field);
                      setSortDir(field === "updated" || field === "created" ? "desc" : "asc");
                    }
                  }}
                >
                  <span>{label}</span>
                  {sortField === field ? (
                    <span className="text-xs text-muted-foreground">{sortDir === "asc" ? "↑" : "↓"}</span>
                  ) : null}
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {tasksView.kind === "loading" || tasksView.kind === "reconnecting" ? (
        <PanelMessage>Loading tasks…</PanelMessage>
      ) : tasksView.kind === "error" ? (
        <div className="py-4">
          <QueryErrorState
            error={tasksQuery.error}
            action="load this agent's tasks"
            onRetry={tasksView.retry}
            retrying={tasksView.isFetching}
          />
        </div>
      ) : total === 0 ? (
        <PanelMessage>
          {isProjectScoped ? "This project doesn't have any tasks yet." : "This agent hasn't worked on any tasks yet."}
        </PanelMessage>
      ) : visible.length === 0 ? (
        <PanelMessage>
          {capped
            ? `No tasks match these filters among the ${AGENT_TASK_LIMIT} most recently updated.`
            : "No tasks match these filters."}
        </PanelMessage>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.map((task) => (
            <AgentTaskCard
              key={task.id}
              task={task}
              assigneeAgent={task.assigneeAgentId ? agentById.get(task.assigneeAgentId) ?? null : null}
            />
          ))}
          {capped ? (
            <p className="px-1 text-xs text-muted-foreground">
              Showing the {AGENT_TASK_LIMIT} most recently updated tasks.
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

function ArtifactKindIcon({ artifact }: { artifact: CompanyArtifact }) {
  const className = "mt-0.5 h-4 w-4 shrink-0 text-muted-foreground";
  switch (artifact.mediaKind) {
    case "image": return <Image className={className} aria-hidden />;
    case "video": return <Video className={className} aria-hidden />;
    case "text":
    case "document": return <FileText className={className} aria-hidden />;
    default: return <File className={className} aria-hidden />;
  }
}

export function AgentArtifactCard({ artifact }: { artifact: CompanyArtifact }) {
  return (
    <Link
      // design-allow(card-pattern): navigation <Link> card; Card renders a div and would break anchor semantics
      to={artifact.href}
      disableIssueQuicklook
      target="_blank"
      rel="noreferrer"
      data-testid="agent-artifact-card"
      className={cardClassName}
    >
      <div className="flex min-w-0 items-start gap-2">
        <ArtifactKindIcon artifact={artifact} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={artifact.title}>
          {artifact.title}
        </span>
      </div>
      <div className="flex items-center gap-1.5 pl-6 text-xs text-muted-foreground">
        <span>Updated {formatDate(artifact.updatedAt)}</span>
        <span aria-hidden>·</span>
        <span className="font-mono">{artifact.issue.identifier}</span>
      </div>
    </Link>
  );
}

/**
 * One agent's or one project's artifacts, newest first, filtered on the server. Pages are
 * capped so an unusually prolific agent can't stall the panel; the cap only
 * ever drops its oldest artifacts.
 */
async function listArtifacts(companyId: string, scope: { agentId: string } | { projectId: string }) {
  const artifacts: CompanyArtifact[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ARTIFACT_MAX_PAGES; page += 1) {
    const response = await artifactsApi.list(companyId, { ...scope, limit: ARTIFACT_PAGE_SIZE, cursor });
    artifacts.push(...response.artifacts);
    if (!response.nextCursor) return { artifacts, truncated: false };
    cursor = response.nextCursor;
  }
  return { artifacts, truncated: true };
}

export function AgentArtifactsPanel({ companyId, agentId, projectId }: { companyId: string; agentId: string; projectId?: string | null }) {
  const owner = projectId ? "project" : "agent";
  const artifactsQuery = useQuery({
    queryKey: projectId ? queryKeys.artifacts.byProject(companyId, projectId) : queryKeys.artifacts.byAgent(companyId, agentId),
    queryFn: () => listArtifacts(companyId, projectId ? { projectId } : { agentId }),
  });

  const artifactsView = useQueryView(artifactsQuery);

  if (artifactsView.kind === "loading" || artifactsView.kind === "reconnecting") return <PanelMessage>Loading artifacts…</PanelMessage>;
  if (artifactsView.kind === "error") {
    return (
      <div className="py-4">
        <QueryErrorState
          error={artifactsQuery.error}
          action={`load this ${owner}'s artifacts`}
          onRetry={artifactsView.retry}
          retrying={artifactsView.isFetching}
        />
      </div>
    );
  }
  const loaded = artifactsQuery.data;
  if (!loaded) return null;
  const { artifacts, truncated } = loaded;
  if (artifacts.length === 0) return <PanelMessage>{projectId ? "This project doesn't have any artifacts yet." : "This agent hasn't produced any artifacts yet."}</PanelMessage>;
  return (
    <section className="flex flex-col gap-2" aria-label={projectId ? "Project artifacts" : "Agent artifacts"}>
      {artifacts.map((artifact) => <AgentArtifactCard key={artifact.id} artifact={artifact} />)}
      {truncated ? (
        <p className="px-1 text-xs text-muted-foreground">Showing this {owner}'s {artifacts.length} most recent artifacts.</p>
      ) : null}
    </section>
  );
}

/**
 * The side panel for an agent chat that has no saved conversation yet. The
 * chat's own task panel needs a saved issue, so this shows the same task list
 * read-only: the agent's tasks, or, in the coordinator workspace, the empty
 * list of tasks created from this conversation.
 */
export function AgentChatDraftTasksPanel({
  companyId,
  agentId,
  projectId,
  conversationScoped,
}: {
  companyId: string;
  agentId: string;
  projectId?: string | null;
  conversationScoped: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-sm font-medium">Tasks</h2>
      {projectId ? (
        conversationScoped ? (
          <CoordinatorProjectTasksPanel companyId={companyId} projectId={projectId} />
        ) : (
          <AgentTasksPanel companyId={companyId} agentId={agentId} projectId={projectId} />
        )
      ) : conversationScoped ? (
        <PanelMessage>Tasks created from this conversation will appear here.</PanelMessage>
      ) : (
        <AgentTasksPanel companyId={companyId} agentId={agentId} />
      )}
    </div>
  );
}
