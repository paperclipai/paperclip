import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpDown, File, FileText, Image, Search, Video } from "lucide-react";
import type { CompactIssue, CompanyArtifact, Issue } from "@paperclipai/shared";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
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
import { taskStatusIconProps } from "@/lib/task-status-presentation";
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

export function sortAgentTasks<T extends AgentPanelTask>(
  tasks: readonly T[],
  field: AgentTaskSortField,
  dir: "asc" | "desc",
): T[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...tasks].sort((a, b) => {
    switch (field) {
      case "status":
        return sign * (issueStatusOrder.indexOf(a.status) - issueStatusOrder.indexOf(b.status));
      case "title":
        return sign * a.title.localeCompare(b.title);
      case "created":
        return sign * (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      default:
        return sign * (new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());
    }
  });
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
    if (state.statuses.length > 0 && !state.statuses.includes(task.displayStatus ?? task.status)) {
      return false;
    }
    if (state.priorities.length > 0 && !state.priorities.includes(task.priority)) return false;
    if (state.assignees.length > 0) {
      const matchesAssignee = state.assignees.some((assignee) => {
        if (assignee === "__unassigned") return !task.assigneeAgentId && !task.assigneeUserId;
        return task.assigneeAgentId === assignee;
      });
      if (!matchesAssignee) return false;
    }
    if (state.creators.length > 0) {
      const matchesCreator = state.creators.some((creator) => {
        if (creator.startsWith("agent:")) {
          return task.createdByAgentId === creator.slice("agent:".length);
        }
        if (creator.startsWith("user:")) {
          return task.createdByUserId === creator.slice("user:".length);
        }
        return false;
      });
      if (!matchesCreator) return false;
    }
    if (state.projects.length > 0 && (task.projectId == null || !state.projects.includes(task.projectId))) {
      return false;
    }
    return true;
  });
}

export function AgentTaskCard({ task }: { task: AgentPanelTask }) {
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
        <span className="min-w-0 flex-1 line-clamp-2 text-sm font-medium text-foreground">
          {task.title}
        </span>
      </div>
      <div className="flex items-center gap-1.5 pl-6 text-xs text-muted-foreground">
        <span className="font-mono">{task.identifier ?? task.id.slice(0, 8)}</span>
        <span aria-hidden>·</span>
        <time dateTime={new Date(task.updatedAt).toISOString()} title={new Date(task.updatedAt).toLocaleString()}>
          {relativeTime(task.updatedAt)}
        </time>
      </div>
    </Link>
  );
}

export function AgentTasksPanel({
  companyId,
  agentId,
  excludeIssueId,
}: {
  companyId: string;
  agentId: string;
  /** The conversation issue itself, which is not one of the agent's tasks. */
  excludeIssueId?: string;
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<IssueFilterState>(defaultIssueFilterState);
  const [sortField, setSortField] = useState<AgentTaskSortField>("updated");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const tasksQuery = useQuery({
    queryKey: [...queryKeys.issues.listParticipatedByAgent(companyId, agentId), "index"] as const,
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        companyId,
        {
          participantAgentId: agentId,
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
  });

  const agentTasks = tasksQuery.data ?? EMPTY_AGENT_TASKS;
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
  const total = (tasksQuery.data ?? []).filter((task) => task.id !== excludeIssueId).length;
  // Search and filters run on the most recently updated tasks only.
  const capped = (tasksQuery.data?.length ?? 0) >= AGENT_TASK_LIMIT;

  return (
    <section className="flex flex-col gap-3" aria-label="Agent tasks">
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
          onChange={(patch) => setFilters((current) => ({ ...current, ...patch }))}
          activeFilterCount={activeFilterCount}
          projects={projectsQuery.data?.map((project) => ({ id: project.id, name: project.name }))}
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
        <PanelMessage>This agent hasn't worked on any tasks yet.</PanelMessage>
      ) : visible.length === 0 ? (
        <PanelMessage>
          {capped
            ? `No tasks match these filters among the ${AGENT_TASK_LIMIT} most recently updated.`
            : "No tasks match these filters."}
        </PanelMessage>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.map((task) => <AgentTaskCard key={task.id} task={task} />)}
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
 * This agent's artifacts, newest first, filtered on the server. Pages are
 * capped so an unusually prolific agent can't stall the panel; the cap only
 * ever drops its oldest artifacts.
 */
async function listAgentArtifacts(companyId: string, agentId: string) {
  const artifacts: CompanyArtifact[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ARTIFACT_MAX_PAGES; page += 1) {
    const response = await artifactsApi.list(companyId, { agentId, limit: ARTIFACT_PAGE_SIZE, cursor });
    artifacts.push(...response.artifacts);
    if (!response.nextCursor) return { artifacts, truncated: false };
    cursor = response.nextCursor;
  }
  return { artifacts, truncated: true };
}

export function AgentArtifactsPanel({ companyId, agentId }: { companyId: string; agentId: string }) {
  const artifactsQuery = useQuery({
    queryKey: queryKeys.artifacts.byAgent(companyId, agentId),
    queryFn: () => listAgentArtifacts(companyId, agentId),
  });

  const artifactsView = useQueryView(artifactsQuery);

  if (artifactsView.kind === "loading" || artifactsView.kind === "reconnecting") return <PanelMessage>Loading artifacts…</PanelMessage>;
  if (artifactsView.kind === "error") {
    return (
      <div className="py-4">
        <QueryErrorState
          error={artifactsQuery.error}
          action="load this agent's artifacts"
          onRetry={artifactsView.retry}
          retrying={artifactsView.isFetching}
        />
      </div>
    );
  }
  const loaded = artifactsQuery.data;
  if (!loaded) return null;
  const { artifacts, truncated } = loaded;
  if (artifacts.length === 0) return <PanelMessage>This agent hasn't produced any artifacts yet.</PanelMessage>;
  return (
    <section className="flex flex-col gap-2" aria-label="Agent artifacts">
      {artifacts.map((artifact) => <AgentArtifactCard key={artifact.id} artifact={artifact} />)}
      {truncated ? (
        <p className="px-1 text-xs text-muted-foreground">Showing this agent's {artifacts.length} most recent artifacts.</p>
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
  conversationScoped,
}: {
  companyId: string;
  agentId: string;
  conversationScoped: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-sm font-medium">Tasks</h2>
      {conversationScoped ? (
        <PanelMessage>Tasks created from this conversation will appear here.</PanelMessage>
      ) : (
        <AgentTasksPanel companyId={companyId} agentId={agentId} />
      )}
    </div>
  );
}
