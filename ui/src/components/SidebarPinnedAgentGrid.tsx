import { useCallback, useMemo, useState } from "react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Plus, Search, X } from "lucide-react";
import type { Agent, Issue } from "@paperclipai/shared";
import { NavLink } from "@/lib/router";
import { useSidebar } from "@/context/SidebarContext";
import { agentRouteRef, cn } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { agentChatPinKey } from "./AgentChatPin";
import { Badge } from "./ui/badge";
import { Flyout, FlyoutContent, FlyoutTrigger } from "./ui/flyout";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useScrollbarWhileScrolling } from "./side-panel/use-scrollbar-while-scrolling";

export const PIN_PICKER_PAGE_SIZE = 24;

export interface SidebarPinnedAgentItem {
  key: string;
  agent: Agent;
  to: string;
  unreadCount: number;
  isUnread: boolean;
  isRunning: boolean;
  hasError: boolean;
  isPaused: boolean;
}

export function buildPinnedAgentGridItems(
  pins: readonly string[],
  agents: readonly Agent[],
  chats: readonly Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">[],
): SidebarPinnedAgentItem[] {
  if (!pins.length || !agents.length) return [];
  const chatByAgentId = new Map<
    string,
    Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">
  >();
  for (const chat of chats) {
    if (chat.conversationAgentId) chatByAgentId.set(chat.conversationAgentId, chat);
  }
  const agentByPinKey = new Map<string, Agent>();
  for (const agent of agents) {
    if (agent.status === "terminated") continue;
    agentByPinKey.set(agentChatPinKey(agent.companyId, agent.id), agent);
  }
  const items: SidebarPinnedAgentItem[] = [];
  for (const key of pins) {
    const agent = agentByPinKey.get(key);
    if (!agent) continue;
    const chat = chatByAgentId.get(agent.id);
    const unreadCount = chat?.unreadMessageCount ?? 0;
    items.push({
      key,
      agent,
      to: `/chats/${encodeURIComponent(agentRouteRef(agent))}`,
      unreadCount,
      isUnread: Boolean(chat?.isUnreadForMe) || unreadCount > 0,
      isRunning: agent.status === "running",
      hasError: agent.status === "error",
      isPaused: agent.status === "paused",
    });
  }
  return items;
}

/**
 * Replaces the pinned agent-chat slots in `allPins` with `reorderedAgentKeys`
 * while keeping non-agent pins in their existing positions.
 */
export function mergeReorderedAgentPinKeys(
  allPins: readonly string[],
  reorderedAgentKeys: readonly string[],
): string[] {
  const agentKeySet = new Set(reorderedAgentKeys);
  let cursor = 0;
  return allPins.map((key) => {
    if (!agentKeySet.has(key)) return key;
    const replacement = reorderedAgentKeys[cursor];
    cursor += 1;
    return replacement ?? key;
  });
}

function tileTooltipSummary(item: SidebarPinnedAgentItem): string {
  const parts: string[] = [item.agent.name];
  if (item.agent.title) parts.push(item.agent.title);
  if (item.isRunning) parts.push("Working");
  else if (item.hasError) parts.push("Needs attention");
  else if (item.isPaused) parts.push("Paused");
  if (item.unreadCount > 0) {
    parts.push(`${item.unreadCount} unread`);
  } else if (item.isUnread) {
    parts.push("Unread");
  }
  return parts.join(" · ");
}

