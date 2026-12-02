import { rollUpWorkStatus, useWorkStatus } from "@/context/WorkStatusContext";
import { WorkStatusIndicator } from "../WorkStatusIndicator";
import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, ChevronDown, ChevronRight, Flag, Inbox, LayoutGrid, List, ListFilter, SquarePen, Tag } from "lucide-react";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { KanbanBoard } from "@/components/KanbanBoard";
import { QueryErrorState } from "@/components/QueryView";
import { NEW_SESSION_PANE_KEYS, NewPaneButton } from "./SessionPanes";
import { Kbd } from "@/components/Kbd";
import { openFreshPane, sessionPanesStore, useSessionPanes } from "@/lib/session-panes";
import { StatusGlyph } from "@/components/StatusGlyph";
import { StatusIcon } from "@/components/StatusIcon";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { issuesApi } from "@/api/issues";
import { useDialogActions } from "@/context/DialogContext";
import { sessionPath, sessionsLocationState, useSelectedSessionRef, useSessions } from "@/hooks/useSessions";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import {
  formatSessionAge,
  groupSessionsByDay,
  pickDefaultSessionAgent,
  SESSION_STATUS_FILTERS,
  sessionActivityAt,
  sessionAgentId,
  sessionFilterLabel,
  sessionFlagKey,
  type SessionFilterId,
} from "@/lib/sessions";
import { cn } from "@/lib/utils";

type SessionsState = ReturnType<typeof useSessions>;

const navRow = "flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-(length:--text-compact) font-medium transition-colors pointer-coarse:min-h-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const navRowIdle = "text-muted-foreground hover:bg-accent hover:text-foreground";
const navRowActive = "bg-accent text-foreground";

/** A ticking clock so ages ("0s", "2d") stay current without a refetch. */
function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function useNewSession(state: Pick<SessionsState, "agents" | "sessions">) {
  const { openNewIssue } = useDialogActions();
  const agent = pickDefaultSessionAgent(state.agents, state.sessions);
  return { agent, start: () => openNewIssue({ status: "todo", ...(agent ? { assigneeAgentId: agent.id } : {}) }) };
}

function NewSessionButton({ state, className }: { state: SessionsState; className?: string }) {
  const { agent, start } = useNewSession(state);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" onClick={start} className={cn(navRow, "text-foreground hover:bg-accent", className)}>
          <SquarePen className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">New session</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{agent ? `Start a session with ${agent.name}` : "Start a session with an agent"}</TooltipContent>
    </Tooltip>
  );
}

function NavCount({ value }: { value: number }) {
  return value > 0 ? <span className="ml-auto font-mono text-(length:--text-micro) tabular-nums text-muted-foreground">{value}</span> : null;
}

function FilterRow({ id, icon, label, count, state, indent = false }: {
  id: SessionFilterId; icon: React.ReactNode; label: string; count: number; state: SessionsState; indent?: boolean;
}) {
  const active = state.url.filter === id && !state.url.labelId;
  return (
    <button type="button" aria-current={active ? "page" : undefined}
      onClick={() => state.url.update({ filter: id, labelId: null })}
      className={cn(navRow, active ? navRowActive : navRowIdle, indent && "pl-7")}>
      <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <NavCount value={count} />
    </button>
  );
}

