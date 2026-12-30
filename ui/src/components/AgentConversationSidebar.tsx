import { ToolbarSearch } from "@/components/ToolbarSearch";
import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronsUpDown, CircleCheck, MoreVertical, PanelLeftOpen, Plus, Search, Settings2, Users, X } from "lucide-react";
import { SortablePinnedList, SortablePinnedRow } from "./PinnedNavigationList";
import { Badge } from "./ui/badge";
import type { Agent } from "@paperclipai/shared";
import { AgentChatPicker, type AgentChatPickerProps } from "@/components/AgentChatPicker";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentCharacter } from "@/components/AgentCharacter";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Link, useNavigate } from "@/lib/router";
import { agentRouteRef, cn } from "@/lib/utils";
import { agentDetailHref } from "@/pages/agent-detail-navigation";

export interface AgentConversationSidebarProps {
  agents: Agent[];
  compact?: boolean;
  mobileSwitcher?: boolean;
  topNavSwitcher?: boolean;
  topNavActions?: boolean;
  /** Agents with a saved conversation; defaults to every listed agent. */
  existingChatAgentIds?: readonly string[];
  availableAgents?: Agent[];
  activeId?: string;
  activeAgent?: Agent;
  previews?: Record<string, string>;
  unreadAgentIds?: readonly string[];
  unreadMessageCounts?: ReadonlyMap<string, number>;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  initialSearch?: string;
  onSelect?: (agent: Agent, signal?: AbortSignal) => void | Promise<void>;
  onBrowse?: () => void;
  onAddChat?: (agent: Agent, signal?: AbortSignal) => void | Promise<void>;
  historyLoading?: boolean;
  historyError?: Error | null;
  onRetryHistory?: () => void;
  onCreateAgent?: () => void;
  onConfigureAgent?: (agent: Agent) => void;
  onViewAgentTasks?: (agent: Agent) => void;
  renderAgentAction?: (agent: Agent) => ReactNode;
  pinnedAgentIds?: readonly string[];
  pinError?: string | null;
  onReorderPins?: (ids: string[]) => void;
  /** Rows for people, drawn above the agents; given the current search text. */
  renderPeople?: (search: string) => ReactNode;
  /** The same people for the chat picker, where they are keyboard entries. */
  pickerPeople?: AgentChatPickerProps["people"];
  pickerPeopleFailure?: AgentChatPickerProps["peopleFailure"];
  pickerPeopleOlder?: AgentChatPickerProps["peopleOlder"];
  onSelectPerson?: (personId: string) => void;
  /** The person whose conversation is open, named on the switcher in place of an agent. */
  activePersonName?: string | null;
}

const NO_PINNED_AGENTS: readonly string[] = [];
const contactRowClassName = "agent-pin-row agent-contact-pin-row group/agent-pin relative rounded-md";