function SortableAgentGridTile({
  item,
  canPin,
  onUnpin,
  onNavigate,
}: {
  item: SidebarPinnedAgentItem;
  canPin: boolean;
  onUnpin: (key: string) => void;
  onNavigate: () => void;
}) {
  const sortable = useSortable({ id: item.key, disabled: !canPin });
  const unreadLabel =
    item.unreadCount > 0
      ? `${item.unreadCount} unread ${item.unreadCount === 1 ? "message" : "messages"} from ${item.agent.name}`
      : item.isUnread
        ? `Unread messages from ${item.agent.name}`
        : undefined;

  return (
    <div
      ref={sortable.setNodeRef}
      style={{ transform: CSS.Transform.toString(sortable.transform) }}
      {...(canPin ? sortable.attributes : undefined)}
      {...(canPin ? sortable.listeners : undefined)}
      className={cn(
        "group/agent-tile relative min-w-0",
        !sortable.isDragging && "motion-safe:transition-transform",
        sortable.isDragging && "z-20 opacity-85",
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <NavLink
            to={item.to}
            onClick={onNavigate}
            data-slot="pinned-agent-tile"
            data-agent-id={item.agent.id}
            className="flex w-full min-w-0 flex-col items-center gap-1 rounded-lg px-1 pt-2 pb-1.5 text-center text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-sidebar-accent-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border"
          >
            <span className="relative inline-flex items-center justify-center">
              <AgentAvatar agent={item.agent} size={48} />
              {item.isRunning && (
                <span
                  data-slot="pinned-agent-status"
                  aria-label={`${item.agent.name} is working`}
                  className="pointer-events-none absolute -right-0.5 bottom-0 flex size-2.5 items-center justify-center"
                >
                  <span className="absolute inline-flex size-full animate-pulse rounded-full bg-interactive opacity-75" />
                  <span className="relative inline-flex size-2 rounded-full bg-interactive ring-2 ring-sidebar" />
                </span>
              )}
              {!item.isRunning && item.hasError && (
                <span
                  data-slot="pinned-agent-status"
                  aria-label={`${item.agent.name} needs attention`}
                  className="pointer-events-none absolute -right-0.5 bottom-0 inline-flex size-2 rounded-full bg-destructive ring-2 ring-sidebar"
                />
              )}
              {!item.isRunning && !item.hasError && item.isPaused && (
                <span
                  data-slot="pinned-agent-status"
                  aria-label={`${item.agent.name} is paused`}
                  className="pointer-events-none absolute -right-0.5 bottom-0 inline-flex size-2 rounded-full bg-warning ring-2 ring-sidebar"
                />
              )}
            </span>
            <span className="w-full truncate text-(length:--text-micro) font-medium leading-tight">
              {item.agent.name}
            </span>
          </NavLink>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={4}>
          {tileTooltipSummary(item)}
        </TooltipContent>
      </Tooltip>

      {item.unreadCount > 0 ? (
        <Badge
          variant="default"
          aria-label={unreadLabel}
          className="count-badge count-compact count-unread pointer-events-none absolute right-0.5 top-0.5"
        >
          {item.unreadCount > 99 ? "99+" : item.unreadCount}
        </Badge>
      ) : item.isUnread ? (
        <span
          aria-label={unreadLabel}
          className="pointer-events-none absolute right-1.5 top-1.5 size-2 rounded-full bg-interactive ring-2 ring-sidebar"
        />
      ) : null}

      {canPin && (
        <button
          type="button"
          aria-label={`Unpin ${item.agent.name}`}
          title={`Unpin ${item.agent.name}`}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onUnpin(item.key);
          }}
          className="absolute left-0.5 top-0.5 flex size-5 items-center justify-center rounded-full bg-sidebar/90 text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/agent-tile:opacity-100 group-focus-within/agent-tile:opacity-100 pointer-coarse:opacity-100"
        >
          <X aria-hidden className="size-3" />
        </button>
      )}
    </div>
  );
}

