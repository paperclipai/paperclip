import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, File, FileText, Image, Search, Video, X } from "lucide-react";
import {
  AGENT_ROLE_LABELS,
  isArtifactReviewDocumentKey,
  type CompanyArtifact,
  type Issue,
  type IssueDocumentSummary,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { artifactsApi } from "@/api/artifacts";
import { AgentAvatar } from "@/components/AgentAvatar";
import { issuesApi } from "@/api/issues";
import { useCoordinatorChatTaskHandoffs } from "@/components/coordinator/CoordinatorChatTaskHandoffs";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusIcon } from "@/components/StatusIcon";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { hasBlockingShortcutDialog, isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { resolveTaskStatusPresentation, taskStatusIconProps } from "@/lib/task-status-presentation";
import { agentRouteRef, cn, formatCents, relativeTime } from "@/lib/utils";

/**
 * The right-hand panel beside an agent chat. Three fixed views (Tasks,
 * Artifacts, About) switched from a segmented control in the header, each
 * a dense list of plain rows rather than a stack of cards. Opening a document
 * swaps the switcher for a Back row until the reader returns.
 */

export type AgentChatView = "agent-tasks" | "artifacts" | "properties";

export const AGENT_CHAT_VIEWS: ReadonlyArray<{ id: AgentChatView; label: string; hotkey: string }> = [
  { id: "agent-tasks", label: "Tasks", hotkey: "1" },
  { id: "artifacts", label: "Artifacts", hotkey: "2" },
  { id: "properties", label: "About", hotkey: "3" },
];

export function isAgentChatView(kind: string | null | undefined): kind is AgentChatView {
  return kind === "agent-tasks" || kind === "artifacts" || kind === "properties";
}

function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center rounded-[4px] border border-border px-1 font-sans text-[10px] font-medium leading-none text-muted-foreground",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function AgentChatViewSwitch({
  active,
  onSelect,
}: {
  active: AgentChatView | null;
  onSelect: (view: AgentChatView) => void;
}) {
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (isKeyboardShortcutTextInputTarget(event.target) || hasBlockingShortcutDialog()) return;
      const view = AGENT_CHAT_VIEWS.find((candidate) => candidate.hotkey === event.key);
      if (!view) return;
      event.preventDefault();
      onSelectRef.current(view.id);
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <div className="@container/panel-header min-w-0 flex-1">
    <div
      role="tablist"
      aria-label="Panel view"
      className="flex min-w-0 items-center gap-0.5 rounded-md bg-muted/50 p-0.5"
    >
      {AGENT_CHAT_VIEWS.map((view) => {
        const selected = view.id === active;
        return (
          <button
            key={view.id}
            type="button"
            role="tab"
            id={`side-panel-tab-${view.id}`}
            aria-selected={selected}
            aria-controls={`side-panel-content-${view.id}`}
            title={`${view.label} (${view.hotkey})`}
            onClick={() => onSelect(view.id)}
            className={cn(
              "group flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[5px] px-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "bg-background text-foreground shadow-sm dark:bg-accent"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="truncate">{view.label}</span>
            <Kbd className={cn("hidden @[300px]/panel-header:inline-flex", selected ? "text-foreground/70" : "opacity-70")}>{view.hotkey}</Kbd>
          </button>
        );
      })}
    </div>
    </div>
  );
}

export function AgentChatDetailHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <button
        type="button"
        onClick={onBack}
        className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Back to the list"
      >
        <ArrowLeft className="size-3.5" aria-hidden />
        Back
      </button>
      <span className="min-w-0 truncate text-[13px] font-medium text-foreground" title={title}>{title}</span>
    </div>
  );
}