/** Searchable navigation for one conversation per agent. */
export function AgentConversationSidebar({ agents, renderPeople, pickerPeople, pickerPeopleFailure, pickerPeopleOlder, onSelectPerson, activePersonName, compact = false, mobileSwitcher = false, topNavSwitcher = false, topNavActions = false, existingChatAgentIds, availableAgents = agents, activeId, activeAgent: providedActiveAgent, previews = {}, unreadAgentIds = [], unreadMessageCounts, loading = false, error, onRetry, initialSearch = "", onSelect, onBrowse, onAddChat, historyLoading, historyError, onRetryHistory, onCreateAgent, onConfigureAgent, onViewAgentTasks, renderAgentAction, pinnedAgentIds = NO_PINNED_AGENTS, pinError, onReorderPins }: AgentConversationSidebarProps) {
  const navigate = useNavigate();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [openMenuAgentId, setOpenMenuAgentId] = useState<string | null>(null);
  const [search, setSearch] = useState(initialSearch);
  const searchRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const { activeAgents, terminatedAgentIds } = useMemo(() => {
    const active: Agent[] = [];
    let terminated: Set<string> | null = null;
    for (const agent of agents) {
      if (agent.status === "terminated") {
        terminated ??= new Set();
        terminated.add(agent.id);
      } else {
        active.push(agent);
      }
    }
    return { activeAgents: active, terminatedAgentIds: terminated };
  }, [agents]);
  const activeAvailableAgents = useMemo(
    () => (availableAgents === agents ? activeAgents : availableAgents.filter((agent) => agent.status !== "terminated")),
    [activeAgents, agents, availableAgents],
  );
  const unreadIds = useMemo(() => new Set(unreadAgentIds), [unreadAgentIds]);
  const pinnedIds = useMemo(() => new Set(pinnedAgentIds), [pinnedAgentIds]);
  const isSwitcher = mobileSwitcher || topNavSwitcher;
  const activeAgent = useMemo(() => {
    if (!isSwitcher && !topNavActions) return undefined;
    if (providedActiveAgent !== undefined) return providedActiveAgent;
    return activeId ? agents.find((agent) => agent.id === activeId) : undefined;
  }, [activeId, agents, isSwitcher, providedActiveAgent, topNavActions]);
  const otherUnreadCount = useMemo(() => {
    if (!isSwitcher || !unreadMessageCounts) return 0;
    let total = 0;
    for (const [id, count] of unreadMessageCounts) {
      if (id !== activeId && count > 0 && !terminatedAgentIds?.has(id)) total += count;
    }
    return total;
  }, [activeId, isSwitcher, terminatedAgentIds, unreadMessageCounts]);
  const pickerTrigger = compact ? (
    <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Browse chats" title="Browse chats">
      <PanelLeftOpen className="size-4" aria-hidden />
    </Button>
  ) : topNavSwitcher ? (
    <Button
      variant="ghost"
      size="sm"
      data-desktop-contextual-nav="agent-chat"
      aria-label={activeAgent ? `Switch agent. Currently ${activeAgent.name}` : activePersonName ? `Switch chat. Currently ${activePersonName}` : "Choose an agent"}
      className="-ml-1.5 sm:-ml-2 h-11 max-w-full justify-between gap-2 rounded-nav pl-1.5 pr-2 text-left text-foreground hover:bg-accent/60"
    >
      <span className="flex min-w-0 items-center gap-2">
        {activeAgent ? (
          !activeAgent.appearance?.customAvatarAssetId ? (
            <AgentCharacter
              agent={activeAgent}
              size={40}
              trackingScope="page"
              followCursor
              className="pointer-events-none align-middle [&_canvas]:scale-105"
            />
          ) : (
            <AgentAvatar agent={activeAgent} size={40} />
          )
        ) : (
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Users className="size-4" aria-hidden="true" />
          </span>
        )}
        <span className="truncate text-base font-semibold tracking-title text-foreground">
          {activeAgent ? activeAgent.name : (activePersonName ?? "Choose an agent")}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        <ChevronsUpDown className="size-3.5 shrink-0" aria-hidden="true" />
        {otherUnreadCount > 0 ? (
          <Badge
            variant="ghost"
            aria-label={`${otherUnreadCount} unread ${otherUnreadCount === 1 ? "message" : "messages"} in other chats`}
            className={uiStyle("bg-primary px-1.5 py-0 text-(length:--text-nano) leading-tight font-mono tabular-nums text-primary-foreground", "count-unread")}
          >
            {otherUnreadCount > 99 ? "99+" : otherUnreadCount}
          </Badge>
        ) : null}
      </span>
    </Button>
  ) : mobileSwitcher ? (
    <Button
      variant="ghost"
      size="sm"
      data-mobile-contextual-nav="agent-chat"
      aria-label="Browse chats"
      className="h-8 w-full max-w-full justify-between gap-2 px-2 text-xs font-medium text-foreground"
    >
      <span className="flex min-w-0 items-center gap-2">
        {activeAgent ? (
          <AgentAvatar agent={activeAgent} size={20} />
        ) : (
          <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="truncate">{activeAgent ? activeAgent.name : (activePersonName ?? "Choose an agent")}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        <ChevronsUpDown className="size-3.5 shrink-0" aria-hidden="true" />
        {otherUnreadCount > 0 ? (
          <Badge
            variant="ghost"
            aria-label={`${otherUnreadCount} unread ${otherUnreadCount === 1 ? "message" : "messages"} in other chats`}
            className={uiStyle("bg-primary px-1.5 py-0 text-(length:--text-nano) leading-tight font-mono tabular-nums text-primary-foreground", "count-unread")}
          >
            {otherUnreadCount > 99 ? "99+" : otherUnreadCount}
          </Badge>
        ) : null}
      </span>
    </Button>
  ) : undefined;
  const pickerAgents = useMemo(() => {
    const base = compact || isSwitcher ? activeAgents : activeAvailableAgents;
    if (!pinnedAgentIds.length) return base;
    const byId = new Map(base.map((agent) => [agent.id, agent]));
    const pinned = pinnedAgentIds.flatMap((id) => {
      const agent = byId.get(id);
      return agent ? [agent] : [];
    });
    return [...pinned, ...base.filter((agent) => !pinnedIds.has(agent.id))];
  }, [activeAgents, activeAvailableAgents, compact, isSwitcher, pinnedAgentIds, pinnedIds]);
  const picker = <AgentChatPicker agents={pickerAgents} open={pickerOpen} onOpenChange={setPickerOpen}
    trigger={pickerTrigger}
    unreadMessageCounts={unreadMessageCounts}
    people={pickerPeople}
    peopleFailure={pickerPeopleFailure}
    peopleOlder={pickerPeopleOlder}
    onSelectPerson={onSelectPerson}
    existingChatAgentIds={existingChatAgentIds ?? activeAgents.map(agent => agent.id)} loading={loading} error={error} onRetry={onRetry}
    renderAgentIcon={agent => <AgentAvatar agent={agent} size={32} />}
    onSelect={async (agent, signal) => {
      if (onAddChat) await onAddChat(agent, signal);
      else if (onSelect) await onSelect(agent, signal);
      else navigate(`/chats/${encodeURIComponent(agentRouteRef(agent))}`);
      if (!signal?.aborted) setSearch("");
    }} />;
  if (compact) return picker;
  if (topNavActions) {
    if (!activeAgent) return null;
    const routeRef = encodeURIComponent(activeAgent.status === "terminated" ? activeAgent.id : agentRouteRef(activeAgent));
    const configureHref = agentDetailHref(routeRef, "runtime");
    const tasksHref = `/issues?participantAgentId=${encodeURIComponent(activeAgent.id)}&view=all`;
    return (
      <DropdownMenu
        open={openMenuAgentId === activeAgent.id}
        onOpenChange={(open) => {
          setOpenMenuAgentId(open ? activeAgent.id : null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-chat-top-nav-actions="true"
            aria-label={`More actions for ${activeAgent.name}`}
            title={`More actions for ${activeAgent.name}`}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground"
          >
            <MoreVertical aria-hidden="true" className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-72">
          <DropdownMenuItem asChild>
            <Link to={configureHref} onClick={() => onConfigureAgent?.(activeAgent)}>
              <Settings2 aria-hidden="true" className="size-4" />
              <span className="truncate">Configure {activeAgent.name}</span>
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to={tasksHref} onClick={() => onViewAgentTasks?.(activeAgent)}>
              <CircleCheck aria-hidden="true" className="size-4" />
              <span className="truncate">View {activeAgent.name}&apos;s Tasks</span>
            </Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  if (topNavSwitcher) {
    return (
      <div className="flex min-w-0 items-center gap-1" data-chat-top-nav="true">
        {picker}
        {historyError && onRetryHistory ? (
          <Button variant="outline" size="sm" onClick={onRetryHistory} className="shrink-0">
            Retry chat history
          </Button>
        ) : null}
      </div>
    );
  }
  if (mobileSwitcher) {
    const activeRouteRef = activeAgent
      ? encodeURIComponent(activeAgent.status === "terminated" ? activeAgent.id : agentRouteRef(activeAgent))
      : null;
    const configureHref = activeRouteRef ? agentDetailHref(activeRouteRef, "runtime") : null;
    return (
      <div className="flex flex-col gap-1.5 border-b border-border bg-background px-3 py-1.5">
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">{picker}</div>
          {activeAgent && configureHref ? (
            <Link
              to={configureHref}
              onClick={() => onConfigureAgent?.(activeAgent)}
              data-mobile-chat-configure="true"
              aria-label={`Configure ${activeAgent.name}`}
              title={`Configure ${activeAgent.name}`}
              className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings2 aria-hidden="true" className="size-4" />
            </Link>
          ) : null}
        </div>
        {historyError ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-2 py-1">
            <p className="text-xs text-muted-foreground">Some chat history couldn’t load.</p>
            {onRetryHistory ? (
              <Button variant="outline" size="sm" onClick={onRetryHistory}>
                Retry chat history
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }
  const query = search.trim().toLocaleLowerCase();
  const matching = activeAgents.filter(agent => `${agent.name} ${agent.title ?? ""} ${agent.role}`.toLocaleLowerCase().includes(query));
  const byId = new Map(matching.map(agent => [agent.id, agent]));
  const pins = pinnedAgentIds.flatMap(id => {
    const agent = byId.get(id);
    return agent ? [agent] : [];
  });
  const visible = [...pins, ...matching.filter(agent => !pinnedIds.has(agent.id))];
  const visiblePinnedIds = pins.map(agent => agent.id);
  function focusSearch() {
    setSearch("");
    searchRef.current?.focus();
  }
  return <aside aria-labelledby={headingId} className="flex h-full min-h-0 flex-col border-r border-border bg-background">
    <h2 id={headingId} className="sr-only">Chat contacts</h2>
    <div className="flex shrink-0 items-center gap-2 px-3 pb-3 pt-5">
      {uiRefresh ? (
        <ToolbarSearch inputRef={searchRef} query={search} onQueryChange={setSearch} label="Search chats" placeholder="Search chats" />
      ) : (
        <div className="relative min-w-0 flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input ref={searchRef} aria-label="Search chats" placeholder="Search chats" value={search} onChange={event => setSearch(event.target.value)}
            onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setSearch(""); } }}
            className="h-9 pl-8 pr-8 text-xs md:text-xs" />
          {search && <Button variant="ghost" size="icon-xs" aria-label="Clear search" className="absolute right-1 top-1/2 -translate-y-1/2" onClick={focusSearch}><X className="size-3" /></Button>}
        </div>
      )}
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 pb-3 scrollbar-auto-hide">
      <span role="status" className="sr-only">{loading ? "Loading agents" : `${visible.length} ${visible.length === 1 ? "agent" : "agents"}`}</span>
      {historyLoading && <p role="status" className="px-2 text-xs text-muted-foreground">Loading chat history…</p>}
      {historyError && <div role="alert" className="flex flex-col items-start gap-2 px-2 py-3">
        <p className="text-xs text-muted-foreground">Some chat history couldn’t load.</p>
        <Button variant="outline" size="sm" onClick={onRetryHistory}>Retry chat history</Button>
      </div>}
      {pinError && <p role="alert" className="px-2 text-xs text-destructive">{pinError}</p>}
      {renderPeople?.(search)}
      {error ? <div role="alert" className="flex flex-col items-start gap-2 px-2 py-6"><p className="text-sm">Couldn’t load your chats.</p><Button variant="outline" size="sm" onClick={onRetry}>Try again</Button></div> : loading ? <div aria-hidden="true" className="flex flex-col gap-1">
        {[0, 1, 2, 3].map(index => <div key={index} className="flex items-center gap-3 rounded-md px-2 py-3 motion-safe:animate-pulse">
          <div className="size-8 shrink-0 rounded-lg bg-muted" />
          <div className="flex flex-1 flex-col gap-2"><div className="h-3 w-2/3 rounded-sm bg-muted" /><div className="h-2 w-full rounded-sm bg-muted" /></div>
        </div>)}
      </div> : visible.length ? <nav aria-label="Agent conversations" className="flex flex-col gap-1">
        <SortablePinnedList keys={visiblePinnedIds} onReorder={onReorderPins}>
        {visible.map(agent => {
          const selected = activeId === agent.id;
          const unreadCount = unreadMessageCounts?.get(agent.id) ?? 0;
          const canReorder = pinnedIds.has(agent.id) && !!onReorderPins;
          const menuOpen = openMenuAgentId === agent.id;
          const routeRef = encodeURIComponent(agent.status === "terminated" ? agent.id : agentRouteRef(agent));
          const configureHref = agentDetailHref(routeRef, "runtime");
          const tasksHref = `/issues?participantAgentId=${encodeURIComponent(agent.id)}&view=all`;
          return <SortablePinnedRow key={agent.id} id={agent.id} label={agent.name} disabled={!canReorder} className={contactRowClassName}
            data-selected={selected || undefined}
            data-menu-open={menuOpen || undefined}
            handleClassName="static right-auto top-auto translate-y-0 size-8 pointer-coarse:size-7 opacity-100 focus-visible:outline-none" handleIconClassName="size-4">
            {handle => <>
              <div className={cn(
                "agent-contact-row relative flex min-w-0 items-center gap-3 pointer-coarse:gap-2 rounded-md px-2.5 py-3 text-left transition-colors",
                selected
                  ? uiStyle("bg-accent text-accent-foreground", "bg-accent/60 text-foreground")
                  : "group-hover/agent-pin:bg-accent/60 group-focus-within/agent-pin:bg-accent/60 group-data-[menu-open=true]/agent-pin:bg-accent/60",
              )}>
                <Link to={`/chats/${routeRef}`}
                  aria-label={`Open chat with ${agent.name}`}
                  aria-current={selected ? "page" : undefined}
                  title={`${agent.name}${agent.title ? ` · ${agent.title}` : ""}`}
                  onClick={event => { if (onSelect) { event.preventDefault(); onSelect(agent); } }}
                  className="shrink-0 after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">
                  {uiRefresh && selected && !agent.appearance?.customAvatarAssetId
                    ? <AgentCharacter agent={agent} size={40} trackingScope="page" followCursor className="pointer-events-none align-middle [&_canvas]:scale-120" />
                    : <AgentAvatar agent={agent} size={40} />}
                </Link>
                <span className="agent-pin-text pointer-events-none relative flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{agent.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{agent.status === "terminated" ? "Terminated" : agent.title ?? agent.role}</span>
                </span>
                {unreadCount > 0 ? <Badge variant="ghost" aria-label={`${unreadCount} unread ${unreadCount === 1 ? "message" : "messages"} from ${agent.name}`} className={`shrink-0 ${uiStyle("bg-primary font-mono tabular-nums text-primary-foreground", "count-unread")} transition-opacity group-hover/agent-pin:opacity-0 group-focus-within/agent-pin:opacity-0 group-data-[menu-open=true]/agent-pin:opacity-0 pointer-coarse:pointer-events-none pointer-coarse:absolute pointer-coarse:left-9 pointer-coarse:top-1.5 pointer-coarse:z-10 pointer-coarse:h-4 pointer-coarse:min-w-4 pointer-coarse:px-1 pointer-coarse:py-0 pointer-coarse:text-(length:--text-nano) pointer-coarse:leading-none pointer-coarse:ring-2 pointer-coarse:ring-background pointer-coarse:opacity-100`}>{unreadCount}</Badge>
                  : unreadIds.has(agent.id) && <span role="img" aria-label={`Unread messages from ${agent.name}`} className={`size-2 shrink-0 rounded-full ${uiStyle("bg-primary", "bg-interactive")} transition-opacity group-hover/agent-pin:opacity-0 group-focus-within/agent-pin:opacity-0 group-data-[menu-open=true]/agent-pin:opacity-0 pointer-coarse:pointer-events-none pointer-coarse:absolute pointer-coarse:left-11 pointer-coarse:top-2.5 pointer-coarse:z-10 pointer-coarse:ring-2 pointer-coarse:ring-background pointer-coarse:opacity-100`} />}
              </div>
              <div className="agent-contact-actions pointer-events-none absolute inset-y-1 right-2 pointer-coarse:right-1 flex items-center rounded-md opacity-0 transition-opacity group-hover/agent-pin:pointer-events-auto group-hover/agent-pin:opacity-100 group-focus-within/agent-pin:pointer-events-auto group-focus-within/agent-pin:opacity-100 group-data-[menu-open=true]/agent-pin:pointer-events-auto group-data-[menu-open=true]/agent-pin:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
                <DropdownMenu
                  open={menuOpen}
                  onOpenChange={open => {
                    setOpenMenuAgentId(current => (open ? agent.id : current === agent.id ? null : current));
                  }}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={`More actions for ${agent.name}`}
                      title={`More actions for ${agent.name}`}
                      onClick={event => event.stopPropagation()}
                      className="flex size-8 pointer-coarse:size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground"
                    >
                      <MoreVertical aria-hidden="true" className="size-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-w-72">
                    <DropdownMenuItem asChild>
                      <Link
                        to={configureHref}
                        onClick={() => {
                          onConfigureAgent?.(agent);
                        }}
                      >
                        <Settings2 aria-hidden="true" className="size-4" />
                        <span className="truncate">Configure {agent.name}</span>
                      </Link>
                    </DropdownMenuItem>
                    <DropdownMenuItem asChild>
                      <Link
                        to={tasksHref}
                        onClick={() => {
                          onViewAgentTasks?.(agent);
                        }}
                      >
                        <CircleCheck aria-hidden="true" className="size-4" />
                        <span className="truncate">View {agent.name}&apos;s Tasks</span>
                      </Link>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                {renderAgentAction?.(agent)}
                {handle}
              </div>
            </>}
          </SortablePinnedRow>;
        })}
        </SortablePinnedList>
      </nav> : !activeAgents.length && (historyLoading || historyError) ? null : <div className="flex flex-col items-start gap-2 px-2 py-6">
        <p className="text-sm font-medium">{activeAgents.length ? "No agents found" : "No chats yet"}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{activeAgents.length ? "Try another name or role." : "Choose an agent to start a conversation."}</p>
        {!activeAgents.length && <Button variant="outline" size="sm" onClick={() => setPickerOpen(true)}>Choose an agent</Button>}
        {activeAgents.length > 0 && <Button variant="outline" size="sm" onClick={focusSearch}>Clear search</Button>}
      </div>}
      {onCreateAgent && !loading && !error && <button type="button" onClick={onCreateAgent}
        className="flex min-w-0 items-center gap-3 rounded-md px-2.5 py-3 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center"><span className="agent-contact-create flex size-8 items-center justify-center bg-muted"><Plus className="size-5 text-foreground" /></span></span>
        <span className="text-sm font-medium">Create a new agent</span>
      </button>}
    </div>
    {onBrowse && <div className="shrink-0 px-3 py-4">
      <Button variant="ghost" size="sm" className="w-full justify-start gap-2 px-2 text-muted-foreground" onClick={onBrowse}>
        <Users className="size-4" />Browse all agents
      </Button>
    </div>}
    {picker}
  </aside>;
}