function PinAgentFlyout({
  availableAgents,
  onPin,
  trigger,
  isMobile,
}: {
  availableAgents: readonly Agent[];
  onPin: (pinKey: string) => void;
  trigger: React.ReactNode;
  isMobile: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PIN_PICKER_PAGE_SIZE);
  const showSearch = availableAgents.length > 6 || query.length > 0;
  const searchableAgents = useMemo(
    () =>
      open
        ? availableAgents.map((agent) => ({
            agent,
            searchName: agent.name.toLowerCase(),
            searchTitle: agent.title?.toLowerCase() ?? "",
          }))
        : [],
    [open, availableAgents],
  );
  const filtered = useMemo(() => {
    if (!open) return [];
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return availableAgents;
    return searchableAgents
      .filter((entry) => entry.searchName.includes(trimmed) || entry.searchTitle.includes(trimmed))
      .map((entry) => entry.agent);
  }, [open, availableAgents, searchableAgents, query]);
  const visibleAgents = filtered.slice(0, visibleCount);
  const remainingCount = filtered.length - visibleAgents.length;

  return (
    <Flyout
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setVisibleCount(PIN_PICKER_PAGE_SIZE);
        }
      }}
    >
      <FlyoutTrigger asChild>{trigger}</FlyoutTrigger>
      <FlyoutContent
        side={isMobile ? "bottom" : "right"}
        align="start"
        className="w-60 p-1"
        aria-label="Pin an agent to the top grid"
      >
        {showSearch && (
          <div className="relative mb-1 px-1 pt-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setVisibleCount(PIN_PICKER_PAGE_SIZE);
              }}
              placeholder="Filter agents…"
              aria-label="Filter agents"
              className="h-8 w-full rounded-md border border-border bg-background pl-7 pr-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        )}
        <div className="max-h-64 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">No matching agents</div>
          ) : (
            <>
              {visibleAgents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  data-slot="pin-agent-option"
                  onClick={() => {
                    onPin(agentChatPinKey(agent.companyId, agent.id));
                    if (availableAgents.length <= 1) setOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <AgentAvatar agent={agent} size={24} />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="block truncate font-medium">{agent.name}</span>
                    {agent.title && (
                      <span className="block truncate text-xs text-muted-foreground">{agent.title}</span>
                    )}
                  </span>
                  <Plus aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              ))}
              {remainingCount > 0 && (
                <button
                  type="button"
                  data-slot="pin-agent-show-more"
                  onClick={() => setVisibleCount((count) => count + PIN_PICKER_PAGE_SIZE)}
                  className="mt-1 flex w-full items-center justify-center rounded-sm px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Show more ({remainingCount} remaining)
                </button>
              )}
            </>
          )}
        </div>
      </FlyoutContent>
    </Flyout>
  );
}

export function SidebarPinnedAgentGrid({
  items,
  availableAgents,
  canPin,
  onPin,
  onUnpin,
  onReorder,
}: {
  items: readonly SidebarPinnedAgentItem[];
  availableAgents: readonly Agent[];
  canPin: boolean;
  onPin: (pinKey: string) => void;
  onUnpin: (pinKey: string) => void;
  onReorder: (orderedAgentKeys: string[]) => void;
}) {
  const { isMobile, setSidebarOpen } = useSidebar();
  const handleScroll = useScrollbarWhileScrolling();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleNavigate = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setSidebarOpen]);
  const keys = useMemo(() => items.map((item) => item.key), [items]);

  function handleDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = keys.indexOf(String(active.id));
    const to = keys.indexOf(String(over.id));
    if (from >= 0 && to >= 0) {
      onReorder(arrayMove(keys, from, to));
    }
  }

  if (items.length === 0) {
    if (!canPin || availableAgents.length === 0) return null;
    return (
      <div className="mx-2 mb-1.5" data-slot="pinned-agent-grid-empty">
        <PinAgentFlyout
          availableAgents={availableAgents}
          onPin={onPin}
          isMobile={isMobile}
          trigger={
            <button
              type="button"
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-2 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plus aria-hidden className="size-3.5" />
              <span>Pin agents to top</span>
            </button>
          }
        />
      </div>
    );
  }

  return (
    <section
      aria-label="Pinned agents"
      data-slot="pinned-agent-grid"
      className="mx-2 mb-2 flex flex-col gap-1"
    >
      <div className="flex items-center justify-between px-1">
        <span data-slot="sidebar-group-label" className="select-none">
          Agents
        </span>
        {canPin && availableAgents.length > 0 && (
          <PinAgentFlyout
            availableAgents={availableAgents}
            onPin={onPin}
            isMobile={isMobile}
            trigger={
              <button
                type="button"
                aria-label="Pin agent"
                title="Pin agent"
                className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Plus aria-hidden className="size-3.5" />
              </button>
            }
          />
        )}
      </div>
      <div
        onScroll={handleScroll}
        className="max-h-60 overflow-y-auto scrollbar-while-scrolling"
      >
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={keys} strategy={rectSortingStrategy}>
            <div className="grid grid-cols-3 gap-1">
              {items.map((item) => (
                <SortableAgentGridTile
                  key={item.key}
                  item={item}
                  canPin={canPin}
                  onUnpin={onUnpin}
                  onNavigate={handleNavigate}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </div>
    </section>
  );
}