/* ----------------------------------------------------------------------------
 * Shared list pieces
 * ------------------------------------------------------------------------- */

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ id: T; label: string; count?: number }>;
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex items-center gap-0.5">
      {options.map((option) => {
        const checked = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={checked}
            onClick={() => onChange(option.id)}
            className={cn(
              "flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              checked ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
            {option.count !== undefined ? (
              <span className={cn("tabular-nums", checked ? "text-muted-foreground" : "text-muted-foreground/70")}>{option.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function ListToolbar({
  children,
  query,
  onQueryChange,
  searchLabel,
}: {
  children: ReactNode;
  query?: string;
  onQueryChange?: (query: string) => void;
  searchLabel?: string;
}) {
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searching) inputRef.current?.focus();
  }, [searching]);
  const canSearch = onQueryChange !== undefined;
  return (
    <div className="sticky top-0 z-10 flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background px-2">
      {searching && canSearch ? (
        <>
          <Search className="ml-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onQueryChange("");
                setSearching(false);
              }
            }}
            placeholder={searchLabel}
            aria-label={searchLabel}
            className="h-7 min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          <button
            type="button"
            onClick={() => { onQueryChange(""); setSearching(false); }}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close search"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">{children}</div>
          {canSearch ? (
            <button
              type="button"
              onClick={() => setSearching(true)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={searchLabel}
              title={searchLabel}
            >
              <Search className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function ListMessage({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-[13px] text-muted-foreground">{children}</p>;
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">{children}</div>;
}

const rowClassName =
  "group flex w-full min-w-0 items-start gap-2.5 px-4 py-2 text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none";

function RowTime({ value }: { value: string | Date }) {
  const date = new Date(value);
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString()}
      className="shrink-0 pt-px text-xs tabular-nums text-muted-foreground"
    >
      {relativeTime(value)}
    </time>
  );
}

/* ----------------------------------------------------------------------------
 * Tasks
 * ------------------------------------------------------------------------- */

type TaskFilter = "open" | "done" | "all";
const CLOSED_STATUSES = new Set(["done", "cancelled"]);

type TaskRowSource = {
  id: string;
  href: string;
  identifier: string | null;
  title: string;
  status: string;
  displayStatus?: string | null;
  externalConversationState?: "active" | "waiting" | null;
  blockerAttention?: Issue["blockerAttention"];
  at: string | Date;
};

function statusTone(glyph: string) {
  switch (glyph) {
    case "in_progress": return "text-sky-600 dark:text-sky-400";
    case "in_review": return "text-emerald-600 dark:text-emerald-400";
    case "blocked": return "text-red-600 dark:text-red-400";
    case "idle": return "text-amber-600 dark:text-amber-400";
    default: return "text-muted-foreground";
  }
}

function TaskRow({ task }: { task: TaskRowSource }) {
  const iconProps = taskStatusIconProps(task);
  const presentation = resolveTaskStatusPresentation(iconProps);
  return (
    <Link
      to={task.href}
      disableIssueQuicklook
      target="_blank"
      rel="noreferrer"
      data-testid="agent-chat-task-row"
      className={rowClassName}
    >
      <StatusIcon {...iconProps} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-foreground">{task.title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          <span className={statusTone(presentation.glyphStatus)}>{presentation.label}</span>
          {task.identifier ? <><span aria-hidden> · </span><span>{task.identifier}</span></> : null}
        </span>
      </span>
      <RowTime value={task.at} />
    </Link>
  );
}

function TaskList({
  tasks,
  loading,
  error,
  emptyText,
  footer,
}: {
  tasks: TaskRowSource[];
  loading: boolean;
  error: ReactNode;
  emptyText: string;
  footer?: ReactNode;
}) {
  const [filter, setFilter] = useState<TaskFilter>("open");
  const [query, setQuery] = useState("");
  const counts = useMemo(() => {
    const open = tasks.filter((task) => !CLOSED_STATUSES.has(task.status)).length;
    return { open, done: tasks.length - open, all: tasks.length };
  }, [tasks]);
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return tasks.filter((task) => {
      if (filter === "open" && CLOSED_STATUSES.has(task.status)) return false;
      if (filter === "done" && !CLOSED_STATUSES.has(task.status)) return false;
      return !needle || `${task.identifier ?? ""} ${task.title}`.toLocaleLowerCase().includes(needle);
    });
  }, [tasks, filter, query]);

  return (
    <section aria-label="Tasks" className="flex min-h-full flex-col">
      <ListToolbar query={query} onQueryChange={setQuery} searchLabel="Search tasks">
        <Segmented<TaskFilter>
          label="Show tasks"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "open", label: "Open", count: counts.open },
            { id: "done", label: "Done", count: counts.done },
            { id: "all", label: "All", count: counts.all },
          ]}
        />
      </ListToolbar>
      <div className="py-1">
        {loading ? <ListMessage>Loading tasks…</ListMessage>
          : error ? <div className="p-4">{error}</div>
          : tasks.length === 0 ? <ListMessage>{emptyText}</ListMessage>
          : visible.length === 0 ? (
            <ListMessage>
              {query ? "No tasks match that search." : filter === "open" ? "Nothing open. Everything here is done." : "No finished tasks yet."}
            </ListMessage>
          )
          : visible.map((task) => <TaskRow key={task.id} task={task} />)}
        {footer}
      </div>
    </section>
  );
}

/** Tasks handed off from the chat and work assigned directly to the agent. */
export function AgentChatConversationTasks({ conversationIssueId, companyId, agentId }: {
  conversationIssueId: string;
  companyId: string;
  agentId: string;
}) {
  const tasks = useCoordinatorChatTaskHandoffs(conversationIssueId);
  const assigned = useQuery({
    queryKey: queryKeys.issues.listChatAssignedTasks(companyId, agentId),
    queryFn: () => issuesApi.list(companyId, { assigneeAgentId: agentId, sortField: "created", sortDir: "desc", limit: AGENT_TASK_LIMIT }),
  });
  const handoffsView = useQueryView(tasks);
  const assignedView = useQueryView(assigned);
  const assignedTasks = assignedView.kind === "error" ? EMPTY_TASKS : assigned.data ?? EMPTY_TASKS;
  const rows = useMemo(() => {
    const byIssue = new Map<string, TaskRowSource>();
    for (const task of tasks.handoffs) {
      byIssue.set(task.issueId, {
        id: task.issueId,
        href: `/issues/${task.identifier ?? task.issueId}`,
        identifier: task.identifier,
        title: task.title,
        status: task.status,
        at: task.createdAt,
      });
    }
    for (const task of assignedTasks) {
      if (task.id === conversationIssueId) continue;
      byIssue.set(task.id, {
        id: task.id,
        href: `/issues/${task.identifier ?? task.id}`,
        identifier: task.identifier,
        title: task.title,
        status: task.status,
        displayStatus: task.displayStatus ?? null,
        externalConversationState: task.externalConversationState ?? null,
        blockerAttention: task.blockerAttention ?? undefined,
        at: byIssue.get(task.id)?.at ?? task.createdAt,
      });
    }
    return [...byIssue.values()].sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime());
  }, [assignedTasks, conversationIssueId, tasks.handoffs]);
  const errors = (
    <>
      {handoffsView.kind === "error" && (
        <QueryErrorState error={tasks.error} action="load tasks handed off from this chat" onRetry={handoffsView.retry} retrying={handoffsView.isFetching} />
      )}
      {assignedView.kind === "error" && (
        <QueryErrorState error={assigned.error} action="load assigned tasks" onRetry={assignedView.retry} retrying={assignedView.isFetching} />
      )}
    </>
  );
  const hasError = handoffsView.kind === "error" || assignedView.kind === "error";

  return (
    <TaskList
      tasks={rows}
      loading={rows.length === 0 && !hasError && (
        handoffsView.kind === "loading" || handoffsView.kind === "reconnecting"
        || assignedView.kind === "loading" || assignedView.kind === "reconnecting"
      )}
      error={rows.length === 0 && hasError ? errors : null}
      emptyText="Assigned tasks and tasks created from this chat will show up here."
      footer={<>
        {rows.length > 0 && hasError ? <div className="p-4">{errors}</div> : null}
        {assignedTasks.length >= AGENT_TASK_LIMIT ? (
          <p className="px-4 py-2 text-xs text-muted-foreground">Showing the {AGENT_TASK_LIMIT} newest tasks assigned to this agent.</p>
        ) : null}
        {tasks.hasNextPage ? (
          <button
            type="button"
            disabled={tasks.isFetchingNextPage}
            onClick={() => void tasks.fetchNextPage()}
            className="mx-4 my-2 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-60"
          >
            {tasks.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </>}
    />
  );
}

const AGENT_TASK_LIMIT = 200;
const EMPTY_TASKS: Issue[] = [];

/** Every task this agent has worked on, most recently updated first. */
export function AgentChatAgentTasks({
  companyId,
  agentId,
  excludeIssueId,
}: {
  companyId: string;
  agentId: string;
  excludeIssueId?: string;
}) {
  const query = useQuery({
    queryKey: queryKeys.issues.listParticipatedByAgent(companyId, agentId),
    queryFn: () => issuesApi.list(companyId, { participantAgentId: agentId, sortField: "updated", sortDir: "desc", limit: AGENT_TASK_LIMIT }),
  });
  const view = useQueryView(query);
  const data = query.data ?? EMPTY_TASKS;
  const rows = useMemo<TaskRowSource[]>(() => data
    .filter((task) => task.id !== excludeIssueId)
    .sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())
    .map((task) => ({
      id: task.id,
      href: `/issues/${task.identifier ?? task.id}`,
      identifier: task.identifier,
      title: task.title,
      status: task.status,
      displayStatus: task.displayStatus ?? null,
      externalConversationState: task.externalConversationState ?? null,
      blockerAttention: task.blockerAttention ?? undefined,
      at: task.updatedAt,
    })), [data, excludeIssueId]);
  return (
    <TaskList
      tasks={rows}
      loading={view.kind === "loading" || view.kind === "reconnecting"}
      error={view.kind === "error" ? (
        <QueryErrorState error={query.error} action="load this agent's tasks" onRetry={view.retry} retrying={view.isFetching} />
      ) : null}
      emptyText="This agent hasn't worked on any tasks yet."
      footer={data.length >= AGENT_TASK_LIMIT ? (
        <p className="px-4 py-2 text-xs text-muted-foreground">Showing the {AGENT_TASK_LIMIT} most recently updated.</p>
      ) : null}
    />
  );
}

/* ----------------------------------------------------------------------------
 * Artifacts
 * ------------------------------------------------------------------------- */

type ArtifactFilter = "chat" | "agent";
const ARTIFACT_PAGE_SIZE = 100;
const ARTIFACT_MAX_PAGES = 5;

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

const KIND_LABEL: Record<CompanyArtifact["mediaKind"], string> = {
  image: "Image",
  video: "Video",
  text: "Text",
  document: "Document",
  file: "File",
  empty: "Empty",
};

function ArtifactIcon({ kind }: { kind: CompanyArtifact["mediaKind"] | "doc" }) {
  const className = "mt-0.5 size-4 shrink-0 text-muted-foreground";
  if (kind === "image") return <Image className={className} aria-hidden />;
  if (kind === "video") return <Video className={className} aria-hidden />;
  if (kind === "text" || kind === "document" || kind === "doc") return <FileText className={className} aria-hidden />;
  return <File className={className} aria-hidden />;
}

function dayBucket(value: string | Date, now: number) {
  const date = new Date(value);
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (date.getTime() >= startOfToday.getTime()) return "Today";
  if (now - date.getTime() < 7 * 24 * 60 * 60 * 1000) return "This week";
  return "Earlier";
}

function AgentArtifactRows({ companyId, agentId }: { companyId: string; agentId: string }) {
  const query = useQuery({
    queryKey: queryKeys.artifacts.byAgent(companyId, agentId),
    queryFn: () => listAgentArtifacts(companyId, agentId),
  });
  const view = useQueryView(query);
  const groups = useMemo(() => {
    const now = Date.now();
    const buckets = new Map<string, CompanyArtifact[]>();
    for (const artifact of query.data?.artifacts ?? []) {
      const bucket = dayBucket(artifact.updatedAt, now);
      buckets.set(bucket, [...(buckets.get(bucket) ?? []), artifact]);
    }
    return [...buckets.entries()];
  }, [query.data]);

  if (view.kind === "loading" || view.kind === "reconnecting") return <ListMessage>Loading artifacts…</ListMessage>;
  if (view.kind === "error") {
    return (
      <div className="p-4">
        <QueryErrorState error={query.error} action="load this agent's artifacts" onRetry={view.retry} retrying={view.isFetching} />
      </div>
    );
  }
  if (groups.length === 0) return <ListMessage>This agent hasn't produced any artifacts yet.</ListMessage>;
  return (
    <>
      {groups.map(([label, artifacts]) => (
        <div key={label}>
          <GroupLabel>{label}</GroupLabel>
          {artifacts.map((artifact) => (
            <Link
              key={artifact.id}
              to={artifact.href}
              disableIssueQuicklook
              target="_blank"
              rel="noreferrer"
              data-testid="agent-chat-artifact-row"
              className={rowClassName}
            >
              <ArtifactIcon kind={artifact.mediaKind} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground" title={artifact.title}>{artifact.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {KIND_LABEL[artifact.mediaKind]}<span aria-hidden> · </span>{artifact.issue.identifier}
                </span>
              </span>
              <RowTime value={artifact.updatedAt} />
            </Link>
          ))}
        </div>
      ))}
      {query.data?.truncated ? (
        <p className="px-4 py-2 text-xs text-muted-foreground">Showing the {query.data.artifacts.length} most recent.</p>
      ) : null}
    </>
  );
}

export function AgentChatArtifacts({
  companyId,
  agentId,
  documents,
  onOpenDocument,
}: {
  companyId: string;
  agentId: string;
  documents: IssueDocumentSummary[];
  onOpenDocument: (document: Pick<IssueDocumentSummary, "key" | "title">) => void;
}) {
  const chatDocuments = useMemo(() => documents
    .filter((document) => !isArtifactReviewDocumentKey(document.key))
    .sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime()), [documents]);
  const [filter, setFilter] = useState<ArtifactFilter>(() => (chatDocuments.length > 0 ? "chat" : "agent"));

  return (
    <section aria-label="Artifacts" className="flex min-h-full flex-col">
      <ListToolbar>
        <Segmented<ArtifactFilter>
          label="Show artifacts"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "chat", label: "This chat", count: chatDocuments.length },
            { id: "agent", label: "By this agent" },
          ]}
        />
      </ListToolbar>
      <div className="py-1">
        {filter === "agent" ? <AgentArtifactRows companyId={companyId} agentId={agentId} />
          : chatDocuments.length === 0 ? <ListMessage>Documents from this chat will show up here.</ListMessage>
          : chatDocuments.map((document) => (
            <button
              key={document.key}
              type="button"
              onClick={() => onOpenDocument(document)}
              data-testid="agent-chat-document-row"
              className={rowClassName}
            >
              <ArtifactIcon kind="doc" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground">{documentDisplayTitle(document)}</span>
                <span className="block truncate text-xs text-muted-foreground">Revision {document.latestRevisionNumber ?? 1}</span>
              </span>
              <RowTime value={document.updatedAt} />
            </button>
          ))}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------------------
 * About
 * ------------------------------------------------------------------------- */

function AboutRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-3 py-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-[13px] text-foreground">{children}</dd>
    </div>
  );
}