/** Left column: New session, All sessions, status filters, Flagged, Archived, Labels. */
export function SessionsNav({ state, className }: { state: SessionsState; className?: string }) {
  const [labelsOpen, setLabelsOpen] = useState(() => !!state.url.labelId);
  const usedLabels = state.labels.filter((label) => state.labelCounts.has(label.id));
  return (
    <nav aria-label="Session filters" className={cn("flex flex-col gap-0.5 px-2 py-3.5", className)}>
      <NewSessionButton state={state} />
      <div className="h-2" />
      <FilterRow id="all" state={state} label="All sessions" count={state.counts.all} icon={<Inbox className="size-4" />} />
      {SESSION_STATUS_FILTERS.map((filter) => (
        <FilterRow key={filter.id} id={filter.id} state={state} label={filter.label} count={state.counts[filter.id]} indent
          icon={<StatusGlyph status={filter.glyph} size="sm" />} />
      ))}
      <div role="separator" className="mx-2 my-2 border-t border-border" />
      <FilterRow id="flagged" state={state} label="Flagged" count={state.counts.flagged} icon={<Flag className="size-4" />} />
      <FilterRow id="archived" state={state} label="Archived" count={0} icon={<Archive className="size-4" />} />
      <button type="button" aria-expanded={labelsOpen} onClick={() => setLabelsOpen((open) => !open)} className={cn(navRow, navRowIdle)}>
        <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
          {labelsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
        <span className="min-w-0 flex-1 truncate">Labels</span>
        <Tag className="size-3.5 shrink-0 opacity-60" aria-hidden />
      </button>
      {labelsOpen && (usedLabels.length === 0
        ? <p className="px-2 py-1 pl-9 text-(length:--text-micro) text-muted-foreground">No labels on your sessions</p>
        : usedLabels.map((label) => {
          const active = state.url.labelId === label.id;
          return (
            <button key={label.id} type="button" aria-current={active ? "page" : undefined}
              onClick={() => state.url.update({ filter: "all", labelId: active ? null : label.id })}
              className={cn(navRow, active ? navRowActive : navRowIdle, "pl-7")}>
              <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                <span className="size-2 rounded-full" style={{ backgroundColor: label.color }} />
              </span>
              <span className="min-w-0 flex-1 truncate">{label.name}</span>
              <NavCount value={state.labelCounts.get(label.id) ?? 0} />
            </button>
          );
        }))}
    </nav>
  );
}

function viewTitle(state: SessionsState) {
  const label = state.url.labelId ? state.labels.find((item) => item.id === state.url.labelId)?.name : null;
  return label ?? sessionFilterLabel(state.url.filter);
}

/** Title, list/board toggle and the agent filter, as in the Craft list header. */
export function SessionsListHeader({ state, className }: { state: SessionsState; className?: string }) {
  const agentFilter = state.url.agentId ?? "all";
  const filteredAgent = state.agents.find((agent) => agent.id === state.url.agentId);
  return (
    <div className={cn("flex h-(--sz-60px) shrink-0 items-center gap-2 px-4", className)}>
      <h1 className="min-w-0 flex-1 truncate text-(length:--text-compact) font-semibold">
        {viewTitle(state)}
        {filteredAgent ? <span className="font-normal text-muted-foreground"> · {filteredAgent.name}</span> : null}
      </h1>
      <div role="group" aria-label="Layout" className="flex items-center rounded-lg bg-muted/60 p-0.5">
        {([["list", List, "List"], ["board", LayoutGrid, "Board"]] as const).map(([view, Icon, label]) => (
          <Tooltip key={view}>
            <TooltipTrigger asChild>
              <button type="button" aria-label={label} aria-pressed={state.url.view === view}
                onClick={() => state.url.update({ view })}
                className={cn("flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  state.url.view === view && "bg-background text-foreground shadow-xs")}>
                <Icon className="size-4" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <NewPaneButton />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label="Filter sessions" className={cn("size-8", state.url.agentId && "text-foreground bg-accent")}>
            <ListFilter aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel>Status</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={state.url.filter} onValueChange={(value) => state.url.update({ filter: value as SessionFilterId, labelId: null })}>
            <DropdownMenuRadioItem value="all">All sessions</DropdownMenuRadioItem>
            {SESSION_STATUS_FILTERS.map((filter) => <DropdownMenuRadioItem key={filter.id} value={filter.id}>{filter.label}</DropdownMenuRadioItem>)}
            <DropdownMenuRadioItem value="flagged">Flagged</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="archived">Archived</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Agent</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={agentFilter} onValueChange={(value) => state.url.update({ agentId: value === "all" ? null : value })}>
            <DropdownMenuRadioItem value="all">Any agent</DropdownMenuRadioItem>
            {state.agents.map((agent) => <DropdownMenuRadioItem key={agent.id} value={agent.id}>{agent.name}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function SessionRow({ issue, agent, state, now, selected }: { issue: Issue; agent: Agent | undefined; state: SessionsState; now: Date; selected: boolean }) {
  const { forIssue } = useWorkStatus();
  const flagKey = sessionFlagKey(issue);
  const flagged = state.pins.keys.has(flagKey);
  return (
    <li className="group/session relative">
      <Link to={sessionPath(issue, state.url.search)} state={sessionsLocationState(state.url.search)} aria-current={selected ? "page" : undefined}
        disableIssueQuicklook
        className={cn("flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-(length:--text-compact) no-underline transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected ? "bg-accent text-foreground" : "text-foreground hover:bg-accent/60")}>
        <StatusIcon {...taskStatusIconProps(issue)} />
        <span className={cn("min-w-0 flex-1 truncate", issue.isUnreadForMe && "font-semibold")}>{issue.title}</span>
        {flagged && <Flag className="size-3.5 shrink-0 fill-current text-(--rf-held)" aria-label="Flagged" />}
        {agent && <AgentAvatar agent={agent} size={16} className="shrink-0" />}
        <time dateTime={sessionActivityAt(issue).toISOString()} className="w-7 shrink-0 text-right font-mono text-(length:--text-micro) tabular-nums text-muted-foreground group-hover/session:opacity-0 group-focus-within/session:opacity-0">
          {formatSessionAge(sessionActivityAt(issue), now)}
        </time>
        <WorkStatusIndicator status={forIssue(issue)} />
      </Link>
      {state.pins.canPin && (
        <button type="button" onClick={() => state.pins.toggle(flagKey)} aria-label={flagged ? `Unflag ${issue.title}` : `Flag ${issue.title}`}
          className="absolute right-11 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground focus-visible:opacity-100 group-hover/session:opacity-100 pointer-coarse:hidden">
          <Flag className={cn("size-3.5", flagged && "fill-current text-(--rf-held)")} aria-hidden />
        </button>
      )}
    </li>
  );
}

export function SessionsEmpty({ state, className }: { state: SessionsState; className?: string }) {
  const { start } = useNewSession(state);
  const filtered = state.url.filter !== "all" || state.url.labelId || state.url.agentId;
  return (
    <div className={cn("flex flex-1 flex-col items-center justify-center gap-2 px-6 py-12 text-center", className)}>
      <Inbox className="mb-1 size-7 text-muted-foreground" aria-hidden />
      <p className="text-(length:--text-compact) font-semibold">{filtered ? "No sessions here" : "No sessions yet"}</p>
      <p className="max-w-56 text-(length:--text-micro) leading-relaxed text-muted-foreground">
        {filtered ? "Nothing matches this view. Try another status or agent." : "Sessions with your agents appear here. Start one to get going."}
      </p>
      {!filtered && <Button variant="outline" size="sm" className="mt-2" onClick={start}>New session</Button>}
    </div>
  );
}

/** Middle column: sessions grouped by day, newest first. */
export function SessionsList({ state, className }: { state: SessionsState; className?: string }) {
  const now = useNow();
  const { forIssue } = useWorkStatus();
  const selectedRef = useSelectedSessionRef();
  const agentsById = useMemo(() => new Map(state.agents.map((agent) => [agent.id, agent])), [state.agents]);
  const groups = useMemo(() => groupSessionsByDay(state.visible, now), [state.visible, now]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  if (state.error) return <div className="p-4"><QueryErrorState error={state.error} action="load your sessions" onRetry={state.retry} /></div>;
  if (state.loading) return <p role="status" className="px-4 py-3 text-(length:--text-micro) text-muted-foreground">Loading sessions…</p>;
  if (groups.length === 0) return <SessionsEmpty state={state} className={className} />;
  return (
    <div className={cn("flex flex-col gap-3 px-2 pb-4", className)}>
      {groups.map((group) => {
        const open = !collapsed.has(group.label);
        return (
          <section key={group.label} aria-label={group.label}>
            <button type="button" aria-expanded={open}
              onClick={() => setCollapsed((current) => { const next = new Set(current); if (open) next.add(group.label); else next.delete(group.label); return next; })}
              className="flex w-full items-center gap-1 rounded-md px-2.5 py-1 text-(length:--text-micro) font-medium text-muted-foreground hover:text-foreground">
              {group.label}
              <ChevronDown className={cn("size-3 transition-transform", !open && "-rotate-90")} aria-hidden />
              <span className="ml-auto"><WorkStatusIndicator status={rollUpWorkStatus(group.sessions.map(forIssue))} /></span>
            </button>
            {open && <ul className="flex flex-col">
              {group.sessions.map((issue) => {
                const agentId = sessionAgentId(issue);
                return <SessionRow key={issue.id} issue={issue} agent={agentId ? agentsById.get(agentId) : undefined} state={state} now={now}
                  selected={selectedRef === issue.identifier || selectedRef === issue.id} />;
              })}
            </ul>}
          </section>
        );
      })}
    </div>
  );
}

/** Board view: the task kanban over the same sessions; cards open in the session pane. */
export function SessionsBoard({ state }: { state: SessionsState }) {
  const queryClient = useQueryClient();
  if (state.error) return <div className="p-4"><QueryErrorState error={state.error} action="load your sessions" onRetry={state.retry} /></div>;
  if (state.loading) return <p role="status" className="px-4 py-3 text-(length:--text-micro) text-muted-foreground">Loading sessions…</p>;
  if (state.visible.length === 0) return <SessionsEmpty state={state} />;
  return (
    <div className="min-h-0 flex-1 px-4 pt-1">
      <KanbanBoard
        issues={state.visible}
        agents={state.agents}
        compactCards
        showOverflowFades
        collapsedStatuses={["monitoring"]}
        issueHref={(issue) => sessionPath(issue, state.url.search)}
        onUpdateIssue={(id, data) => {
          void issuesApi.update(id, data).then(() => {
            if (state.companyId) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(state.companyId) });
          });
        }}
      />
    </div>
  );
}

/** Right pane before anything is selected. */
export function SessionsPickUp(_props: { state: SessionsState }) {
  return (
    <div className="flex h-full min-h-(--sz-420px) flex-col items-center justify-center gap-2 px-6 text-center">
      <h2 className="font-serif text-3xl tracking-tight">Pick up where you left off</h2>
      <p className="inline-flex flex-wrap items-center justify-center gap-1.5 text-(length:--text-compact) text-muted-foreground">
        Select a session, or <button type="button" onClick={() => sessionPanesStore.update(openFreshPane)} className="underline underline-offset-4 hover:text-foreground">start a new one</button> with <Kbd keys={NEW_SESSION_PANE_KEYS()} />
      </p>
    </div>
  );
}

/** The list column beside the reading pane on desktop: nav, then the day-grouped list. */
export function SessionsSidebar() {
  const state = useSessions();
  // Several panes need the width more than the filters do.
  const tiled = useSessionPanes().panes.length > 1;
  return (
    <div className="flex h-full min-h-0">
      {!tiled && <div className="h-full w-(--sz-220px) shrink-0 overflow-y-auto border-r border-border">
        <SessionsNav state={state} />
      </div>}
      {state.url.view === "list" && (
        <div className="flex h-full w-(--sz-320px) shrink-0 flex-col border-r border-border">
          <SessionsListHeader state={state} className="border-b border-border" />
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2"><SessionsList state={state} /></div>
        </div>
      )}
    </div>
  );
}