const ADAPTER_NAMES: Record<string, string> = {
  claude_local: "Claude Code",
  codex_local: "Codex",
  opencode_local: "OpenCode",
  paperclip_runner: "Paperclip runner",
};

function adapterName(adapterType: string) {
  return ADAPTER_NAMES[adapterType] ?? adapterType.replace(/_/g, " ");
}

/**
 * Who this agent is: its job, what it runs on, who it reports to and what it
 * has spent this month. Sits above the conversation's own details in the
 * About view of the chat's right rail.
 */
export function AgentChatAbout({ companyId, agentId }: { companyId: string; agentId: string }) {
  const query = useQuery({
    queryKey: queryKeys.agents.detail(agentId),
    queryFn: () => agentsApi.get(agentId, companyId),
  });
  const view = useQueryView(query);
  const agent = query.data;
  if (view.kind === "loading" || view.kind === "reconnecting") return <ListMessage>Loading this agent…</ListMessage>;
  if (view.kind === "error" || !agent) {
    return <QueryErrorState error={query.error} action="load this agent" onRetry={view.retry} retrying={view.isFetching} />;
  }
  const model = typeof agent.adapterConfig?.model === "string" ? agent.adapterConfig.model : null;
  const manager = agent.chainOfCommand?.[0] ?? null;
  const budget = agent.budgetMonthlyCents;
  const spent = agent.spentMonthlyCents;
  const share = budget > 0 ? Math.min(1, spent / budget) : 0;
  return (
    <section aria-label="About this agent" data-testid="agent-chat-about" className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <AgentAvatar agent={agent} size={32} />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-foreground">{agent.name}</div>
          <div className="truncate text-xs text-muted-foreground">
            {agent.title ?? AGENT_ROLE_LABELS[agent.role] ?? agent.role}
          </div>
        </div>
      </div>
      {agent.capabilities ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Job</span>
          <p className="whitespace-pre-line text-pretty text-[13px] leading-[1.55] text-foreground/90">{agent.capabilities}</p>
        </div>
      ) : null}
      <dl className="flex flex-col">
        {model ? <AboutRow label="Model">{model}</AboutRow> : null}
        <AboutRow label="Runs on">{adapterName(agent.adapterType)}</AboutRow>
        <AboutRow label="Status"><span className="capitalize">{agent.status.replace(/_/g, " ")}</span></AboutRow>
        {manager ? <AboutRow label="Reports to">{manager.name}</AboutRow> : null}
      </dl>
      <div className="flex flex-col gap-1.5">
        <span className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">This month</span>
          <span className="tabular-nums text-foreground">
            {formatCents(spent)}{budget > 0 ? <span className="text-muted-foreground"> of {formatCents(budget)}</span> : null}
          </span>
        </span>
        {budget > 0 ? (
          <span className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
            <span
              className={cn("block h-full rounded-full", share >= 0.9 ? "bg-red-500" : "bg-foreground/60")}
              style={{ width: `${share * 100}%` }}
            />
          </span>
        ) : null}
      </div>
      <Link
        to={`/agents/${encodeURIComponent(agentRouteRef(agent))}`}
        className="w-fit text-[13px] font-medium text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground"
      >
        Edit this agent
      </Link>
    </section>
  );
}
